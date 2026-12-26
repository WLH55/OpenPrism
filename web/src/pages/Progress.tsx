import { useCallback, useEffect, useState } from "react";
import { api4, type ProgressLoose } from "../api";
import { catColor } from "../catcolor";

const BUCKET_META = [
  { key: "morning", label: "早上", span: "05–11" },
  { key: "afternoon", label: "白天", span: "11–17" },
  { key: "evening", label: "傍晚", span: "17–23" },
  { key: "night", label: "深夜", span: "23–05" },
] as const;

/** 成长页（2026-12-26 P0 口径重构）：综合连胜 + 习惯 8 周达标矩阵 + 真实周完成率与 8 周节奏柱 + 活跃时段分布 + 同进度中性周环比 */
export function Progress() {
  const [view, setView] = useState<ProgressLoose | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setView(await api4.progress());
    } catch (e) {
      setError(`成长数据加载失败：${String((e as Error).message)}`);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (!view) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-6">
        {error ? (
          <div className="flex items-center justify-between gap-3 rounded-xl border border-warm/40 bg-warm2/40 px-4 py-3 text-sm text-warm">
            <span>{error}</span>
            <button type="button" onClick={() => void load()} className="shrink-0 font-medium underline">
              重试
            </button>
          </div>
        ) : (
          <p className="text-sm text-ink3">加载中…</p>
        )}
      </div>
    );
  }

  const ratePct = Math.round(view.completion.rate * 100);
  const weekly = view.weeklyDone8w ?? [];
  const doneThisWeek = weekly.at(-1)?.done ?? 0;
  const priorWeeksCount = view.activePriorWeeks ?? 0;
  const priorTotal = weekly.slice(0, -1).reduce((s, w) => s + w.done, 0);
  const priorAvg = priorWeeksCount > 0 ? priorTotal / priorWeeksCount : 0;
  const maxWeeklyDone = Math.max(1, ...weekly.map((w) => w.done));

  const buckets = view.hourBuckets ?? { morning: 0, afternoon: 0, evening: 0, night: 0 };
  const bucketTotal = buckets.morning + buckets.afternoon + buckets.evening + buckets.night;
  const habits = view.habitHistory ?? [];

  return (
    <div className="mx-auto max-w-2xl px-4 py-6">
      <header className="mb-5">
        <div className="text-xs text-ink3">复利向前 · 按用户时区折叠 · 同进度公平对照</div>
        <h1 className="text-2xl font-semibold tracking-tight text-ink">成长</h1>
      </header>

      {/* 核心复利三卡 */}
      <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-3">
        <div className="rounded-xl border border-line bg-surface px-4 py-3">
          <div className="text-xs text-ink2">连续活跃</div>
          <div className="num mt-1 text-xl font-semibold text-warm">{view.streakDays} 天</div>
          <div className="num mt-0.5 text-[11px] text-ink3">历史最长 {view.bestStreak} 天</div>
        </div>
        <div className="rounded-xl border border-line bg-surface px-4 py-3">
          <div className="text-xs text-ink2">打卡连胜</div>
          <div className="num mt-1 text-xl font-semibold text-accent">{view.checkinStreakDays ?? 0} 天</div>
          <div className="num mt-0.5 text-[11px] text-ink3">本周已打卡 {doneThisWeek} 次</div>
        </div>
        <div className="col-span-2 rounded-xl border border-line bg-surface px-4 py-3 md:col-span-1">
          <div className="text-xs text-ink2">本周计划完成率</div>
          <div className="num mt-1 text-xl font-semibold text-ink">{ratePct}%</div>
          <div className="num mt-0.5 text-[11px] text-ink3">
            完成 {view.completion.done}/{view.completion.total} 项
          </div>
        </div>
      </div>

      {/* 行为模式结论句 */}
      <section className="mb-5 rounded-xl border border-line bg-surface p-4">
        <h2 className="mb-2 text-sm font-semibold text-ink">系统从你的记录里看到</h2>
        {(view.insights ?? []).length === 0 ? (
          <p className="text-sm text-ink3">持续打卡或记流水后，这里会自动总结你的节律、连胜与周波动信号</p>
        ) : (
          <ul className="space-y-1.5">
            {(view.insights ?? []).map((text) => (
              <li key={text} className="flex gap-2 text-sm leading-relaxed text-ink">
                <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
                {text}
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* 习惯近 8 周达标矩阵（修复 D13 跨期重置后往期达标不可见） */}
      {habits.length > 0 && (
        <section className="mb-5 rounded-xl border border-line bg-surface p-4">
          <div className="mb-3 flex items-baseline justify-between gap-2">
            <h2 className="text-sm font-semibold text-ink">习惯 8 周达标矩阵</h2>
            <span className="text-xs text-ink3">左→右近 8 周（最右为本周）</span>
          </div>
          <div className="space-y-3">
            {habits.map((h) => {
              const unitWord = h.streakUnit === "week" ? "周" : "天";
              const hasWeeklyTarget = h.weeks.some((w) => w.target !== null);
              const metWeeks = h.weeks.filter((w) => w.met).length;
              return (
                <div key={h.planId} className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-ink">{h.title}</div>
                    <div className="num text-[11px] text-ink3">
                      连胜 {h.currentStreak} {unitWord} · 最长 {h.bestStreak} {unitWord}
                      {hasWeeklyTarget ? ` · 达标 ${metWeeks}/8 周` : ` · ${h.scope === "month" ? "月" : "年"}目标 ${h.timesPerPeriod} 天`}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {h.weeks.map((w, idx) => {
                      const isCurrent = idx === h.weeks.length - 1;
                      const bg = w.met
                        ? "bg-accent text-white"
                        : w.doneDays > 0
                          ? "bg-accent3 text-accent"
                          : "bg-surface2 text-ink3";
                      const tip =
                        w.target !== null
                          ? `${w.weekStart} 周：${w.doneDays}/${w.target} 天${w.met ? "（达标）" : ""}`
                          : `${w.weekStart} 周：打卡 ${w.doneDays} 天`;
                      return (
                        <div
                          key={w.weekStart}
                          title={tip}
                          className={`num flex h-7 w-7 flex-col items-center justify-center rounded-md text-[10px] font-medium ${bg} ${isCurrent ? "ring-1 ring-accent" : ""}`}
                        >
                          {w.doneDays}
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 本周计划完成率 + 近 8 周打卡节奏柱图 */}
      <section className="mb-5 rounded-xl border border-line bg-surface p-4">
        <h2 className="text-sm font-semibold text-ink">本周计划完成率与 8 周打卡节奏</h2>
        <p className="mt-0.5 text-xs text-ink3">
          本周应推进 {view.completion.total} 项，已完成 {view.completion.done} 项
          {priorAvg > 0 ? ` · 前 ${priorWeeksCount} 个活跃周均打卡 ${priorAvg.toFixed(1)} 次（本周已 ${doneThisWeek} 次）` : ""}
        </p>
        <div className="mt-3 flex items-center gap-3">
          <div className="h-2.5 flex-1 overflow-hidden rounded-full bg-surface2">
            <div className="h-full rounded-full bg-accent transition-all" style={{ width: `${ratePct}%` }} />
          </div>
          <span className="num text-sm font-semibold text-ink">{ratePct}%</span>
        </div>
        {weekly.some((w) => w.done > 0) && (
          <div className="mt-4">
            <div className="flex items-stretch gap-2" style={{ height: 80 }}>
              {weekly.map((w, idx) => {
                const isCurrent = idx === weekly.length - 1;
                const hPct = w.done > 0 ? Math.max(8, (w.done / maxWeeklyDone) * 100) : 0;
                return (
                  <div key={w.weekStart} className="flex flex-1 flex-col items-center gap-1" title={`${w.weekStart} 周：${w.done} 次打卡`}>
                    <span className="num h-3.5 text-[10px] leading-none text-ink3">{w.done > 0 ? w.done : ""}</span>
                    <div className="flex w-full flex-1 items-end">
                      <div
                        className="w-full rounded-t"
                        style={{
                          height: w.done > 0 ? `${hPct}%` : "2px",
                          background: isCurrent ? "var(--warm)" : w.done > 0 ? "var(--accent)" : "var(--surface-2)",
                        }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="num mt-1 flex justify-between text-[10px] text-ink3">
              <span>{weekly[0]?.weekStart.slice(5) ?? ""}</span>
              <span>本周（进行中）</span>
            </div>
          </div>
        )}
        {view.completion.total === 0 && (
          <p className="mt-2 text-xs text-ink3">本周还没有计划——可在「今天」页直接新建，或在微信/对话里说一句</p>
        )}
      </section>

      {/* 活跃时段分布（流水 ∪ 打卡，按用户真实时区） */}
      {bucketTotal > 0 && (
        <section className="mb-5 rounded-xl border border-line bg-surface p-4">
          <div className="mb-3 flex items-baseline justify-between">
            <h2 className="text-sm font-semibold text-ink">活跃时段分布</h2>
            <span className="num text-xs text-ink3">共 {bucketTotal} 次记录与打卡</span>
          </div>
          <div className="space-y-2">
            {BUCKET_META.map((b) => {
              const count = buckets[b.key];
              const pct = Math.round((count / bucketTotal) * 100);
              return (
                <div key={b.key} className="flex items-center gap-3 text-xs">
                  <span className="w-20 shrink-0 text-ink2">
                    {b.label} <span className="num text-ink3">{b.span}</span>
                  </span>
                  <div className="h-2 flex-1 overflow-hidden rounded-full bg-surface2">
                    <div className="h-full rounded-full bg-accent" style={{ width: `${pct}%` }} />
                  </div>
                  <span className="num w-16 shrink-0 text-right text-ink2">
                    {pct}% · {count}
                  </span>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 趋势对照（本周同进度 vs 上周同期；含归零项；中性展示） */}
      <section className="mb-5 rounded-xl border border-line bg-surface p-4">
        <h2 className="text-sm font-semibold text-ink">本周 vs 上周（同进度对照）</h2>
        <p className="mt-0.5 text-xs text-ink3">截至当前时刻 vs 上周同一时刻（笔数，含本周归零分类）</p>
        <div className="mt-4 space-y-3">
          {view.weekOverWeek.length === 0 && <p className="text-sm text-ink3">这两周还没有流水记录</p>}
          {view.weekOverWeek.map((w) => {
            const sum = w.thisWeek + w.lastWeek;
            const thisPct = sum === 0 ? 0 : (w.thisWeek / sum) * 100;
            const droppedToZero = w.thisWeek === 0 && w.lastWeek > 0;
            return (
              <div key={w.category} className="flex items-center gap-3">
                <span className="flex w-16 shrink-0 items-center gap-1.5 text-sm text-ink2">
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: catColor(w.category) }} />
                  <span className="truncate">{w.category}</span>
                </span>
                <div className="flex-1">
                  <div className="mb-1 flex justify-between text-xs text-ink3">
                    <span>本周 {w.thisWeek} 笔</span>
                    <span>上周同期 {w.lastWeek} 笔</span>
                  </div>
                  <div className="flex h-2 gap-1">
                    <div className="rounded-full" style={{ width: `${thisPct}%`, background: "var(--accent)" }} />
                    <div className="rounded-full bg-surface2" style={{ width: `${100 - thisPct}%` }} />
                  </div>
                </div>
                <span className={`num w-14 shrink-0 text-right text-sm font-medium ${droppedToZero ? "text-warm" : "text-ink2"}`}>
                  {w.deltaPct === null ? "新增" : droppedToZero ? "归零" : `${w.deltaPct > 0 ? "+" : ""}${w.deltaPct}%`}
                </span>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
