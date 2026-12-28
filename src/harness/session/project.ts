// 投影：从日志推导模型可见历史（Surface，设计 §5/§7）。
// 铁律：model-visible means logged —— 每一条发给模型的消息都能从日志重建（不变量测试守护）。
// 裁剪（压缩阶段一，零成本）在这里恒定生效：对超长 tool/result 文本按规则截断。
// 规则是日志的纯函数，因此"过阈才裁"与"恒定裁剪"对不变量等价，后者不需要额外事件——这是本实现的一个决定。

import type { Message, ToolResultMessage, UserMessage } from "../types";
import { IMAGE_OMITTED_PLACEHOLDER } from "../types";
import type { SessionEvent } from "./events";

export { IMAGE_OMITTED_PLACEHOLDER };

export interface PruneConfig {
  thresholdChars: number;
  headChars: number;
  tailChars: number;
  /** 图片回合窗口（2026-10-17 媒体膨胀治理）：仅最近 N 个回合内的图片进模型上下文，
   * 更早回合的 image 块替换为占位文本（内联与引用形态同样适用）。0 = 全部占位。 */
  imageTurnWindow: number;
}

export const DEFAULT_PRUNE: PruneConfig = {
  thresholdChars: 8192,
  headChars: 4096,
  tailChars: 1024,
  imageTurnWindow: 2,
};

export const PRUNE_PLACEHOLDER = "[... tool result middle pruned ...]";

/** 悬空 tool_call 补全的合成 code（2026-11-10 崩溃恢复）：进程硬崩溃可能落在 assistant/message 落日志
 * 与 tool/result 落日志之间——日志 append-only 无法回插，投影层确定性推导补上合成 isError 结果，
 * 恢复 wire 协议合法（与 agent.ts Turn Budget 补全同形态，铁律 2 投影路径，与日期锚同类）。 */
export const INTERRUPTED_TOOL_CODE = "INTERRUPTED";

const INTERRUPTED_TOOL_TEXT = "进程中断，此工具调用未取得结果。";

const WEEKDAY_NAMES = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/** 唯一消息时间锚（2026-11-09 时效可见性；2026-12-28 收敛去重补全时分）：给每条用户消息正文注入
 * 〔YYYY-MM-DD 周X HH:MM〕行——事件 ts + 时区偏移的纯 UTC 位移推导。这是投影的确定性推导，日志原文不动
 * （铁律 2 投影路径），每条历史消息字节不可变（零 KV cache 损耗），同时覆盖 followup / steer / inject。
 * 背景：2026-12-25 起每轮保留 event.context 后，原回合上下文 dateLine 造成重复报时与历史「今天是」冲突，
 * 且无时分的日期锚遮蔽了顶部时刻；收敛为此处唯一时间真相，紧贴每条用户正文正上方。 */
function anchorUserMessageDate(event: SessionEvent & { type: "user/message" }, tzOffsetMinutes: number): UserMessage {
  const shifted = new Date(event.ts + tzOffsetMinutes * 60000);
  const date = `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, "0")}-${String(shifted.getUTCDate()).padStart(2, "0")}`;
  const clock = `${String(shifted.getUTCHours()).padStart(2, "0")}:${String(shifted.getUTCMinutes()).padStart(2, "0")}`;
  const line = `〔${date} ${WEEKDAY_NAMES[shifted.getUTCDay()]} ${clock}〕`;
  const firstText = event.message.content.findIndex((block) => block.type === "text");
  if (firstText === -1) {
    return { ...event.message, content: [{ type: "text", text: line }, ...event.message.content] };
  }
  const content = event.message.content.map((block, index) =>
    index === firstText && block.type === "text" ? { type: "text" as const, text: `${line}\n${block.text}` } : block,
  );
  return { ...event.message, content };
}

function elideImagesOlderThan(items: SurfaceItem[], cutoffSeq: number): void {
  for (const item of items) {
    if (item.seq >= cutoffSeq) continue;
    const { message } = item;
    if (message.role !== "user") continue; // assistant/tool_result 不产图（词表决定），防御性只动 user
    if (!message.content.some((block) => block.type === "image")) continue;
    item.message = {
      ...message,
      content: message.content.map((block) =>
        block.type === "image" ? { type: "text" as const, text: IMAGE_OMITTED_PLACEHOLDER } : block,
      ),
    };
  }
}

export interface SurfaceItem {
  seq: number;
  message: Message;
}

function codePointLength(text: string): number {
  return [...text].length;
}

export function pruneToolResult(message: ToolResultMessage, cfg: PruneConfig): ToolResultMessage {
  let changed = false;
  const content = message.content.map((block) => {
    if (block.type !== "text") return block;
    if (block.text.length <= cfg.thresholdChars) return block; // 短文本快路径：免 [...text] 全量拆数组
    const cps = [...block.text];
    if (cps.length <= cfg.thresholdChars) return block;
    changed = true;
    const text =
      cps.slice(0, cfg.headChars).join("") +
      "\n" +
      PRUNE_PLACEHOLDER +
      "\n" +
      cps.slice(cps.length - cfg.tailChars).join("");
    return { type: "text" as const, text };
  });
  return changed ? { ...message, content } : message;
}

/** 压缩 checkpoint 消息：摘要正文 + 可选的遮蔽区间标注（2026-11-10 Spill 回读）——
 * 模型由此知道区间原文存在、知道用 read_shadow 按序号取回（区间是日志 seq，原文永不删除）。 */
export function summaryCheckpointMessage(summary: string, range?: readonly [number, number]): UserMessage {
  const note =
    range === undefined
      ? ""
      : `\n\n〔以上为压缩摘要；序号 ${range[0]}–${range[1]} 的原文保留在日志中，可用 read_shadow 工具按区间取回〕`;
  return { role: "user", content: [{ type: "text", text: `${summary}${note}` }] };
}

export interface ProjectSurfaceOptions {
  /** 仅投影最近 N 个回合（turn/start 边界；用于定时任务等轻量工作面，日志原文永不删除，铁律 2） */
  maxRecentTurns?: number;
}

/** 从日志投影模型可见历史：
 * - 增量跳过已被 compaction/summary 遮蔽的区间（仅在 start 处插入 checkpoint）
 * - 每条 user/message 的 event.context 原地不可变并入（不再剥离 Turn N-1 context，保护前缀 KV Cache！）
 * - 历史超大 file 文本块（早于最后回合）按阈值头尾裁剪 */
export function projectSurface(
  events: SessionEvent[],
  prune: PruneConfig = DEFAULT_PRUNE,
  dateAnchorTz?: number,
  opts?: ProjectSurfaceOptions,
): SurfaceItem[] {
  let items: SurfaceItem[] = [];
  const turnStartSeqs: number[] = [];
  const answeredCalls = new Set<string>();
  // 预计算最终生效的遮蔽区间（按 seq 跳过中间被遮蔽事件的投影/裁剪开销）
  const activeCompactions: Array<{ start: number; end: number; summary: string }> = [];
  for (const event of events) {
    if (event.type === "compaction/summary") {
      const [start, end] = event.shadowed;
      for (let i = activeCompactions.length - 1; i >= 0; i--) {
        const prev = activeCompactions[i]!;
        if (prev.start >= start && prev.end <= end) activeCompactions.splice(i, 1);
      }
      activeCompactions.push({ start, end, summary: event.summary });
    }
  }
  const compactionByStart = new Map(activeCompactions.map((c) => [c.start, c]));
  const isShadowed = (seq: number): boolean => activeCompactions.some((c) => seq >= c.start && seq <= c.end);
  for (const event of events) {
    if (event.type === "tool/result" && !isShadowed(event.seq)) answeredCalls.add(event.id);
  }
  const insertedCheckpoints = new Set<number>();

  for (const event of events) {
    if (event.type === "turn/start") turnStartSeqs.push(event.seq);
    const maybeComp = compactionByStart.get(event.seq);
    if (maybeComp && !insertedCheckpoints.has(maybeComp.start)) {
      insertedCheckpoints.add(maybeComp.start);
      items.push({ seq: maybeComp.start, message: summaryCheckpointMessage(maybeComp.summary, [maybeComp.start, maybeComp.end]) });
    }
    if (event.type !== "compaction/summary" && isShadowed(event.seq)) continue;
    switch (event.type) {
      case "user/message": {
        let message: UserMessage = dateAnchorTz === undefined ? event.message : anchorUserMessageDate(event, dateAnchorTz);
        if (event.context !== undefined && event.context !== "") {
          message = {
            ...message,
            content: [{ type: "text", text: `${TURN_CONTEXT_LABEL}\n${event.context}` }, ...message.content],
          };
        }
        items.push({ seq: event.seq, message });
        break;
      }
      case "assistant/message":
        items.push({ seq: event.seq, message: event.message });
        // 悬空补全：硬崩溃留在日志里的无结果调用，紧随其后插合成 isError 结果，保 wire 协议合法
        for (const call of event.message.content) {
          if (call.type !== "tool_call" || answeredCalls.has(call.id)) continue;
          items.push({
            seq: event.seq,
            message: {
              role: "tool_result",
              callId: call.id,
              isError: true,
              content: [{ type: "text", text: INTERRUPTED_TOOL_TEXT }],
              code: INTERRUPTED_TOOL_CODE,
            },
          });
        }
        break;
      case "tool/result":
        items.push({
          seq: event.seq,
          message: pruneToolResult(
            {
              role: "tool_result",
              callId: event.id,
              isError: event.isError,
              content: event.content,
              ...(event.code !== undefined ? { code: event.code } : {}),
            },
            prune,
          ),
        });
        break;
      case "compaction/summary": {
        const [start, end] = event.shadowed;
        if (!insertedCheckpoints.has(start) && activeCompactions.some((c) => c.start === start && c.end === end)) {
          insertedCheckpoints.add(start);
          const kept = items.filter((it) => it.seq < start || it.seq > end);
          let insertAt = kept.length;
          for (let i = 0; i < kept.length; i++) {
            if (kept[i]!.seq > start) {
              insertAt = i;
              break;
            }
          }
          kept.splice(insertAt, 0, { seq: start, message: summaryCheckpointMessage(event.summary, event.shadowed) });
          items = kept;
        }
        break;
      }
      default:
        // turn/*、llm/retry、request/header、tool/call（执行记录）不进入模型可见历史
        break;
    }
  }
  // 图片回合窗口（2026-10-17 媒体膨胀治理）
  if (prune.imageTurnWindow <= 0) {
    elideImagesOlderThan(items, Infinity);
  } else if (turnStartSeqs.length > prune.imageTurnWindow) {
    const cutoff = turnStartSeqs[turnStartSeqs.length - prune.imageTurnWindow]!;
    elideImagesOlderThan(items, cutoff);
  }
  // 历史超大文本附件裁剪（2026-12-25 Phase 3）：早于最新回合的 file 块按阈值头尾裁剪，防长附件永久膨胀
  if (turnStartSeqs.length > 1) {
    const lastTurnStart = turnStartSeqs[turnStartSeqs.length - 1]!;
    for (const item of items) {
      if (item.seq >= lastTurnStart || item.message.role !== "user") continue;
      let changed = false;
      const content = item.message.content.map((block) => {
        if (block.type !== "file" || block.text.length <= prune.thresholdChars) return block;
        let headEnd = Math.min(block.text.length, prune.headChars);
        if (headEnd > 0 && headEnd < block.text.length) {
          const code = block.text.charCodeAt(headEnd - 1);
          if (code >= 0xd800 && code <= 0xdbff) headEnd -= 1;
        }
        let tailStart = Math.max(headEnd, block.text.length - prune.tailChars);
        if (tailStart > headEnd && tailStart < block.text.length) {
          const code = block.text.charCodeAt(tailStart);
          if (code >= 0xdc00 && code <= 0xdfff) tailStart += 1;
        }
        changed = true;
        return {
          ...block,
          text: `${block.text.slice(0, headEnd)}\n${PRUNE_PLACEHOLDER}\n${block.text.slice(tailStart)}`,
        };
      });
      if (changed) item.message = { ...item.message, content };
    }
  }
  if (opts?.maxRecentTurns !== undefined && opts.maxRecentTurns > 0 && turnStartSeqs.length > opts.maxRecentTurns) {
    const cutoffSeq = turnStartSeqs[turnStartSeqs.length - opts.maxRecentTurns]!;
    items = items.filter((it) => it.seq >= cutoffSeq);
  }
  return items;
}

/** 注入块的固定前缀标签：与用户消息正文区分（正文内出现同串也无妨——按 content 首块结构并入，不依赖标签做解析） */
export const TURN_CONTEXT_LABEL = "〔系统上下文〕";

export function deriveMessages(
  events: SessionEvent[],
  prune: PruneConfig = DEFAULT_PRUNE,
  dateAnchorTz?: number,
  opts?: ProjectSurfaceOptions,
): Message[] {
  return projectSurface(events, prune, dateAnchorTz, opts).map((it) => it.message);
}
