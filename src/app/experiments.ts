// 7 天个人实验（2026-12-26 P3）：冻结实验前 7 天基线，实时对比实验期内指标变化（0 token 确定性折叠）。

import type { DatabaseSync } from "node:sqlite";
import { activeFlows, DAY_MS, dayKey, detectUnitInfo, inferMetricMode } from "./fold";
import type { CheckinRecord, FlowRecord, LedgerRecord, PlanRecord } from "./ledger";

export type ExperimentMetricType = "checkins" | "habit" | "category";
export type ExperimentStatus = "active" | "concluded" | "abandoned";

export interface MetricSnapshot {
  days: number;
  activeDays: number;
  value: number;
  count: number;
  unit?: string;
}

export interface ExperimentRecord {
  id: string;
  title: string;
  hypothesis: string;
  metricType: ExperimentMetricType;
  metricRef: string;
  startDate: string;
  endDate: string;
  baseline: MetricSnapshot;
  status: ExperimentStatus;
  conclusion?: string;
  createdTs: number;
  concludedTs?: number;
}

export interface ExperimentView extends ExperimentRecord {
  current: MetricSnapshot;
  elapsedDays: number;
  totalDays: number;
  deltaAbs: number;
  deltaPct: number | null;
}

interface ExperimentRow {
  id: string;
  title: string;
  hypothesis: string;
  metric_type: string;
  metric_ref: string;
  start_date: string;
  end_date: string;
  baseline_json: string;
  status: string;
  conclusion: string | null;
  created_ts: number;
  concluded_ts: number | null;
}

function dateToDayKey(dateStr: string): number {
  const [y, m, d] = dateStr.split("-").map(Number);
  return Math.floor(Date.UTC(y!, (m ?? 1) - 1, d ?? 1) / DAY_MS);
}

function dayKeyToDate(k: number): string {
  const d = new Date(k * DAY_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

/** 纯函数：计算指定 [startK, endK] 闭区间内的实验指标快照 */
export function snapshotMetrics(
  records: LedgerRecord[],
  spec: { metricType: ExperimentMetricType; metricRef: string },
  startK: number,
  endK: number,
  tz: number,
): MetricSnapshot {
  const days = Math.max(1, endK - startK + 1);
  const voided = new Set<number>();
  for (const r of records) {
    if (r.kind === "void") voided.add(r.targetSeq);
  }
  const doneCheckins: CheckinRecord[] = [];
  const plans: PlanRecord[] = [];
  for (const r of records) {
    if (r.kind === "void" || voided.has(r.seq)) continue;
    if (r.kind === "checkin" && r.done) doneCheckins.push(r);
    else if (r.kind === "plan") plans.push(r);
  }

  if (spec.metricType === "checkins") {
    const active = new Set<number>();
    let count = 0;
    for (const c of doneCheckins) {
      const dk = dayKey(c.at, tz);
      if (dk < startK || dk > endK) continue;
      count += 1;
      active.add(dk);
    }
    return {
      days,
      activeDays: active.size,
      count,
      value: Math.round((count / days) * 100) / 100,
      unit: "次/天",
    };
  }

  if (spec.metricType === "habit") {
    const plan = [...plans].reverse().find((p) => p.planId === spec.metricRef);
    const dayCounts = new Map<number, number>();
    let count = 0;
    for (const c of doneCheckins) {
      if (c.planId !== spec.metricRef) continue;
      const dk = dayKey(c.at, tz);
      if (dk < startK || dk > endK) continue;
      count += 1;
      dayCounts.set(dk, (dayCounts.get(dk) ?? 0) + 1);
    }
    const target = plan?.scope === "day" && plan.timesPerPeriod ? plan.timesPerPeriod : 1;
    let metDays = 0;
    for (const cnt of dayCounts.values()) {
      if (cnt >= target) metDays += 1;
    }
    return {
      days,
      activeDays: dayCounts.size,
      count,
      value: Math.round((metDays / days) * 100),
      unit: "%",
    };
  }

  // category
  const catFlows: FlowRecord[] = activeFlows(records).filter((f) => f.category === spec.metricRef);
  const inWin = catFlows.filter((f) => {
    const dk = dayKey(f.time, tz);
    return dk >= startK && dk <= endK;
  });
  const active = new Set(inWin.map((f) => dayKey(f.time, tz)));
  const unitInfo = detectUnitInfo(inWin.length > 0 ? inWin : catFlows);
  const mode = inferMetricMode(spec.metricRef, unitInfo.unit, unitInfo.hasValues);
  const primaryNorm = unitInfo.unit?.toLowerCase();
  const valued = inWin.filter((f): f is FlowRecord & { value: number } => {
    if (f.value === undefined) return false;
    if (!unitInfo.mixedUnits || primaryNorm === undefined) return true;
    return f.unit?.trim().toLowerCase() === primaryNorm;
  });
  if (mode === "count" || valued.length === 0) {
    return {
      days,
      activeDays: active.size,
      count: inWin.length,
      value: Math.round((inWin.length / days) * 100) / 100,
      unit: "笔/天",
    };
  }
  const sum = valued.reduce((s, f) => s + f.value, 0);
  const value = mode === "gauge" ? sum / valued.length : sum / days;
  return {
    days,
    activeDays: active.size,
    count: inWin.length,
    value: Math.round(value * 100) / 100,
    unit: mode === "gauge" ? unitInfo.unit : `${unitInfo.unit ?? ""}/天`,
  };
}

function rowToRecord(row: ExperimentRow): ExperimentRecord {
  let baseline: MetricSnapshot;
  try {
    baseline = JSON.parse(row.baseline_json) as MetricSnapshot;
  } catch {
    baseline = { days: 7, activeDays: 0, value: 0, count: 0 };
  }
  return {
    id: row.id,
    title: row.title,
    hypothesis: row.hypothesis,
    metricType: row.metric_type as ExperimentMetricType,
    metricRef: row.metric_ref,
    startDate: row.start_date,
    endDate: row.end_date,
    baseline,
    status: row.status as ExperimentStatus,
    ...(row.conclusion !== null ? { conclusion: row.conclusion } : {}),
    createdTs: row.created_ts,
    ...(row.concluded_ts !== null ? { concludedTs: row.concluded_ts } : {}),
  };
}

export class ExperimentStore {
  constructor(
    private db: DatabaseSync,
    private deps: { now(): number; randomUUID(): string },
  ) {}

  create(
    uid: string,
    records: LedgerRecord[],
    input: {
      title: string;
      hypothesis?: string;
      metricType: string;
      metricRef?: string;
      durationDays?: number;
      startDate?: string;
    },
    tz: number,
  ): ExperimentView {
    const title = String(input.title ?? "").trim();
    if (title === "" || title.length > 120) throw new Error("实验标题需为 1–120 字");
    const hypothesis = String(input.hypothesis ?? "").trim();
    if (hypothesis.length > 300) throw new Error("假设描述过长（≤300 字）");
    const metricType = (["checkins", "habit", "category"] as const).find((m) => m === input.metricType);
    if (!metricType) throw new Error("metricType 必须是 checkins | habit | category");
    const metricRef = String(input.metricRef ?? "").trim();
    if (metricType !== "checkins" && metricRef === "") throw new Error("habit/category 实验必须指定 metricRef");
    const duration = input.durationDays !== undefined ? Number(input.durationDays) : 7;
    if (!Number.isInteger(duration) || duration < 3 || duration > 30) throw new Error("实验时长需为 3–30 天");

    const now = this.deps.now();
    const todayK = dayKey(now, tz);
    const startDate = input.startDate ? String(input.startDate).trim() : dayKeyToDate(todayK);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) throw new Error("startDate 需为 YYYY-MM-DD");
    const startK = dateToDayKey(startDate);
    if (dayKeyToDate(startK) !== startDate) throw new Error(`startDate 不是合法日期 "${startDate}"`);
    const endK = startK + duration - 1;
    const endDate = dayKeyToDate(endK);

    // 冻结实验开始前 7 天作为基线
    const baseline = snapshotMetrics(records, { metricType, metricRef }, startK - 7, startK - 1, tz);
    const id = `exp-${this.deps.randomUUID()}`;
    this.db
      .prepare(
        `INSERT INTO experiments (id, uid, title, hypothesis, metric_type, metric_ref, start_date, end_date, baseline_json, status, created_ts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      )
      .run(id, uid, title, hypothesis, metricType, metricRef, startDate, endDate, JSON.stringify(baseline), now);

    const created: ExperimentRecord = {
      id,
      title,
      hypothesis,
      metricType,
      metricRef,
      startDate,
      endDate,
      baseline,
      status: "active",
      createdTs: now,
    };
    return this.toView(created, records, now, tz);
  }

  private toView(rec: ExperimentRecord, records: LedgerRecord[], now: number, tz: number): ExperimentView {
    const startK = dateToDayKey(rec.startDate);
    const endK = dateToDayKey(rec.endDate);
    const todayK = dayKey(now, tz);
    const totalDays = Math.max(1, endK - startK + 1);
    if (rec.status === "active" && todayK < startK) {
      return {
        ...rec,
        current: { days: 0, activeDays: 0, value: 0, count: 0, ...(rec.baseline.unit ? { unit: rec.baseline.unit } : {}) },
        elapsedDays: 0,
        totalDays,
        deltaAbs: 0,
        deltaPct: null,
      };
    }
    const freezeK =
      rec.status === "active"
        ? todayK
        : rec.concludedTs !== undefined
          ? dayKey(rec.concludedTs, tz)
          : endK;
    const effectiveEndK = Math.min(endK, Math.max(startK, freezeK));
    const elapsedDays = Math.max(0, Math.min(totalDays, effectiveEndK - startK + 1));
    const current = snapshotMetrics(records, { metricType: rec.metricType, metricRef: rec.metricRef }, startK, effectiveEndK, tz);
    const unitMismatch = rec.metricType === "category" && rec.baseline.unit !== undefined && current.unit !== undefined && rec.baseline.unit !== current.unit;
    const deltaAbs = unitMismatch ? 0 : Math.round((current.value - rec.baseline.value) * 100) / 100;
    const deltaPct =
      unitMismatch || rec.baseline.value === 0
        ? null
        : Math.round(((current.value - rec.baseline.value) / Math.abs(rec.baseline.value)) * 100);
    return { ...rec, current, elapsedDays, totalDays, deltaAbs, deltaPct };
  }

  list(uid: string, records: LedgerRecord[], now: number, tz: number): ExperimentView[] {
    const rows = this.db
      .prepare("SELECT * FROM experiments WHERE uid = ? ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, created_ts DESC")
      .all(uid) as unknown as ExperimentRow[];
    return rows.map((r) => this.toView(rowToRecord(r), records, now, tz));
  }

  conclude(uid: string, id: string, input: { status: "concluded" | "abandoned"; conclusion?: string }): void {
    const status = input.status === "abandoned" ? "abandoned" : "concluded";
    const conclusion = input.conclusion !== undefined ? String(input.conclusion).trim().slice(0, 500) : "";
    const res = this.db
      .prepare("UPDATE experiments SET status = ?, conclusion = ?, concluded_ts = ? WHERE uid = ? AND id = ?")
      .run(status, conclusion, this.deps.now(), uid, id);
    if (res.changes === 0) throw new Error(`实验 "${id}" 不存在`);
  }

  remove(uid: string, id: string): void {
    const res = this.db.prepare("DELETE FROM experiments WHERE uid = ? AND id = ?").run(uid, id);
    if (res.changes === 0) throw new Error(`实验 "${id}" 不存在`);
  }
}
