// 信号趋势图（日粒度柱/点 + 7 日均线 MA7 + 异常峰值标注）

import { useState } from "react";
import { fmtCompact, fmtValue, niceTicks, smoothLinePath, useContainerWidth } from "./utils";

export interface SignalChartPoint {
  date: string;
  value: number;
  count: number;
  ma7: number | null;
  isOutlier: boolean;
  topNote?: string;
}

export function SignalTrendChart({
  data,
  mode,
  unit,
  height = 190,
}: {
  data: SignalChartPoint[];
  mode: "cumulative" | "gauge" | "count";
  unit?: string;
  height?: number;
}) {
  const [ref, width] = useContainerWidth(480);
  const [selected, setSelected] = useState<number | null>(null);

  if (data.length === 0) {
    return <div className="py-8 text-center text-xs text-[var(--ink-3)]">暂无趋势数据</div>;
  }

  const pad = { top: 18, right: 14, bottom: 26, left: 42 };
  const plotW = Math.max(80, width - pad.left - pad.right);
  const plotH = Math.max(60, height - pad.top - pad.bottom);

  const vals = data.filter((d) => d.count > 0 || mode !== "gauge").map((d) => d.value);
  const rawMax = Math.max(1, ...vals, ...data.map((d) => d.ma7 ?? 0));
  const rawMin = mode === "gauge" && vals.length > 0 ? Math.min(...vals) : Math.min(0, ...vals);
  const minY = mode === "gauge"
    ? (rawMin > 0 ? Math.max(0, Math.floor(rawMin * 0.96)) : Math.floor(rawMin * 1.05))
    : rawMin;
  const span = Math.max(1, rawMax - minY);
  const ticks = niceTicks(span, 3).map((t) => Math.round((t + minY) * 100) / 100);
  const maxY = ticks[ticks.length - 1] ?? minY + span;

  const xOf = (i: number) => pad.left + ((i + 0.5) / Math.max(1, data.length)) * plotW;
  const yOf = (v: number) => pad.top + plotH - (Math.max(0, Math.min(maxY - minY, v - minY)) / Math.max(0.001, maxY - minY)) * plotH;
  const barW = Math.max(2, Math.min(18, (plotW / Math.max(1, data.length)) * 0.62));

  const maPts = data
    .map((d, i) => (d.ma7 !== null ? { x: xOf(i), y: yOf(d.ma7) } : null))
    .filter((p): p is { x: number; y: number } => p !== null);
  const maPath = smoothLinePath(maPts);

  const activeIdx = selected !== null && selected < data.length ? selected : data.length - 1;
  const active = data[activeIdx]!;
  const labelStep = Math.max(1, Math.ceil(data.length / 6));
  const u = mode === "count" ? "笔" : unit;

  return (
    <div ref={ref} className="min-w-0">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px] tabular-nums">
        <div className="flex flex-wrap items-center gap-3">
          <span className="font-medium text-[var(--ink)]">{active.date}</span>
          <span className="text-[var(--ink-2)]">
            {active.count === 0 ? "无记录" : fmtValue(active.value, u)}
          </span>
          {active.ma7 !== null && (
            <span className="inline-flex items-center gap-1 text-[var(--accent)]">
              <span className="inline-block h-0.5 w-3 bg-[var(--accent)]" />
              7日均：{fmtValue(active.ma7, u)}
            </span>
          )}
          {active.isOutlier && (
            <span className="rounded-full bg-[var(--warm-2)] px-2 py-0.5 text-[10px] font-medium text-[var(--warm)]">
              峰值异常
            </span>
          )}
        </div>
        {active.topNote && (
          <span className="max-w-[200px] truncate text-[var(--ink-3)]" title={active.topNote}>
            “{active.topNote}”
          </span>
        )}
      </div>

      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        className="block w-full select-none overflow-visible"
      >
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

        {mode !== "gauge" &&
          data.map((d, i) => {
            if (d.value <= 0) return null;
            const x = xOf(i);
            const y = yOf(d.value);
            const h = Math.max(1, pad.top + plotH - y);
            const isSel = i === activeIdx;
            return (
              <rect
                key={d.date}
                x={x - barW / 2}
                y={y}
                width={barW}
                height={h}
                rx={Math.min(3, barW / 2)}
                fill={d.isOutlier ? "var(--warm)" : isSel ? "var(--accent)" : "var(--accent-3)"}
                stroke={isSel && !d.isOutlier ? "var(--accent)" : "none"}
                strokeWidth="1"
              />
            );
          })}

        {maPath && (
          <path d={maPath} fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" opacity={mode === "gauge" ? 1 : 0.9} />
        )}

        {data.map((d, i) => {
          const x = xOf(i);
          const showDot = mode === "gauge" ? d.count > 0 : d.isOutlier;
          const slotW = plotW / Math.max(1, data.length);
          const showLabel = i % labelStep === 0 || i === data.length - 1;
          return (
            <g key={`hit-${d.date}`}>
              {showDot && (
                <circle
                  cx={x}
                  cy={yOf(d.value)}
                  r={d.isOutlier ? 4.5 : i === activeIdx ? 4 : 3}
                  fill={d.isOutlier ? "var(--warm)" : "var(--surface)"}
                  stroke={d.isOutlier ? "var(--surface)" : "var(--accent)"}
                  strokeWidth="1.8"
                />
              )}
              {showLabel && (
                <text x={x} y={height - 8} textAnchor="middle" fontSize="10" fill="var(--ink-3)" className="tabular-nums">
                  {d.date.slice(5)}
                </text>
              )}
              <rect
                x={x - slotW / 2}
                y={pad.top}
                width={slotW}
                height={plotH}
                fill="transparent"
                onMouseEnter={() => setSelected(i)}
                onClick={() => setSelected(selected === i ? null : i)}
              />
            </g>
          );
        })}
      </svg>
    </div>
  );
}
