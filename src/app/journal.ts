// 生活志（2026-12-26 P2：确定性 0-token 编年史，严守 uid 隔离）
// 四座内容岛：日胶囊（账本/对话/照片/记忆/通知）+ 周期刊（ISO 周刊 / 月刊）+ 产物架（技能产物 + 计划执行指南）。

import type { DatabaseSync } from "node:sqlite";
import { dateFromDayKey, DAY_MS, dayKey, isHabitPlan, localParts } from "./fold";
import type { CheckinRecord, FlowRecord, LedgerRecord, PlanRecord } from "./ledger";
import type { MemoryStore } from "./memory";
import type { NotificationStore } from "./notify";

const ARTIFACT_LINE_RE = /^〔artifact〕([^|\n]+)\|([^|\n]+)\|([^|\n]+)\|([^|\n]+)\|(\d+)$/gm;

function parseDateStrToDayKey(dateStr: string): number {
  const [y, m, d] = dateStr.split("-").map(Number);
  return Math.floor(Date.UTC(y!, (m ?? 1) - 1, d ?? 1) / DAY_MS);
}

export function isValidCalendarDate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  return dateFromDayKey(parseDateStrToDayKey(dateStr)) === dateStr;
}

/** ISO 周标识（YYYY-Www）与该周起止 dayKey（周一至周日） */
export function isoWeekKeyFromDayKey(dk: number): string {
  const d = new Date(dk * DAY_MS);
  const day = d.getUTCDay() || 7;
  const thursday = new Date(d.getTime() + (4 - day) * DAY_MS);
  const yearStart = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((thursday.getTime() - yearStart.getTime()) / DAY_MS + 1) / 7);
  return `${thursday.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

export function isoWeekBounds(weekKeyStr: string): { startK: number; endK: number } | null {
  const m = /^(\d{4})-W(0[1-9]|[1-4]\d|5[0-3])$/.exec(weekKeyStr);
  if (!m) return null;
  const year = Number(m[1]);
  const week = Number(m[2]);
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4Day = jan4.getUTCDay() || 7;
  const week1Monday = jan4.getTime() - (jan4Day - 1) * DAY_MS;
  const startK = Math.floor(week1Monday / DAY_MS) + (week - 1) * 7;
  if (isoWeekKeyFromDayKey(startK) !== weekKeyStr) return null;
  return { startK, endK: startK + 6 };
}

export function monthBounds(monthKeyStr: string): { startK: number; endK: number } | null {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(monthKeyStr);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]) - 1;
  const startK = Math.floor(Date.UTC(year, month, 1) / DAY_MS);
  const endK = Math.floor(Date.UTC(year, month + 1, 0) / DAY_MS);
  return { startK, endK };
}

function dayRangeTs(startK: number, endK: number, tz: number): { startTs: number; endTs: number } {
  return {
    startTs: startK * DAY_MS - tz * 60000,
    endTs: (endK + 1) * DAY_MS - tz * 60000,
  };
}

function liveLedger(records: LedgerRecord[]): {
  flows: FlowRecord[];
  plans: PlanRecord[];
  checkins: CheckinRecord[];
  planTitleById: Map<string, string>;
} {
  const voided = new Set<number>();
  for (const r of records) {
    if (r.kind === "void") voided.add(r.targetSeq);
  }
  const flows: FlowRecord[] = [];
  const plans: PlanRecord[] = [];
  const checkins: CheckinRecord[] = [];
  const planTitleById = new Map<string, string>();
  for (const r of records) {
    if (r.kind === "void" || voided.has(r.seq)) continue;
    if (r.kind === "event") flows.push(r);
    else if (r.kind === "plan") {
      plans.push(r);
      planTitleById.set(r.planId, r.title);
    } else if (r.kind === "checkin" && r.done) checkins.push(r);
  }
  return { flows, plans, checkins, planTitleById };
}

interface EventJoinRow {
  cid: string;
  seq: number;
  type: string;
  ts: number;
  role: string | null;
  event_json: string;
  title: string;
}

function extractTextFromBlocks(blocks: unknown): string {
  if (!Array.isArray(blocks)) return "";
  const parts: string[] = [];
  for (const b of blocks) {
    if (typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text") {
      const t = (b as { text?: unknown }).text;
      if (typeof t === "string" && t.trim() !== "") parts.push(t.trim());
    }
  }
  return parts.join(" ");
}

function extractBlobRefs(blocks: unknown): Array<{ ref: string; mediaType: string }> {
  if (!Array.isArray(blocks)) return [];
  const out: Array<{ ref: string; mediaType: string }> = [];
  for (const b of blocks) {
    if (typeof b === "object" && b !== null && (b as { type?: unknown }).type === "image") {
      const rec = b as { blobRef?: unknown; mediaType?: unknown };
      if (typeof rec.blobRef === "string" && /^[0-9a-f]{64}$/.test(rec.blobRef)) {
        out.push({ ref: rec.blobRef, mediaType: typeof rec.mediaType === "string" ? rec.mediaType : "image/png" });
      }
    }
  }
  return out;
}

export interface JournalIndexDate {
  date: string;
  flows: number;
  checkins: number;
  messages: number;
  photos: number;
}

export interface JournalIndexView {
  activeDates: JournalIndexDate[];
  weeks: string[];
  months: string[];
}

export function listJournalIndex(
  db: DatabaseSync,
  uid: string,
  records: LedgerRecord[],
  now: number,
  tz: number,
): JournalIndexView {
  const { flows, checkins } = liveLedger(records);
  const todayK = dayKey(now, tz);
  const minK = todayK - 89;
  const byDay = new Map<number, { flows: number; checkins: number; messages: number; photos: number }>();
  const touch = (dk: number) => {
    let entry = byDay.get(dk);
    if (!entry) {
      entry = { flows: 0, checkins: 0, messages: 0, photos: 0 };
      byDay.set(dk, entry);
    }
    return entry;
  };
  for (const f of flows) {
    const dk = dayKey(f.time, tz);
    if (dk >= minK && dk <= todayK) touch(dk).flows += 1;
  }
  for (const c of checkins) {
    const dk = dayKey(c.at, tz);
    if (dk >= minK && dk <= todayK) touch(dk).checkins += 1;
  }
  const { startTs, endTs } = dayRangeTs(minK, todayK, tz);
  const msgRows = db
    .prepare(
      `SELECT e.ts, e.event_json FROM conversation_events e
       JOIN conversations c ON c.cid = e.cid
       WHERE c.uid = ? AND e.type = 'message' AND e.ts >= ? AND e.ts < ?`,
    )
    .all(uid, startTs, endTs) as unknown as Array<{ ts: number; event_json: string }>;
  for (const row of msgRows) {
    const dk = dayKey(row.ts, tz);
    const entry = touch(dk);
    entry.messages += 1;
    try {
      const parsed = JSON.parse(row.event_json) as { message?: { content?: unknown } };
      entry.photos += extractBlobRefs(parsed.message?.content).length;
    } catch {
      // 损坏事件跳过图片计数
    }
  }
  const activeDates: JournalIndexDate[] = [...byDay.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([dk, v]) => ({ date: dateFromDayKey(dk), ...v }));

  const weeks: string[] = [];
  for (let i = 0; i < 12; i += 1) {
    const wk = isoWeekKeyFromDayKey(todayK - i * 7);
    if (!weeks.includes(wk)) weeks.push(wk);
  }
  const p = localParts(now, tz);
  const months: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    const d = new Date(Date.UTC(p.year, p.month - i, 1));
    months.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
  }
  return { activeDates, weeks, months };
}

export interface DayCapsuleHighlight {
  cid: string;
  convTitle: string;
  role: string;
  ts: number;
  snippet: string;
}

export interface DayCapsulePhoto {
  cid: string;
  ref: string;
  mediaType: string;
  url: string;
  ts: number;
}

export interface DayCapsuleView {
  date: string;
  flows: { seq: number; time: number; category: string; note?: string; value?: number; unit?: string }[];
  checkins: { seq: number; planId: string; title: string; at: number }[];
  highlights: DayCapsuleHighlight[];
  photos: DayCapsulePhoto[];
  memories: { id: string; kind: string; content: string; validFrom: number }[];
  notifications: { seq: number; ts: number; kind: string; text: string }[];
}

export async function dayCapsule(
  db: DatabaseSync,
  memory: MemoryStore,
  notifications: NotificationStore,
  uid: string,
  records: LedgerRecord[],
  dateStr: string,
  tz: number,
): Promise<DayCapsuleView> {
  const dk = parseDateStrToDayKey(dateStr);
  const { startTs, endTs } = dayRangeTs(dk, dk, tz);
  const { flows, checkins, planTitleById } = liveLedger(records);

  const dayFlows = flows
    .filter((f) => dayKey(f.time, tz) === dk)
    .sort((a, b) => a.time - b.time || a.seq - b.seq)
    .map((f) => ({
      seq: f.seq,
      time: f.time,
      category: f.category,
      ...(f.note !== undefined ? { note: f.note } : {}),
      ...(f.value !== undefined ? { value: f.value } : {}),
      ...(f.unit !== undefined ? { unit: f.unit } : {}),
    }));

  const dayCheckins = checkins
    .filter((c) => dayKey(c.at, tz) === dk)
    .sort((a, b) => a.at - b.at || a.seq - b.seq)
    .map((c) => ({
      seq: c.seq,
      planId: c.planId,
      title: planTitleById.get(c.planId) ?? c.planId,
      at: c.at,
    }));

  const evRows = db
    .prepare(
      `SELECT e.cid, e.seq, e.type, e.ts, e.role, e.event_json, c.title
       FROM conversation_events e
       JOIN conversations c ON c.cid = e.cid
       WHERE c.uid = ? AND e.type = 'message' AND e.ts >= ? AND e.ts < ?
       ORDER BY e.ts, e.seq`,
    )
    .all(uid, startTs, endTs) as unknown as EventJoinRow[];

  const highlights: DayCapsuleHighlight[] = [];
  const photos: DayCapsulePhoto[] = [];
  const seenRefs = new Set<string>();
  for (const row of evRows) {
    let content: unknown;
    let role = row.role ?? "user";
    try {
      const parsed = JSON.parse(row.event_json) as { message?: { role?: string; content?: unknown } };
      content = parsed.message?.content;
      if (parsed.message?.role) role = parsed.message.role;
    } catch {
      continue;
    }
    for (const img of extractBlobRefs(content)) {
      if (seenRefs.has(img.ref)) continue;
      seenRefs.add(img.ref);
      photos.push({
        cid: row.cid,
        ref: img.ref,
        mediaType: img.mediaType,
        url: `/api/conversations/${encodeURIComponent(row.cid)}/blobs/${img.ref}`,
        ts: row.ts,
      });
    }
    const text = extractTextFromBlocks(content);
    if (text !== "" && highlights.length < 24) {
      highlights.push({
        cid: row.cid,
        convTitle: row.title || (row.cid.startsWith("feed:") ? "定时汇报" : "对话"),
        role,
        ts: row.ts,
        snippet: text.length > 260 ? `${text.slice(0, 260)}…` : text,
      });
    }
  }

  const dayMems = (
    db
      .prepare(
        "SELECT id, kind, content, valid_from FROM memory_items WHERE uid = ? AND status = 'active' AND valid_from >= ? AND valid_from < ? ORDER BY valid_from DESC",
      )
      .all(uid, startTs, endTs) as unknown as Array<{ id: string; kind: string; content: string; valid_from: number }>
  ).map((m) => ({ id: m.id, kind: m.kind, content: m.content, validFrom: m.valid_from }));

  const allNotifs = await notifications.list(uid);
  const dayNotifs = allNotifs
    .filter((n) => dayKey(n.ts, tz) === dk)
    .map((n) => ({ seq: n.seq, ts: n.ts, kind: n.kind, text: n.text }));

  return {
    date: dateStr,
    flows: dayFlows,
    checkins: dayCheckins,
    highlights,
    photos,
    memories: dayMems,
    notifications: dayNotifs,
  };
}

export interface PeriodEditionView {
  kind: "week" | "month";
  key: string;
  periodLabel: string;
  startDate: string;
  endDate: string;
  summary: {
    activeDays: number;
    totalDays: number;
    flows: number;
    checkins: number;
    memoriesAdded: number;
    photos: number;
  };
  topCategories: { category: string; count: number; total: number | null; unit?: string }[];
  habitSummary: { planId: string; title: string; doneDays: number; scope: string }[];
  notableMoments: { date: string; kind: "milestone" | "brief" | "memory"; text: string }[];
  newMemories: { id: string; kind: string; content: string; validFrom: number }[];
  photoRefs: DayCapsulePhoto[];
}

export async function periodEdition(
  db: DatabaseSync,
  memory: MemoryStore,
  notifications: NotificationStore,
  uid: string,
  records: LedgerRecord[],
  opts: { kind: "week" | "month"; key: string; tz: number },
): Promise<PeriodEditionView | null> {
  const bounds = opts.kind === "week" ? isoWeekBounds(opts.key) : monthBounds(opts.key);
  if (!bounds) return null;
  const { startK, endK } = bounds;
  const { startTs, endTs } = dayRangeTs(startK, endK, opts.tz);
  const { flows, plans, checkins, planTitleById } = liveLedger(records);

  const inFlows = flows.filter((f) => {
    const dk = dayKey(f.time, opts.tz);
    return dk >= startK && dk <= endK;
  });
  const inCheckins = checkins.filter((c) => {
    const dk = dayKey(c.at, opts.tz);
    return dk >= startK && dk <= endK;
  });

  const activeSet = new Set<number>();
  const catMap = new Map<string, { count: number; total: number; valCount: number; unit?: string; mixed: boolean }>();
  for (const f of inFlows) {
    activeSet.add(dayKey(f.time, opts.tz));
    const entry = catMap.get(f.category) ?? { count: 0, total: 0, valCount: 0, mixed: false };
    entry.count += 1;
    if (f.value !== undefined) {
      const u = f.unit?.trim();
      if (entry.valCount === 0) {
        entry.unit = u || undefined;
        entry.total += f.value;
        entry.valCount += 1;
      } else if ((entry.unit ?? "").toLowerCase() === (u ?? "").toLowerCase()) {
        entry.total += f.value;
        entry.valCount += 1;
      } else {
        entry.mixed = true;
      }
    }
    catMap.set(f.category, entry);
  }
  const topCategories = [...catMap.entries()]
    .map(([category, v]) => ({
      category,
      count: v.count,
      total: v.valCount > 0 && !v.mixed ? Math.round(v.total * 100) / 100 : null,
      ...(v.unit && !v.mixed ? { unit: v.unit } : {}),
    }))
    .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category))
    .slice(0, 6);

  const habitDaySets = new Map<string, Set<number>>();
  for (const c of inCheckins) {
    const dk = dayKey(c.at, opts.tz);
    activeSet.add(dk);
    let set = habitDaySets.get(c.planId);
    if (!set) {
      set = new Set();
      habitDaySets.set(c.planId, set);
    }
    set.add(dk);
  }
  const habitPlans = plans.filter(isHabitPlan);
  const habitSummary = habitPlans
    .map((hp) => ({
      planId: hp.planId,
      title: hp.title,
      doneDays: habitDaySets.get(hp.planId)?.size ?? 0,
      scope: hp.scope,
    }))
    .sort((a, b) => b.doneDays - a.doneDays || a.title.localeCompare(b.title))
    .slice(0, 8);

  const rawMems = db
    .prepare(
      "SELECT id, kind, content, valid_from FROM memory_items WHERE uid = ? AND status = 'active' AND valid_from >= ? AND valid_from < ? ORDER BY valid_from DESC",
    )
    .all(uid, startTs, endTs) as unknown as Array<{ id: string; kind: string; content: string; valid_from: number }>;
  const totalMemoriesAdded = rawMems.length;
  const newMemories = rawMems
    .slice(0, 12)
    .map((m) => ({ id: m.id, kind: m.kind, content: m.content, validFrom: m.valid_from }));

  const allNotifs = await notifications.list(uid);
  const periodNotifs = allNotifs.filter((n) => {
    const dk = dayKey(n.ts, opts.tz);
    return dk >= startK && dk <= endK;
  });

  const notableMoments: PeriodEditionView["notableMoments"] = [];
  for (const n of periodNotifs.slice(-3)) {
    notableMoments.push({
      date: dateFromDayKey(dayKey(n.ts, opts.tz)),
      kind: "brief",
      text: n.text.length > 200 ? `${n.text.slice(0, 200)}…` : n.text,
    });
  }
  for (const m of newMemories.slice(0, 3)) {
    notableMoments.push({
      date: dateFromDayKey(dayKey(m.validFrom, opts.tz)),
      kind: "memory",
      text: m.content,
    });
  }
  if (inCheckins.length > 0 && notableMoments.length < 6) {
    const latest = inCheckins.reduce((a, b) => (b.at >= a.at ? b : a));
    notableMoments.push({
      date: dateFromDayKey(dayKey(latest.at, opts.tz)),
      kind: "milestone",
      text: `完成「${planTitleById.get(latest.planId) ?? latest.planId}」`,
    });
  }

  const photoRows = db
    .prepare(
      `SELECT e.cid, e.ts, e.event_json FROM conversation_events e
       JOIN conversations c ON c.cid = e.cid
       WHERE c.uid = ? AND e.type = 'message' AND e.ts >= ? AND e.ts < ?
       ORDER BY e.ts DESC`,
    )
    .all(uid, startTs, endTs) as unknown as Array<{ cid: string; ts: number; event_json: string }>;
  const photoRefs: DayCapsulePhoto[] = [];
  const seenRefs = new Set<string>();
  for (const row of photoRows) {
    try {
      const parsed = JSON.parse(row.event_json) as { message?: { content?: unknown } };
      for (const img of extractBlobRefs(parsed.message?.content)) {
        if (seenRefs.has(img.ref)) continue;
        seenRefs.add(img.ref);
        if (photoRefs.length < 12) {
          photoRefs.push({
            cid: row.cid,
            ref: img.ref,
            mediaType: img.mediaType,
            url: `/api/conversations/${encodeURIComponent(row.cid)}/blobs/${img.ref}`,
            ts: row.ts,
          });
        }
      }
    } catch {
      continue;
    }
  }
  const totalPhotos = seenRefs.size;

  return {
    kind: opts.kind,
    key: opts.key,
    periodLabel: opts.kind === "week" ? `${opts.key} 周刊` : `${opts.key} 月刊`,
    startDate: dateFromDayKey(startK),
    endDate: dateFromDayKey(endK),
    summary: {
      activeDays: activeSet.size,
      totalDays: endK - startK + 1,
      flows: inFlows.length,
      checkins: inCheckins.length,
      memoriesAdded: totalMemoriesAdded,
      photos: totalPhotos,
    },
    topCategories,
    habitSummary,
    notableMoments,
    newMemories,
    photoRefs,
  };
}

export interface ArtifactItem {
  skillId: string;
  ref: string;
  name: string;
  mediaType: string;
  size: number;
  cid: string;
  ts: number;
}

export interface PlanGuideItem {
  planId: string;
  title: string;
  scope: PlanRecord["scope"];
  details: string;
  ts: number;
}

export interface ArtifactsView {
  artifacts: ArtifactItem[];
  planGuides: PlanGuideItem[];
}

export function listArtifacts(db: DatabaseSync, uid: string, records: LedgerRecord[]): ArtifactsView {
  const rows = db
    .prepare(
      `SELECT e.cid, e.ts, e.event_json FROM conversation_events e
       JOIN conversations c ON c.cid = e.cid
       WHERE c.uid = ? AND e.type = 'tool/result' AND e.event_json LIKE '%〔artifact〕%'
       ORDER BY e.ts DESC LIMIT 200`,
    )
    .all(uid) as unknown as Array<{ cid: string; ts: number; event_json: string }>;

  const artifacts: ArtifactItem[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    let text = "";
    try {
      const parsed = JSON.parse(row.event_json) as { content?: unknown };
      text = extractTextFromBlocks(parsed.content);
    } catch {
      continue;
    }
    if (!text.includes("〔artifact〕")) continue;
    ARTIFACT_LINE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = ARTIFACT_LINE_RE.exec(text)) !== null) {
      const key = `${m[1]}|${m[2]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      artifacts.push({
        skillId: m[1]!,
        ref: m[2]!,
        name: m[3]!,
        mediaType: m[4]!,
        size: Number(m[5]),
        cid: row.cid,
        ts: row.ts,
      });
    }
  }

  const { plans } = liveLedger(records);
  const planGuides: PlanGuideItem[] = plans
    .filter((p): p is PlanRecord & { details: string } => typeof p.details === "string" && p.details.trim() !== "")
    .sort((a, b) => b.ts - a.ts)
    .map((p) => ({
      planId: p.planId,
      title: p.title,
      scope: p.scope,
      details: p.details,
      ts: p.ts,
    }));

  return { artifacts, planGuides };
}
