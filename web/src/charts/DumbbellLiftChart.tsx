// 关键习惯带动效应哑铃图（比较「未完成日」vs「完成日」的其他计划均完成项数）

import { useContainerWidth } from "./utils";

export interface DumbbellItem {
  planId: string;
  title: string;
  withDays: number;
  withoutDays: number;
  withAvgOthers: number;
  withoutAvgOthers: number;
  liftAbs: number;
  liftPct: number | null;
}

export function DumbbellLiftChart({ items }: { items: DumbbellItem[] }) {
  const [ref, width] = useContainerWidth(480);

  if (items.length === 0) {
    return (
      <div className="py-4 text-xs text-[var(--ink-3)]">
        需要至少 2 个计划且某计划完成/未完成各 ≥ 4 天才会展示带动关系
      </div>
    );
  }

  const maxVal = Math.max(1, ...items.flatMap((it) => [it.withAvgOthers, it.withoutAvgOthers]));
  const barW = Math.max(100, width - 190);

  return (
    <div ref={ref} className="space-y-3">
      <div className="flex flex-wrap items-center gap-4 text-[11px] text-[var(--ink-3)]">
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-full border-2 border-[var(--ink-3)] bg-[var(--surface)]" />
          未完成日（其他计划均项）
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-full bg-[var(--accent)]" />
          完成日（其他计划均项）
        </span>
      </div>
      {items.map((it) => {
        const x1 = (it.withoutAvgOthers / maxVal) * 100;
        const x2 = (it.withAvgOthers / maxVal) * 100;
        const left = Math.min(x1, x2);
        const span = Math.abs(x2 - x1);
        const positive = it.liftAbs >= 0;
        return (
          <div key={it.planId} className="flex flex-wrap items-center gap-3 text-xs">
            <div className="w-28 shrink-0 truncate font-medium text-[var(--ink)]" title={it.title}>
              {it.title}
            </div>
            <div className="relative h-6 min-w-[120px] flex-1" style={{ maxWidth: `${barW + 24}px` }}>
              <div className="absolute inset-x-0 top-1/2 h-px bg-[var(--line)]" />
              <div
                className="absolute top-1/2 h-1 -translate-y-1/2 rounded-full"
                style={{
                  left: `${left}%`,
                  width: `${Math.max(1, span)}%`,
                  backgroundColor: positive ? "var(--accent)" : "var(--warm)",
                  opacity: 0.45,
                }}
              />
              <span
                className="absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-[var(--ink-3)] bg-[var(--surface)]"
                style={{ left: `${x1}%` }}
                title={`未完成日（${it.withoutDays} 天样本）：平均其他计划 ${it.withoutAvgOthers} 项`}
              />
              <span
                className="absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full"
                style={{ left: `${x2}%`, backgroundColor: positive ? "var(--accent)" : "var(--warm)" }}
                title={`完成日（${it.withDays} 天样本）：平均其他计划 ${it.withAvgOthers} 项`}
              />
            </div>
            <div className="w-24 shrink-0 text-right tabular-nums">
              <span className={`font-semibold ${positive ? "text-[var(--accent)]" : "text-[var(--warm)]"}`}>
                {positive ? "+" : ""}
                {it.liftAbs} 项
              </span>
              <span className="ml-1 text-[10px] text-[var(--ink-3)]">
                ({it.withDays}/{it.withoutDays}天)
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
}
