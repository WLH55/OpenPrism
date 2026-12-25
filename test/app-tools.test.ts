// 批次1·tools：四录入工具（模型只能经工具写账本）+ 默认助手 persona（日期注入防算术错）。

import { describe, expect, it } from "vitest";
import type { ToolDefinition } from "../src/harness/index";
import { InMemorySessionLog } from "../src/harness/index";
import { defaultAssistantPrompt } from "../src/app/persona";
import { createReadShadowTool } from "../src/app/shadow";
import { createLedgerTools } from "../src/app/tools";
import { Ledger, type FlowRecord, type PlanRecord } from "../src/app/ledger";
import { testDb } from "./helpers-db";

// 固定锚：2026-09-03 12:00 UTC（当地 UTC+8 = 20:00 周四）
const NOW = Date.UTC(2026, 8, 3, 12, 0, 0);

async function freshTools() {
  const ledger = await Ledger.open(testDb(), "u1");
  const tools = createLedgerTools({
    ledger,
    now: () => NOW,
    tzOffsetMinutes: () => -new Date(NOW).getTimezoneOffset(),
    actor: () => ({ conversationId: "c-1", agentName: "测试助手" }),
  });
  return { ledger, tools, by: (name: string) => tools.find((t) => t.name === name)! };
}

const ctx = { signal: new AbortController().signal, env: { fetch: async () => { throw new Error("no net"); }, now: () => 0, randomUUID: () => "x" } } as Parameters<ToolDefinition["execute"]>[1];

describe("record_flow", () => {
  it("落一笔 agent 来源流水：默认 time=now，actor 带会话归属", async () => {
    const { ledger, by } = await freshTools();
    const value = await by("record_flow").execute({ category: "餐饮", value: 28, unit: "¥", note: "午餐" }, ctx);
    expect(value).toMatchObject({ category: "餐饮", time: NOW });
    const record = ledger.activeRecords()[0] as FlowRecord;
    expect(record.kind).toBe("event");
    expect(record.source).toBe("agent");
    expect(record.actor).toEqual({ conversationId: "c-1", agentName: "测试助手" });
    expect(record.value).toBe(28);
  });

  it("HH:mm 时间串解析到当地今天的该时刻", async () => {
    const { ledger, by } = await freshTools();
    await by("record_flow").execute({ category: "运动", value: 30, unit: "分钟", time: "07:30" }, ctx);
    const record = ledger.activeRecords()[0] as FlowRecord;
    const d = new Date(record.time);
    expect(d.getHours()).toBe(7);
    expect(d.getMinutes()).toBe(30);
    expect(d.toDateString()).toBe(new Date(NOW).toDateString());
  });
});

describe("create_plan / checkin_plan", () => {
  it("checkin_plan 确认门（2026-11-09 误打卡修复）：描述要求只基于用户明确说出的完成事实打卡", async () => {
    const { by } = await freshTools();
    expect(by("checkin_plan").description).toContain("只基于用户明确说出的完成事实");
    expect(by("checkin_plan").description).toContain("不得凭历史推断替用户打卡");
  });

  it("建计划返回 planId 前缀；打卡引用并落 done", async () => {
    const { ledger, by } = await freshTools();
    const plan = (await by("create_plan").execute({ title: "晨跑", scope: "day" }, ctx)) as { planId: string };
    expect(plan.planId).toMatch(/^plan-/);
    const record = ledger.activeRecords()[0] as PlanRecord;
    expect(record.title).toBe("晨跑");
    const checkin = await by("checkin_plan").execute({ planId: plan.planId }, ctx);
    expect(checkin).toMatchObject({ planId: plan.planId, done: true, at: NOW });
  });

  it("未知 planId 打卡 → execute 抛错（管线层收敛为 isError TOOL_ERROR）", async () => {
    const { by } = await freshTools();
    await expect(by("checkin_plan").execute({ planId: "plan-nope" }, ctx)).rejects.toThrow();
  });
});

describe("query_ledger", () => {
  it("what=today 复用确定性折叠；what=plans 列活跃计划；category 过滤流水", async () => {
    const { by } = await freshTools();
    await by("record_flow").execute({ category: "餐饮", value: 28 }, ctx);
    await by("record_flow").execute({ category: "运动", value: 30 }, ctx);
    await by("create_plan").execute({ title: "读书", scope: "day" }, ctx);
    const today = (await by("query_ledger").execute({ what: "today" }, ctx)) as { flows: unknown[]; plans: unknown[] };
    expect(today.flows.length).toBe(2);
    expect(today.plans.length).toBe(1);
    const plans = (await by("query_ledger").execute({ what: "plans" }, ctx)) as { plans: { title: string }[] };
    expect(plans.plans[0]!.title).toBe("读书");
    const flows = (await by("query_ledger").execute({ what: "flows", category: "运动" }, ctx)) as { flows: { seq: number; category: string }[] };
    expect(flows.flows.length).toBe(1);
    expect(flows.flows[0]!.category).toBe("运动");
    expect(Number.isInteger(flows.flows[0]!.seq)).toBe(true); // seq 是 void_flow 的引用凭据
  });
});

describe("void_flow / cancel_plan（作废回路，2026-09-04 补）", () => {
  it("void_flow 按 seq 作废：折叠后不可见、审计层保留；坏 seq 抛错", async () => {
    const { ledger, by } = await freshTools();
    const flow = (await by("record_flow").execute({ category: "餐饮", value: 999 }, ctx)) as { seq: number; category: string };
    await by("void_flow").execute({ seq: flow.seq, reason: "记错金额" }, ctx);
    expect(ledger.activeRecords().some((r) => r.seq === flow.seq)).toBe(false); // 折叠剔除
    expect(ledger.readAll().some((r) => r.kind === "void")).toBe(true); // 审计保留
    const again = (await by("record_flow").execute({ category: "餐饮", value: 28 }, ctx)) as { seq: number };
    await by("void_flow").execute({ seq: again.seq }, ctx); // 无 reason 也行
    await expect(by("void_flow").execute({ seq: 999 }, ctx)).rejects.toThrow();
    await expect(by("void_flow").execute({}, ctx)).rejects.toThrow();
  });

  it("cancel_plan 按 planId 作废：计划从视图消失；未知 planId 抛错", async () => {
    const { ledger, by } = await freshTools();
    const plan = (await by("create_plan").execute({ title: "读书", scope: "day" }, ctx)) as { planId: string };
    const value = (await by("cancel_plan").execute({ planId: plan.planId }, ctx)) as { title: string };
    expect(value.title).toBe("读书");
    const plans = (await by("query_ledger").execute({ what: "plans" }, ctx)) as { plans: unknown[] };
    expect(plans.plans).toHaveLength(0);
    expect(ledger.readAll().some((r) => r.kind === "void")).toBe(true);
    await expect(by("cancel_plan").execute({ planId: "plan-nope" }, ctx)).rejects.toThrow();
  });
});

describe("工具契约", () => {
  it("七工具齐备（目标层级 2026-09-30 下线，goal 三件移除）；写工具 exclusive、查询 parallel", async () => {
    const { tools, by } = await freshTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "cancel_plan",
      "checkin_plan",
      "create_plan",
      "query_ledger",
      "record_flow",
      "update_plan",
      "void_flow",
    ]);
    expect(by("record_flow").isConcurrencySafe?.({})).toBeFalsy();
    expect(by("void_flow").isConcurrencySafe?.({})).toBeFalsy();
    expect(by("update_plan").isConcurrencySafe?.({})).toBeFalsy();
    expect(by("query_ledger").isConcurrencySafe?.({})).toBe(true);
  });

  it("render 产出文本块（模型输入与 UI 共用）", async () => {
    const { by } = await freshTools();
    const blocks = by("record_flow").output.render({ category: "餐饮", value: 28 }, { seq: 0, time: NOW, category: "餐饮" });
    const first = blocks[0] as { type: string; text: string };
    expect(first.type).toBe("text");
    expect(first.text).toContain("餐饮");
  });
});

describe("目标层级下线（2026-09-30 SDD）：goal 工具不存在、goalId 入参明确报错、what=goals 下线", () => {
  it("create_plan/update_plan 传 goalId → 明确报错而非静默忽略（防老对话上下文错行为）", async () => {
    const { by } = await freshTools();
    await expect(by("create_plan").execute({ title: "里程碑", scope: "deadline", due: "2026-10-15", goalId: "goal-any" }, ctx)).rejects.toThrow("已下线");
    const plan = (await by("create_plan").execute({ title: "日记", scope: "day" }, ctx)) as { planId: string };
    await expect(by("update_plan").execute({ planId: plan.planId, goalId: "goal-any" }, ctx)).rejects.toThrow("已下线");
    await expect(by("update_plan").execute({ planId: plan.planId, goalId: "" }, ctx)).rejects.toThrow("已下线"); // 空串（原"解除挂载"语义）同样拒绝
  });

  it("query_ledger what=goals 报未知视角；schema 无 goalId 参数", async () => {
    const { by } = await freshTools();
    await expect(by("query_ledger").execute({ what: "goals" }, ctx)).rejects.toThrow("today | plans | plan | flows");
    expect(JSON.stringify(by("create_plan").parameters)).not.toContain("goalId");
    expect(JSON.stringify(by("update_plan").parameters)).not.toContain("goalId");
    expect(JSON.stringify(by("query_ledger").parameters)).not.toContain("goalId");
  });
});

describe("update_plan（2026-09-29 账本工具能力补全）", () => {
  it("改标题与顺延 due：planId 不变、旧记录被 void、查询反映新值", async () => {
    const { ledger, by } = await freshTools();
    const plan = (await by("create_plan").execute({ title: "交报告", scope: "deadline", due: "2026-09-05" }, ctx)) as { planId: string };
    const upd = (await by("update_plan").execute({ planId: plan.planId, title: "交年度报告", due: "2026-09-10" }, ctx)) as {
      planId: string;
      title: string;
    };
    expect(upd).toMatchObject({ planId: plan.planId, title: "交年度报告" });
    const plans = (await by("query_ledger").execute({ what: "plans" }, ctx)) as { plans: { planId: string; title: string; due: string }[] };
    expect(plans.plans[0]).toMatchObject({ planId: plan.planId, title: "交年度报告", due: "2026-09-10" });
    // 折叠层只剩一条该 planId 的 plan；readAll 里旧记录被 void 引用（历史审计保留）
    expect(ledger.activeRecords().filter((r) => r.kind === "plan" && (r as PlanRecord).planId === plan.planId)).toHaveLength(1);
    expect(ledger.readAll().filter((r) => r.kind === "void")).toHaveLength(1);
  });

  it("修订剥离历史 goalId（目标层级下线）：修订后的新版本不带 goalId，已打的卡不因修订丢失", async () => {
    const { ledger, by } = await freshTools();
    // 直写一笔带 goalId 的历史计划（工具面已无法产生，模拟存量数据）
    const legacy = await ledger.append({ kind: "plan", source: "ui", planId: "plan-legacy01", title: "挂过树的旧打卡点", scope: "deadline", due: "2026-10-01", goalId: "goal-dead" }, 1000);
    await by("checkin_plan").execute({ planId: "plan-legacy01" }, ctx);
    await by("update_plan").execute({ planId: "plan-legacy01", title: "改名后的旧打卡点" }, ctx);
    const after = (await by("query_ledger").execute({ what: "plans" }, ctx)) as { plans: { planId: string; title: string }[] };
    expect(after.plans.find((p) => p.planId === "plan-legacy01")!.title).toBe("改名后的旧打卡点");
    // 断言落到账本行（评审 2026-09-30 testing）：plans 投影无条件不含 goalId，测不到真剥离；
    // PUT /api/plans 与工具共用 mergePlanUpdate，这条同时守住两路
    const activeRow = ledger.activeRecords().find((r) => r.kind === "plan" && (r as PlanRecord).planId === "plan-legacy01") as object;
    expect("goalId" in activeRow).toBe(false);
    const today = (await by("query_ledger").execute({ what: "today" }, ctx)) as { plans: { planId: string; state: string }[] };
    expect(today.plans.find((p) => p.planId === "plan-legacy01")!.state).toBe("done"); // 打卡史保留
    expect(ledger.readAll().some((r) => r.seq === legacy.seq && r.kind === "plan")).toBe(true); // 旧行留痕未删
  });

  it("报错路径：planId 不存在 / scope 换 deadline 缺 due", async () => {
    const { by } = await freshTools();
    await expect(by("update_plan").execute({ planId: "plan-nope", title: "x" }, ctx)).rejects.toThrow("不存在");
    const plan = (await by("create_plan").execute({ title: "日记", scope: "day" }, ctx)) as { planId: string };
    await expect(by("update_plan").execute({ planId: plan.planId, scope: "deadline" }, ctx)).rejects.toThrow("due");
  });
});

describe("checkin_plan 补卡 + void_flow 撤卡（2026-09-29）", () => {
  it("date/time 补历史卡：at 落在指定当地日与时刻；回执带 seq（撤卡凭据）", async () => {
    const { by } = await freshTools();
    const plan = (await by("create_plan").execute({ title: "背单词", scope: "day" }, ctx)) as { planId: string };
    const checkin = (await by("checkin_plan").execute({ planId: plan.planId, date: "2026-09-01", time: "09:30" }, ctx)) as {
      at: number;
      seq: number;
    };
    expect(Number.isInteger(checkin.seq)).toBe(true);
    const d = new Date(checkin.at);
    expect(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`).toBe("2026-09-01");
    expect(`${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`).toBe("09:30");
  });

  it("未来日期拒绝；非法 date/time 格式拒绝", async () => {
    const { by } = await freshTools();
    const plan = (await by("create_plan").execute({ title: "背单词", scope: "day" }, ctx)) as { planId: string };
    await expect(by("checkin_plan").execute({ planId: plan.planId, date: "2026-12-31" }, ctx)).rejects.toThrow("未来");
    await expect(by("checkin_plan").execute({ planId: plan.planId, date: "09-01" }, ctx)).rejects.toThrow("YYYY-MM-DD");
    await expect(by("checkin_plan").execute({ planId: plan.planId, time: "9点" }, ctx)).rejects.toThrow("HH:mm");
  });

  it("撤卡：day 型打完 void 后回到待做；deadline 型 doneEver 消失回到未开始", async () => {
    const { by } = await freshTools();
    const stateOf = async (planId: string) => {
      const today = (await by("query_ledger").execute({ what: "today" }, ctx)) as { plans: { planId: string; state: string }[] };
      return today.plans.find((p) => p.planId === planId)!.state;
    };
    const day = (await by("create_plan").execute({ title: "跑步", scope: "day" }, ctx)) as { planId: string };
    const c1 = (await by("checkin_plan").execute({ planId: day.planId }, ctx)) as { seq: number };
    expect(await stateOf(day.planId)).toBe("done");
    await by("void_flow").execute({ seq: c1.seq, reason: "打错了" }, ctx);
    expect(await stateOf(day.planId)).toBe("todo");

    const dl = (await by("create_plan").execute({ title: "交报告", scope: "deadline", due: "2026-09-10" }, ctx)) as { planId: string };
    const c2 = (await by("checkin_plan").execute({ planId: dl.planId }, ctx)) as { seq: number };
    expect(await stateOf(dl.planId)).toBe("done");
    await by("void_flow").execute({ seq: c2.seq }, ctx);
    expect(await stateOf(dl.planId)).toBe("upcoming"); // due 在未来 → 打回未开始
  });

  it("void_flow 指向 plan/goal seq → 报错引导专用工具/历史休眠", async () => {
    const { ledger, by } = await freshTools();
    await by("create_plan").execute({ title: "跑步", scope: "day" }, ctx);
    const planSeq = ledger.activeRecords().find((r) => r.kind === "plan")!.seq;
    await expect(by("void_flow").execute({ seq: planSeq }, ctx)).rejects.toThrow("cancel_plan");
    // 历史 goal 行休眠保留（目标层级下线）：不可作废，报错明说
    const goal = await ledger.append({ kind: "goal", source: "ui", goalId: "goal-hist", level: "direction", title: "健康", status: "active" }, 1000);
    await expect(by("void_flow").execute({ seq: goal.seq }, ctx)).rejects.toThrow("已下线");
  });
});

describe("query_ledger 过滤限量 + 人话回执（2026-09-29）", () => {
  it("plans 全量列出（goalId 过滤随目标层级下线）；limit 截断带 total/truncated；limit 非法拒绝", async () => {
    const { by } = await freshTools();
    await by("create_plan").execute({ title: "a", scope: "day" }, ctx);
    await by("create_plan").execute({ title: "b", scope: "week" }, ctx);
    await by("create_plan").execute({ title: "c", scope: "day" }, ctx);
    const all = (await by("query_ledger").execute({ what: "plans" }, ctx)) as { plans: { title: string }[]; total: number; truncated: boolean };
    expect(all.plans.map((p) => p.title).sort()).toEqual(["a", "b", "c"]);
    expect(all).toMatchObject({ total: 3, truncated: false });
    const limited = (await by("query_ledger").execute({ what: "plans", limit: 2 }, ctx)) as { plans: unknown[]; total: number; truncated: boolean };
    expect(limited.plans).toHaveLength(2);
    expect(limited).toMatchObject({ total: 3, truncated: true });
    await expect(by("query_ledger").execute({ what: "plans", limit: 0 }, ctx)).rejects.toThrow("limit");
  });

  it("flows limit 截断：时间倒序 + 同刻后记优先，保留最新一批", async () => {
    const { by } = await freshTools();
    await by("record_flow").execute({ category: "餐饮", value: 10 }, ctx);
    await by("record_flow").execute({ category: "餐饮", value: 20 }, ctx);
    await by("record_flow").execute({ category: "运动", value: 30 }, ctx);
    const limited = (await by("query_ledger").execute({ what: "flows", limit: 2 }, ctx)) as {
      flows: { value?: number }[];
      total: number;
      truncated: boolean;
    };
    expect(limited.flows.map((f) => f.value)).toEqual([30, 20]);
    expect(limited).toMatchObject({ total: 3, truncated: true });
  });

  it("render 三视角均为人话摘要而非 JSON 串；凭据保留——today/plans 带 planId（评审 O8；goals 视角随目标层级下线）", async () => {
    const { by } = await freshTools();
    await by("record_flow").execute({ category: "餐饮", value: 28 }, ctx);
    const created = (await by("create_plan").execute({ title: "读书", scope: "day" }, ctx)) as { planId: string };
    const render = (value: unknown) => (by("query_ledger").output!.render!({}, value) as { text: string }[])[0]!.text;
    const today = await by("query_ledger").execute({ what: "today" }, ctx);
    expect(render(today)).toContain("1 笔流水");
    expect(render(today)).toContain("连续记录");
    expect(render(today)).toContain(created.planId); // 未完成计划行带 planId——取消/打卡要拿它调工具
    expect(render(today)).not.toContain("方向进度"); // 目标层级话术零残留
    expect(render(today)).not.toContain("阶段：");
    const plans = await by("query_ledger").execute({ what: "plans" }, ctx);
    expect(render(plans)).toContain("1 个计划");
    expect(render(plans)).toContain(created.planId); // plans 摘要同样保留凭据
    const flows = await by("query_ledger").execute({ what: "flows" }, ctx);
    expect(render(flows)).toContain("1 笔流水");
    expect(render(flows)).toContain("餐饮×1");
    // 完成面数据（评审 2026-09-30 W1/O3）：模型只看得见回执——今日完成/完成存档给内置汇报，打卡 seq 给撤历史卡
    const week = (await by("create_plan").execute({ title: "周报", scope: "week" }, ctx)) as { planId: string };
    await by("checkin_plan").execute({ planId: week.planId, date: "2026-09-01", time: "09:30" }, ctx); // 周二补卡 → doing + checkins 凭据
    await by("checkin_plan").execute({ planId: created.planId }, ctx); // 读书 今日打卡 → doneToday
    const today2 = await by("query_ledger").execute({ what: "today" }, ctx);
    const text2 = render(today2);
    expect(text2).toContain("今日完成：读书");
    expect(text2).toContain("近 30 天完成 1 条：读书(");
    expect(text2).toContain(`周报(${week.planId}, doing, 打卡`); // 未完成行带打卡 seq（撤历史卡凭据）
    for (const value of [today, plans, flows, today2]) expect(render(value)).not.toContain('{"');
  });
});

describe("defaultAssistantPrompt", () => {
  it("写账纪律齐全且零工具名（2026-11-18 守则去工具名），零预设分类；日期/钟面不在 system（2026-10-14 起走回合上下文注入）", () => {
    const prompt = defaultAssistantPrompt();
    expect(prompt).toContain("顺手记一笔");
    expect(prompt).toContain("每周期几次"); // 习惯化新口径（2026-09-30）：教学必须教配额
    expect(prompt).not.toContain("record_flow"); // 守则零工具名：用法归工具 description
    expect(prompt).not.toContain("query_ledger");
    expect(prompt).not.toContain("timesPerPeriod");
    expect(prompt).not.toContain("2026-09-03"); // 钟面迁出 system
    expect(prompt).not.toContain("用户当地时间");
    expect(prompt).not.toContain("健身"); // 不举例任何默认分类
    expect(prompt).not.toContain("create_goal"); // goal 三件已下线，提示词不得再提（评审 2026-09-30 回归锚）
    expect(prompt).not.toContain("what=goals");
  });
});

describe("习惯计划（2026-09-30 习惯化：timesPerPeriod）", () => {
  const render = (tool: ToolDefinition, value: unknown): string => (tool.output!.render!({}, value) as { text: string }[])[0]!.text;

  it("建习惯计划：账本行落 timesPerPeriod；回执带习惯口径；what=plans 投影与摘要可见配额（AC7）", async () => {
    const { ledger, by } = await freshTools();
    const created = (await by("create_plan").execute({ title: "每周运动三天", scope: "week", timesPerPeriod: 3 }, ctx)) as { planId: string };
    const row = ledger.activeRecords().find((r) => r.kind === "plan") as PlanRecord;
    expect(row.timesPerPeriod).toBe(3);
    expect(render(by("create_plan"), { ...created, scope: "week" })).toContain("习惯：每周 3 天");
    const dayPlan = await by("create_plan").execute({ title: "每天喝两杯水", scope: "day", timesPerPeriod: 2 }, ctx);
    expect(render(by("create_plan"), dayPlan)).toContain("习惯：每天 2 次");
    const plans = (await by("query_ledger").execute({ what: "plans" }, ctx)) as { plans: { title: string; timesPerPeriod?: number }[] };
    expect(plans.plans.find((p) => p.title === "每周运动三天")!.timesPerPeriod).toBe(3);
    expect(render(by("query_ledger"), plans)).toContain("习惯3");
  });

  it("today 回执：习惯计划显示「本周 n/N」进度替代 state 词；top3 行带进度（AC1/AC7）", async () => {
    const { by } = await freshTools();
    const habit = (await by("create_plan").execute({ title: "每周运动三天", scope: "week", timesPerPeriod: 3 }, ctx)) as { planId: string };
    await by("checkin_plan").execute({ planId: habit.planId, date: "2026-09-01" }, ctx); // 周二补卡 → 本周 1/3（NOW 是周四，同周）
    const today = await by("query_ledger").execute({ what: "today" }, ctx);
    const text = render(by("query_ledger"), today);
    expect(text).toContain("本周 1/3");
    expect(text).toContain("今日必做：每周运动三天 1/3");
    expect(text).not.toContain("每周运动三天…doing"); // state 词被进度替代
  });

  it("校验（AC3）：timesPerPeriod 非正整数拒绝；deadline/ndays 是一次性计划，带配额明确报错", async () => {
    const { by } = await freshTools();
    await expect(by("create_plan").execute({ title: "x", scope: "deadline", due: "2026-09-10", timesPerPeriod: 3 }, ctx)).rejects.toThrow("timesPerPeriod 只支持");
    await expect(by("create_plan").execute({ title: "x", scope: "ndays", ndays: 7, timesPerPeriod: 3 }, ctx)).rejects.toThrow("timesPerPeriod 只支持");
    await expect(by("create_plan").execute({ title: "x", scope: "week", timesPerPeriod: 0 }, ctx)).rejects.toThrow("≥1");
    await expect(by("create_plan").execute({ title: "x", scope: "week", timesPerPeriod: 1.5 }, ctx)).rejects.toThrow("≥1");
  });

  it("update_plan（AC7）：改配额生效；只改标题不掉习惯（timesPerPeriod 保留）；切 deadline 剥离配额且带配额报错", async () => {
    const { ledger, by } = await freshTools();
    const habit = (await by("create_plan").execute({ title: "每周运动三天", scope: "week", timesPerPeriod: 3 }, ctx)) as { planId: string };
    await by("update_plan").execute({ planId: habit.planId, timesPerPeriod: 4 }, ctx);
    expect((ledger.activeRecords().find((r) => r.kind === "plan") as PlanRecord).timesPerPeriod).toBe(4);
    await by("update_plan").execute({ planId: habit.planId, title: "每周运动四天" }, ctx); // 只改标题
    expect((ledger.activeRecords().find((r) => r.kind === "plan") as PlanRecord).timesPerPeriod).toBe(4); // 习惯不丢
    await by("update_plan").execute({ planId: habit.planId, scope: "deadline", due: "2026-09-10" }, ctx); // 切一次性
    const switched = ledger.activeRecords().find((r) => r.kind === "plan") as PlanRecord;
    expect(switched.scope).toBe("deadline");
    expect(switched.timesPerPeriod).toBeUndefined(); // 配额随周期专属字段剥离
    await expect(by("update_plan").execute({ planId: habit.planId, scope: "ndays", ndays: 5, timesPerPeriod: 2 }, ctx)).rejects.toThrow("timesPerPeriod 只支持");
  });
});

describe("撤历史卡闭环（2026-09-29：today 的 checkins 提供凭据）", () => {
  it("补周一的卡 → today checkins 给非今日 seq → void_flow 作废 → 周期判定从进行中回退待做", async () => {
    const { by } = await freshTools();
    const plan = (await by("create_plan").execute({ title: "背单词", scope: "week" }, ctx)) as { planId: string };
    await by("checkin_plan").execute({ planId: plan.planId, date: "2026-09-01" }, ctx); // 周二（锚周内非今日，任何机器时区下都成立）
    const read = () =>
      by("query_ledger").execute({ what: "today" }, ctx) as Promise<{
        plans: { planId: string; state: string; checkins?: { seq: number; at: number }[] }[];
      }>;
    let today = await read();
    const target = today.plans.find((p) => p.planId === plan.planId)!;
    expect(target.state).toBe("doing"); // 本周有非今日打卡 → 进行中
    expect(target.checkins).toHaveLength(1);
    await by("void_flow").execute({ seq: target.checkins![0]!.seq, reason: "那天其实没背" }, ctx);
    today = await read();
    expect(today.plans.find((p) => p.planId === plan.planId)!.state).toBe("todo"); // 历史卡撤掉 → 回到待做
  });
});

describe("档案时区口径（2026-09-29：tzOffsetMinutes 注入）", () => {
  it("tz=480：today/flows 按东八区日界折叠；缺省不传仍 UTC（现状兼容）", async () => {
    const NOW2 = Date.UTC(2026, 8, 3, 18, 0, 0); // UTC 9-3 18:00 = 东八区 9-4 02:00
    const ledger = await Ledger.open(testDb(), "u-tz");
    const tools = createLedgerTools({ ledger, now: () => NOW2, tzOffsetMinutes: () => 480 });
    const by = (name: string) => tools.find((t) => t.name === name)!;
    await ledger.append({ kind: "event", source: "ui", time: Date.UTC(2026, 8, 3, 16, 30), category: "夜宵" }, NOW2); // 东八区 9-4 00:30
    const today = (await by("query_ledger").execute({ what: "today" }, ctx)) as { date: string; flows: { category: string }[] };
    expect(today.date).toBe("2026-09-04");
    expect(today.flows.map((f) => f.category)).toContain("夜宵");
    const flowsFrom4 = (await by("query_ledger").execute({ what: "flows", from: "2026-09-04" }, ctx)) as { flows: { category: string }[] };
    expect(flowsFrom4.flows.some((f) => f.category === "夜宵")).toBe(true); // 东八区口径下属 9-4
    const flowsFrom5 = (await by("query_ledger").execute({ what: "flows", from: "2026-09-05" }, ctx)) as { flows: unknown[] };
    expect(flowsFrom5.flows).toHaveLength(0);
    const ledgerUtc = await Ledger.open(testDb(), "u-tz-2");
    await ledgerUtc.append({ kind: "event", source: "ui", time: Date.UTC(2026, 8, 3, 16, 30), category: "夜宵" }, NOW2);
    const toolsUtc = createLedgerTools({ ledger: ledgerUtc, now: () => NOW2 });
    const todayUtc = (await toolsUtc.find((t) => t.name === "query_ledger")!.execute({ what: "today" }, ctx)) as { date: string };
    expect(todayUtc.date).toBe("2026-09-03"); // 缺省 UTC：同一时刻的"今天"还是 9-3
  });
});

describe("计划执行内容（2026-10-17 计划执行内容存储与AI读取：details）", () => {
  const render = (tool: ToolDefinition, value: unknown): string => (tool.output!.render!({}, value) as { text: string }[])[0]!.text;

  it("create_plan 带 details 落库；what=plans 列表只带 hasDetails 标记（全文不进摘要）；what=plan 单查返回全文", async () => {
    const { ledger, by } = await freshTools();
    const details = "高位下拉 4×8–12（90秒休息）\n坐姿划船 3×10–12\n要点：肩胛先下沉再拉，别耸肩";
    await by("create_plan").execute({ title: "周一拉日", scope: "week", timesPerPeriod: 1, details }, ctx);

    const row = ledger.activeRecords().find((r) => r.kind === "plan") as PlanRecord;
    expect(row.details).toBe(details); // 落库原文

    // 列表：标记位而无全文（防摘要膨胀）
    const plans = (await by("query_ledger").execute({ what: "plans" }, ctx)) as { plans: { planId: string; hasDetails?: boolean; details?: string }[] };
    const listed = plans.plans[0]!;
    expect(listed.hasDetails).toBe(true);
    expect(listed.details).toBeUndefined();
    expect(render(by("query_ledger"), plans)).toContain("有详情可查");
    expect(render(by("query_ledger"), plans)).not.toContain("高位下拉"); // 摘要绝不含全文

    // 单查：全文 + 骨架
    const single = (await by("query_ledger").execute({ what: "plan", planId: listed.planId }, ctx)) as { plan: { title: string; details?: string; scope: string } };
    expect(single.plan.title).toBe("周一拉日");
    expect(single.plan.details).toBe(details);
    const singleText = render(by("query_ledger"), single);
    expect(singleText).toContain("执行内容");
    expect(singleText).toContain("高位下拉 4×8–12");
  });

  it("today 视图：带详情计划出 hasDetails 标记（模型面无全文）；top3 行与未完成行渲染「有详情」提示", async () => {
    const { by } = await freshTools();
    await by("create_plan").execute({ title: "周一拉日", scope: "week", timesPerPeriod: 1, details: "腿举 4×10" }, ctx);
    const today = (await by("query_ledger").execute({ what: "today" }, ctx)) as { plans: { hasDetails?: boolean; details?: string }[]; top3: { hasDetails?: boolean }[] };
    expect(today.plans[0]!.hasDetails).toBe(true);
    expect(today.plans[0]!.details).toBeUndefined(); // 模型面绝不带全文
    expect(today.top3[0]!.hasDetails).toBe(true);
    const text = render(by("query_ledger"), today);
    expect(text).toContain("有详情");
    expect(text).not.toContain("腿举");
  });

  it("update_plan 三态：不传=保持；非空=替换；空串=清除；修订后 planId 不变历史打卡在", async () => {
    const { ledger, by } = await freshTools();
    const created = (await by("create_plan").execute({ title: "周三腿日", scope: "week", timesPerPeriod: 1, details: "腿举 4×10" }, ctx)) as { planId: string };
    await by("checkin_plan").execute({ planId: created.planId, date: "2026-09-01" }, ctx);

    await by("update_plan").execute({ planId: created.planId, title: "只改标题" }, ctx); // 不传 details
    let row = ledger.activeRecords().find((r) => r.kind === "plan") as PlanRecord;
    expect(row.details).toBe("腿举 4×10");

    await by("update_plan").execute({ planId: created.planId, details: "新内容：深蹲 5×5" }, ctx); // 替换
    row = ledger.activeRecords().find((r) => r.kind === "plan") as PlanRecord;
    expect(row.details).toBe("新内容：深蹲 5×5");

    await by("update_plan").execute({ planId: created.planId, details: "  " }, ctx); // 空白串清除
    row = ledger.activeRecords().find((r) => r.kind === "plan") as PlanRecord;
    expect(row.details).toBeUndefined();

    expect(row.planId).toBe(created.planId); // 修订三轮 planId 不变
    const checkins = ledger.activeRecords().filter((r) => r.kind === "checkin");
    expect(checkins).toHaveLength(1); // 历史打卡引用不断
  });

  it("超限拒绝（工具与 merge 同限 8000 字）；what=plan 缺 planId / 不存在报错引导", async () => {
    const { by } = await freshTools();
    await expect(by("create_plan").execute({ title: "x", scope: "day", details: "长".repeat(8001) }, ctx)).rejects.toThrow("details 过长");
    await expect(by("query_ledger").execute({ what: "plan" }, ctx)).rejects.toThrow("planId");
    await expect(by("query_ledger").execute({ what: "plan", planId: "plan-none" }, ctx)).rejects.toThrow("不存在");
  });
});

// ── read_shadow（2026-11-10 Spill 回读：压缩遮蔽区间原文按 seq 取回）──

describe("read_shadow", () => {
  const shadowUser = (text: string) => ({ type: "user/message" as const, channel: "followup" as const, message: { role: "user" as const, content: [{ type: "text" as const, text }] } });
  const shadowAssistant = (text: string) => ({ type: "assistant/message" as const, message: { role: "assistant" as const, content: [{ type: "text" as const, text }] } });

  it("按 seq 区间取回原文：区间内逐行渲染，区间外不进", async () => {
    const log = new InMemorySessionLog(() => 0);
    await log.append(shadowUser("旧问题")); // #0
    await log.append({
      type: "assistant/message",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "旧回答" },
          { type: "tool_call", id: "c1", name: "query_ledger", arguments: { what: "today" } },
        ],
      },
    }); // #1
    await log.append({ type: "tool/result", id: "c1", isError: false, content: [{ type: "text", text: "支出 28 元" }] }); // #2
    await log.append(shadowUser("新问题")); // #3
    const tool = createReadShadowTool({ log });
    const value = (await tool.execute({ start: 1, end: 2 }, ctx)) as { text: string; count: number };
    expect(value.count).toBe(2);
    expect(value.text).toContain("#seq 1–2 的原文");
    expect(value.text).toContain("#1 助手：旧回答 〔调用工具 query_ledger");
    expect(value.text).toContain("#2 工具结果：支出 28 元");
    expect(value.text).not.toContain("旧问题");
    expect(value.text).not.toContain("新问题");
  });

  it("区间校验失败就地抛错：反区间 / 过宽 / 非整数", async () => {
    const log = new InMemorySessionLog(() => 0);
    await log.append(shadowUser("一"));
    const tool = createReadShadowTool({ log });
    await expect(tool.execute({ start: 5, end: 2 }, ctx)).rejects.toThrow("区间反了");
    await expect(tool.execute({ start: 0, end: 500 }, ctx)).rejects.toThrow("单次最多 500 条");
    await expect(tool.execute({ start: 0.5, end: 2 }, ctx)).rejects.toThrow("非负整数");
  });

  it("空区间不报错：count 0 + 说明文案；失败工具结果带（失败）标记", async () => {
    const log = new InMemorySessionLog(() => 0);
    await log.append({ type: "turn/start", turn: 1 }); // #0：协议事件不渲染
    await log.append({ type: "tool/result", id: "x", isError: true, code: "TOOL_ERROR", content: [{ type: "text", text: "炸了" }] }); // #1
    const tool = createReadShadowTool({ log });
    const empty = (await tool.execute({ start: 3, end: 4 }, ctx)) as { text: string; count: number };
    expect(empty.count).toBe(0);
    expect(empty.text).toContain("区间内没有消息记录");
    const hit = (await tool.execute({ start: 0, end: 1 }, ctx)) as { text: string; count: number };
    expect(hit.count).toBe(1);
    expect(hit.text).toContain("#1 工具结果（失败 TOOL_ERROR）：炸了");
  });

  it("超长文本按 800 字截断并标注总长", async () => {
    const log = new InMemorySessionLog(() => 0);
    await log.append(shadowAssistant("长".repeat(1000))); // #0
    const tool = createReadShadowTool({ log });
    const value = (await tool.execute({ start: 0, end: 0 }, ctx)) as { text: string; count: number };
    expect(value.text).toContain("……（截断，共 1000 字）");
    expect(value.text).not.toContain("长".repeat(900));
  });
});
