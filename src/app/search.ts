// 跨四域全局搜索（2026-12-26 P3：记忆 FTS5 + 账本 + 对话 + 通知，严格 uid 隔离）

import type { DatabaseSync } from "node:sqlite";
import { dateFromDayKey, dayKey } from "./fold";
import type { LedgerRecord } from "./ledger";
import type { MemoryStore } from "./memory";

export interface GlobalSearchResult {
  query: string;
  memories: { id: string; kind: string; content: string; date: string; route: string }[];
  ledger: { seq: number; kind: "event" | "plan"; title: string; snippet: string; date: string; route: string }[];
  conversations: { cid: string; title: string; snippet: string; date: string; route: string }[];
  notifications: { seq: number; snippet: string; date: string; route: string }[];
}

const GROUP_CAP = 8;

function escapeLike(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function makeSnippet(text: string, needle: string, maxLen = 120): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  const idx = clean.toLowerCase().indexOf(needle.toLowerCase());
  if (idx === -1) return `${clean.slice(0, maxLen)}…`;
  const start = Math.max(0, idx - 32);
  const end = Math.min(clean.length, start + maxLen);
  return `${start > 0 ? "…" : ""}${clean.slice(start, end)}${end < clean.length ? "…" : ""}`;
}

export function globalSearch(
  db: DatabaseSync,
  memory: MemoryStore,
  uid: string,
  records: LedgerRecord[],
  rawQuery: string,
  tz: number,
): GlobalSearchResult {
  const query = rawQuery.trim().slice(0, 100);
  if (query === "") {
    return { query: "", memories: [], ledger: [], conversations: [], notifications: [] };
  }
  const needle = query.toLowerCase();
  const likePattern = `%${escapeLike(needle)}%`;

  // 1. 记忆（优先原生 FTS5 BM25；无命中时补充字面子串兜底单字/英文前缀）
  const memHits = memory.recallFts(uid, query, GROUP_CAP);
  const memItems = memHits.length > 0 ? memory.getItemsByIds(uid, memHits.map((h) => h.id)) : [];
  const memories: GlobalSearchResult["memories"] = memItems
    .filter((m) => m.status === "active")
    .map((m) => ({
      id: m.id,
      kind: m.kind,
      content: makeSnippet(m.content, query),
      date: dateFromDayKey(dayKey(m.validFrom, tz)),
      route: "/memory",
    }));
  if (memories.length < GROUP_CAP) {
    const seen = new Set(memories.map((m) => m.id));
    const excludeIds = [...seen];
    const notInSql = excludeIds.length > 0 ? ` AND id NOT IN (${excludeIds.map(() => "?").join(",")})` : "";
    const fallbackRows = db
      .prepare(
        `SELECT id, kind, content, valid_from FROM memory_items WHERE uid = ? AND status = 'active' AND (LOWER(content) LIKE ? ESCAPE '\\' OR LOWER(topic) LIKE ? ESCAPE '\\')${notInSql} ORDER BY valid_from DESC LIMIT ?`,
      )
      .all(uid, likePattern, likePattern, ...excludeIds, GROUP_CAP - memories.length) as unknown as Array<{
      id: string;
      kind: string;
      content: string;
      valid_from: number;
    }>;
    for (const r of fallbackRows) {
      if (seen.has(r.id) || memories.length >= GROUP_CAP) continue;
      memories.push({
        id: r.id,
        kind: r.kind,
        content: makeSnippet(r.content, query),
        date: dateFromDayKey(dayKey(r.valid_from, tz)),
        route: "/memory",
      });
    }
  }

  // 2. 账本（未作废的流水与计划，含 Markdown details）
  const voided = new Set<number>();
  for (const r of records) {
    if (r.kind === "void") voided.add(r.targetSeq);
  }
  const ledgerMatches: GlobalSearchResult["ledger"] = [];
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const r = records[i]!;
    if (r.kind === "void" || voided.has(r.seq)) continue;
    if (r.kind === "event") {
      const hay = `${r.category} ${r.note ?? ""} ${r.unit ?? ""}`.toLowerCase();
      if (!hay.includes(needle)) continue;
      const d = dateFromDayKey(dayKey(r.time, tz));
      ledgerMatches.push({
        seq: r.seq,
        kind: "event",
        title: `${r.category}${r.value !== undefined ? ` ${r.value}${r.unit ?? ""}` : ""}`,
        snippet: makeSnippet(r.note ?? r.category, query),
        date: d,
        route: `/journal?date=${d}`,
      });
    } else if (r.kind === "plan") {
      const hay = `${r.title} ${r.details ?? ""}`.toLowerCase();
      if (!hay.includes(needle)) continue;
      const d = dateFromDayKey(dayKey(r.ts, tz));
      ledgerMatches.push({
        seq: r.seq,
        kind: "plan",
        title: r.title,
        snippet: makeSnippet(r.details ? r.details : `计划 · ${r.scope}`, query),
        date: d,
        route: "/today",
      });
    }
    if (ledgerMatches.length >= GROUP_CAP) break;
  }

  // 3. 对话（标题 + 消息内容，严格 JOIN conversations.uid = ?）
  const convSeen = new Set<string>();
  const conversations: GlobalSearchResult["conversations"] = [];
  const titleRows = db
    .prepare("SELECT cid, title, created_ts FROM conversations WHERE uid = ? AND LOWER(title) LIKE ? ESCAPE '\\' ORDER BY created_ts DESC LIMIT ?")
    .all(uid, likePattern, GROUP_CAP) as unknown as Array<{ cid: string; title: string; created_ts: number }>;
  for (const r of titleRows) {
    convSeen.add(r.cid);
    conversations.push({
      cid: r.cid,
      title: r.title || "未命名对话",
      snippet: "标题匹配",
      date: dateFromDayKey(dayKey(r.created_ts, tz)),
      route: `/chat/${encodeURIComponent(r.cid)}`,
    });
  }
  if (conversations.length < GROUP_CAP) {
    const excludedCids = [...convSeen];
    const notInCid = excludedCids.length > 0 ? ` AND e.cid NOT IN (${excludedCids.map(() => "?").join(",")})` : "";
    const msgRows = db
      .prepare(
        `SELECT e.cid, c.title, e.ts, e.event_json FROM conversation_events e
         JOIN conversations c ON c.cid = e.cid
         WHERE c.uid = ? AND e.type = 'message' AND LOWER(e.event_json) LIKE ? ESCAPE '\\'${notInCid}
         ORDER BY e.ts DESC LIMIT 120`,
      )
      .all(uid, likePattern, ...excludedCids) as unknown as Array<{
      cid: string;
      title: string;
      ts: number;
      event_json: string;
    }>;
    for (const r of msgRows) {
      if (convSeen.has(r.cid) || conversations.length >= GROUP_CAP) continue;
      let text = "";
      try {
        const parsed = JSON.parse(r.event_json) as { message?: { content?: unknown } };
        if (Array.isArray(parsed.message?.content)) {
          text = parsed.message.content
            .filter((b): b is { type: "text"; text: string } => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string")
            .map((b) => b.text)
            .join(" ");
        }
      } catch {
        continue;
      }
      if (!text.toLowerCase().includes(needle)) continue;
      convSeen.add(r.cid);
      conversations.push({
        cid: r.cid,
        title: r.title || (r.cid.startsWith("feed:") ? "定时汇报" : "对话"),
        snippet: makeSnippet(text, query),
        date: dateFromDayKey(dayKey(r.ts, tz)),
        route: `/chat/${encodeURIComponent(r.cid)}`,
      });
    }
  }

  // 4. 通知/简报
  const notifRows = db
    .prepare("SELECT seq, ts, text FROM notifications WHERE uid = ? AND LOWER(text) LIKE ? ESCAPE '\\' ORDER BY ts DESC LIMIT ?")
    .all(uid, likePattern, GROUP_CAP) as unknown as Array<{ seq: number; ts: number; text: string }>;
  const notifications: GlobalSearchResult["notifications"] = notifRows.map((n) => {
    const d = dateFromDayKey(dayKey(n.ts, tz));
    return {
      seq: n.seq,
      snippet: makeSnippet(n.text, query),
      date: d,
      route: `/journal?date=${d}`,
    };
  });

  return { query, memories, ledger: ledgerMatches, conversations, notifications };
}
