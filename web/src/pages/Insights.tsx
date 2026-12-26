// 个人洞察（2026-12-26 P1：统一总览/执行/指标/节律与我四域，零第三方图表依赖，严格量纲隔离）

import { useCallback, useEffect, useRef, useState } from "react";
import {
  api2,
  apiAnalytics,
  apiExperiments,
  type AnalyticsCategoryLoose,
  type AnalyticsRangeLoose,
  type AnalyticsViewLoose,
  type ExperimentViewLoose,
  type MemoryItemLoose,
  type MemoryTopicLoose,
} from "../api";
import { CalendarHeatmap } from "../charts/CalendarHeatmap";
import { DonutBreakdown } from "../charts/DonutBreakdown";
import { DumbbellLiftChart } from "../charts/DumbbellLiftChart";
import { HabitMatrix } from "../charts/HabitMatrix";
import { PaceAreaChart } from "../charts/PaceAreaChart";
import { PunchcardMatrix } from "../charts/PunchcardMatrix";
import { SignalTrendChart } from "../charts/SignalTrendChart";
import { fmtValue } from "../charts/utils";
import { Panels } from "./Panels";

export type InsightsTab = "overview" | "execution" | "metrics" | "rhythm";

const RANGES: { key: AnalyticsRangeLoose; label: string }[] = [
  { key: "week", label: "本周" },
  { key: "month", label: "本月" },
  { key: "30d", label: "30天" },
  { key: "90d", label: "90天" },
  { key: "year", label: "今年" },
];

const TABS: { key: InsightsTab; label: string }[] = [
  { key: "overview", label: "总览" },
  { key: "execution", label: "执行" },
  { key: "metrics", label: "指标" },
  { key: "rhythm", label: "节律与我" },
];

function DeltaBadge({ pct, label }: { pct: number | null; label?: string }) {
  if (pct === null) return <span className="text-[11px] text-ink3">无上期基数</span>;
  const up = pct > 0;
  const zero = pct === 0;
  return (
    <span
      className={`num inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
        zero ? "bg-surface2 text-ink3" : up ? "bg-accent3 text-accent" : "bg-warm2 text-warm"
      }`}
      title={label}
    >
      {up ? "↑" : zero ? "·" : "↓"} {Math.abs(pct)}%
    </span>
  );
}

function WeeklyPairedBars({ data }: { data: AnalyticsViewLoose["execution"]["weeklyCheckins12w"] }) {
  const maxVal = Math.max(1, ...data.map((d) => Math.max(d.done, d.flows)));
  return (
    <div className="min-w-0">
      <div className="mb-2 flex items-center justify-between text-[11px] text-ink3">
        <span>近 12 周节奏（打卡 vs 记录）</span>
        <div className="flex items-center gap-3">
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-sm bg-accent" />
            打卡
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-sm bg-warm" />
            记录
          </span>
        </div>
      </div>
      <div className="flex h-36 items-end gap-1.5 overflow-x-auto pt-3">
        {data.map((w) => {
          const doneH = w.done > 0 ? Math.max(4, Math.round((w.done / maxVal) * 100)) : 0;
          const flowH = w.flows > 0 ? Math.max(4, Math.round((w.flows / maxVal) * 100)) : 0;
          return (
            <div key={w.weekStart} className="flex h-full min-w-[26px] flex-1 flex-col items-center gap-1">
              <div className="flex w-full flex-1 items-end justify-center gap-0.5">
                <div
                  className="w-2.5 rounded-t bg-accent transition-all"
                  style={{ height: `${doneH}%` }}
                  title={`${w.weekStart} 周：打卡 ${w.done}`}
                />
                <div
                  className="w-2.5 rounded-t bg-warm/80 transition-all"
                  style={{ height: `${flowH}%` }}
                  title={`${w.weekStart} 周：记录 ${w.flows}`}
                />
              </div>
              <span className="num text-[9px] text-ink3">{w.weekStart.slice(5)}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function WeekdayRhythmBars({ data }: { data: AnalyticsViewLoose["execution"]["weekdayRhythm"] }) {
  const maxVal = Math.max(1, ...data.map((d) => d.total));
  return (
    <div className="space-y-2">
      {data.map((d) => {
        const cPct = Math.round((d.checkins / maxVal) * 100);
        const fPct = Math.round((d.flows / maxVal) * 100);
        return (
          <div key={d.weekday} className="flex items-center gap-2 text-xs">
            <span className="w-8 shrink-0 text-ink2">{d.label}</span>
            <div className="flex h-3 min-w-0 flex-1 overflow-hidden rounded-full bg-surface2">
              {cPct > 0 && <div className="h-full bg-accent" style={{ width: `${cPct}%` }} title={`打卡 ${d.checkins}`} />}
              {fPct > 0 && <div className="h-full bg-warm/85" style={{ width: `${fPct}%` }} title={`记录 ${d.flows}`} />}
            </div>
            <span className="num w-10 shrink-0 text-right text-ink3">{d.total}</span>
          </div>
        );
      })}
    </div>
  );
}

function CategoryDetailPanel({ cat, range }: { cat: AnalyticsCategoryLoose; range: AnalyticsRangeLoose }) {
  const modeLabel = cat.metricMode === "gauge" ? "状态指标（均值/最新）" : cat.metricMode === "count" ? "频次指标（按笔数）" : "累计指标（按单位求和）";
  return (
    <div className="rounded-xl border border-line bg-surface p-4">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-ink">{cat.category}</h3>
          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-ink3">
            <span>{modeLabel}</span>
            {cat.mixedUnits && (
              <span className="rounded bg-warm2 px-1.5 py-0.5 text-[10px] text-warm">
                含混用单位，已按主单位「{cat.unit ?? "—"}」过滤
              </span>
            )}
          </div>
        </div>
        <div className="text-right">
          <div className="num text-lg font-semibold text-ink">
            {cat.metricMode === "gauge"
              ? cat.latest !== null ? fmtValue(cat.latest, cat.unit) : "—"
              : cat.metricMode === "count"
                ? `${cat.count} 笔`
                : fmtValue(cat.total, cat.unit)}
          </div>
          <DeltaBadge pct={cat.deltaPct} label={cat.metricMode === "gauge" ? "均值较上期" : "较上期同进度"} />
        </div>
      </div>

      <div className="mb-4 grid grid-cols-3 gap-2 rounded-lg bg-surface2/60 p-2.5 text-center text-xs tabular-nums">
        <div>
          <div className="text-[10px] text-ink3">均值</div>
          <div className="mt-0.5 font-medium text-ink">{cat.avg !== null ? fmtValue(cat.avg, cat.unit) : "—"}</div>
        </div>
        <div>
          <div className="text-[10px] text-ink3">最低</div>
          <div className="mt-0.5 font-medium text-ink">{cat.min !== null ? fmtValue(cat.min, cat.unit) : "—"}</div>
        </div>
        <div>
          <div className="text-[10px] text-ink3">最高</div>
          <div className="mt-0.5 font-medium text-ink">{cat.max !== null ? fmtValue(cat.max, cat.unit) : "—"}</div>
        </div>
      </div>

      {cat.paceCurve && (range === "week" || range === "month") && (
        <div className="mb-5">
          <div className="mb-1.5 text-xs font-medium text-ink2">累计进度对照</div>
          <PaceAreaChart data={cat.paceCurve} unit={cat.unit} />
        </div>
      )}

      <div>
        <div className="mb-1.5 text-xs font-medium text-ink2">日粒度信号与 7 日均线</div>
        <SignalTrendChart key={cat.category} data={cat.signalSeries} mode={cat.metricMode} unit={cat.unit} />
      </div>
    </div>
  );
}

export function Insights({ initialTab = "overview", onOpenMemory }: { initialTab?: InsightsTab; onOpenMemory?: () => void }) {
  const [tab, setTab] = useState<InsightsTab>(initialTab);
  const [range, setRange] = useState<AnalyticsRangeLoose>("30d");
  const [data, setData] = useState<AnalyticsViewLoose | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedCat, setSelectedCat] = useState<string | null>(null);
  const [showManage, setShowManage] = useState(false);
  const [meItems, setMeItems] = useState<MemoryItemLoose[]>([]);
  const [meTopics, setMeTopics] = useState<MemoryTopicLoose[]>([]);
  const [experiments, setExperiments] = useState<ExperimentViewLoose[]>([]);
  const [expOpen, setExpOpen] = useState(false);
  const [expTitle, setExpTitle] = useState("");
  const [expHyp, setExpHyp] = useState("");
  const [expType, setExpType] = useState<"checkins" | "habit" | "category">("checkins");
  const [expRef, setExpRef] = useState("");
  const [expDays, setExpDays] = useState("7");
  const [expBusy, setExpBusy] = useState(false);
  const [expActionBusy, setExpActionBusy] = useState<string | null>(null);
  const [expErr, setExpErr] = useState<string | null>(null);
  const [rhythmErr, setRhythmErr] = useState<string | null>(null);
  const reqIdRef = useRef(0);
  const mountedRef = useRef(true);

  const loadRhythmExtras = useCallback(async () => {
    try {
      const [mRes, tRes, eRes] = await Promise.all([
        api2.listMemoryItems({ status: "active", limit: 200 }),
        api2.listMemoryTopics(),
        apiExperiments.list(),
      ]);
      if (!mountedRef.current) return;
      setMeItems(mRes.items);
      setMeTopics(tRes.topics);
      setExperiments(eRes);
      setRhythmErr(null);
    } catch (e) {
      if (mountedRef.current) setRhythmErr(String((e as Error).message));
    }
  }, []);

  useEffect(() => {
    if (tab === "rhythm") void loadRhythmExtras();
  }, [tab, loadRhythmExtras]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  const load = useCallback(async (r: AnalyticsRangeLoose) => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await apiAnalytics.get(r);
      if (!mountedRef.current || reqId !== reqIdRef.current) return;
      setData(res);
      setSelectedCat((prev) =>
        prev && res.metrics.categories.some((c) => c.category === prev)
          ? prev
          : res.metrics.categories[0]?.category ?? null,
      );
    } catch (e) {
      if (!mountedRef.current || reqId !== reqIdRef.current) return;
      setError(String((e as Error).message));
    } finally {
      if (mountedRef.current && reqId === reqIdRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(range);
  }, [load, range]);

  const activeCategory = data?.metrics.categories.find((c) => c.category === selectedCat) ?? data?.metrics.categories[0] ?? null;

  return (
    <div className="mx-auto max-w-4xl px-4 py-6">
      <header className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-ink">洞察</h1>
          <p className="mt-0.5 text-xs text-ink3">
            {data ? `${data.rangeLabel} · ${data.paceLabel} · 严格按量纲隔离` : "确定性个人数据分析"}
          </p>
        </div>
        <div className="flex flex-wrap gap-1 rounded-full border border-line bg-surface p-0.5 text-xs">
          {RANGES.map((r) => (
            <button
              key={r.key}
              type="button"
              onClick={() => setRange(r.key)}
              className={`rounded-full px-3 py-1 transition ${
                range === r.key ? "bg-accent2 font-medium text-white" : "text-ink2 hover:text-ink"
              }`}
            >
              {r.label}
            </button>
          ))}
        </div>
      </header>

      <div className="mb-5 flex items-center gap-1 overflow-x-auto border-b border-line pb-px">
        {TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            onClick={() => setTab(t.key)}
            className={`shrink-0 border-b-2 px-3.5 py-2 text-sm transition ${
              tab === t.key ? "border-accent font-semibold text-ink" : "border-transparent text-ink3 hover:text-ink"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {error && (
        <div className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-warm/40 bg-warm2/40 px-4 py-3 text-sm text-ink">
          <span>加载失败：{error}</span>
          <button
            type="button"
            onClick={() => void load(range)}
            className="rounded-lg bg-accent2 px-3 py-1 text-xs font-medium text-white"
          >
            重试
          </button>
        </div>
      )}

      {loading && !data && <div className="py-16 text-center text-sm text-ink3">分析数据加载中…</div>}

      {data && tab === "overview" && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <div className="rounded-xl border border-line bg-surface p-3.5">
              <div className="text-xs text-ink3">活跃天数</div>
              <div className="num mt-1 text-2xl font-semibold text-ink">{data.overview.activeDays}</div>
              <div className="mt-1 text-[11px] text-ink3">{data.rangeLabel}内有记录或打卡</div>
            </div>
            <div className="rounded-xl border border-line bg-surface p-3.5">
              <div className="text-xs text-ink3">完成打卡</div>
              <div className="num mt-1 text-2xl font-semibold text-ink">{data.overview.totalCheckins}</div>
              <div className="mt-1">
                <DeltaBadge pct={data.overview.paceCheckinsDeltaPct} label={data.paceLabel} />
              </div>
            </div>
            <div className="rounded-xl border border-line bg-surface p-3.5">
              <div className="text-xs text-ink3">流水记录</div>
              <div className="num mt-1 text-2xl font-semibold text-ink">{data.overview.totalFlows}</div>
              <div className="mt-1">
                <DeltaBadge pct={data.overview.paceFlowsDeltaPct} label={data.paceLabel} />
              </div>
            </div>
            <div className="rounded-xl border border-line bg-surface p-3.5">
              <div className="text-xs text-ink3">连续活跃</div>
              <div className="num mt-1 text-2xl font-semibold text-warm">{data.overview.streakDays} 天</div>
              <div className="num mt-1 text-[11px] text-ink3">
                最长 {data.overview.bestStreak} 天 · 打卡 {data.overview.checkinStreakDays} 天
              </div>
            </div>
          </div>

          <section className="rounded-xl border border-line bg-surface p-4">
            <h2 className="mb-3 text-sm font-semibold text-ink">近 90 天活跃日历</h2>
            <CalendarHeatmap days={data.overview.calendar90d} />
          </section>

          {data.overview.insights.length > 0 && (
            <section className="rounded-xl border border-line bg-surface p-4">
              <h2 className="mb-2.5 text-sm font-semibold text-ink">信号发现</h2>
              <ul className="space-y-2 text-sm text-ink2">
                {data.overview.insights.map((line, i) => (
                  <li key={i} className="flex items-start gap-2">
                    <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
                    <span>{line}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      )}

      {data && tab === "execution" && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="rounded-xl border border-line bg-surface p-4">
              <div className="text-xs text-ink3">本周计划完成率</div>
              <div className="num mt-1 text-2xl font-semibold text-accent">
                {Math.round(data.execution.completion.rate * 100)}%
              </div>
              <div className="num mt-0.5 text-xs text-ink3">
                {data.execution.completion.done} / {data.execution.completion.total} 项
              </div>
            </div>
            <div className="rounded-xl border border-line bg-surface p-4 sm:col-span-2">
              <WeeklyPairedBars data={data.execution.weeklyCheckins12w} />
            </div>
          </div>

          <section className="rounded-xl border border-line bg-surface p-4">
            <h2 className="mb-3 text-sm font-semibold text-ink">习惯达标矩阵</h2>
            <HabitMatrix rows={data.execution.habitMatrix} />
          </section>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <section className="rounded-xl border border-line bg-surface p-4">
              <h2 className="mb-3 text-sm font-semibold text-ink">星期节律（{data.rangeLabel}）</h2>
              <WeekdayRhythmBars data={data.execution.weekdayRhythm} />
            </section>
            <section className="rounded-xl border border-line bg-surface p-4">
              <h2 className="mb-3 text-sm font-semibold text-ink">计划达成明细</h2>
              {data.execution.planStats.length === 0 ? (
                <div className="py-6 text-center text-xs text-ink3">暂无活跃计划</div>
              ) : (
                <div className="space-y-2.5">
                  {data.execution.planStats.slice(0, 8).map((p) => (
                    <div key={p.planId} className="space-y-1 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-medium text-ink">{p.title}</span>
                        <span className="num shrink-0 text-ink3">
                          {p.targetDays !== null ? `${p.doneDays}/${p.targetDays} 天` : `${p.doneDays} 天`}
                        </span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface2">
                        <div
                          className="h-full rounded-full bg-accent transition-all"
                          style={{ width: `${p.rate !== null ? Math.round(p.rate * 100) : Math.min(100, p.doneDays * 15)}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        </div>
      )}

      {data && tab === "metrics" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-ink3">不同单位独立成组展示，永不混加</p>
            <button
              type="button"
              onClick={() => {
                if (showManage) {
                  setShowManage(false);
                  void load(range);
                } else {
                  setShowManage(true);
                }
              }}
              className="rounded-lg border border-line bg-surface px-3 py-1.5 text-xs text-ink2 transition hover:border-accent hover:text-accent"
            >
              {showManage ? "返回专业图表" : "分类管理（合并 / 归档）"}
            </button>
          </div>

          {showManage ? (
            <Panels />
          ) : (
            <>
              {data.metrics.unitPanels.length > 0 && (
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  {data.metrics.unitPanels.map((group) => (
                    <section key={group.unit} className="rounded-xl border border-line bg-surface p-4">
                      <div className="mb-3 flex items-baseline justify-between gap-2">
                        <h3 className="text-sm font-semibold text-ink">
                          {group.metricMode === "gauge" ? "状态指标" : "累计汇总"} · {group.unit}
                        </h3>
                        <span className="num text-xs text-ink3">{group.count} 笔</span>
                      </div>
                      {group.metricMode === "cumulative" ? (
                        <DonutBreakdown
                          items={group.categories.map((c) => ({ label: c.category, value: c.total, count: c.count }))}
                          unit={group.unit}
                          centerLabel="合计"
                          onSelect={(cat) => setSelectedCat(cat)}
                        />
                      ) : (
                        <div className="space-y-2">
                          {group.categories.map((c) => (
                            <button
                              key={c.category}
                              type="button"
                              onClick={() => setSelectedCat(c.category)}
                              className="flex w-full items-center justify-between rounded-lg bg-surface2/60 px-3 py-2 text-left text-xs transition hover:bg-surface2"
                            >
                              <span className="font-medium text-ink">{c.category}</span>
                              <span className="num text-ink2">
                                最新 {c.latest !== null ? fmtValue(c.latest, group.unit) : "—"} · 均值{" "}
                                {c.avg !== null ? fmtValue(c.avg, group.unit) : "—"}
                              </span>
                            </button>
                          ))}
                        </div>
                      )}
                    </section>
                  ))}
                </div>
              )}

              {data.metrics.categories.length === 0 ? (
                <div className="rounded-xl border border-dashed border-line bg-surface px-4 py-12 text-center text-sm text-ink3">
                  当前时间范围没有数值或流水记录
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap gap-1.5">
                    {data.metrics.categories.map((c) => (
                      <button
                        key={c.category}
                        type="button"
                        onClick={() => setSelectedCat(c.category)}
                        className={`rounded-full px-3 py-1 text-xs transition ${
                          activeCategory?.category === c.category
                            ? "bg-accent2 font-medium text-white"
                            : "border border-line bg-surface text-ink2 hover:text-ink"
                        }`}
                      >
                        {c.category}
                        <span className="num ml-1 opacity-70">{c.count}</span>
                      </button>
                    ))}
                  </div>
                  {activeCategory && <CategoryDetailPanel cat={activeCategory} range={range} />}
                </>
              )}
            </>
          )}
        </div>
      )}

      {data && tab === "rhythm" && (
        <div className="space-y-4">
          <section className="rounded-xl border border-line bg-surface p-4">
            <h2 className="mb-3 text-sm font-semibold text-ink">活跃时段矩阵（{data.rangeLabel}）</h2>
            <PunchcardMatrix cells={data.rhythm.punchcard} />
            <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
              {(
                [
                  ["早晨 05—11", data.rhythm.hourBuckets.morning],
                  ["白天 11—17", data.rhythm.hourBuckets.afternoon],
                  ["傍晚 17—23", data.rhythm.hourBuckets.evening],
                  ["深夜 23—05", data.rhythm.hourBuckets.night],
                ] as const
              ).map(([label, n]) => (
                <div key={label} className="rounded-lg bg-surface2/60 p-2.5 text-center">
                  <div className="text-[11px] text-ink3">{label}</div>
                  <div className="num mt-0.5 text-lg font-semibold text-ink">{n}</div>
                </div>
              ))}
            </div>
          </section>

          <section className="rounded-xl border border-line bg-surface p-4">
            <h2 className="mb-2.5 text-sm font-semibold text-ink">关键习惯带动效应</h2>
            <DumbbellLiftChart items={data.rhythm.keystoneLifts} />
          </section>

          <section className="rounded-xl border border-line bg-surface p-4">
            <h2 className="mb-2 text-sm font-semibold text-ink">负荷与次日持续率</h2>
            {data.rhythm.loadCurve.length === 0 ? (
              <p className="py-4 text-xs text-ink3">累积 ≥ 7 个活跃打卡日且有次日观测样本后解锁负荷甜点分析</p>
            ) : (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                {data.rhythm.loadCurve.map((b) => (
                  <div key={b.bucket} className="rounded-lg bg-surface2/60 p-3 text-center">
                    <div className="text-[11px] text-ink3">当日打卡 {b.bucket} 次</div>
                    <div className="num mt-1 text-xl font-semibold text-accent">{b.nextDayActiveRate}%</div>
                    <div className="num mt-0.5 text-[10px] text-ink3">次日仍活跃 · {b.days} 天样本</div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* 7 天个人实验 */}
          {rhythmErr && (
            <div className="flex items-center justify-between rounded-xl border border-warm/40 bg-warm2/40 px-4 py-2.5 text-xs text-ink">
              <span>实验与记忆图谱加载失败：{rhythmErr}</span>
              <button type="button" onClick={() => void loadRhythmExtras()} className="rounded bg-accent2 px-2.5 py-1 text-white">重试</button>
            </div>
          )}
          <section className="rounded-xl border border-line bg-surface p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-ink">个人实验（Before / After）</h2>
                <p className="text-[11px] text-ink3">冻结实验开始前 7 天基线，实时对比实验期变化</p>
              </div>
              <button
                type="button"
                onClick={() => setExpOpen((v) => !v)}
                className="rounded-lg bg-accent2 px-3 py-1.5 text-xs font-medium text-white transition hover:opacity-90"
              >
                {expOpen ? "收起" : "＋ 发起实验"}
              </button>
            </div>
            {expOpen && (
              <div className="mb-4 rounded-xl border border-line bg-surface2/40 p-3.5 text-xs">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <input
                    value={expTitle}
                    onChange={(e) => setExpTitle(e.target.value)}
                    placeholder="实验名（如：早起后先运动 15 分钟）"
                    className="rounded-lg border border-line bg-surface px-2.5 py-1.5 text-sm text-ink outline-none focus:border-accent"
                  />
                  <input
                    value={expHyp}
                    onChange={(e) => setExpHyp(e.target.value)}
                    placeholder="假设（可选：预期会带来什么改变）"
                    className="rounded-lg border border-line bg-surface px-2.5 py-1.5 text-sm text-ink outline-none focus:border-accent"
                  />
                  <select
                    value={expType}
                    onChange={(e) => {
                      setExpType(e.target.value as "checkins" | "habit" | "category");
                      setExpRef("");
                    }}
                    className="rounded-lg border border-line bg-surface px-2.5 py-1.5 text-sm text-ink"
                  >
                    <option value="checkins">观察：每日总打卡次数</option>
                    <option value="habit">观察：某习惯达成率</option>
                    <option value="category">观察：某分类均值/日均</option>
                  </select>
                  <div className="flex gap-2">
                    {expType === "habit" && (
                      <select
                        value={expRef}
                        onChange={(e) => setExpRef(e.target.value)}
                        className="min-w-0 flex-1 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-sm text-ink"
                      >
                        <option value="">选择习惯…</option>
                        {data.execution.planStats.map((p) => (
                          <option key={p.planId} value={p.planId}>{p.title}</option>
                        ))}
                      </select>
                    )}
                    {expType === "category" && (
                      <input
                        value={expRef}
                        onChange={(e) => setExpRef(e.target.value)}
                        placeholder="分类名（如：咖啡）"
                        className="min-w-0 flex-1 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-sm text-ink outline-none focus:border-accent"
                      />
                    )}
                    <input
                      type="number"
                      min={3}
                      max={30}
                      value={expDays}
                      onChange={(e) => setExpDays(e.target.value)}
                      className="num w-20 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-sm text-ink"
                      title="实验天数（3-30）"
                    />
                  </div>
                </div>
                <div className="mt-2.5 flex items-center gap-3">
                  <button
                    type="button"
                    disabled={expBusy}
                    onClick={async () => {
                      const daysNum = Number(expDays);
                      if (!Number.isInteger(daysNum) || daysNum < 3 || daysNum > 30) {
                        setExpErr("实验天数需为 3–30 的整数");
                        return;
                      }
                      setExpBusy(true);
                      setExpErr(null);
                      try {
                        await apiExperiments.create({
                          title: expTitle.trim(),
                          ...(expHyp.trim() ? { hypothesis: expHyp.trim() } : {}),
                          metricType: expType,
                          ...(expType !== "checkins" ? { metricRef: expRef.trim() } : {}),
                          durationDays: daysNum,
                        });
                        if (!mountedRef.current) return;
                        setExpTitle("");
                        setExpHyp("");
                        setExpRef("");
                        setExpOpen(false);
                        await loadRhythmExtras();
                      } catch (e) {
                        if (mountedRef.current) setExpErr(String((e as Error).message));
                      } finally {
                        if (mountedRef.current) setExpBusy(false);
                      }
                    }}
                    className="rounded-lg bg-accent2 px-3 py-1.5 font-medium text-white disabled:opacity-50"
                  >
                    {expBusy ? "创建中…" : "冻结基线并开始"}
                  </button>
                  {expErr && <span className="text-warm">{expErr}</span>}
                </div>
              </div>
            )}
            {experiments.length === 0 ? (
              <p className="py-4 text-xs text-ink3">还没有进行中的实验——挑一个想验证的小改变跑 7 天</p>
            ) : (
              <div className="space-y-2.5">
                {experiments.map((exp) => (
                  <div key={exp.id} className="rounded-xl border border-line bg-surface2/40 p-3.5 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <span className={`mr-1.5 rounded px-1.5 py-0.5 text-[10px] font-medium ${exp.status === "active" ? "bg-accent3 text-accent" : "bg-surface2 text-ink3"}`}>
                          {exp.status === "active" ? `进行中 ${exp.elapsedDays}/${exp.totalDays}天` : exp.status === "concluded" ? "已结项" : "已中止"}
                        </span>
                        <span className="font-semibold text-ink">{exp.title}</span>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        {exp.status === "active" && (
                          <button
                            type="button"
                            disabled={expActionBusy !== null}
                            onClick={async () => {
                              const note = window.prompt("一句话记录本次实验结论（可留空）：", "");
                              if (note === null) return;
                              setExpActionBusy(exp.id);
                              try {
                                await apiExperiments.conclude(exp.id, { status: "concluded", conclusion: note });
                                await loadRhythmExtras();
                              } catch (e) {
                                window.alert(String((e as Error).message));
                              } finally {
                                if (mountedRef.current) setExpActionBusy(null);
                              }
                            }}
                            className="text-accent hover:underline disabled:opacity-50"
                          >
                            结项
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={expActionBusy !== null}
                          onClick={async () => {
                            if (!window.confirm(`删除实验「${exp.title}」？`)) return;
                            setExpActionBusy(exp.id);
                            try {
                              await apiExperiments.remove(exp.id);
                              await loadRhythmExtras();
                            } catch (e) {
                              window.alert(String((e as Error).message));
                            } finally {
                              if (mountedRef.current) setExpActionBusy(null);
                            }
                          }}
                          className="text-ink3 hover:text-warm disabled:opacity-50"
                        >
                          删除
                        </button>
                      </div>
                    </div>
                    {exp.hypothesis && <p className="mt-1 text-ink2">假设：{exp.hypothesis}</p>}
                    <div className="mt-2 grid grid-cols-3 gap-2 rounded-lg bg-surface p-2 text-center tabular-nums">
                      <div>
                        <div className="text-[10px] text-ink3">前 7 天基线</div>
                        <div className="mt-0.5 font-medium text-ink2">{exp.baseline.value} {exp.baseline.unit ?? ""}</div>
                      </div>
                      <div>
                        <div className="text-[10px] text-ink3">实验期当前</div>
                        <div className="mt-0.5 font-semibold text-ink">{exp.current.value} {exp.current.unit ?? ""}</div>
                      </div>
                      <div>
                        <div className="text-[10px] text-ink3">变化</div>
                        <div className={`mt-0.5 font-semibold ${exp.deltaAbs >= 0 ? "text-accent" : "text-warm"}`}>
                          {exp.deltaAbs >= 0 ? "+" : ""}{exp.deltaAbs}
                          {exp.deltaPct !== null ? ` (${exp.deltaPct >= 0 ? "+" : ""}${exp.deltaPct}%)` : ""}
                        </div>
                      </div>
                    </div>
                    {exp.conclusion && <div className="mt-2 text-ink2">结论：{exp.conclusion}</div>}
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* 关于我（Me Map） */}
          <section className="rounded-xl border border-line bg-surface p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-ink">关于我（记忆图谱）</h2>
              {onOpenMemory && (
                <button type="button" onClick={onOpenMemory} className="text-xs text-accent hover:underline">
                  管理完整记忆 →
                </button>
              )}
            </div>
            {(() => {
              const states = meItems.filter((m) => m.kind === "state" && m.stateStatus !== "resolved");
              const interests = meItems.filter((m) => m.kind === "interest");
              const profiles = meItems.filter((m) => m.kind === "profile" || m.kind === "preference");
              return (
                <div className="grid grid-cols-1 gap-3 text-xs md:grid-cols-3">
                  <div className="rounded-lg bg-surface2/55 p-3">
                    <div className="mb-1.5 font-medium text-ink2">当前状态</div>
                    {states.length === 0 ? (
                      <p className="text-ink3">暂无进行中状态</p>
                    ) : (
                      <ul className="space-y-1 text-ink">
                        {states.slice(0, 6).map((s) => <li key={s.id} className="truncate">• {s.content}</li>)}
                      </ul>
                    )}
                  </div>
                  <div className="rounded-lg bg-surface2/55 p-3">
                    <div className="mb-1.5 font-medium text-ink2">兴趣引力</div>
                    {interests.length === 0 && meTopics.length === 0 ? (
                      <p className="text-ink3">多聊聊就会长出主题引力</p>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {interests.slice(0, 8).map((it) => (
                          <span key={it.id} className="rounded-full bg-accent3 px-2 py-0.5 text-[11px] text-accent">{it.topic || it.content}</span>
                        ))}
                        {meTopics.slice(0, 6).map((t) => (
                          <span key={t.id} className="rounded-full border border-line bg-surface px-2 py-0.5 text-[11px] text-ink3">
                            {t.topic} · {t.hits}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="rounded-lg bg-surface2/55 p-3">
                    <div className="mb-1.5 font-medium text-ink2">偏好与画像</div>
                    {profiles.length === 0 ? (
                      <p className="text-ink3">暂无画像/偏好记录</p>
                    ) : (
                      <ul className="space-y-1 text-ink">
                        {profiles.slice(0, 6).map((p) => <li key={p.id} className="truncate">• {p.content}</li>)}
                      </ul>
                    )}
                  </div>
                </div>
              );
            })()}
          </section>
        </div>
      )}
    </div>
  );
}
