// API 客户端：fetch（cookie 同源自动带）+ EventSource SSE。类型与服务器路由一一对应。

export interface ConversationEntry {
  id: string;
  title: string;
  createdTs: number;
}

/** 模型供应商（BYOK 多供应商列表视图；Key 永不回传，只有 hasKey） */
export interface ModelProvider {
  id: string;
  platform: string;
  baseURL: string;
  model: string;
  /** 上下文窗口 tokens；null = harness 默认 64K */
  contextWindow: number | null;
  hasKey: boolean;
  /** 提供方用途：chat=对话/提取，embedding=记忆向量（2026-09-18） */
  kind: string;
  /** 该模型是否支持图片识别（多模态）：对话里发图的前提 */
  multimodal: boolean;
}

/** 用户形象（头像图片 data URL / emoji / 色盘） */
export interface FaceLoose {
  avatar: string;
  emoji: string;
  color: string;
}

export interface ConversationEntry {
  id: string;
  title: string;
  /** 置顶（定时提醒会话） */
  pinned: boolean;
  createdTs: number;
  /** 场景标签（2026-10-12 工作台化一期）：null = 未打标；侧栏按场景过滤 */
  scene?: string | null;
}

export interface TodayPlanView {
  planId: string;
  title: string;
  scope: string;
  due?: string;
  done: boolean;
  checkinTs?: number;
  /** 确定性状态：overdue/dueToday/doing/todo/upcoming/done（旧服务端无此字段 → 用 done 兜底） */
  state?: "overdue" | "dueToday" | "doing" | "todo" | "upcoming" | "done";
  /** 当前可撤销的打卡 seq：deadline 型完成=全部存活 done 打卡；周期型今日 done=今日打卡——撤销=逐条作废（与计划页同规） */
  doneSeqs?: number[];
  /** 最近 10 条存活 done 打卡（倒序，含非今日）——撤历史卡凭据 */
  checkins?: { seq: number; at: number }[];
  /** 账本 seq：逾期「跳过」= 作废该 plan 记录 */
  seq?: number;
  /** 完成时刻（最新存活 done 打卡）——已完成视图按它倒序/过滤近 30 天 */
  doneAt?: number;
  /** 今天完成的确定性标记（评审 #14）：周期型=今日打过卡；deadline 型=最新完成打卡在今天（上周完成的里程碑 state=done 但 doneToday=false） */
  doneToday?: boolean;
  /** 习惯计划（2026-09-30）：配额与当前周期进度，成对出现——day=今日打卡次数；week/month/year=本期不同本地日数 */
  weekdays?: number[];
  timesPerPeriod?: number;
  periodCount?: number;
  /** 执行内容（2026-10-17 计划执行内容存储与AI读取）：有标记可展开；HTTP 面带全文，AI 面只标记 */
  hasDetails?: boolean;
  details?: string;
}

export interface TodayFlowView {
  seq: number;
  time: number;
  category: string;
  note?: string;
  value?: number;
  unit?: string;
}

export interface TodayView {
  date: string;
  flows: TodayFlowView[];
  plans: TodayPlanView[];
  totalByCategory: { category: string; total: number; count: number }[];
  streakDays: number;
  /** 今日必做（确定性折叠：逾期 > 今日截止 > 覆盖今天的未完成；目标层级 2026-09-30 下线后无补位终端） */
  top3: TopItemLoose[];
}

/** 今日必做条目（确定性折叠：逾期 > 今日截止 > 覆盖今天） */
export interface TopItemLoose {
  kind: "overdue" | "dueToday" | "today";
  title: string;
  planId?: string;
  due?: string;
  /** 习惯计划当前周期进度（如 "2/3"；2026-09-30 习惯化） */
  progress?: string;
  /** 有执行内容（2026-10-17 计划执行内容存储与AI读取）：AI 见标记单查全文 */
  hasDetails?: boolean;
}

/** 会话日志事件（harness 九事件）的宽松视图 */
/** 内容块宽松视图：文本 / 图片（内联 base64 或 blobRef 引用）/ 文本附件 / 工具调用。
 * 图片双形态（2026-10-17 媒体膨胀治理）：老事件内联 data；新事件只留 blobRef，
 * 前端经 GET /api/conversations/:cid/blobs/:ref 按需取图（img src 直连，同源带 cookie）。 */
export interface BlockLoose {
  type: string;
  text?: string;
  mediaType?: string;
  data?: string;
  blobRef?: string;
  name?: string;
}

/** 图片块的显示源：内联 data → data URL；引用 → blob 接口 URL（cid 归属服务端校验） */
export function imageSrcOf(cid: string, image: BlockLoose): string {
  if (image.data !== undefined) return `data:${image.mediaType ?? "image/webp"};base64,${image.data}`;
  if (image.blobRef !== undefined) return `/api/conversations/${encodeURIComponent(cid)}/blobs/${image.blobRef}`;
  return "";
}

export interface SessionEventLoose {
  type: string;
  seq?: number;
  ts?: number;
  channel?: string;
  message?: { role: string; content: BlockLoose[]; reasoning?: string; interrupted?: boolean };
  id?: string;
  name?: string;
  args?: unknown;
  isError?: boolean;
  code?: string;
  uiSummary?: string;
  content?: BlockLoose[];
  reason?: string;
  /** request/header 事件：本回合实际请求的模型 id（2026-10-19 模型身份可见性） */
  model?: string;
}

/** AgentLiveEvent 的宽松视图（SSE 载荷） */
export interface LiveEventLoose {
  type: string;
  status?: string;
  text?: string;
  message?: SessionEventLoose["message"];
  id?: string;
  name?: string;
  isError?: boolean;
  content?: BlockLoose[];
  uiSummary?: string;
  code?: string;
  reason?: string;
  error?: string;
  /** compaction 事件：压缩结果（2026-10-19 手动压缩入口，含自动压缩完成提示） */
  ok?: boolean;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  if (!res.ok) {
    let error = `HTTP ${res.status}`;
    let code: string | undefined;
    try {
      const body = (await res.json()) as { error?: string; code?: string };
      error = body.error ?? error;
      code = body.code;
    } catch {
      /* 保持状态码文案 */
    }
    throw Object.assign(new Error(error), { status: res.status, code });
  }
  return (await res.json()) as T;
}

export interface MeLoose {
  username: string;
  face: FaceLoose;
  /** 用户档案时区（分钟；缺省 = 未上报，前端静默补报） */
  tzOffsetMinutes?: number;
}

/** 一条待发附件（浏览器加工后的形态） */
export interface AttachmentInput {
  kind: "image" | "file";
  name: string;
  mediaType: string;
  /** kind=image：base64 裸数据 */
  dataBase64?: string;
  /** kind=file：正文 */
  text?: string;
}

export const api = {
  register: (username: string, password: string) =>
    request<{ uid: string; username: string }>("/api/auth/register", { method: "POST", body: JSON.stringify({ username, password }) }),
  login: (username: string, password: string) =>
    request<{ uid: string; username: string }>("/api/auth/login", { method: "POST", body: JSON.stringify({ username, password }) }),
  logout: () => request<{ ok: boolean }>("/api/auth/logout", { method: "POST" }),
  me: () => request<MeLoose>("/api/auth/me"),
  updateProfile: (patch: { avatar?: string; emoji?: string; color?: string; tzOffsetMinutes?: number }) =>
    request<MeLoose>("/api/auth/profile", { method: "PUT", body: JSON.stringify(patch) }),

  // ── 模型接入（BYOK 多供应商） ──────────────────────────
  getModels: () => request<{ activeId: string | null; providers: ModelProvider[] }>("/api/models"),
  addModel: (input: { baseURL: string; apiKey?: string; model: string; contextWindow?: number | null; platform?: string; kind?: string; multimodal?: boolean }) =>
    request<{ id: string }>("/api/models", { method: "POST", body: JSON.stringify(input) }),
  updateModel: (id: string, input: { baseURL?: string; apiKey?: string; model?: string; contextWindow?: number | null; kind?: string; multimodal?: boolean }) =>
    request<{ ok: boolean }>(`/api/models/${id}`, { method: "PUT", body: JSON.stringify(input) }),
  deleteModel: (id: string) => request<{ ok: boolean }>(`/api/models/${id}`, { method: "DELETE" }),
  activateModel: (id: string) => request<{ ok: boolean }>(`/api/models/${id}/active`, { method: "PUT" }),
  // 连接测试客户端也设兜底超时（服务端 45s 中断之外，网络层挂起时浏览器侧 60s 必出结果，页面不再干等）
  testModel: (id: string) => request<{ ok: boolean; error?: string }>(`/api/models/${id}/test`, { method: "POST", signal: AbortSignal.timeout(60_000) }),
  /** 表单草稿测试（未保存也能测）：Key 留空且 editingId 有值时，服务端沿用该行已存 Key */
  testModelDraft: (draft: { baseURL: string; model: string; apiKey?: string; kind?: string; editingId?: string | null }) =>
    request<{ ok: boolean; error?: string }>("/api/models/test", { method: "POST", body: JSON.stringify(draft), signal: AbortSignal.timeout(60_000) }),

  listConversations: () => request<ConversationEntry[]>("/api/conversations"),
  createConversation: (title?: string) =>
    request<ConversationEntry>("/api/conversations", { method: "POST", body: JSON.stringify(title ? { title } : {}) }),
  deleteConversation: (cid: string) => request<{ ok: boolean }>(`/api/conversations/${cid}`, { method: "DELETE" }),
  autoTitle: (cid: string) => request<{ ok: boolean; title?: string }>(`/api/conversations/${cid}/title`, { method: "POST" }),
  /** 手动压缩（2026-10-19）：要求会话空闲；错误带可读文案（太短 / AI 回复中） */
  compactConversation: (cid: string) => request<{ ok: boolean }>(`/api/conversations/${cid}/compact`, { method: "POST" }),
  /** 分段加载（2026-09-23）：limit = 最近 N 条；before = seq 游标（取更早一段）；都不传 = 全量 */
  conversationEvents: (cid: string, options?: { before?: number; limit?: number }): Promise<SessionEventLoose[]> => {
    const params = new URLSearchParams();
    if (options?.before !== undefined) params.set("before", String(options.before));
    if (options?.limit !== undefined) params.set("limit", String(options.limit));
    const query = params.toString();
    return request<SessionEventLoose[]>(`/api/conversations/${cid}/events${query ? `?${query}` : ""}`);
  },
  sendMessage: (cid: string, text: string, attachments: AttachmentInput[] = [], thinking?: boolean) =>
    request<{ ok: boolean }>(`/api/conversations/${cid}/messages`, {
      method: "POST",
      body: JSON.stringify({
        text,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(thinking !== undefined ? { thinking } : {}),
      }),
    }),
  /** 手动中止当前回合（2026-09-27 打断）：部分输出保留为 interrupted 消息 */
  stopConversation: (cid: string) => request<{ ok: boolean }>(`/api/conversations/${cid}/stop`, { method: "POST" }),

  today: () => request<TodayView>(`/api/today?tz=${-new Date().getTimezoneOffset()}`),
  quickFlow: (input: { category: string; note?: string; value?: number; unit?: string }) =>
    request<{ seq: number }>("/api/flows", { method: "POST", body: JSON.stringify(input) }),
  voidRecord: (seq: number) => request<{ ok: boolean }>("/api/void", { method: "POST", body: JSON.stringify({ seq }) }),
  checkin: (planId: string, done = true, date?: string) =>
    request<{ ok: boolean }>("/api/checkin", {
      method: "POST",
      body: JSON.stringify({ planId, done, ...(date !== undefined ? { date } : {}) }),
    }),

  // ── 计划（2026-09-30 目标层级下线）：UI 建计划入口随 Plans 页移除，创建走对话（agent 工具，同一账本） ──
  /** UI 修订计划（2026-09-29）：与 update_plan 工具同源（mergePlanUpdate）——追加新版本+void 旧记录，planId 稳定。
   *  details（2026-10-17 执行内容）：不传=保持、空白串=清除、非空=设置 */
  updatePlan: (planId: string, patch: { title?: string; scope?: string; due?: string; ndays?: number; details?: string; weekdays?: number[] }) =>
    request<{ ok: boolean; planId: string; title: string }>(`/api/plans/${encodeURIComponent(planId)}`, {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
};

export function openConversationStream(cid: string, onEvent: (event: LiveEventLoose) => void): () => void {
  const source = new EventSource(`/api/conversations/${cid}/stream`);
  source.onmessage = (message) => {
    try {
      onEvent(JSON.parse(message.data) as LiveEventLoose);
    } catch {
      /* 坏帧忽略 */
    }
  };
  return () => source.close();
}

// ── 批次 2：伙伴 / 技能 / MCP / 记忆 ────────────────────
export interface AgentBindingLoose {
  tools?: string[];
  skills: string[];
  mcps: string[];
}
export interface AgentIdentityLoose {
  description: string;
  emoji: string;
  color: string;
  avatar?: string;
  language: string; // ''=自动跟随 | zh | en
  modelProviderId?: string;
}
export interface AgentLoose {
  id: string;
  name: string;
  createdTs: number;
  identity: AgentIdentityLoose;
  binding: AgentBindingLoose;
  persona?: string;
}
export interface AgentCreatePayload {
  name: string;
  persona: string;
  description?: string;
  emoji?: string;
  color?: string;
  avatar?: string;
  language?: string;
  modelProviderId?: string | null;
  binding?: AgentBindingLoose;
}
export interface SkillLoose {
  id: string;
  name: string;
  description: string;
  whenToUse?: string;
  /** 安装态（2026-10-21 Docker 沙箱化）；粘贴安装缺省视为 ready */
  status?: "ready" | "installing" | "failed";
  version?: string;
  enabled?: boolean;
  imageTag?: string;
  installError?: string;
}

/** 安装进度事件（SSE install-events） */
export interface InstallProgressLoose {
  percent: number;
  phase: string;
  message?: string;
  error?: string;
}
export interface McpLoose {
  id: string;
  name: string;
  url: string;
}
export interface ConversationMetaLoose {
  agentId?: string;
  modelProviderId?: string;
  switches: { ts: number; agentId: string }[];
}

export const api2 = {
  listAgents: () => request<AgentLoose[]>("/api/agents"),
  createAgent: (payload: AgentCreatePayload) => request<AgentLoose>("/api/agents", { method: "POST", body: JSON.stringify(payload) }),
  getAgent: (id: string) => request<AgentLoose & { persona: string }>(`/api/agents/${id}`),
  updateAgentIdentity: (id: string, patch: Partial<AgentIdentityLoose & { name: string }>) =>
    request<{ name: string }>(`/api/agents/${id}/identity`, { method: "PUT", body: JSON.stringify(patch) }),
  updatePersona: (id: string, markdown: string) =>
    request<{ name: string }>(`/api/agents/${id}/persona`, { method: "PUT", body: JSON.stringify({ markdown }) }),
  updateBinding: (id: string, binding: AgentBindingLoose) =>
    request<{ ok: boolean }>(`/api/agents/${id}/binding`, { method: "PUT", body: JSON.stringify({ binding }) }),
  deleteAgent: (id: string) => request<{ ok: boolean }>(`/api/agents/${id}`, { method: "DELETE" }),

  listSkills: () => request<SkillLoose[]>("/api/skills"),
  installSkill: (content: string) => request<SkillLoose>("/api/skills", { method: "POST", body: JSON.stringify({ content }) }),
  installSkillFromUrl: (source: string) => request<{ id: string }>("/api/skills/install", { method: "POST", body: JSON.stringify({ source }) }),
  /** multipart 上传（不能走 JSON request：Content-Type 由浏览器按 FormData 生成） */
  installSkillZip: async (file: File): Promise<{ id: string }> => {
    const form = new FormData();
    form.append("file", file, file.name);
    const res = await fetch("/api/skills/install-zip", { method: "POST", body: form });
    if (!res.ok) {
      let error = `HTTP ${res.status}`;
      try {
        error = ((await res.json()) as { error?: string }).error ?? error;
      } catch {
        /* 保持状态码文案 */
      }
      throw new Error(error);
    }
    return (await res.json()) as { id: string };
  },
  retrySkillInstall: (id: string) => request<{ id: string }>(`/api/skills/${id}/retry`, { method: "POST" }),
  setSkillEnabled: (id: string, enabled: boolean) =>
    request<{ ok: boolean }>(`/api/skills/${id}/enable`, { method: "POST", body: JSON.stringify({ enabled }) }),
  skillFiles: (id: string) => request<{ files: string[] }>(`/api/skills/${id}/files`),
  skillFile: (id: string, path: string) => request<{ content: string }>(`/api/skills/${id}/file?path=${encodeURIComponent(path)}`),
  /** 安装进度 SSE；返回关闭函数 */
  openSkillInstallEvents: (id: string, onEvent: (event: InstallProgressLoose) => void): (() => void) => {
    const source = new EventSource(`/api/skills/${id}/install-events`);
    source.onmessage = (message) => {
      try {
        onEvent(JSON.parse(message.data) as InstallProgressLoose);
      } catch {
        /* 坏帧忽略 */
      }
    };
    return () => source.close();
  },
  skillBody: (id: string) => request<{ body: string }>(`/api/skills/${id}/body`),
  deleteSkill: (id: string) => request<{ ok: boolean }>(`/api/skills/${id}`, { method: "DELETE" }),

  listMcps: () => request<McpLoose[]>("/api/mcps"),
  addMcp: (name: string, url: string) => request<McpLoose>("/api/mcps", { method: "POST", body: JSON.stringify({ name, url }) }),
  deleteMcp: (id: string) => request<{ ok: boolean }>(`/api/mcps/${id}`, { method: "DELETE" }),
  mcpTools: (id: string) => request<{ tools: string[] }>(`/api/mcps/${id}/tools`, { method: "POST" }),

  getMemory: () => request<MemoryOverviewLoose>("/api/memory"),
  listMemoryItems: (query: { kind?: string; status?: string; limit?: number }) => {
    const params = new URLSearchParams();
    if (query.kind) params.set("kind", query.kind);
    if (query.status) params.set("status", query.status);
    params.set("limit", String(query.limit ?? 200));
    return request<{ items: MemoryItemLoose[] }>(`/api/memory/items?${params.toString()}`);
  },
  addMemoryItem: (payload: { kind: string; content: string; importance?: number; topic?: string }) =>
    request<{ item: MemoryItemLoose }>("/api/memory/items", { method: "POST", body: JSON.stringify(payload) }),
  clearMemoryItems: () => request<{ removed: number }>("/api/memory/items", { method: "DELETE", body: JSON.stringify({ confirm: "clear" }) }),
  editMemoryItem: (id: string, patch: { content?: string; importance?: number; topic?: string }) =>
    request<{ item: MemoryItemLoose }>(`/api/memory/items/${id}`, { method: "PUT", body: JSON.stringify(patch) }),
  removeMemoryItem: (id: string) => request<{ ok: boolean }>(`/api/memory/items/${id}`, { method: "DELETE" }),
  confirmMemoryItem: (id: string) => request<{ ok: boolean }>(`/api/memory/items/${id}/confirm`, { method: "POST" }),
  rejectMemoryItem: (id: string) => request<{ ok: boolean }>(`/api/memory/items/${id}/reject`, { method: "POST" }),
  extractMemory: () => request<{ segments: number; added: number; updated: number; deleted: number; skipped?: string }>("/api/memory/extract", { method: "POST" }),
  consolidateMemory: () =>
    request<{ reviewed: number; expired: number; demoted: number; merged: number; skipped?: string }>("/api/memory/consolidate", { method: "POST" }),
  exportMemoryUrl: () => "/api/memory/export",
  /** 数据导出（2026-09-30）：json = 全量备份（含历史与作废）；md = 按日时间线（人读） */
  exportDataUrl: (format: "json" | "md") => `/api/export/data.${format}`,

  // ── 主题计数与向量召回（2026-09-18） ──────────────────
  listMemoryTopics: () =>
    request<{ topics: MemoryTopicLoose[]; total: number; threshold: number }>("/api/memory/topics"),
  promoteMemoryTopic: (key: string) =>
    request<{ ok: boolean; topic: string }>(`/api/memory/topics/${encodeURIComponent(key)}/promote`, { method: "POST" }),
  forgetMemoryTopic: (key: string) =>
    request<{ ok: boolean }>(`/api/memory/topics/${encodeURIComponent(key)}`, { method: "DELETE" }),
  restoreMemoryTopic: (key: string) =>
    request<{ ok: boolean }>(`/api/memory/topics/${encodeURIComponent(key)}/restore`, { method: "POST" }),
  patchMemoryConfig: (patch: { interestThreshold?: number | null; embeddingProviderId?: string | null }) =>
    request<{ ok: boolean; config: MemoryConfigLoose }>("/api/memory/config", { method: "PATCH", body: JSON.stringify(patch) }),

  convMeta: (cid: string) => request<ConversationMetaLoose>(`/api/conversations/${cid}/meta`),
  setConversationModel: (cid: string, providerId: string | null) =>
    request<{ ok: boolean }>(`/api/conversations/${cid}/model`, { method: "PUT", body: JSON.stringify({ providerId }) }),
  switchAgent: (cid: string, agentId: string) =>
    request<{ ok: boolean }>(`/api/conversations/${cid}/agent`, { method: "PUT", body: JSON.stringify({ agentId }) }),
  /** 场景标签（2026-10-12 工作台化一期）：scene = null 清除 */
  setConversationScene: (cid: string, scene: string | null) =>
    request<ConversationEntry>(`/api/conversations/${cid}/scene`, { method: "PUT", body: JSON.stringify({ scene }) }),
};

// ── 今天页自定义卡片（2026-10-12 工作台化一期：note 便签 | progress 进度） ──
export interface NotePayloadLoose {
  text: string;
}
export interface ProgressPayloadLoose {
  value: number;
  target: number;
  unit?: string;
}
export interface WidgetLoose {
  id: string;
  kind: "note" | "progress";
  title: string;
  payload: NotePayloadLoose | ProgressPayloadLoose;
  sort: number;
  createdTs: number;
}

export const apiW = {
  listWidgets: () => request<WidgetLoose[]>("/api/widgets"),
  createWidget: (input: { kind: string; title: string; payload: unknown }) =>
    request<WidgetLoose>("/api/widgets", { method: "POST", body: JSON.stringify(input) }),
  updateWidget: (id: string, patch: { title?: string; payload?: unknown }) =>
    request<WidgetLoose>(`/api/widgets/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(patch) }),
  deleteWidget: (id: string) => request<{ ok: boolean }>(`/api/widgets/${encodeURIComponent(id)}`, { method: "DELETE" }),
};

// ── 批次 3：定时任务 / 通知 ──────────────────────────────
export interface TaskTriggerLoose {
  kind: "once" | "daily" | "weekly" | "monthly" | "yearly" | "interval" | "cron";
  at?: number;
  time?: string;
  days?: number[];
  day?: number;
  month?: number;
  expr?: string;
  every?: number; // interval：每 N 个单位
  unit?: "minute" | "hour" | "day" | "week" | "month" | "year";
  startTs?: number;
  endTs?: number; // 结束日当天末尾（含当天）
}
export interface TaskLoose {
  id: string;
  title: string;
  instruction: string;
  trigger: TaskTriggerLoose;
  enabled: boolean;
  agentId?: string;
  /** 通知渠道（2026-09-27）：inapp 站内（默认）| wechat 站内记录+微信机器人推送 */
  notifyChannel?: "inapp" | "wechat";
  /** 内置任务标记（2026-09-29）：daily-brief | daily-report | weekly-review——UI 带「内置」徽标 */
  builtin?: string;
  /** 内置任务指令已被用户改过（2026-09-30 任务编辑）：启动同步跳过；「恢复默认文案」可清除 */
  customized?: boolean;
  lastRunTs?: number;
  /** 最近一次运行结果（2026-09-30 失败反馈）：failed 时任务行带「上次失败」徽标，detail 为错误原因 */
  lastRun?: { ts: number; status: string; detail?: string } | null;
}
// ── 记忆三层（对齐 DeepTutor：L1 工作区镜像 / L2 模块事实 / L3 跨模块知识） ──
export interface MemoryOverviewLoose {
  counts: Record<string, number>;
  meta: { runs: number; lastExtractTs?: number; consolidatedTs?: number; scheduledTs?: number };
  config?: MemoryConfigLoose;
}
export interface MemoryConfigLoose {
  interestThreshold: number;
  embeddingProviderId: string | null;
}
/** 未晋升主题（主题计数，2026-09-18）：hits 达 threshold 自动变兴趣记忆 */
export interface MemoryTopicLoose {
  id: string;
  topic: string;
  aliases: string[];
  hits: number;
  lastSeenTs: number;
}
export interface MemoryItemLoose {
  id: string;
  kind: string;
  status: string;
  origin: string;
  topic: string;
  content: string;
  importance: number;
  sourceRef?: string;
  validFrom: number;
  invalidAt?: number;
  supersededBy?: string;
  expiresAt?: number;
  slotKey?: string;
  stateStatus?: string;
  useCount: number;
}
export interface TaskRunLoose {
  ts: number;
  status: "ran" | "skipped" | "failed";
  detail?: string;
}
export interface NotificationLoose {
  seq: number;
  ts: number;
  kind: string;
  taskId?: string;
  text: string;
  readTs?: number;
}

export const api3 = {
  listTasks: () => request<TaskLoose[]>("/api/tasks"),
  createTask: (input: { title: string; instruction: string; trigger: TaskTriggerLoose; tzOffsetMinutes?: number; agentId?: string; notifyChannel?: "inapp" | "wechat" }) =>    request<TaskLoose>("/api/tasks", { method: "POST", body: JSON.stringify({ tzOffsetMinutes: -new Date().getTimezoneOffset(), ...input }) }),
  updateTask: (id: string, patch: Partial<Pick<TaskLoose, "enabled" | "instruction" | "title" | "notifyChannel">> & { trigger?: TaskTriggerLoose; resetInstruction?: boolean }) =>
    request<TaskLoose>(`/api/tasks/${id}`, { method: "PUT", body: JSON.stringify(patch) }),
  deleteTask: (id: string) => request<{ ok: boolean }>(`/api/tasks/${id}`, { method: "DELETE" }),
  /** 内置三件套模板投影（评审 #13 单源）：与服务端 BUILTIN_TASK_DEFS 同源，提醒页模板按钮取此文案 */
  taskTemplates: () => request<{ builtin: string; title: string; instruction: string; trigger: TaskTriggerLoose; label: string }[]>("/api/tasks/templates"),
  runTask: (id: string) => request<{ ok: boolean }>(`/api/tasks/${id}/run`, { method: "POST" }),
  taskRuns: (id: string) => request<TaskRunLoose[]>(`/api/tasks/${id}/runs`),

  listNotifications: (unreadOnly = false) =>
    request<NotificationLoose[]>(`/api/notifications${unreadOnly ? "?unread=1" : ""}`),
  markAllRead: () => request<{ ok: boolean }>("/api/notifications/read", { method: "POST", body: JSON.stringify({ all: true }) }),
  markRead: (seq: number) => request<{ ok: boolean }>("/api/notifications/read", { method: "POST", body: JSON.stringify({ seq }) }),
};

// ── 批次 4：盘面 / 成长 ──────────────────────────────────
export interface CategoryStatLoose { category: string; lastTs: number; count: number; }
export interface CategoryPeriodLoose {
  period: "today" | "week" | "month" | "year";
  category: string;
  count: number;
  total: number;
  daily: { date: string; count: number; total: number }[];
  flows: TodayFlowView[];
  /** B4（2026-09-28）：上一同长周期对照（归因句数据源） */
  lastPeriod: { count: number; total: number };
}
export interface ProgressLoose {
  streakDays: number;
  completion: { done: number; total: number; rate: number };
  weekOverWeek: { category: string; thisWeek: number; lastWeek: number; deltaPct: number | null }[];
  trend14: { date: string; count: number }[];
  /** B4（2026-09-28）：基准锚点 + 行为模式 */
  bestStreak: number;
  weeklyDone8w: { weekStart: string; done: number }[];
  hourBuckets: { morning: number; afternoon: number; evening: number; night: number };
  topCategory: { category: string; count: number } | null;
  voidedFlows: number;
  insights: string[];
}

export const api4 = {
  panels: () => request<{ categories: CategoryStatLoose[]; archived: string[] }>("/api/panels"),
  categoryPanel: (name: string, period: string) =>
    request<CategoryPeriodLoose>(`/api/panels/category/${encodeURIComponent(name)}?period=${period}`),
  progress: () => request<ProgressLoose>("/api/panels/progress"),
  mergeCategory: (from: string, to: string) =>
    request<{ moved: number }>("/api/panels/merge", { method: "POST", body: JSON.stringify({ from, to }) }),
  archiveCategory: (name: string) => request<{ archived: string[] }>("/api/panels/archive", { method: "POST", body: JSON.stringify({ name }) }),
  unarchiveCategory: (name: string) => request<{ archived: string[] }>("/api/panels/unarchive", { method: "POST", body: JSON.stringify({ name }) }),
};

// ── 企业微信自建应用（微信插件）唯一微信双向通道（2026-12-25 Phase 1） ──
export interface WecomConfigView {
  configured: boolean;
  enabled: boolean;
  corpId?: string;
  agentId?: number;
  allowUser?: string;
  hasSecret: boolean;
  hasToken: boolean;
  hasAesKey: boolean;
  callbackPath: string;
  lastInboundTs?: number;
  lastPushTs?: number;
  lastPushErr?: string;
}

export interface WecomSaveInput {
  corpId: string;
  agentId: number;
  secret?: string;
  token?: string;
  encodingAesKey?: string;
  allowUser: string;
  enabled?: boolean;
}

export const apiIm = {
  getConfig: () => request<WecomConfigView>("/api/wecom/config"),
  saveConfig: (input: WecomSaveInput) =>
    request<WecomConfigView>("/api/wecom/config", { method: "PUT", body: JSON.stringify(input) }),
  deleteConfig: () => request<{ ok: boolean }>("/api/wecom/config", { method: "DELETE" }),
  testSend: () => request<{ ok: boolean }>("/api/wecom/test", { method: "POST" }),
  bindAgentState: () => request<{ agentId: string | null }>("/api/wecom/agent"),
  bindAgent: (agentId: string | null) =>
    request<{ ok: boolean }>("/api/wecom/agent", { method: "PUT", body: JSON.stringify({ agentId }) }),
};
