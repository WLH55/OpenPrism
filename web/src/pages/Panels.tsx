import { useCallback, useEffect, useState } from "react";
import { api4, type CategoryPeriodLoose, type CategoryStatLoose, type PanelsOverviewLoose } from "../api";
import { catColor } from "../catcolor";

const PERIODS: { key: "today" | "week" | "month" | "year"; label: string }[] = [
  { key: "today", label: "今日" },
  { key: "week", label: "本周" },
  { key: "month", label: "本月" },
  { key: "year", label: "今年" },
];

function hhmm(ts: number): string {
  const d = new Date(ts);
  return `${d.getMonth() + 1}-${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** 本地时 YYYY-MM-DD（图表点柱/热力格 → 当日明细过滤，与折叠层 daily 的本地日语义一致） */
function formatDate(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function fmtNum(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

/** 计算 YYYY-MM-DD 对应的周一偏移（0=周一 … 6=周日），用于热力图严格按周一对齐首行 */
function mondayOffset(ymd: string): number {
  const dow = new Date(`${ymd}T00:00:00Z`).getUTCDay();
  return (dow + 6) % 7;
}

/** 盘面页：单接口总览（消除 N+1 与跨量纲混加）+ 单分类量纲自适应（累计/状态/频次）+ 周一对齐可点热力图 */
export function Panels() {
  const [categories, setCategories] = useState<CategoryStatLoose[]>([]);
  const [archived, setArchived] = useState<string[]>([]);
  const [selected, setSelected] = useState<string>("全部");
  const [period, setPeriod] = useState<"today" | "week" | "month" | "year">("week");
  const [overview, setOverview] = useState<PanelsOverviewLoose | null>(null);
  const [catView, setCatView] = useState<CategoryPeriodLoose | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [catActionBusy, setCatActionBusy] = useState(false);
  const [mergeTo, setMergeTo] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [pickedDate, setPickedDate] = useState<string | null>(null);

  const reload = useCallback(async () => {
    const panels = await api4.panels();
    setCategories(panels.categories);
    setArchived(panels.archived);
    return panels;
  }, []);

  const loadView = useCallback(async (target: string, targetPeriod: "today" | "week" | "month" | "year") => {
    setLoading(true);
    setLoadError(null);
    try {
      if (target === "全部") {
        const next = await api4.overview(targetPeriod);
        return { kind: "all" as const, data: next };
      }
      const next = await api4.categoryPanel(target, targetPeriod);
      return { kind: "cat" as const, data: next };
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload().catch((e) => setLoadError(`加载分类目录失败：${String((e as Error).message)}`));
  }, [reload]);

  useEffect(() => {
    setPickedDate(null);
    // 切换分类时先清空跨分类旧数据，防止请求失败时张冠李戴
    setOverview(null);
    setCatView(null);
    let cancelled = false;
    void loadView(selected, period)
      .then((res) => {
        if (cancelled) return;
        if (res.kind === "all") setOverview(res.data);
        else setCatView(res.data);
      })
      .catch((e) => {
        if (!cancelled) setLoadError(`数据加载失败：${String((e as Error).message)}`);
      });
    return () => {
      cancelled = true;
    };
  }, [selected, period, loadView]);

  const isAll = selected === "全部";
  const color = isAll ? "var(--accent)" : catColor(selected);
  const periodLabel = PERIODS.find((p) => p.key === period)?.label ?? "";

  // 统一 30 天序列与近 14 天趋势（已脱离 period 截断，全史折叠）
  const daily30: { date: string; count: number; total: number; avg: number | null }[] = isAll
    ? (overview?.daily ?? []).map((d) => ({ date: d.date, count: d.count, total: 0, avg: null }))
    : (catView?.daily ?? []).map((d) => ({ date: d.date, count: d.count, total: d.total, avg: d.avg ?? null }));
  const flows = isAll ? (overview?.flows ?? []) : (catView?.flows ?? []);

  const metricMode = isAll ? "count" : (catView?.metricMode ?? "count");
  const unit = isAll ? "" : (catView?.unit ?? "");
  const trend14 = daily30.slice(-14);

  const barValueOf = (d: { count: number; total: number; avg: number | null }): number => {
    if (metricMode === "gauge") return d.avg ?? 0;
    if (metricMode === "cumulative") return d.total;
    return d.count;
  };
  const hasPointValue = (d: { count: number; total: number; avg: number | null }): boolean =>
    metricMode === "gauge" ? d.avg !== null : metricMode === "cumulative" ? d.total !== 0 : d.count > 0;

  // 30 天基线均线：gauge 仅对有记录日求均值；cumulative/count 按 30 天自然日求日均
  const valued30 = daily30.filter(hasPointValue);
  const avg30 =
    metricMode === "gauge"
      ? valued30.length > 0
        ? valued30.reduce((s, d) => s + (d.avg ?? 0), 0) / valued30.length
        : 0
      : daily30.length > 0
        ? daily30.reduce((s, d) => s + barValueOf(d), 0) / daily30.length
        : 0;
  const rawMaxTrend = Math.max(...trend14.map((t) => Math.abs(barValueOf(t))), Math.abs(avg30), 0);
  const maxTrend = rawMaxTrend > 0 ? rawMaxTrend : 1;
  const maxDailyCount = Math.max(1, ...daily30.map((d) => d.count));

  const heatLevel = (count: number): number => {
    if (count === 0) return 0;
    const ratio = count / maxDailyCount;
    return ratio <= 0.25 ? 1 : ratio <= 0.5 ? 2 : ratio <= 0.85 ? 3 : 4;
  };

  // 热力图严格按周一首行对齐（补齐首列前导空白）
  const heatLeadBlanks = daily30.length > 0 ? mondayOffset(daily30[0]!.date) : 0;

  // 三张核心汇总卡（按全部 / 累计 / 状态 / 频次诚实区分）
  const activeDays30 = daily30.filter((d) => d.count > 0).length;
  const summaryCards: { label: string; value: string; unit?: string; sub?: string; warm?: boolean }[] = isAll
    ? [
        { label: `${periodLabel}记录`, value: String(overview?.count ?? 0), unit: "笔" },
        { label: "活跃分类", value: String(overview?.activeCategories ?? 0), unit: "个" },
        { label: "连续记录", value: String(overview?.streakDays ?? 0), unit: "天", warm: true },
      ]
    : metricMode === "gauge"
      ? [
          {
            label: `${periodLabel}最新`,
            value: catView?.stats ? fmtNum(catView.stats.latest) : "—",
            unit: catView?.stats ? unit : "",
          },
          {
            label: `${periodLabel}均值`,
            value: catView?.stats ? fmtNum(catView.stats.avg) : "—",
            unit: catView?.stats ? unit : "",
            ...(catView?.stats ? { sub: `范围 ${fmtNum(catView.stats.min)}–${fmtNum(catView.stats.max)}` } : {}),
          },
          { label: "连续记录", value: String(catView?.streakDays ?? 0), unit: "天", warm: true },
        ]
      : metricMode === "cumulative"
        ? [
            { label: `${periodLabel}合计`, value: catView ? fmtNum(catView.total) : "0", unit },
            { label: `${periodLabel}笔数`, value: String(catView?.count ?? 0), unit: "笔" },
            { label: "连续记录", value: String(catView?.streakDays ?? 0), unit: "天", warm: true },
          ]
        : [
            { label: `${periodLabel}笔数`, value: String(catView?.count ?? 0), unit: "笔" },
            { label: "近 30 天活跃", value: String(activeDays30), unit: "天" },
            { label: "连续记录", value: String(catView?.streakDays ?? 0), unit: "天", warm: true },
          ];

  // 同进度上期对比（全部看笔数，状态看均值，累计看合计，纯频次看笔数；全部中性文案）
  const paceSummary = (() => {
    if (isAll) {
      if (!overview) return null;
      const cur = overview.count;
      const last = overview.lastPeriod.count;
      if (cur === 0 && last === 0) return null;
      if (last === 0) return "较上期同期新增";
      const pct = Math.round(((cur - last) / last) * 100);
      return `较上期同期 ${pct > 0 ? "+" : ""}${pct}%（${cur} vs ${last} 笔）`;
    }
    if (!catView) return null;
    if (metricMode === "gauge") {
      const cur = catView.stats?.avg ?? null;
      const last = catView.lastPeriod.avg ?? null;
      if (cur === null || last === null) return null;
      const diff = cur - last;
      return `均值较上期同期 ${diff > 0 ? "+" : ""}${fmtNum(diff)}${unit}`;
    }
    const cur = metricMode === "cumulative" ? catView.total : catView.count;
    const last = metricMode === "cumulative" ? catView.lastPeriod.total : catView.lastPeriod.count;
    if (cur === 0 && last === 0) return null;
    if (last === 0) return "较上期同期新增";
    const pct = Math.round(((cur - last) / last) * 100);
    let attribution = "";
    if (pct > 0 && metricMode === "cumulative" && catView.flows.length > 0) {
      const rise = cur - last;
      const biggest = catView.flows.reduce((a, b) => ((b.value ?? 0) > (a.value ?? 0) ? b : a));
      if ((biggest.value ?? 0) >= rise * 0.5 && (biggest.value ?? 0) > 0) {
        attribution = `，主要是「${biggest.note ?? biggest.category}」那笔 ${biggest.value}${biggest.unit ?? ""}`;
      }
    }
    return `较上期同期 ${pct > 0 ? "+" : ""}${pct}%${attribution}`;
  })();

  const pickedPoint = pickedDate !== null ? daily30.find((d) => d.date === pickedDate) ?? null : null;

  return (
    <div className="mx-auto max-w-2xl px-4 py-6" style={{ ["--cat" as string]: color }}>
      <header className="mb-5">
        <div className="text-xs text-ink3">按单位隔离统计 · 同进度公平对比 · 近 30 天趋势不受周期截断</div>
        <h1 className="text-2xl font-semibold tracking-tight text-ink">盘面</h1>
      </header>

      {/* 分类选择器 */}
      <div className="mb-5 flex gap-2 overflow-x-auto pb-1">
        <button
          onClick={() => setSelected("全部")}
          className="flex shrink-0 items-center gap-2 rounded-full border px-3.5 py-2 text-sm transition"
          style={{
            borderColor: isAll ? "var(--accent)" : "var(--line)",
            background: isAll ? "var(--accent-3)" : "transparent",
            color: isAll ? "var(--ink)" : "var(--ink-2)",
            fontWeight: isAll ? 600 : 400,
          }}
        >
          <span className="h-2.5 w-2.5 rounded-full" style={{ background: "var(--accent)" }} />
          全部
        </button>
        {categories.map((stat) => {
          const active = selected === stat.category;
          const c = catColor(stat.category);
          return (
            <button
              key={stat.category}
              onClick={() => setSelected(stat.category)}
              className="flex shrink-0 items-center gap-2 rounded-full border px-3.5 py-2 text-sm transition"
              style={{
                borderColor: active ? c : "var(--line)",
                background: active ? `${c}1f` : "transparent",
                color: active ? "var(--ink)" : "var(--ink-2)",
                fontWeight: active ? 600 : 400,
              }}
            >
              <span className="h-2.5 w-2.5 rounded-full" style={{ background: c }} />
              {stat.category}
            </button>
          );
        })}
        {categories.length === 0 && <span className="self-center text-sm text-ink3">还没有流水记录——去聊天或今天页记一笔</span>}
      </div>

      {/* 周期切片 */}
      <div className="mb-5 grid grid-cols-4 rounded-lg bg-surface2 p-1 text-sm">
        {PERIODS.map((p) => (
          <button
            key={p.key}
            onClick={() => setPeriod(p.key)}
            className={`rounded-md py-1.5 transition ${period === p.key ? "bg-surface font-medium text-ink shadow-sm" : "text-ink3 hover:text-ink"}`}
          >
            {p.label}
          </button>
        ))}
      </div>

      {/* 加载错态 + 重试 */}
      {loadError && (
        <div className="mb-4 flex items-center justify-between gap-2 rounded-xl border border-warm/40 bg-warm2/40 px-4 py-2.5 text-xs text-warm">
          <span>{loadError}</span>
          <button
            type="button"
            className="shrink-0 font-medium underline"
            onClick={() => {
              void reload().catch(() => undefined);
              void loadView(selected, period)
                .then((res) => {
                  if (res.kind === "all") setOverview(res.data);
                  else setCatView(res.data);
                })
                .catch((e) => setLoadError(`数据加载失败：${String((e as Error).message)}`));
            }}
          >
            重试
          </button>
        </div>
      )}

      {/* 混用单位诚实提示 */}
      {!isAll && catView?.mixedUnits && (
        <div className="mb-4 rounded-xl border border-warm/40 bg-warm2/40 px-4 py-2.5 text-xs text-ink2">
          该分类记录了多种不同单位，当前图表与合计已严格按主单位「{unit || "默认"}」过滤统计；建议把不同量纲拆成独立分类。
        </div>
      )}

      {loading && !overview && !catView && !loadError && (
        <p className="mb-4 text-sm text-ink3">加载中…</p>
      )}

      {/* 汇总卡 */}
      <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-3">
        {summaryCards.map((card, index) => (
          <div
            key={card.label}
            className={index === 2 ? "col-span-2 rounded-xl border border-line bg-surface px-4 py-3 md:col-span-1" : "rounded-xl border border-line bg-surface px-4 py-3"}
          >
            <div className="text-xs text-ink2">{card.label}</div>
            <div className="num mt-1 text-xl font-semibold" style={{ color: card.warm ? "var(--warm)" : "var(--cat)" }}>
              {card.value}
              {card.unit ? <span className="text-sm font-normal text-ink3"> {card.unit}</span> : null}
            </div>
            {card.sub && <div className="num mt-0.5 text-[11px] text-ink3">{card.sub}</div>}
          </div>
        ))}
      </div>

      {/* 全部视图：按单位严格隔离的量化分组（禁止 ¥ + 分钟 + kg 跨量纲混加） */}
      {isAll && overview && overview.unitGroups.length > 0 && (
        <section className="mb-5 space-y-3">
          <div className="flex items-baseline justify-between">
            <h2 className="text-sm font-semibold text-ink">{periodLabel}量化分单位汇总</h2>
            <span className="text-xs text-ink3">同单位聚合，点分类下钻</span>
          </div>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {overview.unitGroups.map((group) => {
              const deltaPct =
                group.metricMode === "cumulative" && group.lastPeriodTotal > 0
                  ? Math.round(((group.total - group.lastPeriodTotal) / group.lastPeriodTotal) * 100)
                  : null;
              return (
                <div key={group.unit} className="rounded-xl border border-line bg-surface p-4">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-xs font-medium text-ink2">
                      单位：{group.unit}
                      <span className="ml-1.5 text-[10px] text-ink3">{group.metricMode === "gauge" ? "状态均值" : "累计合计"}</span>
                    </span>
                    {group.metricMode === "cumulative" ? (
                      <span className="num text-base font-semibold text-ink">
                        {fmtNum(group.total)}
                        <span className="ml-0.5 text-xs font-normal text-ink3">{group.unit}</span>
                      </span>
                    ) : (
                      <span className="num text-xs text-ink3">均值 {group.avg !== null ? `${fmtNum(group.avg)}${group.unit}` : "—"}</span>
                    )}
                  </div>
                  {deltaPct !== null && (
                    <div className="num mt-0.5 text-right text-[11px] text-ink3">
                      较上期同期 {deltaPct > 0 ? "+" : ""}{deltaPct}%
                    </div>
                  )}
                  <div className="mt-3 space-y-2">
                    {group.categories.map((c) => (
                      <button
                        key={c.category}
                        type="button"
                        onClick={() => setSelected(c.category)}
                        className="block w-full rounded-lg p-1 text-left transition hover:bg-surface2/60"
                      >
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="flex min-w-0 items-center gap-1.5 text-ink">
                            <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: catColor(c.category) }} />
                            <span className="truncate">{c.category}</span>
                          </span>
                          <span className="num shrink-0 text-ink2">
                            {group.metricMode === "gauge"
                              ? `最新 ${c.latest !== null ? fmtNum(c.latest) : "—"}${group.unit} · 均 ${c.avg !== null ? fmtNum(c.avg) : "—"}`
                              : `${fmtNum(c.total)}${group.unit} (${c.sharePct}%)`}
                          </span>
                        </div>
                        {group.metricMode === "cumulative" && (
                          <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-surface2">
                            <div
                              className="h-full rounded-full"
                              style={{ width: `${Math.max(c.sharePct, c.total > 0 ? 3 : 0)}%`, background: catColor(c.category) }}
                            />
                          </div>
                        )}
                      </button>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 近 14 天趋势（脱离 period 截断；状态/累计/频次全可点击下钻；0 值无假柱） */}
      <section className="mb-5 rounded-xl border border-line bg-surface p-4">
        <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-sm font-semibold text-ink">
            近 14 天{metricMode === "gauge" ? "均值走势" : metricMode === "cumulative" ? "每日合计" : "记录频次"}
          </h2>
          <span className="num text-xs text-ink3">
            {metricMode === "gauge"
              ? `近 30 天均值 ${avg30 > 0 ? `${fmtNum(avg30)}${unit}` : "—"}`
              : metricMode === "cumulative"
                ? `单位：${unit || "数值"} · 30 日均 ${fmtNum(avg30)}`
                : `单位：笔 · 30 日均 ${fmtNum(avg30)}`}
          </span>
        </div>
        <div className="relative" style={{ height: 128 }}>
          {avg30 > 0 && (
            <>
              <div
                className="pointer-events-none absolute left-0 right-0 border-t border-dashed border-ink3/40"
                style={{ top: `${Math.max(4, Math.min(96, 100 - (avg30 / maxTrend) * 100))}%` }}
              />
              <span
                className="pointer-events-none absolute right-0 z-10 -translate-y-1/2 rounded bg-surface2/95 px-1.5 py-0.5 text-[10px] text-ink3"
                style={{ top: `${Math.max(8, Math.min(92, 100 - (avg30 / maxTrend) * 100))}%` }}
              >
                30日均 {fmtNum(avg30)}
              </span>
            </>
          )}
          <div className="flex h-full items-end gap-1.5">
            {trend14.map((t) => {
              const v = Math.abs(barValueOf(t));
              const active = hasPointValue(t);
              const picked = pickedDate === t.date;
              const pct = active ? Math.max(4, (v / maxTrend) * 100) : 0;
              return (
                <button
                  key={t.date}
                  type="button"
                  className="group flex h-full flex-1 flex-col justify-end rounded-t transition"
                  title={`${t.date}：${t.count} 笔${metricMode === "gauge" && t.avg !== null ? ` / 均 ${fmtNum(t.avg)}${unit}` : metricMode === "cumulative" && t.total > 0 ? ` / ${fmtNum(t.total)}${unit}` : ""}`}
                  onClick={() => setPickedDate(picked ? null : t.date)}
                  aria-label={`${t.date} 详情`}
                >
                  <span
                    className="block w-full rounded-t transition-all"
                    style={{
                      height: active ? `${pct}%` : "2px",
                      background: picked ? "var(--warm)" : active ? "var(--cat)" : "var(--surface-2)",
                      opacity: active ? 1 : 0.7,
                    }}
                  />
                </button>
              );
            })}
          </div>
        </div>
        <div className="num mt-1.5 flex justify-between text-[10px] text-ink3">
          <span>{trend14[0]?.date.slice(5) ?? "14 天前"}</span>
          <span>{trend14[Math.floor(trend14.length / 2)]?.date.slice(5) ?? ""}</span>
          <span>今天</span>
        </div>

        {pickedPoint !== null && (
          <div className="mt-2.5 flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface2/60 px-3 py-2 text-sm">
            <span className="num font-medium text-ink">{pickedPoint.date}</span>
            <span className="num text-ink2">
              {pickedPoint.count} 笔
              {metricMode === "gauge" && pickedPoint.avg !== null
                ? ` · 均值 ${fmtNum(pickedPoint.avg)}${unit}`
                : metricMode === "cumulative" && pickedPoint.total > 0
                  ? ` · 合计 ${fmtNum(pickedPoint.total)}${unit}`
                  : ""}
            </span>
            {avg30 > 0 && hasPointValue(pickedPoint) && metricMode !== "gauge" && (
              <span className="num text-xs text-ink3">
                是 30 日均的 {(barValueOf(pickedPoint) / avg30).toFixed(1)} 倍
              </span>
            )}
            <button
              type="button"
              className="ml-auto text-xs text-accent transition hover:text-accent2"
              onClick={() => setPickedDate(null)}
            >
              收起
            </button>
          </div>
        )}
      </section>

      {/* 近 30 天热力图（严格按周一对齐首行 + 左侧星期轴 + 点击可交互） */}
      <details className="mb-5 rounded-xl border border-line bg-surface px-4 py-3">
        <summary className="cursor-pointer text-sm font-semibold text-ink">
          近 30 天热力图 <span className="ml-1 text-xs font-normal text-ink3">周一至周日对齐 · 点击日期看详情</span>
        </summary>
        <div className="mt-3">
          <div className="flex items-start gap-2 overflow-x-auto">
            <div className="grid shrink-0 grid-rows-7 gap-1 pt-0.5 text-[10px] leading-[12px] text-ink3">
              <span>一</span>
              <span />
              <span>三</span>
              <span />
              <span>五</span>
              <span />
              <span>日</span>
            </div>
            <div id="heatmap">
              {Array.from({ length: heatLeadBlanks }, (_, idx) => (
                <span key={`blank-${idx}`} aria-hidden="true" className="opacity-0" />
              ))}
              {daily30.map((d) => {
                const picked = pickedDate === d.date;
                return (
                  <button
                    key={d.date}
                    type="button"
                    onClick={() => setPickedDate(picked ? null : d.date)}
                    className={`heat-${heatLevel(d.count)} h-3 w-3 rounded-[3px] border-0 p-0 transition ${picked ? "ring-2 ring-warm ring-offset-1 ring-offset-surface" : ""}`}
                    title={`${d.date}：${d.count} 笔${metricMode === "cumulative" && d.total ? ` / ${fmtNum(d.total)}${unit}` : ""}`}
                    aria-label={`${d.date} ${d.count} 笔`}
                  />
                );
              })}
            </div>
          </div>
          <div className="mt-3 flex items-center justify-between text-xs text-ink3">
            <span className="num">
              {daily30[0]?.date.slice(5) ?? ""} – {daily30.at(-1)?.date.slice(5) ?? ""}
            </span>
            <div className="flex items-center gap-1.5">
              <span>少</span>
              <span className="heat-0 h-3 w-3 rounded-sm" />
              <span className="heat-1 h-3 w-3 rounded-sm" />
              <span className="heat-2 h-3 w-3 rounded-sm" />
              <span className="heat-3 h-3 w-3 rounded-sm" />
              <span className="heat-4 h-3 w-3 rounded-sm" />
              <span>多</span>
            </div>
          </div>
        </div>
      </details>

      {/* 明细（上期同进度对照 + 点柱/热力格下钻过滤） */}
      <section>
        <div className="mb-2 flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <h2 className="text-sm font-semibold text-ink">{periodLabel}记录</h2>
          {paceSummary && <span className="num text-xs text-ink3">{paceSummary}</span>}
          {pickedDate !== null && (
            <button
              className="rounded-full bg-accent3 px-2 py-0.5 text-xs text-accent transition hover:text-accent2"
              onClick={() => setPickedDate(null)}
            >
              只看 {pickedDate} ✕
            </button>
          )}
        </div>
        <div className="divide-y divide-line rounded-xl border border-line bg-surface">
          {flows.length === 0 && <div className="px-4 py-3 text-sm text-ink3">该周期没有记录</div>}
          {flows
            .filter((f) => pickedDate === null || formatDate(f.time) === pickedDate)
            .map((f) => (
              <div key={f.seq} className="flex items-center gap-3 px-4 py-3">
                <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: isAll ? catColor(f.category) : "var(--cat)" }} />
                <div className="min-w-0 flex-1">
                  <div className="whitespace-pre-wrap break-words text-[15px] text-ink">{f.note ?? f.category}</div>
                  <div className="text-xs text-ink3">
                    {isAll ? `${f.category} · ${hhmm(f.time)}` : hhmm(f.time)}
                  </div>
                </div>
                {f.value !== undefined && (
                  <span className="num text-[15px] font-medium text-ink">
                    {f.value}
                    {f.unit ?? ""}
                  </span>
                )}
              </div>
            ))}
          {flows.length > 0 && pickedDate !== null && flows.every((f) => formatDate(f.time) !== pickedDate) && (
            <div className="px-4 py-3 text-sm text-ink3">
              {pickedPoint && pickedPoint.count === 0
                ? `${pickedDate} 没有记录`
                : `${pickedDate} 不在当前「${periodLabel}」明细范围内——可切换到「本月」或「今年」查看该日明细`}
            </div>
          )}
        </div>
      </section>

      {/* 分类管理（全部视图下若有已归档分类，也展示恢复入口防死锁） */}
      {(!isAll || archived.length > 0) && (
        <section className="mt-6">
          <h2 className="mb-2 text-sm font-semibold text-ink">{isAll ? "已归档分类" : "分类管理"}</h2>
          <div className="rounded-xl border border-line bg-surface p-4">
            {!isAll && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[13px] text-ink3">把「{selected}」合并进</span>
                <input
                  className="w-40 rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink outline-none transition placeholder:text-ink3 focus:border-accent focus:ring-2 focus:ring-accent3"
                  placeholder="目标分类名"
                  value={mergeTo}
                  onChange={(e) => setMergeTo(e.target.value)}
                />
                <button
                  disabled={catActionBusy}
                  className="rounded-lg bg-accent2 px-3.5 py-2 text-sm font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
                  onClick={async () => {
                    const dest = mergeTo.trim();
                    if (catActionBusy || dest === "" || dest === selected) return;
                    setCatActionBusy(true);
                    try {
                      const result = await api4.mergeCategory(selected, dest);
                      setMessage(`已合并 ${result.moved} 笔（历史留痕，可审计）`);
                      setMergeTo("");
                      setSelected(dest);
                      await reload();
                    } catch (e) {
                      setMessage(`合并失败：${String((e as Error).message)}`);
                    } finally {
                      setCatActionBusy(false);
                    }
                  }}
                >
                  合并
                </button>
                <button
                  disabled={catActionBusy}
                  className="rounded-lg border border-line bg-surface px-3.5 py-2 text-sm text-ink2 transition hover:text-ink disabled:opacity-50"
                  onClick={async () => {
                    if (catActionBusy) return;
                    setCatActionBusy(true);
                    try {
                      await api4.archiveCategory(selected);
                      setMessage(`已归档「${selected}」（数据保留，目录不再显示）`);
                      setSelected("全部");
                      await reload();
                    } catch (e) {
                      setMessage(`归档失败：${String((e as Error).message)}`);
                    } finally {
                      setCatActionBusy(false);
                    }
                  }}
                >
                  归档此分类
                </button>
              </div>
            )}
            {archived.length > 0 && (
              <div className={`${!isAll ? "mt-3" : ""} flex flex-wrap items-center gap-2`}>
                <span className="text-[13px] text-ink3">已归档：</span>
                {archived.map((name) => (
                  <button
                    key={name}
                    disabled={catActionBusy}
                    className="rounded-full border border-line px-3 py-1 text-xs text-ink2 transition hover:text-ink disabled:opacity-50"
                    onClick={async () => {
                      if (catActionBusy) return;
                      setCatActionBusy(true);
                      try {
                        await api4.unarchiveCategory(name);
                        setMessage(`已恢复「${name}」`);
                        await reload();
                      } catch (e) {
                        setMessage(`恢复失败：${String((e as Error).message)}`);
                      } finally {
                        setCatActionBusy(false);
                      }
                    }}
                  >
                    {name} ↺ 恢复
                  </button>
                ))}
              </div>
            )}
            {message && <p className="mt-3 text-xs text-ink3">{message}</p>}
          </div>
        </section>
      )}
    </div>
  );
}
