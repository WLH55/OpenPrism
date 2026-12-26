// 企业微信自建应用（微信插件）双向桥（2026-12-25 Phase 1，替代逆向 iLink 长轮询）：
// 协议 = 企业微信官方回调（安全模式 WXBizMsgCrypt：SHA1 + AES-256-CBC + 32B PKCS#7）+ 主动发送 API + 媒体下载 API。
// 零外部 npm 依赖：加解密与验签全部走 Node 原生 node:crypto；fetch 一律经 PlatformEnv 注入（铁律 5 确定性测试）。
// 存量无缝衔接：复用 wechat:<uid> 固定置顶会话（web 同步可见全部历史）与 notifyChannel="wechat" 任务配置；
// 个人微信扫码关注企业微信「微信插件」即可在同一聊天框内 24/7 收发消息与永不断联接收定时提醒。

import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Agent, ContentBlock, PlatformEnv } from "../harness/index";
import {
  ATTACHMENT_TOTAL_MAX_BYTES,
  FILE_MAX_CHARS,
  FILE_NAME_MAX,
  IMAGE_MAX_BYTES,
} from "./attachments";
import type { ConversationStore } from "./conversations";
import { ModelNotMultimodalError } from "./conversations";
import { open, seal } from "./secretbox";

export const WECHAT_FEED_CID = (uid: string): string => `wechat:${uid}`;
const WECHAT_FEED_TITLE = "微信对话";
const WECOM_API_BASE = "https://qyapi.weixin.qq.com";
/** 企业微信文本消息上限为 2048 UTF-8 字节；留余量按 2000 字节码点安全切分（永不截断丢字） */
const WECOM_SEND_MAX_BYTES = 2000;
const WECOM_HTTP_TIMEOUT_MS = 20_000;
const WECOM_MEDIA_TIMEOUT_MS = 30_000;
const WECOM_DOWNLOAD_MAX_BYTES = 17 * 1024 * 1024;
const TOKEN_REFRESH_LEAD_MS = 300_000;
const MSG_ID_DEDUP_CAP = 500;
const WECOM_TOKEN_EXPIRED_CODES = new Set([40001, 40014, 42001]);

export type WecomPushOutcome =
  | { delivered: true }
  | { delivered: false; reason: "unbound" | "disabled" | "auth" | "error"; message?: string };

export interface WecomConfigInput {
  corpId: string;
  agentId: number;
  /** 编辑时可省略或传空串以保留原密钥；首次绑定必填 */
  secret?: string;
  token?: string;
  encodingAesKey?: string;
  /** 允许互动的企微 UserID（多个用逗号分隔；默认/推送首个 UserID） */
  allowUser: string;
  enabled?: boolean;
}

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

interface WecomBindRow {
  uid: string;
  corp_id: string;
  agent_id: number;
  secret_enc: string;
  token_enc: string;
  aes_key_enc: string;
  allow_user: string;
  enabled: number;
  created_ts: number;
  updated_ts: number;
  last_inbound_ts: number | null;
  last_push_ts: number | null;
  last_push_err: string | null;
}

interface DecryptedWecomConfig {
  uid: string;
  corpId: string;
  agentId: number;
  secret: string;
  token: string;
  encodingAesKey: string;
  allowUsers: string[];
  primaryUser: string;
  enabled: boolean;
  lastInboundTs?: number;
  lastPushTs?: number;
  lastPushErr?: string;
}

export interface WecomBridgeDeps {
  env: PlatformEnv;
  db: DatabaseSync;
  masterKey: Buffer;
  conversations: ConversationStore;
  now?(): number;
}

// ── WXBizMsgCrypt（官方 32 字节块 PKCS#7 + AES-256-CBC + SHA1 签名） ──

function aesKeyFromEncoding(encodingAesKey: string): Buffer {
  const normalized = encodingAesKey.trim();
  if (!/^[A-Za-z0-9+/]{43}$/.test(normalized)) {
    throw new Error("EncodingAESKey 必须是 43 位合法 Base64 字符");
  }
  const key = Buffer.from(`${normalized}=`, "base64");
  if (key.length !== 32) throw new Error("EncodingAESKey 解码后必须为 32 字节");
  return key;
}

export function computeWecomSignature(token: string, timestamp: string, nonce: string, encrypt: string): string {
  const joined = [token, timestamp, nonce, encrypt].sort().join("");
  return createHash("sha1").update(joined, "utf8").digest("hex");
}

export function verifyWecomSignature(token: string, timestamp: string, nonce: string, encrypt: string, expected: string): boolean {
  const actual = computeWecomSignature(token, timestamp, nonce, encrypt);
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected.toLowerCase(), "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function decryptWecomMessage(encodingAesKey: string, corpId: string, encrypted: string): string {
  const key = aesKeyFromEncoding(encodingAesKey);
  const iv = key.subarray(0, 16);
  const cipherBytes = Buffer.from(encrypted, "base64");
  if (cipherBytes.length === 0 || cipherBytes.length % 32 !== 0) {
    throw new Error(`企业微信密文长度无效：${cipherBytes.length}`);
  }
  const decipher = createDecipheriv("aes-256-cbc", key, iv);
  decipher.setAutoPadding(false);
  const padded = Buffer.concat([decipher.update(cipherBytes), decipher.final()]);
  const pad = padded[padded.length - 1]!;
  if (pad < 1 || pad > 32 || pad > padded.length) {
    throw new Error("企业微信消息 PKCS#7 填充无效");
  }
  for (let i = 0; i < pad; i++) {
    if (padded[padded.length - 1 - i] !== pad) throw new Error("企业微信消息 PKCS#7 校验失败");
  }
  const plain = padded.subarray(0, padded.length - pad);
  if (plain.length < 20) throw new Error("企业微信明文长度过短");
  const msgLen = plain.readUInt32BE(16);
  const msgEnd = 20 + msgLen;
  if (msgEnd > plain.length) throw new Error("企业微信明文 msgLen 越界");
  const msg = plain.subarray(20, msgEnd).toString("utf8");
  const receiveId = plain.subarray(msgEnd).toString("utf8");
  if (receiveId !== corpId) {
    throw new Error("企业微信 receiveId 不匹配");
  }
  return msg;
}

/** 加密辅助（供测试与标准回调校验复用） */
export function encryptWecomMessage(encodingAesKey: string, corpId: string, plaintext: string, random16?: Buffer): string {
  const key = aesKeyFromEncoding(encodingAesKey);
  const iv = key.subarray(0, 16);
  const rand = random16 ?? randomBytes(16);
  const msgBuf = Buffer.from(plaintext, "utf8");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(msgBuf.length, 0);
  const corpBuf = Buffer.from(corpId, "utf8");
  const raw = Buffer.concat([rand, lenBuf, msgBuf, corpBuf]);
  const blockSize = 32;
  const padLen = blockSize - (raw.length % blockSize);
  const padded = Buffer.concat([raw, Buffer.alloc(padLen, padLen)]);
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString("base64");
}

/** 极简平面 XML 解析（企业微信回调均为一层标签 + CDATA/文本，容忍标签内空白） */
export function parseWecomXml(xml: string): Record<string, string> {
  const out: Record<string, string> = {};
  const tagRe = /<([A-Za-z0-9_]+)>\s*(?:<!\[CDATA\[([\s\S]*?)\]\]>|([^<]*?))\s*<\/\1>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(xml)) !== null) {
    out[match[1]!] = match[2] ?? decodeXmlEntities(match[3] ?? "");
  }
  return out;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** 将模型输出的 Markdown 转为适合个人微信纯文本阅读的排版（仅用于企业微信出站；Web 端仍保留原 Markdown） */
export function formatWecomPlainText(text: string): string {
  const cleanInline = (line: string): string => {
    const slots: string[] = [];
    const stash = (value: string): string => {
      const idx = slots.length;
      slots.push(value);
      return `\u0000S${idx}\u0000`;
    };
    let out = line.replace(/(`+)([^`\n]+?)\1/g, (_, _ticks: string, code: string) => stash(code));
    // 图片与链接（支持 URL 内单层括号；URL 入保护槽避免被后续行内样式正则破坏）
    out = out.replace(/!\[([^\]]*)\]\(((?:[^()\s]+|\([^()\s]*\))+)(?:\s+"[^"]*")?\)/g, (_, alt: string) => alt.trim() || "图片");
    out = out.replace(/\[([^\]]+)\]\(((?:[^()\s]+|\([^()\s]*\))+)(?:\s+"[^"]*")?\)/g, (_, label: string, url: string) => {
      const l = label.trim();
      const u = url.trim();
      return l === u ? stash(u) : `${l}（${stash(u)}）`;
    });
    out = out.replace(/https?:\/\/[^\s<>()]+(?:\([^\s<>()]*\)[^\s<>()]*)*/g, (url) => stash(url));
    out = out.replace(/\*\*\*((?:(?!\*\*\*).)+?)\*\*\*/g, (_, s: string) => s.trim());
    out = out.replace(/\*\*((?:(?!\*\*).)+?)\*\*/g, (_, s: string) => s.trim());
    out = out.replace(/~~((?:(?!~~).)+?)~~/g, "$1");
    out = out.replace(/(?<![\w*.)\]/])\*([^\s*.](?:[^*\n]*?[^\s*])?)\*(?![\w*(/])/g, "$1");
    out = out.replace(/\\([\\`*_{}[\]()#+\-.!~|])/g, "$1");
    out = out.replace(/\u0000S(\d+)\u0000/g, (_, idx: string) => slots[Number(idx)] ?? "");
    return out;
  };

  const splitTableCells = (rowBody: string): string[] => {
    const cells: string[] = [];
    let cur = "";
    let inTick = false;
    for (let i = 0; i < rowBody.length; i++) {
      const ch = rowBody[i]!;
      if (ch === "\\" && rowBody[i + 1] === "|") {
        cur += "|";
        i++;
      } else if (ch === "`") {
        inTick = !inTick;
        cur += ch;
      } else if (ch === "|" && !inTick) {
        cells.push(cur);
        cur = "";
      } else {
        cur += ch;
      }
    }
    cells.push(cur);
    return cells.map((c) => cleanInline(c.trim())).filter((c) => c !== "");
  };

  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let inCode = false;
  for (const raw of lines) {
    if (!inCode && /^\s*```[^`]*$/.test(raw)) {
      inCode = true;
      continue;
    }
    if (inCode) {
      if (/^\s*```\s*$/.test(raw)) {
        inCode = false;
      } else {
        out.push(raw);
      }
      continue;
    }
    const line = raw.replace(/^\s*(?:>\s?)+/, "");
    if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) {
      out.push("");
      continue;
    }
    if (/^\s*\|(?:\s*:?-{2,}:?\s*\|)+\s*$/.test(line)) {
      continue;
    }
    const tableRow = /^\s*\|(.+)\|\s*$/.exec(line);
    if (tableRow) {
      const cells = splitTableCells(tableRow[1]!);
      if (cells.length > 0) out.push(cells.join(" · "));
      continue;
    }
    const heading = /^\s*#{1,6}\s+(.+)$/.exec(line);
    if (heading) {
      const title = cleanInline(heading[1]!.replace(/\s+#+\s*$/, "")).trim();
      out.push(title.startsWith("【") ? title : `【${title}】`);
      continue;
    }
    const boldHeading = /^\s*\*\*((?:(?!\*\*).)+?)\*\*\s*$/.exec(line);
    if (boldHeading) {
      const title = cleanInline(boldHeading[1]!).trim();
      const isShortTitle = title.length > 0 && title.length <= 30 && !/[。！？.!?：:]$/.test(title) && !title.startsWith("【");
      out.push(isShortTitle ? `【${title}】` : title);
      continue;
    }
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      out.push(`${bullet[1]}• ${cleanInline(bullet[2]!)}`);
      continue;
    }
    out.push(cleanInline(line));
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** 按 UTF-8 字节上限码点安全分段（优先换行边界，emoji 代理对不撕裂，永不丢字） */
export function splitWecomSegments(text: string, maxBytes = WECOM_SEND_MAX_BYTES): string[] {
  if (maxBytes < 4) throw new Error(`分段字节上限必须 ≥ 4：${maxBytes}`);
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return [text];
  const segments: string[] = [];
  const runes = [...text];
  let start = 0;
  while (start < runes.length) {
    let bytes = 0;
    let end = start;
    let lastNewlineEnd = -1;
    while (end < runes.length) {
      const rune = runes[end]!;
      const b = Buffer.byteLength(rune, "utf8");
      if (bytes + b > maxBytes) break;
      bytes += b;
      end += 1;
      if (rune === "\n") lastNewlineEnd = end;
    }
    if (end === start) {
      // 防御：理论不可达（maxBytes >= 4 容纳任意单码点）
      end = start + 1;
    }
    const cut = end < runes.length && lastNewlineEnd > start ? lastNewlineEnd : end;
    segments.push(runes.slice(start, cut).join(""));
    start = cut;
  }
  return segments;
}

function sniffImageType(bytes: Uint8Array): "image/png" | "image/jpeg" | "image/gif" | "image/webp" | null {
  if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length > 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return "image/gif";
  if (
    bytes.length > 12 &&
    Buffer.from(bytes.subarray(0, 4)).toString("latin1") === "RIFF" &&
    Buffer.from(bytes.subarray(8, 12)).toString("latin1") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

const utf8Strict = new TextDecoder("utf-8", { fatal: true });

function decodeTextFile(bytes: Uint8Array): { ok: true; text: string } | { ok: false } {
  if (bytes.includes(0)) return { ok: false };
  try {
    return { ok: true, text: utf8Strict.decode(bytes) };
  } catch {
    return { ok: false };
  }
}

function mediaTypeForFileName(name: string | undefined): string {
  const ext = (name ?? "").toLowerCase().split(".").pop() ?? "";
  if (ext === "md" || ext === "markdown") return "text/markdown";
  if (ext === "csv") return "text/csv";
  if (ext === "json") return "application/json";
  if (ext === "html" || ext === "htm") return "text/html";
  if (ext === "xml") return "text/xml";
  return "text/plain";
}

function parseAllowUsers(raw: string): string[] {
  return [...new Set(raw.split(/[,，\s]+/).map((s) => s.trim()).filter((s) => s !== ""))];
}

function fileNameFromDisposition(header: string | null): string | undefined {
  if (!header) return undefined;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[1]!).slice(0, FILE_NAME_MAX);
    } catch {
      return star[1]!.slice(0, FILE_NAME_MAX);
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain ? plain[1]!.slice(0, FILE_NAME_MAX) : undefined;
}

export class WecomBridge {
  private feedEnsured = new Set<string>();
  private tokenCache = new Map<string, { token: string; expiresAt: number }>();
  private tokenInFlight = new Map<string, Promise<string>>();
  private seenMsgIds = new Map<string, Set<string>>();
  private pendingInbound = new Map<string, Set<Promise<void>>>();
  private turnChains = new Map<string, Promise<unknown>>();
  private steerChains = new Map<string, Promise<unknown>>();
  private pushedUpTo = new Map<string, number>();

  constructor(private deps: WecomBridgeDeps) {}

  private now(): number {
    return this.deps.now?.() ?? this.deps.env.now();
  }

  private readRow(uid: string): WecomBindRow | null {
    const row = this.deps.db.prepare("SELECT * FROM wecom_binds WHERE uid = ?").get(uid) as unknown as WecomBindRow | undefined;
    return row ?? null;
  }

  private readConfig(uid: string): DecryptedWecomConfig | null {
    const row = this.readRow(uid);
    if (!row) return null;
    const allowUsers = parseAllowUsers(row.allow_user);
    return {
      uid: row.uid,
      corpId: row.corp_id,
      agentId: row.agent_id,
      secret: open(this.deps.masterKey, row.secret_enc),
      token: open(this.deps.masterKey, row.token_enc),
      encodingAesKey: open(this.deps.masterKey, row.aes_key_enc),
      allowUsers,
      primaryUser: allowUsers[0] ?? "",
      enabled: row.enabled === 1,
      ...(row.last_inbound_ts !== null ? { lastInboundTs: row.last_inbound_ts } : {}),
      ...(row.last_push_ts !== null ? { lastPushTs: row.last_push_ts } : {}),
      ...(row.last_push_err !== null ? { lastPushErr: row.last_push_err } : {}),
    };
  }

  getConfig(uid: string): WecomConfigView {
    const row = this.readRow(uid);
    const callbackPath = `/api/wecom/callback/${encodeURIComponent(uid)}`;
    if (!row) {
      return { configured: false, enabled: false, hasSecret: false, hasToken: false, hasAesKey: false, callbackPath };
    }
    return {
      configured: true,
      enabled: row.enabled === 1,
      corpId: row.corp_id,
      agentId: row.agent_id,
      allowUser: row.allow_user,
      hasSecret: row.secret_enc !== "",
      hasToken: row.token_enc !== "",
      hasAesKey: row.aes_key_enc !== "",
      callbackPath,
      ...(row.last_inbound_ts !== null ? { lastInboundTs: row.last_inbound_ts } : {}),
      ...(row.last_push_ts !== null ? { lastPushTs: row.last_push_ts } : {}),
      ...(row.last_push_err !== null ? { lastPushErr: row.last_push_err } : {}),
    };
  }

  saveConfig(uid: string, input: WecomConfigInput): WecomConfigView {
    const corpId = input.corpId.trim();
    const agentId = Number(input.agentId);
    const allowUsers = parseAllowUsers(input.allowUser);
    if (corpId === "") throw new Error("CorpID 必填");
    if (!Number.isInteger(agentId) || agentId <= 0) throw new Error("AgentId 必须是正整数");
    if (allowUsers.length === 0) throw new Error("至少填写一个允许互动的企业微信 UserID");

    const prev = this.readRow(uid);
    const secret = input.secret?.trim() || (prev ? open(this.deps.masterKey, prev.secret_enc) : "");
    const token = input.token?.trim() || (prev ? open(this.deps.masterKey, prev.token_enc) : "");
    const encodingAesKey = input.encodingAesKey?.trim() || (prev ? open(this.deps.masterKey, prev.aes_key_enc) : "");
    if (secret === "") throw new Error("Secret 必填");
    if (token === "") throw new Error("回调 Token 必填");
    aesKeyFromEncoding(encodingAesKey); // 立即校验 43 位合法 Base64

    const now = this.now();
    const enabled = input.enabled === false ? 0 : 1;
    this.deps.db
      .prepare(
        `INSERT INTO wecom_binds (uid, corp_id, agent_id, secret_enc, token_enc, aes_key_enc, allow_user, enabled, created_ts, updated_ts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(uid) DO UPDATE SET
           corp_id = excluded.corp_id,
           agent_id = excluded.agent_id,
           secret_enc = excluded.secret_enc,
           token_enc = excluded.token_enc,
           aes_key_enc = excluded.aes_key_enc,
           allow_user = excluded.allow_user,
           enabled = excluded.enabled,
           updated_ts = excluded.updated_ts`,
      )
      .run(
        uid,
        corpId,
        agentId,
        seal(this.deps.masterKey, secret),
        seal(this.deps.masterKey, token),
        seal(this.deps.masterKey, encodingAesKey),
        allowUsers.join(","),
        enabled,
        now,
        now,
      );
    this.tokenCache.delete(uid); // 凭据可能变化，清 token 缓存与在飞旧请求
    this.tokenInFlight.delete(uid);
    return this.getConfig(uid);
  }

  deleteConfig(uid: string): void {
    this.tokenCache.delete(uid);
    this.tokenInFlight.delete(uid);
    this.feedEnsured.delete(uid);
    this.seenMsgIds.delete(uid);
    this.deps.db.prepare("DELETE FROM wecom_binds WHERE uid = ?").run(uid);
  }

  status(uid: string): {
    bound: boolean;
    state: "active" | "disabled";
    corpId?: string;
    agentId?: number;
    allowUser?: string;
    lastInboundTs?: number;
    lastPushTs?: number;
    lastPushErr?: string;
  } {
    const row = this.readRow(uid);
    if (!row) return { bound: false, state: "disabled" };
    return {
      bound: true,
      state: row.enabled === 1 ? "active" : "disabled",
      corpId: row.corp_id,
      agentId: row.agent_id,
      allowUser: row.allow_user,
      ...(row.last_inbound_ts !== null ? { lastInboundTs: row.last_inbound_ts } : {}),
      ...(row.last_push_ts !== null ? { lastPushTs: row.last_push_ts } : {}),
      ...(row.last_push_err !== null ? { lastPushErr: row.last_push_err } : {}),
    };
  }

  async currentAgent(uid: string): Promise<string | null> {
    const row = this.deps.db
      .prepare("SELECT agent_id FROM conversations WHERE cid = ? AND uid = ?")
      .get(WECHAT_FEED_CID(uid), uid) as unknown as { agent_id: string | null } | undefined;
    return row?.agent_id ?? null;
  }

  async switchAgent(uid: string, agentId: string | null): Promise<void> {
    await this.ensureFeed(uid);
    await this.deps.conversations.switchAgent(uid, WECHAT_FEED_CID(uid), agentId);
  }

  async idle(uid: string): Promise<void> {
    while (true) {
      const pending = this.pendingInbound.get(uid);
      if (pending && pending.size > 0) {
        await Promise.allSettled([...pending]);
        continue;
      }
      const turn = this.turnChains.get(uid);
      const steer = this.steerChains.get(uid);
      if (turn !== undefined) await turn.then(() => undefined, () => undefined);
      if (steer !== undefined) await steer.then(() => undefined, () => undefined);
      const pendingAfter = this.pendingInbound.get(uid);
      if ((!pendingAfter || pendingAfter.size === 0) && this.turnChains.get(uid) === turn && this.steerChains.get(uid) === steer) {
        return;
      }
    }
  }

  // ── 回调验证与入站消息（5s 内必回 200，回合全异步） ──

  verifyUrl(uid: string, query: URLSearchParams): string {
    const cfg = this.readConfig(uid);
    if (!cfg) throw new Error("该用户未配置企业微信通道");
    const msgSignature = query.get("msg_signature") ?? "";
    const timestamp = query.get("timestamp") ?? "";
    const nonce = query.get("nonce") ?? "";
    const echostr = query.get("echostr") ?? "";
    if (!msgSignature || !timestamp || !nonce || !echostr) {
      throw new Error("缺少回调校验参数");
    }
    if (!verifyWecomSignature(cfg.token, timestamp, nonce, echostr, msgSignature)) {
      throw new Error("企业微信回调签名校验失败");
    }
    return decryptWecomMessage(cfg.encodingAesKey, cfg.corpId, echostr);
  }

  async handleCallback(uid: string, query: URLSearchParams, rawXml: string): Promise<void> {
    const cfg = this.readConfig(uid);
    if (!cfg) throw new Error("该用户未配置企业微信通道");
    const outer = parseWecomXml(rawXml);
    const encrypt = outer.Encrypt ?? "";
    const msgSignature = query.get("msg_signature") ?? "";
    const timestamp = query.get("timestamp") ?? "";
    const nonce = query.get("nonce") ?? "";
    if (!encrypt || !msgSignature || !timestamp || !nonce) {
      throw new Error("回调报文缺少加密或签名字段");
    }
    if (!verifyWecomSignature(cfg.token, timestamp, nonce, encrypt, msgSignature)) {
      throw new Error("企业微信回调签名校验失败");
    }
    const innerXml = decryptWecomMessage(cfg.encodingAesKey, cfg.corpId, encrypt);
    if (!cfg.enabled) return;

    const msg = parseWecomXml(innerXml);
    const msgType = (msg.MsgType ?? "").toLowerCase();
    if (msgType === "event") return; // 关注/进入应用等事件暂不触发回合
    const fromUser = (msg.FromUserName ?? "").trim();
    if (!fromUser || !cfg.allowUsers.includes(fromUser)) return; // 非白名单 UserID 忽略

    const msgId = msg.MsgId ?? "";
    if (msgId !== "" && this.isDuplicateMsgId(uid, msgId)) return;

    this.deps.db.prepare("UPDATE wecom_binds SET last_inbound_ts = ? WHERE uid = ?").run(this.now(), uid);

    // 立即返回让 HTTP 回调在 <10ms 回空 200（企业微信硬限 5s），回合与媒体拉取后台异步执行
    let pending = this.pendingInbound.get(uid);
    if (!pending) {
      pending = new Set();
      this.pendingInbound.set(uid, pending);
    }
    const task = this.dispatchInbound(uid, cfg, fromUser, msg).catch((error) => {
      console.error("[wecom] 入站消息处理失败:", error instanceof Error ? error.message : error);
    });
    pending.add(task);
    void task.finally(() => {
      pending!.delete(task);
      if (pending!.size === 0 && this.pendingInbound.get(uid) === pending) this.pendingInbound.delete(uid);
    });
  }

  private isDuplicateMsgId(uid: string, msgId: string): boolean {
    let set = this.seenMsgIds.get(uid);
    if (!set) {
      set = new Set();
      this.seenMsgIds.set(uid, set);
    }
    if (set.has(msgId)) return true;
    set.add(msgId);
    if (set.size > MSG_ID_DEDUP_CAP) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    return false;
  }

  private async dispatchInbound(uid: string, cfg: DecryptedWecomConfig, fromUser: string, msg: Record<string, string>): Promise<void> {
    const msgType = (msg.MsgType ?? "").toLowerCase();
    if (msgType === "text") {
      const text = (msg.Content ?? "").trim();
      if (text === "") return;
      if (!text.startsWith("/")) {
        const steered = await this.trySteerTurn(uid, fromUser, text);
        if (steered) return;
      }
      await this.enqueueTurn(uid, () => this.runTurn(uid, fromUser, text, []));
      return;
    }
    if (msgType === "voice") {
      const text = (msg.Recognition ?? "").trim();
      if (text === "") {
        await this.pushToUser(uid, cfg, fromUser, "这条语音没能转写出文字——麻烦打字发我，或者在企业微信/微信插件里确认语音识别可用。");
        return;
      }
      if (!text.startsWith("/")) {
        const steered = await this.trySteerTurn(uid, fromUser, text);
        if (steered) return;
      }
      await this.enqueueTurn(uid, () => this.runTurn(uid, fromUser, text, []));
      return;
    }
    if (msgType === "image" || msgType === "file") {
      const mediaId = (msg.MediaId ?? "").trim();
      if (mediaId === "") return;
      const downloaded = await this.downloadMedia(uid, cfg, mediaId);
      if ("failure" in downloaded) {
        await this.pushToUser(uid, cfg, fromUser, downloaded.failure);
        return;
      }
      const block = this.mediaToBlock(msgType, downloaded.bytes, msg.Title || downloaded.fileName);
      if ("failure" in block) {
        await this.pushToUser(uid, cfg, fromUser, block.failure);
        return;
      }
      await this.enqueueTurn(uid, () => this.runTurn(uid, fromUser, "", [block.block]));
      return;
    }
    await this.pushToUser(uid, cfg, fromUser, `暂不支持「${msgType || "未知"}」消息类型，目前支持文字、语音、图片和文本文件。`);
  }

  private mediaToBlock(msgType: "image" | "file", bytes: Buffer, fileName?: string): { block: ContentBlock } | { failure: string } {
    if (msgType === "image") {
      const mediaType = sniffImageType(bytes);
      if (mediaType === null) return { failure: "收到不支持的图片格式（目前支持 PNG / JPEG / WebP / GIF）" };
      if (bytes.length > IMAGE_MAX_BYTES || bytes.length > ATTACHMENT_TOTAL_MAX_BYTES) {
        return { failure: `图片超过 ${Math.round(IMAGE_MAX_BYTES / 1024 / 1024)}MB 上限，压缩后再发` };
      }
      return { block: { type: "image", mediaType, data: bytes.toString("base64") } };
    }
    const decoded = decodeTextFile(bytes);
    if (!decoded.ok) return { failure: `文件「${fileName ?? "附件"}」是二进制文件，暂只支持文本类文件（txt / md / csv / 代码等）` };
    if (decoded.text.length > FILE_MAX_CHARS) return { failure: `文件「${fileName ?? "附件"}」超过 ${FILE_MAX_CHARS} 字上限，分段发或到网页端上传` };
    return {
      block: {
        type: "file",
        name: (fileName ?? "附件").slice(0, FILE_NAME_MAX),
        mediaType: mediaTypeForFileName(fileName),
        text: decoded.text,
      },
    };
  }

  private enqueueTurn<T>(uid: string, run: () => Promise<T>): Promise<T> {
    const prev = this.turnChains.get(uid) ?? Promise.resolve();
    const next = prev.then(run, run);
    this.turnChains.set(uid, next.then(() => undefined, () => undefined));
    return next;
  }

  private async runTurn(uid: string, replyToUser: string, text: string, attachments: ContentBlock[]): Promise<void> {
    await this.ensureFeed(uid);
    const cid = WECHAT_FEED_CID(uid);
    const agent = await this.deps.conversations.agent(uid, cid);
    const baseline = [...agent.sessionLog.readAll()].reverse().find((event) => event.type === "assistant/message")?.seq ?? -1;
    try {
      await this.deps.conversations.send(uid, cid, text, attachments);
    } catch (error) {
      if (error instanceof ModelNotMultimodalError) {
        await this.pushToWechat(uid, "当前模型不支持看图——到网页端「设置」里切换为多模态模型后再发。", replyToUser);
        return;
      }
      throw error;
    }
    await agent.whenIdle();
    const mark = Math.max(this.pushedUpTo.get(uid) ?? -1, baseline);
    const texts: string[] = [];
    let pushedSeq = mark;
    for (const event of agent.sessionLog.readAll()) {
      if (event.seq <= mark || event.type !== "assistant/message") continue;
      const segment = event.message.content
        .filter((b) => b.type === "text")
        .map((b) => (b as { text?: string }).text ?? "")
        .join("");
      if (segment !== "") texts.push(segment);
      pushedSeq = event.seq;
    }
    if (texts.length === 0) return;
    this.pushedUpTo.set(uid, pushedSeq); // 同步推进水位线，防与 steerTurnInner 并发双推
    const outcome = await this.pushToWechat(uid, texts.join("\n\n"), replyToUser);
    if (!outcome.delivered) {
      console.error(`[wecom] 回复推送失败（uid=${uid} reason=${outcome.reason}）:`, outcome.message ?? "");
    }
  }

  private async trySteerTurn(uid: string, replyToUser: string, text: string): Promise<boolean> {
    await this.ensureFeed(uid);
    const agent = await this.deps.conversations.agent(uid, WECHAT_FEED_CID(uid));
    if (agent.status !== "running") return false;
    void this.steerTurn(uid, replyToUser, text, agent).catch((error) => {
      console.error("[wecom] steer 插话失败:", error instanceof Error ? error.message : error);
    });
    return true;
  }

  private steerTurn(uid: string, replyToUser: string, text: string, agent: Agent): Promise<void> {
    const prev = this.steerChains.get(uid) ?? Promise.resolve();
    const next = prev.then(() => this.steerTurnInner(uid, replyToUser, text, agent));
    this.steerChains.set(uid, next.then(() => undefined, () => undefined));
    return next;
  }

  private async steerTurnInner(uid: string, replyToUser: string, text: string, agent: Agent): Promise<void> {
    const baseline = [...agent.sessionLog.readAll()].reverse().find((event) => event.type === "assistant/message")?.seq ?? -1;
    await this.deps.conversations.steer(uid, WECHAT_FEED_CID(uid), text);
    await agent.whenIdle();
    const mark = Math.max(this.pushedUpTo.get(uid) ?? -1, baseline);
    const texts: string[] = [];
    let pushedSeq = mark;
    for (const event of agent.sessionLog.readAll()) {
      if (event.seq <= mark || event.type !== "assistant/message") continue;
      const segment = event.message.content
        .filter((b) => b.type === "text")
        .map((b) => (b as { text?: string }).text ?? "")
        .join("");
      if (segment !== "") texts.push(segment);
      pushedSeq = event.seq;
    }
    if (texts.length === 0) return;
    this.pushedUpTo.set(uid, pushedSeq);
    const outcome = await this.pushToWechat(uid, texts.join("\n\n"), replyToUser);
    if (!outcome.delivered) {
      console.error(`[wecom] 插话回复推送失败（uid=${uid} reason=${outcome.reason}）:`, outcome.message ?? "");
    }
  }

  private async ensureFeed(uid: string): Promise<void> {
    if (this.feedEnsured.has(uid)) return;
    this.deps.db
      .prepare("INSERT OR IGNORE INTO conversations (cid, uid, title, pinned, created_ts) VALUES (?, ?, ?, 1, ?)")
      .run(WECHAT_FEED_CID(uid), uid, WECHAT_FEED_TITLE, this.now());
    this.feedEnsured.add(uid);
  }

  // ── access_token single-flight 缓存与主动发送 ──

  private async getAccessToken(uid: string, cfg: DecryptedWecomConfig, forceRefresh = false): Promise<string> {
    const now = this.now();
    if (!forceRefresh) {
      const cached = this.tokenCache.get(uid);
      if (cached && cached.expiresAt > now) return cached.token;
    }
    const inflight = this.tokenInFlight.get(uid);
    if (inflight && !forceRefresh) return inflight;

    let fetching!: Promise<string>;
    fetching = (async () => {
      const url = `${WECOM_API_BASE}/cgi-bin/gettoken?corpid=${encodeURIComponent(cfg.corpId)}&corpsecret=${encodeURIComponent(cfg.secret)}`;
      const res = await this.deps.env.fetch(url, { method: "GET", headers: {}, signal: AbortSignal.timeout(WECOM_HTTP_TIMEOUT_MS) });
      const rawText = await res.text();
      if (!res.ok) throw new Error(`wecom gettoken HTTP ${res.status}: ${rawText.slice(0, 200)}`);
      const json = JSON.parse(rawText) as { errcode?: number; errmsg?: string; access_token?: string; expires_in?: number };
      if ((json.errcode ?? 0) !== 0 || !json.access_token) {
        throw new Error(`wecom gettoken errcode=${json.errcode}: ${String(json.errmsg ?? "").slice(0, 200)}`);
      }
      const ttlMs = Math.max(60_000, (json.expires_in ?? 7200) * 1000 - TOKEN_REFRESH_LEAD_MS);
      if (this.tokenInFlight.get(uid) === fetching) {
        this.tokenCache.set(uid, { token: json.access_token, expiresAt: this.now() + ttlMs });
      }
      return json.access_token;
    })().finally(() => {
      if (this.tokenInFlight.get(uid) === fetching) this.tokenInFlight.delete(uid);
    });

    this.tokenInFlight.set(uid, fetching);
    return fetching;
  }

  private async downloadMedia(uid: string, cfg: DecryptedWecomConfig, mediaId: string): Promise<{ bytes: Buffer; fileName?: string } | { failure: string }> {
    const attempt = async (forceRefresh: boolean) => {
      const token = await this.getAccessToken(uid, cfg, forceRefresh);
      const url = `${WECOM_API_BASE}/cgi-bin/media/get?access_token=${encodeURIComponent(token)}&media_id=${encodeURIComponent(mediaId)}`;
      const res = await this.deps.env.fetch(url, { method: "GET", headers: {}, signal: AbortSignal.timeout(WECOM_MEDIA_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`wecom media HTTP ${res.status}`);
      const contentType = res.headers.get("content-type") ?? "";
      if (contentType.includes("application/json")) {
        const json = JSON.parse(await res.text()) as { errcode?: number; errmsg?: string };
        if (json.errcode !== undefined && WECOM_TOKEN_EXPIRED_CODES.has(json.errcode) && !forceRefresh) {
          this.tokenCache.delete(uid);
          return attempt(true);
        }
        throw new Error(`wecom media errcode=${json.errcode}: ${String(json.errmsg ?? "").slice(0, 120)}`);
      }
      const declaredLen = Number(res.headers.get("content-length") ?? "");
      if (Number.isFinite(declaredLen) && declaredLen > WECOM_DOWNLOAD_MAX_BYTES) {
        return { failure: "附件超过微信通道大小上限，没能接收" };
      }
      let bytes: Buffer;
      const body = (res as { body?: { getReader?: () => { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> } } | null }).body;
      if (body && typeof body.getReader === "function") {
        const reader = body.getReader();
        const chunks: Buffer[] = [];
        let total = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          total += value.byteLength;
          if (total > WECOM_DOWNLOAD_MAX_BYTES) {
            await reader.cancel().catch(() => undefined);
            return { failure: "附件超过微信通道大小上限，没能接收" };
          }
          chunks.push(Buffer.from(value));
        }
        bytes = Buffer.concat(chunks, total);
      } else {
        if (!res.arrayBuffer) throw new Error("env.fetch 响应不支持 arrayBuffer");
        bytes = Buffer.from(await res.arrayBuffer());
        if (bytes.length > WECOM_DOWNLOAD_MAX_BYTES) return { failure: "附件超过微信通道大小上限，没能接收" };
      }
      const fileName = fileNameFromDisposition(res.headers.get("content-disposition"));
      return { bytes, ...(fileName !== undefined ? { fileName } : {}) };
    };
    try {
      return await attempt(false);
    } catch (error) {
      console.error("[wecom] 媒体下载失败:", error instanceof Error ? error.message : error);
      return { failure: "附件下载失败，稍后重发一次试试" };
    }
  }

  private async sendSingleSegment(uid: string, cfg: DecryptedWecomConfig, toUser: string, content: string, retried = false): Promise<void> {
    const token = await this.getAccessToken(uid, cfg, retried);
    const url = `${WECOM_API_BASE}/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`;
    const body = JSON.stringify({
      touser: toUser,
      msgtype: "text",
      agentid: cfg.agentId,
      text: { content },
    });
    const res = await this.deps.env.fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      signal: AbortSignal.timeout(WECOM_HTTP_TIMEOUT_MS),
    });
    const rawText = await res.text();
    if (!res.ok) throw new Error(`wecom send HTTP ${res.status}: ${rawText.slice(0, 200)}`);
    const json = JSON.parse(rawText) as { errcode?: number; errmsg?: string };
    const code = json.errcode ?? 0;
    if (code !== 0) {
      if (WECOM_TOKEN_EXPIRED_CODES.has(code) && !retried) {
        this.tokenCache.delete(uid);
        await this.sendSingleSegment(uid, cfg, toUser, content, true);
        return;
      }
      const err = new Error(`wecom send errcode=${code}: ${String(json.errmsg ?? "").slice(0, 200)}`) as Error & { errcode?: number };
      err.errcode = code;
      throw err;
    }
  }

  private async pushToUser(uid: string, cfg: DecryptedWecomConfig, toUser: string, text: string): Promise<WecomPushOutcome> {
    try {
      const plain = formatWecomPlainText(text) || text;
      for (const segment of splitWecomSegments(plain, WECOM_SEND_MAX_BYTES)) {
        await this.sendSingleSegment(uid, cfg, toUser, segment);
      }
      this.deps.db.prepare("UPDATE wecom_binds SET last_push_ts = ?, last_push_err = NULL WHERE uid = ?").run(this.now(), uid);
      return { delivered: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = (error as { errcode?: number }).errcode;
      const isAuth = code !== undefined && (WECOM_TOKEN_EXPIRED_CODES.has(code) || code === 40013 || code === 60020);
      this.deps.db.prepare("UPDATE wecom_binds SET last_push_ts = ?, last_push_err = ? WHERE uid = ?").run(this.now(), message.slice(0, 200), uid);
      console.error("[wecom] 推送失败:", message);
      return { delivered: false, reason: isAuth ? "auth" : "error", message };
    }
  }

  /** 主动推送给绑定用户（任务通知/聊天回复共用；toUser 缺省取白名单首位） */
  async pushToWechat(uid: string, text: string, toUser?: string): Promise<WecomPushOutcome> {
    const cfg = this.readConfig(uid);
    if (!cfg) return { delivered: false, reason: "unbound" };
    if (!cfg.enabled) return { delivered: false, reason: "disabled" };
    const target = toUser || cfg.primaryUser;
    if (!target) return { delivered: false, reason: "unbound", message: "未配置接收消息的企业微信 UserID" };
    return this.pushToUser(uid, cfg, target, text);
  }

  async testSend(uid: string): Promise<WecomPushOutcome> {
    const cfg = this.readConfig(uid);
    if (!cfg) return { delivered: false, reason: "unbound", message: "请先保存企业微信配置" };
    const target = cfg.primaryUser;
    if (!target) return { delivered: false, reason: "unbound", message: "未配置允许互动的 UserID" };
    return this.pushToUser(uid, cfg, target, "✅ OpenPrism 企业微信插件通道测试成功！之后对话和定时提醒都会直达这里（无需 12 小时保活）。");
  }
}
