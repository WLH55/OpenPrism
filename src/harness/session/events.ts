// 会话日志九事件词表（设计 §7.1，消息粒度）。
// 刻意不记：assistant/chunk（流式动画还原不值手机写盘成本）、step/start|end（可从消息序列推导）。

import type { AssistantMessage, ContentBlock, Usage, UserMessage } from "../types";

export type TurnEndReason =
  | "completed"
  | "blocked" // 保留码：当前无审批门，暂不会产生（ADR 0006 排除了 intent gate）
  | "max-tokens"
  | "aborted"
  | "error"
  | "budget-exhausted";

export type InputChannel = "followup" | "steer" | "inject";

export interface TurnStartEvent {
  type: "turn/start";
  turn: number;
}

export interface TurnEndEvent {
  type: "turn/end";
  turn: number;
  reason: TurnEndReason;
}

export interface UserMessageEvent {
  type: "user/message";
  channel: InputChannel;
  message: UserMessage;
  /** 回合级注入上下文（模型身份行/技能目录/记忆召回，2026-10-14 前缀缓存稳定化）：随事件落日志满足铁律 2；
   *  2026-12-25 起投影原地不可变保留每条未遮蔽 user/message 自身的 context 以保前缀 KV cache；
   *  消息时间已收敛至投影层唯一时间锚（project.ts anchorUserMessageDate），不再经此字段重复注入。 */
  context?: string;
}

export interface AssistantMessageEvent {
  type: "assistant/message";
  message: AssistantMessage;
  usage?: Usage;
}

export interface ToolCallEvent {
  type: "tool/call";
  id: string;
  name: string;
  args: unknown;
}

export interface ToolResultEvent {
  type: "tool/result";
  id: string;
  isError: boolean;
  content: ContentBlock[];
  code?: string;
  /** 前端回执气泡专用简洁摘要；projectSurface 绝不投影给模型（铁律 2） */
  uiSummary?: string;
}

export interface LlmRetryEvent {
  type: "llm/retry";
  provider: string;
  model: string;
  attempt: number;
  code: string;
  delayMs: number;
}

export interface CompactionSummaryEvent {
  type: "compaction/summary";
  /** 被遮蔽区间（含端点的 seq 闭区间） */
  shadowed: [number, number];
  summary: string;
  /** 替换代数：第几次区间替换（单调只进不退，溢出恢复的闸门） */
  generation: number;
}

export interface RequestHeaderEvent {
  type: "request/header";
  provider: string;
  model: string;
  systemFingerprint: string;
  toolsFingerprint: string;
  /** prompt 体积度量（2026-11-13 尺寸度量）：system 字符数与工具面 JSON 字符数，随版本序列落档；旧日志无此字段 */
  systemChars?: number;
  toolsChars?: number;
}

export type SessionEventPayload =
  | TurnStartEvent
  | TurnEndEvent
  | UserMessageEvent
  | AssistantMessageEvent
  | ToolCallEvent
  | ToolResultEvent
  | LlmRetryEvent
  | CompactionSummaryEvent
  | RequestHeaderEvent;

export type SessionEvent = SessionEventPayload & {
  /** 日志序号，append 时分配，从 0 单调递增 */
  seq: number;
  ts: number;
};
