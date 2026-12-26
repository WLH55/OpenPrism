// 纯自研 SVG 图表工具（2026-12-26 P1：零第三方依赖，仅使用主题 CSS 变量与 tabular-nums）

import { useEffect, useRef, useState } from "react";

export const SERIES_PALETTE = [
  "var(--accent)",
  "var(--warm)",
  "#4c7c9b",
  "#9b6b5c",
  "#6d7e5c",
  "#83709c",
] as const;

export function niceTicks(maxVal: number, count = 4): number[] {
  if (!Number.isFinite(maxVal) || maxVal <= 0) return [0, 1];
  const rawStep = maxVal / Math.max(1, count);
  const mag = 10 ** Math.floor(Math.log10(rawStep));
  const norm = rawStep / mag;
  const niceNorm = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
  const step = niceNorm * mag;
  const top = Math.ceil(maxVal / step) * step;
  const ticks: number[] = [];
  for (let v = 0; v <= top + step * 0.001; v += step) {
    ticks.push(Math.round(v * 1000) / 1000);
  }
  return ticks;
}

export function fmtCompact(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 10000) return `${(n / 10000).toFixed(abs >= 100000 ? 0 : 1).replace(/\.0$/, "")}万`;
  if (abs >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  if (Number.isInteger(n)) return String(n);
  if (abs < 1) return n.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
  return n.toFixed(1).replace(/\.0$/, "");
}

export function fmtValue(n: number, unit?: string): string {
  const txt = Number.isInteger(n)
    ? n.toLocaleString("zh-CN")
    : Math.abs(n) < 1
      ? n.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")
      : n.toFixed(1).replace(/\.0$/, "");
  return unit ? `${txt} ${unit}` : txt;
}

/** 单调三次 Hermite 样条（Fritsch-Carlson），避免折线平滑后产生虚假过冲 */
export function smoothLinePath(points: Array<{ x: number; y: number }>): string {
  if (points.length === 0) return "";
  if (points.length === 1) return `M ${points[0]!.x.toFixed(1)} ${points[0]!.y.toFixed(1)}`;
  if (points.length === 2) {
    return `M ${points[0]!.x.toFixed(1)} ${points[0]!.y.toFixed(1)} L ${points[1]!.x.toFixed(1)} ${points[1]!.y.toFixed(1)}`;
  }
  const n = points.length;
  const dx: number[] = [];
  const dy: number[] = [];
  const m: number[] = [];
  for (let i = 0; i < n - 1; i += 1) {
    const dxi = points[i + 1]!.x - points[i]!.x;
    const dyi = points[i + 1]!.y - points[i]!.y;
    dx.push(dxi);
    dy.push(dyi);
    m.push(dxi === 0 ? 0 : dyi / dxi);
  }
  const tangents = new Array<number>(n).fill(0);
  tangents[0] = m[0]!;
  tangents[n - 1] = m[n - 2]!;
  for (let i = 1; i < n - 1; i += 1) {
    if (m[i - 1]! * m[i]! <= 0) tangents[i] = 0;
    else tangents[i] = (m[i - 1]! + m[i]!) / 2;
  }
  for (let i = 0; i < n - 1; i += 1) {
    if (m[i] === 0) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
    } else {
      const a = tangents[i]! / m[i]!;
      const b = tangents[i + 1]! / m[i]!;
      const s = a * a + b * b;
      if (s > 9) {
        const tau = 3 / Math.sqrt(s);
        tangents[i] = tau * a * m[i]!;
        tangents[i + 1] = tau * b * m[i]!;
      }
    }
  }
  let d = `M ${points[0]!.x.toFixed(1)} ${points[0]!.y.toFixed(1)}`;
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = points[i]!;
    const p1 = points[i + 1]!;
    const h = dx[i]! / 3;
    const c1x = p0.x + h;
    const c1y = p0.y + tangents[i]! * h;
    const c2x = p1.x - h;
    const c2y = p1.y - tangents[i + 1]! * h;
    d += ` C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
  }
  return d;
}

export function useContainerWidth(initial = 520): [React.RefObject<HTMLDivElement>, number] {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(initial);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      const w = Math.floor(el.getBoundingClientRect().width);
      if (w > 0) setWidth(w);
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const obs = new ResizeObserver(update);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);
  return [ref, width];
}
