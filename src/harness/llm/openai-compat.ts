// OpenAI 兼容默认 adapter（设计 §4.3）：覆盖 DeepSeek/GLM/Qwen/Moonshot/OpenRouter。
// SSE 流式（工具调用按 index 跨 chunk 累积、增量 UTF-8 解码防中文截断、流空闲看门狗）+ 非流式。
// fetch 由 PlatformEnv 注入；usage 归一（prompt_tokens 为总输入，缓存命中单列 cacheRead）。

import type { EnvFetchResponse, PlatformEnv } from "../env";
import { flattenText, imageBlocksOf, plainTextOf, IMAGE_OMITTED_PLACEHOLDER, type AssistantMessage, type Message, type ToolCallBlock, type Usage } from "../types";
import type { LlmAdapter, LlmCallOptions, LlmEmbeddingRequest, LlmEmbeddingResponse, LlmRequest, LlmResponse } from "./adapter";
import { isAbortLike, isLlmFailure, llmFailure, looksLikeContextOverflow, looksLikeQuota } from "./errors";
import { IncrementalUtf8Decoder } from "./utf8";

export interface OpenAICompatConfig {
  baseURL: string; // 如 https://api.deepseek.com/v1
  apiKey: string;
  stream?: boolean; // 默认 true
  idleTimeoutMs?: number; // 流空闲看门狗，默认 120_000
  extraHeaders?: Record<string, string>;
}

type WireContentPart =
  | { type: "text"; text: string; cache_control?: { type: "ephemeral" } }
  | { type: "image_url"; image_url: { url: string } };

interface WireMessage {
  role: string;
  content?: string | WireContentPart[];
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
  reasoning_content?: string;
}

/* eslint-disable @typescript-eslint/no-explicit-any */

/** 网络层错误可读化：undici 的 TypeError 只报 "fetch failed"，真因（DNS/超时/TLS）在 cause 里 */
function transportReason(error: unknown): string {
  const message = String((error as Error)?.message ?? error);
  const cause = (error as { cause?: { message?: unknown } })?.cause?.message;
  return cause === undefined ? message : `${message} (${String(cause)})`;
}

/** 用户消息线上内容：纯文字走字符串，含图片走部件数组（图片以 data URL 传） */
function toWireUserContent(message: Message): string | WireContentPart[] {
  const images = imageBlocksOf(message);
  const text = plainTextOf(message);
  if (images.length === 0) return text;
  const parts: WireContentPart[] = [];
  if (text !== "") parts.push({ type: "text", text });
  for (const image of images) {
    // 引用形态（blobRef 未回填/回填失败）不进 wire：宿主 onRequest 负责回填 data，这里是深度防御。
    // 换占位文本（评审 m5）而非静默跳过：压缩摘要请求不经回填，跳过会让模型对"曾经有图"零感知，与投影层占位口径统一
    if (image.data === undefined) {
      parts.push({ type: "text", text: IMAGE_OMITTED_PLACEHOLDER });
      continue;
    }
    parts.push({ type: "image_url", image_url: { url: `data:${image.mediaType};base64,${image.data}` } });
  }
  return parts;
}

function toWireMessages(
  request: LlmRequest,
  opts: { echoReasoning: boolean; explicitCache: boolean },
): WireMessage[] {
  const out: WireMessage[] = [];
  if (request.system) {
    out.push({
      role: "system",
      content: opts.explicitCache
        ? [{ type: "text", text: request.system, cache_control: { type: "ephemeral" } }]
        : request.system,
    });
  }
  // 同 Turn 工具循环思维链回传起点（最后一个 user 消息之后）
  let lastUserIdx = -1;
  for (let i = request.messages.length - 1; i >= 0; i--) {
    if (request.messages[i]!.role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  for (let i = 0; i < request.messages.length; i++) {
    const message = request.messages[i]!;
    if (message.role === "user") {
      out.push({ role: "user", content: toWireUserContent(message) });
    } else if (message.role === "assistant") {
      const wire: WireMessage = { role: "assistant", content: flattenText(message) };
      const calls = message.content.filter((b): b is ToolCallBlock => b.type === "tool_call");
      if (calls.length > 0) {
        wire.tool_calls = calls.map((call) => ({
          id: call.id,
          type: "function",
          function: {
            name: call.name,
            arguments: call.parseError !== undefined ? (call.rawArguments ?? "{}") : JSON.stringify(call.arguments ?? {}),
          },
        }));
        if (opts.echoReasoning && i > lastUserIdx && message.reasoning) {
          wire.reasoning_content = message.reasoning;
        }
      }
      out.push(wire);
    } else {
      out.push({ role: "tool", tool_call_id: message.callId, content: flattenText(message) });
    }
  }
  // Anthropic / OpenRouter 显式缓存断点：从倒数第二条向前跳过 tool 消息，定位最近一条非空 text 部件打 ephemeral
  if (opts.explicitCache && out.length >= 2) {
    for (let i = out.length - 2; i >= 0; i--) {
      const target = out[i]!;
      if (target.role === "tool") continue;
      if (typeof target.content === "string" && target.content !== "") {
        target.content = [{ type: "text", text: target.content, cache_control: { type: "ephemeral" } }];
        break;
      }
      if (Array.isArray(target.content)) {
        const textPart = [...target.content]
          .reverse()
          .find((p): p is { type: "text"; text: string; cache_control?: { type: "ephemeral" } } => p.type === "text" && typeof p.text === "string" && p.text !== "");
        if (textPart) {
          textPart.cache_control = { type: "ephemeral" };
          break;
        }
      }
    }
  }
  return out;
}

function normalizeUsage(raw: any): Usage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const hit =
    typeof raw.prompt_cache_hit_tokens === "number"
      ? raw.prompt_cache_hit_tokens
      : typeof raw.prompt_tokens_details?.cached_tokens === "number"
        ? raw.prompt_tokens_details.cached_tokens
        : typeof raw.cache_read_input_tokens === "number"
          ? raw.cache_read_input_tokens
          : 0;
  const write =
    typeof raw.prompt_cache_write_tokens === "number"
      ? raw.prompt_cache_write_tokens
      : typeof raw.prompt_tokens_details?.cache_write_tokens === "number"
        ? raw.prompt_tokens_details.cache_write_tokens
        : typeof raw.cache_creation_input_tokens === "number"
          ? raw.cache_creation_input_tokens
          : undefined;
  const prompt =
    typeof raw.prompt_tokens === "number"
      ? raw.prompt_tokens
      : typeof raw.input_tokens === "number"
        ? raw.input_tokens + hit + (write ?? 0)
        : 0;
  const completion =
    typeof raw.completion_tokens === "number"
      ? raw.completion_tokens
      : typeof raw.output_tokens === "number"
        ? raw.output_tokens
        : 0;
  return { input: prompt, output: completion, cacheRead: hit, ...(write !== undefined ? { cacheWrite: write } : {}) };
}

function hostnameOf(baseURL: string): string {
  try {
    return new URL(baseURL).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function parseArgumentsString(raw: unknown): { arguments: unknown; parseError?: string; rawArguments?: string } {
  if (raw === undefined || raw === null) return { arguments: {} };
  if (typeof raw !== "string") return { arguments: raw };
  if (raw.trim() === "") return { arguments: {} };
  try {
    return { arguments: JSON.parse(raw) };
  } catch (error) {
    // 独立元字段透传解析失败供管线返回 TOOL_ARGS_PARSE_ERROR，不混入 arguments（2026-12-25 Phase 3）
    return {
      arguments: {},
      parseError: String((error as Error)?.message ?? error),
      rawArguments: raw.slice(0, 500),
    };
  }
}

function uniqueToolCallId(preferred: string, idx: number, used: Set<string>): string {
  const base = preferred || `call-${idx}`;
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let suffix = 1;
  while (used.has(`${base}-${suffix}`)) suffix += 1;
  const candidate = `${base}-${suffix}`;
  used.add(candidate);
  return candidate;
}

function assembleAssistant(text: string, toolCalls: ToolCallBlock[], reasoning = ""): AssistantMessage {
  const content: AssistantMessage["content"] = [];
  if (text) content.push({ type: "text", text });
  content.push(...toolCalls);
  return { role: "assistant", content, ...(reasoning ? { reasoning } : {}) };
}

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  return undefined;
}

async function mapHttpError(response: EnvFetchResponse): Promise<never> {
  const text = await response.text().catch(() => "");
  const status = response.status;
  const fail = (code: Parameters<typeof llmFailure>[0], extra?: { retryAfterMs?: number }) =>
    llmFailure(code, `HTTP ${status}: ${text.slice(0, 500)}`, { status, ...extra });
  if (status === 401) throw fail("AUTH");
  if (status === 402 || looksLikeQuota(text)) throw fail("QUOTA");
  if (status === 403) throw fail("AUTH");
  if (status === 429) {
    throw fail("RATE_LIMIT", { retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after")) });
  }
  if (status >= 500) throw fail("SERVER");
  if (status === 400 || status === 413) {
    if (looksLikeContextOverflow(text)) throw fail("CONTEXT_WINDOW_EXCEEDED");
    throw fail("INVALID_REQUEST");
  }
  throw fail("INVALID_REQUEST");
}

export function createOpenAICompatAdapter(env: PlatformEnv, config: OpenAICompatConfig): LlmAdapter {
  const useStream = config.stream ?? true;
  const idleTimeoutMs = config.idleTimeoutMs ?? 120_000;
  const url = config.baseURL.replace(/\/+$/, "") + "/chat/completions";
  const embeddingsUrl = config.baseURL.replace(/\/+$/, "") + "/embeddings";
  // 智谱 coding 端点方言（bigmodel.cn / z.ai 的 /api/coding/paas/v4，dsh 的 zai-coding-cn 同源）：
  // thinking 参数三态——开 = enabled 且保留思维链回传，关/缺省 = disabled（对齐 pi-ai 的 zai thinkingFormat 缺省）
  const zaiCoding = /\/api\/coding\//.test(config.baseURL);

  return {
    name: "openai-compat",
    async embed(request: LlmEmbeddingRequest, options?: LlmCallOptions): Promise<LlmEmbeddingResponse> {
      const callerSignal = options?.signal;
      const controller = new AbortController();
      const onCallerAbort = () => controller.abort();
      if (callerSignal) {
        if (callerSignal.aborted) controller.abort();
        else callerSignal.addEventListener("abort", onCallerAbort);
      }
      try {
        let response: EnvFetchResponse;
        try {
          response = await env.fetch(embeddingsUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${config.apiKey}`,
              ...config.extraHeaders,
            },
            // encoding_format 显式 float：个别兼容端点默认返回 base64，这里统一要浮点数组
            body: JSON.stringify({ model: request.model, input: request.input, encoding_format: "float" }),
            signal: controller.signal,
          });
        } catch (error) {
          if (callerSignal?.aborted || isAbortLike(error)) {
            throw llmFailure("ABORTED", "embedding request aborted");
          }
          throw llmFailure("TRANSPORT", `embedding transport failure: ${transportReason(error)}`);
        }
        if (!response.ok) await mapHttpError(response);
        const json = (await response.json().catch(() => null)) as { data?: { embedding?: unknown }[]; model?: unknown } | null;
        const vector = json?.data?.[0]?.embedding;
        if (!Array.isArray(vector) || vector.length === 0 || !vector.every((n) => typeof n === "number")) {
          throw llmFailure("EMPTY_RESPONSE", "embedding response has no numeric vector");
        }
        return {
          model: typeof json?.model === "string" ? json.model : request.model,
          vector: vector as number[],
        };
      } finally {
        callerSignal?.removeEventListener("abort", onCallerAbort);
      }
    },
    async complete(request: LlmRequest, options?: LlmCallOptions): Promise<LlmResponse> {
      const callerSignal = options?.signal;
      const controller = new AbortController();
      const onCallerAbort = () => controller.abort();
      if (callerSignal) {
        if (callerSignal.aborted) controller.abort();
        else callerSignal.addEventListener("abort", onCallerAbort);
      }
      try {
        const host = hostnameOf(config.baseURL);
        const explicitCache = /(^|\.)(openrouter\.ai|anthropic\.com)$/.test(host) && /claude/i.test(request.model);
        const echoReasoning =
          zaiCoding ||
          /(^|\.)deepseek\.com$/.test(host) ||
          (/deepseek/i.test(request.model) && /(^|\.)(openrouter\.ai|siliconflow\.cn)$/.test(host));
        const body: Record<string, any> = {
          model: request.model,
          messages: toWireMessages(request, { echoReasoning, explicitCache }),
        };
        if (request.tools && request.tools.length > 0) {
          body.tools = request.tools.map((tool, idx) => ({
            type: "function",
            function: { name: tool.name, description: tool.description, parameters: tool.parameters },
            ...(explicitCache && idx === request.tools!.length - 1 ? { cache_control: { type: "ephemeral" } } : {}),
          }));
          if (request.toolChoice !== undefined) body.tool_choice = request.toolChoice;
        }
        if (/(^|\.)openai\.com$/.test(host) && request.promptCacheKey) {
          body.prompt_cache_key = request.promptCacheKey;
        }
        if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens;
        if (zaiCoding) {
          body.thinking = request.thinking ? { type: "enabled", clear_thinking: false } : { type: "disabled" };
        }
        if (useStream) {
          body.stream = true;
          body.stream_options = { include_usage: true };
        }
        let response: EnvFetchResponse;
        try {
          response = await env.fetch(url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${config.apiKey}`,
              ...config.extraHeaders,
            },
            body: JSON.stringify(body),
            signal: controller.signal,
          });
        } catch (error) {
          if (callerSignal?.aborted || isAbortLike(error)) {
            throw llmFailure("ABORTED", "request aborted");
          }
          throw llmFailure("TRANSPORT", `transport failure: ${transportReason(error)}`);
        }
        if (!response.ok) await mapHttpError(response);
        if (!useStream) {
          return parseNonStream(await response.json());
        }
        if (!response.body) {
          throw llmFailure("TRANSPORT", "streaming response has no body");
        }
        return await readStream(response.body, options, callerSignal, controller, idleTimeoutMs);
      } finally {
        callerSignal?.removeEventListener("abort", onCallerAbort);
      }
    },
  };
}

function parseNonStream(json: any): LlmResponse {
  const choice = json?.choices?.[0];
  const message = choice?.message ?? {};
  const text = typeof message.content === "string" ? message.content : "";
  const reasoning =
    typeof message.reasoning_content === "string"
      ? message.reasoning_content
      : typeof message.reasoning === "string"
        ? message.reasoning
        : "";
  const usedIds = new Set<string>();
  const toolCalls: ToolCallBlock[] = [];
  for (const [index, call] of ((message.tool_calls ?? []) as any[]).entries()) {
    const name = String(call?.function?.name ?? "").trim();
    if (name === "") continue;
    const parsed = parseArgumentsString(call?.function?.arguments);
    toolCalls.push({
      type: "tool_call" as const,
      id: uniqueToolCallId(typeof call?.id === "string" ? call.id : "", index, usedIds),
      name,
      ...parsed,
    });
  }
  if (!text && toolCalls.length === 0) {
    throw llmFailure("EMPTY_RESPONSE", "completion finished with no content");
  }
  return {
    message: assembleAssistant(text, toolCalls, reasoning),
    usage: normalizeUsage(json?.usage),
    finishReason: typeof choice?.finish_reason === "string" ? choice.finish_reason : undefined,
  };
}

async function readStream(
  body: NonNullable<EnvFetchResponse["body"]>,
  options: LlmCallOptions | undefined,
  callerSignal: AbortSignal | undefined,
  controller: AbortController,
  idleTimeoutMs: number,
): Promise<LlmResponse> {
  const reader = body.getReader();
  const decoder = new IncrementalUtf8Decoder();
  let buffer = "";
  let text = "";
  let reasoningText = "";
  let finishReason: string | undefined;
  let usage: Usage | undefined;
  const toolAcc = new Map<number, { id: string; name: string; args: string }>();
  let lastToolIndex: number | undefined;
  let sawDone = false;

  const handleLine = (line: string) => {
    if (!line.startsWith("data:")) return;
    let payload = line.slice(5);
    if (payload.startsWith(" ")) payload = payload.slice(1);
    if (!payload) return;
    if (payload === "[DONE]") {
      sawDone = true;
      return;
    }
    let parsed: any;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return; // 忽略坏行，流以 chunk 为准
    }
    if (parsed.usage) usage = normalizeUsage(parsed.usage);
    const delta = parsed.choices?.[0]?.delta;
    if (delta) {
      // 思维链增量（DeepSeek 字段 reasoning_content；部分兼容厂商叫 reasoning）
      const reasoningDelta =
        typeof delta.reasoning_content === "string"
          ? delta.reasoning_content
          : typeof delta.reasoning === "string"
            ? delta.reasoning
            : undefined;
      if (reasoningDelta && reasoningDelta.length > 0) {
        reasoningText += reasoningDelta;
        options?.onReasoningDelta?.(reasoningDelta);
      }
      if (typeof delta.content === "string" && delta.content.length > 0) {
        text += delta.content;
        options?.onTextDelta?.(delta.content);
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const call of delta.tool_calls as any[]) {
          let index: number;
          if (typeof call.index === "number") {
            index = call.index;
          } else if (typeof call.id === "string" && call.id) {
            const existingEntry = [...toolAcc.entries()].find(([, v]) => v.id === call.id);
            index = existingEntry ? existingEntry[0] : Math.max(-1, ...toolAcc.keys()) + 1;
          } else {
            index = lastToolIndex ?? 0;
          }
          lastToolIndex = index;
          const current = toolAcc.get(index) ?? { id: "", name: "", args: "" };
          if (typeof call.id === "string" && call.id) current.id = call.id;
          if (typeof call.function?.name === "string" && call.function.name) {
            const chunkName: string = call.function.name;
            // 防部分厂商重复下发完整函数名导致 name+name 拼接（避免吞掉单字符合法分片）
            if (current.name !== "" && chunkName.length > 1 && (chunkName === current.name || (current.args === "" && chunkName.startsWith(current.name)))) {
              current.name = chunkName;
            } else {
              current.name += chunkName;
            }
          }
          if (typeof call.function?.arguments === "string" && call.function.arguments) {
            current.args += call.function.arguments;
          }
          toolAcc.set(index, current);
        }
      }
    }
    if (typeof parsed.choices?.[0]?.finish_reason === "string") {
      finishReason = parsed.choices[0].finish_reason;
    }
  };

  const pushText = (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      handleLine(line);
    }
  };

  // 流空闲看门狗：单个可重复 reject 的超时 Promise，每个 chunk 重置定时器。
  // 与 reader.read() 竞速；controller.abort()（超时或调用方取消）触发拒绝。
  let watchdogTimer: ReturnType<typeof setTimeout> | undefined;
  let timeoutReject: ((failure: ReturnType<typeof llmFailure>) => void) | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutReject = reject;
  });
  const armWatchdog = () => {
    if (watchdogTimer !== undefined) clearTimeout(watchdogTimer);
    if (idleTimeoutMs > 0) {
      watchdogTimer = setTimeout(() => {
        timeoutReject?.(llmFailure("TIMEOUT", `stream idle for over ${idleTimeoutMs}ms`));
        controller.abort();
      }, idleTimeoutMs);
    }
  };
  const onControllerAbort = () => {
    timeoutReject?.(llmFailure("TIMEOUT", `stream idle for over ${idleTimeoutMs}ms`));
  };
  controller.signal.addEventListener("abort", onControllerAbort);

  try {
    for (;;) {
      armWatchdog();
      let readResult: { done: boolean; value?: Uint8Array };
      try {
        readResult = await Promise.race([reader.read(), timeoutPromise]);
      } finally {
        if (watchdogTimer !== undefined) clearTimeout(watchdogTimer);
      }
      if (readResult.done) break;
      if (readResult.value) pushText(decoder.decode(readResult.value));
    }
    pushText(decoder.flush());
    if (buffer) handleLine(buffer);
  } catch (error) {
    if (callerSignal?.aborted) throw llmFailure("ABORTED", "stream aborted");
    throw isLlmFailure(error)
      ? error
      : llmFailure("TRANSPORT", `stream failure: ${transportReason(error)}`);
  } finally {
    controller.signal.removeEventListener("abort", onControllerAbort);
    if (watchdogTimer !== undefined) clearTimeout(watchdogTimer);
  }

  const usedIds = new Set<string>();
  const toolCalls: ToolCallBlock[] = [];
  for (const [idx, acc] of [...toolAcc.entries()].sort((a, b) => a[0] - b[0])) {
    const name = acc.name.trim();
    if (name === "") continue;
    const parsed = parseArgumentsString(acc.args);
    if (!sawDone && finishReason === undefined && parsed.parseError !== undefined) {
      throw llmFailure("TRANSPORT", `stream ended prematurely with incomplete tool call "${name}"`);
    }
    toolCalls.push({
      type: "tool_call" as const,
      id: uniqueToolCallId(acc.id, idx, usedIds),
      name,
      ...parsed,
    });
  }

  if (!text && toolCalls.length === 0) {
    throw llmFailure("EMPTY_RESPONSE", "stream finished with no content");
  }

  return {
    message: assembleAssistant(text, toolCalls, reasoningText),
    usage,
    finishReason,
  };
}

/* eslint-enable @typescript-eslint/no-explicit-any */
