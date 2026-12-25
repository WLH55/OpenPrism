// 会话池：一个会话 = 一个 Agent 实例（ADR 0008 领域表）。
// conversations 表记 title + 当前伙伴 agentId + 切换史；conversation_events 表存九事件；
// systemPrompt 每步同步重读（人设热编辑下一步生效）；技能目录/钟面/记忆召回每回合现读，随回合上下文注入（turnContextFor）；
// 能力绑定（工具开关 + 技能 + MCP）在装配时生效；save_preference 恒可用（记忆全局唯一，D5）。

import type { Agent, ContentBlock, LlmAdapter, Message, PlatformEnv, SessionEvent, SessionLog, ToolDefinition, UserMessage } from "../harness/index";
import { createAgent, flattenText, hasImageBlocks } from "../harness/index";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Ledger } from "./ledger";
import { AgentStore, type AgentBinding } from "./agents";
import { createReadShadowTool } from "./shadow";
import { todayView } from "./fold";
import { createLedgerTools, type AppTool } from "./tools";
import { composeAssistantPrompt, dateLine } from "./persona";
import { createLoadSkillTool, createReadSkillFileTool, skillCatalogPrompt, type SkillMeta } from "./skills";
import { createSkillExecTool } from "./skillexec";
import type { DockerClient } from "./skilldocker";
import { createManageMemoryTool, createSavePreferenceTool, createSearchMemoryTool, type MemoryVectorHit } from "./memory";
import { createTaskTools, TASK_FEED_CID_PREFIX } from "./tasks";
import { createWidgetTools } from "./widgets";
import type { McpRegistry } from "./mcp";
import type { ModelConfig } from "./secretbox";
import { readImageBlobs } from "./db";

export class ModelNotConfiguredError extends Error {
  constructor() {
    super("model not configured（先在设置页配置 baseURL / API Key / 模型）");
    this.name = "ModelNotConfiguredError";
  }
}

/** 图片发给了不支持图片识别的模型（多模态开关未勾选）：发送拦截、切换拦截、装配拦截共用 */
export class ModelNotMultimodalError extends Error {
  constructor(detail = "当前模型不支持图片识别") {
    super(`${detail}——在「模型接入」里勾选该模型的「支持图片识别（多模态）」，或换一个支持图片的模型`);
    this.name = "ModelNotMultimodalError";
  }
}

/**
 * 个人助理口径的压缩摘要指令（2026-10-19 摘要指令适配）：会话被压缩时，摘要保的是用户近况、
 * 目标计划、约定承诺这些陪伴/习惯管理要素；harness 缺省为领域中立口径，app 语义在 app 层。
 */
/** 回合超时看护缺省阈值（2026-11-10 Watchdog 前半）：须大于最长工具超时（skill_exec 上限 600s） */
export const DEFAULT_TURN_DEADLINE_MS = 20 * 60_000;

export const PERSONAL_SUMMARY_INSTRUCTION = `请把以上对话历史压缩为一份结构化 Markdown 摘要，供后续对话作为唯一的历史记忆。严格按以下小节输出：

# 用户近况与情绪
# 目标与计划
# 约定与承诺
# 关键事实
# 未完成与待跟进
# 关键上下文

要求：日期与时间点、数值（组数、次数、配额、体重等）、人名与称呼、用户的原话承诺必须逐字保留，不得改写或省略；没有内容的小节写"无"；只输出摘要本身。`;

/**
 * 图片引用回填（2026-10-17 媒体膨胀治理）：把 wire 上 image 块的 blobRef 换成 blobs 表里的 base64 data。
 * onRequest 调用（每步 LLM 请求前）——投影的回合窗口已把老图换成占位，这里只补窗口内残存的引用块。
 * 回填不到（理论不可达：append/迁移同事务写 blobs）防御性换成占位文本，不把半截图发给模型。
 * 纯拷贝变换：不修改入参消息对象（日志事件是共享引用）。
 */
export function hydrateImageRefs(
  db: DatabaseSync,
  messages: Message[],
  cache?: Map<string, { mediaType: string; dataBase64: string }>,
): Message[] {
  const refs = new Set<string>();
  for (const message of messages) {
    if (message.role === "assistant") continue;
    for (const block of message.content) {
      if (block.type === "image" && block.blobRef !== undefined && block.data === undefined) refs.add(block.blobRef);
    }
  }
  if (refs.size === 0) return messages;
  const missing: string[] = [];
  for (const ref of refs) {
    const hit = cache?.get(ref);
    if (hit !== undefined && cache) {
      // 真 LRU：命中刷新顺序
      cache.delete(ref);
      cache.set(ref, hit);
    } else if (hit === undefined) {
      missing.push(ref);
    }
  }
  const fetched = missing.length > 0 ? readImageBlobs(db, missing) : new Map<string, { mediaType: string; dataBase64: string }>();
  if (cache) {
    const MAX_BLOB_CACHE_CHARS = 32 * 1024 * 1024;
    for (const [ref, blob] of fetched) {
      cache.delete(ref);
      cache.set(ref, blob);
    }
    let totalChars = 0;
    for (const v of cache.values()) totalChars += v.dataBase64.length;
    while (cache.size > 32 || totalChars > MAX_BLOB_CACHE_CHARS) {
      const oldest = cache.entries().next().value;
      if (!oldest) break;
      totalChars -= oldest[1].dataBase64.length;
      cache.delete(oldest[0]);
    }
  }
  const lookup = (ref: string) => cache?.get(ref) ?? fetched.get(ref);
  return messages.map((message) => {
    if (message.role === "assistant") return message;
    if (!message.content.some((block) => block.type === "image" && block.blobRef !== undefined && block.data === undefined)) return message;
    return {
      ...message,
      content: message.content.map((block) => {
        if (block.type !== "image" || block.blobRef === undefined || block.data !== undefined) return block;
        const hit = lookup(block.blobRef);
        if (hit === undefined) return { type: "text" as const, text: "[图片加载失败]" };
        return { type: "image" as const, mediaType: block.mediaType, data: hit.dataBase64 };
      }) as ContentBlock[],
    };
  });
}

export interface ConversationDeps {
  env: PlatformEnv;
  /** 会话日志缝：key = 聊天 cid；生产 = SqliteSessionLog，测试可注入内存实现 */
  sessionLog(key: string): Promise<SessionLog>;
  ledgerFor(uid: string): Promise<Ledger>;
  /** providerId 缺省/null = 跟随用户全局激活模型 */
  modelConfigFor(uid: string, providerId?: string | null): Promise<ModelConfig | null>;
  /** 测试注 mock；生产 = openai-compat + 主密钥解 keyEnc（providerId 非空时现读该供应商行）。
   *  sessionKey = 会话稳定标识（聊天 cid），OpenCode Go 等网关按它带 x-opencode-session 头 */
  adapterFactory(uid: string, providerId: string | null, config: ModelConfig, sessionKey?: string): LlmAdapter;
  now(): number;
  /** 用户档案时区（分钟，UTC+local；2026-09-29 起按会话 uid 读——浏览器上报/个人资料页可改）；缺省按服务器本地时区 */
  tzOffsetMinutes?(uid: string): number;
  agents: AgentStore;
  skills: SkillStoreLike;
  /** 技能包文件访问面（L3 捆绑文件读取；粘贴技能为空清单） */
  skillFiles: import("./skillpkg").SkillFilesIO;
  /** 技能沙箱执行面（2026-10-21 Docker 沙箱化）；缺省不装配 skill_exec（如测试/无 docker 环境） */
  skillExec?: {
    docker: DockerClient;
    /** 技能运行根目录（每次执行独立子目录） */
    runsRoot: string;
    /** 产物入库（conversation_blobs，sha256 内容寻址） */
    saveBlob: import("./skillexec").BlobWriter["save"];
  };
  mcps: McpRegistry;
  memory: MemoryStoreLike;
  /** 向量召回预查（2026-09-18）；缺省/返回 null = 语义召回不可用，注入退纯词法 */
  memoryVector?: MemoryVectorLike;
  /** 定时任务工具（create_task，D6.4 双入口之二）；缺省不装配 */
  tasks?: TaskStoreLike;
  /** 今天页自定义卡片（2026-10-12 工作台化一期）：create_widget 等四工具的存储；缺省不装配 */
  widgets?: import("./widgets").WidgetStore;
  /** 微信绑定状态源（A4，2026-10-06；2026-12-25 切企业微信插件）：create_task/update_task 设 wechat 渠道时结果回报绑定真相 */
  wechatStatus?(uid: string): { bound: boolean; state: "active" | "disabled" };
  /** 一轮对话完成（agent.whenIdle 后）的回调——记忆提取去抖登记用；缺省不触发 */
  onTurnDone?(uid: string): void;
  /** 回合超时看护阈值（毫秒，2026-11-10 Watchdog 前半）；缺省 20 分钟，生产从 OP_TURN_MAX_MS 读入 */
  turnDeadlineMs?(): number;
}

export interface TaskStoreLike {
  create(uid: string, input: Record<string, unknown>): Promise<unknown>;
}

export interface MemoryStoreLike {
  /** 条目化召回注入块（纯函数：输入=库内条目+query+向量命中） */
  recallBlockSync(uid: string, query?: string, vectorHits?: MemoryVectorHit[]): string;
}

/** 向量召回面（main 装配 memory-vector 服务；测试注入确定性实现） */
export interface MemoryVectorLike {
  /** null = 语义召回不可用（未配置/超时/失败），调用方退纯词法 */
  recallHits(uid: string, query: string, options?: { scope?: "situational" | "all"; limit?: number }): Promise<MemoryVectorHit[] | null>;
  embedNewItems?(uid: string, items: import("./memory").MemoryItem[]): Promise<void>;
}

/** 测试替身面（避免循环依赖具体类） */
export interface SkillStoreLike {
  list(uid: string): Promise<SkillMetaLike[]>;
  body(uid: string, sid: string): Promise<string>;
}
export interface SkillMetaLike {
  id: string;
  name: string;
  description: string;
  whenToUse?: string;
}

export interface ConversationEntry {
  id: string;
  title: string;
  pinned: boolean;
  createdTs: number;
  /** 场景标签（2026-10-12 工作台化一期）：可选；侧栏按场景过滤，目录从已打标会话动态长出（零预设） */
  scene?: string | null;
}

const DEFAULT_TITLE = "新对话";
const TITLE_MAX_RUNES = 24;
/** 场景标签长度上限（rune 计，中英文一致） */
const SCENE_MAX_RUNES = 32;

/** 场景标签工具（2026-10-12 工作台化一期）：作用于当前会话——侧栏按场景过滤的语境切换 */
export interface SceneToolsDeps {
  uid: string;
  cid: string;
  setScene(uid: string, cid: string, scene: string | null): Promise<unknown>;
}

export function createSceneTools(deps: SceneToolsDeps): AppTool[] {
  const setConversationScene: AppTool = {
    name: "set_conversation_scene",
    domain: "scene",
    description:
      "给当前会话设置或清除场景标签（如「装修」「读书」）——侧栏可按场景过滤，打开一个场景只见相关工作。用户明确要求归类、或会话主题与用户已说过的场景明显吻合时设置；改名、清除同样以用户的话为准，不要擅自批量改。",
    parameters: {
      type: "object",
      required: ["scene"],
      properties: {
        scene: { type: "string", description: "场景名（≤32 字）；空字符串 = 清除场景标签" },
      },
    },
    output: {
      schema: {
        type: "object",
        required: ["cid", "scene"],
        properties: { cid: { type: "string" }, scene: { type: "string" } },
      },
      render: (_args, value) => {
        const v = value as { scene: string };
        return [{ type: "text", text: v.scene === "" ? "已清除本会话的场景标签" : `已把本会话归到「${v.scene}」场景` }];
      },
    },
    async execute(args) {
      const input = (args ?? {}) as { scene?: string };
      if (typeof input.scene !== "string") throw new Error("scene 必须是字符串（清除传空字符串）");
      const normalized = input.scene.trim();
      await deps.setScene(deps.uid, deps.cid, normalized === "" ? null : normalized);
      return { cid: deps.cid, scene: normalized };
    },
    isConcurrencySafe: () => false,
  };
  return [setConversationScene];
}

const TITLE_PROMPT = `根据用户的提问生成一个简短的会话标题。
要求：
- 4-10 个词
- 只提取提问的意图，不要回答内容
- 只输出标题本身，不要任何解释或引号
- 使用与用户提问相同的语言`;

function firstRunes(text: string, n: number): string {
  return [...text.trim()].slice(0, n).join("");
}

/** 去思考块、去引号、截长（WeKnora 同款防御） */
function cleanTitle(raw: string): string {
  const stripped = raw
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(/^[\s"'「『《]+/, "")
    .replace(/[\s"'」』》]+$/, "")
    .trim();
  return firstRunes(stripped, TITLE_MAX_RUNES);
}

export interface ConversationMeta {
  agentId?: string;
  /** 会话级模型绑定；缺省 = 跟随全局激活 */
  modelProviderId?: string;
  switches: { ts: number; agentId: string | null }[];
}

interface ConversationRow {
  cid: string;
  title: string;
  agent_id: string | null;
  model_provider_id: string | null;
  pinned: number;
  switches_json: string;
  created_ts: number;
  scene: string | null;
}

function rowToEntry(row: ConversationRow): ConversationEntry {
  return { id: row.cid, title: row.title, pinned: row.pinned === 1, createdTs: row.created_ts, scene: row.scene };
}

export class ConversationStore {
  private pool = new Map<string, Agent>();
  private poolLastUsed = new Map<string, number>();
  private blobCache = new Map<string, { mediaType: string; dataBase64: string }>();
  private static readonly POOL_MAX_ENTRIES = 64;
  private static readonly POOL_IDLE_TTL_MS = 15 * 60_000;
  private assembling = new Map<string, Promise<Agent>>();
  private evictGen = new Map<string, number>();
  private poolDirty = new Set<string>();
  private activeStreams = new Map<string, number>();
  /** 本回合思考开关（send() 写入、onRequest 闭包读；缺省 = 端点方言各自决定，智谱 coding 缺省关） */
  private turnThinking = new Map<string, boolean>();

  /** 回合开始跟踪（2026-11-10 超时看护）：watch key（uid:conversationId）→ 本轮连续运行的起始时钟读数；
   * status=running 置入（同一驱动的连续回合不重置——连续运行超阈同样该停），status 离开 running 清除 */
  private turnStartedAt = new Map<string, number>();
  /** 会话级 Sticky Query 粘滞缓存（2026-12-25 Phase 2）：低熵短消息/纯图延续上轮实质话题 */
  private lastStickyQuery = new Map<string, string>();

  constructor(
    private deps: ConversationDeps,
    private db: DatabaseSync,
  ) {}

  async list(uid: string): Promise<ConversationEntry[]> {
    // 置顶（定时提醒会话）在前，其余按创建时间倒序
    const rows = this.db
      .prepare("SELECT cid, title, agent_id, model_provider_id, pinned, switches_json, created_ts, scene FROM conversations WHERE uid = ? ORDER BY pinned DESC, created_ts DESC, cid")
      .all(uid) as unknown as ConversationRow[];
    return rows.map(rowToEntry);
  }

  /**
   * 定时提醒固定会话（2026-09-07）：每个伙伴一个，cid = feed:<uid>:<agentId|default>（2026-09-30 补 uid——
   * cid 是全表主键，旧格式跨用户冲突，第二个用户首次触发任务时 INSERT 被主键静默忽略后回查 undefined 崩溃）。
   * 不存在即创建（置顶 + 绑定该伙伴），存在即复用；绑定该伙伴的所有定时任务提醒都进这一个会话。
   */
  async ensureTaskFeed(uid: string, agentId: string | undefined): Promise<ConversationEntry> {
    const cid = `${TASK_FEED_CID_PREFIX}${uid}:${agentId ?? "default"}`;
    const found = this.db
      .prepare("SELECT cid, title, agent_id, model_provider_id, pinned, switches_json, created_ts, scene FROM conversations WHERE cid = ? AND uid = ?")
      .get(cid, uid) as unknown as ConversationRow | undefined;
    if (found) return rowToEntry(found);
    let title = "定时提醒";
    if (agentId !== undefined) {
      const agent = (await this.deps.agents.list(uid)).find((a) => a.id === agentId);
      title = `${agent?.name ?? "伙伴"} 的定时提醒`;
    }
    this.db
      .prepare("INSERT OR IGNORE INTO conversations (cid, uid, title, agent_id, pinned, created_ts) VALUES (?, ?, ?, ?, 1, ?)")
      .run(cid, uid, title, agentId ?? null, this.deps.now());
    const created = this.db
      .prepare("SELECT cid, title, agent_id, model_provider_id, pinned, switches_json, created_ts, scene FROM conversations WHERE cid = ? AND uid = ?")
      .get(cid, uid) as unknown as ConversationRow;
    return rowToEntry(created);
  }

  async create(uid: string, title = "新对话"): Promise<ConversationEntry> {
    const entry: ConversationEntry = { id: this.deps.env.randomUUID(), title, pinned: false, createdTs: this.deps.now() };
    this.db
      .prepare("INSERT INTO conversations (cid, uid, title, created_ts) VALUES (?, ?, ?, ?)")
      .run(entry.id, uid, entry.title, entry.createdTs);
    return entry;
  }

  /** 会话归属（2026-09-23 越权修复）：conversation_events 不带 uid，归属在 conversations 表；查无此行 = undefined */
  ownerOf(cid: string): string | undefined {
    const row = this.db.prepare("SELECT uid FROM conversations WHERE cid = ?").get(cid) as unknown as { uid: string } | undefined;
    return row?.uid;
  }

  /**
   * 读会话事件（2026-09-23 分段加载）：不带参数 = 全量升序（桌面端与既有行为一致）；
   * limit = 取最近 limit 条；before 与 limit 连用 = 取 seq < before 的最近 limit 条（向上翻页游标）。片段一律升序返回。
   */
  readEvents(cid: string, options?: { before?: number; limit?: number }): SessionEvent[] {
    const parse = (rows: { event_json: string }[]) => rows.map((row) => JSON.parse(row.event_json) as SessionEvent);
    if (options === undefined || (options.before === undefined && options.limit === undefined)) {
      const rows = this.db.prepare("SELECT event_json FROM conversation_events WHERE cid = ? ORDER BY seq").all(cid) as unknown as { event_json: string }[];
      return parse(rows);
    }
    const cap = options.limit ?? 50;
    const rows = (
      options.before === undefined
        ? this.db.prepare("SELECT event_json FROM conversation_events WHERE cid = ? ORDER BY seq DESC LIMIT ?").all(cid, cap)
        : this.db.prepare("SELECT event_json FROM conversation_events WHERE cid = ? AND seq < ? ORDER BY seq DESC LIMIT ?").all(cid, options.before, cap)
    ) as unknown as { event_json: string }[];
    return parse(rows.reverse());
  }

  async metaFor(uid: string, cid: string): Promise<ConversationMeta> {
    const row = this.db
      .prepare("SELECT cid, title, agent_id, model_provider_id, switches_json, created_ts, scene FROM conversations WHERE cid = ? AND uid = ?")
      .get(cid, uid) as unknown as ConversationRow | undefined;
    if (!row) return { switches: [] };
    return this.rowToMeta(row);
  }

  private rowToMeta(row: ConversationRow): ConversationMeta {
    let switches: ConversationMeta["switches"] = [];
    try {
      const parsed = JSON.parse(row.switches_json) as ConversationMeta["switches"];
      if (Array.isArray(parsed)) switches = parsed;
    } catch {
      // 坏行防御
    }
    return {
      ...(row.agent_id !== null ? { agentId: row.agent_id } : {}),
      ...(row.model_provider_id !== null ? { modelProviderId: row.model_provider_id } : {}),
      switches,
    };
  }

  /** 切换伙伴（D4.2）：只换 system prompt 与装配，历史不丢；切换历史供 UI 画分割线。
   * agentId = null 切回默认助手（2026-09-28 微信桥增补：会话唯一固定的场景不能靠新建绕过）。 */
  async switchAgent(uid: string, cid: string, agentId: string | null): Promise<void> {
    const agents = await this.deps.agents.list(uid);
    const target = agentId !== null ? agents.find((a) => a.id === agentId) : undefined;
    if (agentId !== null && !target) throw new Error(`agent "${agentId}" 不存在`);
    // 会话没绑模型时，伙伴默认模型决定实际模型：历史里有图而目标模型不支持图片 → 拦住切换
    // （目标 = 默认助手时按全局激活模型判）
    const meta = await this.metaFor(uid, cid);
    if (meta.modelProviderId === undefined && this.conversationHasImages(cid)) {
      const effective = target?.identity.modelProviderId ?? null;
      const config = await this.deps.modelConfigFor(uid, effective);
      if (config && !config.multimodal) {
        throw new ModelNotMultimodalError(`${target?.name ?? "默认助手"} 的默认模型不支持图片识别，这个会话里有图片`);
      }
    }
    meta.agentId = agentId ?? undefined;
    meta.switches.push({ ts: this.deps.now(), agentId });
    this.db
      .prepare("UPDATE conversations SET agent_id = ?, switches_json = ? WHERE cid = ? AND uid = ?")
      .run(agentId, JSON.stringify(meta.switches), cid, uid);
    // 切换伙伴立即弃池（运行中仅标 dirty 待 idle 后清理，防并发双写同一 cid 日志）
    this.evictKey(`${uid}:${cid}`);
  }

  /**
   * 场景标签（2026-10-12 工作台化一期）：给会话打/改/清可选场景（如「装修」「读书」）。
   * 纯展示维度，不参与装配——无需弃池。scene = null 或空白 = 清除；目录由侧栏从已打标会话动态折叠。
   */
  async setScene(uid: string, cid: string, scene: string | null): Promise<ConversationEntry> {
    const normalized = scene === null ? null : scene.trim();
    if (normalized === "") throw new Error("场景名不能为空白（清除请传 null）");
    if (normalized !== null && [...normalized].length > SCENE_MAX_RUNES) throw new Error(`场景名过长（≤${SCENE_MAX_RUNES} 字）`);
    const result = this.db.prepare("UPDATE conversations SET scene = ? WHERE cid = ? AND uid = ?").run(normalized, cid, uid);
    if (result.changes === 0) throw new Error(`conversation "${cid}" 不存在`);
    const row = this.db
      .prepare("SELECT cid, title, agent_id, model_provider_id, pinned, switches_json, created_ts, scene FROM conversations WHERE cid = ? AND uid = ?")
      .get(cid, uid) as unknown as ConversationRow;
    return rowToEntry(row);
  }

  /** 会话绑定模型（2026-09-07）：null = 跟随全局激活；切换即弃池，下一回合按新模型重新装配（日志全量在库，装配无损） */
  async switchModel(uid: string, cid: string, providerId: string | null): Promise<void> {
    const exists = this.db.prepare("SELECT 1 AS ok FROM conversations WHERE cid = ? AND uid = ?").get(cid, uid);
    if (!exists) throw new Error(`conversation "${cid}" 不存在`);
    // 历史里有图片时，切到不支持图片识别的模型会在此后的每回合失败：就地拦住并说明
    if (this.conversationHasImages(cid)) {
      const config = await this.deps.modelConfigFor(uid, providerId);
      if (config && !config.multimodal) {
        throw new ModelNotMultimodalError("这个会话里有图片，切过去的模型不支持图片识别");
      }
    }
    this.db.prepare("UPDATE conversations SET model_provider_id = ? WHERE cid = ? AND uid = ?").run(providerId, cid, uid);
    this.evictKey(`${uid}:${cid}`);
  }

  /** 会话历史里是否出现过图片（切模型/切伙伴的前置检查；SQL 先粗筛再逐条确认） */
  private conversationHasImages(cid: string): boolean {
    const rows = this.db
      .prepare("SELECT event_json FROM conversation_events WHERE cid = ? AND type = 'user/message' AND event_json LIKE '%\"image\"%'")
      .all(cid) as unknown as { event_json: string }[];
    for (const row of rows) {
      const event = JSON.parse(row.event_json) as { message?: UserMessage };
      if (Array.isArray(event.message?.content) && hasImageBlocks(event.message)) return true;
    }
    return false;
  }

  /** 统一池项弃池：作废在途 assembling；running 时延后标 dirty（force=true 时强制取消并清理） */
  private evictKey(key: string, force = false): void {
    this.evictGen.set(key, (this.evictGen.get(key) ?? 0) + 1);
    const active = this.pool.get(key);
    if (!force && active?.status === "running") {
      this.poolDirty.add(key);
      return;
    }
    if (force) active?.cancel();
    this.pool.delete(key);
    this.poolLastUsed.delete(key);
    this.poolDirty.delete(key);
    this.turnThinking.delete(key);
    this.turnStartedAt.delete(key);
    if (force) this.lastStickyQuery.delete(key);
  }

  /** 记录活跃 SSE 订阅计数，防止 LRU/TTL 淘汰正在直播的会话实例 */
  trackStream(uid: string, cid: string): () => void {
    const key = `${uid}:${cid}`;
    this.activeStreams.set(key, (this.activeStreams.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.activeStreams.get(key) ?? 1) - 1;
      if (next <= 0) this.activeStreams.delete(key);
      else this.activeStreams.set(key, next);
    };
  }

  /** 弃池该用户全部会话（技能启停/卸载或 MCP 删除后即时生效） */
  evictUserConversations(uid: string): void {
    const prefix = `${uid}:`;
    const keys = new Set<string>([...this.pool.keys(), ...this.assembling.keys()]);
    for (const key of keys) {
      if (key.startsWith(prefix)) this.evictKey(key);
    }
  }

  /** 弃池某伙伴绑定的全部会话（改伙伴默认模型后热更用：下一回合按新模型重装配） */
  evictAgentConversations(uid: string, agentId: string): void {
    const rows = this.db.prepare("SELECT cid FROM conversations WHERE uid = ? AND agent_id = ?").all(uid, agentId) as unknown as { cid: string }[];
    for (const row of rows) this.evictKey(`${uid}:${row.cid}`);
  }

  /**
   * 弃池有效模型解析为该提供方的全部会话（改提供方设置——窗口/多模态开关——后下一回合重装配）。
   * 有效模型三级链与会话装配一致：会话绑定 → 伙伴默认 → 全局激活。
   */
  evictProviderConversations(uid: string, providerId: string): void {
    const rows = this.db
      .prepare("SELECT cid, agent_id, model_provider_id FROM conversations WHERE uid = ?")
      .all(uid) as unknown as { cid: string; agent_id: string | null; model_provider_id: string | null }[];
    const agentRows = this.db.prepare("SELECT id, model_provider_id FROM agents WHERE uid = ?").all(uid) as unknown as {
      id: string;
      model_provider_id: string | null;
    }[];
    const agentProvider = new Map(agentRows.map((row) => [row.id, row.model_provider_id]));
    const global = this.db.prepare("SELECT provider_id FROM model_active WHERE uid = ?").get(uid) as
      | { provider_id: string }
      | undefined;
    for (const row of rows) {
      const effective = row.model_provider_id ?? (row.agent_id ? (agentProvider.get(row.agent_id) ?? null) : null) ?? global?.provider_id ?? null;
      if (effective === providerId) this.evictKey(`${uid}:${row.cid}`);
    }
  }

  /** 删除会话：行 + 九事件一并删（含任务无涉），弃池；不可恢复 */
  async remove(uid: string, cid: string): Promise<void> {
    const result = this.db.prepare("DELETE FROM conversations WHERE cid = ? AND uid = ?").run(cid, uid);
    if (result.changes === 0) throw new Error(`conversation "${cid}" 不存在`);
    this.db.prepare("DELETE FROM conversation_events WHERE cid = ?").run(cid);
    this.evictKey(`${uid}:${cid}`, true);
  }

  /**
   * 自动命名（WeKnora 同款策略）：只处理默认标题的会话；取第一条用户消息，让当前会话模型
   * 生成 4-10 词标题（只提取意图）；模型不可用/失败 → 回退为消息前 24 字截断。失败静默不抛。
   */
  async autoTitle(uid: string, cid: string): Promise<{ title: string } | null> {
    const row = this.db.prepare("SELECT title FROM conversations WHERE cid = ? AND uid = ?").get(cid, uid) as
      | { title: string }
      | undefined;
    if (!row || row.title !== DEFAULT_TITLE) return null; // 不存在 / 已有名字（含手动建会话）跳过
    const eventRows = this.db
      .prepare("SELECT event_json FROM conversation_events WHERE cid = ? AND type = 'user/message' ORDER BY seq LIMIT 1")
      .all(cid) as unknown as { event_json: string }[];
    if (eventRows.length === 0) return null; // 还没有用户消息
    let userText = "";
    try {
      const event = JSON.parse(eventRows[0]!.event_json) as { message?: UserMessage };
      userText = event.message ? flattenText(event.message) : "";
    } catch {
      return null;
    }
    if (userText.trim() === "") return null;

    const providerId = this.dbMetaSync(uid, cid).modelProviderId ?? null;
    let title = "";
    try {
      const config = await this.deps.modelConfigFor(uid, providerId);
      if (!config) throw new ModelNotConfiguredError();
      const adapter = this.deps.adapterFactory(uid, providerId, config, `title:${cid}`);
      const response = await adapter.complete({
        provider: "title",
        model: config.model,
        system: TITLE_PROMPT,
        messages: [{ role: "user", content: [{ type: "text", text: userText.slice(0, 2000) }] }],
        maxTokens: 40,
      });
      title = cleanTitle(
        response.message.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text ?? "").join(""),
      );
    } catch {
      // 模型不可用/失败：回退截断（没配 Key 也有可用标题）
    }
    if (title === "") title = firstRunes(userText, TITLE_MAX_RUNES);
    // 防竞态：仅当仍是默认标题时落库（将来手动改名不被覆盖）
    this.db
      .prepare("UPDATE conversations SET title = ? WHERE cid = ? AND uid = ? AND title = ?")
      .run(title, cid, uid, DEFAULT_TITLE);
    return { title };
  }

  /** 池化装配：同 key 恒同一 Agent 实例；LRU 上限 64 + 15min 空闲驱逐（跳过 running 与活跃 SSE 订阅会话） */
  private async pooled(key: string, assemble: () => Promise<Agent>): Promise<Agent> {
    const now = this.deps.now();
    // 先清幽灵键并执行空闲驱逐（跳过运行中及有活跃订阅的会话）
    for (const [k, last] of this.poolLastUsed) {
      if (!this.pool.has(k)) {
        this.poolLastUsed.delete(k);
        continue;
      }
      if (k === key || now - last <= ConversationStore.POOL_IDLE_TTL_MS) continue;
      if (this.pool.get(k)?.status !== "running" && (this.activeStreams.get(k) ?? 0) === 0) {
        this.evictKey(k);
      }
    }
    const cached = this.pool.get(key);
    if (cached) {
      this.poolLastUsed.set(key, now);
      return cached;
    }
    const pending = this.assembling.get(key);
    if (pending) return pending;
    const gen = this.evictGen.get(key) ?? 0;
    const creating = assemble().finally(() => {
      if (this.assembling.get(key) === creating) this.assembling.delete(key);
    });
    this.assembling.set(key, creating);
    const agent = await creating;
    // 若装配期间发生弃池（evictGen 已递增），丢弃旧绑定实例不写回 pool
    if ((this.evictGen.get(key) ?? 0) !== gen) return agent;
    this.pool.set(key, agent);
    this.poolLastUsed.set(key, now);
    while (this.pool.size > ConversationStore.POOL_MAX_ENTRIES) {
      const oldest = [...this.poolLastUsed.entries()]
        .filter(([k]) => k !== key && this.pool.has(k) && this.pool.get(k)?.status !== "running" && (this.activeStreams.get(k) ?? 0) === 0)
        .sort((a, b) => a[1] - b[1])[0];
      if (!oldest) break;
      this.evictKey(oldest[0]);
    }
    return agent;
  }

  async agent(uid: string, cid: string): Promise<Agent> {
    return this.pooled(`${uid}:${cid}`, () =>
      this.assemble(uid, cid, cid, () => this.dbMetaSync(uid, cid)),
    );
  }

  /** 池化装配用的同步 meta（聊天会话）：list/create 走异步，这里同步读单行 */
  private dbMetaSync(uid: string, cid: string): ConversationMeta {
    const row = this.db
      .prepare("SELECT cid, title, agent_id, model_provider_id, switches_json, created_ts, scene FROM conversations WHERE cid = ? AND uid = ?")
      .get(cid, uid) as unknown as ConversationRow | undefined;
    return row ? this.rowToMeta(row) : { switches: [] };
  }

  /** 模型绑定三级链：会话绑定 → 伙伴默认 → 全局激活（null = 跟随全局） */
  private effectiveProviderId(uid: string, meta: ConversationMeta): string | null {
    const agentProviderId = meta.agentId ? this.syncCurrentAgent(uid, meta).identity?.modelProviderId : undefined;
    return meta.modelProviderId ?? agentProviderId ?? null;
  }

  /** 当前伙伴的同步视图（systemPrompt 每步重取 & 账本 actor 都要同步拿） */
  private syncCurrentAgent(uid: string, meta: ConversationMeta): {
    agentId?: string;
    name: string;
    persona?: string;
    binding: AgentBinding;
    identity?: import("./agents").AgentIdentity;
  } {
    if (!meta.agentId) return { name: "助手", binding: { skills: [], mcps: [] } };
    const snapshot = this.deps.agents.snapshotSync(uid, meta.agentId);
    if (!snapshot) return { name: "助手", binding: { skills: [], mcps: [] } }; // 人设丢失 → 退默认身份
    return { agentId: meta.agentId, name: snapshot.name, persona: snapshot.persona, binding: snapshot.binding, identity: snapshot.identity };
  }

  /** 同步取绑定技能的目录层元数据 */
  private syncBoundSkills(uid: string, binding: AgentBinding): SkillMeta[] {
    const like = this.deps.skills as unknown as { listSync(uid: string, ids: string[]): SkillMeta[] };
    return like.listSync(uid, binding.skills);
  }

  private async assemble(uid: string, sessionKey: string, conversationId: string, metaOf: () => ConversationMeta): Promise<Agent> {
    const { env, now } = this.deps;
    // 模型绑定三级链：会话绑定 → 伙伴默认 → 全局激活；providerId 同时交给
    // adapterFactory（每回合现读该供应商行，改 Key 即时生效）
    const providerId = this.effectiveProviderId(uid, metaOf());
    const config = await this.deps.modelConfigFor(uid, providerId);
    if (!config) throw new ModelNotConfiguredError();
    const sessionLog = await this.deps.sessionLog(sessionKey);
    const ledger = await this.deps.ledgerFor(uid);

    // 装配期快照绑定（工具集）；systemPrompt 每步重读（人设/记忆/目录热更）
    const meta = metaOf();
    let binding: AgentBinding = { skills: [], mcps: [] };
    if (meta.agentId) {
      const agents = await this.deps.agents.list(uid);
      binding = agents.find((a) => a.id === meta.agentId)?.binding ?? binding;
    }

    const ledgerTools = createLedgerTools({
      ledger,
      now,
      // 工具层视图口径与 persona/任务同源（2026-09-29）：用户档案时区，缺省服务器本机
      tzOffsetMinutes: () => this.deps.tzOffsetMinutes?.(uid) ?? -new Date().getTimezoneOffset(),
      actor: () => {
        const agentNow = this.syncCurrentAgent(uid, metaOf());
        return { conversationId, agentName: agentNow.name };
      },
    }).filter((tool) => !binding.tools || binding.tools.length === 0 || binding.tools.includes(tool.name));
    // 能力绑定的工具开关对场景/卡片工具同样生效（写类工具可被伙伴白名单关掉）
    const allowByBinding = (tool: ToolDefinition) => !binding.tools || binding.tools.length === 0 || binding.tools.includes(tool.name);

    const tools: AppTool[] = [...ledgerTools];
    if (binding.skills.length > 0) {
      // 绑定才可用（2026-10-21 绑定裁决）：工具面按装配期绑定集收口——目录层、钉住、load/read 同一口径
      const allowedSkillIds = new Set(binding.skills);
      tools.push(createLoadSkillTool({ store: this.deps.skills as unknown as import("./skills").SkillStore, uid, files: this.deps.skillFiles, allowedSkillIds }));
      tools.push(
        createReadSkillFileTool({ store: this.deps.skills as unknown as import("./skills").SkillStore, uid, files: this.deps.skillFiles, allowedSkillIds }),
      );
      // 沙箱执行面（2026-10-21 Docker 沙箱化）：绑定技能里有已装镜像的才暴露 skill_exec
      if (this.deps.skillExec !== undefined) {
        const withImage = this.syncBoundSkills(uid, binding).filter((meta) => meta.imageTag !== undefined);
        if (withImage.length > 0) {
          tools.push(
            createSkillExecTool({
              docker: this.deps.skillExec.docker,
              store: this.deps.skills as unknown as import("./skills").SkillStore,
              blobs: { save: this.deps.skillExec.saveBlob },
              uid,
              runsRoot: this.deps.skillExec.runsRoot,
              randomUUID: () => env.randomUUID(),
              allowedSkillIds,
            }),
          );
        }
      }
    }
    const memoryStore = this.deps.memory as unknown as import("./memory").MemoryStore;
    tools.push(createSavePreferenceTool({ store: memoryStore, uid, now }));
    tools.push(
      createManageMemoryTool({
        store: memoryStore,
        uid,
        now,
        ...(this.deps.memoryVector?.embedNewItems ? { embedNewItems: (vUid, items) => this.deps.memoryVector!.embedNewItems!(vUid, items) } : {}),
      }),
    );
    tools.push(
      createSearchMemoryTool({
        store: memoryStore,
        uid,
        ...(this.deps.memoryVector
          ? { vectorRecall: (vectorUid: string, query: string) => this.deps.memoryVector!.recallHits(vectorUid, query, { scope: "all", limit: 20 }) }
          : {}),
      }),
    );
    if (this.deps.tasks) {
      tools.push(
        ...createTaskTools({
          store: this.deps.tasks as unknown as import("./tasks").TaskStore,
          uid,
          now,
          // 触发时刻按用户钟面解释（评审 2026-09-29 #17）
          tzOffsetMinutes: this.deps.tzOffsetMinutes?.(uid) ?? -new Date().getTimezoneOffset(),
          // 微信绑定真相（A4 2026-10-06）：模型不再猜「绑没绑」
          ...(this.deps.wechatStatus ? { wechatStatus: (uidRun: string) => this.deps.wechatStatus!(uidRun) } : {}),
        }),
      );
    }
    // 场景标签工具（2026-10-12 工作台化一期）：只给非 feed 聊天会话
    if (sessionKey === conversationId && !conversationId.startsWith(TASK_FEED_CID_PREFIX)) {
      tools.push(...createSceneTools({ uid, cid: conversationId, setScene: (sceneUid, sceneCid, scene) => this.setScene(sceneUid, sceneCid, scene) }).filter(allowByBinding));
    }
    // 今天页自定义卡片工具：任务会话同权（简报任务也能推进度卡）
    if (this.deps.widgets) {
      tools.push(...createWidgetTools({ store: this.deps.widgets, uid }).filter(allowByBinding));
    }
    const usedToolNames = new Set(tools.map((t) => t.name));
    usedToolNames.add("compact");
    usedToolNames.add("read_shadow");
    for (const mcpId of binding.mcps) {
      const mcpTools = await this.deps.mcps.toolsFor(uid, mcpId);
      const safePrefix = mcpId.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 16) || "mcp";
      for (const tool of mcpTools) {
        const rawName = tool.name.replace(/[^A-Za-z0-9_-]/g, "_") || "tool";
        let finalName = usedToolNames.has(rawName) ? `${safePrefix}__${rawName}` : rawName;
        if (usedToolNames.has(finalName)) {
          let suffix = 2;
          while (usedToolNames.has(`${safePrefix}__${rawName}_${suffix}`)) suffix += 1;
          finalName = `${safePrefix}__${rawName}_${suffix}`;
        }
        usedToolNames.add(finalName);
        tools.push(finalName === tool.name ? tool : { ...tool, name: finalName });
      }
    }

    // 手动压缩工具（2026-10-19 手动压缩入口）：系统级能力不过能力白名单（与 save_preference 同列）；
    // 工具在回合内执行而压缩要求日志稳定，故只设标志，由 agent 驱动在本回合结束后的间隙执行
    let agentRef: Agent | undefined;
    tools.push({
      name: "compact",
      timeoutMs: 5_000,
      isConcurrencySafe: () => true,
      description:
        "手动压缩当前会话的上下文：把较早的对话历史摘要化。用户明确要求压缩上下文、精简历史、释放记忆窗口时调用；日常对话不要主动调用。",
      parameters: { type: "object", properties: {} },
      output: {
        schema: { type: "object", required: ["arranged"], properties: { arranged: { type: "boolean" } } },
        render: () => [{ type: "text", text: "已安排压缩：本回合结束后执行" }],
      },
      async execute() {
        agentRef?.requestCompact();
        return { arranged: true };
      },
    });
    // 压缩区间回读工具（2026-11-10 Spill 回读）：系统级，与 compact 配对——压缩摘要把原文移出可见面时
    // 标注可回读的 seq 区间，模型按需用本工具读回原文（内容直接来自会话日志，铁律 2 天然满足）
    tools.push(createReadShadowTool({ log: sessionLog }));

    // 守则段注入域集合（2026-11-13 段级注入）：从最终装配面派生（白名单过滤、条件装配之后），
    // 与发给模型的 tools 数组同源——装配期快照一次，会话内不变（前缀缓存安全）；守则段据此条件注入
    const presentDomains = new Set<string>(tools.flatMap((tool) => (tool.domain !== undefined ? [tool.domain] : [])));

    const agent = createAgent({
      env,
      sessionLog,
      adapter: this.deps.adapterFactory(uid, providerId, config, conversationId),
      model: {
        provider: "byok",
        model: config.model,
        // 上下文窗口喂给压缩器判压（0.8 阈值）；缺省 = harness 默认 64K
        ...(config.contextWindow !== undefined ? { contextWindow: config.contextWindow } : {}),
      },
      // 摘要指令按个人助理定位注入（2026-10-19 摘要指令适配）；非 feed 会话加 28K 热工作区上限（2026-12-25 Phase 1）
      compaction: {
        summaryInstruction: PERSONAL_SUMMARY_INSTRUCTION,
        ...(conversationId.startsWith(TASK_FEED_CID_PREFIX) ? {} : { workingBudgetTokens: 28_000 }),
      },
      // 定时任务会话仅投影最近 3 个回合（日志原文保留，配合预折叠今日账本快照把 316K 压至 ~3K tokens）
      ...(conversationId.startsWith(TASK_FEED_CID_PREFIX) ? { maxRecentTurns: 3 } : {}),
      systemPrompt: () => this.composePromptWithMeta(uid, conversationId, metaOf(), presentDomains),
      // 历史日期锚（2026-11-09 时效可见性）：每回合现读会话时区（与 turnContextFor 钟面同口径），
      // 投影给每条用户消息注入日期行——模型由此看得见每条历史对话发生在哪天，
      // 不再凭无时间戳的旧历史误判「今天已完成」（2026-11-09 误打卡事故根因之一）
      dateAnchorTz: () => this.deps.tzOffsetMinutes?.(uid) ?? -new Date().getTimezoneOffset(),
      // 兜底拦截：装配期这个模型不支持图片，而请求里带了图片（历史消息/切换伙伴默认模型后的重放）→
      // 就地失败并说明原因，不把图片发给不认识的端点去猜
      onRequest: (request) => {
        if (!config.multimodal && request.messages.some((message) => hasImageBlocks(message))) {
          throw new ModelNotMultimodalError();
        }
        const hydrated = hydrateImageRefs(this.db, request.messages, this.blobCache);
        const cacheKey = `op_${createHash("sha256").update(`${uid}:${conversationId}`).digest("hex").slice(0, 32)}`;
        const withKey = {
          ...(hydrated === request.messages ? request : { ...request, messages: hydrated }),
          promptCacheKey: cacheKey,
        };
        const thinking = this.turnThinking.get(`${uid}:${conversationId}`);
        return thinking === undefined ? withKey : { ...withKey, thinking };
      },
      tools,
      maxStepsPerTurn: 24,
    });
    agentRef = agent;
    // 回合开始跟踪（2026-11-10 超时看护）+ 回合结束触发记忆提取去抖（2026-12-25 修复入队瞬间抢跑，兼顾 steer）
    agent.subscribe((event) => {
      if (event.type === "turn-end") {
        this.deps.onTurnDone?.(uid);
        return;
      }
      if (event.type !== "status") return;
      const watchKey = `${uid}:${conversationId}`;
      if (event.status === "running") {
        this.turnStartedAt.set(watchKey, this.deps.now());
      } else {
        this.turnStartedAt.delete(watchKey);
        if (this.poolDirty.has(watchKey)) this.evictKey(watchKey);
      }
    });
    return agent;
  }

  /**
   * 手动压缩（HTTP 入口，2026-10-19 手动压缩入口）：要求会话空闲（AI 回复进行中明确拒绝）；
   * harness 内部错误转可读文案（区间不足 / shrink 校验失败），其余原样上抛。
   */
  async compactNow(uid: string, cid: string): Promise<void> {
    if (this.ownerOf(cid) !== uid) throw new Error(`conversation "${cid}" 不存在`);
    const agent = await this.agent(uid, cid);
    if (agent.status === "running") throw new Error("AI 正在回复，稍后再试");
    try {
      await agent.compact();
    } catch (error) {
      const message = String((error as Error).message ?? error);
      if (message.includes("nothing compressible")) throw new Error("会话还太短，暂时没有可压缩的内容");
      if (message.includes("shrink")) throw new Error("压缩失败：摘要没能小于原历史，请稍后再试");
      throw error;
    }
  }

  /** 回合上下文（2026-10-14 前缀缓存稳定化；2026-11-18 技能目录入此块）：钟面 + 模型身份行 + 技能目录 + 记忆召回块
   *  （query = 本回合触发消息文本，向量命中可选）。目录随安装/绑定变化，与钟面同属易变内容；
   *  注入块本就每回合重建，目录挤入零缓存代价——system 由此保持发版级稳定。 */
  private turnContextFor(uid: string, cid: string, query: string, vectorHits?: MemoryVectorHit[], modelLine?: string): string {
    const tz = this.deps.tzOffsetMinutes?.(uid) ?? -new Date().getTimezoneOffset();
    const binding = this.syncCurrentAgent(uid, this.dbMetaSync(uid, cid)).binding;
    const catalog = skillCatalogPrompt(this.syncBoundSkills(uid, binding));
    const memoryBlock = (this.deps.memory as unknown as { recallBlockSync(uid: string, query?: string, vectorHits?: MemoryVectorHit[]): string }).recallBlockSync(
      uid,
      query,
      vectorHits,
    );
    return [dateLine(this.deps.now(), tz), modelLine ?? "", catalog, memoryBlock].filter((part) => part !== "").join("\n\n");
  }

  /** 模型身份行（2026-10-19 模型身份可见性）：AI 被问「你是什么模型」时据此如实回答；未配置返回空串（注入省略） */
  private modelIdentityLine(config: ModelConfig | null): string {
    if (!config || config.model === "") return "";
    return config.platform ? `当前底座：${config.platform} · ${config.model}` : `当前底座：${config.model}`;
  }

  /** 任务触发回合的上下文（main.ts taskRunner 直投 followup 时携带）：
   * 钟面 + 模型身份行 + 技能目录 + 0-token 预折叠今日账本状态卡（≤900 字，常规简报 1-step 直出）+ 记忆召回 */
  async taskFeedContext(uid: string, cid: string, query: string): Promise<string> {
    const config = await this.deps.modelConfigFor(uid, this.effectiveProviderId(uid, this.dbMetaSync(uid, cid)));
    const tz = this.deps.tzOffsetMinutes?.(uid) ?? -new Date().getTimezoneOffset();
    const ledger = await this.deps.ledgerFor(uid);
    const view = todayView(ledger.readAll(), this.deps.now(), tz);
    const undone = view.plans.filter((p) => p.state !== "done");
    const doneToday = view.plans.filter((p) => p.doneToday);
    const lines = [
      `〔今日账本快照 ${view.date}〕流水 ${view.flows.length} 笔、计划 ${view.plans.length} 个（未完成 ${undone.length} 个）、连续记录 ${view.streakDays} 天`,
    ];
    if (view.top3.length > 0) {
      lines.push(`今日必做：${view.top3.map((t) => `${t.title}${t.progress ? ` ${t.progress}` : ""}(${t.planId ?? ""})`).join("；")}`);
    }
    if (undone.length > 0) {
      lines.push(`未完成：${undone.slice(0, 8).map((p) => `${p.title}(${p.planId}${p.timesPerPeriod !== undefined ? ` ${p.periodCount ?? 0}/${p.timesPerPeriod}` : `, ${p.state}`}${p.due ? `, 截止${p.due}` : ""})`).join("、")}`);
    }
    if (doneToday.length > 0) {
      lines.push(`今日完成：${doneToday.slice(0, 8).map((p) => p.title).join("、")}`);
    }
    const snapshot = [...lines.join("\n")].slice(0, 900).join("");
    const base = this.turnContextFor(uid, cid, query, undefined, this.modelIdentityLine(config));
    return [base, snapshot].filter((part) => part !== "").join("\n\n");
  }

  /** 守则段注入域集合 = 装配期快照（与 tools 面同源）；人设仍每步重读（热更） */
  private composePromptWithMeta(uid: string, cid: string, meta: ConversationMeta, presentDomains: ReadonlySet<string>): string {
    const current = this.syncCurrentAgent(uid, meta);
    return composeAssistantPrompt({
      persona: current.persona,
      ...(current.identity ? { identity: { name: current.name, description: current.identity.description, language: current.identity.language } } : {}),
      taskFeed: cid.startsWith(TASK_FEED_CID_PREFIX),
      presentDomains,
    });
  }

  /**
   * 发送一条用户消息（文本 + 附件块）：附件里的图片要求当前有效模型是多模态，否则就地拒绝（不消耗回合）。
   * 归属校验（2026-09-27 越权补齐）：会话不属于该用户时按不存在拒绝，一个字节都不写。
   * 向量预查（2026-09-18）：语义命中在回合开始前算好，随回合上下文注入（query = 本回合用户消息）；
   * 回合上下文（2026-10-14 前缀缓存稳定化）= 钟面 + 模型身份行 + 技能目录 + 记忆召回，随 user/message 事件落日志、只对本回合 wire 生效。
   */
  async send(
    uid: string,
    cid: string,
    text: string,
    attachments: ContentBlock[] = [],
    opts?: { thinking?: boolean },
  ): Promise<void> {
    if (this.ownerOf(cid) !== uid) throw new Error(`conversation "${cid}" 不存在`);
    // 模型身份行（2026-10-19 模型身份可见性）：每回合现读生效配置（与 adapter 现读同口径），随回合上下文注入；
    // 带图消息的多模态校验复用同一次读取
    const config = await this.deps.modelConfigFor(uid, this.effectiveProviderId(uid, this.dbMetaSync(uid, cid)));
    if (attachments.some((block) => block.type === "image")) {
      if (!config) throw new ModelNotConfiguredError();
      if (!config.multimodal) throw new ModelNotMultimodalError();
    }
    // 回合级思考开关：只在本条消息显式给了才注入；没给就清掉（微信桥走 send() 不带 opts → 用端点缺省）
    if (opts?.thinking === undefined) this.turnThinking.delete(`${uid}:${cid}`);
    else this.turnThinking.set(`${uid}:${cid}`, opts.thinking);
    const agent = await this.agent(uid, cid);
    const content: ContentBlock[] = [...(text !== "" ? [{ type: "text" as const, text }] : []), ...attachments];
    const rawQuery = flattenText({ role: "user", content }).trim();
    const stickyKey = `${uid}:${cid}`;
    const prevSticky = this.lastStickyQuery.get(stickyKey) ?? "";
    const isLowEntropy = [...rawQuery].length < 8;
    const query = isLowEntropy && prevSticky !== "" ? `${prevSticky} ${rawQuery}`.trim() : rawQuery;
    if (!isLowEntropy && rawQuery !== "") {
      this.lastStickyQuery.delete(stickyKey);
      this.lastStickyQuery.set(stickyKey, rawQuery.slice(0, 160));
      while (this.lastStickyQuery.size > 256) {
        const oldest = this.lastStickyQuery.keys().next().value;
        if (oldest === undefined) break;
        this.lastStickyQuery.delete(oldest);
      }
    }
    // null（未配置/超时/失败/纯图片消息）→ 本回合退 FTS5/词法召回
    const hits =
      this.deps.memoryVector && query.trim() !== ""
        ? await this.deps.memoryVector.recallHits(uid, query, { scope: "situational" })
        : null;
    agent.followup(content, this.mergeTurnContext(uid, cid, text, this.turnContextFor(uid, cid, query, hits ?? undefined, this.modelIdentityLine(config))));
  }

  /**
   * 运行中插话（2026-11-10 全双工）：消息以 steer 通道插入当前回合——回合在跑时下一条模型请求前生效（当步改向），
   * 空闲时作为下一回合开场输入（harness steer 语义）。不带回合上下文：钟面/记忆召回是回合 opener 的装配，
   * steer 是当步补充，投影口径与 harness 一致（channel=steer 落日志，铁律 2 可重建）。
   */
  async steer(uid: string, cid: string, text: string): Promise<void> {
    if (this.ownerOf(cid) !== uid) throw new Error(`conversation "${cid}" 不存在`);
    const agent = await this.agent(uid, cid);
    agent.steer(text);
  }

  /** /技能名 前缀钉住（2026-10-21 手动调用）：命中当前伙伴绑定的可用技能 → 回合上下文追加强制载入指令；
   *  compact 是保留命令（前端 /compact 压缩入口），即便有同名技能也不钉住（验收 N8）；
   *  已安装可用但未绑定的技能 → 注入提示行，让模型告知用户先绑定（绑定才可用，2026-10-21 绑定裁决） */
  private mergeTurnContext(uid: string, cid: string, text: string, context: string): string {
    const match = /^\/([^\s/]+)(?:\s[\s\S]*)?$/.exec(text.trim());
    if (match === null || match[1] === "compact") return context;
    const skillsLike = this.deps.skills as unknown as { visibleSync(uid: string): SkillMeta[] };
    const hit = skillsLike.visibleSync(uid).find((m) => m.name === match[1]);
    if (hit === undefined) return context;
    const binding = this.syncCurrentAgent(uid, this.dbMetaSync(uid, cid)).binding;
    if (!binding.skills.includes(hit.id)) {
      const hint = `〔技能提示〕用户点名了技能「${hit.name}」，但它未绑定到当前伙伴：请告知用户先在伙伴设置里绑定该技能，绑定后即可使用。`;
      return context === "" ? hint : `${context}\n\n${hint}`;
    }
    const pin = `〔技能钉住〕用户点名使用技能「${hit.name}」：回答前必须先调用 load_skill 载入「${hit.name}」，并按其正文完成用户的请求。`;
    return context === "" ? pin : `${context}\n\n${pin}`;
  }

  /**
   * 手动中止当前回合（2026-09-27 打断）：harness abort 语义——停止模型调用与工具执行，
   * 已收到的部分输出以 interrupted 消息落日志，回合以 aborted 收尾；Inbox 一并清空
   * （前端等待队列在客户端，服务端 Inbox 不承载用户排队语义）。
   */
  async stop(uid: string, cid: string): Promise<void> {
    if (this.ownerOf(cid) !== uid) throw new Error(`conversation "${cid}" 不存在`);
    const agent = await this.agent(uid, cid);
    agent.cancel();
  }

  /**
   * 回合超时看护（2026-11-10 Watchdog 前半）：Turn Budget 封步数、流空闲超时封挂起，
   * 这里封「合法开始却长时间不结束」的回合——连续运行超过阈值的会话按 abort 语义 stop
   * （已收到的部分输出保留为 interrupted 消息、Inbox 清空），返回被停会话供调用方落站内通知。
   * 阈值须大于最长工具超时（skill_exec 上限 600s），缺省 20 分钟，deps.turnDeadlineMs 可覆盖。
   */
  async sweepStuckTurns(): Promise<Array<{ uid: string; cid: string; runningMs: number }>> {
    const deadlineMs = this.deps.turnDeadlineMs?.() ?? DEFAULT_TURN_DEADLINE_MS;
    const now = this.deps.now();
    const stuck: Array<{ uid: string; cid: string; runningMs: number }> = [];
    for (const [key, startedAt] of this.turnStartedAt) {
      if (now - startedAt < deadlineMs) continue;
      const sep = key.indexOf(":");
      const uid = key.slice(0, sep);
      const cid = key.slice(sep + 1);
      try {
        await this.stop(uid, cid);
      } catch (error) {
        // 会话已被删除：清跟踪；其他原因（装配失败等）：保留跟踪，下轮 sweep 重试，不外抛（2026-11-10 审查）
        if (String((error as Error)?.message ?? error).includes("不存在")) this.turnStartedAt.delete(key);
        continue;
      }
      stuck.push({ uid, cid, runningMs: now - startedAt });
    }
    return stuck;
  }

  /** 任务触发回合不经 send()（main.ts 直投 followup）：投递前清回合思考标志，避免吃到用户在 web 端同会话留下的残留 */
  clearTurnThinking(uid: string, cid: string): void {
    this.turnThinking.delete(`${uid}:${cid}`);
  }

  /** 凝练原料：该用户全部会话的 user/assistant 文本（SQL 取代逐文件全扫） */
  collectSessionTexts(uid: string): { text: string; role: string }[] {
    const rows = this.db
      .prepare(
        "SELECT ce.event_json FROM conversation_events ce JOIN conversations c ON c.cid = ce.cid WHERE c.uid = ? AND ce.type IN ('user/message','assistant/message') ORDER BY ce.id",
      )
      .all(uid) as unknown as { event_json: string }[];
    const texts: { text: string; role: string }[] = [];
    for (const row of rows) {
      try {
        const event = JSON.parse(row.event_json) as { message?: UserMessage };
        const text = event.message ? flattenText(event.message) : "";
        if (text.trim() !== "") texts.push({ text, role: event.message?.role ?? "user" });
      } catch {
        // 坏行
      }
    }
    return texts;
  }
}
