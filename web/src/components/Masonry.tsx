import { Children, isValidElement, useLayoutEffect, useRef, useState, type ReactNode } from "react";

export interface Spot { col: number; top: number; span: number }

/**
 * 按先后一张张放：每张放进当前最矮的那列（一样矮放左边），所以读起来是从左到右、从上到下。
 * 高度单位是 px，gap 是上下两张之间的空隙；span 把空隙算在这张底下。
 */
export function place(heights: number[], cols: number, gap: number): Spot[] {
  const bottoms = Array<number>(Math.max(1, cols)).fill(0);
  return heights.map((height) => {
    const col = bottoms.indexOf(Math.min(...bottoms));
    const spot = { col, top: bottoms[col]!, span: Math.max(1, Math.ceil(height) + gap) };
    bottoms[col] += spot.span;
    return spot;
  });
}

const same = (a: Spot[], b: Spot[]) => a.length === b.length && a.every((spot, i) => spot.col === b[i]!.col && spot.top === b[i]!.top && spot.span === b[i]!.span);

/**
 * 错落排的卡片（动态、收藏）。CSS 多列是先排满左列再排右列，按时间排的列表新的会全挤在左边，所以自己排：
 * 容器是 1px 一行的 grid，列数由 CSS 的 grid-template-columns 定（窄屏一列就照常往下排），每张量出高度后放进最矮的那列。
 * 卡片变高（图片加载、展开）时重排。容器不是 grid 时（手机上的一列）不排。
 */
export function Masonry({ className, gap, children }: { className: string; gap: number; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [spots, setSpots] = useState<Spot[]>([]);
  const items = Children.toArray(children);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const layout = () => {
      const style = getComputedStyle(el);
      if (style.display !== "grid") return setSpots((prev) => (prev.length ? [] : prev));
      const cols = style.gridTemplateColumns.split(" ").filter(Boolean).length;
      const next = place([...el.children].map((child) => (child as HTMLElement).offsetHeight), cols, gap);
      setSpots((prev) => (same(prev, next) ? prev : next));
    };
    layout();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(layout);
    observer.observe(el);
    for (const child of el.children) observer.observe(child);
    return () => observer.disconnect();
  });
  return (
    <div className={className} ref={box}>
      {items.map((item, i) => {
        const spot = spots[i];
        return (
          <div key={isValidElement(item) ? item.key : i} className="masonry-i" style={spot ? { gridColumn: spot.col + 1, gridRow: `${spot.top + 1} / span ${spot.span}` } : undefined}>
            {item}
          </div>
        );
      })}
    </div>
  );
}
