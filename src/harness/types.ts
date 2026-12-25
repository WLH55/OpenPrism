// 模型可见消息模型（协议中立）：各 adapter 负责映射到自家线上协议（OpenAI 兼容等）。
// tool_result 独立成消息，与 assistant 内的 tool_call 块按 callId 配对——协议合法性由这一配对定义。

export interface TextBlock {
  type: "text";
  text: string;
}

export interface ToolCallBlock {
  type: "tool_call";
  id: string;
  name: string;
  arguments: unknown;
  /** 可选：流式/非流式参数 JSON 解析失败元信息（不混入 arguments，供管线返回 TOOL_ARGS_PARSE_ERROR 并原样回传） */
  parseError?: string;
  rawArguments?: string;
}

/** 图片（多模态输入）：data 为 base64 裸数据（不含 data: 前缀），adapter 拼成自家协议的图片部件。
 * 引用形态（2026-10-17 媒体膨胀治理）：落库时 data 抽到宿主 blobs 表，块内只留 blobRef（sha256 hex，
 * 内容寻址）；发给模型前由宿主回填 data（投影的回合窗口规则决定哪些图被回填，窗口外的在投影层换占位文本）。
 * 两种形态互斥：有 data 无 blobRef = 内联（迁移前存量/测试夹具），有 blobRef 无 data = 引用。 */
export interface ImageBlock {
  type: "image";
  /** MIME 类型，如 image/png */
  mediaType: string;
  /** base64 裸数据（内联形态） */
  data?: string;
  /** 内容寻址引用（引用形态）：sha256(原始图片字节) hex */
  blobRef?: string;
}

/** 文本附件（上传的文件）：正文随块入日志，模型与界面都能重建 */
export interface FileBlock {
  type: "file";
  /** 原始文件名 */
  name: string;
  /** MIME 类型，如 text/markdown */
  mediaType: string;
  text: string;
}

export type ContentBlock = TextBlock | ImageBlock | FileBlock | ToolCallBlock;

/** 图片不进 wire 时的占位（投影回合窗口外的老图 / 引用未回填的图）：投影层与 adapter wire 统一口径 */
export const IMAGE_OMITTED_PLACEHOLDER = "[图片已省略]";

/** 用户输入的两种写法：纯文本 / 带附件的块序列 */
export type UserContent = string | ContentBlock[];

export interface UserMessage {
  role: "user";
  content: ContentBlock[];
}

export interface AssistantMessage {
  role: "assistant";
  content: ContentBlock[];
  /** 思维链（reasoning 模型输出）：默认只展示；同 Turn 工具循环按厂商协议回传 */
  reasoning?: string;
  /** 流被中止时已收到的部分内容（设计 §3 abort 保留部分输出） */
  interrupted?: boolean;
}

export interface ToolResultMessage {
  role: "tool_result";
  callId: string;
  isError: boolean;
  content: ContentBlock[];
  /** isError 时的失败码（TOOL_TIMEOUT / TURN_BUDGET / ABORTED_BEFORE_DISPATCH …） */
  code?: string;
}

export type Message = UserMessage | AssistantMessage | ToolResultMessage;

export function textBlocksOf(message: Message): TextBlock[] {
  return message.content.filter((b): b is TextBlock => b.type === "text");
}

export function toolCallBlocksOf(message: Message): ToolCallBlock[] {
  return message.content.filter((b): b is ToolCallBlock => b.type === "tool_call");
}

export function imageBlocksOf(message: Message): ImageBlock[] {
  return message.content.filter((b): b is ImageBlock => b.type === "image");
}

export function fileBlocksOf(message: Message): FileBlock[] {
  return message.content.filter((b): b is FileBlock => b.type === "file");
}

function fileSection(block: FileBlock): string {
  return `【附件 ${block.name}】\n${block.text}`;
}

/** 文本与附件正文的拼接（不含图片）：adapter 的 wire 文本就用这一份 */
export function plainTextOf(message: Message): string {
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === "text") parts.push(block.text);
    else if (block.type === "file") parts.push(fileSection(block));
  }
  return parts.join("\n");
}

/**
 * 消息的纯文本投影：文本原样、附件正文带文件名抬头并入、图片记为占位符。
 * 供界面显示、会话标题、召回 query、记忆提取等所有"只需要文字"的场合使用。
 */
export function flattenText(message: Message): string {
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === "text") parts.push(block.text);
    else if (block.type === "file") parts.push(fileSection(block));
    else if (block.type === "image") parts.push(`【图片 ${block.mediaType}】`);
  }
  return parts.join("\n");
}

/** 消息里是否带图片（多模态能力拦截用） */
export function hasImageBlocks(message: Message): boolean {
  return message.content.some((b) => b.type === "image");
}

// 精确 usage（账单统计轨，设计 §5.1）：input 为请求总输入（含缓存命中），cacheRead 为命中部分。
export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite?: number;
}

// 宽松 JSON Schema：工具参数契约与输出契约共用，校验器只解释已知关键字子集。
export interface JsonSchema {
  [key: string]: unknown;
}
