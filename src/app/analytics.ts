// 驾驶舱扩展与个人洞察聚合（2026-12-26 P1：确定性 0-token 折叠，严格按量纲与周期隔离）。
// 复用 fold.ts 的日期/连胜/量纲/周期助手，不重复造轮子；不调用任何模型。

import type { DatabaseSync } from "node:sqlite";
import {
  calcStreaks,
  dateFromDayKey,
  DAY_MS,
  dayKey,
  detectUnitInfo,
  GAUGE_CATEGORY_RE,
  GAUGE_UNITS,
  inferMetricMode,
  isHabitPlan,
  localDayStart,
  localParts,
  localShift,
  periodBounds,
  planMatchesTodayWeekday,
  progressView,
  weekKey,
  weekStart,
  type HabitHistoryRow,
  type MetricMode,
  type UnitGroupCategory,
  type UnitGroupSummary,
} from "./fold";
import type { CheckinRecord, FlowRecord, LedgerRecord, PlanRecord } from "./ledger";
import type { MemoryStore } from "./memory";
import { listUnpromotedTopics } from "./memory-topics";
import type { NotificationStore } from "./notify";
import { nextDue, type TaskStore } from "./tasks";

export const ANALYTICS_RANGES = ["week", "month", "30d", "90d", "year"] as const;
export type AnalyticsRange = (typeof ANALYTICS_RANGES)[number];

const WEEKDAY_LABELS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"] as const;

const RANGE_LABELS: Record<AnalyticsRange, string> = {
  week: "本周",
  month: "本月",
  "30d": "近 30 天",
  "90d": "近 90 天",
  year: "今年",
};

const PACE_LABELS: Record<AnalyticsRange, string> = {
  week: "较上周同进度",
  month: "较上月同进度",
  "30d": "较前 30 天",
  "90d": "较前 90 天",
  year: "较去年同进度",
};

export interface CockpitBrief {
  seq: number;
  ts: number;
  title: string;
  text: string;
  read: boolean;
}

export interface CockpitNextTask {
  id: string;
  title: string;
  dueTs: number;
}

export interface CockpitPendingMemory {
  id: string;
  kind: string;
  content: string;
  createdTs: number;
}

export interface CockpitYesterdayMissed {
  planId: string;
  title: string;
  date: string;
  scope: PlanRecord["scope"];
  timesPerPeriod?: number;
  doneCount?: number;
}

export interface CockpitCandidateTopic {
  key: string;
  topic: string;
  hits: number;
  lastSeenTs: number;
}

export interface HabitStripDay {
  date: string;
  done: boolean;
  count: number;
  target: number | null;
  scheduled: boolean;
}

export interface CockpitHabitStrip {
  planId: string;
  title: string;
  scope: "day" | "week" | "month" | "year";
  timesPerPeriod: number;
  currentStreak: number;
  bestStreak: number;
  streakUnit: "day" | "week";
  days: HabitStripDay[];
}

export interface OnThisDayEcho {
  daysAgo: 7 | 30 | 90 | 365;
  date: string;
  label: string;
  flows: { category: string; note?: string; value?: number; unit?: string }[];
  checkins: string[];
  memoryNote?: string;
}

export interface CockpitExtras {
  brief: CockpitBrief | null;
  nextTask: CockpitNextTask | null;
  inbox: {
    pendingMemories: CockpitPendingMemory[];
    yesterdayMissed: CockpitYesterdayMissed[];
    candidateTopics: CockpitCandidateTopic[];
  };
  habitStrips: CockpitHabitStrip[];
  onThisDay: OnThisDayEcho[];
}

function isoWeekday(k: number): number {
  const jsDay = new Date(k * DAY_MS).getUTCDay();
  return jsDay === 0 ? 7 : jsDay;
}

function pctDelta(cur: number, prev: number): number | null {
  if (prev === 0) return null;
  return Math.round(((cur - prev) / Math.abs(prev)) * 100);
}

function liveIndex(records: LedgerRecord[]): {
  flows: FlowRecord[];
  plans: PlanRecord[];
  doneCheckins: CheckinRecord[];
  planTitleById: Map<string, string>;
  checkinsByPlan: Map<string, CheckinRecord[]>;
} {
  const voided = new Set<number>();
  for (const r of records) {
    if (r.kind === "void") voided.add(r.targetSeq);
  }
  const flows: FlowRecord[] = [];
  const plans: PlanRecord[] = [];
  const doneCheckins: CheckinRecord[] = [];
  const planTitleById = new Map<string, string>();
  const checkinsByPlan = new Map<string, CheckinRecord[]>();
  for (const r of records) {
    if (r.kind === "void" || voided.has(r.seq)) continue;
    if (r.kind === "event") flows.push(r);
    else if (r.kind === "plan") {
      plans.push(r);
      planTitleById.set(r.planId, r.title);
    } else if (r.kind === "checkin" && r.done) {
      doneCheckins.push(r);
      const list = checkinsByPlan.get(r.planId);
      if (list) list.push(r);
      else checkinsByPlan.set(r.planId, [r]);
    }
  }
  return { flows, plans, doneCheckins, planTitleById, checkinsByPlan };
}

/** 驾驶舱扩展聚合：AI 今日简报 + 下一提醒 + 30 秒待整理箱 + 7 日习惯点阵 + 往日回声 */
export async function buildCockpitExtras(
  deps: { db: DatabaseSync; memory: MemoryStore; tasks: TaskStore; notifications: NotificationStore },
  uid: string,
  records: LedgerRecord[],
  now: number,
  tz: number,
): Promise<CockpitExtras> {
  const [tasks, notifs] = await Promise.all([deps.tasks.list(uid), deps.notifications.list(uid)]);
  const taskById = new Map(tasks.map((t) => [t.id, t]));

  // 最新 AI 简报（36 小时内）：优先 daily-brief 内置任务通知，其次最新定时任务通知
  const briefCutoff = now - 36 * 3600 * 1000;
  let briefNotif: (typeof notifs)[number] | undefined;
  let fallbackNotif: (typeof notifs)[number] | undefined;
  for (let i = notifs.length - 1; i >= 0; i -= 1) {
    const n = notifs[i]!;
    if (n.ts < briefCutoff) break;
    const task = n.taskId !== undefined ? taskById.get(n.taskId) : undefined;
    if (task?.builtin === "daily-brief" || n.kind === "daily-brief") {
      briefNotif = n;
      break;
    }
    if (!fallbackNotif && n.kind === "task") fallbackNotif = n;
  }
  const chosen = briefNotif ?? fallbackNotif;
  const brief: CockpitBrief | null = chosen
    ? {
        seq: chosen.seq,
        ts: chosen.ts,
        title: (chosen.taskId !== undefined ? taskById.get(chosen.taskId)?.title : undefined) ?? "今日简报",
        text: chosen.text,
        read: chosen.readTs !== undefined,
      }
    : null;

  // 下一条待触发的提醒（使用任务自身时区、过滤已过期 once、隔离单条脏触发器）
  let nextTask: CockpitNextTask | null = null;
  for (const t of tasks) {
    if (!t.enabled) continue;
    let dueTs: number | null;
    try {
      dueTs = nextDue(t.trigger, now, t.tzOffsetMinutes);
    } catch {
      continue;
    }
    if (dueTs === null || dueTs <= now) continue;
    if (!nextTask || dueTs < nextTask.dueTs) nextTask = { id: t.id, title: t.title, dueTs };
  }

  const todayK = dayKey(now, tz);
  const yesterdayK = todayK - 1;
  const yesterdayDate = dateFromDayKey(yesterdayK);
  const yesterdayMidTs = localDayStart(now, tz) - 12 * 3600 * 1000;
  const yesterdayWeekK = weekKey(yesterdayMidTs, tz);
  const { flows, plans, doneCheckins, planTitleById, checkinsByPlan } = liveIndex(records);

  // 30 秒待整理箱：待确认记忆 + 昨日漏卡 + 候选兴趣主题
  const pendingMemories: CockpitPendingMemory[] = deps.memory
    .listItems(uid, { status: "pending", limit: 10 })
    .map((m) => ({ id: m.id, kind: m.kind, content: m.content, createdTs: m.validFrom }));

  const yesterdayMissed: CockpitYesterdayMissed[] = [];
  for (const p of plans) {
    if (dayKey(p.ts, tz) > yesterdayK) continue;
    if (!planMatchesTodayWeekday(p, yesterdayMidTs, tz)) continue;
    const pCheckins = checkinsByPlan.get(p.planId) ?? [];
    const yCount = pCheckins.filter((c) => dayKey(c.at, tz) === yesterdayK).length;
    if (isHabitPlan(p)) {
      if (p.scope === "day") {
        if (yCount < p.timesPerPeriod) {
          yesterdayMissed.push({
            planId: p.planId,
            title: p.title,
            date: yesterdayDate,
            scope: p.scope,
            timesPerPeriod: p.timesPerPeriod,
            doneCount: yCount,
          });
        }
      } else if (p.scope === "week") {
        // 昨日所在周已达周配额或昨日已打卡则不提示漏卡
        const weekDays = new Set<number>();
        for (const c of pCheckins) {
          if (weekKey(c.at, tz) === yesterdayWeekK) weekDays.add(dayKey(c.at, tz));
        }
        if (yCount === 0 && weekDays.size < p.timesPerPeriod) {
          yesterdayMissed.push({
            planId: p.planId,
            title: p.title,
            date: yesterdayDate,
            scope: p.scope,
            timesPerPeriod: p.timesPerPeriod,
            doneCount: weekDays.size,
          });
        }
      }
    } else if (p.scope === "deadline") {
      if (pCheckins.length === 0 && p.due === yesterdayDate) {
        yesterdayMissed.push({ planId: p.planId, title: p.title, date: yesterdayDate, scope: p.scope });
      }
    } else if (p.scope === "day") {
      if (dayKey(p.ts, tz) === yesterdayK && yCount === 0) {
        yesterdayMissed.push({ planId: p.planId, title: p.title, date: yesterdayDate, scope: p.scope });
      }
    }
    if (yesterdayMissed.length >= 5) break;
  }

  const candidateTopics: CockpitCandidateTopic[] = listUnpromotedTopics(deps.db, uid, 5).map((t) => ({
    key: t.normalizedKey,
    topic: t.topic,
    hits: t.hits,
    lastSeenTs: t.lastSeenTs,
  }));

  // 7 日习惯点阵（复用 progressView 计算出的连胜口径）
  const pv = progressView(records, now, tz);
  const streakByPlan = new Map(pv.habitHistory.map((h) => [h.planId, h]));
  const habitStrips: CockpitHabitStrip[] = plans
    .filter(isHabitPlan)
    .map((p) => {
      const pCheckins = checkinsByPlan.get(p.planId) ?? [];
      const dayCounts = new Map<number, number>();
      for (const c of pCheckins) {
        const dk = dayKey(c.at, tz);
        dayCounts.set(dk, (dayCounts.get(dk) ?? 0) + 1);
      }
      const allowed = p.weekdays && p.weekdays.length > 0 ? new Set(p.weekdays) : null;
      const days: HabitStripDay[] = [];
      for (let back = 6; back >= 0; back -= 1) {
        const dk = todayK - back;
        const count = dayCounts.get(dk) ?? 0;
        const scheduled = allowed === null || allowed.has(isoWeekday(dk));
        const target = p.scope === "day" ? p.timesPerPeriod : null;
        days.push({
          date: dateFromDayKey(dk),
          done: p.scope === "day" ? count >= p.timesPerPeriod : count > 0,
          count,
          target,
          scheduled,
        });
      }
      const hist = streakByPlan.get(p.planId);
      return {
        planId: p.planId,
        title: p.title,
        scope: p.scope,
        timesPerPeriod: p.timesPerPeriod,
        currentStreak: hist?.currentStreak ?? 0,
        bestStreak: hist?.bestStreak ?? 0,
        streakUnit: hist?.streakUnit ?? (p.scope === "day" ? "day" : "week"),
        days,
      };
    })
    .sort((a, b) => b.currentStreak - a.currentStreak || a.title.localeCompare(b.title));

  // 往日回声：优先远期里程碑（365 > 90 > 30 > 7），最多 2 条
  const activeMemories = deps.memory.listItems(uid, { status: "active", limit: 200 });
  const flowsByDay = new Map<number, FlowRecord[]>();
  const checkinsByDay = new Map<number, CheckinRecord[]>();
  for (const f of flows) {
    const dk = dayKey(f.time, tz);
    const list = flowsByDay.get(dk);
    if (list) list.push(f);
    else flowsByDay.set(dk, [f]);
  }
  for (const c of doneCheckins) {
    const dk = dayKey(c.at, tz);
    const list = checkinsByDay.get(dk);
    if (list) list.push(c);
    else checkinsByDay.set(dk, [c]);
  }
  const echoDefs: { daysAgo: 7 | 30 | 90 | 365; label: string }[] = [
    { daysAgo: 365, label: "一年前的今天" },
    { daysAgo: 90, label: "90 天前的今天" },
    { daysAgo: 30, label: "上个月今天" },
    { daysAgo: 7, label: "上周今天" },
  ];
  const onThisDay: OnThisDayEcho[] = [];
  for (const def of echoDefs) {
    const dk = todayK - def.daysAgo;
    const dFlows = flowsByDay.get(dk) ?? [];
    const dCheckins = checkinsByDay.get(dk) ?? [];
    const mem = activeMemories.find((m) => dayKey(m.validFrom, tz) === dk);
    if (dFlows.length === 0 && dCheckins.length === 0 && !mem) continue;
    const uniqueTitles = [...new Set(dCheckins.map((c) => planTitleById.get(c.planId)).filter((t): t is string => t !== undefined))];
    onThisDay.push({
      daysAgo: def.daysAgo,
      date: dateFromDayKey(dk),
      label: def.label,
      flows: dFlows.slice(0, 4).map((f) => ({
        category: f.category,
        ...(f.note !== undefined ? { note: f.note } : {}),
        ...(f.value !== undefined ? { value: f.value } : {}),
        ...(f.unit !== undefined ? { unit: f.unit } : {}),
      })),
      checkins: uniqueTitles.slice(0, 4),
      ...(mem ? { memoryNote: mem.content } : {}),
    });
    if (onThisDay.length >= 2) break;
  }

  return {
    brief,
    nextTask,
    inbox: { pendingMemories, yesterdayMissed, candidateTopics },
    habitStrips,
    onThisDay,
  };
}

// ── 个人洞察（4 域统一聚合） ──────────────────────────────────

export interface CalendarDayCell {
  date: string;
  flows: number;
  checkins: number;
  total: number;
}

export interface AnalyticsPlanStat {
  planId: string;
  title: string;
  scope: PlanRecord["scope"];
  timesPerPeriod?: number;
  doneDays: number;
  targetDays: number | null;
  rate: number | null;
  currentStreak: number;
  bestStreak: number;
  streakUnit: "day" | "week";
}

export interface WeeklyBarPoint {
  weekStart: string;
  done: number;
  flows: number;
}

export interface WeekdayRhythmPoint {
  weekday: number;
  label: string;
  flows: number;
  checkins: number;
  total: number;
}

export interface PaceCurvePoint {
  label: string;
  current: number | null;
  previous: number;
  ideal: number;
}

export interface SignalPoint {
  date: string;
  value: number;
  count: number;
  ma7: number | null;
  isOutlier: boolean;
  topNote?: string;
}

export interface AnalyticsCategorySummary {
  category: string;
  metricMode: MetricMode;
  unit?: string;
  mixedUnits: boolean;
  count: number;
  total: number;
  avg: number | null;
  min: number | null;
  max: number | null;
  latest: number | null;
  lastPeriodTotal: number;
  lastPeriodAvg: number | null;
  lastPeriodCount: number;
  deltaPct: number | null;
  paceCurve: PaceCurvePoint[] | null;
  signalSeries: SignalPoint[];
}

export interface PunchcardCell {
  weekday: number;
  slot: number;
  count: number;
  flows: number;
  checkins: number;
}

export interface KeystoneLiftItem {
  planId: string;
  title: string;
  withDays: number;
  withoutDays: number;
  withAvgOthers: number;
  withoutAvgOthers: number;
  liftAbs: number;
  liftPct: number | null;
}

export interface LoadCurveBucket {
  bucket: "1–2" | "3–4" | "5–6" | "7+";
  days: number;
  avgCheckins: number;
  nextDayActiveRate: number;
}

export interface AnalyticsView {
  range: AnalyticsRange;
  rangeLabel: string;
  paceLabel: string;
  overview: {
    activeDays: number;
    totalCheckins: number;
    totalFlows: number;
    streakDays: number;
    bestStreak: number;
    checkinStreakDays: number;
    paceCheckinsDeltaPct: number | null;
    paceFlowsDeltaPct: number | null;
    calendar90d: CalendarDayCell[];
    insights: string[];
  };
  execution: {
    completion: { done: number; total: number; rate: number };
    planStats: AnalyticsPlanStat[];
    habitMatrix: HabitHistoryRow[];
    weeklyCheckins12w: WeeklyBarPoint[];
    weekdayRhythm: WeekdayRhythmPoint[];
  };
  metrics: {
    unitPanels: UnitGroupSummary[];
    categories: AnalyticsCategorySummary[];
  };
  rhythm: {
    punchcard: PunchcardCell[];
    hourBuckets: { morning: number; afternoon: number; evening: number; night: number };
    keystoneLifts: KeystoneLiftItem[];
    loadCurve: LoadCurveBucket[];
  };
}

function rangeWindow(
  range: AnalyticsRange,
  now: number,
  tz: number,
): { start: number; end: number; prevStart: number; prevEnd: number; startK: number; todayK: number } {
  const todayK = dayKey(now, tz);
  const end = localDayStart(now, tz) + DAY_MS;
  if (range === "week" || range === "month" || range === "year") {
    const b = periodBounds(range, now, tz);
    return {
      start: b.start,
      end,
      prevStart: b.lastStart,
      prevEnd: b.lastEnd,
      startK: dayKey(b.start, tz),
      todayK,
    };
  }
  const spanDays = range === "30d" ? 30 : 90;
  const startK = todayK - (spanDays - 1);
  const start = startK * DAY_MS - tz * 60000;
  const prevStart = start - spanDays * DAY_MS;
  const prevEnd = start;
  return { start, end, prevStart, prevEnd, startK, todayK };
}

function buildPaceCurve(
  range: "week" | "month",
  catFlows: FlowRecord[],
  matchesUnit: (f: FlowRecord) => f is FlowRecord & { value: number },
  now: number,
  tz: number,
): PaceCurvePoint[] {
  const b = periodBounds(range, now, tz);
  const pNow = localParts(now, tz);
  const curDays = range === "week" ? 7 : new Date(Date.UTC(pNow.year, pNow.month + 1, 0)).getUTCDate();
  const prevParts = localParts(b.lastStart, tz);
  const prevDays = range === "week" ? 7 : new Date(Date.UTC(prevParts.year, prevParts.month + 1, 0)).getUTCDate();
  const startK = dayKey(b.start, tz);
  const prevStartK = dayKey(b.lastStart, tz);
  const todayIdx = Math.min(curDays - 1, Math.max(0, dayKey(now, tz) - startK));

  const curByIdx = new Array<number>(curDays).fill(0);
  const prevByIdx = new Array<number>(curDays).fill(0);
  let prevTotal = 0;
  for (const f of catFlows) {
    if (!matchesUnit(f)) continue;
    if (f.time >= b.start && f.time < now + DAY_MS) {
      const idx = dayKey(f.time, tz) - startK;
      if (idx >= 0 && idx < curDays) curByIdx[idx]! += f.value;
    } else if (f.time >= b.lastStart && f.time < b.start) {
      const idx = dayKey(f.time, tz) - prevStartK;
      prevTotal += f.value;
      if (idx >= 0 && idx < prevDays) {
        const mapped = Math.min(curDays - 1, idx);
        prevByIdx[mapped]! += f.value;
      }
    }
  }
  const points: PaceCurvePoint[] = [];
  let curAcc = 0;
  let prevAcc = 0;
  for (let i = 0; i < curDays; i += 1) {
    prevAcc += prevByIdx[i]!;
    if (i <= todayIdx) curAcc += curByIdx[i]!;
    points.push({
      label: range === "week" ? WEEKDAY_LABELS[i]! : `${i + 1}`,
      current: i <= todayIdx ? curAcc : null,
      previous: prevAcc,
      ideal: prevTotal > 0 ? Math.round(((prevTotal * (i + 1)) / curDays) * 100) / 100 : 0,
    });
  }
  return points;
}

/** 个人洞察 4 域统一聚合（0 token，严格量纲隔离与样本门槛） */
export function buildAnalytics(
  records: LedgerRecord[],
  archived: string[],
  opts: { range: AnalyticsRange; now: number; tzOffsetMinutes: number },
): AnalyticsView {
  const { range, now, tzOffsetMinutes: tz } = opts;
  const archivedSet = new Set(archived);
  const win = rangeWindow(range, now, tz);
  const { flows: allFlows, plans, doneCheckins } = liveIndex(records);
  const visibleFlows = allFlows.filter((f) => !archivedSet.has(f.category));
  const pv = progressView(records, now, tz, archived);

  const curFlows = visibleFlows.filter((f) => f.time >= win.start && f.time < win.end);
  const prevFlows = visibleFlows.filter((f) => f.time >= win.prevStart && f.time < win.prevEnd);
  const curCheckins = doneCheckins.filter((c) => c.at >= win.start && c.at < win.end);
  const prevCheckins = doneCheckins.filter((c) => c.at >= win.prevStart && c.at < win.prevEnd);

  const activeDaySet = new Set<number>();
  for (const f of curFlows) activeDaySet.add(dayKey(f.time, tz));
  for (const c of curCheckins) activeDaySet.add(dayKey(c.at, tz));

  // 90 天双层日历热力
  const calFlowCount = new Map<number, number>();
  const calCheckinCount = new Map<number, number>();
  const allActiveDays = new Set<number>();
  for (const f of visibleFlows) {
    const dk = dayKey(f.time, tz);
    allActiveDays.add(dk);
    calFlowCount.set(dk, (calFlowCount.get(dk) ?? 0) + 1);
  }
  for (const c of doneCheckins) {
    const dk = dayKey(c.at, tz);
    allActiveDays.add(dk);
    calCheckinCount.set(dk, (calCheckinCount.get(dk) ?? 0) + 1);
  }
  const calendar90d: CalendarDayCell[] = [];
  for (let back = 89; back >= 0; back -= 1) {
    const dk = win.todayK - back;
    const fc = calFlowCount.get(dk) ?? 0;
    const cc = calCheckinCount.get(dk) ?? 0;
    calendar90d.push({ date: dateFromDayKey(dk), flows: fc, checkins: cc, total: fc + cc });
  }

  // 执行域：计划统计（周期内达标天数/配额进度）
  const streakByPlan = new Map(pv.habitHistory.map((h) => [h.planId, h]));
  const totalWindowDays = Math.max(1, win.todayK - win.startK + 1);
  const planStats: AnalyticsPlanStat[] = plans
    .map((p) => {
      const pCheckins = curCheckins.filter((c) => c.planId === p.planId);
      const distinctDays = new Set(pCheckins.map((c) => dayKey(c.at, tz)));
      const hist = streakByPlan.get(p.planId);
      let targetDays: number | null = null;
      let doneDays = distinctDays.size;
      if (isHabitPlan(p) && p.scope === "day") {
        let scheduledDays = 0;
        let metDays = 0;
        const cntByDay = new Map<number, number>();
        for (const c of pCheckins) {
          const dk = dayKey(c.at, tz);
          cntByDay.set(dk, (cntByDay.get(dk) ?? 0) + 1);
        }
        const allowed = p.weekdays && p.weekdays.length > 0 ? new Set(p.weekdays) : null;
        const effStartK = Math.max(win.startK, dayKey(p.ts, tz));
        for (let dk = effStartK; dk <= win.todayK; dk += 1) {
          if (allowed === null || allowed.has(isoWeekday(dk))) {
            scheduledDays += 1;
            if ((cntByDay.get(dk) ?? 0) >= p.timesPerPeriod) metDays += 1;
          }
        }
        targetDays = scheduledDays;
        doneDays = metDays;
      } else if (isHabitPlan(p) && p.scope === "week") {
        const effDays = Math.max(1, win.todayK - Math.max(win.startK, dayKey(p.ts, tz)) + 1);
        targetDays = Math.max(1, Math.round((effDays / 7) * p.timesPerPeriod));
      } else if (isHabitPlan(p) && p.scope === "month" && range === "month") {
        targetDays = p.timesPerPeriod;
      } else if (isHabitPlan(p) && p.scope === "year" && range === "year") {
        targetDays = p.timesPerPeriod;
      }
      const rate = targetDays !== null && targetDays > 0 ? Math.min(1, doneDays / targetDays) : null;
      return {
        planId: p.planId,
        title: p.title,
        scope: p.scope,
        ...(isHabitPlan(p) ? { timesPerPeriod: p.timesPerPeriod } : {}),
        doneDays,
        targetDays,
        rate,
        currentStreak: hist?.currentStreak ?? 0,
        bestStreak: hist?.bestStreak ?? 0,
        streakUnit: hist?.streakUnit ?? (p.scope === "day" ? "day" : "week"),
      };
    })
    .sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1) || b.doneDays - a.doneDays || a.title.localeCompare(b.title));

  // 近 12 周柱状（打卡 + 流水）
  const thisWeekStartTs = weekStart(now, tz);
  const weeklyCheckins12w: WeeklyBarPoint[] = [];
  for (let back = 11; back >= 0; back -= 1) {
    const ws = thisWeekStartTs - back * 7 * DAY_MS;
    const we = ws + 7 * DAY_MS;
    weeklyCheckins12w.push({
      weekStart: dateFromDayKey(dayKey(ws, tz)),
      done: doneCheckins.filter((c) => c.at >= ws && c.at < we).length,
      flows: visibleFlows.filter((f) => f.time >= ws && f.time < we).length,
    });
  }

  // 星期节律（周期内）
  const weekdayAcc = WEEKDAY_LABELS.map((label, idx) => ({ weekday: idx + 1, label, flows: 0, checkins: 0, total: 0 }));
  for (const f of curFlows) {
    const wd = isoWeekday(dayKey(f.time, tz));
    const slot = weekdayAcc[wd - 1]!;
    slot.flows += 1;
    slot.total += 1;
  }
  for (const c of curCheckins) {
    const wd = isoWeekday(dayKey(c.at, tz));
    const slot = weekdayAcc[wd - 1]!;
    slot.checkins += 1;
    slot.total += 1;
  }

  // 指标域：单位隔离面板（严格复用 [win.start, win.end) 与 [win.prevStart, win.prevEnd)，确保滚动 30d/90d 与分类/总览口径一致）
  interface UnitCatAcc {
    count: number;
    total: number;
    valCount: number;
    latest: number | null;
    latestTime: number;
    lastTotal: number;
    lastValCount: number;
  }
  const byUnit = new Map<string, { label: string; cats: Map<string, UnitCatAcc> }>();
  const touchUnitCat = (unitLabel: string, category: string): UnitCatAcc => {
    const norm = unitLabel.toLowerCase();
    let group = byUnit.get(norm);
    if (!group) {
      group = { label: unitLabel, cats: new Map() };
      byUnit.set(norm, group);
    }
    let acc = group.cats.get(category);
    if (!acc) {
      acc = { count: 0, total: 0, valCount: 0, latest: null, latestTime: -Infinity, lastTotal: 0, lastValCount: 0 };
      group.cats.set(category, acc);
    }
    return acc;
  };
  for (const f of visibleFlows) {
    if (f.value === undefined) continue;
    const inCur = f.time >= win.start && f.time < win.end;
    const inPrev = f.time >= win.prevStart && f.time < win.prevEnd;
    if (!inCur && !inPrev) continue;
    const u = f.unit?.trim();
    const unitKey = u && u !== "" ? u : `${f.category}（无单位）`;
    const acc = touchUnitCat(unitKey, f.category);
    if (inCur) {
      acc.count += 1;
      acc.total += f.value;
      acc.valCount += 1;
      if (f.time >= acc.latestTime) {
        acc.latestTime = f.time;
        acc.latest = f.value;
      }
    } else {
      acc.lastTotal += f.value;
      acc.lastValCount += 1;
    }
  }
  const unitPanels: UnitGroupSummary[] = [];
  for (const [normUnit, { label: unit, cats }] of byUnit) {
    const isGauge = GAUGE_UNITS.has(normUnit) || [...cats.keys()].every((c) => GAUGE_CATEGORY_RE.test(c));
    const metricMode: "cumulative" | "gauge" = isGauge ? "gauge" : "cumulative";
    let groupCount = 0;
    let groupTotal = 0;
    let groupValCount = 0;
    let groupLastTotal = 0;
    for (const acc of cats.values()) {
      groupCount += acc.count;
      groupTotal += acc.total;
      groupValCount += acc.valCount;
      groupLastTotal += acc.lastTotal;
    }
    if (metricMode === "gauge" ? groupCount === 0 : groupCount === 0 && groupLastTotal === 0) continue;
    const unitCats: UnitGroupCategory[] = [...cats.entries()]
      .map(([category, acc]) => ({
        category,
        count: acc.count,
        total: acc.total,
        avg: acc.valCount > 0 ? acc.total / acc.valCount : null,
        latest: acc.latest,
        lastPeriodTotal: acc.lastTotal,
        lastPeriodAvg: acc.lastValCount > 0 ? acc.lastTotal / acc.lastValCount : null,
        sharePct: metricMode === "cumulative" && groupTotal > 0 ? Math.round((acc.total / groupTotal) * 100) : 0,
      }))
      .sort((a, b) => b.total - a.total || b.count - a.count || a.category.localeCompare(b.category));
    unitPanels.push({
      unit,
      metricMode,
      count: groupCount,
      total: groupTotal,
      avg: groupValCount > 0 ? groupTotal / groupValCount : null,
      lastPeriodTotal: groupLastTotal,
      categories: unitCats,
    });
  }
  unitPanels.sort((a, b) => b.count - a.count || a.unit.localeCompare(b.unit));

  const flowsByCat = new Map<string, FlowRecord[]>();
  for (const f of visibleFlows) {
    const list = flowsByCat.get(f.category);
    if (list) list.push(f);
    else flowsByCat.set(f.category, [f]);
  }
  const categories: AnalyticsCategorySummary[] = [...flowsByCat.entries()]
    .map(([category, catFlows]) => {
      const inCur = catFlows.filter((f) => f.time >= win.start && f.time < win.end).sort((a, b) => b.time - a.time || b.seq - a.seq);
      const inPrev = catFlows.filter((f) => f.time >= win.prevStart && f.time < win.prevEnd);
      // 优先以当前窗口判定主单位（避免换单位后被旧历史单位清空本期图表）；当期无带单位值时回退全历史
      const curUnitInfo = detectUnitInfo(inCur);
      const unitInfo = curUnitInfo.unit !== undefined ? curUnitInfo : detectUnitInfo(catFlows);
      const metricMode = inferMetricMode(category, unitInfo.unit, curUnitInfo.hasValues || unitInfo.hasValues);
      const primaryNorm = unitInfo.unit?.toLowerCase();
      const matchesUnit = (f: FlowRecord): f is FlowRecord & { value: number } => {
        if (f.value === undefined) return false;
        if (!unitInfo.mixedUnits || primaryNorm === undefined) return true;
        return f.unit?.trim().toLowerCase() === primaryNorm;
      };
      const valuedCur = inCur.filter(matchesUnit);
      const valuedPrev = inPrev.filter(matchesUnit);
      const total = metricMode === "count" ? inCur.length : valuedCur.reduce((s, f) => s + f.value, 0);
      const lastTotal = metricMode === "count" ? inPrev.length : valuedPrev.reduce((s, f) => s + f.value, 0);
      const avg = valuedCur.length > 0 ? valuedCur.reduce((s, f) => s + f.value, 0) / valuedCur.length : null;
      const lastAvg = valuedPrev.length > 0 ? valuedPrev.reduce((s, f) => s + f.value, 0) / valuedPrev.length : null;
      const min = valuedCur.length > 0 ? valuedCur.reduce((m, f) => Math.min(m, f.value), Infinity) : null;
      const max = valuedCur.length > 0 ? valuedCur.reduce((m, f) => Math.max(m, f.value), -Infinity) : null;
      const latest = valuedCur.length > 0 ? valuedCur[0]!.value : null;

      // 信号序列（日粒度，上限近 90 天防 year 视图 SVG 过密；gauge/cumulative 仅计主单位有效点，避免 mixedUnits 制造假 0）
      const sigSpan = Math.min(90, totalWindowDays);
      const sigStartK = win.todayK - (sigSpan - 1);
      const byDay = new Map<number, { count: number; sum: number; valCount: number; topVal: number; topNote?: string }>();
      for (const f of inCur) {
        const dk = dayKey(f.time, tz);
        if (dk < sigStartK || dk > win.todayK) continue;
        const b = byDay.get(dk) ?? { count: 0, sum: 0, valCount: 0, topVal: -Infinity };
        if (metricMode === "count") {
          b.count += 1;
          if (!b.topNote && f.note) b.topNote = f.note;
        } else if (matchesUnit(f)) {
          b.count += 1;
          b.sum += f.value;
          b.valCount += 1;
          if (f.value >= b.topVal) {
            b.topVal = f.value;
            if (f.note) b.topNote = f.note;
          }
        }
        byDay.set(dk, b);
      }
      const rawPoints: { date: string; value: number; count: number; topNote?: string }[] = [];
      for (let dk = sigStartK; dk <= win.todayK; dk += 1) {
        const b = byDay.get(dk);
        const effCount = metricMode === "count" ? (b?.count ?? 0) : (b?.valCount ?? 0);
        const value =
          metricMode === "count"
            ? effCount
            : metricMode === "gauge"
              ? (b && b.valCount > 0 ? b.sum / b.valCount : 0)
              : (b?.sum ?? 0);
        rawPoints.push({
          date: dateFromDayKey(dk),
          value,
          count: effCount,
          ...(b?.topNote ? { topNote: b.topNote } : {}),
        });
      }
      const nonZeroVals = rawPoints.filter((pt) => pt.count > 0).map((pt) => pt.value);
      const mean = nonZeroVals.length > 0 ? nonZeroVals.reduce((s, v) => s + v, 0) / nonZeroVals.length : 0;
      const variance =
        nonZeroVals.length > 0 ? nonZeroVals.reduce((s, v) => s + (v - mean) ** 2, 0) / nonZeroVals.length : 0;
      const std = Math.sqrt(variance);
      const signalSeries: SignalPoint[] = rawPoints.map((pt, i) => {
        const slice = rawPoints.slice(Math.max(0, i - 6), i + 1);
        const denom = metricMode === "gauge" ? slice.filter((x) => x.count > 0) : slice;
        const ma7 = denom.length > 0 ? denom.reduce((s, x) => s + x.value, 0) / denom.length : null;
        const isOutlier = nonZeroVals.length >= 7 && std > 0 && pt.count > 0 && pt.value > mean + 1.5 * std;
        return {
          ...pt,
          ma7: ma7 !== null ? Math.round(ma7 * 100) / 100 : null,
          isOutlier,
        };
      });

      const paceCurve =
        metricMode === "cumulative" && (range === "week" || range === "month")
          ? buildPaceCurve(range, catFlows, matchesUnit, now, tz)
          : null;

      return {
        category,
        metricMode,
        ...(unitInfo.unit !== undefined ? { unit: unitInfo.unit } : {}),
        mixedUnits: unitInfo.mixedUnits,
        count: inCur.length,
        total,
        avg,
        min,
        max,
        latest,
        lastPeriodTotal: lastTotal,
        lastPeriodAvg: lastAvg,
        lastPeriodCount: inPrev.length,
        deltaPct: metricMode === "gauge" ? (avg !== null && lastAvg !== null ? pctDelta(avg, lastAvg) : null) : pctDelta(total, lastTotal),
        paceCurve,
        signalSeries,
      };
    })
    .filter((c) => c.count > 0 || c.lastPeriodCount > 0)
    .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category));

  // 节律域：7×12 活跃打卡矩阵 + 4 时段分布 + 关键习惯带动效应 + 负荷曲线
  const punchcard: PunchcardCell[] = [];
  const punchMap = new Map<string, PunchcardCell>();
  for (let wd = 1; wd <= 7; wd += 1) {
    for (let slot = 0; slot < 12; slot += 1) {
      const cell: PunchcardCell = { weekday: wd, slot, count: 0, flows: 0, checkins: 0 };
      punchcard.push(cell);
      punchMap.set(`${wd}:${slot}`, cell);
    }
  }
  const hourBuckets = { morning: 0, afternoon: 0, evening: 0, night: 0 };
  const recordTime = (ts: number, isCheckin: boolean): void => {
    const dk = dayKey(ts, tz);
    const wd = isoWeekday(dk);
    const hour = new Date(localShift(ts, tz)).getUTCHours();
    const slot = Math.floor(hour / 2);
    const cell = punchMap.get(`${wd}:${slot}`)!;
    cell.count += 1;
    if (isCheckin) cell.checkins += 1;
    else cell.flows += 1;
    if (hour >= 5 && hour < 11) hourBuckets.morning += 1;
    else if (hour >= 11 && hour < 17) hourBuckets.afternoon += 1;
    else if (hour >= 17 && hour < 23) hourBuckets.evening += 1;
    else hourBuckets.night += 1;
  };
  for (const f of curFlows) recordTime(f.time, false);
  for (const c of curCheckins) recordTime(c.at, true);

  // 关键习惯带动效应（全历史活跃打卡日口径，仅计入未作废计划，双侧各 ≥4 天）
  const activePlanIds = new Set(plans.map((p) => p.planId));
  const checkinsByDayPlan = new Map<number, Set<string>>();
  for (const c of doneCheckins) {
    if (!activePlanIds.has(c.planId)) continue;
    const dk = dayKey(c.at, tz);
    let set = checkinsByDayPlan.get(dk);
    if (!set) {
      set = new Set();
      checkinsByDayPlan.set(dk, set);
    }
    set.add(c.planId);
  }
  const observedDays = [...checkinsByDayPlan.keys()];
  const keystoneLifts: KeystoneLiftItem[] = [];
  if (plans.length >= 2 && observedDays.length >= 8) {
    for (const p of plans) {
      let withDays = 0;
      let withoutDays = 0;
      let withOtherSum = 0;
      let withoutOtherSum = 0;
      for (const dk of observedDays) {
        const set = checkinsByDayPlan.get(dk)!;
        if (set.has(p.planId)) {
          withDays += 1;
          withOtherSum += set.size - 1;
        } else {
          withoutDays += 1;
          withoutOtherSum += set.size;
        }
      }
      if (withDays < 4 || withoutDays < 4) continue;
      const withAvgOthers = Math.round((withOtherSum / withDays) * 100) / 100;
      const withoutAvgOthers = Math.round((withoutOtherSum / withoutDays) * 100) / 100;
      const liftAbs = Math.round((withAvgOthers - withoutAvgOthers) * 100) / 100;
      const liftPct = withoutAvgOthers > 0 ? Math.round(((withAvgOthers - withoutAvgOthers) / withoutAvgOthers) * 100) : null;
      keystoneLifts.push({
        planId: p.planId,
        title: p.title,
        withDays,
        withoutDays,
        withAvgOthers,
        withoutAvgOthers,
        liftAbs,
        liftPct,
      });
    }
    keystoneLifts.sort((a, b) => b.liftAbs - a.liftAbs || b.withDays - a.withDays);
  }

  // 负荷曲线（全历史口径，门槛 ≥7 个活跃打卡日，观察当日完成量 vs 次日保持活跃率）
  const checkinCountByDay = new Map<number, number>();
  for (const c of doneCheckins) {
    const dk = dayKey(c.at, tz);
    checkinCountByDay.set(dk, (checkinCountByDay.get(dk) ?? 0) + 1);
  }
  const loadDefs: { bucket: LoadCurveBucket["bucket"]; match: (n: number) => boolean }[] = [
    { bucket: "1–2", match: (n) => n >= 1 && n <= 2 },
    { bucket: "3–4", match: (n) => n >= 3 && n <= 4 },
    { bucket: "5–6", match: (n) => n >= 5 && n <= 6 },
    { bucket: "7+", match: (n) => n >= 7 },
  ];
  const loadCurve: LoadCurveBucket[] = [];
  if (observedDays.length >= 7) {
    for (const def of loadDefs) {
      let days = 0;
      let sum = 0;
      let nextActive = 0;
      let nextEligible = 0;
      for (const dk of observedDays) {
        const cnt = checkinCountByDay.get(dk) ?? 0;
        if (!def.match(cnt)) continue;
        days += 1;
        sum += cnt;
        if (dk < win.todayK) {
          nextEligible += 1;
          if (allActiveDays.has(dk + 1)) nextActive += 1;
        }
      }
      if (days === 0 || nextEligible === 0) continue;
      loadCurve.push({
        bucket: def.bucket,
        days,
        avgCheckins: Math.round((sum / days) * 10) / 10,
        nextDayActiveRate: Math.round((nextActive / nextEligible) * 100),
      });
    }
  }

  // 洞察结论句：复用 progressView 并补充关键习惯结论
  const insights = [...pv.insights];
  const topLift = keystoneLifts[0];
  if (topLift && topLift.liftAbs >= 0.5) {
    insights.unshift(
      `完成「${topLift.title}」的日子里，你其他计划平均多完成 ${topLift.liftAbs} 项（${topLift.withAvgOthers} vs ${topLift.withoutAvgOthers}）`,
    );
  }

  const streaks = calcStreaks(allActiveDays, win.todayK);
  const checkinDaysAll = new Set(doneCheckins.map((c) => dayKey(c.at, tz)));
  const checkinStreakDays = calcStreaks(checkinDaysAll, win.todayK).current;

  return {
    range,
    rangeLabel: RANGE_LABELS[range],
    paceLabel: PACE_LABELS[range],
    overview: {
      activeDays: activeDaySet.size,
      totalCheckins: curCheckins.length,
      totalFlows: curFlows.length,
      streakDays: streaks.current,
      bestStreak: streaks.best,
      checkinStreakDays,
      paceCheckinsDeltaPct: pctDelta(curCheckins.length, prevCheckins.length),
      paceFlowsDeltaPct: pctDelta(curFlows.length, prevFlows.length),
      calendar90d,
      insights: insights.slice(0, 5),
    },
    execution: {
      completion: pv.completion,
      planStats,
      habitMatrix: pv.habitHistory,
      weeklyCheckins12w,
      weekdayRhythm: weekdayAcc,
    },
    metrics: {
      unitPanels,
      categories,
    },
    rhythm: {
      punchcard,
      hourBuckets,
      keystoneLifts: keystoneLifts.slice(0, 8),
      loadCurve,
    },
  };
}
