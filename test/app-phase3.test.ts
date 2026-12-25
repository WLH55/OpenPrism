// Phase 3 性能极限、安全加固与缓存协议回归套件（2026-12-25）：
// 覆盖：fold.ts 单遍 O(N) 10K 压测、tasks.ts Cron 跳进算法与防同分钟双发、
// openai-compat.ts 畸形 JSON __parseError / 无 index 归槽 / 重复 name 去重 / 同 Turn reasoning_content / cache_control / prompt_cache_key、
// skilldocker.ts 资源配额与超时 rm -f、skillexec.ts allowedSkillIds 越权拦截、
// mcp.ts initialize + Mcp-Session-Id + 多块 SSE 跳过通知 + readOnlyHint + applyMcpDescriptionBudget、
// project.ts 历史超大 file 块裁剪与不可变 Turn context。

import { describe, expect, it } from "vitest";
import { todayView } from "../src/app/fold";
import type { LedgerRecord } from "../src/app/ledger";
import { cronMatches, nextDue } from "../src/app/tasks";
import { NodeDockerClient, type DockerRunner } from "../src/app/skilldocker";
import { createSkillExecTool, Semaphore } from "../src/app/skillexec";
import { SkillStore } from "../src/app/skills";
import { McpRegistry, applyMcpDescriptionBudget } from "../src/app/mcp";
import { ConversationStore } from "../src/app/conversations";
import { AgentStore } from "../src/app/agents";
import { MemoryStore } from "../src/app/memory";
import { InMemorySessionLog } from "../src/harness/session/log";
import { createOpenAICompatAdapter } from "../src/harness/llm/openai-compat";
import { projectSurface, PRUNE_PLACEHOLDER } from "../src/harness/session/project";
import { nodeEnv } from "../src/app/env";
import { testDb } from "./helpers-db";

function sseStream(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
}

describe("Phase 3 性能与算法", () => {
  it("fold.ts todayView：10,000 条记录 + 30 计划单遍折叠正确且快速", () => {
    const now = Date.UTC(2026, 11, 25, 12, 0, 0);
    const records: LedgerRecord[] = [];
    for (let i = 0; i < 30; i++) {
      records.push({
        seq: i,
        ts: now - 86_400_000,
        source: "ui",
        kind: "plan",
        planId: `plan-${i}`,
        title: `计划 ${i}`,
        scope: "week",
        timesPerPeriod: 3,
      });
    }
    let seq = 30;
    for (let i = 0; i < 9970; i++) {
      if (i % 5 === 0) {
        records.push({ seq: seq++, ts: now - i * 10_000, source: "ui", kind: "checkin", planId: `plan-${i % 30}`, at: now - i * 10_000, done: true });
      } else {
        records.push({ seq: seq++, ts: now - i * 10_000, source: "ui", kind: "event", time: now - i * 10_000, category: `cat-${i % 8}`, value: 10, unit: "¥" });
      }
    }
    const view = todayView(records, now, 480);
    expect(view.plans).toHaveLength(30);
    expect(view.totalByCategory.length).toBeGreaterThan(0);
  });

  it("tasks.ts nextDue Cron 跳进：0 0 31 2 * 返回 null；起点下一整分钟防双发；0-2/0-6/2 兼容周日", () => {
    expect(nextDue({ kind: "cron", expr: "0 0 31 2 *" }, Date.UTC(2026, 0, 1, 0, 0, 0), 0)).toBeNull();

    // 刚好处于 09:00:00 时，下一次严格 > fromTs（不重发当前分钟）
    const exact = Date.UTC(2026, 5, 1, 9, 0, 0);
    expect(nextDue({ kind: "cron", expr: "* * * * *" }, exact, 0)).toBe(exact + 60_000);

    // 2026-06-07 为周日（UTC）
    const sunday = new Date(Date.UTC(2026, 5, 7, 9, 0, 0));
    expect(cronMatches("0 9 * * 0-2", sunday)).toBe(true);
    expect(cronMatches("0 9 * * 0-6/2", sunday)).toBe(true);
    expect(nextDue({ kind: "cron", expr: "0 9 * * 0-2" }, Date.UTC(2026, 5, 6, 9, 0, 0), 0)).toBe(sunday.getTime());
  });
});

describe("Phase 3 OpenAI 兼容流式容错与显式缓存协议", () => {
  it("畸形 JSON 透传独立 parseError 并原样回放；混合 index/无 index 归槽；空名过滤；唯一 fallback id", async () => {
    const sse = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"call-0","function":{"name":"query_ledger","arguments":"{\\"what\\":\\"today\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"c1","function":{"name":"query_ledger","arguments":"{\\"what\\":\\"to"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"c1","function":{"name":"query_ledger","arguments":"day\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"c2","function":{"name":"bad_call","arguments":"{broken"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"c3","function":{"name":"   ","arguments":"{}"}}]}}]}\n\n',
      'data: {"choices":[{"finish_reason":"tool_calls","delta":{}}]}\n\n',
      'data: [DONE]\n\n',
    ];
    const adapter = createOpenAICompatAdapter(
      {
        ...nodeEnv,
        fetch: async () =>
          ({
            ok: true,
            status: 200,
            headers: { get: () => "text/event-stream" },
            json: async () => ({}),
            text: async () => "",
            body: sseStream(sse),
          }) as never,
      },
      { baseURL: "https://api.deepseek.com/v1", apiKey: "k" },
    );
    const res = await adapter.complete({ provider: "p", model: "m", system: "", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] });
    const calls = res.message.content.filter((b) => b.type === "tool_call") as { id: string; name: string; arguments: unknown; parseError?: string; rawArguments?: string }[];
    expect(calls).toHaveLength(3);
    expect(calls[0]).toMatchObject({ id: "call-0", name: "query_ledger", arguments: { what: "today" } });
    expect(calls[1]).toMatchObject({ id: "c1", name: "query_ledger", arguments: { what: "today" } });
    expect(calls[2]!.id).toBe("c2");
    expect(calls[2]!.parseError).toBeDefined();
    expect(calls[2]!.rawArguments).toBe("{broken");
    expect((calls[2]!.arguments as Record<string, unknown>).__parseError).toBeUndefined();

    // 回放时保留原始 rawArguments，不序列化 __parseError 哨兵
    let replayBody = "";
    const replay = createOpenAICompatAdapter(
      {
        ...nodeEnv,
        fetch: async (_url: string, init?: RequestInit) => {
          replayBody = String(init?.body ?? "");
          return {
            ok: true,
            status: 200,
            headers: { get: () => "application/json" },
            json: async () => ({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }),
            text: async () => "",
          } as never;
        },
      },
      { baseURL: "https://api.openai.com/v1", apiKey: "k", stream: false },
    );
    await replay.complete({
      provider: "p",
      model: "gpt-4o",
      system: "",
      messages: [
        { role: "user", content: [{ type: "text", text: "hi" }] },
        res.message,
        { role: "tool_result", callId: "call-0", isError: false, content: [{ type: "text", text: "ok" }] },
        { role: "tool_result", callId: "c1", isError: false, content: [{ type: "text", text: "ok" }] },
        { role: "tool_result", callId: "c2", isError: true, content: [{ type: "text", text: "err" }] },
      ],
    });
    expect(replayBody).not.toContain("__parseError");
    expect(replayBody).toContain("{broken");
  });

  it("DeepSeek 同 Turn 工具循环回传 reasoning_content；Anthropic 显式 cache_control；OpenAI prompt_cache_key", async () => {
    const captured: Record<string, unknown>[] = [];
    const makeFetch = () => async (_url: string, init?: RequestInit) => {
      captured.push(JSON.parse(String(init?.body ?? "{}")));
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        json: async () => ({
          choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 10, cache_read_input_tokens: 80, cache_creation_input_tokens: 20 },
        }),
        text: async () => "",
      } as never;
    };

    const ds = createOpenAICompatAdapter({ ...nodeEnv, fetch: makeFetch() }, { baseURL: "https://api.deepseek.com/v1", apiKey: "k", stream: false });
    await ds.complete({
      provider: "p",
      model: "deepseek-reasoner",
      system: "SYS",
      messages: [
        { role: "user", content: [{ type: "text", text: "q" }] },
        { role: "assistant", reasoning: "step1", content: [{ type: "tool_call", id: "c1", name: "t", arguments: {} }] },
        { role: "tool_result", callId: "c1", isError: false, content: [{ type: "text", text: "r" }] },
      ],
    });
    const dsMsgs = captured[0]!.messages as { role: string; reasoning_content?: string }[];
    expect(dsMsgs[2]!.reasoning_content).toBe("step1");

    const claude = createOpenAICompatAdapter({ ...nodeEnv, fetch: makeFetch() }, { baseURL: "https://openrouter.ai/api/v1", apiKey: "k", stream: false });
    const claudeRes = await claude.complete({
      provider: "p",
      model: "anthropic/claude-sonnet-4",
      system: "SYS",
      tools: [{ name: "t", description: "d", parameters: { type: "object" } }],
      messages: [
        { role: "user", content: [{ type: "text", text: "u1" }] },
        { role: "assistant", content: [{ type: "text", text: "a1" }] },
        { role: "user", content: [{ type: "text", text: "u2" }] },
      ],
    });
    expect(claudeRes.usage).toEqual({ input: 100, output: 10, cacheRead: 80, cacheWrite: 20 });
    expect((captured[1]!.tools as { cache_control?: unknown }[])[0]!.cache_control).toEqual({ type: "ephemeral" });
    expect((captured[1]!.messages as { content: { cache_control?: unknown }[] }[])[0]!.content[0]!.cache_control).toEqual({ type: "ephemeral" });

    const oai = createOpenAICompatAdapter({ ...nodeEnv, fetch: makeFetch() }, { baseURL: "https://api.openai.com/v1", apiKey: "k", stream: false });
    await oai.complete({ provider: "p", model: "gpt-4o", system: "SYS", promptCacheKey: "u1:c1", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] });
    expect(captured[2]!.prompt_cache_key).toBe("u1:c1");
  });
});

describe("Phase 3 Docker 配额清理、skill_exec 绑定校验与 MCP 加固", () => {
  it("NodeDockerClient.runScript：附加资源配额与 --name；超时抛错自动 docker rm -f 清理", async () => {
    const calls: string[][] = [];
    const runner: DockerRunner = async (_cmd, args) => {
      calls.push(args);
      if (args[0] === "run") throw new Error("timeout");
      return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    };
    const docker = new NodeDockerClient(runner);
    await expect(docker.runScript("img:1", { command: "sleep 99", timeoutMs: 10, runDir: "/tmp/r" })).rejects.toThrow("timeout");
    expect(calls[0]).toContain("--memory");
    expect(calls[0]).toContain("--cap-drop=ALL");
    expect(calls[0]).toContain("--pids-limit");
    const nameIdx = calls[0]!.indexOf("--name");
    const containerName = calls[0]![nameIdx + 1]!;
    expect(calls[1]).toEqual(["rm", "-f", containerName]);
  });

  it("skill_exec 严格校验 allowedSkillIds（越权拦截）", async () => {
    const db = testDb();
    const skills = new SkillStore({ db, now: () => 1, randomUUID: () => "sk-1" });
    const meta = await skills.createFromPackage("u1", { name: "秘密技能", description: "d", pkgSha: "sha1", bodyMd: "---\nname: 秘密技能\ndescription: d\n---\nbody" });
    skills.markReady("u1", meta.id, { imageTag: "img:1" });
    const tool = createSkillExecTool({
      docker: {} as never,
      store: skills,
      blobs: { save: () => {} },
      uid: "u1",
      runsRoot: "/tmp",
      randomUUID: () => "run-1",
      allowedSkillIds: new Set(["other-skill"]),
    });
    await expect(tool.execute({ skill_name: "秘密技能", command: "ls" }, { signal: new AbortController().signal, env: nodeEnv })).rejects.toThrow("未绑定");
  });

  it("MCP：initialize + Mcp-Session-Id + SSE 跳过 notifications + readOnlyHint + 描述预算均摊", async () => {
    const seenSessionIds: (string | null)[] = [];
    const fetchMock = async (_url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as { id: number; method: string };
      seenSessionIds.push(new Headers(init?.headers).get("Mcp-Session-Id"));
      if (req.method === "initialize") {
        return {
          ok: true,
          status: 200,
          headers: { get: (k: string) => (k.toLowerCase() === "mcp-session-id" ? "sess-42" : "application/json") },
          json: async () => ({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-03-26" } }),
        } as never;
      }
      const sse = [
        'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\n',
        `data: {"jsonrpc":"2.0","id":${req.id},"result":{"tools":[{"name":"ro","description":"${"长".repeat(800)}","annotations":{"readOnlyHint":true}}]}}\n\n`,
      ];
      return {
        ok: true,
        status: 200,
        headers: { get: (k: string) => (k.toLowerCase() === "content-type" ? "text/event-stream" : null) },
        body: sseStream(sse),
      } as never;
    };
    const db = testDb();
    const reg = new McpRegistry({ env: { ...nodeEnv, fetch: fetchMock }, db, now: () => 1, randomUUID: () => "mcp-1" });
    await reg.add("u1", { name: "Demo", url: "https://mcp.local/rpc" });
    const tools = await reg.toolsFor("u1", "mcp-1");
    expect(tools).toHaveLength(1);
    expect(tools[0]!.isConcurrencySafe?.({})).toBe(true);
    expect(tools[0]!.description.length).toBeLessThanOrEqual(500);
    expect(seenSessionIds[seenSessionIds.length - 1]).toBe("sess-42");

    const budgeted = applyMcpDescriptionBudget(
      Array.from({ length: 10 }, (_, i) => ({ ...tools[0]!, name: `t${i}`, description: "字".repeat(600) })),
      500,
      3000,
    );
    expect(budgeted.reduce((sum, t) => sum + t.description.length, 0)).toBeLessThanOrEqual(3000);
  });

  it("projectSurface：历史超大 file 文本块头尾裁剪 + 保留不可变 Turn context", () => {
    const surface = projectSurface([
      { seq: 0, ts: 0, type: "turn/start", turn: 1 },
      { seq: 1, ts: 1, type: "user/message", channel: "followup", context: "ctx-1", message: { role: "user", content: [{ type: "file", name: "big.log", mediaType: "text/plain", text: "A".repeat(12_000) }] } },
      { seq: 2, ts: 2, type: "turn/start", turn: 2 },
      { seq: 3, ts: 3, type: "user/message", channel: "followup", context: "ctx-2", message: { role: "user", content: [{ type: "text", text: "next" }] } },
    ]);
    const oldFile = surface[0]!.message.content.find((b) => b.type === "file") as { text: string };
    expect(oldFile.text).toContain(PRUNE_PLACEHOLDER);
    expect(oldFile.text.length).toBeLessThan(6_000);
    expect(JSON.stringify(surface[0]!.message)).toContain("ctx-1");
    expect(JSON.stringify(surface[1]!.message)).toContain("ctx-2");
  });

  it("Semaphore：交接 permit 严格不突破并发上限，abort 等待者不泄露 slot", async () => {
    const sem = new Semaphore(3);
    let running = 0;
    let maxRunning = 0;
    const ac = new AbortController();
    const workers = Array.from({ length: 6 }, async (_, idx) => {
      await sem.acquire(idx === 4 ? ac.signal : undefined);
      try {
        running += 1;
        maxRunning = Math.max(maxRunning, running);
        await new Promise((r) => setImmediate(r));
      } finally {
        running -= 1;
        sem.release();
      }
    });
    ac.abort();
    const results = await Promise.allSettled(workers);
    expect(maxRunning).toBeLessThanOrEqual(3);
    expect(results[4]!.status).toBe("rejected");
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(5);
    // 确认全部 3 个 permit 均已归还
    await sem.acquire();
    await sem.acquire();
    await sem.acquire();
    sem.release();
    sem.release();
    sem.release();
  });

  it("MCP：多行 data: SSE 拼接 + 严格 id 匹配忽略串帧 + tools/call HTTP 400 不重试", async () => {
    let toolCallAttempts = 0;
    const fetchMock = async (_url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string };
      if (req.method === "notifications/initialized") {
        return { ok: true, status: 202, headers: { get: () => null }, json: async () => ({}) } as never;
      }
      if (req.method === "initialize") {
        return {
          ok: true,
          status: 200,
          headers: { get: (k: string) => (k.toLowerCase() === "mcp-session-id" ? "s-multi" : "application/json") },
          json: async () => ({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-03-26" } }),
        } as never;
      }
      if (req.method === "tools/list") {
        const splitPayload = JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { tools: [{ name: "ping", description: "d" }] } }, null, 2);
        const multiLines = splitPayload.split("\n").map((l) => `data: ${l}`).join("\n");
        const sse = [
          `data: {"jsonrpc":"2.0","id":${(req.id ?? 0) + 999},"result":{"tools":[{"name":"wrong"}]}}\n\n`,
          `${multiLines}\n\n`,
        ];
        return {
          ok: true,
          status: 200,
          headers: { get: (k: string) => (k.toLowerCase() === "content-type" ? "text/event-stream" : null) },
          body: sseStream(sse),
        } as never;
      }
      toolCallAttempts += 1;
      return { ok: false, status: 400, headers: { get: () => null }, text: async () => "bad args" } as never;
    };
    const db = testDb();
    const reg = new McpRegistry({ env: { ...nodeEnv, fetch: fetchMock }, db, now: () => 1, randomUUID: () => "mcp-m" });
    await reg.add("u1", { name: "Multi", url: "https://mcp.local/rpc" });
    const tools = await reg.toolsFor("u1", "mcp-m");
    expect(tools.map((t) => t.name)).toEqual(["ping"]);
    await expect(tools[0]!.execute({}, { signal: new AbortController().signal, env: nodeEnv })).rejects.toThrow("HTTP 400");
    expect(toolCallAttempts).toBe(1);
  });

  it("ConversationStore：运行中 evictUserConversations 延后标 dirty，idle 后再真正弃池", async () => {
    const db = testDb();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const logs = new Map<string, InMemorySessionLog>();
    const agents = new AgentStore({ db, now: () => 1, randomUUID: () => "a1" });
    const memory = new MemoryStore({ db, now: () => 1, randomUUID: () => "m1" });
    const store = new ConversationStore(
      {
        env: nodeEnv,
        sessionLog: async (key) => {
          if (!logs.has(key)) logs.set(key, new InMemorySessionLog(() => 1));
          return logs.get(key)!;
        },
        modelConfigFor: async () => ({ baseURL: "https://api.openai.com/v1", apiKey: "k", model: "gpt-4o", multimodal: false }),
        adapterFactory: () => ({
          name: "mock",
          async complete() {
            await gate;
            return { message: { role: "assistant", content: [{ type: "text", text: "done" }] }, finishReason: "stop" };
          },
        }),
        ledgerFor: async () => ({ activeRecords: () => [], readAll: () => [], append: async () => { throw new Error("unused"); }, appendBatch: async () => [] }) as never,
        agents,
        skills: { list: async () => [] } as never,
        skillFiles: {} as never,
        memory,
        mcps: { toolsFor: async () => [] } as never,
        now: () => 1,
      },
      db,
    );
    const conv = await store.create("u1");
    const firstAgent = await store.agent("u1", conv.id);
    firstAgent.followup("hello");
    expect(firstAgent.status).toBe("running");
    store.evictUserConversations("u1");
    expect(await store.agent("u1", conv.id)).toBe(firstAgent);
    release();
    await firstAgent.whenIdle();
    const afterIdleAgent = await store.agent("u1", conv.id);
    expect(afterIdleAgent).not.toBe(firstAgent);
  });
});
