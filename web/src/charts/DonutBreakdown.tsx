// 单量纲环图构成（严禁跨量纲混入同一环图；支持悬停/点击联动图例）

import { useState } from "react";
import { fmtValue, SERIES_PALETTE } from "./utils";

export interface DonutItem {
  label: string;
  value: number;
  count?: number;
}

export function DonutBreakdown({
  items,
  unit,
  centerLabel = "合计",
  size = 136,
  onSelect,
}: {
  items: DonutItem[];
  unit?: string;
  centerLabel?: string;
  size?: number;
  onSelect?: (label: string) => void;
}) {
  const [active, setActive] = useState<number | null>(null);
  const positive = items.filter((it) => it.value > 0);
  const hasNonPositive = positive.length < items.length;
  const total = positive.reduce((s, it) => s + it.value, 0);

  if (positive.length === 0 || total <= 0) {
    return <div className="py-6 text-center text-xs text-[var(--ink-3)]">本期无正数构成</div>;
  }

  // 超 5 项折叠为「其他」保持视觉清爽
  const slices =
    positive.length > 5
      ? [
          ...positive.slice(0, 5),
          {
            label: "其他",
            value: positive.slice(5).reduce((s, it) => s + it.value, 0),
          },
        ]
      : positive;

  const r = size * 0.37;
  const stroke = Math.max(12, size * 0.14);
  const circ = 2 * Math.PI * r;
  let acc = 0;

  const focusItem = active !== null && slices[active] ? slices[active]! : null;

  return (
    <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-center">
      <div className="relative shrink-0" style={{ width: size, height: size }}>
        <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90">
          <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--surface-2)" strokeWidth={stroke} />
          {slices.map((s, i) => {
            const frac = s.value / total;
            const len = Math.max(2, frac * circ - (slices.length > 1 ? 1.5 : 0));
            const offset = -acc * circ;
            acc += frac;
            const color = SERIES_PALETTE[i % SERIES_PALETTE.length]!;
            const isDim = active !== null && active !== i;
            return (
              <circle
                key={s.label}
                cx={size / 2}
                cy={size / 2}
                r={r}
                fill="none"
                stroke={color}
                strokeWidth={active === i ? stroke + 2 : stroke}
                strokeDasharray={`${len} ${circ}`}
                strokeDashoffset={offset}
                opacity={isDim ? 0.35 : 1}
                className="cursor-pointer transition-opacity"
                onMouseEnter={() => setActive(i)}
                onMouseLeave={() => setActive(null)}
                onClick={() => {
                  setActive(active === i ? null : i);
                  if (s.label !== "其他") onSelect?.(s.label);
                }}
              />
            );
          })}
        </svg>
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-3 text-center">
          <span className="truncate text-[10px] text-[var(--ink-3)]">{focusItem ? focusItem.label : centerLabel}</span>
          <span className="text-sm font-semibold tabular-nums text-[var(--ink)]">
            {fmtValue(focusItem ? focusItem.value : total, unit)}
          </span>
          {focusItem && (
            <span className="text-[10px] tabular-nums text-[var(--ink-3)]">
              {Math.round((focusItem.value / total) * 100)}%
            </span>
          )}
        </div>
      </div>

      <div className="min-w-0 flex-1 space-y-1.5 w-full">
        {hasNonPositive && (
          <div className="px-2 text-[10px] text-[var(--ink-3)]">仅统计正数构成（已忽略 0 或负数退款项）</div>
        )}
        {slices.map((s, i) => {
          const pct = Math.round((s.value / total) * 100);
          const color = SERIES_PALETTE[i % SERIES_PALETTE.length]!;
          const isActive = active === i;
          return (
            <button
              key={s.label}
              type="button"
              onMouseEnter={() => setActive(i)}
              onMouseLeave={() => setActive(null)}
              onClick={() => {
                setActive(isActive ? null : i);
                if (s.label !== "其他") onSelect?.(s.label);
              }}
              className={`flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left text-xs transition ${
                isActive ? "bg-[var(--surface-2)]" : "hover:bg-[var(--surface-2)]/70"
              }`}
            >
              <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: color }} />
              <span className="min-w-0 flex-1 truncate text-[var(--ink)]">{s.label}</span>
              <span className="tabular-nums text-[var(--ink-2)]">{fmtValue(s.value, unit)}</span>
              <span className="w-9 text-right tabular-nums text-[var(--ink-3)]">{pct}%</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
