// 今天页确定性折叠（D7：面板 = 账本折叠，0 token、0 模型调用）。
// 时间语义：tzOffsetMinutes = 「UTC 加多少分钟得当地」（如中国 +480；恰为 -new Date().getTimezoneOffset()）。

import type { CheckinRecord, FlowRecord, LedgerAppend, LedgerRecord, PlanRecord } from "./ledger";
export type { LedgerAppend, LedgerRecord } from "./ledger";

export const DAY_MS = 86400000;

export function localShift(ts: number, tzOffsetMinutes: number): number {
  return ts + tzOffsetMinutes * 60000;
}

export function dayKey(ts: number, tzOffsetMinutes: number): number {
  return Math.floor(localShift(ts, tzOffsetMinutes) / DAY_MS);
}

export function localParts(ts: number, tzOffsetMinutes: number): { year: number; month: number; date: number; weekday: number } {
  const d = new Date(localShift(ts, tzOffsetMinutes));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth(), date: d.getUTCDate(), weekday: d.getUTCDay() };
}

export function dateString(parts: { year: number; month: number; date: number }): string {
  const mm = String(parts.month + 1).padStart(2, "0");
  const dd = String(parts.date).padStart(2, "0");
  return `${parts.year}-${mm}-${dd}`;
}

/** dayKey 已按本地时区取整为本地日序号：直接按 UTC 读年月日，避免负时区二次偏移 -1 天 */
export function dateFromDayKey(k: number): string {
  const d = new Date(k * DAY_MS);
  return dateString({ year: d.getUTCFullYear(), month: d.getUTCMonth(), date: d.getUTCDate() });
}

/** 连续自然日（当前连胜 + 历史最长）：今天未记不打断，昨天起算 */
export function calcStreaks(days: Set<number>, todayK: number): { current: number; best: number } {
  let current = 0;
  let cursor = days.has(todayK) ? todayK : todayK - 1;
  while (days.has(cursor)) {
    current += 1;
    cursor -= 1;
  }
  let best = 0;
  let run = 0;
  let prev: number | null = null;
  for (const k of [...days].sort((a, b) => a - b)) {
    run = prev !== null && k === prev + 1 ? run + 1 : 1;
    best = Math.max(best, run);
    prev = k;
  }
  return { current, best };
}

/** 状态型指标判定（体重/体温/心率/评分等不应求和，应看最新值与均值；不收录“分”，避免把“运动 30 分”误判为评分） */
export const GAUGE_UNITS = new Set(["kg", "公斤", "斤", "lb", "lbs", "℃", "°c", "°f", "bpm", "%"]);
export const GAUGE_CATEGORY_RE = /(体重|体脂|体温|血压|心率|血糖|评分|情绪分|状态分)/;

export type MetricMode = "cumulative" | "gauge" | "count";

export function detectUnitInfo(flows: FlowRecord[]): { unit?: string; mixedUnits: boolean; hasValues: boolean } {
  const counts = new Map<string, { label: string; n: number }>();
  let hasValues = false;
  for (const f of flows) {
    if (f.value !== undefined) hasValues = true;
    const u = f.unit?.trim();
    if (u) {
      const norm = u.toLowerCase();
      const cur = counts.get(norm);
      if (cur) cur.n += 1;
      else counts.set(norm, { label: u, n: 1 });
    }
  }
  if (counts.size === 0) return { mixedUnits: false, hasValues };
  let primary: string | undefined;
  let maxC = 0;
  for (const { label, n } of counts.values()) {
    if (n > maxC) {
      maxC = n;
      primary = label;
    }
  }
  return { ...(primary !== undefined ? { unit: primary } : {}), mixedUnits: counts.size > 1, hasValues };
}

export function inferMetricMode(category: string, unit: string | undefined, hasValues: boolean): MetricMode {
  if (!hasValues) return "count";
  if (unit !== undefined && GAUGE_UNITS.has(unit.toLowerCase())) return "gauge";
  if (GAUGE_CATEGORY_RE.test(category)) return "gauge";
  return "cumulative";
}

/** 周期边界 + 上期同进度对照窗（[lastStart, lastEnd)）：+1ms 保证上期同一毫秒对称计入，同时封顶 start 不跨入本期 */
export function periodBounds(
  period: "today" | "week" | "month" | "year",
  now: number,
  tz: number,
): { start: number; lastStart: number; lastEnd: number } {
  let start: number;
  let lastStart: number;
  if (period === "today") {
    start = localDayStart(now, tz);
    lastStart = start - DAY_MS;
  } else if (period === "week") {
    start = weekStart(now, tz);
    lastStart = start - 7 * DAY_MS;
  } else if (period === "month") {
    const p = localParts(now, tz);
    start = Date.UTC(p.year, p.month, 1) - tz * 60000;
    lastStart = p.month === 0 ? Date.UTC(p.year - 1, 11, 1) - tz * 60000 : Date.UTC(p.year, p.month - 1, 1) - tz * 60000;
  } else {
    const p = localParts(now, tz);
    start = Date.UTC(p.year, 0, 1) - tz * 60000;
    lastStart = Date.UTC(p.year - 1, 0, 1) - tz * 60000;
  }
  const elapsed = Math.max(1, now - start + 1);
  const lastEnd = Math.min(start, lastStart + elapsed);
  return { start, lastStart, lastEnd };
}

export interface TodayPlanView {
  planId: string;
  title: string;
  scope: PlanRecord["scope"];
  due?: string;
  done: boolean;
  checkinTs?: number;
  /**
   * 确定性状态（2026-09-28 用户验收：计划要能区分进行中/未开始/已过期/已完成）：
   * deadline 型看 doneEver + due 与今天的关系；周期型看今日打卡 + 本周期内有无历史打卡。
   */
  state: PlanState;
  /** 当前可撤销的打卡 seq（2026-09-29 语义统一，与产出逻辑对齐）：deadline 型完成 = 全部存活 done 打卡；
   * 周期型今日 done = 今日存活打卡——作废即回退，追加 done:false 无效 */
  doneSeqs?: number[];
  /** 最近 10 条存活 done 打卡（倒序，含非今日，at 定位是哪天打的）——撤历史卡的凭据（2026-09-29） */
  checkins?: { seq: number; at: number }[];
  /** 账本 seq：逾期「跳过」= 作废该 plan 记录（2026-09-29） */
  seq: number;
  /** 完成时刻 = 最新存活 done 打卡的 at（2026-09-29）：已完成视图按它倒序/过滤近 30 天 */
  doneAt?: number;
  /** 今天完成的确定性标记（评审 2026-09-29 #14）：周期型=今日打过卡；deadline 型=最新完成打卡在今天。
   * 与 done 的区别：deadline 的 done=doneEver（上周完成的打卡点 done=true 但 doneToday=false），模型/前端按它归因"今天的完成度" */
  doneToday: boolean;
  /** 习惯计划（2026-09-30 习惯化）：配额与当前周期进度，成对出现。
   * day=今日打卡次数；week/month/year=本期不同本地日数；done=进度 ≥ 配额（跨期自动清零重开） */
  timesPerPeriod?: number;
  periodCount?: number;
  /** 有执行内容（2026-10-17 计划执行内容存储与AI读取）：标记位——全文不进模型面摘要（防膨胀），
   * AI 经 query_ledger what=plan&planId 单查；HTTP 侧（todayView includePlanDetails）额外带 details 全文供前端展开 */
  hasDetails?: boolean;
  /** 执行内容全文（仅 HTTP 面 includePlanDetails=true 时出现；模型面 query_ledger what=today 永不带） */
  details?: string;
  /** 仅在这些星期执行（1=周一 … 7=周日） */
  weekdays?: number[];
}

export type PlanState = "overdue" | "dueToday" | "doing" | "todo" | "upcoming" | "done";

/** 今天页计划的展示顺序：逾期 > 今天截止 > 进行中/待做 > 未开始（未来） > 已完成 */
const STATE_RANK: Record<PlanState, number> = { overdue: 0, dueToday: 1, doing: 2, todo: 3, upcoming: 4, done: 5 };

export interface TodayFlowView {
  seq: number;
  time: number;
  category: string;
  note?: string;
  value?: number;
  unit?: string;
}

export interface TodayView {
  date: string;
  flows: TodayFlowView[];
  plans: TodayPlanView[];
  totalByCategory: { category: string; total: number; count: number }[];
  /** 综合连续活跃天数（流水 ∪ 完成打卡，修复纯打卡用户显示 0 天 Bug） */
  streakDays: number;
  /** 连续打卡天数（仅统计 done 打卡） */
  checkinStreakDays: number;
  /** 今日必做（确定性折叠，无模型依赖）：逾期 > 今日截止 > 覆盖今天的未完成（2026-09-30 目标层级下线，去掉里程碑补位终端） */
  top3: TopItem[];
}

/** 本地周键：该周周一的 dayKey（当地周一为一周之始） */
export function weekKey(ts: number, tzOffsetMinutes: number): number {
  return dayKey(ts, tzOffsetMinutes) - ((localParts(ts, tzOffsetMinutes).weekday + 6) % 7);
}

/** at 是否落在 scope 的「当前周期」（习惯计划的计数窗口，2026-09-30 习惯化）：
 *  day=同本地日；week=同周一键；month/year=同年月 */
export function inCurrentPeriod(scope: "day" | "week" | "month" | "year", at: number, now: number, tzOffsetMinutes: number): boolean {
  switch (scope) {
    case "day":
      return dayKey(at, tzOffsetMinutes) === dayKey(now, tzOffsetMinutes);
    case "week":
      return weekKey(at, tzOffsetMinutes) === weekKey(now, tzOffsetMinutes);
    case "month": {
      const a = localParts(at, tzOffsetMinutes);
      const b = localParts(now, tzOffsetMinutes);
      return a.year === b.year && a.month === b.month;
    }
    case "year":
      return localParts(at, tzOffsetMinutes).year === localParts(now, tzOffsetMinutes).year;
  }
}

/** 习惯计划判定：带配额且周期可续（deadline/ndays 是一次性设计，入口拒绝配额；此处防御性排除）——
 *  类型谓词：命中即 scope ∈ day/week/month/year 且 timesPerPeriod 存在 */
export function isHabitPlan(plan: PlanRecord): plan is PlanRecord & { timesPerPeriod: number; scope: "day" | "week" | "month" | "year" } {
  return (
    plan.timesPerPeriod !== undefined &&
    (plan.scope === "day" || plan.scope === "week" || plan.scope === "month" || plan.scope === "year")
  );
}

/** 习惯计划当前周期进度：day=今日存活 done 打卡次数（"每天 8 杯水"按次）；
 *  week/month/year=本期有存活 done 打卡的不同本地日数（"每周运动三天"按天） */
export function habitPeriodCount(
  plan: PlanRecord,
  live: Array<FlowRecord | PlanRecord | CheckinRecord>,
  now: number,
  tzOffsetMinutes: number,
): number {
  if (!isHabitPlan(plan)) return 0; // 防御：非习惯计划无"本期进度"概念
  if (plan.scope === "day") {
    return live.filter(
      (r): r is CheckinRecord =>
        r.kind === "checkin" && r.done && r.planId === plan.planId && dayKey(r.at, tzOffsetMinutes) === dayKey(now, tzOffsetMinutes),
    ).length;
  }
  const days = new Set<number>();
  for (const r of live) {
    if (r.kind !== "checkin" || !r.done || r.planId !== plan.planId) continue;
    if (inCurrentPeriod(plan.scope, r.at, now, tzOffsetMinutes)) days.add(dayKey(r.at, tzOffsetMinutes));
  }
  return days.size;
}

/** 星期约束判定（1=周一 … 7=周日）：未设置 weekdays 时恒为 true */
export function planMatchesTodayWeekday(plan: Pick<PlanRecord, "weekdays">, now: number, tzOffsetMinutes: number): boolean {
  if (!plan.weekdays || plan.weekdays.length === 0) return true;
  const jsDay = localParts(now, tzOffsetMinutes).weekday; // 0=周日 … 6=周六
  const isoDay = jsDay === 0 ? 7 : jsDay;
  return plan.weekdays.includes(isoDay);
}

/** 计划是否覆盖"今天"：scope 决定周期（创建 ts = 周期锚点）；
 *  习惯计划（timesPerPeriod）跨周期续期，永远覆盖今天（2026-09-30 习惯化）；设置了 weekdays 则再按今天星期过滤 */
export function planScopeCoversToday(plan: PlanRecord, now: number, tzOffsetMinutes: number): boolean {
  if (!planMatchesTodayWeekday(plan, now, tzOffsetMinutes)) return false;
  if (isHabitPlan(plan)) return true;
  const todayKey = dayKey(now, tzOffsetMinutes);
  const createdKey = dayKey(plan.ts, tzOffsetMinutes);
  switch (plan.scope) {
    case "day":
      return createdKey === todayKey;
    case "week":
      return weekKey(plan.ts, tzOffsetMinutes) === weekKey(now, tzOffsetMinutes);
    case "month": {
      const a = localParts(plan.ts, tzOffsetMinutes);
      const b = localParts(now, tzOffsetMinutes);
      return a.year === b.year && a.month === b.month;
    }
    case "year":
      return localParts(plan.ts, tzOffsetMinutes).year === localParts(now, tzOffsetMinutes).year;
    case "ndays":
      return todayKey - createdKey >= 0 && todayKey - createdKey < Math.max(1, plan.ndays ?? 1);
    case "deadline":
      return typeof plan.due === "string" && plan.due >= dateString(localParts(now, tzOffsetMinutes));
  }
}

export function todayView(records: LedgerRecord[], now: number, tzOffsetMinutes = 0, options?: { includePlanDetails?: boolean }): TodayView {
  // 单遍 O(N) 索引（2026-12-25 Phase 3）：淘汰原 O(P×N) 多次全量扫账本
  const voidedSeqs = new Set<number>();
  for (const r of records) {
    if (r.kind === "void") voidedSeqs.add(r.targetSeq);
  }
  const todayK = dayKey(now, tzOffsetMinutes);
  const todayStr = dateString(localParts(now, tzOffsetMinutes));
  const flows: TodayFlowView[] = [];
  const totals = new Map<string, { total: number; count: number }>();
  const daysWithActive = new Set<number>();
  const daysWithCheckin = new Set<number>();
  const activePlans: PlanRecord[] = [];
  const doneEver = new Set<string>();
  const doneSeqsByPlan = new Map<string, number[]>();
  const lastDoneAt = new Map<string, number>();
  const checkinsByPlan = new Map<string, CheckinRecord[]>();
  const todayCheckinsByPlan = new Map<string, CheckinRecord[]>();

  for (const r of records) {
    if (r.kind === "void" || voidedSeqs.has(r.seq)) continue;
    if (r.kind === "event") {
      const k = dayKey(r.time, tzOffsetMinutes);
      daysWithActive.add(k);
      if (k === todayK) {
        flows.push({
          seq: r.seq,
          time: r.time,
          category: r.category,
          ...(r.note !== undefined ? { note: r.note } : {}),
          ...(r.value !== undefined ? { value: r.value } : {}),
          ...(r.unit !== undefined ? { unit: r.unit } : {}),
        });
        const entry = totals.get(r.category) ?? { total: 0, count: 0 };
        entry.total += r.value ?? 0;
        entry.count += 1;
        totals.set(r.category, entry);
      }
    } else if (r.kind === "plan") {
      activePlans.push(r);
    } else if (r.kind === "checkin" && r.done) {
      const ck = dayKey(r.at, tzOffsetMinutes);
      daysWithActive.add(ck);
      daysWithCheckin.add(ck);
      doneEver.add(r.planId);
      const seqs = doneSeqsByPlan.get(r.planId);
      if (seqs) seqs.push(r.seq);
      else doneSeqsByPlan.set(r.planId, [r.seq]);
      const list = checkinsByPlan.get(r.planId);
      if (list) list.push(r);
      else checkinsByPlan.set(r.planId, [r]);
      if (ck === todayK) {
        const tlist = todayCheckinsByPlan.get(r.planId);
        if (tlist) tlist.push(r);
        else todayCheckinsByPlan.set(r.planId, [r]);
      }
      const prevLast = lastDoneAt.get(r.planId) ?? 0;
      if (r.at > prevLast) lastDoneAt.set(r.planId, r.at);
    }
  }

  flows.sort((a, b) => a.time - b.time || a.seq - b.seq);

  const overdueTop: TopItem[] = [];
  const dueTodayTop: TopItem[] = [];
  const todayTop: TopItem[] = [];
  const plans: TodayPlanView[] = [];
  const topItemFor = (plan: PlanRecord, kind: TopItem["kind"], progress?: string): TopItem => ({
    kind,
    title: plan.title,
    planId: plan.planId,
    ...(plan.due !== undefined ? { due: plan.due } : {}),
    ...(plan.details !== undefined ? { hasDetails: true } : {}),
    ...(progress !== undefined ? { progress } : {}),
  });

  for (const plan of activePlans) {
    const habit = isHabitPlan(plan);
    const allCheckins = checkinsByPlan.get(plan.planId) ?? [];
    const todayCheckins = todayCheckinsByPlan.get(plan.planId) ?? [];
    const weekdayOk = planMatchesTodayWeekday(plan, now, tzOffsetMinutes);

    let periodCount: number | undefined;
    if (habit) {
      if (plan.scope === "day") {
        periodCount = todayCheckins.length;
      } else {
        const days = new Set<number>();
        for (const c of allCheckins) {
          if (inCurrentPeriod(plan.scope, c.at, now, tzOffsetMinutes)) days.add(dayKey(c.at, tzOffsetMinutes));
        }
        periodCount = days.size;
      }
    }

    // 同步单遍计算 Top3（不再二次扫全账本）
    if (plan.scope === "deadline") {
      if (!doneEver.has(plan.planId) && plan.due !== undefined) {
        if (plan.due < todayStr) overdueTop.push(topItemFor(plan, "overdue"));
        else if (plan.due === todayStr && todayCheckins.length === 0) dueTodayTop.push(topItemFor(plan, "dueToday"));
      }
    } else if (habit) {
      if (weekdayOk && (periodCount ?? 0) < (plan.timesPerPeriod ?? 1)) {
        todayTop.push(topItemFor(plan, "today", `${periodCount ?? 0}/${plan.timesPerPeriod}`));
      }
    } else if (planScopeCoversToday(plan, now, tzOffsetMinutes) && todayCheckins.length === 0) {
      todayTop.push(topItemFor(plan, "today"));
    }

    // 刻意口径（2026-12-25 Phase 2 评审采纳）：habit 计划在非执行日仍保留在 todayView.plans（便于查周进度与补卡），
    // 仅由上方 weekdayOk 控制是否进入「今日必做」top3
    if (plan.scope !== "deadline" && !habit && !planScopeCoversToday(plan, now, tzOffsetMinutes)) continue;

    const quotaMet = habit && (periodCount ?? 0) >= (plan.timesPerPeriod ?? 1);
    const doneToday = habit ? quotaMet : plan.scope === "deadline" ? doneEver.has(plan.planId) : todayCheckins.length > 0;
    const last = todayCheckins.length > 0 ? [...todayCheckins].sort((a, b) => b.at - a.at)[0] : undefined;
    let state: PlanState;
    if (habit) {
      state = quotaMet ? "done" : (periodCount ?? 0) > 0 ? "doing" : "todo";
    } else if (plan.scope === "deadline") {
      if (doneEver.has(plan.planId)) state = "done";
      else if (plan.due !== undefined && plan.due < todayStr) state = "overdue";
      else if (plan.due === todayStr) state = "dueToday";
      else state = "upcoming";
    } else if (doneToday) {
      state = "done";
    } else {
      const hasPriorInPeriod = allCheckins.some((c) => {
        if (dayKey(c.at, tzOffsetMinutes) === todayK) return false;
        if (plan.scope === "ndays") return planScopeCoversToday(plan, c.at, tzOffsetMinutes);
        return inCurrentPeriod(plan.scope as "day" | "week" | "month" | "year", c.at, now, tzOffsetMinutes);
      });
      state = hasPriorInPeriod ? "doing" : "todo";
    }
    const lastDone = lastDoneAt.get(plan.planId);
    if (state === "done" && (lastDone ?? 0) < now - 30 * DAY_MS) continue;
    const doneTodayFlag = habit
      ? todayCheckins.length > 0
      : plan.scope === "deadline"
        ? lastDone !== undefined && dayKey(lastDone, tzOffsetMinutes) === todayK
        : doneToday;

    plans.push({
      planId: plan.planId,
      title: plan.title,
      scope: plan.scope,
      ...(plan.due !== undefined ? { due: plan.due } : {}),
      done: doneToday,
      ...(last !== undefined ? { checkinTs: last.at } : {}),
      state,
      ...(habit ? { timesPerPeriod: plan.timesPerPeriod, periodCount } : {}),
      ...(state === "done"
        ? {
            doneSeqs:
              plan.scope === "deadline"
                ? (doneSeqsByPlan.get(plan.planId) ?? [])
                : todayCheckins.map((c) => c.seq),
          }
        : {}),
      ...(allCheckins.length > 0
        ? {
            checkins: [...allCheckins]
              .sort((a, b) => b.at - a.at || b.seq - a.seq)
              .slice(0, 10)
              .map((c) => ({ seq: c.seq, at: c.at })),
          }
        : {}),
      seq: plan.seq,
      ...(state === "done" ? { doneAt: lastDone } : {}),
      doneToday: doneTodayFlag,
      ...(plan.details !== undefined
        ? options?.includePlanDetails === true
          ? { hasDetails: true, details: plan.details }
          : { hasDetails: true }
        : {}),
      ...(plan.weekdays !== undefined && plan.weekdays.length > 0 ? { weekdays: plan.weekdays } : {}),
    });
  }

  plans.sort((a, b) => STATE_RANK[a.state] - STATE_RANK[b.state] || a.planId.localeCompare(b.planId));

  const totalByCategory = [...totals.entries()]
    .map(([category, { total, count }]) => ({ category, total, count }))
    .sort((a, b) => b.total - a.total || (a.category < b.category ? -1 : 1));

  const streakDays = calcStreaks(daysWithActive, todayK).current;
  const checkinStreakDays = calcStreaks(daysWithCheckin, todayK).current;

  return {
    date: todayStr,
    flows,
    plans,
    totalByCategory,
    streakDays,
    checkinStreakDays,
    top3: [...overdueTop, ...dueTodayTop, ...todayTop].slice(0, 3),
  };
}

// ── 计划/打卡折叠共用（2026-09-30 目标层级下线：goal 树折叠整体移除，历史 goal 行在投影层不可见） ──

/** 剔除 void 记录本身（top3 共用；与 todayView 同语义） */
function liveRecords(records: LedgerRecord[]): Array<FlowRecord | PlanRecord | CheckinRecord> {
  const voided = new Set(
    records.filter((r): r is Extract<LedgerRecord, { kind: "void" }> => r.kind === "void").map((r) => r.targetSeq),
  );
  return records.filter((r) => r.kind !== "void" && !voided.has(r.seq)) as Array<FlowRecord | PlanRecord | CheckinRecord>;
}

/** 存活 done 打卡的 planId 集合（doneEver 语义：打过一次就算）——top3 共用 */
function liveDoneEver(live: LedgerRecord[]): Set<string> {
  const set = new Set<string>();
  for (const r of live) {
    if (r.kind === "checkin" && r.done) set.add(r.planId);
  }
  return set;
}

export interface TopItem {
  kind: "overdue" | "dueToday" | "today";
  title: string;
  planId?: string;
  due?: string;
  /** 习惯计划当前周期进度（如 "2/3"；2026-09-30 习惯化） */
  progress?: string;
  /** 有执行内容（2026-10-17 计划执行内容存储与AI读取）：AI 见标记后 what=plan 单查全文 */
  hasDetails?: boolean;
}

/** 今日必做 Top3（确定性，0 模型）：逾期 > 今日截止 > 覆盖今天的未完成 */
export function top3(records: LedgerRecord[], now: number, tzOffsetMinutes: number): TopItem[] {
  const live = liveRecords(records);
  const todayStr = dateString(localParts(now, tzOffsetMinutes));
  const todayK = dayKey(now, tzOffsetMinutes);
  const doneEver = liveDoneEver(live);
  const doneToday = new Set<string>();
  for (const r of live) {
    if (r.kind !== "checkin" || !r.done) continue;
    if (dayKey(r.at, tzOffsetMinutes) === todayK) doneToday.add(r.planId);
  }

  const itemFor = (plan: PlanRecord, kind: TopItem["kind"]): TopItem => ({
    kind,
    title: plan.title,
    planId: plan.planId,
    ...(plan.due !== undefined ? { due: plan.due } : {}),
    ...(plan.details !== undefined ? { hasDetails: true } : {}),
  });

  const overdue: TopItem[] = [];
  const dueToday: TopItem[] = [];
  const todayItems: TopItem[] = [];
  for (const r of live) {
    if (r.kind !== "plan") continue;
    if (r.scope === "deadline") {
      if (doneEver.has(r.planId) || r.due === undefined) continue; // 已完成/无 due 不进
      if (r.due < todayStr) overdue.push(itemFor(r, "overdue"));
      else if (r.due === todayStr && !doneToday.has(r.planId)) dueToday.push(itemFor(r, "dueToday"));
      continue;
    }
    // 习惯计划：本期配额未达且满足星期约束 → 进"今天"桶并带进度；已达或非今日星期 → 不进
    if (isHabitPlan(r)) {
      if (!planMatchesTodayWeekday(r, now, tzOffsetMinutes)) continue;
      const count = habitPeriodCount(r, live, now, tzOffsetMinutes);
      if (count < (r.timesPerPeriod ?? 1)) todayItems.push({ ...itemFor(r, "today"), progress: `${count}/${r.timesPerPeriod}` });
      continue;
    }
    if (planScopeCoversToday(r, now, tzOffsetMinutes) && !doneToday.has(r.planId)) todayItems.push(itemFor(r, "today"));
  }

  return [...overdue, ...dueToday, ...todayItems].slice(0, 3);
}

// ── 批次 4：分类页与进步页（D7.2 / D11.3，全部确定性折叠） ──────────────

export function activeFlows(records: LedgerRecord[]): FlowRecord[] {
  const voided = new Set(
    records.filter((r): r is Extract<LedgerRecord, { kind: "void" }> => r.kind === "void").map((r) => r.targetSeq),
  );
  return records.filter(
    (r): r is FlowRecord => r.kind === "event" && !voided.has(r.seq),
  );
}

export function localDayStart(now: number, tz: number): number {
  const k = dayKey(now, tz);
  return k * DAY_MS - tz * 60000;
}

export function weekStart(now: number, tz: number): number {
  const { weekday } = localParts(now, tz);
  return localDayStart(now, tz) - ((weekday + 6) % 7) * DAY_MS;
}

export interface CategoryStat {
  category: string;
  lastTs: number;
  count: number;
}

/** 分类即维度：目录从实际记过的流水动态长出；归档分类剔除 */
export function listCategories(records: LedgerRecord[], archived: string[]): CategoryStat[] {
  const byCategory = new Map<string, CategoryStat>();
  for (const flow of activeFlows(records)) {
    const stat = byCategory.get(flow.category) ?? { category: flow.category, lastTs: 0, count: 0 };
    stat.lastTs = Math.max(stat.lastTs, flow.time);
    stat.count += 1;
    byCategory.set(flow.category, stat);
  }
  return [...byCategory.values()]
    .filter((stat) => !archived.includes(stat.category))
    .sort((a, b) => b.lastTs - a.lastTs);
}

export interface CategoryValueStats {
  avg: number;
  min: number;
  max: number;
  latest: number;
  latestTime: number;
}

export interface CategoryPeriodView {
  period: "today" | "week" | "month" | "year";
  category: string;
  count: number;
  total: number;
  /** 近 30 天（本地日）序列，全史流水折叠、不受 period 截断；缺日补零 */
  daily: { date: string; count: number; total: number; avg: number | null }[];
  /** 周期内明细（时间倒序，封顶 200） */
  flows: TodayFlowView[];
  /** 上一同长周期截至同进度的对照（归因与环比数据源，消除未完周期假暴跌） */
  lastPeriod: { count: number; total: number; avg: number | null };
  /** 本分类历史连续天数（独立于 period 切片） */
  streakDays: number;
  /** 主单位（最高频非空 unit）与是否存在多单位混用 */
  unit?: string;
  mixedUnits: boolean;
  /** 指标语义：cumulative 累计型（金额/时长/里程）| gauge 状态型（体重/评分，不求和）| count 纯频次 */
  metricMode: MetricMode;
  /** 周期内数值统计（仅存在数值记录时提供） */
  stats: CategoryValueStats | null;
}

export function categoryView(
  records: LedgerRecord[],
  input: { category: string; period: CategoryPeriodView["period"]; now: number; tzOffsetMinutes: number },
): CategoryPeriodView {
  const { category, period, now } = input;
  const tz = input.tzOffsetMinutes;
  const { start, lastStart, lastEnd } = periodBounds(period, now, tz);

  // 全史该分类流水（daily 30 天序列与 streak 必须脱离 period 截断）
  const catFlows = activeFlows(records).filter((f) => f.category === category);
  const inPeriod = catFlows.filter((f) => f.time >= start && f.time < now + DAY_MS);
  const count = inPeriod.length;

  const unitInfo = detectUnitInfo(catFlows);
  const metricMode = inferMetricMode(category, unitInfo.unit, unitInfo.hasValues);
  const primaryUnitNorm = unitInfo.mixedUnits && unitInfo.unit !== undefined ? unitInfo.unit.toLowerCase() : null;
  // 混用单位时数值聚合严格只计主单位（绝不把 68kg 与 136斤 混算）；count/flows 保留全量记录
  const matchesPrimaryUnit = (f: FlowRecord): boolean =>
    f.value !== undefined && (primaryUnitNorm === null || (f.unit?.trim().toLowerCase() ?? "") === primaryUnitNorm);
  const total = inPeriod.reduce((sum, f) => sum + (matchesPrimaryUnit(f) ? (f.value ?? 0) : 0), 0);

  // 单遍按本地日归桶，避免 30 次全量 filter
  const byDay = new Map<number, { count: number; total: number; valCount: number }>();
  const catDayKeys = new Set<number>();
  for (const f of catFlows) {
    const k = dayKey(f.time, tz);
    catDayKeys.add(k);
    const cur = byDay.get(k) ?? { count: 0, total: 0, valCount: 0 };
    cur.count += 1;
    if (matchesPrimaryUnit(f)) {
      cur.total += f.value!;
      cur.valCount += 1;
    }
    byDay.set(k, cur);
  }

  const todayK = dayKey(now, tz);
  const daily: CategoryPeriodView["daily"] = [];
  for (let back = 29; back >= 0; back -= 1) {
    const k = todayK - back;
    const bucket = byDay.get(k);
    daily.push({
      date: dateFromDayKey(k),
      count: bucket?.count ?? 0,
      total: bucket?.total ?? 0,
      avg: bucket && bucket.valCount > 0 ? bucket.total / bucket.valCount : null,
    });
  }

  const sortedPeriod = [...inPeriod].sort((a, b) => b.time - a.time || b.seq - a.seq);
  const valuedPeriod = sortedPeriod.filter((f): f is FlowRecord & { value: number } => matchesPrimaryUnit(f));
  const stats: CategoryValueStats | null =
    valuedPeriod.length > 0
      ? {
          avg: valuedPeriod.reduce((s, f) => s + f.value, 0) / valuedPeriod.length,
          min: valuedPeriod.reduce((m, f) => Math.min(m, f.value), Infinity),
          max: valuedPeriod.reduce((m, f) => Math.max(m, f.value), -Infinity),
          latest: valuedPeriod[0]!.value,
          latestTime: valuedPeriod[0]!.time,
        }
      : null;

  const flows = sortedPeriod.slice(0, 200).map(({ seq, time, category: c, note, value, unit }) => ({
    seq,
    time,
    category: c,
    ...(note !== undefined ? { note } : {}),
    ...(value !== undefined ? { value } : {}),
    ...(unit !== undefined ? { unit } : {}),
  }));

  const lastPeriodFlows = catFlows.filter((f) => f.time >= lastStart && f.time < lastEnd);
  const lastValued = lastPeriodFlows.filter((f): f is FlowRecord & { value: number } => matchesPrimaryUnit(f));
  const lastTotal = lastValued.reduce((sum, f) => sum + f.value, 0);
  const lastPeriod = {
    count: lastPeriodFlows.length,
    total: lastTotal,
    avg: lastValued.length > 0 ? lastTotal / lastValued.length : null,
  };

  return {
    period,
    category,
    count,
    total,
    daily,
    flows,
    lastPeriod,
    streakDays: calcStreaks(catDayKeys, todayK).current,
    ...(unitInfo.unit !== undefined ? { unit: unitInfo.unit } : {}),
    mixedUnits: unitInfo.mixedUnits,
    metricMode,
    stats,
  };
}

export interface UnitGroupCategory {
  category: string;
  count: number;
  total: number;
  avg: number | null;
  latest: number | null;
  lastPeriodTotal: number;
  lastPeriodAvg: number | null;
  sharePct: number;
}

export interface UnitGroupSummary {
  unit: string;
  metricMode: "cumulative" | "gauge";
  count: number;
  total: number;
  avg: number | null;
  lastPeriodTotal: number;
  categories: UnitGroupCategory[];
}

export interface PanelsOverviewView {
  period: "today" | "week" | "month" | "year";
  count: number;
  activeCategories: number;
  streakDays: number;
  /** 近 30 天全分类汇总（仅按笔数计数，严禁跨量纲相加） */
  daily: { date: string; count: number }[];
  flows: TodayFlowView[];
  /** 上期同进度总笔数 */
  lastPeriod: { count: number };
  /** 严格按单位隔离分组的数值汇总（如 ¥ 一组、分钟一组、kg 一组，永不混加） */
  unitGroups: UnitGroupSummary[];
}

/** 盘面「全部」视图单遍 O(N) 聚合：取代前端 N+1 并发拉取，并彻底禁止跨量纲混加 */
export function allCategoriesView(
  records: LedgerRecord[],
  archived: string[],
  input: { period: PanelsOverviewView["period"]; now: number; tzOffsetMinutes: number },
): PanelsOverviewView {
  const { period, now, tzOffsetMinutes: tz } = input;
  const { start, lastStart, lastEnd } = periodBounds(period, now, tz);
  const archivedSet = new Set(archived);
  const visible = activeFlows(records).filter((f) => !archivedSet.has(f.category));

  const todayK = dayKey(now, tz);
  const allDays = new Set<number>();
  const dayCounts = new Map<number, number>();
  const inPeriod: FlowRecord[] = [];
  let lastCount = 0;

  // 同单位隔离归桶（只统计带 unit 且有 value 的记录；无单位数值按分类+「无单位」独立归组避免混加）
  interface CatAcc {
    count: number;
    total: number;
    valCount: number;
    latest: number | null;
    latestTime: number;
    lastTotal: number;
    lastValCount: number;
  }
  const byUnit = new Map<string, { label: string; cats: Map<string, CatAcc> }>();
  const activeCatSet = new Set<string>();

  const touchUnitCat = (unitLabel: string, category: string): CatAcc => {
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

  for (const f of visible) {
    const k = dayKey(f.time, tz);
    allDays.add(k);
    dayCounts.set(k, (dayCounts.get(k) ?? 0) + 1);
    const inCur = f.time >= start && f.time < now + DAY_MS;
    const inLast = f.time >= lastStart && f.time < lastEnd;
    if (inCur) {
      inPeriod.push(f);
      activeCatSet.add(f.category);
    } else if (inLast) {
      lastCount += 1;
    }
    if (f.value !== undefined && (inCur || inLast)) {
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
  }

  const daily: { date: string; count: number }[] = [];
  for (let back = 29; back >= 0; back -= 1) {
    const k = todayK - back;
    daily.push({ date: dateFromDayKey(k), count: dayCounts.get(k) ?? 0 });
  }

  const flows = inPeriod
    .sort((a, b) => b.time - a.time || b.seq - a.seq)
    .slice(0, 200)
    .map(({ seq, time, category: c, note, value, unit }) => ({
      seq,
      time,
      category: c,
      ...(note !== undefined ? { note } : {}),
      ...(value !== undefined ? { value } : {}),
      ...(unit !== undefined ? { unit } : {}),
    }));

  const unitGroups: UnitGroupSummary[] = [];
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
    // 状态型组本期无数据时跳过（不渲染全 “—” 空卡）；累计型组若双期都 0 则跳过
    if (metricMode === "gauge" ? groupCount === 0 : groupCount === 0 && groupLastTotal === 0) continue;
    const categories: UnitGroupCategory[] = [...cats.entries()]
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
    unitGroups.push({
      unit,
      metricMode,
      count: groupCount,
      total: groupTotal,
      avg: groupValCount > 0 ? groupTotal / groupValCount : null,
      lastPeriodTotal: groupLastTotal,
      categories,
    });
  }
  unitGroups.sort((a, b) => b.count - a.count || a.unit.localeCompare(b.unit));

  return {
    period,
    count: inPeriod.length,
    activeCategories: activeCatSet.size,
    streakDays: calcStreaks(allDays, todayK).current,
    daily,
    flows,
    lastPeriod: { count: lastCount },
    unitGroups,
  };
}

export interface HabitWeekCell {
  weekStart: string;
  doneDays: number;
  /** 本周目标天数（仅 day/week 习惯有周目标；month/year 习惯为 null，不做失真折算） */
  target: number | null;
  met: boolean;
}

export interface HabitHistoryRow {
  planId: string;
  title: string;
  scope: "day" | "week" | "month" | "year";
  timesPerPeriod: number;
  currentStreak: number;
  bestStreak: number;
  /** 连胜单位：day=连续达标日（day 习惯，跳过非执行星期）| week=连续达标周（week/month/year 习惯） */
  streakUnit: "day" | "week";
  weeks: HabitWeekCell[];
}

export interface ProgressView {
  /** 综合连续活跃天数（流水 ∪ 完成打卡） */
  streakDays: number;
  /** 连续打卡天数（仅完成打卡） */
  checkinStreakDays: number;
  /** 本周计划完成率（真实本周口径：含本周已完成 deadline/周期计划与习惯配额进度） */
  completion: { done: number; total: number; rate: number };
  /** 分类周环比（截至本周同进度 vs 上周同进度；保留上周有记录本周归零的分类） */
  weekOverWeek: { category: string; thisWeek: number; lastWeek: number; deltaPct: number | null }[];
  /** 近 14 天（本地日）全分类流水与打卡数 */
  trend14: { date: string; count: number; checkins: number }[];
  /** 历史最长连续活跃天数 */
  bestStreak: number;
  /** 近 8 周 done 打卡数（weekStart = 该周周一 YYYY-MM-DD） */
  weeklyDone8w: { weekStart: string; done: number }[];
  /** 近 7 个历史完整周中实际已开始使用的有效周数（防新手均值硬除 7） */
  activePriorWeeks: number;
  /** 习惯计划近 8 周达标历史矩阵（修复 D13 跨期重置后往期达标不可见） */
  habitHistory: HabitHistoryRow[];
  /** 活跃时段分布（流水 ∪ 打卡，本地时）：morning 05-11 / afternoon 11-17 / evening 17-23 / night 23-05 */
  hourBuckets: { morning: number; afternoon: number; evening: number; night: number };
  /** 记录最多的分类 */
  topCategory: { category: string; count: number } | null;
  /** 作废（更正）过的流水笔数 */
  voidedFlows: number;
  /** 行为模式结论句（有信号才生成；空数组 = 数据还太少） */
  insights: string[];
}

export function progressView(
  records: LedgerRecord[],
  now: number,
  tzOffsetMinutes: number,
  archived: string[] = [],
): ProgressView {
  const tz = tzOffsetMinutes;
  const flows = activeFlows(records);
  const archivedSet = new Set(archived);
  const todayK = dayKey(now, tz);
  const todayStr = dateFromDayKey(todayK);

  const voided = new Set(records.filter((r) => r.kind === "void").map((r) => (r as Extract<LedgerRecord, { kind: "void" }>).targetSeq));
  const live = records.filter((r) => r.kind !== "void" && !voided.has(r.seq));
  const allPlans = live.filter((r): r is PlanRecord => r.kind === "plan");
  const allDoneCheckins = live.filter((r): r is CheckinRecord => r.kind === "checkin" && r.done);

  // 综合活跃连胜（流水 ∪ 打卡）+ 纯打卡连胜
  const activeDays = new Set<number>();
  const checkinDays = new Set<number>();
  for (const f of flows) activeDays.add(dayKey(f.time, tz));
  for (const c of allDoneCheckins) {
    const ck = dayKey(c.at, tz);
    activeDays.add(ck);
    checkinDays.add(ck);
  }
  const { current: streakDays, best: bestStreak } = calcStreaks(activeDays, todayK);
  const checkinStreakDays = calcStreaks(checkinDays, todayK).current;

  // 本周计划完成率（真实本周口径 O(N)：复用 checkinsByPlan，不二次扫账本）
  const weekStartTs = weekStart(now, tz);
  const weekEndTs = weekStartTs + 7 * DAY_MS;
  const weekStartK = dayKey(weekStartTs, tz);
  const weekSundayStr = dateFromDayKey(weekStartK + 6);
  const elapsedWeek = Math.max(1, now - weekStartTs + 1);

  const checkinsByPlan = new Map<string, CheckinRecord[]>();
  for (const c of allDoneCheckins) {
    const list = checkinsByPlan.get(c.planId);
    if (list) list.push(c);
    else checkinsByPlan.set(c.planId, [c]);
  }

  let compTotal = 0;
  let compDone = 0;
  for (const p of allPlans) {
    const pCheckins = checkinsByPlan.get(p.planId) ?? [];
    if (isHabitPlan(p)) {
      if (p.scope === "day") {
        // 非执行日（如周二看一三五习惯）不计入分母拖低完成率
        if (!planMatchesTodayWeekday(p, now, tz)) continue;
        compTotal += 1;
        const todayCnt = pCheckins.filter((c) => dayKey(c.at, tz) === todayK).length;
        if (todayCnt >= p.timesPerPeriod) compDone += 1;
      } else if (p.scope === "week") {
        compTotal += 1;
        const wDays = new Set<number>();
        for (const c of pCheckins) {
          if (c.at >= weekStartTs && c.at < weekEndTs) wDays.add(dayKey(c.at, tz));
        }
        if (wDays.size >= p.timesPerPeriod) compDone += 1;
      }
      // month/year 跨多周习惯不强行压进「本周」完成率分母，改在习惯历史与今天页追踪
    } else if (p.scope === "deadline") {
      const doneEver = pCheckins.length > 0;
      const lastDone = doneEver ? Math.max(...pCheckins.map((c) => c.at)) : 0;
      const relevant = (!doneEver && p.due !== undefined && p.due <= weekSundayStr) || (doneEver && lastDone >= weekStartTs && lastDone < weekEndTs);
      if (relevant) {
        compTotal += 1;
        if (doneEver) compDone += 1;
      }
    } else {
      const createdThisWeek = p.ts >= weekStartTs && p.ts < weekEndTs;
      const relevant = createdThisWeek || planScopeCoversToday(p, now, tz);
      if (relevant) {
        compTotal += 1;
        // month/year 非习惯计划若本周期前几周已打卡，仍计完成；其余查本周打卡
        const met =
          p.scope === "month" || p.scope === "year"
            ? pCheckins.some((c) => inCurrentPeriod(p.scope as "month" | "year", c.at, now, tz))
            : pCheckins.some((c) => c.at >= weekStartTs && c.at < weekEndTs);
        if (met) compDone += 1;
      }
    }
  }
  const completion = { done: compDone, total: compTotal, rate: compTotal === 0 ? 0 : compDone / compTotal };

  // 分类周环比（同进度对照 + 剔除已归档分类 + 保留上周有记录本周归零的未归档分类）
  const lastWeekStartTs = weekStartTs - 7 * DAY_MS;
  const lastWeekPaceEnd = Math.min(weekStartTs, lastWeekStartTs + elapsedWeek);
  const thisWeekCounts = new Map<string, number>();
  const lastWeekCounts = new Map<string, number>();
  for (const f of flows) {
    if (archivedSet.has(f.category)) continue;
    if (f.time >= weekStartTs && f.time < now + DAY_MS) {
      thisWeekCounts.set(f.category, (thisWeekCounts.get(f.category) ?? 0) + 1);
    } else if (f.time >= lastWeekStartTs && f.time < lastWeekPaceEnd) {
      lastWeekCounts.set(f.category, (lastWeekCounts.get(f.category) ?? 0) + 1);
    }
  }
  const wowCategories = new Set([...thisWeekCounts.keys(), ...lastWeekCounts.keys()]);
  const weekOverWeek = [...wowCategories]
    .map((category) => {
      const thisWeek = thisWeekCounts.get(category) ?? 0;
      const lastWeek = lastWeekCounts.get(category) ?? 0;
      const deltaPct = lastWeek === 0 ? null : Math.round(((thisWeek - lastWeek) / lastWeek) * 100);
      return { category, thisWeek, lastWeek, deltaPct };
    })
    .sort((a, b) => b.thisWeek - a.thisWeek || b.lastWeek - a.lastWeek || a.category.localeCompare(b.category));

  // 近 14 天趋势（流水 + 打卡，用 dateFromDayKey 修复负时区偏移）
  const flowDayCount = new Map<number, number>();
  const checkinDayCount = new Map<number, number>();
  for (const f of flows) {
    const k = dayKey(f.time, tz);
    flowDayCount.set(k, (flowDayCount.get(k) ?? 0) + 1);
  }
  for (const c of allDoneCheckins) {
    const k = dayKey(c.at, tz);
    checkinDayCount.set(k, (checkinDayCount.get(k) ?? 0) + 1);
  }
  const trend14: ProgressView["trend14"] = [];
  for (let back = 13; back >= 0; back -= 1) {
    const k = todayK - back;
    trend14.push({
      date: dateFromDayKey(k),
      count: flowDayCount.get(k) ?? 0,
      checkins: checkinDayCount.get(k) ?? 0,
    });
  }

  // 近 8 周 done 打卡数 + 有效历史周数（新手不硬除 7）
  const weeklyDone8w: { weekStart: string; done: number }[] = [];
  const weekBounds: { start: number; end: number; label: string }[] = [];
  for (let back = 7; back >= 0; back -= 1) {
    const ws = weekStartTs - back * 7 * DAY_MS;
    const we = ws + 7 * DAY_MS;
    const label = dateFromDayKey(dayKey(ws, tz));
    weekBounds.push({ start: ws, end: we, label });
    weeklyDone8w.push({
      weekStart: label,
      done: allDoneCheckins.filter((c) => c.at >= ws && c.at < we).length,
    });
  }
  const firstPriorIdx = weeklyDone8w.slice(0, 7).findIndex((w) => w.done > 0);
  const activePriorWeeks = firstPriorIdx === -1 ? 0 : 7 - firstPriorIdx;

  // 习惯近 8 周达标历史矩阵（day 习惯按日打满 timesPerPeriod 才算达标日；week 习惯按连续达标周计连胜；month/year 不强造周目标）
  const isoWeekdayOfDayKey = (k: number): number => {
    const jsDay = new Date(k * DAY_MS).getUTCDay();
    return jsDay === 0 ? 7 : jsDay;
  };
  const calcScheduledDayStreaks = (metDays: Set<number>, weekdays: number[] | undefined): { current: number; best: number } => {
    if (!weekdays || weekdays.length === 0) return calcStreaks(metDays, todayK);
    const allowed = new Set(weekdays);
    let current = 0;
    let cursor = todayK;
    if (!metDays.has(cursor)) cursor -= 1;
    for (let steps = 0; steps < 3660 && cursor >= 0; steps += 1) {
      if (!allowed.has(isoWeekdayOfDayKey(cursor))) {
        cursor -= 1;
        continue;
      }
      if (!metDays.has(cursor)) break;
      current += 1;
      cursor -= 1;
    }
    const sorted = [...metDays].sort((a, b) => a - b);
    let best = 0;
    let run = 0;
    let prev: number | null = null;
    for (const k of sorted) {
      if (prev === null) {
        run = 1;
      } else {
        let gapMissed = false;
        for (let d = prev + 1; d < k; d += 1) {
          if (allowed.has(isoWeekdayOfDayKey(d))) {
            gapMissed = true;
            break;
          }
        }
        run = gapMissed ? 1 : run + 1;
      }
      best = Math.max(best, run);
      prev = k;
    }
    return { current, best };
  };

  const habitHistory: HabitHistoryRow[] = allPlans
    .filter(isHabitPlan)
    .map((p) => {
      const pCheckins = checkinsByPlan.get(p.planId) ?? [];
      if (p.scope === "day") {
        // 多目标日习惯（如每天 8 杯水）：当日打卡数 >= timesPerPeriod 才计为达标日
        const dayCounts = new Map<number, number>();
        for (const c of pCheckins) {
          const dk = dayKey(c.at, tz);
          dayCounts.set(dk, (dayCounts.get(dk) ?? 0) + 1);
        }
        const metDays = new Set<number>();
        for (const [dk, cnt] of dayCounts) {
          if (cnt >= p.timesPerPeriod) metDays.add(dk);
        }
        const weekTarget = p.weekdays && p.weekdays.length > 0 ? p.weekdays.length : 7;
        const weeks: HabitWeekCell[] = weekBounds.map(({ start: ws, end: we, label }) => {
          const wsK = dayKey(ws, tz);
          const weK = dayKey(we, tz);
          let doneDays = 0;
          for (let dk = wsK; dk < weK; dk += 1) {
            if (metDays.has(dk)) doneDays += 1;
          }
          return { weekStart: label, doneDays, target: weekTarget, met: doneDays >= weekTarget };
        });
        const streaks = calcScheduledDayStreaks(metDays, p.weekdays);
        return {
          planId: p.planId,
          title: p.title,
          scope: p.scope,
          timesPerPeriod: p.timesPerPeriod,
          currentStreak: streaks.current,
          bestStreak: streaks.best,
          streakUnit: "day",
          weeks,
        };
      }
      // week / month / year：按不同本地日数归周；week 按连续达标周计连胜，month/year 诚实置 target=null
      const weekDaySets = new Map<number, Set<number>>();
      for (const c of pCheckins) {
        const wk = weekKey(c.at, tz);
        let set = weekDaySets.get(wk);
        if (!set) {
          set = new Set();
          weekDaySets.set(wk, set);
        }
        set.add(dayKey(c.at, tz));
      }
      const weekTarget = p.scope === "week" ? p.timesPerPeriod : null;
      const weeks: HabitWeekCell[] = weekBounds.map(({ start: ws, label }) => {
        const wk = weekKey(ws, tz);
        const doneDays = weekDaySets.get(wk)?.size ?? 0;
        return { weekStart: label, doneDays, target: weekTarget, met: weekTarget !== null && doneDays >= weekTarget };
      });
      let currentStreak = 0;
      let bestStreakHabit = 0;
      if (p.scope === "week") {
        const metWeekIndices = new Set<number>();
        for (const [wk, set] of weekDaySets) {
          if (set.size >= p.timesPerPeriod) metWeekIndices.add(Math.floor(wk / 7));
        }
        const curWIdx = Math.floor(weekStartK / 7);
        const wStreaks = calcStreaks(metWeekIndices, curWIdx);
        currentStreak = wStreaks.current;
        bestStreakHabit = wStreaks.best;
      } else {
        // month / year：统计有打卡的连续周数（不编造虚假周配额）
        const activeWeekIndices = new Set<number>([...weekDaySets.keys()].map((wk) => Math.floor(wk / 7)));
        const wStreaks = calcStreaks(activeWeekIndices, Math.floor(weekStartK / 7));
        currentStreak = wStreaks.current;
        bestStreakHabit = wStreaks.best;
      }
      return {
        planId: p.planId,
        title: p.title,
        scope: p.scope,
        timesPerPeriod: p.timesPerPeriod,
        currentStreak,
        bestStreak: bestStreakHabit,
        streakUnit: "week",
        weeks,
      };
    });

  // 时段分布（流水 ∪ 打卡，本地时）/ 最活跃分类 / 更正频率
  const hourBuckets = { morning: 0, afternoon: 0, evening: 0, night: 0 };
  const addHour = (ts: number): void => {
    const hour = new Date(localShift(ts, tz)).getUTCHours();
    if (hour >= 5 && hour < 11) hourBuckets.morning += 1;
    else if (hour >= 11 && hour < 17) hourBuckets.afternoon += 1;
    else if (hour >= 17 && hour < 23) hourBuckets.evening += 1;
    else hourBuckets.night += 1;
  };
  for (const f of flows) addHour(f.time);
  for (const c of allDoneCheckins) addHour(c.at);

  const categoryCount = new Map<string, number>();
  for (const f of flows) categoryCount.set(f.category, (categoryCount.get(f.category) ?? 0) + 1);
  let topCategory: ProgressView["topCategory"] = null;
  for (const [category, count] of categoryCount) {
    if (topCategory === null || count > topCategory.count) topCategory = { category, count };
  }
  const eventSeqs = new Set(records.filter((r) => r.kind === "event").map((r) => r.seq));
  const voidedFlows = records.filter((r) => r.kind === "void" && eventSeqs.has(r.targetSeq)).length;

  // 结论句：有信号才生成（数据太少不出声）
  const insights: string[] = [];
  const bucketTotal = hourBuckets.morning + hourBuckets.afternoon + hourBuckets.evening + hourBuckets.night;
  if (bucketTotal >= 10) {
    const entries = [
      ["morning", "早上 5—11 点", hourBuckets.morning],
      ["afternoon", "白天 11—17 点", hourBuckets.afternoon],
      ["evening", "傍晚 17—23 点", hourBuckets.evening],
      ["night", "深夜 23—5 点", hourBuckets.night],
    ] as const;
    const top = entries.reduce((a, b) => (b[2] > a[2] ? b : a));
    if (top[2] / bucketTotal >= 0.5) insights.push(`你的记录与打卡 ${Math.round((top[2] / bucketTotal) * 100)}% 发生在${top[1]}——留意这个时段是不是你的黄金时间`);
  }
  if (topCategory !== null && topCategory.count >= 5) insights.push(`「${topCategory.category}」是你记录最多的分类（${topCategory.count} 笔）`);
  if (voidedFlows >= 5) insights.push(`你更正过 ${voidedFlows} 笔记录——犯错正常，账本都留了痕`);
  if (bestStreak > streakDays && streakDays >= 1) insights.push(`当前连续活跃 ${streakDays} 天，历史最长 ${bestStreak} 天——再坚持 ${bestStreak - streakDays} 天追平纪录`);
  else if (bestStreak > 0 && streakDays === bestStreak && streakDays >= 2) insights.push(`当前连续活跃 ${streakDays} 天，已追平历史最长纪录`);
  // 周均对照只比完整周：[7] 是进行中的本周，[6] 是上一个完整周；分母用实际有数据的有效历史周数
  const lastWeek = weeklyDone8w[6]!.done;
  const prior = weeklyDone8w.slice(0, 6);
  const firstPrior6 = prior.findIndex((w) => w.done > 0);
  if (firstPrior6 !== -1) {
    const activeSlice = prior.slice(firstPrior6);
    const priorAvg = activeSlice.reduce((sum, w) => sum + w.done, 0) / activeSlice.length;
    const deltaPct = Math.round(((lastWeek - priorAvg) / priorAvg) * 100);
    if (deltaPct >= 20) insights.push(`上周完成打卡 ${lastWeek} 次，比前 ${activeSlice.length} 周均值高 ${deltaPct}%——节奏在变好`);
    else if (deltaPct <= -20) insights.push(`上周完成打卡 ${lastWeek} 次，比前 ${activeSlice.length} 周均值低 ${Math.abs(deltaPct)}%——承诺可能超过精力了`);
  }
  // 掉零预警（上周活跃≥2 笔、本周同进度归零的分类）
  const dropped = weekOverWeek.filter((w) => w.thisWeek === 0 && w.lastWeek >= 2);
  if (dropped.length > 0 && todayStr !== weekBounds[7]!.label) {
    insights.push(`「${dropped[0]!.category}」上周同期有 ${dropped[0]!.lastWeek} 笔，本周截至目前还是 0 笔`);
  }

  return {
    streakDays,
    checkinStreakDays,
    completion,
    weekOverWeek,
    trend14,
    bestStreak,
    weeklyDone8w,
    activePriorWeeks,
    habitHistory,
    hourBuckets,
    topCategory,
    voidedFlows,
    insights,
  };
}
