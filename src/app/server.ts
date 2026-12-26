// HTTP 服务器（批次 1）：node:http 零运行时依赖；JSON API + SSE 流式 + web/dist 静态托管。
// 路由见 spec §4.2；未登录一律 401 JSON；Key 永不回传（BYOK 铁律）。

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import type { DatabaseSync } from "node:sqlite";
import type { LlmAdapter, PlatformEnv } from "../harness/index";
import { createOpenAICompatAdapter } from "../harness/index";
import { appendUser, hashPassword, SessionStore, verifyPassword } from "./auth";
import { automationRecipes, builtinTaskTemplates } from "./tasks";
import {
  activeModelId,
  addModelProvider,
  listModelProviders,
  open,
  readModelConfig,
  readModelProviderConfig,
  removeModelProvider,
  seal,
  setActiveModel,
  updateModelProvider,
  type ModelConfig,
} from "./secretbox";
import type { Ledger } from "./ledger";
import { allCategoriesView, categoryView, listCategories, progressView, todayView } from "./fold";
import { buildAnalytics, buildCockpitExtras, ANALYTICS_RANGES, type AnalyticsRange } from "./analytics";
import { dayCapsule, isValidCalendarDate, listArtifacts, listJournalIndex, periodEdition } from "./journal";
import { ExperimentStore } from "./experiments";
import { globalSearch } from "./search";
import { hydrateWidgets } from "./widgets";
import { mergePlanUpdate, normalizeWeekdays, parseAt, PLAN_DETAILS_MAX_CHARS } from "./plans";
import type { PlanRecord } from "./ledger";
import { buildExportJson, buildExportMarkdown, type ExportConversation } from "./export";
import { ModelNotConfiguredError, ModelNotMultimodalError, type ConversationStore } from "./conversations";
import { parseAttachments } from "./attachments";
import { faceOf, readUserTz, updateUserFace, updateUserTz, validateTzOffsetMinutes, type UserRecord } from "./auth";
import type { AgentStore, AgentBinding } from "./agents";
import type { SkillStore } from "./skills";
import { safeRelPath } from "./skills";
import type { SkillFilesIO, } from "./skillpkg";
import { removePackageFiles } from "./skillpkg";
import type { SkillInstaller } from "./skillinstall";
import type { DockerClient } from "./skilldocker";
import Busboy from "busboy";
import type { McpRegistry } from "./mcp";
import { MEMORY_KINDS, MEMORY_STATUSES, type MemoryItem, type MemoryKind, type MemoryStatus, type MemoryStore } from "./memory";
import type { MemoryExtractor } from "./memory-extract";
import { forgetTopic, listUnpromotedTopics, promoteTopicManually, restoreTopic } from "./memory-topics";
import type { WecomBridge, WecomConfigInput } from "./wecom";
import { gatewayExtraHeaders, timeoutSignal, MODEL_TEST_TIMEOUT_MS } from "./provider-gateways";

export interface ServerDeps {
  env: PlatformEnv;
  /** SQLite 数据库（ADR 0008 领域表） */
  db: DatabaseSync;
  masterKey: Buffer;
  /** 启动时载入、注册时追加的共享用户表（键 = username） */
  users: Map<string, UserRecord>;
  /** 注册用户数上限（2026-10-01 公开自部署防滥用）：达到即拒新注册（403 引导自部署/联系作者）；缺省 = 不限制 */
  maxUsers?: number;
  /** uid 二级索引（可选；认证查询免线性扫描） */
  usersByUid?: Map<string, UserRecord>;
  sessions: SessionStore;
  conversations: ConversationStore;
  /** 惰性打开该用户账本（today/flows/void/checkin 与会话装配共用同一实例缓存，由宿主实现） */
  ledgerFor(uid: string): Promise<Ledger>;
  /** 连接测试：默认用当前配置发一次 1-token 非流式请求；测试注入 fake（零网络） */
  modelTester?(uid: string, config: ModelConfig | null): Promise<void>;
  /** 连接测试总时长（挂起端点到点中断，报「连接超时」）；缺省 45s；测试注入小值 */
  modelTestTimeoutMs?: number;
  /** embedding 连接测试（按配置直测，不落库）：已保存行与表单草稿共用；测试注入 fake（零网络） */
  embeddingConfigTester?(config: ModelConfig, timeoutMs: number): Promise<void>;
  /** 记忆提取/整理用的 adapter（读用户当前 BYOK 配置）；缺省 = 未配置（extract 返回 409）；测试注入 mock */
  adapterFor?(uid: string): Promise<{ adapter: LlmAdapter; model: string } | null>;
  /** embedding 提供方连接测试（发一次最小 embed 请求）；测试注入 fake（零网络） */
  embeddingTester?(uid: string, providerId: string): Promise<void>;
  /** 新条目即时嵌入（手动晋升 interest 用，与提取管线共用实现）；缺省 = 只写条目，等夜间回填 */
  embedNewItems?(uid: string, items: MemoryItem[]): Promise<void> | void;
  agents: AgentStore;
  skills: SkillStore;
  mcps: McpRegistry;
  memory: MemoryStore;
  /** 记忆提取管线（条目化，2026-09-10）：手动提取/整理端点与去抖调度共用 */
  memoryExtractor: MemoryExtractor;
  tasks: import("./tasks").TaskStore;
  notifications: import("./notify").NotificationStore;
  /** 手动/调度共用的任务执行体（main 装配；测试注入 mock） */
  taskRunner(uid: string, task: import("./tasks").TaskDef, run: import("./tasks").TaskRunTrigger): Promise<void>;
  /** 企业微信自建应用（微信插件）唯一微信双向通道（2026-12-25 Phase 1）；缺省 = 未装配（相关路由 404） */
  wecom?: WecomBridge;
  /** 今天页自定义卡片（2026-10-12 工作台化一期）：REST CRUD；缺省 = 未装配（相关路由 404） */
  widgets?: import("./widgets").WidgetStore;
  /** 技能安装流水线（2026-10-21 Docker 沙箱化）；缺省 = 安装相关路由 503 */
  skillInstaller?: SkillInstaller;
  /** 技能包文件访问（files/file 路由）；缺省 503 */
  skillFiles?: SkillFilesIO;
  /** 卸载清理面（镜像 + 包文件）；缺省 = 仅删行 */
  skillUninstall?: { docker: DockerClient; filesRoot: string };
  staticDir?: string;
}

const COOKIE_NAME = "op_session";
const BODY_LIMIT = 1024 * 1024;
/** 发消息允许带附件（图片 base64），单独放宽；其余端点仍守 1MB */
const MESSAGE_BODY_LIMIT = 24 * 1024 * 1024;
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

function sendJson(res: ServerResponse, status: number, body: unknown, setCookie?: string): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...(setCookie ? { "Set-Cookie": setCookie } : {}),
  });
  res.end(JSON.stringify(body));
}

function sendError(res: ServerResponse, status: number, error: string, code?: string): void {
  sendJson(res, status, code === undefined ? { error } : { error, code });
}

async function readBody(req: IncomingMessage, limit: number = BODY_LIMIT): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error("body too large");
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** ZIP 上传（multipart/form-data，busboy 解析；单文件 ≤512MiB 与包总量上限对齐） */
function readZipUpload(req: IncomingMessage): Promise<{ fileName: string; bytes: Buffer }> {
  return new Promise((resolve, reject) => {
    const bb = Busboy({ headers: req.headers, limits: { files: 1, fileSize: 512 * 1024 * 1024 } });
    let settled = false;
    bb.on("file", (_field, stream, info) => {
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("limit", () => {
        if (settled) return;
        settled = true;
        reject(new Error("ZIP 超过 512MiB 上限"));
      });
      stream.on("end", () => {
        if (settled) return;
        settled = true;
        resolve({ fileName: info.filename || "package.zip", bytes: Buffer.concat(chunks) });
      });
    });
    bb.on("error", (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    bb.on("close", () => {
      if (settled) return;
      settled = true;
      reject(new Error("multipart 里没有文件（需要 file 字段携带 .zip）"));
    });
    req.pipe(bb);
  });
}

async function readRawText(req: IncomingMessage, limit: number = BODY_LIMIT): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("request body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendPlain(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(body);
}

function cookieToken(req: IncomingMessage): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === COOKIE_NAME) return rest.join("=");
  }
  return undefined;
}

function sessionCookie(token: string): string {
  return `${COOKIE_NAME}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}`;
}

function clearCookie(): string {
  return `${COOKIE_NAME}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`;
}

/** "HH:mm" → 当地今天该时刻（与 record_flow 工具同语义） */
function parseTimeToday(input: string, now: number): number {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(input);
  if (!match) throw new Error(`invalid time "${input}"，期望 HH:mm`);
  const base = new Date(now);
  base.setHours(Number(match[1]), Number(match[2]), Number(match[3] ?? 0), 0);
  return base.getTime();
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".map": "application/json",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

/** 可 gzip 压缩的文本类扩展名（图片等二进制格式压缩无益） */
const COMPRESSIBLE_EXTS = new Set([".html", ".js", ".css", ".json", ".svg", ".map", ".txt", ".webmanifest"]);

/** 缓存策略（2026-09-23）：文件名带哈希的构建产物可长缓存；入口与清单不缓存；其余静态文件缓存 7 天 */
function cacheControlFor(pathName: string, file: string): string {
  if (pathName.startsWith("/assets/")) return "public, max-age=31536000, immutable";
  const ext = file.slice(file.lastIndexOf("."));
  if (ext === ".html" || ext === ".webmanifest") return "no-cache";
  return "public, max-age=604800";
}

const STATIC_ASSET_EXT_RE =
  /\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|json|webmanifest|txt|xml|pdf|zip)$/i;

async function serveStatic(deps: ServerDeps, req: IncomingMessage, res: ServerResponse, pathName: string): Promise<boolean> {
  if (!deps.staticDir) return false;
  const root = resolve(deps.staticDir);
  const sendFile = async (file: string, reqPath: string): Promise<boolean> => {
    const relFromRoot = relative(root, file);
    if (relFromRoot.startsWith("..") || isAbsolute(relFromRoot)) return false; // 严防同级前缀目录穿越
    try {
      const info = await stat(file);
      if (!info.isFile()) return false;
      const data = await readFile(file);
      const ext = file.slice(file.lastIndexOf("."));
      const headers: Record<string, string> = {
        "Content-Type": CONTENT_TYPES[ext] ?? "application/octet-stream",
        "Cache-Control": cacheControlFor(reqPath, file),
      };
      // 文本类资源按 Accept-Encoding 协商 gzip（构建产物 400KB+，手机流量与首屏都受益）
      const compressible = COMPRESSIBLE_EXTS.has(ext);
      if (compressible) headers["Vary"] = "Accept-Encoding";
      if (compressible && /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""))) {
        headers["Content-Encoding"] = "gzip";
        res.writeHead(200, headers);
        res.end(gzipSync(data));
      } else {
        res.writeHead(200, headers);
        res.end(data);
      }
      return true;
    } catch {
      return false;
    }
  };
  const rel = pathName === "/" ? "index.html" : pathName.slice(1);
  if (await sendFile(resolve(root, rel), pathName)) return true;
  // SPA History Fallback（2026-12-26 P0）：拦截 /assets/* 与常见静态扩展名（含带尾斜杠），其余前端路由（含带点号动态段）回退 index.html
  const trimmed = pathName.replace(/\/+$/, "");
  if (trimmed === "/assets" || trimmed.startsWith("/assets/") || STATIC_ASSET_EXT_RE.test(trimmed)) return false;
  return sendFile(resolve(root, "index.html"), "/index.html");
}

async function defaultModelTester(deps: ServerDeps, uid: string, config: ModelConfig | null): Promise<void> {
  if (!config) throw new Error("not_configured");
  const adapter = createOpenAICompatAdapter(deps.env, {
    baseURL: config.baseURL,
    apiKey: config.keyEnc ? open(deps.masterKey, config.keyEnc) : "",
    stream: false,
    extraHeaders: gatewayExtraHeaders(config.baseURL, `openprism:test:${uid}`),
  });
  // 挂起端点（连不上/黑洞/代理不放行）到点中断，别让前端干等到浏览器自己断
  const guard = timeoutSignal(deps.modelTestTimeoutMs ?? MODEL_TEST_TIMEOUT_MS);
  try {
    await adapter.complete(
      {
        provider: "byok",
        model: config.model,
        system: "",
        messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "ping" }] }],
      },
      { signal: guard.signal },
    );
  } catch (error) {
    if (guard.timedOut()) throw new Error(`连接超时（${Math.round((deps.modelTestTimeoutMs ?? MODEL_TEST_TIMEOUT_MS) / 1000)}s 无响应）`);
    throw error;
  } finally {
    guard.cleanup();
  }
}

function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
}

/** 认证限速：每 IP+用户名 60s 窗口 10 次（内存态，单进程自部署/小公网够用） */
class AuthRateLimiter {
  private hits = new Map<string, { count: number; resetAt: number }>();
  constructor(private limit = 10, private windowMs = 60_000) {}
  take(key: string, now: number): boolean {
    const entry = this.hits.get(key);
    if (!entry || now >= entry.resetAt) {
      this.hits.set(key, { count: 1, resetAt: now + this.windowMs });
      return true;
    }
    entry.count += 1;
    return entry.count <= this.limit;
  }
}

export function createAppServer(deps: ServerDeps): Server {
  const limiter = new AuthRateLimiter();
  return createServer((req, res) => {
    setSecurityHeaders(res);
    handle(deps, req, res, limiter).catch((error) => {
      if (!res.headersSent) sendError(res, 500, String((error as Error)?.message ?? error));
      else res.end();
    });
  });
}

async function handle(deps: ServerDeps, req: IncomingMessage, res: ServerResponse, limiter: AuthRateLimiter): Promise<void> {
  const url = new URL(req.url ?? "/", "http://local");
  const path = url.pathname;
  const method = req.method ?? "GET";

  if (method === "GET" && path === "/api/health") {
    return sendJson(res, 200, { ok: true });
  }

  // 企业微信官方回调（无需登录态，由每用户专属 token + EncodingAESKey 验签解密把关；对外统一模糊 403 防 UID 枚举）
  const wecomCbMatch = /^\/api\/wecom\/callback\/([^/]+)$/.exec(path);
  if (wecomCbMatch) {
    if (!deps.wecom) return sendError(res, 404, "wecom bridge not configured");
    let targetUid: string;
    try {
      targetUid = decodeURIComponent(wecomCbMatch[1]!);
    } catch {
      return sendPlain(res, 400, "invalid callback path");
    }
    if (method === "GET") {
      try {
        return sendPlain(res, 200, deps.wecom.verifyUrl(targetUid, url.searchParams));
      } catch (error) {
        console.error("[wecom] 回调 URL 校验失败:", String((error as Error).message).slice(0, 200));
        return sendPlain(res, 403, "forbidden");
      }
    }
    if (method === "POST") {
      let rawXml: string;
      try {
        rawXml = await readRawText(req);
      } catch (error) {
        return sendPlain(res, /too large/i.test(String((error as Error).message)) ? 413 : 400, "invalid body");
      }
      try {
        await deps.wecom.handleCallback(targetUid, url.searchParams, rawXml);
        return sendPlain(res, 200, "");
      } catch (error) {
        console.error("[wecom] 回调处理拒绝:", String((error as Error).message).slice(0, 200));
        return sendPlain(res, 403, "forbidden");
      }
    }
  }

  // 静态资源（web/dist）：登录页本身无需登录；认证门只管 /api 与 /api/*；开启 staticDir 时缺失静态资源直接 404 不误落 401
  const isApi = path === "/api" || path.startsWith("/api/");
  if (method === "GET" && !isApi) {
    if (await serveStatic(deps, req, res, path)) return;
    if (deps.staticDir) return sendError(res, 404, "not found");
  }

  // ── 认证（无需登录） ───────────────────────────────────
  if (method === "POST" && path === "/api/auth/register") {
    const body = (await readBody(req)) as { username?: string; password?: string };
    const username = String(body.username ?? "").trim();
    if (!limiter.take(`${req.socket.remoteAddress ?? "?"}|${username}`, deps.env.now())) {
      return sendError(res, 429, "尝试太频繁，一分钟后再试");
    }
    const password = String(body.password ?? "");
    if (username.length < 2 || username.length > 32 || /\s/.test(username)) {
      return sendError(res, 400, "username 需要 2-32 个字符且不含空白");
    }
    if (password.length < 6) return sendError(res, 400, "password 至少 6 位");
    if (deps.users.has(username)) return sendError(res, 409, "username already taken");
    if (deps.maxUsers !== undefined && deps.users.size >= deps.maxUsers) {
      return sendError(res, 403, "注册用户已达上限，暂时无法注册新账号。如需体验：可到 GitHub 下载源码本地部署使用（https://github.com/WLH55/OpenPrism ），或联系作者为你开放注册。");
    }
    const uid = deps.env.randomUUID();
    const user: UserRecord = { uid, username, password: await hashPassword(password), createdTs: deps.env.now() };
    appendUser(deps.db, user);
    deps.users.set(username, user);
    deps.usersByUid?.set(uid, user);
    await deps.ledgerFor(uid); // 注册即开账本（空账本入缓存）
    try {
      await deps.tasks.ensureBuiltins(uid); // 内置三件套随号种入（尽力而为：失败不阻断建号，启动补种按确定性 id 自愈）
    } catch (error) {
      process.stdout.write(`[openprism] builtin seed on register failed: ${String((error as Error).message)}\n`);
    }
    const token = deps.sessions.issue(uid);
    return sendJson(res, 200, { uid, username }, sessionCookie(token));
  }

  if (method === "POST" && path === "/api/auth/login") {
    const body = (await readBody(req)) as { username?: string; password?: string };
    const usernameKey = String(body.username ?? "");
    if (!limiter.take(`${req.socket.remoteAddress ?? "?"}|${usernameKey}`, deps.env.now())) {
      return sendError(res, 429, "尝试太频繁，一分钟后再试");
    }
    const user = deps.users.get(usernameKey);
    if (!user || !(await verifyPassword(String(body.password ?? ""), user.password))) {
      return sendError(res, 401, "用户名或密码错误");
    }
    const token = deps.sessions.issue(user.uid);
    return sendJson(res, 200, { uid: user.uid, username: user.username }, sessionCookie(token));
  }

  if (method === "POST" && path === "/api/auth/logout") {
    const token = cookieToken(req);
    if (token) deps.sessions.revoke(token);
    return sendJson(res, 200, { ok: true }, clearCookie());
  }

  // ── 登录门 ─────────────────────────────────────────────
  const uid = deps.sessions.verify(cookieToken(req));
  const user = uid ? (deps.usersByUid?.get(uid) ?? [...deps.users.values()].find((u) => u.uid === uid)) : undefined;
  if (!uid || !user) return sendError(res, 401, "unauthorized");

  if (method === "GET" && path === "/api/auth/me") {
    return sendJson(res, 200, { uid, username: user.username, face: faceOf(user), ...(user.tzOffsetMinutes !== undefined ? { tzOffsetMinutes: user.tzOffsetMinutes } : {}) });
  }

  // 个人资料：形象（头像图片 / emoji / 色盘）+ 档案时区读写；用户名与口令不改。
  // tzOffsetMinutes 同时是浏览器静默上报通道（值相同幂等，前端打开网页时刷新——DST 靠下次打开覆盖）
  if (path === "/api/auth/profile" && method === "PUT") {
    const body = (await readBody(req)) as { avatar?: string; emoji?: string; color?: string; tzOffsetMinutes?: number };
    const patch: { avatar?: string; emoji?: string; color?: string } = {};
    for (const key of ["avatar", "emoji", "color"] as const) {
      if (body[key] !== undefined) patch[key] = String(body[key]);
    }
    try {
      if (body.tzOffsetMinutes !== undefined) {
        user.tzOffsetMinutes = updateUserTz(deps.db, uid, body.tzOffsetMinutes); // 校验 ±840 整数，非法 400
      }
      const face = updateUserFace(deps.db, uid, patch);
      user.avatar = face.avatar === "" ? undefined : face.avatar;
      user.emoji = face.emoji;
      user.color = face.color;
      return sendJson(res, 200, { uid, username: user.username, face, ...(user.tzOffsetMinutes !== undefined ? { tzOffsetMinutes: user.tzOffsetMinutes } : {}) });
    } catch (error) {
      return sendError(res, 400, String((error as Error).message));
    }
  }

  // ── 模型接入（BYOK 多供应商） ──────────────────────────
  /** 上下文窗口入参归一：undefined=不改/缺省、null=回默认、正整数=自定义。
   *  下限按用途分：chat 窗口参与压缩判压，需 ≥1000；embedding 窗口只作记录，任何正整数都收。 */
  const parseContextWindow = (input: unknown, kind: "chat" | "embedding"): number | null | undefined => {
    if (input === undefined) return undefined;
    if (input === null) return null;
    const n = Number(input);
    if (!Number.isInteger(n) || n < (kind === "embedding" ? 1 : 1000)) {
      throw new Error(kind === "embedding" ? "contextWindow 需为正整数（tokens）" : "contextWindow 需为 ≥1000 的整数（tokens）");
    }
    return n;
  };
  /** 多模态开关归一：undefined=不改/缺省（false）；只收布尔与其字面量 */
  const parseMultimodal = (input: unknown): boolean | undefined => {
    if (input === undefined) return undefined;
    if (typeof input === "boolean") return input;
    if (input === "true" || input === "1" || input === 1) return true;
    if (input === "false" || input === "0" || input === 0) return false;
    throw new Error("multimodal 需要布尔值");
  };
  /** 提供方用途归一：undefined=不改/缺省（chat） */
  const parseProviderKind = (input: unknown): "chat" | "embedding" | undefined => {
    if (input === undefined) return undefined;
    const s = String(input).trim();
    if (s === "" || s === "chat") return "chat";
    if (s === "embedding") return "embedding";
    throw new Error("kind 只支持 chat | embedding");
  };
  const validateBaseURL = (baseURL: string): void => {
    if (!/^https?:\/\//.test(baseURL)) throw new Error("baseURL 需以 http(s):// 开头");
  };

  if (path === "/api/models" && method === "GET") {
    return sendJson(res, 200, { activeId: activeModelId(deps.db, uid), providers: listModelProviders(deps.db, uid) });
  }
  if (path === "/api/models" && method === "POST") {
    const body = (await readBody(req)) as { baseURL?: string; apiKey?: string; model?: string; contextWindow?: unknown; platform?: string; kind?: unknown; multimodal?: unknown };
    const baseURL = String(body.baseURL ?? "").trim().replace(/\/+$/, "");
    const model = String(body.model ?? "").trim();
    try {
      validateBaseURL(baseURL);
      if (model === "") throw new Error("model 必填");
      const kind = parseProviderKind(body.kind);
      const contextWindow = parseContextWindow(body.contextWindow, kind ?? "chat");
      const multimodal = parseMultimodal(body.multimodal);
      const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
      const created = addModelProvider(deps.db, uid, {
        baseURL,
        model,
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(apiKey !== "" ? { keyEnc: seal(deps.masterKey, apiKey) } : {}),
        ...(typeof body.platform === "string" && body.platform.trim() !== "" ? { platform: body.platform.trim() } : {}),
        ...(kind !== undefined ? { kind } : {}),
        // embedding 用途不接受图片，开关只对对话模型有意义
        ...(multimodal !== undefined ? { multimodal: (kind ?? "chat") === "chat" ? multimodal : false } : {}),
      });
      return sendJson(res, 200, { id: created.id });
    } catch (error) {
      return sendError(res, 400, String((error as Error).message));
    }
  }
  // 表单草稿连接测试（2026-10-01）：填一半就能测，不落库；Key 留空且在编辑已有行时沿用已存 Key
  if (path === "/api/models/test" && method === "POST") {
    const body = (await readBody(req)) as { baseURL?: string; apiKey?: string; model?: string; kind?: unknown; editingId?: string };
    try {
      const baseURL = String(body.baseURL ?? "").trim().replace(/\/+$/, "");
      validateBaseURL(baseURL);
      const model = String(body.model ?? "").trim();
      if (model === "") throw new Error("model 必填");
      const kind = parseProviderKind(body.kind) ?? "chat";
      const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
      let keyEnc: string | undefined;
      if (apiKey !== "") keyEnc = seal(deps.masterKey, apiKey);
      else if (body.editingId) keyEnc = readModelProviderConfig(deps.db, uid, body.editingId)?.keyEnc;
      const config: ModelConfig = { baseURL, model, kind, ...(keyEnc !== undefined ? { keyEnc } : {}) };
      if (kind === "embedding") {
        if (!deps.embeddingConfigTester) return sendError(res, 409, "embedding_tester_unavailable");
        await deps.embeddingConfigTester(config, deps.modelTestTimeoutMs ?? MODEL_TEST_TIMEOUT_MS);
      } else {
        const tester = deps.modelTester ?? ((u, c) => defaultModelTester(deps, u, c));
        await tester(uid, config);
      }
      return sendJson(res, 200, { ok: true });
    } catch (error) {
      return sendJson(res, 200, { ok: false, error: String((error as Error)?.message ?? error).slice(0, 300) });
    }
  }
  const modelsMatch = /^\/api\/models\/([^/]+)(\/[^/]*)?$/.exec(path);
  if (modelsMatch) {
    const providerId = decodeURIComponent(modelsMatch[1]!);
    const sub = modelsMatch[2] ?? "";
    try {
      if (sub === "" && method === "PUT") {
        const body = (await readBody(req)) as { baseURL?: string; apiKey?: string; model?: string; contextWindow?: unknown; kind?: unknown; multimodal?: unknown };
        const patch: { baseURL?: string; model?: string; contextWindow?: number | null; keyEnc?: string; kind?: "chat" | "embedding"; multimodal?: boolean } = {};
        if (body.baseURL !== undefined) {
          const baseURL = String(body.baseURL).trim().replace(/\/+$/, "");
          validateBaseURL(baseURL);
          patch.baseURL = baseURL;
        }
        if (body.model !== undefined) {
          const model = String(body.model).trim();
          if (model === "") throw new Error("model 必填");
          patch.model = model;
        }
        const kind = parseProviderKind(body.kind);
        const existing = listModelProviders(deps.db, uid).find((p) => p.id === providerId);
        const effectiveKind = kind ?? existing?.kind ?? "chat";
        const contextWindow = parseContextWindow(body.contextWindow, effectiveKind);
        // 用途切到 chat 时，留在行里的 embedding 小窗口不满足对话压缩下限，须显式改填
        if (effectiveKind === "chat" && contextWindow === undefined && existing?.contextWindow != null && existing.contextWindow < 1000) {
          throw new Error("切换为对话用途时，上下文窗口需 ≥1000（tokens）");
        }
        if (kind !== undefined) patch.kind = kind;
        if (contextWindow !== undefined) patch.contextWindow = contextWindow;
        const multimodal = parseMultimodal(body.multimodal);
        if (multimodal !== undefined) patch.multimodal = effectiveKind === "chat" ? multimodal : false;
        const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
        if (apiKey !== "") patch.keyEnc = seal(deps.masterKey, apiKey);
        updateModelProvider(deps.db, uid, providerId, patch);
        // 该提供方的窗口/多模态开关变了：弃池受影响的会话，下一回合按新配置重装配
        deps.conversations.evictProviderConversations(uid, providerId);
        return sendJson(res, 200, { ok: true });
      }
      if (sub === "" && method === "DELETE") {
        deps.conversations.evictProviderConversations(uid, providerId); // 先弃池再删行（删后无从解析有效模型）
        removeModelProvider(deps.db, uid, providerId);
        return sendJson(res, 200, { ok: true });
      }
      if (sub === "/active" && method === "PUT") {
        setActiveModel(deps.db, uid, providerId);
        return sendJson(res, 200, { ok: true });
      }
      if (sub === "/test" && method === "POST") {
        const config = readModelProviderConfig(deps.db, uid, providerId);
        if (!config) return sendError(res, 404, `model provider "${providerId}" 不存在`);
        try {
          if (config.kind === "embedding") {
            if (!deps.embeddingTester) return sendError(res, 409, "embedding_tester_unavailable");
            await deps.embeddingTester(uid, providerId);
          } else {
            const tester = deps.modelTester ?? ((u, c) => defaultModelTester(deps, u, c));
            await tester(uid, config);
          }
          return sendJson(res, 200, { ok: true });
        } catch (error) {
          return sendJson(res, 200, { ok: false, error: String((error as Error)?.message ?? error).slice(0, 300) });
        }
      }
    } catch (error) {
      return sendError(res, 404, String((error as Error).message));
    }
  }

  // GET /api/model：激活供应商视图（兼容旧客户端；列表管理走 /api/models）
  if (path === "/api/model" && method === "GET") {
    const config = await readModelConfig(deps.db, uid);
    return sendJson(res, 200, {
      baseURL: config?.baseURL ?? "",
      model: config?.model ?? "",
      hasKey: Boolean(config?.keyEnc),
    });
  }

  // ── 会话 ───────────────────────────────────────────────
  if (path === "/api/conversations" && (method === "GET" || method === "POST")) {
    if (method === "GET") {
      const entries = await deps.conversations.list(uid); // 已按置顶在前、创建时间倒序
      return sendJson(res, 200, entries);
    }
    const body = (await readBody(req)) as { title?: string };
    const entry = await deps.conversations.create(
      uid,
      typeof body.title === "string" && body.title.trim() !== "" ? body.title.trim() : undefined,
    );
    return sendJson(res, 200, entry);
  }

  const convRootMatch = /^\/api\/conversations\/([^/]+)$/.exec(path);
  if (convRootMatch && method === "DELETE") {
    try {
      await deps.conversations.remove(uid, decodeURIComponent(convRootMatch[1]!));
      return sendJson(res, 200, { ok: true });
    } catch (error) {
      return sendError(res, 404, String((error as Error).message));
    }
  }

  const convTitleMatch = /^\/api\/conversations\/([^/]+)\/title$/.exec(path);
  if (convTitleMatch && method === "POST") {
    // 自动命名（WeKnora 同款）：仅默认标题的会话生效；失败回退首条消息截断，静默不抛
    try {
      const result = await deps.conversations.autoTitle(uid, decodeURIComponent(convTitleMatch[1]!));
      return sendJson(res, 200, result ?? { ok: false });
    } catch {
      return sendJson(res, 200, { ok: false });
    }
  }

  const convMatch = /^\/api\/conversations\/([^/]+)(\/.*)?$/.exec(path);
  if (convMatch) {
    const cid = decodeURIComponent(convMatch[1]!);
    const sub = convMatch[2] ?? "";

    if (sub === "/events" && method === "GET") {
      // 归属校验（2026-09-23 越权修复）：会话不属于当前用户时按不存在处理，事件一个字节都不回
      if (deps.conversations.ownerOf(cid) !== uid) return sendError(res, 404, "会话不存在");
      // 分段参数（2026-09-23）：limit = 最近 N 条；before = 与 limit 连用的 seq 游标（取更早一段）
      let before: number | undefined;
      let limit: number | undefined;
      if (url.searchParams.has("before")) {
        const raw = Number(url.searchParams.get("before"));
        if (!Number.isInteger(raw) || raw < 0) return sendError(res, 400, "before 需为非负整数");
        before = raw;
      }
      if (url.searchParams.has("limit")) {
        const raw = Number(url.searchParams.get("limit"));
        if (!Number.isInteger(raw) || raw < 1 || raw > 200) return sendError(res, 400, "limit 需为 1-200 的整数");
        limit = raw;
      }
      return sendJson(res, 200, deps.conversations.readEvents(cid, { before, limit }));
    }

    // 图片字节（2026-10-17 媒体膨胀治理）：事件里 image 块只留 blobRef，前端 <img> 按需来这取。
    // 归属校验同 events；ref 是 sha256 hex（内容寻址，不可枚举——不校验 ref 与该会话的关联，越权拉图需先拿到 ref 本身）
    const blobMatch = /^\/blobs\/([0-9a-f]{64})$/.exec(sub);
    if (blobMatch && method === "GET") {
      if (deps.conversations.ownerOf(cid) !== uid) return sendError(res, 404, "会话不存在");
      const row = deps.db.prepare("SELECT media_type, data FROM conversation_blobs WHERE ref = ?").get(blobMatch[1]!) as
        | { media_type: string; data: Uint8Array }
        | undefined;
      if (!row) return sendError(res, 404, "图片不存在");
      // Content-Type 白名单（评审 m4）：media_type 来自库，写路径已限定四类图片，但迁移/未来写入端失控时不让任意类型出网（全局另有 nosniff）
      const contentType = /^(image\/(png|jpeg|gif|webp))$/.test(row.media_type) ? row.media_type : "application/octet-stream";
      res.writeHead(200, { "Content-Type": contentType, "Cache-Control": "private, max-age=31536000, immutable" });
      res.end(Buffer.from(row.data));
      return;
    }

    if (sub === "/messages" && method === "POST") {
      const body = (await readBody(req, MESSAGE_BODY_LIMIT)) as { text?: unknown; attachments?: unknown; thinking?: unknown };
      const text = String(body.text ?? "").trim();
      let attachments;
      try {
        attachments = parseAttachments(body.attachments).blocks;
      } catch (error) {
        return sendError(res, 400, String((error as Error).message));
      }
      if (text === "" && attachments.length === 0) return sendError(res, 400, "text 或 attachments 必填");
      try {
        await deps.conversations.send(uid, cid, text, attachments, typeof body.thinking === "boolean" ? { thinking: body.thinking } : {});
        return sendJson(res, 202, { ok: true });
      } catch (error) {
        if (error instanceof ModelNotConfiguredError) return sendError(res, 409, "model_not_configured", "model_not_configured");
        if (error instanceof ModelNotMultimodalError) return sendError(res, 409, error.message, "model_not_multimodal");
        // 归属不符（2026-09-27 越权补齐）按不存在处理，不泄露他人会话存在性
        if (String((error as Error).message).includes("不存在")) return sendError(res, 404, "会话不存在");
        throw error;
      }
    }

    // 手动压缩（2026-10-19 手动压缩入口）：输入框 /compact 命令直达；结果错误带可读文案
    if (sub === "/compact" && method === "POST") {
      try {
        await deps.conversations.compactNow(uid, cid);
        return sendJson(res, 200, { ok: true });
      } catch (error) {
        if (error instanceof ModelNotConfiguredError) return sendError(res, 409, "model_not_configured", "model_not_configured");
        const message = String((error as Error).message ?? error);
        if (message.includes("不存在")) return sendError(res, 404, "会话不存在");
        if (message.includes("稍后再试")) return sendError(res, 409, message);
        if (message.includes("没有可压缩") || message.includes("压缩失败")) return sendError(res, 400, message);
        throw error;
      }
    }

    if (sub === "/stream" && method === "GET") {
      // 归属校验（2026-09-27 越权补齐）：非本人会话不开直播流
      if (deps.conversations.ownerOf(cid) !== uid) return sendError(res, 404, "会话不存在");
      let agent;
      try {
        agent = await deps.conversations.agent(uid, cid);
      } catch (error) {
        if (error instanceof ModelNotConfiguredError) {
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
          res.write(`data: ${JSON.stringify({ type: "error", error: "model_not_configured" })}\n\n`);
          res.end();
          return;
        }
        throw error;
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write(`data: ${JSON.stringify({ type: "status", status: agent.status })}\n\n`);
      const untrack = deps.conversations.trackStream(uid, cid);
      const unsubscribe = agent.subscribe((event) => {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      });
      const heartbeat = setInterval(() => res.write(": ping\n\n"), 25000);
      req.on("close", () => {
        untrack();
        unsubscribe();
        clearInterval(heartbeat);
      });
      return;
    }

    // 手动中止当前回合（2026-09-27 打断）：部分输出保留为 interrupted 消息
    if (sub === "/stop" && method === "POST") {
      try {
        await deps.conversations.stop(uid, cid);
        return sendJson(res, 200, { ok: true });
      } catch (error) {
        if (error instanceof ModelNotConfiguredError) return sendError(res, 409, "model_not_configured", "model_not_configured");
        return sendError(res, 404, String((error as Error).message));
      }
    }

    // 会话伙伴绑定/切换（D4.2）
    if (sub === "/meta" && method === "GET") {
      return sendJson(res, 200, await deps.conversations.metaFor(uid, cid));
    }
    if (sub === "/agent" && method === "PUT") {
      const body = (await readBody(req)) as { agentId?: string | null };
      try {
        await deps.conversations.switchAgent(uid, cid, body.agentId ?? null);
        return sendJson(res, 200, { ok: true });
      } catch (error) {
        if (error instanceof ModelNotMultimodalError) return sendError(res, 409, error.message, "model_not_multimodal");
        return sendError(res, 404, String((error as Error).message));
      }
    }
    // 会话级模型绑定（2026-09-07）：providerId = null 表示跟随全局激活
    if (sub === "/model" && method === "PUT") {
      const body = (await readBody(req)) as { providerId?: string | null };
      const providerId = body.providerId ?? null;
      if (providerId !== null && !listModelProviders(deps.db, uid).some((p) => p.id === providerId)) {
        return sendError(res, 404, `model provider "${providerId}" 不存在`);
      }
      try {
        await deps.conversations.switchModel(uid, cid, providerId);
        return sendJson(res, 200, { ok: true });
      } catch (error) {
        if (error instanceof ModelNotMultimodalError) return sendError(res, 409, error.message, "model_not_multimodal");
        return sendError(res, 404, String((error as Error).message));
      }
    }
    // 场景标签（2026-10-12 工作台化一期）：scene = null 清除；返回更新后的会话条目
    if (sub === "/scene" && method === "PUT") {
      const body = (await readBody(req)) as { scene?: string | null };
      try {
        const entry = await deps.conversations.setScene(uid, cid, body.scene === null ? null : String(body.scene ?? ""));
        return sendJson(res, 200, entry);
      } catch (error) {
        const message = String((error as Error).message);
        if (message.includes("不存在")) return sendError(res, 404, "会话不存在");
        return sendError(res, 400, message);
      }
    }
  }

  // ── 企业微信自建应用（微信插件）配置与对话伙伴路由（2026-12-25 唯一微信入口） ──
  if (path === "/api/wecom/config" && method === "GET") {
    if (!deps.wecom) return sendError(res, 404, "wecom bridge not configured");
    return sendJson(res, 200, deps.wecom.getConfig(uid));
  }
  if (path === "/api/wecom/config" && method === "PUT") {
    if (!deps.wecom) return sendError(res, 404, "wecom bridge not configured");
    const body = (await readBody(req)) as Partial<WecomConfigInput>;
    try {
      const saved = deps.wecom.saveConfig(uid, {
        corpId: String(body.corpId ?? ""),
        agentId: Number(body.agentId),
        ...(body.secret !== undefined ? { secret: String(body.secret) } : {}),
        ...(body.token !== undefined ? { token: String(body.token) } : {}),
        ...(body.encodingAesKey !== undefined ? { encodingAesKey: String(body.encodingAesKey) } : {}),
        allowUser: String(body.allowUser ?? ""),
        ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
      });
      return sendJson(res, 200, saved);
    } catch (error) {
      return sendError(res, 400, String((error as Error).message));
    }
  }
  if (path === "/api/wecom/config" && method === "DELETE") {
    if (!deps.wecom) return sendError(res, 404, "wecom bridge not configured");
    deps.wecom.deleteConfig(uid);
    return sendJson(res, 200, { ok: true });
  }
  if (path === "/api/wecom/test" && method === "POST") {
    if (!deps.wecom) return sendError(res, 404, "wecom bridge not configured");
    const outcome = await deps.wecom.testSend(uid);
    if (!outcome.delivered) return sendError(res, outcome.reason === "unbound" ? 400 : 502, outcome.message ?? outcome.reason);
    return sendJson(res, 200, { ok: true });
  }
  if (path === "/api/wecom/agent" && method === "GET") {
    if (!deps.wecom) return sendError(res, 404, "wecom bridge not configured");
    return sendJson(res, 200, { agentId: await deps.wecom.currentAgent(uid) });
  }
  if (path === "/api/wecom/agent" && method === "PUT") {
    if (!deps.wecom) return sendError(res, 404, "wecom bridge not configured");
    const body = (await readBody(req)) as { agentId?: string | null };
    try {
      await deps.wecom.switchAgent(uid, body.agentId ?? null);
      return sendJson(res, 200, { ok: true });
    } catch (error) {
      if (error instanceof ModelNotMultimodalError) return sendError(res, 409, error.message, "model_not_multimodal");
      return sendError(res, 404, String((error as Error).message));
    }
  }

  // ── 智能体（三段配置） ─────────────────────────────────
  if (path === "/api/agents" && (method === "GET" || method === "POST")) {
    if (method === "GET") return sendJson(res, 200, await deps.agents.list(uid));
    const body = (await readBody(req)) as {
      persona?: string;
      name?: string;
      binding?: AgentBinding;
      description?: string;
      emoji?: string;
      color?: string;
      avatar?: string;
      language?: string;
      modelProviderId?: string | null;
    };
    const persona = String(body.persona ?? "");
    if (persona.trim() === "") return sendError(res, 400, "persona 必填（markdown 自由书写）");
    if (body.modelProviderId && !deps.db.prepare("SELECT 1 FROM model_providers WHERE uid = ? AND id = ?").get(uid, body.modelProviderId)) {
      return sendError(res, 400, `模型 "${body.modelProviderId}" 不存在`);
    }
    try {
      const entry = await deps.agents.create(uid, {
        persona,
        ...(body.name !== undefined ? { name: String(body.name) } : {}),
        ...(body.binding ? { binding: body.binding } : {}),
        identity: {
          ...(body.description !== undefined ? { description: String(body.description) } : {}),
          ...(body.emoji !== undefined ? { emoji: String(body.emoji) } : {}),
          ...(body.color !== undefined ? { color: String(body.color) } : {}),
          ...(body.avatar !== undefined ? { avatar: String(body.avatar) } : {}),
          ...(body.language !== undefined ? { language: String(body.language) } : {}),
          ...(body.modelProviderId !== undefined ? { modelProviderId: body.modelProviderId === null ? "" : String(body.modelProviderId) } : {}),
        },
      });
      return sendJson(res, 200, entry);
    } catch (error) {
      return sendError(res, 400, String((error as Error).message));
    }
  }
  const agentMatch = /^\/api\/agents\/([^/]+)(\/[^/]*)?$/.exec(path);
  if (agentMatch) {
    const aid = decodeURIComponent(agentMatch[1]!);
    const sub = agentMatch[2] ?? "";
    const wrap = (error: unknown): void => sendError(res, 404, String((error as Error).message));
    try {
      if (sub === "" && method === "GET") {
        return sendJson(res, 200, { ...(await deps.agents.list(uid)).find((a) => a.id === aid), persona: await deps.agents.persona(uid, aid) });
      }
      if (sub === "" && method === "DELETE") {
        await deps.agents.remove(uid, aid);
        return sendJson(res, 200, { ok: true });
      }
      if (sub === "/persona" && method === "PUT") {
        const body = (await readBody(req)) as { markdown?: string };
        return sendJson(res, 200, await deps.agents.updatePersona(uid, aid, String(body.markdown ?? "")));
      }
      if (sub === "/identity" && method === "PUT") {
        const body = (await readBody(req)) as Record<string, unknown>;
        const patch: Record<string, unknown> = {};
        for (const key of ["name", "description", "emoji", "color", "avatar", "language", "modelProviderId"] as const) {
          if (body[key] !== undefined) patch[key] = body[key];
        }
        if (typeof patch.modelProviderId === "string" && patch.modelProviderId !== "") {
          const hit = deps.db.prepare("SELECT 1 FROM model_providers WHERE uid = ? AND id = ?").get(uid, patch.modelProviderId);
          if (!hit) return sendError(res, 400, `模型 "${String(patch.modelProviderId)}" 不存在`);
        }
        try {
          const entry = await deps.agents.updateIdentity(uid, aid, patch);
          // 伙伴默认模型变更 → 弃池其绑定会话（下一回合重装配）
          deps.conversations.evictAgentConversations(uid, aid);
          return sendJson(res, 200, entry);
        } catch (error) {
          const msg = String((error as Error).message);
          return sendError(res, msg.includes("不存在") ? 404 : 400, msg);
        }
      }
      if (sub === "/binding" && method === "PUT") {
        const body = (await readBody(req)) as { binding?: AgentBinding };
        const binding = body.binding;
        if (!binding || !Array.isArray(binding.skills) || !Array.isArray(binding.mcps)) {
          return sendError(res, 400, "binding 需要 skills/mcps 数组");
        }
        await deps.agents.updateBinding(uid, aid, binding);
        // 绑定驱动的工具集热更（2026-10-21 绑定裁决）：技能/MCP/工具开关都在装配期快照，改绑定后弃池重装配
        deps.conversations.evictAgentConversations(uid, aid);
        return sendJson(res, 200, { ok: true });
      }
    } catch (error) {
      return wrap(error);
    }
  }

  // ── 技能 ───────────────────────────────────────────────
  if (path === "/api/skills" && (method === "GET" || method === "POST")) {
    if (method === "GET") return sendJson(res, 200, await deps.skills.list(uid));
    const body = (await readBody(req)) as { content?: string };
    try {
      return sendJson(res, 200, await deps.skills.create(uid, String(body.content ?? "")));
    } catch (error) {
      return sendError(res, 400, String((error as Error).message));
    }
  }
  // 安装入口必须放在 /api/skills/:id 匹配之前（"install"/"install-zip" 会被当成 sid）
  if (path === "/api/skills/install" && method === "POST") {
    if (!deps.skillInstaller) return sendError(res, 503, "技能安装未配置（服务器无 Docker 环境或未装配）");
    const body = (await readBody(req)) as { source?: string };
    const source = String(body.source ?? "").trim();
    if (source === "") return sendError(res, 400, "source 不能为空");
    try {
      return sendJson(res, 202, await deps.skillInstaller.installFromUrl(uid, source));
    } catch (error) {
      return sendError(res, 400, String((error as Error).message));
    }
  }
  if (path === "/api/skills/install-zip" && method === "POST") {
    if (!deps.skillInstaller) return sendError(res, 503, "技能安装未配置（服务器无 Docker 环境或未装配）");
    try {
      const upload = await readZipUpload(req);
      return sendJson(res, 202, await deps.skillInstaller.installFromZip(uid, upload.fileName, upload.bytes));
    } catch (error) {
      return sendError(res, 400, String((error as Error).message));
    }
  }
  // 产物下载（ref 是 sha256 内容寻址；技能归属校验同会话事件口径）
  const artifactMatch = /^\/api\/skills\/([^/]+)\/artifacts\/([0-9a-f]{64})$/.exec(path);
  if (artifactMatch && method === "GET") {
    const sid = decodeURIComponent(artifactMatch[1]!);
    const has = (await deps.skills.list(uid)).some((s) => s.id === sid);
    if (!has) return sendError(res, 404, "技能不存在");
    const blob = deps.db.prepare("SELECT media_type, data FROM conversation_blobs WHERE ref = ?").get(artifactMatch[2]!) as
      | { media_type: string; data: Uint8Array }
      | undefined;
    if (!blob) return sendError(res, 404, "产物不存在");
    res.writeHead(200, {
      "Content-Type": blob.media_type,
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(artifactMatch[2]!)}`,
      "Cache-Control": "private, max-age=31536000, immutable",
    });
    res.end(Buffer.from(blob.data));
    return;
  }
  const skillMatch = /^\/api\/skills\/([^/]+)(\/[^/]*)?$/.exec(path);
  if (skillMatch) {
    const sid = decodeURIComponent(skillMatch[1]!);
    const sub = skillMatch[2] ?? "";
    try {
      if (sub === "/body" && method === "GET") return sendJson(res, 200, { body: await deps.skills.body(uid, sid) });
      if (sub === "/install-events" && method === "GET") {
        const row = (await deps.skills.list(uid)).find((s) => s.id === sid);
        if (!row) return sendError(res, 404, "技能不存在");
        if (!deps.skillInstaller) return sendError(res, 503, "技能安装未配置");
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
        const send = (data: unknown): void => {
          res.write(`data: ${JSON.stringify(data)}\n\n`);
        };
        // 服务重启后内存进度已丢：行是终态且无历史事件时合成一条再收流
        if (row.status !== "installing" && !deps.skillInstaller.hasProgress(uid, sid)) {
          send(
            row.status === "ready"
              ? { percent: 100, phase: "done", message: "已安装" }
              : { percent: 100, phase: "failed", error: row.installError ?? "安装失败" },
          );
          res.end();
          return;
        }
        for await (const progress of deps.skillInstaller.progressStream(uid, sid)) {
          send(progress);
          if (progress.phase === "done" || progress.phase === "failed") break;
        }
        res.end();
        return;
      }
      if (sub === "/retry" && method === "POST") {
        if (!deps.skillInstaller) return sendError(res, 503, "技能安装未配置");
        const row = (await deps.skills.list(uid)).find((s) => s.id === sid);
        if (!row) return sendError(res, 404, "技能不存在");
        if (row.status === "installing") return sendError(res, 409, "该技能正在安装中");
        return sendJson(res, 202, await deps.skillInstaller.retry(uid, sid));
      }
      if (sub === "/enable" && method === "POST") {
        const body = (await readBody(req)) as { enabled?: boolean };
        const has = (await deps.skills.list(uid)).some((s) => s.id === sid);
        if (!has) return sendError(res, 404, "技能不存在");
        deps.skills.setEnabled(uid, sid, body.enabled !== false);
        deps.conversations.evictUserConversations(uid);
        return sendJson(res, 200, { ok: true });
      }
      if (sub === "/files" && method === "GET") {
        if (!deps.skillFiles) return sendError(res, 503, "技能文件访问未配置");
        const has = (await deps.skills.list(uid)).some((s) => s.id === sid);
        if (!has) return sendError(res, 404, "技能不存在");
        return sendJson(res, 200, { files: deps.skillFiles.list(uid, sid) });
      }
      if (sub === "/file" && method === "GET") {
        if (!deps.skillFiles) return sendError(res, 503, "技能文件访问未配置");
        const has = (await deps.skills.list(uid)).some((s) => s.id === sid);
        if (!has) return sendError(res, 404, "技能不存在");
        let wanted: string;
        try {
          wanted = safeRelPath(new URL(req.url ?? "/", "http://localhost").searchParams.get("path") ?? "");
        } catch {
          return sendError(res, 400, "文件路径不安全");
        }
        // 成员校验（验收 B1）：必须在包文件清单内，双重防目录穿越
        if (!deps.skillFiles.list(uid, sid).includes(wanted)) {
          return sendError(res, 400, "文件不在该技能包里");
        }
        return sendJson(res, 200, { content: deps.skillFiles.read(uid, sid, wanted) });
      }
      if (sub === "" && method === "DELETE") {
        // 卸载：删行 + 尽力清理镜像与包文件
        const row = (await deps.skills.list(uid)).find((s) => s.id === sid);
        await deps.skills.remove(uid, sid);
        deps.conversations.evictUserConversations(uid);
        if (deps.skillUninstall && row) {
          if (row.imageTag) await deps.skillUninstall.docker.removeImage(row.imageTag);
          removePackageFiles(deps.skillUninstall.filesRoot, uid, sid);
        }
        return sendJson(res, 200, { ok: true });
      }
    } catch (error) {
      return sendError(res, 404, String((error as Error).message));
    }
  }

  // ── MCP ────────────────────────────────────────────────
  if (path === "/api/mcps" && (method === "GET" || method === "POST")) {
    if (method === "GET") return sendJson(res, 200, await deps.mcps.list(uid));
    const body = (await readBody(req)) as { name?: string; url?: string; headers?: Record<string, string> };
    try {
      return sendJson(res, 200, await deps.mcps.add(uid, {
        name: String(body.name ?? "").trim() || "MCP",
        url: String(body.url ?? ""),
        ...(body.headers ? { headers: body.headers } : {}),
      }));
    } catch (error) {
      return sendError(res, 400, String((error as Error).message));
    }
  }
  const mcpMatch = /^\/api\/mcps\/([^/]+)(\/[^/]*)?$/.exec(path);
  if (mcpMatch) {
    const mid = decodeURIComponent(mcpMatch[1]!);
    const sub = mcpMatch[2] ?? "";
    try {
      if (sub === "/tools" && method === "POST") {
        const tools = await deps.mcps.toolsFor(uid, mid);
        return sendJson(res, 200, { tools: tools.map((t) => t.name) });
      }
      if (sub === "" && method === "DELETE") {
        await deps.mcps.remove(uid, mid);
        deps.conversations.evictUserConversations(uid);
        return sendJson(res, 200, { ok: true });
      }
    } catch (error) {
      return sendError(res, 404, String((error as Error).message));
    }
  }

  // ── 长期记忆（条目化，2026-09-10 WeKnora 化重构） ──
  if (path === "/api/memory" && method === "GET") {
    const counts = deps.memory.countByStatus(uid);
    const meta = deps.memory.metaRow(uid);
    return sendJson(res, 200, {
      counts,
      meta,
      config: { interestThreshold: deps.memory.effectiveInterestThreshold(uid), embeddingProviderId: meta.embeddingProviderId ?? null },
    });
  }
  if (path === "/api/memory/config" && method === "PATCH") {
    const body = (await readBody(req)) as { interestThreshold?: unknown; embeddingProviderId?: unknown };
    const patch: { interestThreshold?: number | null; embeddingProviderId?: string | null } = {};
    if (body.interestThreshold !== undefined) {
      if (body.interestThreshold === null) patch.interestThreshold = null;
      else {
        const n = Number(body.interestThreshold);
        if (!Number.isInteger(n) || n < 1 || n > 20) return sendError(res, 400, "interestThreshold 需为 1–20 的整数");
        patch.interestThreshold = n;
      }
    }
    if (body.embeddingProviderId !== undefined) {
      const id = body.embeddingProviderId === null ? null : String(body.embeddingProviderId).trim();
      if (id !== null) {
        const provider = listModelProviders(deps.db, uid).find((p) => p.id === id);
        if (!provider) return sendError(res, 404, `model provider "${id}" 不存在`);
        if (provider.kind !== "embedding") return sendError(res, 400, "绑定的提供方需为 embedding 用途");
      }
      patch.embeddingProviderId = id;
    }
    deps.memory.ensureMetaRow(uid);
    deps.memory.patchMeta(uid, patch);
    const meta = deps.memory.metaRow(uid);
    return sendJson(res, 200, { ok: true, config: { interestThreshold: deps.memory.effectiveInterestThreshold(uid), embeddingProviderId: meta.embeddingProviderId ?? null } });
  }
  if (path === "/api/memory/items" && method === "GET") {
    const kindParam = url.searchParams.get("kind");
    const statusParam = url.searchParams.get("status");
    const kind = (MEMORY_KINDS as readonly string[]).includes(kindParam ?? "") ? (kindParam as MemoryKind) : undefined;
    const status = (MEMORY_STATUSES as readonly string[]).includes(statusParam ?? "") ? (statusParam as MemoryStatus) : undefined;
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? "100")) || 100);
    const offset = Math.max(0, Number(url.searchParams.get("offset") ?? "0") || 0);
    return sendJson(res, 200, { items: deps.memory.listItems(uid, { kind, status, limit, offset }) });
  }
  if (path === "/api/memory/items" && method === "POST") {
    const body = (await readBody(req)) as { kind?: string; content?: string; importance?: number; topic?: string };
    const kind = (MEMORY_KINDS as readonly string[]).includes(String(body.kind ?? "")) ? (body.kind as MemoryKind) : "fact";
    const content = String(body.content ?? "").trim();
    if (content === "") return sendError(res, 400, "content 必填");
    const result = deps.memory.insertItem(uid, {
      kind,
      content,
      ...(body.topic !== undefined ? { topic: String(body.topic) } : {}),
      ...(body.importance !== undefined ? { importance: Number(body.importance) } : {}),
      origin: "manual",
    });
    if (!result.item) return sendError(res, 400, "内容被拒绝（敏感材料或重复）");
    return sendJson(res, 200, { item: result.item });
  }
  if (path === "/api/memory/items" && method === "DELETE") {
    const body = (await readBody(req)) as { confirm?: string };
    if (body.confirm !== "clear") return sendError(res, 400, "需要 confirm:clear");
    const removed = deps.memory.clearAll(uid);
    return sendJson(res, 200, { removed });
  }
  const memoryItemMatch = /^\/api\/memory\/items\/([^/]+)(\/confirm|\/reject)?$/.exec(path);
  if (memoryItemMatch) {
    const id = memoryItemMatch[1]!;
    const suffix = memoryItemMatch[2];
    try {
      if (suffix === undefined && method === "PUT") {
        const body = (await readBody(req)) as { content?: string; importance?: number; topic?: string };
        const item = deps.memory.updateItemContent(uid, id, {
          ...(body.content !== undefined ? { content: String(body.content) } : {}),
          ...(body.importance !== undefined ? { importance: Number(body.importance) } : {}),
          ...(body.topic !== undefined ? { topic: String(body.topic) } : {}),
        });
        return sendJson(res, 200, { item });
      }
      if (suffix === undefined && method === "DELETE") {
        deps.memory.deleteItem(uid, id);
        return sendJson(res, 200, { ok: true });
      }
      if (suffix === "/confirm" && method === "POST") {
        deps.memory.confirmItem(uid, id);
        return sendJson(res, 200, { ok: true });
      }
      if (suffix === "/reject" && method === "POST") {
        deps.memory.rejectItem(uid, id);
        return sendJson(res, 200, { ok: true });
      }
    } catch (error) {
      return sendError(res, 404, String((error as Error).message));
    }
  }
  if (path === "/api/memory/extract" && method === "POST") {
    const built = deps.adapterFor ? await deps.adapterFor(uid) : null;
    if (!built) return sendError(res, 409, "model_not_configured");
    return sendJson(res, 200, await deps.memoryExtractor.extractOnce(uid, built.adapter, built.model));
  }
  if (path === "/api/memory/consolidate" && method === "POST") {
    const built = deps.adapterFor ? await deps.adapterFor(uid) : null;
    if (!built) return sendError(res, 409, "model_not_configured");
    return sendJson(res, 200, await deps.memoryExtractor.consolidate(uid, built.adapter, built.model, true));
  }
  if (path === "/api/memory/export" && method === "GET") {
    const items = deps.memory.listItems(uid, { limit: 20000 });
    const body = JSON.stringify({ exportedAt: new Date().toISOString(), items }, null, 2);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Content-Disposition": 'attachment; filename="openprism-memory.json"' });
    res.end(body);
    return;
  }

  // ── 数据导出（2026-09-30 SDD 数据导出）：随时带走——
  // JSON = readAll 全量（含作废/休眠 goal 行，机器可读）；MD = active 口径时间线 + 对话文本轮次（人读） ──
  const exportMatch = /^\/api\/export\/data\.(json|md)$/.exec(path);
  if (exportMatch && method === "GET") {
    const format = exportMatch[1]!;
    const ledger = await deps.ledgerFor(uid);
    const conversations: ExportConversation[] = (await deps.conversations.list(uid)).map((entry) => ({
      cid: entry.id,
      title: entry.title,
      scene: entry.scene,
      createdTs: entry.createdTs,
      events: deps.conversations.readEvents(entry.id), // 不带 options = 全量升序
    }));
    // 图片字节随行（2026-10-17 媒体膨胀治理，评审 M2）：事件里只留 blobRef，导出收录被引用的
    // blobs 保持「JSON 全量可审计/可重放」——MD 人读版不需要
    const referencedRefs = new Set<string>();
    for (const conversation of conversations) {
      for (const event of conversation.events) {
        if (event.type !== "user/message") continue;
        for (const block of event.message.content) {
          if (block.type === "image" && block.blobRef !== undefined) referencedRefs.add(block.blobRef);
        }
      }
    }
    const blobs =
      referencedRefs.size === 0
        ? []
        : (deps.db.prepare(`SELECT ref, media_type, data FROM conversation_blobs WHERE ref IN (${[...referencedRefs].map(() => "?").join(",")})`).all(...referencedRefs) as unknown as Array<{ ref: string; media_type: string; data: Uint8Array }>).map((row) => ({ ref: row.ref, mediaType: row.media_type, dataBase64: Buffer.from(row.data).toString("base64") }));
    const input = { exportedAt: deps.env.now(), ledger: ledger.readAll(), conversations, ...(deps.widgets ? { widgets: deps.widgets.list(uid) } : {}), blobs };
    const dateTag = new Date(input.exportedAt).toISOString().slice(0, 10).replace(/-/g, "");
    if (format === "json") {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="openprism-export-${dateTag}.json"`,
      });
      res.end(buildExportJson(input));
    } else {
      res.writeHead(200, {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": `attachment; filename="openprism-export-${dateTag}.md"`,
      });
      res.end(buildExportMarkdown({ ...input, tzOffsetMinutes: readUserTz(deps.db, uid) ?? 0 }));
    }
    return;
  }

  // ── 主题计数（2026-09-18）：未晋升主题列表 / 手动晋升 / 不再追踪 / 撤销追踪 ──
  if (path === "/api/memory/topics" && method === "GET") {
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? "100")) || 100);
    const offset = Math.max(0, Number(url.searchParams.get("offset") ?? "0") || 0);
    const topics = listUnpromotedTopics(deps.db, uid, limit, offset);
    return sendJson(res, 200, { topics, total: topics.length, threshold: deps.memory.effectiveInterestThreshold(uid) });
  }
  const memoryTopicMatch = /^\/api\/memory\/topics\/([^/]+)(\/promote|\/restore)?$/.exec(path);
  if (memoryTopicMatch) {
    const key = decodeURIComponent(memoryTopicMatch[1]!);
    const action = memoryTopicMatch[2] ?? "";
    if (action === "" && method === "DELETE") {
      forgetTopic(deps.db, uid, key, deps.env.now());
      return sendJson(res, 200, { ok: true });
    }
    if (action === "/promote" && method === "POST") {
      const stat = await promoteTopicManually({
        db: deps.db,
        now: deps.env.now,
        memory: deps.memory,
        uid,
        key,
        ...(deps.embedNewItems ? { embedNewItems: deps.embedNewItems } : {}),
      });
      if (!stat) return sendError(res, 404, `topic "${key}" 不存在或已不再追踪`);
      return sendJson(res, 200, { ok: true, topic: stat.topic });
    }
    if (action === "/restore" && method === "POST") {
      restoreTopic(deps.db, uid, key);
      return sendJson(res, 200, { ok: true });
    }
  }

  // ── 账本直写（ui 来源） ────────────────────────────────
  if (method === "GET" && path === "/api/today") {
    const tz = Number(url.searchParams.get("tz") ?? "0") || 0;
    const ledger = await deps.ledgerFor(uid);
    // includePlanDetails（2026-10-17）：HTTP 面带执行内容全文供前端展开；模型面（query_ledger what=today）只带 hasDetails 标记
    return sendJson(res, 200, todayView(ledger.readAll(), deps.env.now(), tz, { includePlanDetails: true }));
  }

  if (method === "POST" && path === "/api/flows") {
    const body = (await readBody(req)) as { category?: string; note?: string; value?: number; unit?: string; time?: string };
    const category = String(body.category ?? "").trim();
    if (category === "") return sendError(res, 400, "category 必填");
    const now = deps.env.now();
    const time = typeof body.time === "string" && body.time !== "" ? parseTimeToday(body.time, now) : now;
    const ledger = await deps.ledgerFor(uid);
    const record = await ledger.append({
      kind: "event",
      source: "ui",
      time,
      category,
      ...(body.note !== undefined ? { note: String(body.note) } : {}),
      ...(body.value !== undefined && body.value !== null ? { value: Number(body.value) } : {}),
      ...(body.unit !== undefined ? { unit: String(body.unit) } : {}),
    });
    return sendJson(res, 200, { seq: record.seq });
  }

  if (method === "POST" && path === "/api/void") {
    const body = (await readBody(req)) as { seq?: number };
    const seq = Number(body.seq);
    if (!Number.isInteger(seq)) return sendError(res, 400, "seq 必须是整数");
    const ledger = await deps.ledgerFor(uid);
    const target = ledger.readAll().find((r) => r.seq === seq);
    if (!target) return sendError(res, 404, "seq 不存在");
    // 历史 goal 行不可作废（目标层级 2026-09-30 下线）：休眠数据保持原样，审计可见
    if (target.kind === "goal") return sendError(res, 400, "goal 条目已下线（历史数据休眠保留），不可作废");
    await ledger.append({ kind: "void", source: "ui", targetSeq: seq });
    return sendJson(res, 200, { ok: true });
  }

  if (method === "POST" && path === "/api/checkin") {
    const body = (await readBody(req)) as { planId?: string; done?: boolean; date?: string; time?: string };
    const planId = String(body.planId ?? "");
    if (planId === "") return sendError(res, 400, "planId 必填");
    const ledger = await deps.ledgerFor(uid);
    const exists = ledger.activeRecords().some((r) => r.kind === "plan" && (r as { planId: string }).planId === planId);
    if (!exists) return sendError(res, 404, "planId 不存在");
    // 补历史卡（2026-09-29）：date/time 与工具侧 parseAt 同源；未来日期拒绝
    let at = deps.env.now();
    if (body.date !== undefined || body.time !== undefined) {
      try {
        const userTz = readUserTz(deps.db, uid) ?? -new Date().getTimezoneOffset();
        at = parseAt(body.date, body.time, deps.env.now(), userTz);
      } catch (error) {
        return sendError(res, 400, String((error as Error).message));
      }
    }
    const record = await ledger.append({
      kind: "checkin",
      source: "ui",
      planId,
      at,
      done: body.done ?? true,
    });
    return sendJson(res, 200, { ok: true, ts: record.ts });
  }

  if (method === "POST" && path === "/api/plans") {
    const body = (await readBody(req)) as { title?: string; scope?: string; due?: string; ndays?: number; timesPerPeriod?: number; goalId?: string; details?: string; weekdays?: unknown };
    if (body.goalId !== undefined) return sendError(res, 400, "目标层级（方向/阶段/项目）已下线，计划都是独立待办，不收 goalId");
    const title = String(body.title ?? "").trim();
    if (title === "") return sendError(res, 400, "title 必填");
    const scopes = ["day", "week", "month", "year", "ndays", "deadline"] as const;
    const scope = scopes.find((s) => s === body.scope);
    if (!scope) return sendError(res, 400, `scope 必须是 ${scopes.join(" | ")}`);
    if (scope === "deadline") {
      if (typeof body.due !== "string") return sendError(res, 400, "scope=deadline 需要 due（YYYY-MM-DD）");
      // due 是折叠层字典序比较的键（评审 2026-09-29 簇 C）：非 ISO 日期会让真逾期项永久卡在 upcoming——入口收紧
      if (!/^\d{4}-\d{2}-\d{2}$/.test(body.due) || Number.isNaN(Date.parse(`${body.due}T00:00:00Z`))) {
        return sendError(res, 400, "due 需为合法日期 YYYY-MM-DD（如 2026-10-04）");
      }
    }
    if (scope === "ndays" && (typeof body.ndays !== "number" || body.ndays < 1)) return sendError(res, 400, "scope=ndays 需要 ndays ≥ 1");
    // 习惯配额（2026-09-30 习惯化）：与 create_plan 工具同规
    if (body.timesPerPeriod !== undefined && (!Number.isInteger(body.timesPerPeriod) || body.timesPerPeriod < 1)) {
      return sendError(res, 400, "timesPerPeriod 需为 ≥1 的整数");
    }
    if (body.timesPerPeriod !== undefined && !(scope === "day" || scope === "week" || scope === "month" || scope === "year")) {
      return sendError(res, 400, "timesPerPeriod 只支持 day | week | month | year（deadline/ndays 是一次性计划）");
    }
    // 执行内容（2026-10-17 计划执行内容存储与AI读取）：与工具侧同限；非 string（含 null）视为未提供（PUT 同口径）
    const details = typeof body.details === "string" ? body.details.trim() : undefined;
    if (details !== undefined && details.length > PLAN_DETAILS_MAX_CHARS) {
      return sendError(res, 400, `details 过长（≤${PLAN_DETAILS_MAX_CHARS} 字）`);
    }
    let weekdays: number[] | undefined;
    try {
      weekdays = normalizeWeekdays(body.weekdays);
    } catch (error) {
      return sendError(res, 400, String((error as Error).message));
    }
    if (scope === "deadline" && weekdays !== undefined && weekdays.length > 0) {
      return sendError(res, 400, "deadline 计划不支持 weekdays 星期约束");
    }
    const ledger = await deps.ledgerFor(uid);
    const record = await ledger.append({
      kind: "plan",
      source: "ui",
      planId: `plan-${randomUUID().slice(0, 8)}`,
      title,
      scope,
      ...(body.due !== undefined && body.due !== "" ? { due: body.due } : {}),
      ...(body.ndays !== undefined ? { ndays: body.ndays } : {}),
      ...(body.timesPerPeriod !== undefined ? { timesPerPeriod: body.timesPerPeriod } : {}),
      ...(details !== undefined && details !== "" ? { details } : {}),
      ...(weekdays !== undefined && weekdays.length > 0 ? { weekdays } : {}),
    });
    return sendJson(res, 200, { planId: (record as { planId: string }).planId, ts: record.ts });
  }

  // 修订计划（2026-09-29 SDD 撤历史打卡与UI计划编辑补卡）：与 update_plan 工具同源（plans.ts mergePlanUpdate）——
  // 追加新版本 + void 旧记录，planId 稳定、历史打卡引用不断；source=ui 区分写入方
  const planMatch = /^\/api\/plans\/([^/]+)$/.exec(path);
  if (planMatch && method === "PUT") {
    const planId = decodeURIComponent(planMatch[1]!);
    const body = (await readBody(req)) as { title?: string; scope?: string; due?: string; ndays?: number; timesPerPeriod?: number; goalId?: string; details?: string };
    if (body.goalId !== undefined) return sendError(res, 400, "目标层级（方向/阶段/项目）已下线，计划都是独立待办，不收 goalId");
    const ledger = await deps.ledgerFor(uid);
    const hit = ledger.activeRecords().find((r) => r.kind === "plan" && (r as { planId: string }).planId === planId);
    if (!hit) return sendError(res, 404, `planId "${planId}" 不存在`);
    try {
      // details 三态（2026-10-17）：不传=保持、空白串=清除、非空=设置——mergePlanUpdate 内同源校验（含 8000 字上限）
      const merged = mergePlanUpdate(hit as PlanRecord, body);
      await ledger.append({ ...merged, kind: "plan", source: "ui" });
      await ledger.append({ kind: "void", source: "ui", targetSeq: hit.seq, reason: "更新计划" });
      return sendJson(res, 200, { ok: true, planId, title: merged.title });
    } catch (error) {
      return sendError(res, 400, String((error as Error).message));
    }
  }

  // 目标层级（方向/阶段/项目/打卡点）2026-09-30 下线（SDD 2026-09-30_00-29）：/api/goals 全套路由移除，
  // 历史 goal 行在账本休眠保留；计划管理入口 = 「今天」页四范围 tab。

  // ── 定时任务（D6） ─────────────────────────────────────
  if (path === "/api/tasks" && (method === "GET" || method === "POST")) {
    if (method === "GET") {
      // 列表附每任务最近一次运行（2026-09-30）：触发失败在任务行直接可见，不用点开历史
      const [tasks, lastRuns] = await Promise.all([deps.tasks.list(uid), deps.tasks.lastRuns(uid)]);
      return sendJson(res, 200, tasks.map((task) => ({ ...task, lastRun: lastRuns.get(task.id) ?? null })));
    }
    const body = (await readBody(req)) as Record<string, unknown>;
    // id/builtin 是服务端专属（评审 2026-09-29 B3）：客户端提供的 id 会撞全局主键（内置确定性 id 可被抢占致种子永久卡死）、
    // builtin 可伪造「内置」徽标——HTTP 边界一律剥离，服务端自行分配
    const { id: _id, builtin: _builtin, ...taskInput } = body;
    try {
      const task = await deps.tasks.create(uid, taskInput as never);
      return sendJson(res, 200, task);
    } catch (error) {
      return sendError(res, 400, String((error as Error).message));
    }
  }
  // 内置三件套模板投影（评审 2026-09-29 #13 单源）：提醒页模板按钮从这取文案；置于 taskMatch 前，避免被当作任务 id
  if (method === "GET" && path === "/api/tasks/templates") {
    return sendJson(res, 200, builtinTaskTemplates());
  }
  if (method === "GET" && path === "/api/tasks/recipes") {
    return sendJson(res, 200, automationRecipes());
  }
  const taskMatch = /^\/api\/tasks\/([^/]+)(\/[^/]*)?$/.exec(path);
  if (taskMatch) {
    const tid = decodeURIComponent(taskMatch[1]!);
    const sub = taskMatch[2] ?? "";
    try {
      if (sub === "" && method === "PUT") {
        const body = (await readBody(req)) as Record<string, unknown>;
        return sendJson(res, 200, await deps.tasks.update(uid, tid, body as never));
      }
      if (sub === "" && method === "DELETE") {
        await deps.tasks.remove(uid, tid);
        return sendJson(res, 200, { ok: true });
      }
      if (sub === "/runs" && method === "GET") {
        return sendJson(res, 200, await deps.tasks.runs(uid, tid));
      }
      if (sub === "/run" && method === "POST") {
        const task = await deps.tasks.get(uid, tid);
        if (!task) return sendError(res, 404, "task 不存在");
        void deps.taskRunner(uid, task, { kind: "manual" }).then(
          async () => deps.tasks.recordRun(uid, tid, { ts: deps.env.now(), status: "ran" }),
          async (error) =>
            deps.tasks.recordRun(uid, tid, { ts: deps.env.now(), status: "failed", detail: String((error as Error).message).slice(0, 200) }),
        );
        return sendJson(res, 202, { ok: true });
      }
    } catch (error) {
      return sendError(res, 404, String((error as Error).message));
    }
  }

  // ── 通知（D9 首版站内） ────────────────────────────────
  if (path === "/api/notifications" && method === "GET") {
    const unreadOnly = url.searchParams.get("unread") === "1";
    return sendJson(res, 200, await deps.notifications.list(uid, { unreadOnly }));
  }
  if (path === "/api/notifications/read" && method === "POST") {
    const body = (await readBody(req)) as { seq?: number; all?: boolean };
    await deps.notifications.markRead(uid, body.all === true ? "all" : Number(body.seq));
    return sendJson(res, 200, { ok: true });
  }


  // ── 盘面/成长（D7/D11.3，确定性折叠；归档名单存 archives 表） ──
  const readArchived = async (): Promise<string[]> => {
    const row = deps.db.prepare("SELECT list_json FROM archives WHERE uid = ?").get(uid) as
      | { list_json: string }
      | undefined;
    if (!row) return [];
    try {
      const parsed = JSON.parse(row.list_json) as string[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };
  const writeArchived = (list: string[]): void => {
    deps.db
      .prepare(
        "INSERT INTO archives (uid, list_json, updated_ts) VALUES (?, ?, ?) ON CONFLICT(uid) DO UPDATE SET list_json = excluded.list_json, updated_ts = excluded.updated_ts",
      )
      .run(uid, JSON.stringify(list), deps.env.now());
  };

  const resolvePanelsTz = (): number => {
    const raw = url.searchParams.get("tz")?.trim();
    if (raw !== undefined && raw !== "") return validateTzOffsetMinutes(Number(raw));
    return readUserTz(deps.db, uid) ?? -new Date().getTimezoneOffset();
  };

  if (path === "/api/panels" && method === "GET") {
    const ledger = await deps.ledgerFor(uid);
    return sendJson(res, 200, {
      categories: listCategories(ledger.readAll(), await readArchived()),
      archived: await readArchived(),
    });
  }
  if (path === "/api/panels/overview" && method === "GET") {
    let tz: number;
    try {
      tz = resolvePanelsTz();
    } catch (error) {
      return sendError(res, 400, String((error as Error).message));
    }
    const periodParam = url.searchParams.get("period") ?? "week";
    const period = (["today", "week", "month", "year"] as const).find((p) => p === periodParam) ?? "week";
    const ledger = await deps.ledgerFor(uid);
    return sendJson(res, 200, allCategoriesView(ledger.readAll(), await readArchived(), { period, now: deps.env.now(), tzOffsetMinutes: tz }));
  }
  if (path === "/api/panels/progress" && method === "GET") {
    let tz: number;
    try {
      tz = resolvePanelsTz();
    } catch (error) {
      return sendError(res, 400, String((error as Error).message));
    }
    const ledger = await deps.ledgerFor(uid);
    return sendJson(res, 200, progressView(ledger.readAll(), deps.env.now(), tz, await readArchived()));
  }
  if (path === "/api/panels/merge" && method === "POST") {
    const body = (await readBody(req)) as { from?: string; to?: string };
    const from = String(body.from ?? "").trim();
    const to = String(body.to ?? "").trim();
    if (from === "" || to === "" || from === to) return sendError(res, 400, "from/to 必填且不同");
    const ledger = await deps.ledgerFor(uid);
    const flows = ledger.activeRecords().filter((r) => r.kind === "event" && (r as { category: string }).category === from);
    for (const record of flows) {
      const flow = record as import("./ledger").FlowRecord;
      await ledger.append({ kind: "void", source: "ui", targetSeq: flow.seq, reason: `合并到「${to}」` });
      await ledger.append({
        kind: "event",
        source: "ui",
        time: flow.time,
        category: to,
        ...(flow.note !== undefined ? { note: flow.note } : {}),
        ...(flow.value !== undefined ? { value: flow.value } : {}),
        ...(flow.unit !== undefined ? { unit: flow.unit } : {}),
      });
    }
    return sendJson(res, 200, { moved: flows.length });
  }
  if ((path === "/api/panels/archive" || path === "/api/panels/unarchive") && method === "POST") {
    const body = (await readBody(req)) as { name?: string };
    const name = String(body.name ?? "").trim();
    if (name === "") return sendError(res, 400, "name 必填");
    const current = await readArchived();
    const next = path.endsWith("/archive")
      ? current.includes(name) ? current : [...current, name]
      : current.filter((n) => n !== name);
    writeArchived(next);
    return sendJson(res, 200, { archived: next });
  }
  const panelCategory = /^\/api\/panels\/category\/([^/]+)$/.exec(path);
  if (panelCategory && method === "GET") {
    let tz: number;
    try {
      tz = resolvePanelsTz();
    } catch (error) {
      return sendError(res, 400, String((error as Error).message));
    }
    const name = decodeURIComponent(panelCategory[1]!);
    const periodParam = url.searchParams.get("period") ?? "week";
    const period = (["today", "week", "month", "year"] as const).find((p) => p === periodParam) ?? "week";
    const ledger = await deps.ledgerFor(uid);
    return sendJson(res, 200, categoryView(ledger.readAll(), { category: name, period, now: deps.env.now(), tzOffsetMinutes: tz }));
  }

  // ── 驾驶舱扩展与个人洞察（2026-12-26 P1：0 token 确定性折叠） ──
  if (path === "/api/cockpit" && method === "GET") {
    let tz: number;
    try {
      tz = resolvePanelsTz();
    } catch (error) {
      return sendError(res, 400, String((error as Error).message));
    }
    const ledger = await deps.ledgerFor(uid);
    const extras = await buildCockpitExtras(
      { db: deps.db, memory: deps.memory, tasks: deps.tasks, notifications: deps.notifications },
      uid,
      ledger.readAll(),
      deps.env.now(),
      tz,
    );
    return sendJson(res, 200, extras);
  }
  if (path === "/api/analytics" && method === "GET") {
    let tz: number;
    try {
      tz = resolvePanelsTz();
    } catch (error) {
      return sendError(res, 400, String((error as Error).message));
    }
    const rangeParam = url.searchParams.get("range") ?? "30d";
    const range: AnalyticsRange = (ANALYTICS_RANGES as readonly string[]).includes(rangeParam)
      ? (rangeParam as AnalyticsRange)
      : "30d";
    const ledger = await deps.ledgerFor(uid);
    return sendJson(res, 200, buildAnalytics(ledger.readAll(), await readArchived(), { range, now: deps.env.now(), tzOffsetMinutes: tz }));
  }

  // ── 生活志（2026-12-26 P2：0-token 日胶囊 / 周刊月刊 / 产物架，严格 uid 隔离） ──
  if (path === "/api/journal/index" && method === "GET") {
    let tz: number;
    try {
      tz = resolvePanelsTz();
    } catch (error) {
      return sendError(res, 400, String((error as Error).message));
    }
    const ledger = await deps.ledgerFor(uid);
    return sendJson(res, 200, listJournalIndex(deps.db, uid, ledger.readAll(), deps.env.now(), tz));
  }
  if (path === "/api/journal/day" && method === "GET") {
    let tz: number;
    try {
      tz = resolvePanelsTz();
    } catch (error) {
      return sendError(res, 400, String((error as Error).message));
    }
    const dateParam = (url.searchParams.get("date") ?? "").trim();
    if (!isValidCalendarDate(dateParam)) return sendError(res, 400, "date 需为合法的 YYYY-MM-DD");
    const ledger = await deps.ledgerFor(uid);
    return sendJson(res, 200, await dayCapsule(deps.db, deps.memory, deps.notifications, uid, ledger.readAll(), dateParam, tz));
  }
  if (path === "/api/journal/edition" && method === "GET") {
    let tz: number;
    try {
      tz = resolvePanelsTz();
    } catch (error) {
      return sendError(res, 400, String((error as Error).message));
    }
    const kind = url.searchParams.get("kind");
    const key = (url.searchParams.get("key") ?? "").trim();
    if (kind !== "week" && kind !== "month") return sendError(res, 400, "kind 需为 week 或 month");
    const ledger = await deps.ledgerFor(uid);
    const edition = await periodEdition(deps.db, deps.memory, deps.notifications, uid, ledger.readAll(), { kind, key, tz });
    if (!edition) return sendError(res, 400, "key 格式非法（week: YYYY-Www, month: YYYY-MM）");
    return sendJson(res, 200, edition);
  }
  if (path === "/api/artifacts" && method === "GET") {
    const ledger = await deps.ledgerFor(uid);
    return sendJson(res, 200, listArtifacts(deps.db, uid, ledger.readAll()));
  }

  // ── 7 天个人实验与跨四域全局搜索（2026-12-26 P3，严格 uid 隔离） ──
  const experiments = new ExperimentStore(deps.db, { now: deps.env.now, randomUUID });
  if (path === "/api/experiments" && method === "GET") {
    let tz: number;
    try {
      tz = resolvePanelsTz();
    } catch (error) {
      return sendError(res, 400, String((error as Error).message));
    }
    const ledger = await deps.ledgerFor(uid);
    return sendJson(res, 200, experiments.list(uid, ledger.readAll(), deps.env.now(), tz));
  }
  if (path === "/api/experiments" && method === "POST") {
    let tz: number;
    let rawBody: unknown;
    try {
      tz = resolvePanelsTz();
      rawBody = await readBody(req);
    } catch (error) {
      return sendError(res, 400, String((error as Error).message));
    }
    if (typeof rawBody !== "object" || rawBody === null || Array.isArray(rawBody)) {
      return sendError(res, 400, "请求体必须是 JSON 对象");
    }
    const body = rawBody as {
      title?: string;
      hypothesis?: string;
      metricType?: string;
      metricRef?: string;
      durationDays?: number;
      startDate?: string;
    };
    const ledger = await deps.ledgerFor(uid);
    try {
      const created = experiments.create(
        uid,
        ledger.readAll(),
        {
          title: String(body.title ?? ""),
          ...(body.hypothesis !== undefined ? { hypothesis: String(body.hypothesis) } : {}),
          metricType: String(body.metricType ?? ""),
          ...(body.metricRef !== undefined ? { metricRef: String(body.metricRef) } : {}),
          ...(body.durationDays !== undefined ? { durationDays: Number(body.durationDays) } : {}),
          ...(body.startDate !== undefined ? { startDate: String(body.startDate) } : {}),
        },
        tz,
      );
      return sendJson(res, 200, created);
    } catch (error) {
      return sendError(res, 400, String((error as Error).message));
    }
  }
  const expConcludeMatch = /^\/api\/experiments\/([^/]+)\/conclude$/.exec(path);
  if (expConcludeMatch && method === "POST") {
    let id: string;
    let rawBody: unknown;
    try {
      id = decodeURIComponent(expConcludeMatch[1]!);
      rawBody = await readBody(req);
    } catch (error) {
      return sendError(res, 400, String((error as Error).message));
    }
    if (typeof rawBody !== "object" || rawBody === null || Array.isArray(rawBody)) {
      return sendError(res, 400, "请求体必须是 JSON 对象");
    }
    const body = rawBody as { status?: string; conclusion?: string };
    try {
      experiments.conclude(uid, id, {
        status: body.status === "abandoned" ? "abandoned" : "concluded",
        ...(body.conclusion !== undefined ? { conclusion: String(body.conclusion) } : {}),
      });
      return sendJson(res, 200, { ok: true });
    } catch (error) {
      return sendError(res, 404, String((error as Error).message));
    }
  }
  const expMatch = /^\/api\/experiments\/([^/]+)$/.exec(path);
  if (expMatch && method === "DELETE") {
    let id: string;
    try {
      id = decodeURIComponent(expMatch[1]!);
    } catch {
      return sendError(res, 400, "实验 id 编码非法");
    }
    try {
      experiments.remove(uid, id);
      return sendJson(res, 200, { ok: true });
    } catch (error) {
      return sendError(res, 404, String((error as Error).message));
    }
  }
  if (path === "/api/search" && method === "GET") {
    let tz: number;
    try {
      tz = resolvePanelsTz();
    } catch (error) {
      return sendError(res, 400, String((error as Error).message));
    }
    const q = url.searchParams.get("q") ?? "";
    const ledger = await deps.ledgerFor(uid);
    return sendJson(res, 200, globalSearch(deps.db, deps.memory, uid, ledger.readAll(), q, tz));
  }

  // ── 今天页自定义卡片（2026-10-12 工作台化一期；2026-12-26 P2 6 类活卡片 + 0-token 水合） ──
  if (deps.widgets) {
    if (path === "/api/widgets" && method === "GET") {
      let tz: number;
      try {
        tz = resolvePanelsTz();
      } catch (error) {
        return sendError(res, 400, String((error as Error).message));
      }
      const list = deps.widgets.list(uid);
      const ledger = await deps.ledgerFor(uid);
      return sendJson(res, 200, hydrateWidgets(list, ledger.readAll(), deps.env.now(), tz));
    }
    if (path === "/api/widgets" && method === "POST") {
      const rawBody = await readBody(req);
      if (typeof rawBody !== "object" || rawBody === null || Array.isArray(rawBody)) {
        return sendError(res, 400, "请求体必须是 JSON 对象");
      }
      const body = rawBody as { kind?: string; title?: string; payload?: unknown };
      try {
        return sendJson(res, 200, deps.widgets.create(uid, { kind: String(body.kind ?? ""), title: String(body.title ?? ""), payload: body.payload }));
      } catch (error) {
        return sendError(res, 400, String((error as Error).message));
      }
    }
    const widgetMatch = /^\/api\/widgets\/([^/]+)$/.exec(path);
    if (widgetMatch && method === "PUT") {
      const rawBody = await readBody(req);
      if (typeof rawBody !== "object" || rawBody === null || Array.isArray(rawBody)) {
        return sendError(res, 400, "请求体必须是 JSON 对象");
      }
      const body = rawBody as { title?: string; payload?: unknown };
      try {
        return sendJson(res, 200, deps.widgets.update(uid, decodeURIComponent(widgetMatch[1]!), body));
      } catch (error) {
        const message = String((error as Error).message);
        if (message.includes("不存在")) return sendError(res, 404, message);
        return sendError(res, 400, message);
      }
    }
    if (widgetMatch && method === "DELETE") {
      try {
        deps.widgets.remove(uid, decodeURIComponent(widgetMatch[1]!));
        return sendJson(res, 200, { ok: true });
      } catch (error) {
        return sendError(res, 404, String((error as Error).message));
      }
    }
  }

  sendError(res, 404, "not found");
}

export async function startServer(deps: ServerDeps, port = 8787, host = "0.0.0.0"): Promise<{ server: Server; port: number }> {
  const server = createAppServer(deps);
  await new Promise<void>((resolveListen) => server.listen(port, host, resolveListen));
  const address = server.address() as { port: number };
  return { server, port: address.port };
}
