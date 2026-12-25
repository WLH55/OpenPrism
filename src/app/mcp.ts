// MCP 客户端（D4b.1，ADR 0008 领域表；2026-12-25 Phase 3 加固）：
// remote URL 型工具服务器，Streamable HTTP JSON-RPC：
// - 自动 initialize 握手 + Mcp-Session-Id 持久化传递与 400/404 失效重连
// - 20s 请求超时 + AbortSignal 透传 + 行缓冲 SSE 解析（跳过 notifications/* 帧）
// - readOnlyHint 并发分类 + 描述预算均摊（单条 500、合计 3000）

import type { DatabaseSync } from "node:sqlite";
import type { PlatformEnv, ToolDefinition } from "../harness/index";

export interface McpServerConfig {
  id: string;
  name: string;
  url: string;
  headers?: Record<string, string>;
}

interface JsonRpcEnvelope {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: unknown;
}

const MCP_REQUEST_TIMEOUT_MS = 20_000;
const MCP_TOOL_TIMEOUT_MS = 30_000;
const MCP_PROTOCOL_VERSION = "2025-03-26";
let nextRpcId = 1;

/** 按 code point 截断（避免拆裂 UTF-16 代理对） */
function clipRunes(text: string, maxRunes: number): string {
  const cps = [...text];
  if (cps.length <= maxRunes) return text;
  if (maxRunes <= 1) return "…";
  return `${cps.slice(0, maxRunes - 1).join("")}…`;
}

/** MCP 工具描述预算（防第三方 MCP 长描述撑爆前缀）：单条上限 500，合计上限 3000（按比例均摊且严守 totalMax） */
export function applyMcpDescriptionBudget(tools: ToolDefinition[], perToolMax = 500, totalMax = 3000): ToolDefinition[] {
  if (tools.length === 0) return tools;
  const clipped = tools.map((tool) => ({
    ...tool,
    description: clipRunes(tool.description, perToolMax),
  }));
  const total = clipped.reduce((sum, t) => sum + [...t.description].length, 0);
  if (total <= totalMax) return clipped;
  const ratio = totalMax / total;
  const floor = Math.min(24, Math.max(1, Math.floor(totalMax / tools.length)));
  const cap = Math.max(floor, Math.floor(perToolMax * ratio));
  const out = clipped.map((tool) => {
    const limit = Math.min(cap, Math.max(floor, Math.floor([...tool.description].length * ratio)));
    return { ...tool, description: clipRunes(tool.description, limit) };
  });
  let sum = out.reduce((acc, t) => acc + [...t.description].length, 0);
  for (let i = out.length - 1; sum > totalMax && i >= 0; i--) {
    const curLen = [...out[i]!.description].length;
    if (curLen <= 1) continue;
    const cut = Math.min(curLen - 1, sum - totalMax);
    out[i] = { ...out[i]!, description: clipRunes(out[i]!.description, curLen - cut) };
    sum -= cut;
  }
  return out;
}

async function parseResponse(
  contentType: string | null,
  expectedId: number,
  response: { json(): Promise<unknown>; body?: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel?(): Promise<void> } } | null },
): Promise<unknown> {
  if (contentType && contentType.includes("text/event-stream") && response.body) {
    // 规范 SSE 解析：按空行分块合并多行 data:，严格按 frame.id === expectedId 匹配（跳过 notifications 与串帧），finally 释放流
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let dataLines: string[] = [];
    const flushEvent = (): unknown | undefined => {
      if (dataLines.length === 0) return undefined;
      const raw = dataLines.join("\n").trim();
      dataLines = [];
      if (raw === "" || raw === "[DONE]") return undefined;
      try {
        const frame = JSON.parse(raw) as { id?: number | null; method?: string; result?: unknown; error?: unknown };
        if (frame.id === expectedId) return frame;
        if (frame.id === null && frame.error !== undefined) return frame;
      } catch {
        return undefined;
      }
      return undefined;
    };
    const processLine = (rawLine: string): unknown | undefined => {
      const line = rawLine.replace(/\r$/, "");
      if (line === "") return flushEvent();
      if (line.startsWith(":")) return undefined;
      if (line.startsWith("data:")) {
        let value = line.slice(5);
        if (value.startsWith(" ")) value = value.slice(1);
        dataLines.push(value);
      }
      return undefined;
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (;;) {
          const nl = buffer.indexOf("\n");
          if (nl < 0) break;
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          const match = processLine(line);
          if (match !== undefined) return match;
        }
      }
      buffer += decoder.decode();
      if (buffer !== "") {
        const match = processLine(buffer);
        if (match !== undefined) return match;
      }
      const tail = flushEvent();
      if (tail !== undefined) return tail;
      throw new Error("SSE 响应没有匹配的 JSON-RPC data 帧");
    } finally {
      await reader.cancel?.().catch(() => undefined);
    }
  }
  return response.json();
}

export interface McpCallOptions {
  sessionId?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onSessionId?(sessionId: string): void;
}

export async function mcpCall(
  env: PlatformEnv,
  server: McpServerConfig,
  method: string,
  params?: unknown,
  opts?: McpCallOptions,
): Promise<unknown> {
  const id = nextRpcId++;
  const envelope: JsonRpcEnvelope = { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) };
  const timeoutSignal = AbortSignal.timeout(opts?.timeoutMs ?? MCP_REQUEST_TIMEOUT_MS);
  const signal = opts?.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
  const response = await env.fetch(server.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(opts?.sessionId ? { "Mcp-Session-Id": opts.sessionId } : {}),
      ...(server.headers ?? {}),
    },
    body: JSON.stringify(envelope),
    signal,
  });
  const sid = response.headers.get("mcp-session-id");
  if (sid) opts?.onSessionId?.(sid);
  if (!response.ok) {
    const err = new Error(`MCP ${server.name}: HTTP ${response.status}`) as Error & { status?: number };
    err.status = response.status;
    throw err;
  }
  const payload = (await parseResponse(response.headers.get("content-type"), id, response)) as {
    result?: unknown;
    error?: { message?: string };
  };
  if (payload?.error) throw new Error(`MCP ${server.name}: ${payload.error.message ?? "rpc error"}`);
  return payload?.result ?? {};
}

export interface McpRegistryDeps {
  env: PlatformEnv;
  db: DatabaseSync;
  now(): number;
  randomUUID(): string;
}

interface McpToolMeta {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
}

export class McpRegistry {
  private sessions = new Map<string, string>();
  private initInFlight = new Map<string, Promise<string | undefined>>();
  private serverGen = new Map<string, number>();

  constructor(private deps: McpRegistryDeps) {}

  private setSessionIfCurrent(serverId: string, gen: number, sid: string): void {
    if ((this.serverGen.get(serverId) ?? 0) === gen) this.sessions.set(serverId, sid);
  }

  private async ensureSession(server: McpServerConfig, force = false): Promise<string | undefined> {
    if (!force && this.sessions.has(server.id)) return this.sessions.get(server.id);
    if (!force) {
      const existing = this.initInFlight.get(server.id);
      if (existing) return existing;
    }
    const gen = this.serverGen.get(server.id) ?? 0;
    const promise = (async () => {
      let captured: string | undefined;
      await mcpCall(
        this.deps.env,
        server,
        "initialize",
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "openprism", version: "0.2.0" },
        },
        {
          onSessionId: (sid) => {
            captured = sid;
          },
        },
      );
      if (captured) this.setSessionIfCurrent(server.id, gen, captured);
      // 补发 notifications/initialized（MCP 2025-03-26 握手规范，best-effort 不阻塞）
      try {
        await this.deps.env.fetch(server.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            ...(captured ? { "Mcp-Session-Id": captured } : {}),
            ...(server.headers ?? {}),
          },
          body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
          signal: AbortSignal.timeout(5_000),
        });
      } catch {
        // 部分轻量化服务端不要求 initialized 通知
      }
      return captured;
    })().finally(() => {
      if (this.initInFlight.get(server.id) === promise) this.initInFlight.delete(server.id);
    });
    this.initInFlight.set(server.id, promise);
    return promise;
  }

  private async callWithSession(
    server: McpServerConfig,
    method: string,
    params?: unknown,
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<unknown> {
    const gen = this.serverGen.get(server.id) ?? 0;
    const sessionId = this.sessions.get(server.id);
    try {
      return await mcpCall(this.deps.env, server, method, params, {
        ...(sessionId ? { sessionId } : {}),
        ...(opts?.signal ? { signal: opts.signal } : {}),
        ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        onSessionId: (sid) => this.setSessionIfCurrent(server.id, gen, sid),
      });
    } catch (error) {
      const status = (error as { status?: number }).status;
      // 仅在携带 sessionId 且收到 404 会话失效时重连重放，不对业务 400 盲目重试非幂等 tools/call
      if (sessionId !== undefined && status === 404) {
        this.sessions.delete(server.id);
        const refreshed = await this.ensureSession(server, true);
        return mcpCall(this.deps.env, server, method, params, {
          ...(refreshed ? { sessionId: refreshed } : {}),
          ...(opts?.signal ? { signal: opts.signal } : {}),
          ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
          onSessionId: (sid) => this.setSessionIfCurrent(server.id, gen, sid),
        });
      }
      throw error;
    }
  }

  async list(uid: string): Promise<McpServerConfig[]> {
    const rows = this.deps.db
      .prepare("SELECT id, name, url, headers_json FROM mcps WHERE uid = ? ORDER BY created_ts, id")
      .all(uid) as unknown as { id: string; name: string; url: string; headers_json: string | null }[];
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      url: row.url,
      ...(row.headers_json !== null ? { headers: JSON.parse(row.headers_json) as Record<string, string> } : {}),
    }));
  }

  async add(uid: string, input: { name: string; url: string; headers?: Record<string, string> }): Promise<McpServerConfig> {
    if (!/^https?:\/\//.test(input.url)) throw new Error("url 需以 http(s):// 开头（仅 remote 型 MCP）");
    const probe: McpServerConfig = { id: "probe", name: input.name, url: input.url, ...(input.headers ? { headers: input.headers } : {}) };
    await mcpCall(this.deps.env, probe, "initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "openprism", version: "0.2.0" },
    });
    const config: McpServerConfig = {
      id: this.deps.randomUUID(),
      name: input.name,
      url: input.url,
      ...(input.headers ? { headers: input.headers } : {}),
    };
    this.deps.db
      .prepare("INSERT INTO mcps (id, uid, name, url, headers_json, created_ts) VALUES (?, ?, ?, ?, ?, ?)")
      .run(config.id, uid, config.name, config.url, config.headers ? JSON.stringify(config.headers) : null, this.deps.now());
    return config;
  }

  async remove(uid: string, id: string): Promise<void> {
    this.serverGen.set(id, (this.serverGen.get(id) ?? 0) + 1);
    this.sessions.delete(id);
    this.initInFlight.delete(id);
    const result = this.deps.db.prepare("DELETE FROM mcps WHERE id = ? AND uid = ?").run(id, uid);
    if (result.changes === 0) throw new Error(`mcp "${id}" 不存在`);
  }

  /** initialize + tools/list → 包装为 harness 工具（应用描述预算均摊 + readOnlyHint 并发分类） */
  async toolsFor(uid: string, id: string): Promise<ToolDefinition[]> {
    const config = (await this.list(uid)).find((c) => c.id === id);
    if (!config) throw new Error(`mcp "${id}" 不存在`);
    await this.ensureSession(config);
    const result = (await this.callWithSession(config, "tools/list")) as { tools?: McpToolMeta[] };
    const wrapped: ToolDefinition[] = (result.tools ?? []).map((tool) => ({
      name: tool.name,
      description: tool.description ?? `来自 MCP「${config.name}」的工具`,
      parameters: tool.inputSchema ?? { type: "object", properties: {} },
      timeoutMs: MCP_TOOL_TIMEOUT_MS,
      output: {
        schema: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
        render: (_args, value) => [{ type: "text", text: (value as { text: string }).text }],
      },
      execute: async (args, ctx) => {
        const res = (await this.callWithSession(
          config,
          "tools/call",
          { name: tool.name, arguments: args ?? {} },
          { signal: ctx.signal, timeoutMs: MCP_TOOL_TIMEOUT_MS },
        )) as {
          content?: { type: string; text?: string }[];
          isError?: boolean;
        };
        const text = (res.content ?? []).map((block) => block.text ?? "").join("\n") || JSON.stringify(res);
        if (res.isError) throw new Error(text);
        return { text };
      },
      isConcurrencySafe: () => tool.annotations?.readOnlyHint === true,
    }));
    return applyMcpDescriptionBudget(wrapped);
  }
}
