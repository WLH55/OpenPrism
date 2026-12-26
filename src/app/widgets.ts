// 今天页自定义卡片（2026-10-12 工作台化一期；2026-12-26 P2 扩展为 6 类活卡片）：
// note 便签 | progress 进度 | metric 账本指标 | habit_grid 习惯点阵 | feed 外部简报 | checklist 清单。
// payload 服务端严格校验，前端按 kind 分发渲染，不做任意 HTML/代码渲染（安全边界）。
// 需求闸门（借 dsh workbench-standard）：create_widget 描述要求先确认用途/数据来源/更新方式再创建。

import type { DatabaseSync } from "node:sqlite";
import {
  activeFlows,
  dateFromDayKey,
  DAY_MS,
  dayKey,
  detectUnitInfo,
  inferMetricMode,
  isHabitPlan,
  localParts,
  periodBounds,
  progressView,
} from "./fold";
import type { CheckinRecord, FlowRecord, LedgerRecord, PlanRecord } from "./ledger";
import type { AppTool } from "./tools";

export type WidgetKind = "note" | "progress" | "metric" | "habit_grid" | "feed" | "checklist";

export interface NotePayload {
  text: string;
}

export interface ProgressPayload {
  value: number;
  target: number;
  unit?: string;
}

export interface MetricPayload {
  category: string;
  period: "today" | "week" | "month" | "year";
  mode?: "sum" | "avg" | "latest" | "count";
  target?: number;
  unit?: string;
}

export interface HabitGridPayload {
  planIds?: string[];
  days?: number;
}

export interface FeedItem {
  title: string;
  summary?: string;
  url?: string;
  tag?: string;
  ts?: number;
}

export interface FeedPayload {
  items: FeedItem[];
  updatedTs?: number;
}

export interface ChecklistItem {
  id: string;
  text: string;
  done: boolean;
}

export interface ChecklistPayload {
  items: ChecklistItem[];
}

export type WidgetPayload =
  | NotePayload
  | ProgressPayload
  | MetricPayload
  | HabitGridPayload
  | FeedPayload
  | ChecklistPayload;

export interface Widget {
  id: string;
  kind: WidgetKind;
  title: string;
  payload: WidgetPayload;
  sort: number;
  createdTs: number;
}

export interface MetricComputed {
  kind: "metric";
  current: number | null;
  previous: number | null;
  count: number;
  mode: "sum" | "avg" | "latest" | "count";
  unit?: string;
  target?: number;
  paceForecast: number | null;
  sparkline: { date: string; value: number }[];
}

export interface HabitGridComputedRow {
  planId: string;
  title: string;
  scope: "day" | "week" | "month" | "year";
  timesPerPeriod: number;
  currentStreak: number;
  streakUnit: "day" | "week";
  doneToday: boolean;
  days: { date: string; done: boolean; count: number; scheduled: boolean }[];
}

export interface HabitGridComputed {
  kind: "habit_grid";
  days: number;
  rows: HabitGridComputedRow[];
}

export type WidgetComputed = MetricComputed | HabitGridComputed;

export interface HydratedWidget extends Widget {
  computed?: WidgetComputed;
}

const TITLE_MAX = 200;
const TEXT_MAX = 2000;
const UNIT_MAX = 20;
const CATEGORY_MAX = 60;
const WIDGET_KINDS: readonly WidgetKind[] = ["note", "progress", "metric", "habit_grid", "feed", "checklist"];
const METRIC_PERIODS = ["today", "week", "month", "year"] as const;
const METRIC_MODES = ["sum", "avg", "latest", "count"] as const;

interface WidgetRow {
  id: string;
  kind: string;
  title: string;
  payload_json: string;
  sort: number;
  created_ts: number;
}

export interface WidgetStoreDeps {
  now(): number;
  randomUUID(): string;
}

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** 校验并归一 payload（update 时与现值合并后整体校验） */
function validatePayload(kind: WidgetKind, payload: unknown): WidgetPayload {
  if (typeof payload !== "object" || payload === null) throw new Error("payload 必须是对象");
  const input = payload as Record<string, unknown>;

  if (kind === "note") {
    if (typeof input.text !== "string") throw new Error("note 卡的 payload 需要正文字段 text");
    const text = input.text.trim();
    if (text === "") throw new Error("note 卡正文不能为空");
    if (text.length > TEXT_MAX) throw new Error(`note 卡正文过长（≤${TEXT_MAX} 字）`);
    return { text };
  }

  if (kind === "progress") {
    // progress：value ≥ 0（允许超额，进度条前端封顶显示）；target > 0（显式拒非数字/空串/布尔值）
    if (typeof input.value !== "number" || !Number.isFinite(input.value) || input.value < 0) {
      throw new Error("progress 卡的 value 需为 ≥0 的数字");
    }
    if (typeof input.target !== "number" || !Number.isFinite(input.target) || input.target <= 0) {
      throw new Error("progress 卡的 target 需为 >0 的数字");
    }
    const value = input.value;
    const target = input.target;
    if (input.unit !== undefined && typeof input.unit !== "string") throw new Error("progress 卡的 unit 需为字符串（空串 = 清除单位）");
    const unit = input.unit === undefined ? undefined : String(input.unit).trim();
    if (unit !== undefined && unit.length > UNIT_MAX) throw new Error(`progress 卡单位过长（≤${UNIT_MAX} 字）`);
    return { value, target, ...(unit !== undefined && unit !== "" ? { unit } : {}) };
  }

  if (kind === "metric") {
    const category = typeof input.category === "string" ? input.category.trim() : "";
    if (category === "") throw new Error("metric 卡的 category 必填");
    if (category.length > CATEGORY_MAX) throw new Error(`metric 卡分类名过长（≤${CATEGORY_MAX} 字）`);
    const period = METRIC_PERIODS.find((p) => p === input.period);
    if (!period) throw new Error(`metric 卡的 period 必须是 ${METRIC_PERIODS.join(" | ")}`);
    let mode: MetricPayload["mode"];
    if (input.mode !== undefined && input.mode !== "") {
      mode = METRIC_MODES.find((m) => m === input.mode);
      if (!mode) throw new Error(`metric 卡的 mode 必须是 ${METRIC_MODES.join(" | ")}`);
    }
    let target: number | undefined;
    if (input.target !== undefined && input.target !== null) {
      if (typeof input.target !== "number" || !Number.isFinite(input.target) || input.target <= 0) {
        throw new Error("metric 卡的 target 需为 >0 的数字");
      }
      target = input.target;
    }
    if (input.unit !== undefined && typeof input.unit !== "string") throw new Error("metric 卡的 unit 需为字符串");
    const unit = input.unit === undefined ? undefined : input.unit.trim();
    if (unit !== undefined && unit.length > UNIT_MAX) throw new Error(`metric 卡单位过长（≤${UNIT_MAX} 字）`);
    return {
      category,
      period,
      ...(mode !== undefined ? { mode } : {}),
      ...(target !== undefined ? { target } : {}),
      ...(unit !== undefined && unit !== "" ? { unit } : {}),
    };
  }

  if (kind === "habit_grid") {
    let planIds: string[] | undefined;
    if (input.planIds !== undefined) {
      if (!Array.isArray(input.planIds)) throw new Error("habit_grid 卡的 planIds 必须是数组");
      if (!input.planIds.every((id) => typeof id === "string")) throw new Error("habit_grid 卡的 planIds 元素需为字符串");
      const cleaned = [...new Set(input.planIds.map((id) => id.trim()).filter((id) => id !== ""))];
      if (cleaned.length > 12) throw new Error("habit_grid 卡最多追踪 12 个习惯");
      planIds = cleaned;
    }
    let days = 14;
    if (input.days !== undefined && input.days !== null) {
      if (typeof input.days !== "number" || !Number.isInteger(input.days) || input.days < 7 || input.days > 30) {
        throw new Error("habit_grid 卡的 days 需为 7–30 的整数");
      }
      days = input.days;
    }
    return { ...(planIds !== undefined && planIds.length > 0 ? { planIds } : {}), days };
  }

  if (kind === "feed") {
    if (!Array.isArray(input.items)) throw new Error("feed 卡的 items 必须是数组");
    if (input.items.length > 20) throw new Error("feed 卡最多保存 20 条动态");
    const items: FeedItem[] = input.items.map((raw, idx) => {
      if (typeof raw !== "object" || raw === null) throw new Error(`feed 第 ${idx + 1} 条必须是对象`);
      const rec = raw as Record<string, unknown>;
      const title = typeof rec.title === "string" ? rec.title.trim() : "";
      if (title === "") throw new Error(`feed 第 ${idx + 1} 条缺少 title`);
      if (title.length > 140) throw new Error(`feed 第 ${idx + 1} 条 title 过长（≤140 字）`);
      const summary = typeof rec.summary === "string" ? rec.summary.trim() : undefined;
      if (summary !== undefined && summary.length > 400) throw new Error(`feed 第 ${idx + 1} 条 summary 过长（≤400 字）`);
      const url = typeof rec.url === "string" ? rec.url.trim() : undefined;
      if (url !== undefined && url !== "" && !isSafeHttpUrl(url)) {
        throw new Error(`feed 第 ${idx + 1} 条 url 仅支持 http/https 链接`);
      }
      const tag = typeof rec.tag === "string" ? rec.tag.trim() : undefined;
      if (tag !== undefined && tag.length > 24) throw new Error(`feed 第 ${idx + 1} 条 tag 过长（≤24 字）`);
      const ts = typeof rec.ts === "number" && Number.isFinite(rec.ts) ? rec.ts : undefined;
      return {
        title,
        ...(summary !== undefined && summary !== "" ? { summary } : {}),
        ...(url !== undefined && url !== "" ? { url } : {}),
        ...(tag !== undefined && tag !== "" ? { tag } : {}),
        ...(ts !== undefined ? { ts } : {}),
      };
    });
    const updatedTs =
      typeof input.updatedTs === "number" && Number.isFinite(input.updatedTs) ? input.updatedTs : undefined;
    return { items, ...(updatedTs !== undefined ? { updatedTs } : {}) };
  }

  // checklist
  if (!Array.isArray(input.items)) throw new Error("checklist 卡的 items 必须是数组");
  if (input.items.length > 50) throw new Error("checklist 卡最多保存 50 项");
  const seen = new Set<string>();
  const items: ChecklistItem[] = input.items.map((raw, idx) => {
    if (typeof raw !== "object" || raw === null) throw new Error(`checklist 第 ${idx + 1} 项必须是对象`);
    const rec = raw as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (id === "" || id.length > 40) throw new Error(`checklist 第 ${idx + 1} 项 id 非法（1–40 字符）`);
    if (seen.has(id)) throw new Error(`checklist 存在重复 id "${id}"`);
    seen.add(id);
    const text = typeof rec.text === "string" ? rec.text.trim() : "";
    if (text === "" || text.length > 200) throw new Error(`checklist 第 ${idx + 1} 项 text 需为 1–200 字`);
    if (typeof rec.done !== "boolean") throw new Error(`checklist 第 ${idx + 1} 项 done 需为布尔值`);
    return { id, text, done: rec.done };
  });
  return { items };
}

function defaultPayloadForKind(kind: string): WidgetPayload {
  switch (kind) {
    case "progress": return { value: 0, target: 1 };
    case "metric": return { category: "", period: "month" };
    case "habit_grid": return { days: 14 };
    case "feed": return { items: [] };
    case "checklist": return { items: [] };
    default: return { text: "" };
  }
}

function rowToWidget(row: WidgetRow): Widget {
  let payload: WidgetPayload;
  try {
    payload = JSON.parse(row.payload_json) as WidgetPayload;
  } catch {
    payload = defaultPayloadForKind(row.kind);
  }
  return { id: row.id, kind: row.kind as WidgetKind, title: row.title, payload, sort: row.sort, createdTs: row.created_ts };
}

/** 纯 0-token 水合：把 metric / habit_grid 配置折叠为实时数据，其余类型原样透传 */
export function hydrateWidgets(widgets: Widget[], records: LedgerRecord[], now: number, tz: number): HydratedWidget[] {
  const needsLedger = widgets.some((w) => w.kind === "metric" || w.kind === "habit_grid");
  if (!needsLedger) return widgets.map((w) => ({ ...w }));

  const flows = activeFlows(records);
  const voided = new Set<number>();
  for (const r of records) {
    if (r.kind === "void") voided.add(r.targetSeq);
  }
  const plans: PlanRecord[] = [];
  const checkinsByPlan = new Map<string, CheckinRecord[]>();
  for (const r of records) {
    if (r.kind === "void" || voided.has(r.seq)) continue;
    if (r.kind === "plan") plans.push(r);
    else if (r.kind === "checkin" && r.done) {
      const list = checkinsByPlan.get(r.planId);
      if (list) list.push(r);
      else checkinsByPlan.set(r.planId, [r]);
    }
  }
  const todayK = dayKey(now, tz);
  const pv = widgets.some((w) => w.kind === "habit_grid") ? progressView(records, now, tz) : null;
  const streakByPlan = new Map((pv?.habitHistory ?? []).map((h) => [h.planId, h]));

  const isoWeekday = (k: number): number => {
    const js = new Date(k * DAY_MS).getUTCDay();
    return js === 0 ? 7 : js;
  };

  return widgets.map((w): HydratedWidget => {
    if (w.kind === "metric") {
      const p = w.payload as MetricPayload;
      const catFlows = flows.filter((f) => f.category === p.category);
      const unitInfo = detectUnitInfo(catFlows);
      const inferred = inferMetricMode(p.category, unitInfo.unit, unitInfo.hasValues);
      const mode: MetricComputed["mode"] =
        p.mode ?? (inferred === "gauge" ? "latest" : inferred === "count" ? "count" : "sum");
      const primaryNorm = (p.unit ?? unitInfo.unit)?.toLowerCase();
      const matchesUnit = (f: FlowRecord): f is FlowRecord & { value: number } => {
        if (f.value === undefined) return false;
        if (!unitInfo.mixedUnits && p.unit === undefined) return true;
        if (primaryNorm === undefined) return true;
        return f.unit?.trim().toLowerCase() === primaryNorm;
      };
      const b = periodBounds(p.period, now, tz);
      const dayEndTs = (todayK + 1) * DAY_MS - tz * 60000;
      const inCur = catFlows.filter((f) => f.time >= b.start && f.time < dayEndTs).sort((a, x) => x.time - a.time || x.seq - a.seq);
      const inPrev = catFlows.filter((f) => f.time >= b.lastStart && f.time < b.lastEnd);
      const valCur = inCur.filter(matchesUnit);
      const valPrev = inPrev.filter(matchesUnit);

      const agg = (arr: FlowRecord[], valued: Array<FlowRecord & { value: number }>): number | null => {
        if (mode === "count") return arr.length;
        if (valued.length === 0) return null;
        if (mode === "sum") return Math.round(valued.reduce((s, f) => s + f.value, 0) * 100) / 100;
        if (mode === "avg") return Math.round((valued.reduce((s, f) => s + f.value, 0) / valued.length) * 100) / 100;
        return valued[0]!.value;
      };
      const current = agg(inCur, valCur);
      const previous = agg(inPrev, valPrev);

      let paceForecast: number | null = null;
      if (mode === "sum" && current !== null && (p.period === "week" || p.period === "month")) {
        const startK = dayKey(b.start, tz);
        const elapsedDays = Math.max(1, todayK - startK + 1);
        const pNow = localParts(now, tz);
        const totalDays = p.period === "week" ? 7 : new Date(Date.UTC(pNow.year, pNow.month + 1, 0)).getUTCDate();
        paceForecast = Math.round(((current / elapsedDays) * totalDays) * 100) / 100;
      }

      const byDay = new Map<number, { sum: number; count: number; valCount: number; latest: number }>();
      const sortedAsc = [...catFlows].sort((a, x) => a.time - x.time || a.seq - x.seq);
      for (const f of sortedAsc) {
        const dk = dayKey(f.time, tz);
        if (dk < todayK - 13 || dk > todayK) continue;
        const cur = byDay.get(dk) ?? { sum: 0, count: 0, valCount: 0, latest: 0 };
        cur.count += 1;
        if (matchesUnit(f)) {
          cur.sum += f.value;
          cur.valCount += 1;
          cur.latest = f.value;
        }
        byDay.set(dk, cur);
      }
      const sparkline: { date: string; value: number }[] = [];
      for (let back = 13; back >= 0; back -= 1) {
        const dk = todayK - back;
        const bucket = byDay.get(dk);
        const v =
          mode === "count"
            ? (bucket?.count ?? 0)
            : mode === "avg"
              ? (bucket && bucket.valCount > 0 ? bucket.sum / bucket.valCount : 0)
              : mode === "latest"
                ? (bucket?.latest ?? 0)
                : (bucket?.sum ?? 0);
        sparkline.push({ date: dateFromDayKey(dk), value: Math.round(v * 100) / 100 });
      }
      const unit = p.unit ?? (mode === "count" ? "笔" : unitInfo.unit);
      return {
        ...w,
        computed: {
          kind: "metric",
          current,
          previous,
          count: inCur.length,
          mode,
          ...(unit !== undefined ? { unit } : {}),
          ...(p.target !== undefined ? { target: p.target } : {}),
          paceForecast,
          sparkline,
        },
      };
    }

    if (w.kind === "habit_grid") {
      const p = w.payload as HabitGridPayload;
      const daysCount = p.days ?? 14;
      const habitPlans = plans.filter(isHabitPlan);
      const selected =
        p.planIds && p.planIds.length > 0
          ? p.planIds.map((id) => habitPlans.find((hp) => hp.planId === id)).filter((hp): hp is NonNullable<typeof hp> => hp !== undefined)
          : habitPlans.slice(0, 6);
      const rows: HabitGridComputedRow[] = selected.map((hp) => {
        const pCheckins = checkinsByPlan.get(hp.planId) ?? [];
        const dayCounts = new Map<number, number>();
        for (const c of pCheckins) {
          const dk = dayKey(c.at, tz);
          dayCounts.set(dk, (dayCounts.get(dk) ?? 0) + 1);
        }
        const allowed = hp.weekdays && hp.weekdays.length > 0 ? new Set(hp.weekdays) : null;
        const days: HabitGridComputedRow["days"] = [];
        for (let back = daysCount - 1; back >= 0; back -= 1) {
          const dk = todayK - back;
          const cnt = dayCounts.get(dk) ?? 0;
          days.push({
            date: dateFromDayKey(dk),
            done: hp.scope === "day" ? cnt >= hp.timesPerPeriod : cnt > 0,
            count: cnt,
            scheduled: allowed === null || allowed.has(isoWeekday(dk)),
          });
        }
        const hist = streakByPlan.get(hp.planId);
        const todayDone = days[days.length - 1]?.done ?? false;
        return {
          planId: hp.planId,
          title: hp.title,
          scope: hp.scope,
          timesPerPeriod: hp.timesPerPeriod,
          currentStreak: hist?.currentStreak ?? 0,
          streakUnit: hist?.streakUnit ?? (hp.scope === "day" ? "day" : "week"),
          doneToday: todayDone,
          days,
        };
      });
      return { ...w, computed: { kind: "habit_grid", days: daysCount, rows } };
    }

    return { ...w };
  });
}

const SELECT_COLUMNS = "id, kind, title, payload_json, sort, created_ts";

export class WidgetStore {
  constructor(private db: DatabaseSync, private deps: WidgetStoreDeps) {}

  list(uid: string): Widget[] {
    const rows = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM widgets WHERE uid = ? ORDER BY sort, created_ts, id`)
      .all(uid) as unknown as WidgetRow[];
    return rows.map(rowToWidget);
  }

  create(uid: string, input: { kind: string; title: string; payload: unknown }): Widget {
    const kind = WIDGET_KINDS.find((k) => k === input.kind);
    if (!kind) throw new Error(`kind 必须是 ${WIDGET_KINDS.join(" | ")}`);
    const title = String(input.title ?? "").trim();
    if (title === "") throw new Error("title 必填");
    if (title.length > TITLE_MAX) throw new Error(`title 过长（≤${TITLE_MAX} 字）`);
    const payload = validatePayload(kind, input.payload);
    const maxSort = (this.db.prepare("SELECT MAX(sort) AS m FROM widgets WHERE uid = ?").get(uid) as { m: number | null }).m ?? 0;
    const widget: Widget = { id: `wid-${this.deps.randomUUID()}`, kind, title, payload, sort: maxSort + 1, createdTs: this.deps.now() };
    this.db
      .prepare("INSERT INTO widgets (id, uid, kind, title, payload_json, sort, created_ts) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(widget.id, uid, kind, title, JSON.stringify(payload), widget.sort, widget.createdTs);
    return widget;
  }

  /** 部分更新：title 与 payload 字段级合并（数组类如 feed/checklist 传即整体替换），合并结果整体校验 */
  update(uid: string, id: string, patch: { title?: string; payload?: unknown }): Widget {
    const row = this.db.prepare(`SELECT ${SELECT_COLUMNS} FROM widgets WHERE id = ? AND uid = ?`).get(id, uid) as unknown as WidgetRow | undefined;
    if (!row) throw new Error(`卡片 "${id}" 不存在`);
    const current = rowToWidget(row);
    let title = current.title;
    if (patch.title !== undefined) {
      if (typeof patch.title !== "string") throw new Error("title 需为字符串");
      title = patch.title.trim();
      if (title === "") throw new Error("title 不能为空");
      if (title.length > TITLE_MAX) throw new Error(`title 过长（≤${TITLE_MAX} 字）`);
    }
    let payload = current.payload;
    if (patch.payload !== undefined) {
      if (typeof patch.payload !== "object" || patch.payload === null) throw new Error("payload 必须是对象");
      const raw = patch.payload as Record<string, unknown>;
      payload = validatePayload(current.kind, { ...current.payload, ...raw });
    }
    this.db.prepare("UPDATE widgets SET title = ?, payload_json = ? WHERE id = ? AND uid = ?").run(title, JSON.stringify(payload), id, uid);
    return { ...current, title, payload };
  }

  remove(uid: string, id: string): void {
    const result = this.db.prepare("DELETE FROM widgets WHERE id = ? AND uid = ?").run(id, uid);
    if (result.changes === 0) throw new Error(`卡片 "${id}" 不存在`);
  }
}

export interface WidgetToolsDeps {
  store: WidgetStore;
  uid: string;
}

const KIND_ZH: Record<string, string> = {
  note: "便签卡",
  progress: "进度卡",
  metric: "指标卡",
  habit_grid: "习惯点阵卡",
  feed: "简报卡",
  checklist: "清单卡",
};

export function createWidgetTools(deps: WidgetToolsDeps): AppTool[] {
  const { store, uid } = deps;

  const resolveWidget = (rawId: string): Widget => {
    const input = rawId.trim();
    if (input === "") throw new Error("卡片 id 不能为空");
    const list = store.list(uid);
    const exact = list.find((w) => w.id === input);
    if (exact) return exact;
    const prefixed = input.startsWith("wid-") ? undefined : list.find((w) => w.id === `wid-${input}`);
    if (prefixed) return prefixed;
    const bare = input.startsWith("wid-") ? input.slice(4) : input;
    const matches =
      bare.length >= 4
        ? list.filter((w) => w.id.startsWith(input) || w.id.startsWith(`wid-${bare}`))
        : [];
    if (matches.length === 1) return matches[0]!;
    const candidates = list.slice(0, 5).map((w) => `「${w.title}」(${w.id})`).join("、");
    if (matches.length > 1) {
      throw new Error(`卡片 id "${rawId}" 匹配到多张：${matches.slice(0, 5).map((w) => `「${w.title}」(${w.id})`).join("、")}`);
    }
    throw new Error(`卡片 "${rawId}" 不存在${candidates ? `；现有卡片：${candidates}` : "（当前没有自定义卡片）"}`);
  };

  const formatWidgetPayload = (kind: string, payload?: WidgetPayload): string => {
    if (!payload) return "";
    if (kind === "progress") {
      const p = payload as ProgressPayload;
      return `${p.value}/${p.target}${p.unit ?? ""}`;
    }
    if (kind === "metric") {
      const p = payload as MetricPayload;
      return `${p.category}（${p.period}${p.target ? ` · 目标 ${p.target}${p.unit ?? ""}` : ""}）`;
    }
    if (kind === "habit_grid") {
      const p = payload as HabitGridPayload;
      return `近 ${p.days ?? 14} 天${p.planIds ? ` · ${p.planIds.length} 个习惯` : ""}`;
    }
    if (kind === "feed") {
      const p = payload as FeedPayload;
      return `${p.items?.length ?? 0} 条动态`;
    }
    if (kind === "checklist") {
      const p = payload as ChecklistPayload;
      const done = (p.items ?? []).filter((i) => i.done).length;
      return `${done}/${p.items?.length ?? 0} 已勾选`;
    }
    const text = (payload as NotePayload).text ?? "";
    return text.length > 200 ? `${text.slice(0, 200)}…` : text;
  };

  const createWidget: AppTool = {
    name: "create_widget",
    domain: "widget",
    timeoutMs: 5_000,
    description:
      "在用户的「今天」页驾驶舱创建一张自定义卡片（note 便签 | progress 进度 | metric 账本指标自动汇总 | habit_grid 习惯点阵 | feed 简报动态 | checklist 勾选清单）。创建前必须先向用户确认三件事：这张卡的用途、数据从哪来、以后怎么更新——说不清就先问，不要自行编造目标值或进度。卡片是驾驶舱不是便签墙，用户明确要才建。",
    parameters: {
      type: "object",
      required: ["kind", "title", "payload"],
      properties: {
        kind: { type: "string", enum: [...WIDGET_KINDS], description: "note | progress | metric | habit_grid | feed | checklist" },
        title: { type: "string", description: "卡片标题（如「本月咖啡预算」「每日兴趣简报」）" },
        payload: {
          type: "object",
          description:
            "note: {text}；progress: {value, target, unit?}；metric: {category, period: today|week|month|year, mode?: sum|avg|latest|count, target?, unit?}；habit_grid: {planIds?, days?: 7..30}；feed: {items: [{title, summary?, url?, tag?, ts?}], updatedTs?}；checklist: {items: [{id, text, done}]}",
        },
      },
    },
    output: {
      schema: {
        type: "object",
        required: ["id", "kind", "title"],
        properties: { id: { type: "string" }, kind: { type: "string" }, title: { type: "string" }, payload: { type: "object" } },
      },
      render: (_args, value) => {
        const v = value as { id: string; kind: string; title: string; payload?: WidgetPayload };
        const detail = formatWidgetPayload(v.kind, v.payload);
        return [{ type: "text", text: `已在「今天」页创建${KIND_ZH[v.kind] ?? "卡片"}「${v.title}」(${v.id})${detail ? `：${detail}` : ""}` }];
      },
      renderForUi: (_args, value) => {
        const v = value as { kind: string; title: string };
        return `已在「今天」页创建${KIND_ZH[v.kind] ?? "卡片"}「${v.title}」`;
      },
    },
    async execute(args) {
      const input = (args ?? {}) as { kind?: string; title?: string; payload?: unknown };
      const widget = store.create(uid, { kind: String(input.kind ?? ""), title: String(input.title ?? ""), payload: input.payload });
      return { id: widget.id, kind: widget.kind, title: widget.title, payload: widget.payload };
    },
    isConcurrencySafe: () => false,
  };

  const updateWidget: AppTool = {
    name: "update_widget",
    domain: "widget",
    timeoutMs: 5_000,
    description:
      "更新「今天」页的自定义卡片：progress 推进度、note 改正文、metric 改目标/周期、habit_grid 改范围、feed 刷新动态列表、checklist 更新勾选清单，也可改标题。id 在创建回执或 list_widgets 里。",
    parameters: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
        title: { type: "string" },
        payload: { type: "object", description: "部分更新：传要修改的字段即可（feed/checklist 传 items 会整体替换）" },
      },
    },
    output: {
      schema: {
        type: "object",
        required: ["id", "title"],
        properties: { id: { type: "string" }, title: { type: "string" }, payload: { type: "object" } },
      },
      render: (_args, value) => {
        const v = value as { id: string; title: string; payload?: { value?: number; target?: number; unit?: string; text?: string; items?: unknown[] } };
        const detail =
          v.payload?.value !== undefined
            ? `（当前 ${v.payload.value}${v.payload.unit ?? ""}/${v.payload.target ?? "?"}）`
            : v.payload?.text !== undefined
              ? `：${v.payload.text.slice(0, 200)}`
              : Array.isArray(v.payload?.items)
                ? `（${v.payload.items.length} 条）`
                : "";
        return [{ type: "text", text: `已更新卡片「${v.title}」(${v.id})${detail}` }];
      },
      renderForUi: (_args, value) => {
        const v = value as { title: string; payload?: { value?: number; target?: number; unit?: string } };
        const progress = v.payload?.value !== undefined ? `（当前 ${v.payload.value}${v.payload.unit ?? ""}/${v.payload.target ?? "?"}）` : "";
        return `已更新卡片「${v.title}」${progress}`;
      },
    },
    async execute(args) {
      const input = (args ?? {}) as { id?: string; title?: string; payload?: unknown };
      if (input.id === undefined || String(input.id).trim() === "") throw new Error("id 必填");
      const resolved = resolveWidget(String(input.id));
      const widget = store.update(uid, resolved.id, {
        ...(input.title !== undefined ? { title: String(input.title) } : {}),
        ...(input.payload !== undefined ? { payload: input.payload } : {}),
      });
      return { id: widget.id, title: widget.title, payload: widget.payload };
    },
    isConcurrencySafe: () => false,
  };

  const deleteWidget: AppTool = {
    name: "delete_widget",
    domain: "widget",
    timeoutMs: 5_000,
    description: "删除「今天」页的自定义卡片。删前告知用户删的是哪张；id 在 list_widgets 里。",
    parameters: {
      type: "object",
      required: ["id"],
      properties: { id: { type: "string" } },
    },
    output: {
      schema: {
        type: "object",
        required: ["id"],
        properties: { id: { type: "string" } },
      },
      render: (_args, value) => {
        const v = value as { id: string };
        return [{ type: "text", text: `已删除卡片 ${v.id}` }];
      },
    },
    async execute(args) {
      const input = (args ?? {}) as { id?: string };
      if (input.id === undefined || String(input.id).trim() === "") throw new Error("id 必填");
      const resolved = resolveWidget(String(input.id));
      store.remove(uid, resolved.id);
      return { id: resolved.id };
    },
    isConcurrencySafe: () => false,
  };

  const listWidgets: AppTool = {
    name: "list_widgets",
    domain: "widget",
    timeoutMs: 5_000,
    description: "列出「今天」页现有的自定义卡片（id/标题/类型/当前值）。建卡前先看一眼避免重复建。",
    parameters: { type: "object", properties: {} },
    output: {
      schema: {
        type: "object",
        required: ["widgets"],
        properties: { widgets: { type: "array", items: { type: "object" } } },
      },
      render: (_args, value) => {
        const list = (value as { widgets: { id: string; kind: string; title: string; payload?: WidgetPayload }[] }).widgets;
        if (list.length === 0) return [{ type: "text", text: "「今天」页还没有自定义卡片" }];
        return [{
          type: "text",
          text: `现有 ${list.length} 张卡片：\n${list.map((w) => `- ${w.id}｜${w.title}(${w.kind})：${formatWidgetPayload(w.kind, w.payload)}`).join("\n")}`,
        }];
      },
      renderForUi: (_args, value) => {
        const list = (value as { widgets: { id: string; kind: string; title: string }[] }).widgets;
        if (list.length === 0) return "「今天」页还没有自定义卡片";
        return `现有 ${list.length} 张卡片：${list.map((w) => `「${w.title}」(${w.kind})`).join("、")}`;
      },
    },
    async execute() {
      return { widgets: store.list(uid).map((w) => ({ id: w.id, kind: w.kind, title: w.title, payload: w.payload })) };
    },
    isConcurrencySafe: () => true,
  };

  return [createWidget, updateWidget, deleteWidget, listWidgets];
}
