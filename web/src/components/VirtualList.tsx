import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ScrollTarget } from "../store.ts";

export interface VirtualRow {
  key: string;
  itemIds: readonly string[];
  domIds?: readonly string[];
  estHeight: number;
  node: ReactNode;
}

export interface VirtualViewportProps {
  scrollRef?: React.RefObject<HTMLDivElement | null>;
  expectRef?: React.RefObject<number>;
  pinnedRef?: React.RefObject<boolean>;
  resetKey?: string;
  targetKey?: string | null;
  scrollTarget?: ScrollTarget | null;
  hasMoreAfter?: boolean;
}

const OVERSCAN_PX = 900;
const HYSTERESIS_PX = 350;
const INITIAL_PX = 2400;

function computeOffsets(rows: readonly VirtualRow[], heights: Map<string, number>): Float64Array {
  const tops = new Float64Array(rows.length + 1);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    tops[i + 1] = tops[i]! + (heights.get(row.key) ?? row.estHeight);
  }
  return tops;
}

function computeTailRange(rows: readonly VirtualRow[], tops: Float64Array): { start: number; end: number } {
  const n = rows.length;
  if (!n) return { start: 0, end: 0 };
  const total = tops[n]!;
  let start = n - 1;
  while (start > 0 && total - tops[start]! < INITIAL_PX) start -= 1;
  return { start, end: n };
}

function computeTargetRange(rows: readonly VirtualRow[], tops: Float64Array, targetIdx: number): { start: number; end: number } {
  const n = rows.length;
  if (!n || targetIdx < 0 || targetIdx >= n) return computeTailRange(rows, tops);
  let start = targetIdx;
  while (start > 0 && (tops[targetIdx]! - tops[start]! < OVERSCAN_PX + 300 || targetIdx - start < 8)) start -= 1;
  let end = targetIdx + 1;
  while (end < n && (tops[end]! - tops[targetIdx + 1]! < OVERSCAN_PX + 300 || end - (targetIdx + 1) < 8)) end += 1;
  return { start, end };
}

function findTargetIndex(rows: readonly VirtualRow[], target: ScrollTarget | null | undefined, targetKey: string | null | undefined): number {
  if (!target || !target.ready || !targetKey || target.key !== targetKey) return -1;
  if (target.domId) return rows.findIndex((r) => r.domIds?.includes(target.domId!));
  if (target.itemId) return rows.findIndex((r) => r.itemIds.includes(target.itemId!));
  return -1;
}

function findPrependShift(rows: readonly VirtualRow[], prevFirstKey: string | undefined, prevFirstItemId: string | undefined): number {
  if (!prevFirstKey || !rows.length || rows[0]!.key === prevFirstKey) return 0;
  const byKey = rows.findIndex((r) => r.key === prevFirstKey);
  if (byKey > 0) return byKey;
  if (prevFirstItemId) {
    const byItem = rows.findIndex((r) => r.itemIds.includes(prevFirstItemId));
    if (byItem > 0) return byItem;
  }
  return 0;
}

function getListStart(scrollEl: HTMLElement, topSpacer: HTMLElement | null): number {
  if (!topSpacer) return 0;
  return scrollEl.scrollTop + (topSpacer.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top);
}

function clampRangeForView(rows: readonly VirtualRow[], tops: Float64Array, viewTop: number, viewBottom: number): { start: number; end: number } {
  const n = rows.length;
  if (!n) return { start: 0, end: 0 };
  const wantTop = viewTop - OVERSCAN_PX;
  const wantBottom = viewBottom + OVERSCAN_PX;
  let start = 0;
  while (start < n - 1 && tops[start + 1]! < wantTop) start += 1;
  let end = start + 1;
  while (end < n && tops[end]! < wantBottom) end += 1;
  return { start, end };
}

export function VirtualList({
  rows,
  scrollRef,
  expectRef,
  pinnedRef,
  resetKey = "",
  targetKey,
  scrollTarget,
}: { rows: readonly VirtualRow[] } & VirtualViewportProps) {
  // 无滚动容器（单测 SSR renderToStaticMarkup 等）直接渲染原始列表，保持 zero overhead
  if (!scrollRef) {
    return <>{rows.map((row) => <Fragment key={row.key}>{row.node}</Fragment>)}</>;
  }
  return (
    <VirtualizedBody
      rows={rows}
      scrollRef={scrollRef}
      expectRef={expectRef}
      pinnedRef={pinnedRef}
      resetKey={resetKey}
      targetKey={targetKey}
      scrollTarget={scrollTarget}
    />
  );
}

function VirtualizedBody({
  rows,
  scrollRef,
  expectRef,
  pinnedRef,
  resetKey,
  targetKey,
  scrollTarget,
}: { rows: readonly VirtualRow[]; scrollRef: React.RefObject<HTMLDivElement | null>; resetKey: string } & Omit<VirtualViewportProps, "scrollRef" | "resetKey">) {
  const heightsRef = useRef<Map<string, number>>(new Map());
  const topSpacerRef = useRef<HTMLDivElement>(null);
  const bottomSpacerRef = useRef<HTMLDivElement>(null);
  const rowNodesRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const metaRef = useRef<{
    resetKey: string;
    len: number;
    firstKey?: string;
    firstItemId?: string;
    appliedTargetNonce: number;
    colWidth: number;
  }>({ resetKey: "", len: 0, appliedTargetNonce: -1, colWidth: 0 });

  const tops = computeOffsets(rows, heightsRef.current);
  const targetIdx = findTargetIndex(rows, scrollTarget, targetKey);
  const [range, setRange] = useState<{ start: number; end: number }>(() =>
    targetIdx !== -1 ? computeTargetRange(rows, tops, targetIdx) : computeTailRange(rows, tops),
  );

  // 同步计算本次渲染要画的窗口，避免切换会话/跳转/前插分页时出现一帧空洞或锚点卸载
  const prev = metaRef.current;
  let curStart = Math.max(0, Math.min(range.start, rows.length));
  let curEnd = Math.max(curStart, Math.min(range.end, rows.length));
  let prependShift = 0;
  let nextAppliedTargetNonce = prev.appliedTargetNonce;

  if (prev.resetKey !== resetKey) {
    heightsRef.current.clear();
    const freshTops = computeOffsets(rows, heightsRef.current);
    const next = targetIdx !== -1 ? computeTargetRange(rows, freshTops, targetIdx) : computeTailRange(rows, freshTops);
    curStart = next.start;
    curEnd = next.end;
    if (targetIdx !== -1 && scrollTarget) nextAppliedTargetNonce = scrollTarget.nonce;
  } else if (targetIdx !== -1 && scrollTarget && scrollTarget.nonce !== prev.appliedTargetNonce) {
    const next = computeTargetRange(rows, tops, targetIdx);
    curStart = next.start;
    curEnd = next.end;
    nextAppliedTargetNonce = scrollTarget.nonce;
  } else {
    prependShift = findPrependShift(rows, prev.firstKey, prev.firstItemId);
    if (prependShift > 0) {
      curStart = Math.max(0, curStart + prependShift - (curStart === 0 ? 12 : 0));
      curEnd = Math.min(rows.length, Math.max(curEnd + prependShift, curStart + 1));
    } else if (curEnd === prev.len && rows.length > prev.len && (pinnedRef?.current || rows.length - prev.len <= 4)) {
      curEnd = rows.length;
    }
  }

  // 让 ResizeObserver / scroll 回调永远拿到最新的 rows 与区间
  const latestRef = useRef({ rows, curStart, curEnd });
  latestRef.current = { rows, curStart, curEnd };

  const activeTops = prev.resetKey !== resetKey ? computeOffsets(rows, heightsRef.current) : tops;
  const topPad = activeTops[curStart] ?? 0;
  const bottomPad = Math.max(0, (activeTops[rows.length] ?? 0) - (activeTops[curEnd] ?? 0));

  const syncRangeFromScroll = () => {
    const el = scrollRef.current;
    const { rows: curRows, curStart: s, curEnd: e } = latestRef.current;
    const n = curRows.length;
    if (!el || !n) return;
    const curTops = computeOffsets(curRows, heightsRef.current);
    const listStart = getListStart(el, topSpacerRef.current);
    const viewTop = el.scrollTop - listStart;
    const viewBottom = viewTop + el.clientHeight;
    const needTop = s > 0 && curTops[s]! > viewTop - (OVERSCAN_PX - HYSTERESIS_PX);
    const needBottom = e < n && curTops[e]! < viewBottom + (OVERSCAN_PX - HYSTERESIS_PX);
    const excessTop = s > 0 && curTops[s]! < viewTop - (OVERSCAN_PX + HYSTERESIS_PX * 2);
    const excessBottom = e < n && curTops[e]! > viewBottom + (OVERSCAN_PX + HYSTERESIS_PX * 2);
    if (!needTop && !needBottom && !excessTop && !excessBottom) return;
    const next = clampRangeForView(curRows, curTops, viewTop, viewBottom);
    setRange((r) => (r.start === next.start && r.end === next.end ? r : next));
  };
  const syncRef = useRef(syncRangeFromScroll);
  syncRef.current = syncRangeFromScroll;

  const observerRef = useRef<ResizeObserver | null>(null);
  const observedRef = useRef<Set<HTMLDivElement>>(new Set());

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const colEl = topSpacerRef.current?.parentElement ?? null;
    const pendingNodes = new Set<HTMLDivElement>();
    let rafId = 0;

    const flushResize = () => {
      rafId = 0;
      const { rows: curRows, curStart: s, curEnd: e } = latestRef.current;
      const curEl = scrollRef.current;
      if (!curEl || !curRows.length) {
        pendingNodes.clear();
        return;
      }
      let colResized = false;
      if (colEl) {
        const w = colEl.clientWidth;
        if (w > 0) {
          if (metaRef.current.colWidth > 0 && Math.abs(w - metaRef.current.colWidth) > 2) {
            heightsRef.current.clear();
            colResized = true;
          }
          metaRef.current.colWidth = w;
        }
      }
      const indexByKey = new Map<string, number>();
      for (let i = s; i < e && i < curRows.length; i++) indexByKey.set(curRows[i]!.key, i);
      const topsBefore = computeOffsets(curRows, heightsRef.current);
      const listStart = getListStart(curEl, topSpacerRef.current);
      const viewTop = curEl.scrollTop - listStart;
      let aboveDelta = 0;
      let anyChanged = colResized;
      for (const node of pendingNodes) {
        const key = node.dataset.vkey;
        if (!key) continue;
        const idx = indexByKey.get(key);
        if (idx === undefined) continue;
        const newH = node.getBoundingClientRect().height;
        if (newH <= 0) continue;
        const oldH = heightsRef.current.get(key) ?? curRows[idx]!.estHeight;
        const delta = newH - oldH;
        if (Math.abs(delta) < 0.5) continue;
        anyChanged = true;
        if (!colResized && !pinnedRef?.current && topsBefore[idx]! + oldH <= viewTop + 8) {
          aboveDelta += delta;
        }
        heightsRef.current.set(key, newH);
      }
      pendingNodes.clear();
      if (!anyChanged) return;
      if (aboveDelta !== 0 && !pinnedRef?.current) {
        curEl.scrollTop += aboveDelta;
        if (expectRef) expectRef.current = curEl.scrollTop;
      }
      syncRef.current();
    };

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) pendingNodes.add(entry.target as HTMLDivElement);
      if (!rafId) rafId = window.requestAnimationFrame(flushResize);
    });
    observerRef.current = ro;
    for (const node of rowNodesRef.current.values()) {
      ro.observe(node);
      observedRef.current.add(node);
    }
    const onScroll = () => syncRef.current();
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      pendingNodes.clear();
      el.removeEventListener("scroll", onScroll);
      ro.disconnect();
      observedRef.current.clear();
      observerRef.current = null;
    };
  }, [scrollRef, expectRef, pinnedRef]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    // 测量当前挂在 DOM 上的每行真实高度，供后续滚动/翻页计算精确使用
    const activeNodes = new Set<HTMLDivElement>();
    for (let i = curStart; i < curEnd && i < rows.length; i++) {
      const row = rows[i]!;
      const node = rowNodesRef.current.get(row.key);
      if (!node) continue;
      activeNodes.add(node);
      const h = node.getBoundingClientRect().height;
      if (h > 0) heightsRef.current.set(row.key, h);
    }
    const ro = observerRef.current;
    if (ro) {
      for (const node of observedRef.current) {
        if (!activeNodes.has(node)) {
          ro.unobserve(node);
          observedRef.current.delete(node);
        }
      }
      for (const node of activeNodes) {
        if (!observedRef.current.has(node)) {
          ro.observe(node);
          observedRef.current.add(node);
        }
      }
    }
    const colEl = topSpacerRef.current?.parentElement;
    if (colEl) metaRef.current.colWidth = colEl.clientWidth;

    if (el && prependShift > 0) {
      const measuredTops = computeOffsets(rows, heightsRef.current);
      const added = measuredTops[prependShift] ?? 0;
      if (added > 0) {
        el.scrollTop += added;
        if (expectRef) expectRef.current = el.scrollTop;
      }
    }

    // 清理已经不在当前会话里的缓存，防止长期切换对话无限增长
    if (heightsRef.current.size > rows.length + 120) {
      const keep = new Set(rows.map((r) => r.key));
      for (const key of heightsRef.current.keys()) if (!keep.has(key)) heightsRef.current.delete(key);
    }

    metaRef.current = {
      resetKey,
      len: rows.length,
      firstKey: rows[0]?.key,
      firstItemId: rows[0]?.itemIds[0],
      appliedTargetNonce: nextAppliedTargetNonce,
      colWidth: colEl?.clientWidth ?? metaRef.current.colWidth,
    };

    if (range.start !== curStart || range.end !== curEnd) {
      setRange({ start: curStart, end: curEnd });
    }
  });

  const visible: ReactNode[] = [];
  for (let i = curStart; i < curEnd && i < rows.length; i++) {
    const row = rows[i]!;
    visible.push(
      <div
        key={row.key}
        className="vrow"
        data-vkey={row.key}
        ref={(el) => {
          if (el) rowNodesRef.current.set(row.key, el);
          else rowNodesRef.current.delete(row.key);
        }}
      >
        {row.node}
      </div>,
    );
  }

  return (
    <>
      <div ref={topSpacerRef} className="vspacer" aria-hidden="true" style={{ height: topPad }} />
      {visible}
      <div ref={bottomSpacerRef} className="vspacer" aria-hidden="true" style={{ height: bottomPad }} />
    </>
  );
}
