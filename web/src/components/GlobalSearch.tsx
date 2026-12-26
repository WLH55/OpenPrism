// 全局搜索弹窗（2026-12-26 P3：Ctrl+K / Cmd+K，150ms 防抖，跨记忆/账本/对话/通知四域跳转）

import { useEffect, useMemo, useRef, useState } from "react";
import { apiSearch, type GlobalSearchResultLoose } from "../api";

interface FlatHit {
  group: string;
  key: string;
  title: string;
  snippet: string;
  date: string;
  route: string;
}

export function GlobalSearch({
  open,
  onClose,
  onNavigate,
}: {
  open: boolean;
  onClose: () => void;
  onNavigate: (route: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [res, setRes] = useState<GlobalSearchResultLoose | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const reqIdRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) {
      reqIdRef.current += 1;
      return;
    }
    const timer = window.setTimeout(() => inputRef.current?.focus(), 10);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    reqIdRef.current += 1;
    const trimmed = query.trim();
    if (!trimmed) {
      setRes(null);
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    const timer = window.setTimeout(() => {
      const id = ++reqIdRef.current;
      setError(null);
      void apiSearch
        .query(trimmed)
        .then((data) => {
          if (!mountedRef.current || id !== reqIdRef.current) return;
          setRes(data);
          setActiveIdx(0);
        })
        .catch((e) => {
          if (!mountedRef.current || id !== reqIdRef.current) return;
          setError(String((e as Error).message));
        })
        .finally(() => {
          if (mountedRef.current && id === reqIdRef.current) setLoading(false);
        });
    }, 150);
    return () => window.clearTimeout(timer);
  }, [query, open]);

  const flatHits: FlatHit[] = useMemo(() => {
    if (!res || res.query !== query.trim()) return [];
    const out: FlatHit[] = [];
    for (const m of res.memories) {
      out.push({ group: "长期记忆", key: `m-${m.id}`, title: m.kind, snippet: m.content, date: m.date, route: m.route });
    }
    for (const l of res.ledger) {
      out.push({ group: "账本与计划", key: `l-${l.seq}`, title: l.title, snippet: l.snippet, date: l.date, route: l.route });
    }
    for (const c of res.conversations) {
      out.push({ group: "对话", key: `c-${c.cid}`, title: c.title, snippet: c.snippet, date: c.date, route: c.route });
    }
    for (const n of res.notifications) {
      out.push({ group: "简报与提醒", key: `n-${n.seq}`, title: "通知", snippet: n.snippet, date: n.date, route: n.route });
    }
    return out;
  }, [res]);

  if (!open) return null;

  const pick = (hit: FlatHit) => {
    onNavigate(hit.route);
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 px-4 pt-[12vh] backdrop-blur-[1px]"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl overflow-hidden rounded-2xl border border-line bg-surface shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-line px-4 py-3">
          <span className="text-sm text-ink3">⌘</span>
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") onClose();
              else if (e.key === "ArrowDown") {
                e.preventDefault();
                if (flatHits.length > 0) setActiveIdx((i) => Math.min(flatHits.length - 1, i + 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveIdx((i) => Math.max(0, i - 1));
              } else if (e.key === "Enter" && flatHits[activeIdx]) {
                e.preventDefault();
                pick(flatHits[activeIdx]!);
              }
            }}
            placeholder="搜索记忆、记录、计划、对话或简报…"
            className="min-w-0 flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-ink3"
          />
          <button type="button" onClick={onClose} className="rounded bg-surface2 px-2 py-0.5 text-[11px] text-ink3 hover:text-ink">
            ESC
          </button>
        </div>
        <div className="max-h-[60vh] overflow-y-auto p-2">
          {!query.trim() && (
            <div className="px-3 py-8 text-center text-xs text-ink3">输入关键词跨四域搜索（支持 ↑↓ 选择，回车跳转）</div>
          )}
          {loading && <div className="px-3 py-6 text-center text-xs text-ink3">搜索中…</div>}
          {error && <div className="px-3 py-6 text-center text-xs text-warm">搜索失败：{error}</div>}
          {!loading && !error && query.trim() && flatHits.length === 0 && (
            <div className="px-3 py-8 text-center text-xs text-ink3">没有找到匹配「{query.trim()}」的内容</div>
          )}
          {!loading && flatHits.length > 0 && (
            <div className="space-y-1">
              {flatHits.map((hit, idx) => {
                const showHeader = idx === 0 || flatHits[idx - 1]!.group !== hit.group;
                const active = idx === activeIdx;
                return (
                  <div key={hit.key}>
                    {showHeader && (
                      <div className="px-2.5 pb-1 pt-2 text-[10px] font-medium tracking-wide text-ink3">{hit.group}</div>
                    )}
                    <button
                      type="button"
                      onMouseEnter={() => setActiveIdx(idx)}
                      onClick={() => pick(hit)}
                      className={`flex w-full items-start justify-between gap-3 rounded-lg px-3 py-2 text-left text-xs transition ${
                        active ? "bg-accent3 text-ink" : "hover:bg-surface2/70"
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium text-ink">{hit.title}</div>
                        <div className="mt-0.5 truncate text-ink2">{hit.snippet}</div>
                      </div>
                      <span className="num shrink-0 text-[10px] text-ink3">{hit.date}</span>
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
