import { describe, expect, it } from "vitest";
import { hydrateWidgets, type Widget } from "../src/app/widgets";
import { isoWeekBounds, isoWeekKeyFromDayKey, monthBounds } from "../src/app/journal";
import { dayKey } from "../src/app/fold";
import type { LedgerRecord } from "../src/app/ledger";

const TZ = 480;
const DAY = 86400000;

function tsAt(date: string, hour = 10): number {
  const [y, m, d] = date.split("-").map(Number);
  return Date.UTC(y!, (m ?? 1) - 1, d ?? 1, hour, 0) - TZ * 60000;
}

describe("journal date helpers", () => {
  it("computes ISO week keys and round-trips bounds, rejecting non-existent W53", () => {
    const dk = dayKey(tsAt("2026-12-26"), TZ);
    const wk = isoWeekKeyFromDayKey(dk);
    expect(wk).toBe("2026-W52");
    const bounds = isoWeekBounds(wk)!;
    expect(bounds.endK - bounds.startK).toBe(6);
    expect(dk >= bounds.startK && dk <= bounds.endK).toBe(true);
    expect(isoWeekBounds("2026-W99")).toBeNull();
    expect(isoWeekBounds("2025-W53")).toBeNull();
    const jan1 = dayKey(tsAt("2026-01-01"), TZ);
    expect(isoWeekKeyFromDayKey(jan1)).toBe("2026-W01");
  });

  it("computes month bounds accurately including leap Feb", () => {
    const feb24 = monthBounds("2024-02")!;
    expect(feb24.endK - feb24.startK + 1).toBe(29);
    const feb26 = monthBounds("2026-02")!;
    expect(feb26.endK - feb26.startK + 1).toBe(28);
    expect(monthBounds("2026-13")).toBeNull();
  });
});

describe("hydrateWidgets (0-token deterministic fold)", () => {
  const now = tsAt("2026-12-15", 12);
  const records: LedgerRecord[] = [
    { kind: "event", seq: 1, ts: tsAt("2026-12-01"), source: "ui", time: tsAt("2026-12-01"), category: "餐饮", value: 100, unit: "¥" },
    { kind: "event", seq: 2, ts: tsAt("2026-12-15"), source: "ui", time: tsAt("2026-12-15"), category: "餐饮", value: 200, unit: "¥" },
    { kind: "plan", seq: 3, ts: tsAt("2026-12-01"), source: "ui", planId: "h1", title: "跑步", scope: "day", timesPerPeriod: 1 },
    { kind: "checkin", seq: 4, ts: now - DAY, source: "ui", planId: "h1", at: now - DAY, done: true },
    { kind: "checkin", seq: 5, ts: now, source: "ui", planId: "h1", at: now, done: true },
  ];

  it("hydrates metric widget with sum, unit, sparkline, and paceForecast", () => {
    const widgets: Widget[] = [
      { id: "w1", kind: "metric", title: "本月餐饮", payload: { category: "餐饮", period: "month", target: 1000 }, sort: 1, createdTs: now },
    ];
    const [h] = hydrateWidgets(widgets, records, now, TZ);
    expect(h!.computed?.kind).toBe("metric");
    if (h!.computed?.kind === "metric") {
      expect(h!.computed.current).toBe(300);
      expect(h!.computed.unit).toBe("¥");
      expect(h!.computed.target).toBe(1000);
      expect(h!.computed.sparkline.length).toBe(14);
      // 15 days elapsed out of 31 days in Dec: 300 / 15 * 31 = 620
      expect(h!.computed.paceForecast).toBe(620);
    }
  });

  it("hydrates habit_grid widget with dots, streak, and doneToday", () => {
    const widgets: Widget[] = [
      { id: "w2", kind: "habit_grid", title: "习惯看板", payload: { days: 7 }, sort: 2, createdTs: now },
    ];
    const [h] = hydrateWidgets(widgets, records, now, TZ);
    expect(h!.computed?.kind).toBe("habit_grid");
    if (h!.computed?.kind === "habit_grid") {
      expect(h!.computed.rows.length).toBe(1);
      expect(h!.computed.rows[0]!.planId).toBe("h1");
      expect(h!.computed.rows[0]!.doneToday).toBe(true);
      expect(h!.computed.rows[0]!.currentStreak).toBe(2);
      expect(h!.computed.rows[0]!.days.length).toBe(7);
    }
  });

  it("excludes tomorrow flows from metric widget and picks time-latest value in sparkline", () => {
    const wRecords: LedgerRecord[] = [
      // seq 10 晚于 seq 11，但 seq 11 后录入（补录上午读数）
      { kind: "event", seq: 10, ts: now, source: "ui", time: tsAt("2026-12-15", 20), category: "体重", value: 71.2, unit: "kg" },
      { kind: "event", seq: 11, ts: now, source: "ui", time: tsAt("2026-12-15", 8), category: "体重", value: 70.5, unit: "kg" },
      // 明天凌晨记录不得计入今日/本月窗口
      { kind: "event", seq: 12, ts: now, source: "ui", time: tsAt("2026-12-16", 1), category: "体重", value: 99, unit: "kg" },
    ];
    const widgets: Widget[] = [
      { id: "w3", kind: "metric", title: "体重", payload: { category: "体重", period: "today", mode: "latest" }, sort: 3, createdTs: now },
    ];
    const [h] = hydrateWidgets(widgets, wRecords, now, TZ);
    if (h!.computed?.kind === "metric") {
      expect(h!.computed.current).toBe(71.2);
      expect(h!.computed.sparkline[h!.computed.sparkline.length - 1]!.value).toBe(71.2);
    }
  });
});
