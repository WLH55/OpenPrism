// token 计量·启发式 + 日志校准轨（设计 §5.1；2026-12-25 Phase 1）：
// 离线估算按 CJK/非 CJK 分区加权（CJK 1.0 tok/字、其余 0.3 tok/字符），消除纯 chars/4 对中文 2.8x–6x 低估；
// calibratedRequestTokens 优先锚定日志最近一条带 usage.input 的 assistant/message，加后续事件增量与输出预留，
// 全量输入源自 Session Log，满足铁律 2（model-visible means logged）与零平台依赖。

import type { ToolPublicSchema } from "../llm/adapter";
import type { SessionEvent } from "../session/events";
import { DEFAULT_PRUNE, pruneToolResult, type PruneConfig } from "../session/project";
import type { Message } from "../types";

export function codePointLength(text: string): number {
  return [...text].length;
}

function isCjkCodePoint(cp: number): boolean {
  return (
    (cp >= 0x2e80 && cp <= 0x9fff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xff00 && cp <= 0xffef)
  );
}

/** 分区加权估算：避免 [...text] 大数组分配，按 UTF-16 codePointAt 直接扫描 */
export function heuristicTextTokens(text: string): number {
  let weighted = 0;
  for (let i = 0; i < text.length; i++) {
    const cp = text.codePointAt(i)!;
    if (cp > 0xffff) i += 1;
    weighted += isCjkCodePoint(cp) ? 1.0 : 0.3;
  }
  return Math.ceil(weighted);
}

/** 单张图片的启发式开销（vision 模型一张中等图片的量级，与字节数无关） */
export const IMAGE_HEURISTIC_TOKENS = 1024;
/** 单件工具 schema 的 OpenAI wire 包装开销（{"type":"function","function":...} + grammar 模板余量） */
const TOOL_WIRE_OVERHEAD_TOKENS = 24;

export function heuristicMessageTokens(message: Message): number {
  let tokens = 4; // 每消息 role 开销
  for (const block of message.content) {
    tokens += 4; // 每内容块
    if (block.type === "text") {
      tokens += heuristicTextTokens(block.text);
    } else if (block.type === "image") {
      tokens += IMAGE_HEURISTIC_TOKENS;
    } else if (block.type === "file") {
      tokens += heuristicTextTokens(`【附件 ${block.name}】\n`) + heuristicTextTokens(block.text);
    } else {
      tokens += heuristicTextTokens(block.name) + heuristicTextTokens(block.id) + heuristicTextTokens(JSON.stringify(block.arguments ?? null));
    }
  }
  return tokens;
}

/** 压力测量对象是"将要发出的请求"：system + 工具表（含 wire 包装）+ 可见历史 + 可选输出预留 */
export function heuristicRequestTokens(system: string, tools: ToolPublicSchema[], messages: Message[], maxTokens = 0): number {
  let tokens = heuristicTextTokens(system);
  if (tools.length > 0) tokens += heuristicTextTokens(JSON.stringify(tools)) + tools.length * TOOL_WIRE_OVERHEAD_TOKENS;
  for (const message of messages) tokens += heuristicMessageTokens(message);
  if (maxTokens > 0) tokens += maxTokens;
  return tokens;
}

/** 基于会话日志精确 usage 校准的请求压力（2026-12-25 Phase 1）：
 * 倒序找最近一条带 usage.input > 0 的 assistant/message；若其后未发生 compaction/summary 或 request/header
 * 且未启用滑窗 maxRecentTurns，则以 usage.input + usage.output（含可能不回传的 reasoning，偏保守安全）为基线，
 * 累加后续新增可见消息（tool/result 走 pruneToolResult 裁剪、新回合 context 为纯增量）的增量与输出预留；
 * 若跨过新回合且存在会被裁剪的历史超大 file 块，退回启发式直接计量当前投影 messages。 */
export function calibratedRequestTokens(
  events: readonly SessionEvent[],
  system: string,
  tools: ToolPublicSchema[],
  messages: Message[],
  maxTokens = 0,
  prune: PruneConfig = DEFAULT_PRUNE,
  maxRecentTurns?: number,
): number {
  if (maxRecentTurns !== undefined) return heuristicRequestTokens(system, tools, messages, maxTokens);

  let anchorIndex = -1;
  let anchorTokens = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.type === "compaction/summary" || event.type === "request/header") break;
    if (event.type === "assistant/message" && event.usage !== undefined && event.usage.input > 0) {
      anchorIndex = i;
      anchorTokens = event.usage.input + (event.usage.output ?? 0);
      break;
    }
  }
  if (anchorIndex === -1) return heuristicRequestTokens(system, tools, messages, maxTokens);
  // 跨过新回合时若存在超大历史 file 块，投影层会头尾裁剪之，直接回退启发式避免压力虚高
  const hasNewTurn = events.slice(anchorIndex + 1).some((e) => e.type === "turn/start");
  if (
    hasNewTurn &&
    events.some((e) => e.type === "user/message" && e.message.content.some((b) => b.type === "file" && b.text.length > prune.thresholdChars))
  ) {
    return heuristicRequestTokens(system, tools, messages, maxTokens);
  }

  let delta = 0;
  for (let i = anchorIndex + 1; i < events.length; i++) {
    const event = events[i]!;
    if (event.type === "user/message") {
      delta += heuristicMessageTokens(event.message);
      // 历史 context 不再剥离（2026-12-25 Phase 3）：新回合 context 为纯增量
      if (event.context !== undefined && event.context !== "") {
        delta += heuristicTextTokens(event.context) + 8;
      }
    } else if (event.type === "assistant/message") {
      delta += heuristicMessageTokens(event.message);
    } else if (event.type === "tool/result") {
      const pruned = pruneToolResult(
        {
          role: "tool_result",
          callId: event.id,
          isError: event.isError,
          content: event.content,
          ...(event.code !== undefined ? { code: event.code } : {}),
        },
        prune,
      );
      delta += heuristicMessageTokens(pruned);
    }
  }
  return Math.max(0, anchorTokens + delta) + (maxTokens > 0 ? maxTokens : 0);
}
