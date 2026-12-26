import { describe, expect, it } from "vitest";
import { snapshotMetrics } from "../src/app/experiments";
import { dayKey } from "../src/app/fold";
import type { LedgerRecord } from "../src/app/ledger";

const TZ = 480;

function tsAt(date: string, hour = 10): number {
  const [y, m, d] = date.split("-").map(Number);
  return Date.UTC(y!, (m ?? 1) - 1, d ?? 1, hour, 0) - TZ * 60000;
}

describe("snapshotMetrics (experiments)", () => {
  const records: LedgerRecord[] = [
    { kind: "plan", seq: 1, ts: tsAt("2026-12-01"), source: "ui", planId: "h1", title: "跑步", scope: "day", timesPerPeriod: 1 },
    { kind: "checkin", seq: 2, ts: tsAt("2026-12-10"), source: "ui", planId: "h1", at: tsAt("2026-12-10"), done: true },
    { kind: "checkin", seq: 3, ts: tsAt("2026-12-12"), source: "ui", planId: "h1", at: tsAt("2026-12-12"), done: true },
    { kind: "checkin", seq: 4, ts: tsAt("2026-12-12", 18), source: "ui", planId: "h2", at: tsAt("2026-12-12", 18), done: true },
    { kind: "event", seq: 5, ts: tsAt("2026-12-10"), source: "ui", time: tsAt("2026-12-10"), category: "咖啡", value: 30, unit: "¥" },
    { kind: "event", seq: 6, ts: tsAt("2026-12-12"), source: "ui", time: tsAt("2026-12-12"), category: "咖啡", value: 40, unit: "¥" },
  ];

  const sK = dayKey(tsAt("2026-12-10"), TZ);
  const eK = dayKey(tsAt("2026-12-13"), TZ); // 4 days

  it("evaluates checkins daily average", () => {
    const snap = snapshotMetrics(records, { metricType: "checkins", metricRef: "" }, sK, eK, TZ);
    expect(snap.days).toBe(4);
    expect(snap.count).toBe(3);
    expect(snap.activeDays).toBe(2);
    expect(snap.value).toBe(0.75);
  });

  it("evaluates habit attainment percentage", () => {
    const snap = snapshotMetrics(records, { metricType: "habit", metricRef: "h1" }, sK, eK, TZ);
    expect(snap.value).toBe(50); // 2/4 days met
    expect(snap.unit).toBe("%");
  });

  it("evaluates category daily average with unit isolation", () => {
    const snap = snapshotMetrics(records, { metricType: "category", metricRef: "咖啡" }, sK, eK, TZ);
    expect(snap.value).toBe(17.5); // (30+40)/4
    expect(snap.unit).toBe("¥/天");
    const empty = snapshotMetrics(records, { metricType: "category", metricRef: "不存在" }, sK + 10, eK + 10, TZ);
    expect(empty.value).toBe(0);
    expect(empty.count).toBe(0);
  });

  it("excludes voided records from snapshotMetrics", () => {
    const withVoid: LedgerRecord[] = [
      ...records,
      { kind: "void", seq: 7, ts: tsAt("2026-12-12", 20), source: "ui", targetSeq: 3, reason: "误打" },
    ];
    const snap = snapshotMetrics(withVoid, { metricType: "habit", metricRef: "h1" }, sK, eK, TZ);
    expect(snap.value).toBe(25); // only 1/4 days left after void
  });
});
