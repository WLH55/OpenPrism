// 今天页确定性折叠（D7：面板 = 账本折叠，0 token、0 模型调用）。
// 时间语义：tzOffsetMinutes = 「UTC 加多少分钟得当地」（如中国 +480；恰为 -new Date().getTimezoneOffset()）。

import type { CheckinRecord, FlowRecord, LedgerAppend, LedgerRecord, PlanRecord } from "./ledger";
export type { LedgerAppend, LedgerRecord } from "./ledger";

const DAY_MS = 86400000;

function localShift(ts: number, tzOffsetMinutes: number): number {
  return ts + tzOffsetMinutes * 60000;
}

function dayKey(ts: number, tzOffsetMinutes: number): number {
  return Math.floor(localShift(ts, tzOffsetMinutes) / DAY_MS);
}

function localParts(ts: number, tzOffsetMinutes: number): { year: number; month: number; date: number; weekday: number } {
  const d = new Date(localShift(ts, tzOffsetMinutes));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth(), date: d.getUTCDate(), weekday: d.getUTCDay() };
}

function dateString(parts: { year: number; month: number; date: number }): string {
  const mm = String(parts.month + 1).padStart(2, "0");
  const dd = String(parts.date).padStart(2, "0");
  return `${parts.year}-${mm}-${dd}`;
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
  streakDays: number;
  /** 今日必做（确定性折叠，无模型依赖）：逾期 > 今日截止 > 覆盖今天的未完成（2026-09-30 目标层级下线，去掉里程碑补位终端） */
  top3: TopItem[];
}

/** 本地周键：该周周一的 dayKey（当地周一为一周之始） */
function weekKey(ts: number, tzOffsetMinutes: number): number {
  return dayKey(ts, tzOffsetMinutes) - ((localParts(ts, tzOffsetMinutes).weekday + 6) % 7);
}

/** at 是否落在 scope 的「当前周期」（习惯计划的计数窗口，2026-09-30 习惯化）：
 *  day=同本地日；week=同周一键；month/year=同年月 */
function inCurrentPeriod(scope: "day" | "week" | "month" | "year", at: number, now: number, tzOffsetMinutes: number): boolean {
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
  const daysWithFlow = new Set<number>();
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
      daysWithFlow.add(k);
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
      doneEver.add(r.planId);
      const seqs = doneSeqsByPlan.get(r.planId);
      if (seqs) seqs.push(r.seq);
      else doneSeqsByPlan.set(r.planId, [r.seq]);
      const list = checkinsByPlan.get(r.planId);
      if (list) list.push(r);
      else checkinsByPlan.set(r.planId, [r]);
      if (dayKey(r.at, tzOffsetMinutes) === todayK) {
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

  let streakDays = 0;
  let cursor = daysWithFlow.has(todayK) ? todayK : todayK - 1;
  while (daysWithFlow.has(cursor)) {
    streakDays += 1;
    cursor -= 1;
  }

  return {
    date: todayStr,
    flows,
    plans,
    totalByCategory,
    streakDays,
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

function activeFlows(records: LedgerRecord[]): FlowRecord[] {
  const voided = new Set(
    records.filter((r): r is Extract<LedgerRecord, { kind: "void" }> => r.kind === "void").map((r) => r.targetSeq),
  );
  return records.filter(
    (r): r is FlowRecord => r.kind === "event" && !voided.has(r.seq),
  );
}

function localDayStart(now: number, tz: number): number {
  const k = dayKey(now, tz);
  return k * DAY_MS - tz * 60000;
}

function weekStart(now: number, tz: number): number {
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

export interface CategoryPeriodView {
  period: "today" | "week" | "month" | "year";
  category: string;
  count: number;
  total: number;
  /** 近 30 天（本地日）序列，缺日补零——趋势/热力图共用 */
  daily: { date: string; count: number; total: number }[];
  /** 周期内明细（时间倒序，封顶 200） */
  flows: TodayFlowView[];
  /** B4（2026-09-28）：上一同长周期对照（归因句与基准的数据源） */
  lastPeriod: { count: number; total: number };
}

export function categoryView(
  records: LedgerRecord[],
  input: { category: string; period: CategoryPeriodView["period"]; now: number; tzOffsetMinutes: number },
): CategoryPeriodView {
  const { category, period, now } = input;
  const tz = input.tzOffsetMinutes;
  let start: number;
  if (period === "today") start = localDayStart(now, tz);
  else if (period === "week") start = weekStart(now, tz);
  else if (period === "month") {
    const p = localParts(now, tz);
    start = Date.UTC(p.year, p.month, 1) - tz * 60000;
  } else {
    const p = localParts(now, tz);
    start = Date.UTC(p.year, 0, 1) - tz * 60000;
  }

  const inPeriod = activeFlows(records).filter((f) => f.category === category && f.time >= start && f.time < now + DAY_MS);
  const count = inPeriod.length;
  const total = inPeriod.reduce((sum, f) => sum + (f.value ?? 0), 0);

  const daily: { date: string; count: number; total: number }[] = [];
  const todayK = dayKey(now, tz);
  for (let back = 29; back >= 0; back -= 1) {
    const k = todayK - back;
    const date = dateString(localParts(k * DAY_MS, tz));
    const dayFlows = inPeriod.filter((f) => dayKey(f.time, tz) === k);
    daily.push({ date, count: dayFlows.length, total: dayFlows.reduce((sum, f) => sum + (f.value ?? 0), 0) });
  }

  const flows = inPeriod
    .sort((a, b) => b.time - a.time || b.seq - a.seq)
    .slice(0, 200)
    .map(({ seq, time, category: c, note, value, unit }) => ({
      seq, time, category: c,
      ...(note !== undefined ? { note } : {}),
      ...(value !== undefined ? { value } : {}),
      ...(unit !== undefined ? { unit } : {}),
    }));

  // B4：上一同长周期对照（today=昨天、week=上周、month=上月、year=去年）
  const lastStart = (() => {
    if (period === "week") return weekStart(now - 7 * DAY_MS, tz);
    if (period === "month") {
      const p = localParts(now, tz);
      return p.month === 0 ? Date.UTC(p.year - 1, 11, 1) - tz * 60000 : Date.UTC(p.year, p.month - 1, 1) - tz * 60000;
    }
    if (period === "year") {
      const p = localParts(now, tz);
      return Date.UTC(p.year - 1, 0, 1) - tz * 60000;
    }
    return start - DAY_MS; // today → 昨天
  })();
  const lastPeriodFlows = activeFlows(records).filter((f) => f.category === category && f.time >= lastStart && f.time < start);
  const lastPeriod = { count: lastPeriodFlows.length, total: lastPeriodFlows.reduce((sum, f) => sum + (f.value ?? 0), 0) };

  return { period, category, count, total, daily, flows, lastPeriod };
}

export interface ProgressView {
  streakDays: number;
  /** 当前覆盖（scope 覆盖今天）计划完成率 */
  completion: { done: number; total: number; rate: number };
  /** 分类周环比：本周活跃分类 vs 上周（笔数；上周为 0 → deltaPct null） */
  weekOverWeek: { category: string; thisWeek: number; lastWeek: number; deltaPct: number | null }[];
  /** 近 14 天（本地日）全分类流水笔数 */
  trend14: { date: string; count: number }[];
  /** B4（2026-09-28）：基准锚点——图表有用判据②参照系 */
  /** 历史最长连续记录天数（streakDays 配它才有"追平纪录"的参照） */
  bestStreak: number;
  /** 近 8 周 done 打卡数（周均基准；weekStart = 该周周一 YYYY-MM-DD） */
  weeklyDone8w: { weekStart: string; done: number }[];
  /** B4：行为模式原料（元认知；结论句见 insights） */
  /** 记录时段分布：morning 05-11 / afternoon 11-17 / evening 17-23 / night 23-05（本地时） */
  hourBuckets: { morning: number; afternoon: number; evening: number; night: number };
  /** 记录最多的分类 */
  topCategory: { category: string; count: number } | null;
  /** 作废（更正）过的流水笔数 */
  voidedFlows: number;
  /** 行为模式结论句（有信号才生成；空数组 = 数据还太少） */
  insights: string[];
}

export function progressView(records: LedgerRecord[], now: number, tzOffsetMinutes: number): ProgressView {
  const tz = tzOffsetMinutes;
  const flows = activeFlows(records);
  const todayK = dayKey(now, tz);

  // 连续（同 todayView 语义）+ 历史最长（B4 基准锚点）
  const daysWithFlow = new Set(flows.map((f) => dayKey(f.time, tz)));
  let streakDays = 0;
  let cursor = daysWithFlow.has(todayK) ? todayK : todayK - 1;
  while (daysWithFlow.has(cursor)) {
    streakDays += 1;
    cursor -= 1;
  }
  let bestStreak = 0;
  let run = 0;
  let prevK: number | null = null;
  for (const k of [...daysWithFlow].sort((a, b) => a - b)) {
    run = prevK !== null && k === prevK + 1 ? run + 1 : 1;
    bestStreak = Math.max(bestStreak, run);
    prevK = k;
  }

  // 完成率：覆盖今天的活跃计划 + 今天 done 打卡
  const voided = new Set(records.filter((r) => r.kind === "void").map((r) => (r as Extract<LedgerRecord, { kind: "void" }>).targetSeq));
  const live = records.filter((r) => r.kind !== "void" && !voided.has(r.seq));
  const plans = live.filter((r): r is PlanRecord => r.kind === "plan" && planScopeCoversToday(r, now, tz));
  const checkins = live.filter((r): r is CheckinRecord => r.kind === "checkin" && r.done && dayKey(r.at, tz) === todayK);
  const done = plans.filter((p) => checkins.some((c) => c.planId === p.planId)).length;
  const completion = { done, total: plans.length, rate: plans.length === 0 ? 0 : done / plans.length };

  // 周环比
  const weekStartTs = weekStart(now, tz);
  const lastWeekStartTs = weekStartTs - 7 * DAY_MS;
  const thisWeekFlows = flows.filter((f) => f.time >= weekStartTs);
  const categories = new Set(thisWeekFlows.map((f) => f.category));
  const weekOverWeek = [...categories].map((category) => {
    const thisWeek = thisWeekFlows.filter((f) => f.category === category).length;
    const lastWeek = flows.filter((f) => f.category === category && f.time >= lastWeekStartTs && f.time < weekStartTs).length;
    const deltaPct = lastWeek === 0 ? null : Math.round(((thisWeek - lastWeek) / lastWeek) * 100);
    return { category, thisWeek, lastWeek, deltaPct };
  }).sort((a, b) => b.thisWeek - a.thisWeek);

  // 近 14 天趋势
  const trend14: { date: string; count: number }[] = [];
  for (let back = 13; back >= 0; back -= 1) {
    const k = todayK - back;
    trend14.push({
      date: dateString(localParts(k * DAY_MS, tz)),
      count: flows.filter((f) => dayKey(f.time, tz) === k).length,
    });
  }

  // ── B4：基准量与行为模式（确定性折叠，0 模型） ──
  // 近 8 周 done 打卡数
  const allDoneCheckins = live.filter((r): r is CheckinRecord => r.kind === "checkin" && r.done);
  const weeklyDone8w: { weekStart: string; done: number }[] = [];
  for (let back = 7; back >= 0; back -= 1) {
    const ws = weekStartTs - back * 7 * DAY_MS;
    const we = ws + 7 * DAY_MS;
    weeklyDone8w.push({
      weekStart: dateString(localParts(ws, tz)),
      done: allDoneCheckins.filter((c) => c.at >= ws && c.at < we).length,
    });
  }

  // 时段分布 / 最活跃分类 / 更正频率
  const hourBuckets = { morning: 0, afternoon: 0, evening: 0, night: 0 };
  for (const f of flows) {
    const hour = new Date(localShift(f.time, tz)).getUTCHours(); // localShift 后按 UTC 读 = 本地时
    if (hour >= 5 && hour < 11) hourBuckets.morning += 1;
    else if (hour >= 11 && hour < 17) hourBuckets.afternoon += 1;
    else if (hour >= 17 && hour < 23) hourBuckets.evening += 1;
    else hourBuckets.night += 1;
  }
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
    if (top[2] / bucketTotal >= 0.5) insights.push(`你的记录 ${Math.round((top[2] / bucketTotal) * 100)}% 发生在${top[1]}——留意这个时段是不是你的黄金时间`);
  }
  if (topCategory !== null && topCategory.count >= 5) insights.push(`「${topCategory.category}」是你记录最多的分类（${topCategory.count} 笔）`);
  if (voidedFlows >= 5) insights.push(`你更正过 ${voidedFlows} 笔记录——犯错正常，账本都留了痕`);
  if (bestStreak > streakDays && streakDays >= 1) insights.push(`当前连续 ${streakDays} 天，历史最长 ${bestStreak} 天——再坚持 ${bestStreak - streakDays} 天追平纪录`);
  else if (bestStreak > 0 && streakDays === bestStreak && streakDays >= 2) insights.push(`当前连续 ${streakDays} 天，已追平历史最长纪录`);
  // 周均对照只比完整周：[7] 是进行中的本周（前半周必然偏低），[6] 才是上一个完整周
  const lastWeek = weeklyDone8w[6]!.done;
  const prior = weeklyDone8w.slice(0, 6);
  const priorDone = prior.reduce((sum, w) => sum + w.done, 0);
  if (priorDone > 0) {
    const priorAvg = priorDone / prior.length;
    const deltaPct = Math.round(((lastWeek - priorAvg) / priorAvg) * 100);
    if (deltaPct >= 20) insights.push(`上周完成打卡 ${lastWeek} 次，比前 6 周均值高 ${deltaPct}%——节奏在变好`);
    else if (deltaPct <= -20) insights.push(`上周完成打卡 ${lastWeek} 次，比前 6 周均值低 ${Math.abs(deltaPct)}%——承诺可能超过精力了`);
  }

  return { streakDays, completion, weekOverWeek, trend14, bestStreak, weeklyDone8w, hourBuckets, topCategory, voidedFlows, insights };
}
