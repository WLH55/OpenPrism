// 7×12 活跃打卡气泡矩阵（星期 × 2 小时时段，纯 SVG，支持 hover/点击详情）

import { useState } from "react";
import { useContainerWidth } from "./utils";

export interface PunchcardDatum {
  weekday: number;
  slot: number;
  count: number;
  flows: number;
  checkins: number;
}

const WEEKDAYS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];

export function PunchcardMatrix({ cells }: { cells: PunchcardDatum[] }) {
  const [ref, width] = useContainerWidth(520);
  const [selected, setSelected] = useState<PunchcardDatum | null>(null);

  const maxCount = Math.max(1, ...cells.map((c) => c.count));
  const total = cells.reduce((s, c) => s + c.count, 0);
  if (total === 0) {
    return <div className="py-6 text-center text-xs text-[var(--ink-3)]">当前时间范围暂无活跃时段数据</div>;
  }

  const labelW = 36;
  const topH = 22;
  const colW = Math.max(24, (width - labelW - 8) / 12);
  const rowH = 26;
  const svgW = labelW + colW * 12 + 8;
  const svgH = topH + rowH * 7 + 6;
  const maxR = Math.min(colW, rowH) * 0.42;

  return (
    <div ref={ref} className="min-w-0">
      <div className="mb-2 flex items-center justify-between gap-2 text-[11px] text-[var(--ink-3)]">
        <span>星期 × 2 小时时段活跃分布</span>
        <span className="tabular-nums">
          {selected
            ? `${WEEKDAYS[selected.weekday - 1]} ${String(selected.slot * 2).padStart(2, "0")}:00–${String(selected.slot * 2 + 2).padStart(2, "0")}:00 · 打卡 ${selected.checkins} · 记录 ${selected.flows}`
            : "点击气泡查看时段明细"}
        </span>
      </div>
      <div className="overflow-x-auto">
        <svg width={svgW} height={svgH} viewBox={`0 0 ${svgW} ${svgH}`} className="block select-none">
          {Array.from({ length: 12 }, (_, slot) => (
            <text
              key={slot}
              x={labelW + slot * colW + colW / 2}
              y={14}
              textAnchor="middle"
              fontSize="10"
              fill="var(--ink-3)"
              className="tabular-nums"
            >
              {String(slot * 2).padStart(2, "0")}
            </text>
          ))}
          {WEEKDAYS.map((label, wi) => (
            <g key={label}>
              <text
                x={labelW - 6}
                y={topH + wi * rowH + rowH / 2 + 3}
                textAnchor="end"
                fontSize="10"
                fill="var(--ink-2)"
              >
                {label}
              </text>
              <line
                x1={labelW}
                y1={topH + wi * rowH + rowH / 2}
                x2={labelW + colW * 12}
                y2={topH + wi * rowH + rowH / 2}
                stroke="var(--line)"
                strokeWidth="0.6"
                opacity="0.55"
              />
            </g>
          ))}
          {cells.map((c) => {
            const cx = labelW + c.slot * colW + colW / 2;
            const cy = topH + (c.weekday - 1) * rowH + rowH / 2;
            const isSel = selected?.weekday === c.weekday && selected?.slot === c.slot;
            if (c.count === 0) {
              return <circle key={`${c.weekday}-${c.slot}`} cx={cx} cy={cy} r={2} fill="var(--surface-2)" />;
            }
            const r = Math.max(3.5, Math.sqrt(c.count / maxCount) * maxR);
            const ratio = c.count / maxCount;
            return (
              <circle
                key={`${c.weekday}-${c.slot}`}
                cx={cx}
                cy={cy}
                r={r}
                fill={ratio >= 0.65 ? "var(--accent)" : "color-mix(in srgb, var(--accent) 55%, var(--surface))"}
                stroke={isSel ? "var(--ink)" : "none"}
                strokeWidth="1.8"
                className="cursor-pointer transition-transform"
                onMouseEnter={() => setSelected(c)}
                onClick={() => setSelected(isSel ? null : c)}
              >
                <title>{`${WEEKDAYS[c.weekday - 1]} ${String(c.slot * 2).padStart(2, "0")}:00 · ${c.count} 次（打卡 ${c.checkins} / 记录 ${c.flows}）`}</title>
              </circle>
            );
          })}
        </svg>
      </div>
    </div>
  );
}
