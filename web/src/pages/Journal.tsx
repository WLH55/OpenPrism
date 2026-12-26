// 生活志（2026-12-26 P2：日胶囊 / 周刊月刊 / 产物架，支持 ?tab=edition&date=YYYY-MM-DD 深链）

import { useCallback, useEffect, useRef, useState } from "react";
import {
  apiJournal,
  type ArtifactsViewLoose,
  type DayCapsuleLoose,
  type JournalIndexLoose,
  type PeriodEditionLoose,
} from "../api";
import { fmtValue } from "../charts/utils";
import { useLightbox } from "../lightbox";
import { Markdown } from "../markdown";

export type JournalTab = "day" | "edition" | "artifacts";

function localToday(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function hhmm(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function Journal({
  initialTab = "day",
  initialDate,
}: {
  initialTab?: JournalTab;
  initialDate?: string;
}) {
  const openLightbox = useLightbox();
  const [tab, setTab] = useState<JournalTab>(initialTab);
  const [index, setIndex] = useState<JournalIndexLoose | null>(null);
  const [date, setDate] = useState<string>(initialDate && /^\d{4}-\d{2}-\d{2}$/.test(initialDate) ? initialDate : localToday());
  const [capsule, setCapsule] = useState<DayCapsuleLoose | null>(null);
  const [editionKind, setEditionKind] = useState<"week" | "month">("week");
  const [editionKey, setEditionKey] = useState<string>("");
  const [edition, setEdition] = useState<PeriodEditionLoose | null>(null);
  const [artifacts, setArtifacts] = useState<ArtifactsViewLoose | null>(null);
  const [expandedGuide, setExpandedGuide] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const dayReqRef = useRef(0);
  const edReqRef = useRef(0);
  const artReqRef = useRef(0);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    if (initialDate && /^\d{4}-\d{2}-\d{2}$/.test(initialDate)) setDate(initialDate);
  }, [initialDate]);

  useEffect(() => {
    void apiJournal
      .index()
      .then((idx) => {
        setIndex(idx);
        setEditionKey((prev) => prev || idx.weeks[0] || "");
      })
      .catch((e) => setError(String((e as Error).message)));
  }, []);

  const loadDay = useCallback(async (d: string) => {
    const reqId = ++dayReqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await apiJournal.day(d);
      if (reqId === dayReqRef.current) setCapsule(res);
    } catch (e) {
      if (reqId === dayReqRef.current) setError(String((e as Error).message));
    } finally {
      if (reqId === dayReqRef.current) setLoading(false);
    }
  }, []);

  const loadEdition = useCallback(async (kind: "week" | "month", key: string) => {
    if (!key) return;
    const reqId = ++edReqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await apiJournal.edition(kind, key);
      if (reqId === edReqRef.current) setEdition(res);
    } catch (e) {
      if (reqId === edReqRef.current) setError(String((e as Error).message));
    } finally {
      if (reqId === edReqRef.current) setLoading(false);
    }
  }, []);

  const loadArtifacts = useCallback(async () => {
    const reqId = ++artReqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await apiJournal.artifacts();
      if (reqId === artReqRef.current) setArtifacts(res);
    } catch (e) {
      if (reqId === artReqRef.current) setError(String((e as Error).message));
    } finally {
      if (reqId === artReqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (tab === "day") void loadDay(date);
    else if (tab === "edition" && editionKey) void loadEdition(editionKind, editionKey);
    else if (tab === "artifacts") void loadArtifacts();
  }, [tab, date, editionKind, editionKey, loadDay, loadEdition, loadArtifacts]);

  const switchEditionKind = (next: "week" | "month") => {
    setEditionKind(next);
    const list = next === "week" ? index?.weeks : index?.months;
    setEditionKey(list?.[0] ?? "");
  };

  return (
    <div className="mx-auto max-w-3xl px-4 py-6">
      <header className="mb-4">
        <h1 className="text-2xl font-semibold tracking-tight text-ink">生活志</h1>
        <p className="mt-0.5 text-xs text-ink3">把分散在记录、打卡、对话、照片与记忆里的片段装订成日胶囊与周期刊</p>
      </header>

      <div className="mb-5 flex items-center gap-1 border-b border-line pb-px">
        {(
          [
            ["day", "日胶囊"],
            ["edition", "周刊 / 月刊"],
            ["artifacts", "产物架"],
          ] as const
        ).map(([k, label]) => (
          <button
            key={k}
            type="button"
            onClick={() => setTab(k)}
            className={`border-b-2 px-3.5 py-2 text-sm transition ${
              tab === k ? "border-accent font-semibold text-ink" : "border-transparent text-ink3 hover:text-ink"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {error && (
        <div className="mb-4 flex items-center justify-between rounded-xl border border-warm/40 bg-warm2/40 px-4 py-3 text-sm text-ink">
          <span>加载失败：{error}</span>
          <button
            type="button"
            onClick={() => {
              if (tab === "day") void loadDay(date);
              else if (tab === "edition") void loadEdition(editionKind, editionKey);
              else void loadArtifacts();
            }}
            className="rounded-lg bg-accent2 px-3 py-1 text-xs font-medium text-white"
          >
            重试
          </button>
        </div>
      )}

      {tab === "day" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="date"
              value={date}
              onChange={(e) => {
                if (/^\d{4}-\d{2}-\d{2}$/.test(e.target.value)) setDate(e.target.value);
              }}
              className="num rounded-lg border border-line bg-surface px-3 py-1.5 text-sm text-ink outline-none focus:border-accent"
            />
            <div className="flex flex-wrap gap-1.5">
              {(index?.activeDates ?? []).slice(0, 7).map((ad) => (
                <button
                  key={ad.date}
                  type="button"
                  onClick={() => setDate(ad.date)}
                  className={`num rounded-full px-2.5 py-1 text-xs transition ${
                    date === ad.date ? "bg-accent2 font-medium text-white" : "border border-line bg-surface text-ink2 hover:text-ink"
                  }`}
                >
                  {ad.date.slice(5)}
                  {ad.photos > 0 ? " 📷" : ""}
                </button>
              ))}
            </div>
          </div>

          {loading && !capsule && <div className="py-12 text-center text-sm text-ink3">加载日胶囊中…</div>}

          {capsule && (
            <>
              {/* 照片墙 */}
              {capsule.photos.length > 0 && (
                <section className="rounded-xl border border-line bg-surface p-4">
                  <h2 className="mb-2.5 text-sm font-semibold text-ink">影像（{capsule.photos.length}）</h2>
                  <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
                    {capsule.photos.map((ph) => (
                      <button
                        key={ph.ref}
                        type="button"
                        onClick={() => openLightbox({ src: ph.url, name: `${capsule.date} ${hhmm(ph.ts)}` })}
                        className="aspect-square overflow-hidden rounded-lg border border-line bg-surface2 transition hover:opacity-90"
                      >
                        <img src={ph.url} alt="" className="h-full w-full object-cover" loading="lazy" />
                      </button>
                    ))}
                  </div>
                </section>
              )}

              {/* 账本与打卡 */}
              <section className="rounded-xl border border-line bg-surface p-4">
                <h2 className="mb-2.5 text-sm font-semibold text-ink">
                  行动与记录（{capsule.checkins.length} 打卡 · {capsule.flows.length} 流水）
                </h2>
                {capsule.checkins.length === 0 && capsule.flows.length === 0 ? (
                  <p className="text-xs text-ink3">这一天没有记录或打卡</p>
                ) : (
                  <div className="space-y-2 text-xs">
                    {capsule.checkins.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {capsule.checkins.map((c) => (
                          <span key={c.seq} className="rounded-full bg-accent3 px-2.5 py-1 text-accent">
                            ✓ {c.title} <span className="num opacity-70">{hhmm(c.at)}</span>
                          </span>
                        ))}
                      </div>
                    )}
                    {capsule.flows.map((f) => (
                      <div key={f.seq} className="flex items-center justify-between gap-2 rounded-lg bg-surface2/60 px-3 py-2">
                        <span className="min-w-0 flex-1 truncate text-ink">
                          <span className="mr-1.5 text-ink3">{f.category}</span>
                          {f.note ?? ""}
                        </span>
                        <span className="num shrink-0 text-ink2">
                          {f.value !== undefined ? fmtValue(f.value, f.unit) : hhmm(f.time)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* 新记忆与通知 */}
              {(capsule.memories.length > 0 || capsule.notifications.length > 0) && (
                <section className="rounded-xl border border-line bg-surface p-4">
                  <h2 className="mb-2.5 text-sm font-semibold text-ink">沉淀与简报</h2>
                  <div className="space-y-2 text-xs">
                    {capsule.memories.map((m) => (
                      <div key={m.id} className="rounded-lg bg-accent3/40 px-3 py-2 text-ink2">
                        <span className="mr-1.5 font-medium text-accent">新记忆</span>
                        {m.content}
                      </div>
                    ))}
                    {capsule.notifications.map((n) => (
                      <div key={n.seq} className="rounded-lg bg-surface2/60 px-3 py-2 text-ink2">
                        <div className="mb-1 text-[10px] text-ink3 num">{hhmm(n.ts)} · 简报/提醒</div>
                        <div className="line-clamp-4 whitespace-pre-wrap">{n.text}</div>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {/* 对话高光 */}
              {capsule.highlights.length > 0 && (
                <section className="rounded-xl border border-line bg-surface p-4">
                  <h2 className="mb-2.5 text-sm font-semibold text-ink">对话片段（{capsule.highlights.length}）</h2>
                  <div className="space-y-2 text-xs">
                    {capsule.highlights.map((h, i) => (
                      <div key={`${h.cid}-${i}`} className="rounded-lg bg-surface2/50 px-3 py-2">
                        <div className="mb-0.5 flex items-center justify-between text-[10px] text-ink3">
                          <span>
                            {h.role === "user" ? "我" : "助手"} · {h.convTitle}
                          </span>
                          <span className="num">{hhmm(h.ts)}</span>
                        </div>
                        <p className="whitespace-pre-wrap break-words text-ink2">{h.snippet}</p>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      )}

      {tab === "edition" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-full border border-line bg-surface p-0.5 text-xs">
              <button
                type="button"
                onClick={() => switchEditionKind("week")}
                className={`rounded-full px-3 py-1 transition ${editionKind === "week" ? "bg-accent2 font-medium text-white" : "text-ink2"}`}
              >
                周刊
              </button>
              <button
                type="button"
                onClick={() => switchEditionKind("month")}
                className={`rounded-full px-3 py-1 transition ${editionKind === "month" ? "bg-accent2 font-medium text-white" : "text-ink2"}`}
              >
                月刊
              </button>
            </div>
            <select
              value={editionKey}
              onChange={(e) => setEditionKey(e.target.value)}
              className="num rounded-lg border border-line bg-surface px-3 py-1.5 text-xs text-ink outline-none focus:border-accent"
            >
              {(editionKind === "week" ? index?.weeks ?? [] : index?.months ?? []).map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </div>

          {loading && !edition && <div className="py-12 text-center text-sm text-ink3">装订期刊中…</div>}

          {edition && (
            <article className="space-y-5 rounded-2xl border border-line bg-surface p-6">
              <div className="border-b border-line pb-4">
                <div className="text-[11px] uppercase tracking-widest text-accent">OPENPRISM EDITION</div>
                <h2 className="mt-1 text-xl font-semibold text-ink">{edition.periodLabel}</h2>
                <div className="num mt-0.5 text-xs text-ink3">
                  {edition.startDate} — {edition.endDate}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div className="rounded-lg bg-surface2/60 p-3 text-center">
                  <div className="text-[11px] text-ink3">活跃天数</div>
                  <div className="num mt-1 text-xl font-semibold text-ink">
                    {edition.summary.activeDays}/{edition.summary.totalDays}
                  </div>
                </div>
                <div className="rounded-lg bg-surface2/60 p-3 text-center">
                  <div className="text-[11px] text-ink3">打卡</div>
                  <div className="num mt-1 text-xl font-semibold text-accent">{edition.summary.checkins}</div>
                </div>
                <div className="rounded-lg bg-surface2/60 p-3 text-center">
                  <div className="text-[11px] text-ink3">记录</div>
                  <div className="num mt-1 text-xl font-semibold text-ink">{edition.summary.flows}</div>
                </div>
                <div className="rounded-lg bg-surface2/60 p-3 text-center">
                  <div className="text-[11px] text-ink3">新记忆</div>
                  <div className="num mt-1 text-xl font-semibold text-warm">{edition.summary.memoriesAdded}</div>
                </div>
              </div>

              {edition.photoRefs.length > 0 && (
                <div>
                  <h3 className="mb-2 text-sm font-semibold text-ink">本期影像</h3>
                  <div className="grid grid-cols-4 gap-2 sm:grid-cols-6">
                    {edition.photoRefs.map((ph) => (
                      <button
                        key={ph.ref}
                        type="button"
                        onClick={() => openLightbox({ src: ph.url, name: edition.periodLabel })}
                        className="aspect-square overflow-hidden rounded-lg border border-line bg-surface2"
                      >
                        <img src={ph.url} alt="" className="h-full w-full object-cover" loading="lazy" />
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <h3 className="mb-2 text-sm font-semibold text-ink">活跃分类</h3>
                  {edition.topCategories.length === 0 ? (
                    <p className="text-xs text-ink3">本期暂无流水</p>
                  ) : (
                    <div className="space-y-1.5 text-xs">
                      {edition.topCategories.map((c) => (
                        <div key={c.category} className="flex items-center justify-between rounded-lg bg-surface2/50 px-3 py-1.5">
                          <span className="text-ink">{c.category}</span>
                          <span className="num text-ink2">
                            {c.total !== null ? fmtValue(c.total, c.unit) : `${c.count} 笔`}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div>
                  <h3 className="mb-2 text-sm font-semibold text-ink">习惯投入</h3>
                  {edition.habitSummary.length === 0 ? (
                    <p className="text-xs text-ink3">本期暂无习惯记录</p>
                  ) : (
                    <div className="space-y-1.5 text-xs">
                      {edition.habitSummary.map((h) => (
                        <div key={h.planId} className="flex items-center justify-between rounded-lg bg-surface2/50 px-3 py-1.5">
                          <span className="truncate text-ink">{h.title}</span>
                          <span className="num shrink-0 text-accent">{h.doneDays} 天</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {edition.notableMoments.length > 0 && (
                <div>
                  <h3 className="mb-2 text-sm font-semibold text-ink">本期高光</h3>
                  <div className="space-y-2 text-xs">
                    {edition.notableMoments.map((m, idx) => (
                      <div key={idx} className="rounded-lg border border-line bg-surface2/30 px-3 py-2">
                        <div className="num mb-0.5 text-[10px] text-ink3">
                          {m.date} · {m.kind === "brief" ? "汇报" : m.kind === "memory" ? "新记忆" : "打卡里程碑"}
                        </div>
                        <p className="whitespace-pre-wrap text-ink2">{m.text}</p>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </article>
          )}
        </div>
      )}

      {tab === "artifacts" && (
        <div className="space-y-5">
          {loading && !artifacts && <div className="py-12 text-center text-sm text-ink3">加载产物架中…</div>}
          {artifacts && (
            <>
              <section>
                <h2 className="mb-2.5 text-sm font-semibold text-ink">技能产物（{artifacts.artifacts.length}）</h2>
                {artifacts.artifacts.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-line bg-surface px-4 py-8 text-center text-xs text-ink3">
                    暂无技能产物——执行产生文件/报告的技能后，结果会自动陈列在这里
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    {artifacts.artifacts.map((a) => (
                      <div key={`${a.skillId}-${a.ref}`} className="rounded-xl border border-line bg-surface p-3.5 text-xs">
                        <div className="truncate font-medium text-ink">{a.name}</div>
                        <div className="mt-1 flex items-center justify-between text-ink3">
                          <span>{a.skillId}</span>
                          <span className="num">{fmtSize(a.size)}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              <section>
                <h2 className="mb-2.5 text-sm font-semibold text-ink">计划执行指南（{artifacts.planGuides.length}）</h2>
                {artifacts.planGuides.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-line bg-surface px-4 py-8 text-center text-xs text-ink3">
                    给计划添加 Markdown 执行内容后，这里会成为可随时查阅的指南架
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {artifacts.planGuides.map((g) => {
                      const open = expandedGuide === g.planId;
                      return (
                        <div key={g.planId} className="rounded-xl border border-line bg-surface p-4">
                          <button
                            type="button"
                            onClick={() => setExpandedGuide(open ? null : g.planId)}
                            className="flex w-full items-center justify-between gap-2 text-left"
                          >
                            <span className="font-medium text-sm text-ink">{g.title}</span>
                            <span className="text-xs text-accent">{open ? "收起" : "展开指南"}</span>
                          </button>
                          {open && (
                            <div className="mt-3 min-w-0 break-words border-t border-line pt-3 text-[13px] leading-relaxed text-ink2">
                              <Markdown text={g.details} />
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      )}
    </div>
  );
}
