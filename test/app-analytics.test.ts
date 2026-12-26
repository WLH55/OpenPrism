import { describe, expect, it } from "vitest";
import { buildAnalytics } from "../src/app/analytics";
import type { LedgerRecord } from "../src/app/ledger";

const TZ = 480; // UTC+8
const DAY = 86400000;

function tsAt(date: string, hour = 10, min = 0): number {
  const [y, m, d] = date.split("-").map(Number);
  return Date.UTC(y!, (m ?? 1) - 1, d ?? 1, hour, min) - TZ * 60000;
}

describe("buildAnalytics", () => {
  const now = tsAt("2026-12-26", 18, 0);

  it("isolates units strictly and never sums across currency/duration/gauge", () => {
    const records: LedgerRecord[] = [
      { kind: "event", seq: 1, ts: tsAt("2026-12-25"), source: "ui", time: tsAt("2026-12-25", 12), category: "餐饮", value: 45, unit: "¥", note: "午饭" },
      { kind: "event", seq: 2, ts: tsAt("2026-12-26"), source: "ui", time: tsAt("2026-12-26", 12), category: "交通", value: 15, unit: "¥", note: "地铁" },
      { kind: "event", seq: 3, ts: tsAt("2026-12-26"), source: "ui", time: tsAt("2026-12-26", 19), category: "运动", value: 30, unit: "分", note: "慢跑" },
      { kind: "event", seq: 4, ts: tsAt("2026-12-25"), source: "ui", time: tsAt("2026-12-25", 8), category: "体重", value: 70.5, unit: "kg" },
      { kind: "event", seq: 5, ts: tsAt("2026-12-26"), source: "ui", time: tsAt("2026-12-26", 8), category: "体重", value: 70.1, unit: "kg" },
    ];
    const res = buildAnalytics(records, [], { range: "week", now, tzOffsetMinutes: TZ });

    const yenPanel = res.metrics.unitPanels.find((u) => u.unit === "¥");
    expect(yenPanel).toBeDefined();
    expect(yenPanel!.metricMode).toBe("cumulative");
    expect(yenPanel!.total).toBe(60);

    const minCat = res.metrics.categories.find((c) => c.category === "运动");
    expect(minCat).toBeDefined();
    expect(minCat!.metricMode).toBe("cumulative"); // “分”不被误判为评分 gauge

    const weightCat = res.metrics.categories.find((c) => c.category === "体重");
    expect(weightCat!.metricMode).toBe("gauge");
    expect(weightCat!.latest).toBe(70.1);
    expect(weightCat!.avg).toBeCloseTo(70.3, 2);
  });

  it("computes pace curve for cumulative week/month and detects outliers with >=7 samples", () => {
    const records: LedgerRecord[] = [];
    let seq = 1;
    for (let back = 10; back >= 0; back -= 1) {
      const t = now - back * DAY;
      const val = back === 1 ? 500 : 20;
      records.push({
        kind: "event",
        seq: seq++,
        ts: t,
        source: "ui",
        time: t,
        category: "消费",
        value: val,
        unit: "¥",
        note: back === 1 ? "聚餐" : "日常",
      });
    }
    const res = buildAnalytics(records, [], { range: "month", now, tzOffsetMinutes: TZ });
    const cat = res.metrics.categories.find((c) => c.category === "消费")!;
    expect(cat.paceCurve).not.toBeNull();
    expect(cat.paceCurve!.length).toBe(31);
    const outlier = cat.signalSeries.find((p) => p.isOutlier);
    expect(outlier).toBeDefined();
    expect(outlier!.value).toBe(500);
    expect(outlier!.topNote).toBe("聚餐");
  });

  it("gates keystone lifts on >=4 days per side and computes load curve when >=7 active days", () => {
    const records: LedgerRecord[] = [];
    let seq = 1;
    records.push({ kind: "plan", seq: seq++, ts: now - 30 * DAY, source: "ui", planId: "p1", title: "晨跑", scope: "day", timesPerPeriod: 1 });
    records.push({ kind: "plan", seq: seq++, ts: now - 30 * DAY, source: "ui", planId: "p2", title: "阅读", scope: "day", timesPerPeriod: 1 });
    records.push({ kind: "plan", seq: seq++, ts: now - 30 * DAY, source: "ui", planId: "p3", title: "写作", scope: "day", timesPerPeriod: 1 });

    // 5 天跑了步并完成阅读+写作；5 天没跑步仅完成阅读
    for (let d = 1; d <= 5; d += 1) {
      const base = now - d * DAY;
      records.push({ kind: "checkin", seq: seq++, ts: base, source: "ui", planId: "p1", at: base, done: true });
      records.push({ kind: "checkin", seq: seq++, ts: base + 1000, source: "ui", planId: "p2", at: base + 1000, done: true });
      records.push({ kind: "checkin", seq: seq++, ts: base + 2000, source: "ui", planId: "p3", at: base + 2000, done: true });
    }
    for (let d = 6; d <= 10; d += 1) {
      const base = now - d * DAY;
      records.push({ kind: "checkin", seq: seq++, ts: base, source: "ui", planId: "p2", at: base, done: true });
    }

    const res = buildAnalytics(records, [], { range: "30d", now, tzOffsetMinutes: TZ });
    const runLift = res.rhythm.keystoneLifts.find((k) => k.planId === "p1");
    expect(runLift).toBeDefined();
    expect(runLift!.withDays).toBe(5);
    expect(runLift!.withoutDays).toBe(5);
    expect(runLift!.withAvgOthers).toBe(2);
    expect(runLift!.withoutAvgOthers).toBe(1);
    expect(runLift!.liftAbs).toBe(1);

    expect(res.rhythm.loadCurve.length).toBeGreaterThan(0);
    expect(res.rhythm.punchcard.length).toBe(84);
    expect(res.overview.calendar90d.length).toBe(90);
  });

  it("filters archived categories out of overview and metrics", () => {
    const records: LedgerRecord[] = [
      { kind: "event", seq: 1, ts: now, source: "ui", time: now, category: "隐藏分类", value: 100, unit: "¥" },
      { kind: "event", seq: 2, ts: now, source: "ui", time: now, category: "正常分类", value: 20, unit: "¥" },
    ];
    const res = buildAnalytics(records, ["隐藏分类"], { range: "30d", now, tzOffsetMinutes: TZ });
    expect(res.overview.totalFlows).toBe(1);
    expect(res.metrics.categories.map((c) => c.category)).toEqual(["正常分类"]);
  });

  it("aligns rolling 30d unitPanels with categories and overview across month boundary", () => {
    const d28Ago = tsAt("2026-11-28", 12); // 上个自然月，但在近 30 天滚动窗内
    const records: LedgerRecord[] = [
      { kind: "event", seq: 1, ts: d28Ago, source: "ui", time: d28Ago, category: "交通", value: 50, unit: "¥" },
      { kind: "event", seq: 2, ts: now, source: "ui", time: now, category: "餐饮", value: 30, unit: "¥" },
    ];
    const res = buildAnalytics(records, [], { range: "30d", now, tzOffsetMinutes: TZ });
    expect(res.overview.totalFlows).toBe(2);
    const yenPanel = res.metrics.unitPanels.find((u) => u.unit === "¥");
    expect(yenPanel?.count).toBe(2);
    expect(yenPanel?.total).toBe(80);
    const catSum = res.metrics.categories.reduce((s, c) => s + c.total, 0);
    expect(catSum).toBe(80);
  });

  it("handles negative TZ, mixedUnits gauge without fake zeros, negative baseline deltaPct, and new-habit clamping", () => {
    const negTz = -300; // UTC-5
    const negNow = Date.UTC(2026, 11, 26, 20, 0) - negTz * 60000;
    const records: LedgerRecord[] = [
      // 负气温读数：去年/上期 -2℃，本期 2 笔 -1℃（℃ 为多数主单位），变化率应为 +50%（而非 -50%）
      { kind: "event", seq: 1, ts: negNow - 10 * DAY, source: "ui", time: negNow - 10 * DAY, category: "气温", value: -2, unit: "℃" },
      { kind: "event", seq: 2, ts: negNow - 1 * DAY, source: "ui", time: negNow - 1 * DAY, category: "气温", value: -1, unit: "℃" },
      { kind: "event", seq: 6, ts: negNow - 2 * DAY, source: "ui", time: negNow - 2 * DAY, category: "气温", value: -1, unit: "℃" },
      // 同日混入一条非主单位，不应在 gauge 序列里制造 value=0, count=1 的假点
      { kind: "event", seq: 3, ts: negNow, source: "ui", time: negNow, category: "气温", value: 30, unit: "°f" },
      // 今天新建的日习惯在 90d 窗口内 targetDays 应为 1（而非 90）
      { kind: "plan", seq: 4, ts: negNow, source: "ui", planId: "p-new", title: "新习惯", scope: "day", timesPerPeriod: 1 },
      { kind: "checkin", seq: 5, ts: negNow, source: "ui", planId: "p-new", at: negNow, done: true },
    ];
    const res = buildAnalytics(records, [], { range: "week", now: negNow, tzOffsetMinutes: negTz });
    const temp = res.metrics.categories.find((c) => c.category === "气温")!;
    expect(temp.metricMode).toBe("gauge");
    expect(temp.deltaPct).toBe(50);
    const todayPt = temp.signalSeries[temp.signalSeries.length - 1]!;
    expect(todayPt.count).toBe(0); // 非主单位不计入有效值点数

    const res90 = buildAnalytics(records, [], { range: "90d", now: negNow, tzOffsetMinutes: negTz });
    const pNew = res90.execution.planStats.find((p) => p.planId === "p-new")!;
    expect(pNew.targetDays).toBe(1);
    expect(pNew.doneDays).toBe(1);
    expect(pNew.rate).toBe(1);
    // 只有今天 1 天有打卡（nextEligible === 0），loadCurve 不应伪造 0% 次日活跃率
    expect(res90.rhythm.loadCurve).toEqual([]);
  });
});
