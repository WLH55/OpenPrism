// 多周习惯达标矩阵（诚实区分 day/week/month/year：month/year target=null 不造虚假周达标）

import { useState } from "react";
import type { HabitHistoryRowLoose } from "../api";

export function HabitMatrix({ rows }: { rows: HabitHistoryRowLoose[] }) {
  const [tip, setTip] = useState<string | null>(null);

  if (rows.length === 0) {
    return <div className="py-6 text-center text-xs text-[var(--ink-3)]">暂无习惯计划</div>;
  }

  const weekHeaders = rows[0]!.weeks.map((w) => w.weekStart.slice(5));

  return (
    <div className="min-w-0">
      <div className="mb-2 flex items-center justify-between gap-2 text-[11px] text-[var(--ink-3)]">
        <span>近 8 周达标追踪</span>
        <span className="truncate tabular-nums">{tip ?? "点击或悬停方格看周明细"}</span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[440px] border-separate border-spacing-y-1.5 text-xs">
          <thead>
            <tr className="text-[10px] font-normal text-[var(--ink-3)]">
              <th className="w-36 pb-1 pr-2 text-left font-normal">习惯</th>
              <th className="w-20 pb-1 pr-2 text-right font-normal">当前连胜</th>
              {weekHeaders.map((h) => (
                <th key={h} className="pb-1 text-center font-normal tabular-nums">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.planId}>
                <td className="max-w-[144px] truncate pr-2 font-medium text-[var(--ink)]" title={row.title}>
                  {row.title}
                </td>
                <td className="whitespace-nowrap pr-2 text-right tabular-nums text-[var(--ink-2)]">
                  {row.currentStreak > 0 ? (
                    <span className="font-medium text-[var(--accent)]">
                      {row.currentStreak} {row.streakUnit === "day" ? "天" : "周"}
                    </span>
                  ) : (
                    <span className="text-[var(--ink-3)]">—</span>
                  )}
                </td>
                {row.weeks.map((w) => {
                  const isTargetless = w.target === null;
                  const ratio = w.target && w.target > 0 ? Math.min(1, w.doneDays / w.target) : 0;
                  const bg = w.met
                    ? "var(--accent)"
                    : w.doneDays > 0
                      ? isTargetless
                        ? "color-mix(in srgb, var(--warm) 45%, var(--surface))"
                        : `color-mix(in srgb, var(--accent) ${Math.round(18 + ratio * 38)}%, var(--surface))`
                      : "var(--surface-2)";
                  const label = isTargetless
                    ? `${row.title} · ${w.weekStart} 周：打卡 ${w.doneDays} 天（跨周周期无周目标）`
                    : `${row.title} · ${w.weekStart} 周：${w.doneDays}/${w.target} 天${w.met ? " ✓ 达标" : ""}`;
                  return (
                    <td key={w.weekStart} className="px-0.5 text-center">
                      <button
                        type="button"
                        title={label}
                        onMouseEnter={() => setTip(label)}
                        onFocus={() => setTip(label)}
                        onClick={() => setTip(label)}
                        style={{ backgroundColor: bg }}
                        className={`mx-auto flex h-7 w-full max-w-[44px] items-center justify-center rounded-md text-[10px] font-medium tabular-nums transition hover:ring-1 hover:ring-[var(--ink-3)] ${
                          w.met ? "text-white" : w.doneDays > 0 ? "text-[var(--ink)]" : "text-[var(--ink-3)]"
                        }`}
                      >
                        {isTargetless ? (w.doneDays > 0 ? `${w.doneDays}天` : "·") : `${w.doneDays}/${w.target}`}
                      </button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
