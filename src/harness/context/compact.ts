// 两阶段压缩（设计 §5.3/§5.4）：裁剪（恒在投影里生效，零成本）+ 摘要（花 token）。
// 摘要请求复用会话前缀（同 system + tools + 被压区间消息）以保 KV cache 命中，仅末尾追加指令消息；
// 事务提交：稳定性检查 → compaction/summary 事件（遮蔽区间 + checkpoint 整体替换）；
// shrink 校验：压缩不许越压越大；替换代数 = compaction/summary 累计数（只进不退）。

import type { LlmAdapter, LlmRequest, ToolPublicSchema } from "../llm/adapter";
import { llmFailure } from "../llm/errors";
import type { SessionLog } from "../session/log";
import type { SessionEvent } from "../session/events";
import { projectSurface, type SurfaceItem } from "../session/project";
import { currentGeneration } from "../session/queries";
import type { Message, UserMessage } from "../types";
import { heuristicMessageTokens, heuristicRequestTokens } from "./meter";

export interface CompactionConfig {
  contextWindow: number;
  thresholdRatio: number; // 0.8
  retainRatio: number; // 0.16
  summaryMaxTokens: number;
  maxOverflowRetries: number;
  /** 摘要指令（2026-10-19 指令可配置）：缺省为领域中立口径，app 层注入自身定位的口径 */
  summaryInstruction: string;
}

export const DEFAULT_COMPACTION: CompactionConfig = {
  contextWindow: 64_000,
  thresholdRatio: 0.8,
  retainRatio: 0.16,
  summaryMaxTokens: 2048,
  maxOverflowRetries: 1,
  summaryInstruction: `请把以上对话历史压缩为一份结构化 Markdown 摘要，供后续对话作为唯一的历史记忆。严格按以下小节输出：

# 对话主题与意图
# 关键事实与数值
# 决定与约定
# 未完成事项
# 当前状态与下一步
# 关键上下文

要求：日期时间、数值、名称等关键信息必须逐字保留，不得改写或省略；没有内容的小节写"无"；只输出摘要本身。`,
};

export interface CompactDeps {
  sessionLog: SessionLog;
  adapter: LlmAdapter;
  model: { provider: string; model: string };
  system: string;
  tools: ToolPublicSchema[];
  config: CompactionConfig;
  signal?: AbortSignal;
}

export interface CompactOptions {
  /** 溢出路径传 0（预算归零：只保留最后一个 turn 分段，设计 §5.2）；默认 retainRatio × contextWindow */
  retainTokens?: number;
  /** 绕过阈值（溢出强制触发 / 手动压缩） */
  force?: boolean;
}

export interface CompactResult {
  changed: boolean;
  /** 提交后的替换代数 */
  generation: number;
}

function summaryCheckpoint(summary: string): UserMessage {
  return { role: "user", content: [{ type: "text", text: summary }] };
}

/** 表面按轮分段（2026-11-18 轮次保留）：每个 turn/start 之后的第一条消息开启新段。
 *  返回各段起始下标（升序、不含首段 0）；早于首个 turn/start 的消息（如崩溃残留的孤儿事件）并入首段。 */
function turnSegmentStarts(surface: SurfaceItem[], turnStarts: number[]): number[] {
  const bounds: number[] = [];
  let cursor = 0;
  for (const start of turnStarts) {
    while (cursor < surface.length && surface[cursor]!.seq < start) cursor += 1;
    if (cursor > 0 && cursor < surface.length && bounds[bounds.length - 1] !== cursor) bounds.push(cursor);
  }
  return bounds;
}

interface ShadowInterval {
  startSeq: number;
  endSeq: number;
  items: SurfaceItem[];
}

/** 从头部选可压缩区间（按完整轮次保留，2026-11-18）：保留区从最后一段起按整轮累加，
 *  装不下即停、至少保留最后一段（retain=0 的溢出路径自然只剩当前段）；轮内配对天然完整，
 *  不再做配对回退。turnStarts = 各 turn/start 事件的 seq（升序）。 */
export function selectShadowInterval(surface: SurfaceItem[], turnStarts: number[], retainTokens: number): ShadowInterval | null {
  if (surface.length < 2) return null;
  const bounds = turnSegmentStarts(surface, turnStarts);
  const lastStart = bounds.length > 0 ? bounds[bounds.length - 1]! : 0;
  let start = lastStart;
  let kept = 0;
  for (let i = start; i < surface.length; i++) kept += heuristicMessageTokens(surface[i]!.message);
  let index = bounds.length - 1;
  while (index > 0) {
    const segmentStart = bounds[index - 1]!;
    let segmentTokens = 0;
    for (let i = segmentStart; i < start; i++) segmentTokens += heuristicMessageTokens(surface[i]!.message);
    if (kept + segmentTokens > retainTokens) break;
    kept += segmentTokens;
    start = segmentStart;
    index -= 1;
  }
  if (start === 0) return null; // 整面无轮切点（单段）：无可压区间
  return { startSeq: surface[0]!.seq, endSeq: surface[start - 1]!.seq, items: surface.slice(0, start) };
}

async function requestSummary(deps: CompactDeps, intervalMessages: Message[]): Promise<string> {
  const instruction: UserMessage = { role: "user", content: [{ type: "text", text: deps.config.summaryInstruction }] };
  const request: LlmRequest = {
    provider: deps.model.provider,
    model: deps.model.model,
    system: deps.system,
    messages: [...intervalMessages, instruction],
    tools: deps.tools, // 复用会话前缀以保 KV cache 命中
    maxTokens: deps.config.summaryMaxTokens,
  };
  const response = await deps.adapter.complete(request, { signal: deps.signal });
  const text = response.message.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
  if (!text) {
    throw llmFailure("EMPTY_RESPONSE", "compaction: summary came back empty");
  }
  return text;
}

function surfaceSignature(surface: SurfaceItem[]): string {
  return surface.map((item) => item.seq).join(",");
}

export async function compactConversation(deps: CompactDeps, options: CompactOptions = {}): Promise<CompactResult> {
  const events: SessionEvent[] = deps.sessionLog.readAll();
  const generationBefore = currentGeneration(events);
  const surface = projectSurface(events);

  // 阶段一（裁剪）恒在投影里生效，这里直接按投影后的压力判断
  const pressure = heuristicRequestTokens(deps.system, deps.tools, surface.map((it) => it.message));
  const threshold = deps.config.thresholdRatio * deps.config.contextWindow;
  if (!options.force && pressure < threshold) {
    return { changed: false, generation: generationBefore };
  }

  const retainTokens =
    options.retainTokens ?? Math.round(deps.config.retainRatio * deps.config.contextWindow);
  const turnStarts = events.filter((event) => event.type === "turn/start").map((event) => event.seq);
  const interval = selectShadowInterval(surface, turnStarts, retainTokens);
  if (!interval) {
    throw new Error("compaction: nothing compressible (surface too small or retention consumes all)");
  }

  // 阶段二：摘要（此期间日志可能继续增长）
  const summary = await requestSummary(deps, interval.items.map((it) => it.message));

  // 稳定性检查：摘要期间 Surface 变更则放弃提交（事务，设计 §5.4）
  const eventsNow = deps.sessionLog.readAll();
  const surfaceNow = projectSurface(eventsNow);
  if (surfaceSignature(surfaceNow) !== surfaceSignature(surface)) {
    return { changed: false, generation: generationBefore };
  }

  // shrink 校验：摘要 token 必须严格小于被遮蔽区间
  const intervalTokens = interval.items.reduce((sum, it) => sum + heuristicMessageTokens(it.message), 0);
  const summaryTokens = heuristicMessageTokens(summaryCheckpoint(summary));
  if (summaryTokens >= intervalTokens) {
    throw new Error(
      `compaction: shrink validation failed (summary ${summaryTokens} >= shadowed ${intervalTokens})`,
    );
  }

  // 提交：compaction/summary 事件 + checkpoint 整体替换遮蔽区间
  await deps.sessionLog.append({
    type: "compaction/summary",
    shadowed: [interval.startSeq, interval.endSeq],
    summary,
    generation: generationBefore + 1,
  });

  return { changed: true, generation: generationBefore + 1 };
}
