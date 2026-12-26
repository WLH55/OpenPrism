// 90 天双层日历热力图（周一对齐、星期/月份坐标轴、图层切换、点击查看当日明细）

import { useState } from "react";

export interface CalendarCell {
  date: string;
  flows: number;
  checkins: number;
  total: number;
}

type Layer = "total" | "checkins" | "flows";

const WEEK_LABELS = ["一", "", "三", "", "五", "", "日"];

function isoWeekdayFromDate(dateStr: string): number {
  const [y, m, d] = dateStr.split("-").map(Number);
  const js = new Date(Date.UTC(y!, (m ?? 1) - 1, d ?? 1)).getUTCDay();
  return js === 0 ? 7 : js;
}

export function CalendarHeatmap({
  days,
  onDayClick,
}: {
  days: CalendarCell[];
  onDayClick?: (date: string) => void;
}) {
  const [layer, setLayer] = useState<Layer>("total");
  const [selectedDate, setSelectedDate] = useState<string | null>(null);

  if (days.length === 0) return null;

  const valueOf = (c: CalendarCell) => (layer === "checkins" ? c.checkins : layer === "flows" ? c.flows : c.total);
  const maxVal = Math.max(1, ...days.map(valueOf));

  // 周一对齐前置占位
  const firstWd = isoWeekdayFromDate(days[0]!.date);
  const leadPad = Array.from({ length: firstWd - 1 }, () => null as CalendarCell | null);
  const padded = [...leadPad, ...days];
  const weeks: Array<Array<CalendarCell | null>> = [];
  for (let i = 0; i < padded.length; i += 7) {
    const col = padded.slice(i, i + 7);
    while (col.length < 7) col.push(null);
    weeks.push(col);
  }

  const levelBg = (v: number): string => {
    if (v <= 0) return "var(--surface-2)";
    const ratio = v / maxVal;
    if (layer === "flows") {
      if (ratio <= 0.25) return "color-mix(in srgb, var(--warm) 25%, var(--surface))";
      if (ratio <= 0.5) return "color-mix(in srgb, var(--warm) 50%, var(--surface))";
      if (ratio <= 0.75) return "color-mix(in srgb, var(--warm) 75%, var(--surface))";
      return "var(--warm)";
    }
    if (ratio <= 0.25) return "color-mix(in srgb, var(--accent) 24%, var(--surface))";
    if (ratio <= 0.5) return "color-mix(in srgb, var(--accent) 48%, var(--surface))";
    if (ratio <= 0.75) return "color-mix(in srgb, var(--accent) 74%, var(--surface))";
    return "var(--accent)";
  };

  const selected = selectedDate ? days.find((d) => d.date === selectedDate) ?? null : null;

  let lastMonth = "";
  const monthMarkers = weeks.map((col) => {
    const real = col.find((c): c is CalendarCell => c !== null);
    if (!real) return "";
    const m = real.date.slice(5, 7);
    if (m === lastMonth) return "";
    lastMonth = m;
    return `${Number(m)}月`;
  });

  return (
    <div className="min-w-0">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-full bg-[var(--surface-2)] p-0.5 text-[11px]">
          {(
            [
              ["total", "全部活跃"],
              ["checkins", "仅打卡"],
              ["flows", "仅记录"],
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              type="button"
              onClick={() => setLayer(k)}
              className={`rounded-full px-2.5 py-0.5 transition ${
                layer === k ? "bg-[var(--surface)] font-medium text-[var(--ink)] shadow-sm" : "text-[var(--ink-3)] hover:text-[var(--ink-2)]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="text-[11px] tabular-nums text-[var(--ink-3)]">
          {selected ? (
            <span>
              <span className="font-medium text-[var(--ink)]">{selected.date}</span> · 打卡 {selected.checkins} · 记录 {selected.flows}
            </span>
          ) : (
            <span>点击格子查看当日</span>
          )}
        </div>
      </div>

      <div className="overflow-x-auto pb-1">
        <div className="inline-flex flex-col gap-1">
          <div className="flex pl-5 text-[10px] text-[var(--ink-3)]">
            {monthMarkers.map((label, wi) => (
              <div key={wi} className="w-[15px] shrink-0 overflow-visible whitespace-nowrap">
                {label}
              </div>
            ))}
          </div>
          <div className="flex gap-1">
            <div className="flex w-4 flex-col justify-between py-0.5 text-[9px] text-[var(--ink-3)]">
              {WEEK_LABELS.map((l, i) => (
                <span key={i} className="h-[11px] leading-[11px]">
                  {l}
                </span>
              ))}
            </div>
            <div className="flex gap-[3px]">
              {weeks.map((col, wi) => (
                <div key={wi} className="flex flex-col gap-[3px]">
                  {col.map((cell, ri) => {
                    if (!cell) return <div key={`empty-${wi}-${ri}`} className="h-[11px] w-[11px]" />;
                    const v = valueOf(cell);
                    const isSel = cell.date === selectedDate;
                    return (
                      <button
                        key={cell.date}
                        type="button"
                        title={`${cell.date}：打卡 ${cell.checkins} · 记录 ${cell.flows}`}
                        onClick={() => {
                          setSelectedDate(isSel ? null : cell.date);
                          onDayClick?.(cell.date);
                        }}
                        style={{ backgroundColor: levelBg(v) }}
                        className={`h-[11px] w-[11px] rounded-[2.5px] transition ${
                          isSel ? "ring-2 ring-[var(--ink)] ring-offset-1 ring-offset-[var(--surface)]" : "hover:scale-110"
                        }`}
                      />
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      <div className="mt-2 flex items-center justify-end gap-1 text-[10px] text-[var(--ink-3)]">
        <span>少</span>
        {[0, 0.25, 0.5, 0.75, 1].map((r) => (
          <span
            key={r}
            className="h-2.5 w-2.5 rounded-[2px]"
            style={{ backgroundColor: r === 0 ? "var(--surface-2)" : levelBg(r * maxVal) }}
          />
        ))}
        <span>多</span>
      </div>
    </div>
  );
}
