// 累计进度面积图（本期 vs 上期同进度 vs 匀速基准）：支持 hover 十字线与移动端点击选中

import { useId, useState } from "react";
import { fmtCompact, fmtValue, niceTicks, smoothLinePath, useContainerWidth } from "./utils";

export interface PaceAreaPoint {
  label: string;
  current: number | null;
  previous: number;
  ideal: number;
}

export function PaceAreaChart({
  data,
  unit,
  currentLabel = "本期累计",
  previousLabel = "上期累计",
  height = 190,
}: {
  data: PaceAreaPoint[];
  unit?: string;
  currentLabel?: string;
  previousLabel?: string;
  height?: number;
}) {
  const [ref, width] = useContainerWidth(480);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  if (data.length === 0) {
    return <div className="py-8 text-center text-xs text-[var(--ink-3)]">暂无累计数据</div>;
  }

  const pad = { top: 16, right: 14, bottom: 26, left: 42 };
  const plotW = Math.max(80, width - pad.left - pad.right);
  const plotH = Math.max(60, height - pad.top - pad.bottom);

  const allVals = data.flatMap((d) => [d.current ?? 0, d.previous, d.ideal]);
  const rawMin = Math.min(0, ...allVals);
  const rawMax = Math.max(rawMin + 1, ...allVals);
  const span = Math.max(1, rawMax - rawMin);
  const ticks = niceTicks(span, 3).map((t) => Math.round((t + rawMin) * 100) / 100);
  const maxY = ticks[ticks.length - 1] ?? rawMax;

  const xOf = (i: number) => pad.left + (data.length === 1 ? plotW / 2 : (i / (data.length - 1)) * plotW);
  const yOf = (v: number) => pad.top + plotH - ((v - rawMin) / Math.max(0.001, maxY - rawMin)) * plotH;

  const curPts = data
    .map((d, i) => (d.current !== null ? { x: xOf(i), y: yOf(d.current) } : null))
    .filter((p): p is { x: number; y: number } => p !== null);
  const prevPts = data.map((d, i) => ({ x: xOf(i), y: yOf(d.previous) }));
  const idealPts = data.map((d, i) => ({ x: xOf(i), y: yOf(d.ideal) }));

  const curLine = smoothLinePath(curPts);
  const prevLine = smoothLinePath(prevPts);
  const idealLine = idealPts.length >= 2 ? `M ${idealPts[0]!.x.toFixed(1)} ${idealPts[0]!.y.toFixed(1)} L ${idealPts[idealPts.length - 1]!.x.toFixed(1)} ${idealPts[idealPts.length - 1]!.y.toFixed(1)}` : "";
  const baseLineY = pad.top + plotH;
  const curArea = curPts.length >= 2
    ? `${curLine} L ${curPts[curPts.length - 1]!.x.toFixed(1)} ${baseLineY.toFixed(1)} L ${curPts[0]!.x.toFixed(1)} ${baseLineY.toFixed(1)} Z`
    : "";

  const activeIdx = hoverIdx !== null && hoverIdx < data.length ? hoverIdx : curPts.length > 0 ? curPts.length - 1 : 0;
  const active = data[activeIdx]!;
  const gradId = useId();
  const labelStep = Math.max(1, Math.ceil(data.length / 7));

  return (
    <div ref={ref} className="min-w-0">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px] tabular-nums">
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1.5 text-[var(--ink-2)]">
            <span className="inline-block h-2 w-2 rounded-full bg-[var(--accent)]" />
            {currentLabel}：{active.current !== null ? fmtValue(active.current, unit) : "—"}
          </span>
          <span className="inline-flex items-center gap-1.5 text-[var(--ink-3)]">
            <span className="inline-block h-0.5 w-3 border-t border-dashed border-[var(--ink-3)]" />
            {previousLabel}：{fmtValue(active.previous, unit)}
          </span>
        </div>
        <span className="text-[var(--ink-3)]">{active.label}</span>
      </div>
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        className="block w-full select-none overflow-visible"
        onMouseLeave={() => setHoverIdx(null)}
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.22" />
            <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.02" />
          </linearGradient>
        </defs>

        {ticks.map((t) => {
          const y = yOf(t);
          return (
            <g key={t}>
              <line x1={pad.left} y1={y} x2={width - pad.right} y2={y} stroke="var(--line)" strokeWidth="1" />
              <text x={pad.left - 6} y={y + 3} textAnchor="end" fontSize="10" fill="var(--ink-3)" className="tabular-nums">
                {fmtCompact(t)}
              </text>
            </g>
          );
        })}

        {idealLine && data[0]!.ideal >= 0 && data[data.length - 1]!.ideal > 0 && (
          <path d={idealLine} fill="none" stroke="var(--warm)" strokeWidth="1" strokeDasharray="3 4" opacity="0.55" />
        )}
        <path d={prevLine} fill="none" stroke="var(--ink-3)" strokeWidth="1.5" strokeDasharray="4 4" opacity="0.85" />
        {curArea && <path d={curArea} fill={`url(#${gradId})`} />}
        {curLine && <path d={curLine} fill="none" stroke="var(--accent)" strokeWidth="2.2" strokeLinecap="round" />}

        {hoverIdx !== null && (
          <line x1={xOf(hoverIdx)} y1={pad.top} x2={xOf(hoverIdx)} y2={baseLineY} stroke="var(--line)" strokeWidth="1" strokeDasharray="2 2" />
        )}

        {active.current !== null && (
          <circle cx={xOf(activeIdx)} cy={yOf(active.current)} r="4" fill="var(--accent)" stroke="var(--surface)" strokeWidth="2" />
        )}
        <circle cx={xOf(activeIdx)} cy={yOf(active.previous)} r="3" fill="var(--surface)" stroke="var(--ink-3)" strokeWidth="1.5" />

        {data.map((d, i) => {
          const showLabel = i % labelStep === 0 || i === data.length - 1;
          const x = xOf(i);
          const slotW = data.length === 1 ? plotW : plotW / (data.length - 1);
          return (
            <g key={`${d.label}-${i}`}>
              {showLabel && (
                <text x={x} y={height - 8} textAnchor="middle" fontSize="10" fill="var(--ink-3)" className="tabular-nums">
                  {d.label}
                </text>
              )}
              <rect
                x={x - slotW / 2}
                y={pad.top}
                width={slotW}
                height={plotH}
                fill="transparent"
                onMouseEnter={() => setHoverIdx(i)}
                onClick={() => setHoverIdx(hoverIdx === i ? null : i)}
              />
            </g>
          );
        })}
      </svg>
    </div>
  );
}
