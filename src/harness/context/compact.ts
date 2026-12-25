// 两阶段压缩（设计 §5.3/§5.4）：裁剪（恒在投影里生效，零成本）+ 摘要（花 token）。
// 摘要请求复用会话前缀（同 system + tools + 被压区间消息）以保 KV cache 命中，仅末尾追加指令消息；
// 事务提交：稳定性检查 → compaction/summary 事件（遮蔽区间 + checkpoint 整体替换）；
// shrink 校验：压缩不许越压越大；替换代数 = compaction/summary 累计数（只进不退）。

import type { LlmAdapter, LlmRequest, ToolPublicSchema } from "../llm/adapter";
import { llmFailure } from "../llm/errors";
import { DEFAULT_RETRY_POLICY, withRetry, type RetryPolicy } from "../retry/retry";
import type { SessionLog } from "../session/log";
import type { SessionEvent } from "../session/events";
import { DEFAULT_PRUNE, projectSurface, summaryCheckpointMessage, type PruneConfig, type SurfaceItem } from "../session/project";
import { currentGeneration } from "../session/queries";
import type { Message, UserMessage } from "../types";
import { calibratedRequestTokens, heuristicMessageTokens, heuristicRequestTokens } from "./meter";

export interface CompactionConfig {
  contextWindow: number;
  thresholdRatio: number; // 0.8
  retainRatio: number; // 0.16
  summaryMaxTokens: number;
  maxOverflowRetries: number;
  /** 热工作区上限（2026-12-25 Phase 1）：有效阈值 = min(thresholdRatio × contextWindow, workingBudgetTokens) */
  workingBudgetTokens?: number;
  /** 自动压缩（阈值路径）连续失败熔断阈值，默认 3；0 = 不熔断 */
  maxConsecutiveCompactionFailures: number;
  /** 摘要指令（2026-10-19 指令可配置）：缺省为领域中立口径，app 层注入自身定位的口径 */
  summaryInstruction: string;
}

export const DEFAULT_COMPACTION: CompactionConfig = {
  contextWindow: 64_000,
  thresholdRatio: 0.8,
  retainRatio: 0.16,
  summaryMaxTokens: 2048,
  maxOverflowRetries: 1,
  maxConsecutiveCompactionFailures: 3,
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
  /** 与对话请求保持同一投影日期锚、裁剪参数及滑窗轮数，保 KV cache 前缀一致且摘要看得见历史日期 */
  dateAnchorTz?: number;
  prune?: PruneConfig;
  maxRecentTurns?: number;
  retryPolicy?: RetryPolicy;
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

export function effectiveCompactionThreshold(config: CompactionConfig): number {
  const ratioCap = config.thresholdRatio * config.contextWindow;
  return config.workingBudgetTokens !== undefined ? Math.min(ratioCap, config.workingBudgetTokens) : ratioCap;
}

/** 把消息序列按 tool_call / tool_result 不可拆原子组切分（遵守铁律 3：不拆开配对） */
function groupAtomicMessages(messages: Message[]): Message[][] {
  const groups: Message[][] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role === "assistant" && msg.content.some((b) => b.type === "tool_call")) {
      const group: Message[] = [msg];
      while (i + 1 < messages.length && messages[i + 1]!.role === "tool_result") {
        i += 1;
        group.push(messages[i]!);
      }
      groups.push(group);
    } else {
      groups.push([msg]);
    }
  }
  return groups;
}

/** 溢出兜底时从 surface 尾部回退到完整的原子组起点（保 tool_call/result 配对及共享 seq 不拆分） */
function lastAtomicSurfaceStart(surface: SurfaceItem[]): number {
  let cut = surface.length - 1;
  while (cut > 0) {
    const cur = surface[cut]!;
    const prev = surface[cut - 1]!;
    if (prev.seq === cur.seq) {
      cut -= 1;
      continue;
    }
    if (cur.message.role === "tool_result") {
      cut -= 1;
      continue;
    }
    break;
  }
  return cut;
}

async function requestSummaryOnce(deps: CompactDeps, intervalMessages: Message[], reuseToolsPrefix = true): Promise<string> {
  const instruction: UserMessage = { role: "user", content: [{ type: "text", text: deps.config.summaryInstruction }] };
  const tools = reuseToolsPrefix ? deps.tools : [];
  const request: LlmRequest = {
    provider: deps.model.provider,
    model: deps.model.model,
    system: deps.system,
    messages: [...intervalMessages, instruction],
    tools, // 单次摘要复用会话前缀保 KV cache；分块滚动后段前缀已变可省略 tools 省窗
    ...(tools.length > 0 ? { toolChoice: "none" as const } : {}), // 禁止摘要请求误调工具导致空文本失败
    maxTokens: deps.config.summaryMaxTokens,
  };
  const policy: RetryPolicy = deps.retryPolicy ?? { ...DEFAULT_RETRY_POLICY, maxRetries: 2 };
  const response = await withRetry(() => deps.adapter.complete(request, { signal: deps.signal }), {
    policy,
    usedRetries: 0,
  });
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

/** 摘要请求：区间装得下安全预算则单次复用前缀请求；超窗时按原子组（不拆 tool_call/result）分块滚动摘要 */
async function requestSummary(deps: CompactDeps, intervalMessages: Message[]): Promise<string> {
  const instructionTokens = heuristicTextTokensSafe(deps.config.summaryInstruction);
  const fullBaseTokens = heuristicRequestTokens(deps.system, deps.tools, [], deps.config.summaryMaxTokens) + instructionTokens;
  const windowCap = Math.floor(deps.config.contextWindow * 0.85);
  const fullBudget = windowCap - fullBaseTokens;
  const intervalTokens = intervalMessages.reduce((sum, m) => sum + heuristicMessageTokens(m), 0);
  if ((fullBudget > 0 && intervalTokens <= fullBudget) || intervalMessages.length < 2) {
    return requestSummaryOnce(deps, intervalMessages, true);
  }

  // 分块路径：首块仍可带 tools，后续块前缀已变不再携 tools 以释放窗口余量
  const slimBaseTokens = heuristicRequestTokens(deps.system, [], [], deps.config.summaryMaxTokens) + instructionTokens;
  const slimBudget = windowCap - slimBaseTokens;
  const safeBudget = slimBudget > 0 ? slimBudget : Math.max(256, Math.floor(deps.config.contextWindow * 0.5));

  const groups = groupAtomicMessages(intervalMessages);
  let rolling = "";
  let chunk: Message[] = [];
  let chunkTokens = 0;
  let chunkIndex = 0;
  const flushChunk = async () => {
    if (chunk.length === 0) return;
    const input: Message[] = rolling
      ? [{ role: "user", content: [{ type: "text", text: `【前段已压缩摘要】\n${rolling}` }] }, ...chunk]
      : chunk;
    const reuseTools = chunkIndex === 0 && fullBudget >= chunkTokens;
    rolling = await requestSummaryOnce(deps, input, reuseTools);
    chunk = [];
    chunkTokens = 0;
    chunkIndex += 1;
  };
  for (const group of groups) {
    const groupTokens = group.reduce((sum, m) => sum + heuristicMessageTokens(m), 0);
    const reserve = rolling ? heuristicTextTokensSafe(rolling) + 32 : 0;
    if (chunk.length > 0 && chunkTokens + groupTokens + reserve > safeBudget) {
      await flushChunk();
    }
    chunk.push(...group);
    chunkTokens += groupTokens;
  }
  await flushChunk();
  return rolling;
}

function heuristicTextTokensSafe(text: string): number {
  return heuristicMessageTokens({ role: "user", content: [{ type: "text", text }] });
}

function surfaceSignature(surface: SurfaceItem[]): string {
  return surface.map((item) => item.seq).join(",");
}

export async function compactConversation(deps: CompactDeps, options: CompactOptions = {}): Promise<CompactResult> {
  const events: SessionEvent[] = deps.sessionLog.readAll();
  const generationBefore = currentGeneration(events);
  const prune = deps.prune ?? DEFAULT_PRUNE;
  const surfaceOpts = deps.maxRecentTurns !== undefined ? { maxRecentTurns: deps.maxRecentTurns } : undefined;
  const surface = projectSurface(events, prune, deps.dateAnchorTz, surfaceOpts);

  // 阶段一（裁剪）恒在投影里生效，压力优先使用日志精确 usage 校准轨
  const pressure = calibratedRequestTokens(
    events,
    deps.system,
    deps.tools,
    surface.map((it) => it.message),
    deps.config.summaryMaxTokens,
    prune,
    deps.maxRecentTurns,
  );
  const threshold = effectiveCompactionThreshold(deps.config);
  if (!options.force && pressure < threshold) {
    return { changed: false, generation: generationBefore };
  }

  // 当 workingBudgetTokens 把阈值收紧到大窗的 retainRatio 以下时，按有效阈值的 25% 同步收敛保留区，避免永久 nothing compressible
  const retainTokens =
    options.retainTokens ??
    Math.min(
      Math.round(deps.config.retainRatio * deps.config.contextWindow),
      Math.floor(threshold * 0.25),
    );
  const turnStarts = events.filter((event) => event.type === "turn/start").map((event) => event.seq);
  let interval = selectShadowInterval(surface, turnStarts, retainTokens);
  // 溢出逃生：单轮超窗导致轮边界切不动时，仅在完整原子组（含 tool_call/result 与同 seq）边界上切出头部，严禁破配对
  if (!interval && options.force && options.retainTokens === 0 && surface.length >= 2) {
    const cut = lastAtomicSurfaceStart(surface);
    if (cut > 0) {
      const fallbackItems = surface.slice(0, cut);
      interval = {
        startSeq: fallbackItems[0]!.seq,
        endSeq: fallbackItems[fallbackItems.length - 1]!.seq,
        items: fallbackItems,
      };
    }
  }
  if (!interval) {
    throw new Error("compaction: nothing compressible (surface too small or retention consumes all)");
  }

  // 阶段二：摘要（此期间日志可能继续增长）
  const summary = await requestSummary(deps, interval.items.map((it) => it.message));

  // 稳定性检查：摘要期间 Surface 变更则放弃提交（事务，设计 §5.4）
  const eventsNow = deps.sessionLog.readAll();
  const surfaceNow = projectSurface(eventsNow, prune, deps.dateAnchorTz, surfaceOpts);
  if (surfaceSignature(surfaceNow) !== surfaceSignature(surface)) {
    return { changed: false, generation: generationBefore };
  }

  // shrink 校验：按含回读标注的完整 checkpoint 计量，防止临界区间越压越大
  const intervalTokens = interval.items.reduce((sum, it) => sum + heuristicMessageTokens(it.message), 0);
  const summaryTokens = heuristicMessageTokens(summaryCheckpointMessage(summary, [interval.startSeq, interval.endSeq]));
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
