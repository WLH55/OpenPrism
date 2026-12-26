// 批次4·panels fold：分类目录（归档过滤）、一分类一页（周期切片/30 天日序列/明细）、进步页四指标。全固定时钟。

import { describe, expect, it } from "vitest";
import {
  allCategoriesView,
  categoryView,
  listCategories,
  progressView,
  todayView,
  type LedgerAppend,
  type LedgerRecord,
} from "../src/app/fold";
import { taskDeepLink } from "../src/app/tasks";
import { formatWecomPlainText, splitWecomSegments } from "../src/app/wecom";

// 2026-09-03 12:00 UTC = 当地（UTC+8）周四 20:00；本周一 = 当地 8-31
const TZ = 480;
const NOW = Date.UTC(2026, 8, 3, 12, 0, 0);
const DAY = 86400000;

function records(...items: Array<LedgerAppend & { ts: number; seq?: number }>): LedgerRecord[] {
  return items.map((item, i) => ({ ...item, seq: item.seq ?? i }) as LedgerRecord);
}
const flow = (time: number, category: string, value?: number, seq?: number, unit?: string): LedgerAppend & { ts: number } => ({
  kind: "event",
  ts: 1,
  source: "ui",
  time,
  category,
  ...(value !== undefined ? { value } : {}),
  ...(unit !== undefined ? { unit } : {}),
  ...(seq !== undefined ? { seq } : {}),
});

describe("listCategories", () => {
  it("活跃流水去重出目录，按最近活动倒序；归档剔除", () => {
    const rs = records(
      flow(NOW - 3 * DAY, "运动", 30),
      flow(NOW - DAY, "餐饮", 28),
      flow(NOW - DAY + 1000, "餐饮", 18),
      flow(NOW, "学习", 1),
    );
    const stats = listCategories(rs, []);
    expect(stats.map((s) => s.category)).toEqual(["学习", "餐饮", "运动"]);
    expect(stats[1]).toMatchObject({ count: 2, lastTs: NOW - DAY + 1000 });
    expect(listCategories(rs, ["餐饮"]).map((s) => s.category)).toEqual(["学习", "运动"]);
  });
});

describe("categoryView", () => {
  const rs = records(
    flow(NOW, "运动", 30),               // 当地周四 20:00（今天）
    flow(NOW - 1 * DAY, "运动", 45),     // 周三
    flow(NOW - 5 * DAY, "运动", 20),     // 上周六（本周之外：当地 8-29 < 8-31）
    { kind: "plan", ts: NOW - DAY, source: "ui", planId: "p1", title: "晨跑", scope: "day" }, // 非流水不计
  );

  it("today：只今天；week：本周（周一起）含今天与周三、不含上周六", () => {
    const today = categoryView(rs, { category: "运动", period: "today", now: NOW, tzOffsetMinutes: TZ });
    expect(today.count).toBe(1);
    expect(today.total).toBe(30);
    const week = categoryView(rs, { category: "运动", period: "week", now: NOW, tzOffsetMinutes: TZ });
    expect(week.count).toBe(2);
    expect(week.total).toBe(75);
    expect(week.flows).toHaveLength(2);
  });

  it("month/year 切片；daily 为近 30 天本地日序列（缺日补零）", () => {
    const month = categoryView(rs, { category: "运动", period: "month", now: NOW, tzOffsetMinutes: TZ });
    expect(month.count).toBe(2); // 9 月内两天（上周六实为当地 8-29，属八月）
    const year = categoryView(rs, { category: "运动", period: "year", now: NOW, tzOffsetMinutes: TZ });
    expect(year.count).toBe(3);
    expect(year.daily).toHaveLength(30);
    expect(year.daily.at(-1)).toMatchObject({ count: 1, total: 30 }); // 今天
    expect(year.daily[24]).toMatchObject({ count: 1, total: 20 }); // 5 天前（当地 8-29）有一笔 20
    expect(year.daily[25]).toMatchObject({ count: 0, total: 0 }); // 6 天前无记录
  });

  it("无此分类返回空视图不抛错", () => {
    const view = categoryView(rs, { category: "不存在", period: "week", now: NOW, tzOffsetMinutes: TZ });
    expect(view.count).toBe(0);
    expect(view.flows).toEqual([]);
    expect(view.lastPeriod).toEqual({ count: 0, total: 0, avg: null });
  });
});

describe("categoryView B4 上期对照（2026-09-28）", () => {
  it("week 周期：lastPeriod = 上周的笔数与合计（归因句数据源）", () => {
    const rs = records(
      flow(NOW - 2 * DAY, "餐饮", 28),  // 本周（当地 9-01 周二? NOW=当地周四 20:00，本周一 8-31 → -2 天=周二）
      flow(NOW - 9 * DAY, "餐饮", 46),  // 上周
      flow(NOW - 9 * DAY + 1000, "餐饮", 4),
    );
    const view = categoryView(rs, { category: "餐饮", period: "week", now: NOW, tzOffsetMinutes: TZ });
    expect(view.count).toBe(1);
    expect(view.total).toBe(28);
    expect(view.lastPeriod).toEqual({ count: 2, total: 50, avg: 25 });
  });
});

describe("progressView", () => {
  it("四指标：连续 / 本周计划完成率 / 分类周环比 / 近 14 天趋势", () => {
    const rs = records(
      // 本周（周一 8-31 起）：餐饮 2 笔；上周：餐饮 1 笔（+100%）
      flow(NOW - 2 * DAY, "餐饮", 28),
      flow(NOW - 2 * DAY + 1000, "餐饮", 18),
      flow(NOW - 8 * DAY, "餐饮", 46),
      // 连续：今天/昨天/前天
      flow(NOW, "运动", 1),
      flow(NOW - DAY, "运动", 1),
      flow(NOW - 2 * DAY - 2000, "运动", 1),
    // 计划：本周覆盖 1 个（pA 今天建且打卡），pOld 上周建且未打卡不计入本周
      { kind: "plan", ts: NOW, source: "ui", planId: "pA", title: "今天读书", scope: "day" },
      { kind: "plan", ts: NOW - 8 * DAY, source: "ui", planId: "pOld", title: "上周的", scope: "day" },
      { kind: "checkin", ts: NOW - 1000, source: "ui", planId: "pA", at: NOW - 2000, done: true },
    );
    const view = progressView(rs, NOW, TZ);
    expect(view.streakDays).toBe(3);
    expect(view.completion).toMatchObject({ done: 1, total: 1, rate: 1 }); // 本周只 pA 覆盖
    const wow = view.weekOverWeek.find((w) => w.category === "餐饮")!;
    expect(wow).toMatchObject({ thisWeek: 2, lastWeek: 1, deltaPct: 100 });
    expect(view.trend14).toHaveLength(14);
    expect(view.trend14.at(-1)).toMatchObject({ count: 1, checkins: 1 }); // 今天：运动流水 1 + pA 打卡 1
  });
});

describe("progressView B4 基准与行为模式（2026-09-28）", () => {
  it("bestStreak 扫全史（含打卡）：断档后重计，取最长；weeklyDone8w 八周 done 打卡数", () => {
    const rs = records(
      // 历史最长 4 连（10 天前起），当前 2 连（昨天+今天）；打卡放在 5 天前与前面 4 连留 1 天断档
      flow(NOW - 10 * DAY, "运动", 1),
      flow(NOW - 9 * DAY, "运动", 1),
      flow(NOW - 8 * DAY, "运动", 1),
      flow(NOW - 7 * DAY, "运动", 1),
      flow(NOW - DAY, "运动", 1),
      flow(NOW, "运动", 1),
      { kind: "checkin", ts: NOW - 5 * DAY, source: "ui", planId: "px", at: NOW - 5 * DAY, done: true },
      { kind: "checkin", ts: NOW - 100, source: "ui", planId: "px", at: NOW - 100, done: true },
    );
    const view = progressView(rs, NOW, TZ);
    expect(view.streakDays).toBe(2);
    expect(view.bestStreak).toBe(4);
    expect(view.weeklyDone8w).toHaveLength(8);
    expect(view.weeklyDone8w.at(-1)!.done).toBe(1); // 本周：今天打卡 1 次
    expect(view.activePriorWeeks).toBe(1); // 上周开始有打卡，不硬除 7
  });

  it("insights 有信号才出声：时段聚集（≥10 笔）/ 最活跃分类 / 周均对照", () => {
    // 全部记录挤在傍晚 18:00（当地），共 12 笔「餐饮」；打卡全在两周前，上周 0 次 → 低于均值
    const evening = Date.UTC(2026, 8, 3, 10, 0, 0); // 当地 18:00
    const rs = records(
      ...Array.from({ length: 12 }, (_, i) => flow(evening + i * 1000, "餐饮", 20)),
      ...Array.from({ length: 5 }, (_, i) => ({ kind: "checkin" as const, ts: NOW - 15 * DAY + i, source: "ui" as const, planId: "px", at: NOW - 15 * DAY + i, done: true })),
    );
    const view = progressView(rs, NOW, TZ);
    expect(view.hourBuckets.evening).toBe(17); // 12 笔傍晚流水 + 5 次傍晚打卡（20:00 当地）
    expect(view.topCategory).toEqual({ category: "餐饮", count: 12 });
    expect(view.insights.some((s) => s.includes("傍晚") && s.includes("100%"))).toBe(true);
    expect(view.insights.some((s) => s.includes("「餐饮」"))).toBe(true);
    expect(view.insights.some((s) => s.includes("均值低 100%"))).toBe(true);
    // 数据太少时不出声
    const thin = progressView(records(flow(NOW, "心情")), NOW, TZ);
    expect(thin.insights).toEqual([]);
  });
});

describe("P0 统计 Bug 根治回归（B1–B7 & B10 & 企微直达）", () => {
  it("B1：categoryView 切到 today/week 时，近 30 天 daily 与 streakDays 永不被当前周期截断", () => {
    const rs = records(
      flow(NOW, "运动", 30, undefined, "分钟"),
      flow(NOW - 1 * DAY, "运动", 40, undefined, "分钟"),
      flow(NOW - 2 * DAY, "运动", 20, undefined, "分钟"),
      flow(NOW - 10 * DAY, "运动", 50, undefined, "分钟"),
    );
    const today = categoryView(rs, { category: "运动", period: "today", now: NOW, tzOffsetMinutes: TZ });
    expect(today.count).toBe(1);
    expect(today.streakDays).toBe(3);
    expect(today.daily.filter((d) => d.count > 0)).toHaveLength(4);
    expect(today.daily[19]).toMatchObject({ count: 1, total: 50 }); // 10 天前仍在 daily 中
  });

  it("B2：allCategoriesView 按单位严格隔离（不把 ¥ + 分钟 + kg 混加）且状态型指标出均值不求和", () => {
    const rs = records(
      flow(NOW, "餐饮", 35, undefined, "¥"),
      flow(NOW - 1000, "交通", 15, undefined, "¥"),
      flow(NOW - 2000, "运动", 40, undefined, "分钟"),
      flow(NOW - DAY, "体重", 68.4, undefined, "kg"),
      flow(NOW, "体重", 68.0, undefined, "kg"),
    );
    const overview = allCategoriesView(rs, [], { period: "week", now: NOW, tzOffsetMinutes: TZ });
    expect(overview.count).toBe(5);
    expect(overview.unitGroups).toHaveLength(3);
    const rmb = overview.unitGroups.find((g) => g.unit === "¥")!;
    expect(rmb.metricMode).toBe("cumulative");
    expect(rmb.total).toBe(50);
    expect(rmb.categories.find((c) => c.category === "餐饮")!.sharePct).toBe(70);
    const kg = overview.unitGroups.find((g) => g.unit === "kg")!;
    expect(kg.metricMode).toBe("gauge");
    expect(kg.avg).toBeCloseTo(68.2, 2);
    expect(kg.categories[0]!.latest).toBe(68.0);

    const weightCat = categoryView(rs, { category: "体重", period: "week", now: NOW, tzOffsetMinutes: TZ });
    expect(weightCat.metricMode).toBe("gauge");
    expect(weightCat.stats).toMatchObject({ latest: 68.0, min: 68.0, max: 68.4 });
  });

  it("B3：同进度同期对照不把上周五/周六算进周四的对照窗，且保留上周活跃本周归零分类", () => {
    // NOW = 当地周四 20:00；上周二（NOW-9d）在同进度内，上周六（NOW-5d）在同进度之外
    const rs = records(
      flow(NOW - 9 * DAY, "运动", 30, undefined, "分钟"), // 上周二：计入上周同期
      flow(NOW - 5 * DAY, "运动", 60, undefined, "分钟"), // 上周六：晚于周四 20:00，不计入同进度对照
      flow(NOW - 2 * DAY, "餐饮", 25, undefined, "¥"),    // 本周二
    );
    const sport = categoryView(rs, { category: "运动", period: "week", now: NOW, tzOffsetMinutes: TZ });
    expect(sport.lastPeriod).toMatchObject({ count: 1, total: 30 });

    const prog = progressView(rs, NOW, TZ);
    const dropped = prog.weekOverWeek.find((w) => w.category === "运动")!;
    expect(dropped).toMatchObject({ thisWeek: 0, lastWeek: 1, deltaPct: -100 });
  });

  it("B4 + B5：纯打卡用户 streakDays/checkinStreakDays > 0；本周已完成计划不因跨天归零；习惯 8 周历史留存", () => {
    const rs = records(
      { kind: "plan", ts: NOW - 20 * DAY, source: "ui", planId: "h1", title: "每周运动 3 天", scope: "week", timesPerPeriod: 3 },
      { kind: "plan", ts: NOW - 3 * DAY, source: "ui", planId: "d1", title: "周二交报告", scope: "deadline", due: "2026-09-05" },
      // 上周打了 3 天（达标）
      { kind: "checkin", ts: 1, source: "ui", planId: "h1", at: NOW - 10 * DAY, done: true },
      { kind: "checkin", ts: 2, source: "ui", planId: "h1", at: NOW - 9 * DAY, done: true },
      { kind: "checkin", ts: 3, source: "ui", planId: "h1", at: NOW - 8 * DAY, done: true },
      // 本周一/周二/周三连续打卡（今天周四还没打，streak 仍保持 3 天）
      { kind: "checkin", ts: 4, source: "ui", planId: "h1", at: NOW - 3 * DAY, done: true },
      { kind: "checkin", ts: 5, source: "ui", planId: "h1", at: NOW - 2 * DAY, done: true },
      { kind: "checkin", ts: 6, source: "ui", planId: "h1", at: NOW - 1 * DAY, done: true },
      { kind: "checkin", ts: 7, source: "ui", planId: "d1", at: NOW - 2 * DAY, done: true }, // 周二完成 deadline
    );
    const tv = todayView(rs, NOW, TZ);
    expect(tv.streakDays).toBe(3);
    expect(tv.checkinStreakDays).toBe(3);

    const pv = progressView(rs, NOW, TZ);
    expect(pv.streakDays).toBe(3);
    expect(pv.checkinStreakDays).toBe(3);
    expect(pv.completion).toEqual({ done: 2, total: 2, rate: 1 }); // h1 本周 3/3 + d1 周二已完成
    expect(pv.habitHistory).toHaveLength(1);
    expect(pv.habitHistory[0]!.weeks[6]).toMatchObject({ doneDays: 3, target: 3, met: true }); // 上周达标完整保留
    expect(pv.habitHistory[0]!.weeks[7]).toMatchObject({ doneDays: 3, target: 3, met: true }); // 本周达标
  });

  it("B7：负时区（UTC-5）daily 与 trend14 日期标签精准对齐当地日，不偏早 1 天", () => {
    const negTz = -300; // UTC-5
    // 2026-09-03 18:00 UTC = 当地（UTC-5）2026-09-03 13:00
    const nowUtc = Date.UTC(2026, 8, 3, 18, 0, 0);
    const rs = records(flow(nowUtc, "咖啡", 5, undefined, "$"));
    const cv = categoryView(rs, { category: "咖啡", period: "week", now: nowUtc, tzOffsetMinutes: negTz });
    expect(cv.daily.at(-1)!.date).toBe("2026-09-03");
    expect(cv.daily.at(-1)!.count).toBe(1);
    const pv = progressView(rs, nowUtc, negTz);
    expect(pv.trend14.at(-1)!.date).toBe("2026-09-03");
  });

  it("taskDeepLink：严格校验 origin，拒绝注入/查询/子路径；与企微纯文本清洗与分段完全兼容", () => {
    expect(taskDeepLink(undefined, { builtin: "daily-brief" })).toBe("");
    expect(taskDeepLink("ftp://bad", { builtin: "daily-brief" })).toBe("");
    expect(taskDeepLink('https://a.com" onclick="x', { builtin: "daily-brief" })).toBe("");
    expect(taskDeepLink("https://openprism.dpdns.org/?q=1", { builtin: "daily-brief" })).toBe("");
    expect(taskDeepLink("https://openprism.dpdns.org/sub", { builtin: "daily-brief" })).toBe("");
    const link = taskDeepLink("https://openprism.dpdns.org/", { builtin: "daily-brief" });
    expect(link).toContain('<a href="https://openprism.dpdns.org/today?from=wecom">');
    expect(taskDeepLink("https://openprism.dpdns.org", { builtin: "weekly-review" })).toContain(
      '<a href="https://openprism.dpdns.org/journal?tab=edition&from=wecom">',
    );
    const cleaned = formatWecomPlainText(`**今日简报**\n- 跑步${link}`);
    expect(cleaned).toContain('<a href="https://openprism.dpdns.org/today?from=wecom">📊 打开今日驾驶舱 →</a>');
    const segs = splitWecomSegments(`${"长正文\n".repeat(300)}${link}`);
    expect(segs.at(-1)).toContain('<a href="https://openprism.dpdns.org/today?from=wecom">📊 打开今日驾驶舱 →</a>');
  });

  it("评审回归：混单位主单位严格过滤、多目标日习惯达标、月习惯不强造周目标、周连胜与归档过滤、同刻边界对称", () => {
    // 1. 混单位严格只按主单位聚合（kg 为主单位 2 笔，斤 1 笔不混入均值/合计）
    const mixRs = records(
      flow(NOW - 2 * DAY, "体重", 68, undefined, "kg"),
      flow(NOW - DAY, "体重", 70, undefined, "kg"),
      flow(NOW, "体重", 140, undefined, "斤"),
    );
    const mixCat = categoryView(mixRs, { category: "体重", period: "week", now: NOW, tzOffsetMinutes: TZ });
    expect(mixCat.mixedUnits).toBe(true);
    expect(mixCat.count).toBe(3);
    expect(mixCat.stats).toMatchObject({ avg: 69, min: 68, max: 70, latest: 70 });

    // 2. “分”不被误判为状态型指标；同单位大小写合并；空 gauge 组不渲染空卡
    const unitRs = records(
      flow(NOW, "运动", 30, undefined, "分"),
      flow(NOW - 1000, "运动", 20, undefined, "分"),
      flow(NOW - 2000, "体重", 68, undefined, "kg"),
      flow(NOW - 3000, "体重", 70, undefined, "KG"),
      flow(NOW - 9 * DAY, "体温", 36.5, undefined, "℃"), // 仅上周有数据，本周无数据
    );
    const ov = allCategoriesView(unitRs, [], { period: "week", now: NOW, tzOffsetMinutes: TZ });
    expect(ov.unitGroups.find((g) => g.unit === "分")!.metricMode).toBe("cumulative");
    expect(ov.unitGroups.find((g) => g.unit === "分")!.total).toBe(50);
    expect(ov.unitGroups.filter((g) => g.unit.toLowerCase() === "kg")).toHaveLength(1);
    expect(ov.unitGroups.find((g) => g.unit === "℃")).toBeUndefined();

    // 3. 多目标日习惯（每天 3 次）仅打 1 次不算达标日；月习惯 target=null；周习惯按连续达标周计连胜
    const habitRs = records(
      { kind: "plan", ts: NOW - 20 * DAY, source: "ui", planId: "water", title: "喝水", scope: "day", timesPerPeriod: 3 },
      { kind: "plan", ts: NOW - 20 * DAY, source: "ui", planId: "gym", title: "周跑 2 天", scope: "week", timesPerPeriod: 2 },
      { kind: "plan", ts: NOW - 20 * DAY, source: "ui", planId: "book", title: "每月读书 2 天", scope: "month", timesPerPeriod: 2 },
      // 喝水：今天只打 1 次（未达 3 次），昨天打满 3 次（达标）
      { kind: "checkin", ts: 1, source: "ui", planId: "water", at: NOW, done: true },
      { kind: "checkin", ts: 2, source: "ui", planId: "water", at: NOW - DAY, done: true },
      { kind: "checkin", ts: 3, source: "ui", planId: "water", at: NOW - DAY + 1000, done: true },
      { kind: "checkin", ts: 4, source: "ui", planId: "water", at: NOW - DAY + 2000, done: true },
      // 周跑 2 天：上周打 2 天 + 本周打 2 天 → 连续 2 周达标
      { kind: "checkin", ts: 5, source: "ui", planId: "gym", at: NOW - 9 * DAY, done: true },
      { kind: "checkin", ts: 6, source: "ui", planId: "gym", at: NOW - 8 * DAY, done: true },
      { kind: "checkin", ts: 7, source: "ui", planId: "gym", at: NOW - 2 * DAY, done: true },
      { kind: "checkin", ts: 8, source: "ui", planId: "gym", at: NOW - 1 * DAY, done: true },
      // 归档分类上周有 2 笔、本周 0 笔：传入 archived 后不出现在 weekOverWeek 或预警
      flow(NOW - 9 * DAY, "旧分类", 10, undefined, "¥"),
      flow(NOW - 8 * DAY, "旧分类", 10, undefined, "¥"),
      // 上周同一毫秒（NOW - 7*DAY）：应被对称计入上期同进度对照
      flow(NOW - 7 * DAY, "咖啡", 20, undefined, "¥"),
    );
    const pv = progressView(habitRs, NOW, TZ, ["旧分类"]);
    const waterRow = pv.habitHistory.find((h) => h.planId === "water")!;
    expect(waterRow.weeks[7]!.doneDays).toBe(1); // 只有昨天打满 3 次算达标日，今天 1/3 不算
    expect(waterRow.currentStreak).toBe(1);
    const gymRow = pv.habitHistory.find((h) => h.planId === "gym")!;
    expect(gymRow.streakUnit).toBe("week");
    expect(gymRow.currentStreak).toBe(2);
    const bookRow = pv.habitHistory.find((h) => h.planId === "book")!;
    expect(bookRow.weeks[7]!.target).toBeNull();
    expect(pv.weekOverWeek.find((w) => w.category === "旧分类")).toBeUndefined();
    expect(pv.weekOverWeek.find((w) => w.category === "咖啡")).toMatchObject({ thisWeek: 0, lastWeek: 1, deltaPct: -100 });
  });
});
