// H5·context 层：启发式计量、压缩区间选择（按完整轮次保留，2026-11-18）、两阶段压缩事务、
// shrink 校验、稳定性检查、压力触发（含失败仅告警）、溢出路由与替换代数闸门。

import { describe, expect, it } from "vitest";
import {
  DEFAULT_COMPACTION,
  compactConversation,
  selectShadowInterval,
  type CompactDeps,
} from "../src/harness/context/compact";
import {
  calibratedRequestTokens,
  IMAGE_HEURISTIC_TOKENS,
  heuristicMessageTokens,
  heuristicRequestTokens,
  heuristicTextTokens,
} from "../src/harness/context/meter";
import { effectiveCompactionThreshold } from "../src/harness/context/compact";
import { createAgent } from "../src/harness/core/agent";
import type { ToolDefinition } from "../src/harness/tools/registry";
import { llmFailure } from "../src/harness/llm/errors";
import { createMockLlmAdapter, type MockScriptStep } from "../src/harness/llm/mock";
import { InMemorySessionLog } from "../src/harness/session/log";
import { DEFAULT_PRUNE, deriveMessages, projectSurface, type SurfaceItem } from "../src/harness/session/project";
import { currentGeneration } from "../src/harness/session/queries";
import type { AssistantMessage, Message, UserMessage } from "../src/harness/types";
import { echoTool, fakeEnv } from "./helpers";

const user = (text: string): UserMessage => ({ role: "user", content: [{ type: "text", text }] });
const assistantWithCall = (id: string): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "tool_call", id, name: "t", arguments: {} }],
});
const toolResult = (id: string): Message => ({
  role: "tool_result",
  callId: id,
  isError: false,
  content: [{ type: "text", text: "r" }],
});

function depsOf(log: InMemorySessionLog, script: MockScriptStep[], contextWindow = 1000): CompactDeps {
  const mock = createMockLlmAdapter(script);
  return {
    sessionLog: log,
    adapter: mock.adapter,
    model: { provider: "p", model: "m" },
    system: "S",
    tools: [],
    config: { ...DEFAULT_COMPACTION, contextWindow },
  };
}

async function seedConversation(log: InMemorySessionLog): Promise<void> {
  await log.append({ type: "turn/start", turn: 1 });
  await log.append({ type: "user/message", channel: "followup", message: user(`第一个问题：${"详".repeat(60)}`) });
  await log.append({ type: "assistant/message", message: { role: "assistant", content: [{ type: "text", text: `第一个回答：${"答".repeat(60)}` }] } });
  await log.append({ type: "turn/start", turn: 2 });
  await log.append({ type: "user/message", channel: "followup", message: user("第二个问题") });
}

describe("启发式计量与日志校准轨", () => {
  it("CJK 1.0 / 非 CJK 0.3 加权 + 每内容块 4 + 每消息 role 4；请求级含 system、工具 wire 包装与 maxTokens", () => {
    expect(heuristicTextTokens("abcd")).toBe(2); // ceil(1.2)
    expect(heuristicTextTokens("abc")).toBe(1); // ceil(0.9)
    expect(heuristicTextTokens("abcde")).toBe(2); // ceil(1.5)
    expect(heuristicTextTokens("中文测试")).toBe(4);
    expect(heuristicMessageTokens(user("abcd"))).toBe(4 + 4 + 2);
    expect(heuristicRequestTokens("abcd", [], [user("abcd")])).toBe(2 + 10);
    expect(heuristicRequestTokens("abcd", [], [user("abcd")], 100)).toBe(112);
    const tools = [{ name: "t", description: "d", parameters: { type: "object" } }];
    expect(heuristicRequestTokens("", tools, [])).toBe(heuristicTextTokens(JSON.stringify(tools)) + 24);
  });

  it("图片按单图固定视觉开销计（与 base64 长度无关）；文本附件含包装标题；tool_call 含 name/id", () => {
    const image: UserMessage = { role: "user", content: [{ type: "image", mediaType: "image/webp", data: "A".repeat(400_000) }] };
    expect(heuristicMessageTokens(image)).toBe(4 + 4 + IMAGE_HEURISTIC_TOKENS);
    const file: UserMessage = { role: "user", content: [{ type: "file", name: "a.txt", mediaType: "text/plain", text: "abcd" }] };
    expect(heuristicMessageTokens(file)).toBe(4 + 4 + heuristicTextTokens("【附件 a.txt】\n") + heuristicTextTokens("abcd"));
    const call: AssistantMessage = { role: "assistant", content: [{ type: "tool_call", id: "call_123", name: "query_ledger", arguments: { a: 1 } }] };
    expect(heuristicMessageTokens(call)).toBe(
      4 + 4 + heuristicTextTokens("query_ledger") + heuristicTextTokens("call_123") + heuristicTextTokens('{"a":1}'),
    );
  });

  it("calibratedRequestTokens：锚定最近 usage.input，叠加后续增量与 maxTokens；其后有 compaction/summary 则退回启发式", () => {
    const events: import("../src/harness/session/events").SessionEvent[] = [
      { seq: 0, ts: 0, type: "user/message", channel: "followup", message: user("旧消息") },
      { seq: 1, ts: 1, type: "assistant/message", message: { role: "assistant", content: [{ type: "text", text: "旧回复" }] }, usage: { input: 5000, output: 120, cacheRead: 0 } },
      { seq: 2, ts: 2, type: "user/message", channel: "followup", message: user("中文问题") },
    ];
    const calibrated = calibratedRequestTokens(events, "S", [], [], 256);
    expect(calibrated).toBe(5120 + heuristicMessageTokens(user("中文问题")) + 256);

    const afterCompact: import("../src/harness/session/events").SessionEvent[] = [
      ...events,
      { seq: 3, ts: 3, type: "compaction/summary", shadowed: [0, 1], summary: "s", generation: 1 },
    ];
    expect(calibratedRequestTokens(afterCompact, "S", [], [user("中文问题")], 256)).toBe(
      heuristicRequestTokens("S", [], [user("中文问题")], 256),
    );

    // 滑窗 maxRecentTurns 启用时退回全量启发式
    expect(calibratedRequestTokens(events, "S", [], [user("中文问题")], 256, DEFAULT_PRUNE, 3)).toBe(
      heuristicRequestTokens("S", [], [user("中文问题")], 256),
    );

    // 新回合 context 替换旧回合 context（不叠加）+ 超长 tool/result 先裁剪后计量
    const multiTurn: import("../src/harness/session/events").SessionEvent[] = [
      { seq: 0, ts: 0, type: "user/message", channel: "followup", message: user("旧问题"), context: "旧上下文记忆内容".repeat(5) },
      { seq: 1, ts: 1, type: "assistant/message", message: { role: "assistant", content: [{ type: "text", text: "旧回复" }] }, usage: { input: 5000, output: 100, cacheRead: 0 } },
      { seq: 2, ts: 2, type: "user/message", channel: "followup", message: user("新问题"), context: "新上下文记忆内容".repeat(5) },
      { seq: 3, ts: 3, type: "tool/result", id: "c1", isError: false, content: [{ type: "text", text: "长".repeat(20_000) }] },
    ];
    const calMulti = calibratedRequestTokens(multiTurn, "S", [], [], 0);
    expect(calMulti).toBeLessThan(12_000); // 裁剪后约 ~5170 + ~5200 ≈ 10370，远低于未裁剪的 25100+
  });
});

describe("selectShadowInterval（按完整轮次保留，2026-11-18）", () => {
  /** 三轮各一条消息的表面（seq 与 turn/start 序号对齐） */
  const threeTurns: SurfaceItem[] = [
    { seq: 0, message: user("a") },
    { seq: 1, message: user("b") },
    { seq: 2, message: user("c") },
  ];

  it("token 预算内多保整轮：预算够两段就整两段保留，保留区从轮边界起", () => {
    const retain = heuristicMessageTokens(user("b")) + heuristicMessageTokens(user("c"));
    const interval = selectShadowInterval(threeTurns, [0, 1, 2], retain)!;
    expect(interval.endSeq).toBe(0); // b、c 整轮保留，a 入压缩区间
    expect(interval.items).toHaveLength(1);
  });

  it("装不下即停：预算只够最后一段就停在那，不再吞半轮", () => {
    const interval = selectShadowInterval(threeTurns, [0, 1, 2], heuristicMessageTokens(user("c")))!;
    expect(interval.endSeq).toBe(1); // b 段加进来会超预算 → 停，只保 c
    expect(interval.items).toHaveLength(2);
  });

  it("轮内多消息按整轮保留：切点不落轮中间（配对天然完整）", () => {
    const surface: SurfaceItem[] = [
      { seq: 0, message: user("u1") },
      { seq: 1, message: assistantWithCall("c1") },
      { seq: 2, message: toolResult("c1") },
      { seq: 3, message: user("u2") },
    ];
    const interval = selectShadowInterval(surface, [0, 3], heuristicMessageTokens(user("u2")))!;
    expect(interval.endSeq).toBe(2); // 保留区 = 最后一段整体（u1+a1+r1 入区间）
    expect(interval.items).toHaveLength(3);
  });

  it("retain=0（溢出路径）只保留最后一个 turn 分段", () => {
    const interval = selectShadowInterval(threeTurns, [0, 1, 2], 0)!;
    expect(interval.endSeq).toBe(1);
    expect(selectShadowInterval([threeTurns[0]!], [0], 0)).toBeNull(); // 单条不可压
    expect(selectShadowInterval(threeTurns, [0], 0)).toBeNull(); // 无轮切点（整面单段）不可压
  });
});

describe("compactConversation", () => {
  it("未过阈且未 force → changed false，不消耗摘要请求", async () => {
    const log = new InMemorySessionLog(() => 0);
    await seedConversation(log);
    const deps = depsOf(log, [{ kind: "text", text: "不该被调用" }], 100_000);
    const result = await compactConversation(deps, {});
    expect(result.changed).toBe(false);
    expect(result.generation).toBe(0);
    expect((deps.adapter as { name: string }).name).toBe("mock");
  });

  it("force 压缩：摘要提交、遮蔽生效、代数 +1", async () => {
    const log = new InMemorySessionLog(() => 0);
    await seedConversation(log);
    const deps = depsOf(log, [{ kind: "text", text: "# 摘要\n聊了两个问题" }]);
    const result = await compactConversation(deps, { force: true, retainTokens: heuristicMessageTokens(user("第二个问题")) });
    expect(result.changed).toBe(true);
    expect(result.generation).toBe(1);
    const summaryEvent = log.readAll().find((event) => event.type === "compaction/summary");
    expect(summaryEvent).toBeDefined();
    expect(currentGeneration(log.readAll())).toBe(1);
    // 投影：遮蔽区间被 checkpoint 替换（checkpoint 末尾带区间回读标注，2026-11-10 Spill 回读）
    const surface = projectSurface(log.readAll());
    expect((surface[0]!.message.content[0] as { text: string }).text).toBe(
      "# 摘要\n聊了两个问题\n\n〔以上为压缩摘要；序号 1–2 的原文保留在日志中，可用 read_shadow 工具按区间取回〕",
    );
    expect(surface[surface.length - 1]!.message).toEqual(user("第二个问题"));
  });

  it("shrink 校验：摘要比被遮蔽区间还大 → 抛错、不提交", async () => {
    const log = new InMemorySessionLog(() => 0);
    await seedConversation(log);
    const huge = "概".repeat(500);
    const deps = depsOf(log, [{ kind: "text", text: huge }]);
    await expect(compactConversation(deps, { force: true, retainTokens: 0 })).rejects.toThrow(/shrink/);
    expect(log.readAll().some((event) => event.type === "compaction/summary")).toBe(false);
  });

  it("稳定性检查：摘要期间 Surface 变更 → 放弃提交", async () => {
    const log = new InMemorySessionLog(() => 0);
    await seedConversation(log);
    const deps = depsOf(log, [
      {
        kind: "fn",
        fn: async () => {
          // 摘要请求进行中，一条新消息到达（inject 通道）
          await log.append({ type: "user/message", channel: "inject", message: user("新消息") });
          return { message: { role: "assistant", content: [{ type: "text", text: "# 摘要" }] } };
        },
      },
    ]);
    const result = await compactConversation(deps, { force: true, retainTokens: 0 });
    expect(result.changed).toBe(false);
    expect(log.readAll().some((event) => event.type === "compaction/summary")).toBe(false);
  });
});

describe("摘要指令可配置（2026-10-19 压缩摘要指令适配个人助理）", () => {
  it("summaryInstruction 自定义值随摘要请求末条 user 消息发出", async () => {
    const log = new InMemorySessionLog(() => 0);
    await seedConversation(log);
    const mock = createMockLlmAdapter([{ kind: "text", text: "# 摘要\n短摘要" }]);
    const deps: CompactDeps = {
      sessionLog: log,
      adapter: mock.adapter,
      model: { provider: "p", model: "m" },
      system: "S",
      tools: [],
      config: { ...DEFAULT_COMPACTION, contextWindow: 10, summaryInstruction: "自定义压缩指令" },
    };
    const result = await compactConversation(deps, { force: true, retainTokens: heuristicMessageTokens(user("第二个问题")) });
    expect(result.changed).toBe(true);
    const instruction = mock.requests[0]!.messages.at(-1)!;
    const block = (instruction.content as { type: string; text?: string }[])[0]!;
    expect(instruction.role).toBe("user");
    expect(block.type === "text" && block.text === "自定义压缩指令").toBe(true);
  });

  it("缺省指令为领域中立口径：含「决定与约定」小节，不含 coding 专属小节", async () => {
    const log = new InMemorySessionLog(() => 0);
    await seedConversation(log);
    const mock = createMockLlmAdapter([{ kind: "text", text: "# 摘要\n短摘要" }]);
    const deps: CompactDeps = {
      sessionLog: log,
      adapter: mock.adapter,
      model: { provider: "p", model: "m" },
      system: "S",
      tools: [],
      config: { ...DEFAULT_COMPACTION, contextWindow: 10 },
    };
    await compactConversation(deps, { force: true, retainTokens: heuristicMessageTokens(user("第二个问题")) });
    const instruction = mock.requests[0]!.messages.at(-1)!;
    const text = ((instruction.content as { type: string; text?: string }[])[0] as { text: string }).text;
    expect(text).toContain("# 决定与约定");
    expect(text).toContain("# 关键事实与数值");
    expect(text).not.toContain("# 文件与代码");
    expect(text).not.toContain("# 错误与修复");
  });
});

describe("agent 集成：压力与溢出", () => {
  it("压力过阈触发压缩；区间不足时失败仅告警不阻塞 Turn", async () => {
    const log = new InMemorySessionLog(() => 0);
    const mock = createMockLlmAdapter([
      { kind: "text", text: "第一回合回复" }, // turn1 step1（压力已过阈但单轮历史不可压 → 告警不阻塞）
      { kind: "text", text: "# 摘要" }, // turn2 step1 前的压缩摘要请求
      { kind: "text", text: "done" }, // turn2 step1 重build后的正式回复
    ]);
    const agent = createAgent({
      env: fakeEnv(),
      sessionLog: log,
      adapter: mock.adapter,
      model: { provider: "p", model: "m", contextWindow: 120 },
      systemPrompt: () => "S",
      tools: [echoTool],
    });
    agent.followup("x".repeat(300)); // 启发式 ≈98 tokens ≥ 0.8×120；单轮历史无轮切点 → 压缩告警不阻塞
    await agent.whenIdle();
    agent.followup("y".repeat(300)); // 两轮历史 → 压缩成功，重建请求
    await agent.whenIdle();

    const summaryEvent = log.readAll().find((event) => event.type === "compaction/summary");
    expect(summaryEvent).toBeDefined();
    expect(mock.requests).toHaveLength(3);
    const secondRequest = mock.requests[2]!.messages;
    expect((secondRequest[0]!.content[0] as { text: string }).text).toBe(
      "# 摘要\n\n〔以上为压缩摘要；序号 1–3 的原文保留在日志中，可用 read_shadow 工具按区间取回〕",
    );
    const reasons = log.readAll().filter((event) => event.type === "turn/end");
    expect(reasons.every((event) => (event as { reason: string }).reason === "completed")).toBe(true);
  });

  it("溢出路由：CONTEXT_WINDOW_EXCEEDED → 强制压缩（retain=0）→ 代数前进 → 重试一次成功", async () => {
    const log = new InMemorySessionLog(() => 0);
    const mock = createMockLlmAdapter([
      { kind: "text", text: "第一回合详细回复".repeat(10) }, // turn1 正常（体量大于摘要+回读标注）
      { kind: "failure", failure: llmFailure("CONTEXT_WINDOW_EXCEEDED", "maximum context length exceeded", { status: 400 }) },
      { kind: "text", text: "概要" }, // 压缩摘要请求
      { kind: "text", text: "好了" }, // 溢出重试
    ]);
    const agent = createAgent({
      env: fakeEnv(),
      sessionLog: log,
      adapter: mock.adapter,
      model: { provider: "p", model: "m" },
      systemPrompt: () => "S",
    });
    agent.followup("第一回合详细问题".repeat(10));
    await agent.whenIdle();
    agent.followup("二");
    await agent.whenIdle();

    const reasons = log
      .readAll()
      .filter((event) => event.type === "turn/end")
      .map((event) => (event as { reason: string }).reason);
    expect(reasons).toEqual(["completed", "completed"]);
    expect(currentGeneration(log.readAll())).toBe(1);
    expect(mock.requests).toHaveLength(4);
    // 重试请求以 checkpoint 开头
    const retryRequest = mock.requests[3]!.messages;
    expect((retryRequest[0]!.content[0] as { text: string }).text).toBe(
      "概要\n\n〔以上为压缩摘要；序号 1–3 的原文保留在日志中，可用 read_shadow 工具按区间取回〕",
    );
    // 摘要请求复用会话前缀（同 system + 被压区间消息）
    expect(mock.requests[2]!.system).toBe("S");
    expect(mock.requests[2]!.toolChoice).toBeUndefined(); // tools=[] 时 wire 层不传，此处验证摘要未损坏前缀
  });

  it("effectiveCompactionThreshold 与连续压缩失败熔断（maxConsecutiveCompactionFailures）", async () => {
    expect(effectiveCompactionThreshold({ ...DEFAULT_COMPACTION, contextWindow: 200_000, thresholdRatio: 0.8, workingBudgetTokens: 28_000 })).toBe(28_000);
    expect(effectiveCompactionThreshold({ ...DEFAULT_COMPACTION, contextWindow: 16_000, thresholdRatio: 0.8, workingBudgetTokens: 28_000 })).toBe(12_800);

    const failLog = new InMemorySessionLog(() => 0);
    const failMock = createMockLlmAdapter([
      // turn1: 阈值触发但单轮无切点 → 失败#1（不发摘要请求），随后 turn1 正常回复
      { kind: "text", text: "一".repeat(80) },
      // turn2: 阈值触发 → 发摘要请求，非重试错误 AUTH → 失败#2（达熔断阈=2），turn2 正常回复
      { kind: "failure", failure: llmFailure("AUTH", "unauthorized") },
      { kind: "text", text: "t2" },
      // turn3: 已熔断 → 跳过自动压缩，直接回复 t3
      { kind: "text", text: "t3" },
    ]);
    const agent = createAgent({
      env: fakeEnv(),
      sessionLog: failLog,
      adapter: failMock.adapter,
      model: { provider: "p", model: "m", contextWindow: 100 },
      systemPrompt: () => "S",
      compaction: { maxConsecutiveCompactionFailures: 2 },
    });
    agent.followup("一".repeat(80));
    await agent.whenIdle();
    agent.followup("二");
    await agent.whenIdle();
    agent.followup("三");
    await agent.whenIdle();
    const reasons = failLog.readAll().filter((e) => e.type === "turn/end").map((e) => (e as { reason: string }).reason);
    expect(reasons).toEqual(["completed", "completed", "completed"]);
    expect(failMock.requests).toHaveLength(4); // turn1(1) + turn2 摘要失败(1) + turn2(1) + turn3(1)
  });

  it("分块滚动摘要：超长区间按安全预算分块顺序压缩，根除二次溢出", async () => {
    const log = new InMemorySessionLog(() => 0);
    await log.append({ type: "turn/start", turn: 1 });
    for (let i = 0; i < 6; i++) {
      await log.append({ type: "user/message", channel: "followup", message: user(`第${i}段` + "中".repeat(400)) });
      await log.append({ type: "assistant/message", message: { role: "assistant", content: [{ type: "text", text: "回".repeat(400) }] } });
    }
    await log.append({ type: "turn/start", turn: 2 });
    await log.append({ type: "user/message", channel: "followup", message: user("最新问题") });
    const mock = createMockLlmAdapter([
      { kind: "text", text: "摘要片1" },
      { kind: "text", text: "摘要片2" },
      { kind: "text", text: "摘要片3" },
      { kind: "text", text: "摘要片4" },
      { kind: "text", text: "摘要片5" },
      { kind: "text", text: "摘要片6" },
    ]);
    const deps = depsOf(log, [], 2500);
    deps.adapter = mock.adapter;
    const result = await compactConversation(deps, { force: true, retainTokens: 0 });
    expect(result.changed).toBe(true);
    expect(mock.requests.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(mock.requests[1]!.messages)).toContain("前段已压缩摘要");
  });

  it("大窗 200K + workingBudgetTokens 28K：retainTokens 自动收敛不触发 nothing compressible", async () => {
    const log = new InMemorySessionLog(() => 0);
    for (let t = 1; t <= 4; t++) {
      await log.append({ type: "turn/start", turn: t });
      await log.append({ type: "user/message", channel: "followup", message: user(`第${t}轮` + "字".repeat(4000)) });
      await log.append({ type: "assistant/message", message: { role: "assistant", content: [{ type: "text", text: "回".repeat(4000) }] } });
    }
    const mock = createMockLlmAdapter([{ kind: "text", text: "# 紧凑摘要" }]);
    const result = await compactConversation({
      sessionLog: log,
      adapter: mock.adapter,
      model: { provider: "p", model: "m" },
      system: "S",
      tools: [],
      config: { ...DEFAULT_COMPACTION, contextWindow: 200_000, retainRatio: 0.16, workingBudgetTokens: 28_000 },
    });
    expect(result.changed).toBe(true);
    expect(result.generation).toBe(1);
  });

  it("溢出兜底与分块滚动摘要不拆散 tool_call/tool_result 原子组（铁律 3）", async () => {
    const log = new InMemorySessionLog(() => 0);
    await log.append({ type: "turn/start", turn: 1 });
    await log.append({ type: "user/message", channel: "followup", message: user("问题" + "长".repeat(120)) });
    await log.append({ type: "assistant/message", message: { role: "assistant", content: [{ type: "tool_call", id: "c1", name: "t", arguments: {} }] } });
    await log.append({ type: "tool/result", id: "c1", isError: false, content: [{ type: "text", text: "工具结果" + "详".repeat(40) }] });
    const mock = createMockLlmAdapter([{ kind: "text", text: "# 摘要" }]);
    const result = await compactConversation(
      { sessionLog: log, adapter: mock.adapter, model: { provider: "p", model: "m" }, system: "S", tools: [], config: { ...DEFAULT_COMPACTION, contextWindow: 1000 } },
      { force: true, retainTokens: 0 },
    );
    expect(result.changed).toBe(true);
    const surface = projectSurface(log.readAll());
    // 末条 tool_result 必须与其 assistant(tool_call) 一同保留（无孤儿 tool_result）
    expect(surface.map((i) => i.message.role)).toEqual(["user", "assistant", "tool_result"]);
    expect(surface[1]!.message.content[0]!.type).toBe("tool_call");
  });

  it("代数闸门：压缩失败（摘要请求失败）→ 放行原始错误，Turn 以 error 收尾", async () => {
    const log = new InMemorySessionLog(() => 0);
    const mock = createMockLlmAdapter([
      { kind: "text", text: "一" },
      { kind: "failure", failure: llmFailure("CONTEXT_WINDOW_EXCEEDED", "context window exceeded", { status: 400 }) },
      { kind: "failure", failure: llmFailure("SERVER", "down") }, // 摘要也失败
    ]);
    const agent = createAgent({
      env: fakeEnv(),
      sessionLog: log,
      adapter: mock.adapter,
      model: { provider: "p", model: "m" },
      systemPrompt: () => "S",
    });
    agent.followup("一");
    await agent.whenIdle();
    agent.followup("二");
    await agent.whenIdle();
    const reasons = log
      .readAll()
      .filter((event) => event.type === "turn/end")
      .map((event) => (event as { reason: string }).reason);
    expect(reasons).toEqual(["completed", "error"]);
    expect(currentGeneration(log.readAll())).toBe(0);
  });

  it("手动 compact 要求 idle", async () => {
    const log = new InMemorySessionLog(() => 0);
    const mock = createMockLlmAdapter([{ kind: "text", text: "一" }, { kind: "text", text: "# 摘要" }]);
    const agent = createAgent({
      env: fakeEnv(),
      sessionLog: log,
      adapter: mock.adapter,
      model: { provider: "p", model: "m" },
      systemPrompt: () => "S",
      compaction: { contextWindow: 64 },
    });
    agent.followup("一");
    // 尚未 idle（driver 在跑）——立即 compact 应拒绝
    await expect(agent.compact()).rejects.toThrow(/idle/);
    await agent.whenIdle();
    await seedConversation(log);
    await agent.compact();
    expect(currentGeneration(log.readAll())).toBe(1);
  });
});

describe("requestCompact 回合间隙执行（2026-10-19 手动压缩入口）", () => {
  /** 长 seed：两个完整回合（带轮边界），消息量大到手动压缩（retain = 0.16×400 = 64 token）有可选区间、又小到回合内不过阈（阈值 320） */
  const seedLong = async (log: InMemorySessionLog): Promise<void> => {
    await log.append({ type: "turn/start", turn: 1 });
    await log.append({ type: "user/message", channel: "followup", message: user("这是一段足够长的第一回合用户消息，用来撑起手动压缩需要遮蔽的历史区间。") });
    await log.append({ type: "assistant/message", message: { role: "assistant", content: [{ type: "text", text: "这是一段足够长的第一回合助手回复，同样用来撑起遮蔽区间的另一半。" }] } });
    await log.append({ type: "turn/start", turn: 2 });
    await log.append({ type: "user/message", channel: "followup", message: user("这是一段足够长的第二回合用户消息，继续补充历史区间的体量。") });
  };
  const compactToolOf = (agentRef: { current: ReturnType<typeof createAgent> | undefined }): ToolDefinition => ({
    name: "compact",
    description: "手动压缩当前会话的上下文",
    parameters: { type: "object", properties: {} },
    output: {
      schema: { type: "object", required: ["arranged"], properties: { arranged: { type: "boolean" } } },
      render: () => [{ type: "text", text: "已安排压缩：本回合结束后执行" }],
    },
    async execute() {
      agentRef.current?.requestCompact();
      return { arranged: true };
    },
  });

  it("工具执行内 requestCompact：回合结束后执行压缩，compaction/summary 落在最后 turn/end 之后", async () => {
    const log = new InMemorySessionLog(() => 0);
    await seedLong(log);
    const mock = createMockLlmAdapter([
      { kind: "tool-calls", calls: [{ name: "compact", arguments: {} }] },
      { kind: "text", text: "好的，马上压缩" },
      { kind: "text", text: "# 摘要" },
    ]);
    const agentRef: { current: ReturnType<typeof createAgent> | undefined } = { current: undefined };
    const agent = createAgent({
      env: fakeEnv(),
      sessionLog: log,
      adapter: mock.adapter,
      model: { provider: "p", model: "m" },
      systemPrompt: () => "S",
      tools: [compactToolOf(agentRef)],
      compaction: { contextWindow: 400 },
    });
    agentRef.current = agent;

    agent.followup("压缩一下");
    await agent.whenIdle();

    const events = log.readAll();
    const summaryIdx = events.findIndex((event) => event.type === "compaction/summary");
    expect(summaryIdx).toBeGreaterThan(-1);
    const lastTurnEndIdx = events.length - 1 - [...events].reverse().findIndex((event) => event.type === "turn/end");
    expect(summaryIdx).toBeGreaterThan(lastTurnEndIdx);
    expect(currentGeneration(events)).toBe(1);
  });

  it("间隙压缩失败（shrink 校验）→ compaction 直播事件 ok:false、驱动不死，后续回合正常", async () => {
    const log = new InMemorySessionLog(() => 0);
    await seedLong(log);
    const huge = "概".repeat(500);
    const mock = createMockLlmAdapter([
      { kind: "tool-calls", calls: [{ name: "compact", arguments: {} }] },
      { kind: "text", text: "好的" },
      { kind: "text", text: huge },
      { kind: "text", text: "第二回合回复" },
    ]);
    const agentRef: { current: ReturnType<typeof createAgent> | undefined } = { current: undefined };
    const agent = createAgent({
      env: fakeEnv(),
      sessionLog: log,
      adapter: mock.adapter,
      model: { provider: "p", model: "m" },
      systemPrompt: () => "S",
      tools: [compactToolOf(agentRef)],
      compaction: { contextWindow: 400 },
    });
    agentRef.current = agent;
    const live: { type: string; ok?: boolean }[] = [];
    agent.subscribe((event) => {
      if (event.type === "compaction") live.push(event as unknown as { type: string; ok?: boolean });
    });

    agent.followup("压缩一下");
    await agent.whenIdle();
    agent.followup("再聊一句");
    await agent.whenIdle();

    expect(log.readAll().some((event) => event.type === "compaction/summary")).toBe(false);
    expect(live.some((event) => event.ok === false)).toBe(true);
    const reasons = log
      .readAll()
      .filter((event) => event.type === "turn/end")
      .map((event) => (event as { reason: string }).reason);
    expect(reasons).toEqual(["completed", "completed"]);
    expect(mock.requests).toHaveLength(4); // 回合1两步 + 间隙摘要请求 + 回合2一步
  });
});

describe("唯一消息时间锚（2026-11-09 时效可见性；2026-12-28 补全当地时分）", () => {
  it("每条用户消息正文首块前缀完整时间锚；助手消息不打标；不传 tz 与现状逐字节一致", async () => {
    let nowTs = Date.UTC(2026, 10, 9, 2, 0); // 2026-11-09 02:00 UTC = 北京 10:00 周一
    const log = new InMemorySessionLog(() => nowTs);
    await log.append({ type: "user/message", channel: "followup", message: user("早上好") });
    await log.append({ type: "assistant/message", message: { role: "assistant", content: [{ type: "text", text: "早" }] } });
    const messages = deriveMessages(log.readAll(), DEFAULT_PRUNE, 480);
    expect(messages[0]).toEqual({ role: "user", content: [{ type: "text", text: "〔2026-11-09 周一 10:00〕\n早上好" }] });
    expect(messages[1]).toEqual({ role: "assistant", content: [{ type: "text", text: "早" }] });
    expect(deriveMessages(log.readAll())[0]).toEqual({ role: "user", content: [{ type: "text", text: "早上好" }] });
  });

  it("时区换日：UTC 16:00 + 480 → 锚落次日 00:00", async () => {
    const log = new InMemorySessionLog(() => Date.UTC(2026, 10, 9, 16, 0)); // 北京已是 2026-11-10 00:00 周二
    await log.append({ type: "user/message", channel: "followup", message: user("夜宵记一笔") });
    const [first] = deriveMessages(log.readAll(), DEFAULT_PRUNE, 480);
    expect(first).toEqual({ role: "user", content: [{ type: "text", text: "〔2026-11-10 周二 00:00〕\n夜宵记一笔" }] });
  });

  it("多块消息只在首个 text 块前缀锚；纯附件消息头部插独立锚块", async () => {
    const log = new InMemorySessionLog(() => Date.UTC(2026, 10, 9, 2, 0));
    await log.append({
      type: "user/message",
      channel: "followup",
      message: {
        role: "user",
        content: [
          { type: "file", name: "a.md", mediaType: "text/markdown", text: "正文" },
          { type: "text", text: "看看这个" },
        ],
      },
    });
    await log.append({
      type: "user/message",
      channel: "followup",
      message: { role: "user", content: [{ type: "file", name: "b.md", mediaType: "text/markdown", text: "只有附件" }] },
    });
    const messages = deriveMessages(log.readAll(), DEFAULT_PRUNE, 480);
    expect(messages[0]).toEqual({
      role: "user",
      content: [
        { type: "file", name: "a.md", mediaType: "text/markdown", text: "正文" },
        { type: "text", text: "〔2026-11-09 周一 10:00〕\n看看这个" },
      ],
    });
    expect(messages[1]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "〔2026-11-09 周一 10:00〕" },
        { type: "file", name: "b.md", mediaType: "text/markdown", text: "只有附件" },
      ],
    });
  });

  it("steer 通道（无 context）同样获得完整时间锚；同日跨分钟两轮各自保留对应时刻", async () => {
    let nowTs = Date.UTC(2026, 11, 28, 13, 5); // 北京 2026-12-28 周一 21:05
    const log = new InMemorySessionLog(() => nowTs);
    await log.append({ type: "user/message", channel: "followup", message: user("先记一下") });
    nowTs = Date.UTC(2026, 11, 28, 14, 30); // 北京 2026-12-28 周一 22:30
    await log.append({ type: "user/message", channel: "steer", message: user("再补一句") });
    const messages = deriveMessages(log.readAll(), DEFAULT_PRUNE, 480);
    expect(messages[0]).toEqual({ role: "user", content: [{ type: "text", text: "〔2026-12-28 周一 21:05〕\n先记一下" }] });
    expect(messages[1]).toEqual({ role: "user", content: [{ type: "text", text: "〔2026-12-28 周一 22:30〕\n再补一句" }] });
  });

  it("AgentConfig.dateAnchorTz 每回合现读：两回合跨日 → wire 用户消息锚随钟面换日", async () => {
    let nowTs = Date.UTC(2026, 10, 9, 2, 0);
    const log = new InMemorySessionLog(() => nowTs);
    const mock = createMockLlmAdapter([{ kind: "text", text: "好" }, { kind: "text", text: "好" }]);
    const agent = createAgent({
      env: fakeEnv(),
      sessionLog: log,
      adapter: mock.adapter,
      model: { provider: "p", model: "m" },
      systemPrompt: () => "S",
      dateAnchorTz: () => 480,
    });
    agent.followup("早上好");
    await agent.whenIdle();
    nowTs = Date.UTC(2026, 10, 10, 2, 0); // 次日
    agent.followup("又一天");
    await agent.whenIdle();
    const lastUserText = (messages: Message[]): string => {
      const last = [...messages].reverse().find((m) => m.role === "user")!;
      return (last.content.find((b) => b.type === "text") as { text: string }).text;
    };
    expect(lastUserText(mock.requests[0]!.messages)).toBe("〔2026-11-09 周一 10:00〕\n早上好");
    const secondTurnUsers = mock.requests[1]!.messages.filter((m) => m.role === "user");
    expect(lastUserText(secondTurnUsers as Message[])).toBe("〔2026-11-10 周二 10:00〕\n又一天"); // 各带各的日期时刻
  });
});
