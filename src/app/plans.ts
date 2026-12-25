// 计划共享逻辑（2026-09-29 SDD 撤历史打卡与UI计划编辑补卡）：工具（update_plan）与 UI 路由（PUT /api/plans）同源，
// 防两侧校验/合并规则漂移。修订 = 追加新版本 + void 旧记录（planId 稳定）。
// 2026-09-30 目标层级下线：goalId 不再是合法入参；历史行的 goalId 在修订时剥离（新版本即独立计划）。

import type { PlanRecord } from "./ledger";

/** 校验并归一 weekdays（1=周一 … 7=周日）：undefined=保留；[]=清除；非法项抛错 */
export function normalizeWeekdays(raw: unknown): number[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error("weekdays 需为整数数组（1=周一 … 7=周日）");
  if (raw.length === 0) return [];
  const out = new Set<number>();
  for (const v of raw) {
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 7) {
      throw new Error(`weekdays 含非法星期值：${String(v)}（期望 1=周一 … 7=周日）`);
    }
    out.add(v);
  }
  return [...out].sort((a, b) => a - b);
}

/** 时刻解析（record_flow/checkin_plan 的补卡共用）：
 * date 缺省=用户时区今天、time 缺省=用户时区当前时分；date 晚于用户当地今天抛错（未来不可预记）。
 * tzOffsetMinutes 缺省取宿主机本地时区偏移。 */
export function parseAt(date: string | undefined, time: string | undefined, now: number, tzOffsetMinutes?: number): number {
  const tz = tzOffsetMinutes ?? -new Date(now).getTimezoneOffset();
  const shifted = new Date(now + tz * 60000);
  let y = shifted.getUTCFullYear();
  let mo = shifted.getUTCMonth();
  let d = shifted.getUTCDate();
  let h = shifted.getUTCHours();
  let mi = shifted.getUTCMinutes();
  let s = shifted.getUTCSeconds();
  let ms = shifted.getUTCMilliseconds();

  if (date !== undefined) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    if (!match) throw new Error(`invalid date "${date}"，期望 YYYY-MM-DD`);
    const ny = Number(match[1]);
    const nmo = Number(match[2]) - 1;
    const nd = Number(match[3]);
    const check = new Date(Date.UTC(ny, nmo, nd));
    if (check.getUTCFullYear() !== ny || check.getUTCMonth() !== nmo || check.getUTCDate() !== nd) {
      throw new Error(`invalid date "${date}"，日历日期不存在`);
    }
    const targetDay = Math.floor(check.getTime() / 86400000);
    const todayDay = Math.floor(Date.UTC(y, mo, d) / 86400000);
    if (targetDay > todayDay) throw new Error("date 不能是未来日期");
    y = ny;
    mo = nmo;
    d = nd;
  }
  if (time !== undefined) {
    const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(time);
    if (!match) throw new Error(`invalid time "${time}"，期望 HH:mm`);
    h = Number(match[1]);
    mi = Number(match[2]);
    s = Number(match[3] ?? 0);
    if (h > 23 || mi > 59 || s > 59) throw new Error(`invalid time "${time}"，超出合法范围`);
    ms = 0;
  }
  return Date.UTC(y, mo, d, h, mi, s, ms) - tz * 60000;
}

/** 计划执行内容上限（2026-10-17 计划执行内容存储与AI读取）：自由文本；三分化课表约 2KB/天，8000 字留足余量 */
export const PLAN_DETAILS_MAX_CHARS = 8000;

/** 计划修订的校验+合并（纯函数，返回 append payload 的业务字段；seq/ts/source/actor 由调用方按写入方落账）。
 * 部分更新语义：title 空白串=未提供；周期切换不残留 due/ndays；goalId 修订时一律剥离（目标层级已下线）。
 * timesPerPeriod（2026-09-30 习惯化）：undefined=保留；提供须 ≥1 整数且 scope ∈ day/week/month/year（习惯续期）。
 * details（2026-10-17）：undefined=保留；非空白串=设置（trim）；空白串=清除。
 * weekdays（2026-12-25 Phase 2）：undefined=保留；[]=清除；非空=仅在这些星期执行（1=周一…7=周日）。 */
export function mergePlanUpdate(
  cur: PlanRecord,
  changes: { title?: string; scope?: string; due?: string; ndays?: number; timesPerPeriod?: number; details?: string; weekdays?: number[] },
): Omit<PlanRecord, "seq" | "ts" | "source" | "actor"> {
  const scopes = ["day", "week", "month", "year", "ndays", "deadline"] as const;
  const nextScope = changes.scope !== undefined ? scopes.find((s) => s === changes.scope) : undefined;
  if (changes.scope !== undefined && !nextScope) throw new Error(`scope 必须是 ${scopes.join(" | ")}`);

  const newTitle = typeof changes.title === "string" ? changes.title.trim() : undefined;
  if (newTitle !== undefined && newTitle.length > 200) throw new Error("title 过长（≤200 字）");

  const mergedScope = nextScope ?? cur.scope;
  const nextDue = mergedScope === "deadline" ? (changes.due ?? cur.due) : undefined;
  const nextNdays = mergedScope === "ndays" ? (changes.ndays ?? cur.ndays) : undefined;
  if (mergedScope === "deadline" && typeof nextDue !== "string") throw new Error("scope=deadline 需要 due（YYYY-MM-DD）");
  // due 是折叠层字典序比较的键（POST /api/plans 簇 C 同规）：非 ISO 日期会让逾期判定永久出错
  if (mergedScope === "deadline" && !/^\d{4}-\d{2}-\d{2}$/.test(nextDue!) ) {
    throw new Error("due 需为合法日期 YYYY-MM-DD（如 2026-10-04）");
  }
  if (mergedScope === "ndays" && (typeof nextNdays !== "number" || nextNdays < 1)) throw new Error("scope=ndays 需要 ndays ≥ 1");
  // 习惯配额：只有可续期周期支持；deadline/ndays 是一次性设计，带配额没意义
  if (changes.timesPerPeriod !== undefined && !(mergedScope === "day" || mergedScope === "week" || mergedScope === "month" || mergedScope === "year")) {
    throw new Error("timesPerPeriod 只支持 day | week | month | year（deadline/ndays 是一次性计划，没有每期配额）");
  }
  const nextTimes =
    mergedScope === "day" || mergedScope === "week" || mergedScope === "month" || mergedScope === "year"
      ? (changes.timesPerPeriod !== undefined ? changes.timesPerPeriod : cur.timesPerPeriod) // 未提供=保留（只改标题不掉习惯）
      : undefined; // 切到 deadline/ndays = 放弃习惯语义，配额随周期专属字段一并剥离
  if (nextTimes !== undefined && (!Number.isInteger(nextTimes) || nextTimes < 1)) throw new Error("timesPerPeriod 需为 ≥1 的整数");

  // 先剥离旧凭据与周期专属字段，再按 mergedScope 按需重建（goalId 剥离后不再重建——新版本即独立计划）；
  // details / weekdays 一并剥出：按三态语义重新决定——undefined=保留旧值，空=清除，非空=设置
  const { seq: _seq, ts: _ts, source: _source, actor: _actor, due: _oldDue, ndays: _oldNdays, timesPerPeriod: _oldTimes, goalId: _oldGoalId, details: _oldDetails, weekdays: _oldWeekdays, ...snapshot } = cur;
  const detailsInput = typeof changes.details === "string" ? changes.details.trim() : undefined;
  if (detailsInput !== undefined && detailsInput.length > PLAN_DETAILS_MAX_CHARS) {
    throw new Error(`details 过长（≤${PLAN_DETAILS_MAX_CHARS} 字），精简或分条存放`);
  }
  const nextDetails =
    detailsInput === undefined
      ? (_oldDetails !== undefined ? { details: _oldDetails } : {})
      : detailsInput === ""
        ? {}
        : { details: detailsInput };
  const normalizedWeekdays = normalizeWeekdays(changes.weekdays);
  const nextWeekdays =
    normalizedWeekdays === undefined
      ? (_oldWeekdays !== undefined && _oldWeekdays.length > 0 ? { weekdays: _oldWeekdays } : {})
      : normalizedWeekdays.length === 0
        ? {}
        : { weekdays: normalizedWeekdays };
  return {
    ...snapshot,
    ...(newTitle !== undefined && newTitle !== "" ? { title: newTitle } : {}),
    scope: mergedScope,
    ...(nextDue !== undefined ? { due: nextDue } : {}),
    ...(nextNdays !== undefined ? { ndays: nextNdays } : {}),
    ...(nextTimes !== undefined ? { timesPerPeriod: nextTimes } : {}),
    ...nextDetails,
    ...nextWeekdays,
  };
}
