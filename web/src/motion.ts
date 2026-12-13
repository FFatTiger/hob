// 动效的时间调度：哪些条目标是“新到的”、状态切走之后还要留多久、列表增删怎么过渡；
// 手势松手以后的走向：速度、投影、橡皮筋（纯函数，看大图、左滑回复、置顶头像拖动共用）。
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

export type Point = { x: number; y: number };

/** 系统开了「减弱动态效果」：位移、缩放一律瞬间到位，不滑、不弹。 */
export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** 速度只看最近这么久的采样（苹果的做法）。 */
const VELOCITY_WINDOW_MS = 100;

/**
 * 指针速度：pointermove 时 add，松手时 velocity 给 px/s。
 * 只记最近 100ms 的采样，按这段的头尾算，手停住再松就没有速度；采样不够两点返回 null。
 */
export class VelocityTracker {
  private samples: { t: number; x: number; y: number }[] = [];

  add(t: number, x: number, y: number) {
    this.samples.push({ t, x, y });
    this.trim(t);
  }

  velocity(t: number): Point | null {
    this.trim(t);
    const s = this.samples;
    if (s.length < 2) return null;
    const a = s[0]!;
    const b = s[s.length - 1]!;
    const dt = b.t - a.t;
    if (dt <= 0) return null;
    return { x: ((b.x - a.x) * 1000) / dt, y: ((b.y - a.y) * 1000) / dt };
  }

  reset() {
    this.samples.length = 0;
  }

  private trim(t: number) {
    const until = t - VELOCITY_WINDOW_MS;
    let i = 0;
    while (i < this.samples.length && this.samples[i]!.t < until) i++;
    if (i) this.samples.splice(0, i);
  }
}

/** 松手后还会滑多远（px）：指数衰减，v 是 px/s，d 是每毫秒剩下的比例（0.998 一秒衰减到 13%）。 */
export function project(v: number, d = 0.998): number {
  return ((v / 1000) * d) / (1 - d);
}

/** 橡皮筋：越过边界 overshoot 这么多时屏幕上动多少。越往外越拖不动，最多到 dim。 */
export function rubberband(overshoot: number, dim: number, c = 0.55): number {
  return (overshoot * dim * c) / (dim + c * Math.abs(overshoot));
}

/** 橡皮筋的逆：屏幕上越了 y，手指其实越了这么多。接着抓一个还没弹回来的东西时用。 */
export function unrubberband(y: number, dim: number, c = 0.55): number {
  return (y * dim) / (c * (dim - y));
}

/** 夹进 [min, max]：界内 1:1，界外的部分用橡皮筋。min 和 max 相等时（图比屏幕小的方向）怎么拖都算越界。 */
export function rubberClamp(pos: number, min: number, max: number, dim: number): number {
  if (pos > max) return max + rubberband(pos - max, dim);
  if (pos < min) return min - rubberband(min - pos, dim);
  return pos;
}

/** rubberClamp 的逆。 */
export function unrubberClamp(pos: number, min: number, max: number, dim: number): number {
  if (pos > max) return max + unrubberband(pos - max, dim);
  if (pos < min) return min - unrubberband(min - pos, dim);
  return pos;
}

/** --ease-in（cubic-bezier(0.22, 1, 0.36, 1)）起步的斜率（进度 / 归一化时间）：起步速度 = 斜率 × 距离 / 时长。 */
const EASE_IN_SLOPE = 1 / 0.22;

/** 松手后滑 dist 这么远要多久：让起步速度接近松手速度，再夹在 [min, max] 里（太短显得跳，太长显得拖沓）。 */
export function glideMs(dist: number, speed: number, min = 300, max = 1500): number {
  if (speed <= 0) return min;
  return Math.min(max, Math.max(min, (EASE_IN_SLOPE * dist * 1000) / speed));
}

/** 入场类名留这么久再摘掉，中间重渲染（流式追加）不会把动画掐断。 */
const FRESH_MS = 900;

const fresh = new Map<string, number>();

/** 标记为“新到的”：只有这些条目播入场动画。 */
export function markFresh(ids: string[]) {
  for (const id of ids) {
    if (fresh.has(id)) continue;
    fresh.set(
      id,
      window.setTimeout(() => fresh.delete(id), FRESH_MS),
    );
  }
}

export function isFresh(id: string): boolean {
  return fresh.has(id);
}

/** 重新拉对话、切换助手时清掉：历史消息不播入场。 */
export function clearFresh() {
  for (const t of fresh.values()) window.clearTimeout(t);
  fresh.clear();
}

/** 滚到对话里的那一条并闪一下：消息行闪气泡，卡片闪自己。 */
export function flashItem(row: HTMLElement, scroll = true) {
  const target = row.querySelector<HTMLElement>(".hov.msg > .u, .hov.msg > .b, .hov.msg > .tablecard, .jobcard, .q, .igen, .filecard, .imgcard, .media-audio, .media-video") ?? row;
  if (scroll) target.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "center" });
  target.classList.remove("quote-flash");
  void target.offsetWidth;
  target.classList.add("quote-flash");
  window.setTimeout(() => target.classList.remove("quote-flash"), 1100);
}

/** show 变 false 之后再多留 ms，用来播退场。 */
export function useLeave(show: boolean, ms = 180): { mounted: boolean; leaving: boolean } {
  const [mounted, setMounted] = useState(show);
  if (show && !mounted) setMounted(true);
  useEffect(() => {
    if (show || !mounted) return;
    const t = window.setTimeout(() => setMounted(false), ms);
    return () => window.clearTimeout(t);
  }, [show, mounted, ms]);
  return { mounted, leaving: mounted && !show };
}

/**
 * 层的进场与退场动画（WAAPI）：进场未播完就退场时，先读出当前屏幕上的位置再滑出，避免先跳回终点。
 */
export function useLayerMotion(
  ref: RefObject<HTMLElement | null>,
  {
    kind,
    leaving,
    instant = false,
    enabled = true,
  }: {
    kind: "layer" | "sheet";
    leaving: boolean;
    instant?: boolean;
    enabled?: boolean;
  },
) {
  const animRef = useRef<Animation | null>(null);
  const wasLeaving = useRef(false);
  const mounted = useRef(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!enabled || !el || typeof el.animate !== "function") return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const isInitial = !mounted.current;
    mounted.current = true;

    if (isInitial) {
      if (leaving) {
        wasLeaving.current = true;
        return;
      }
      if (instant) return;
      animRef.current?.cancel();
      if (reduced) {
        animRef.current = el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120, easing: "linear" });
      } else if (kind === "sheet") {
        animRef.current = el.animate(
          [{ opacity: 0, transform: "translateY(40px)" }, { opacity: 1, transform: "translateY(0)" }],
          { duration: 240, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
        );
      } else {
        animRef.current = el.animate(
          [{ transform: "translateX(100%)" }, { transform: "translateX(0)" }],
          { duration: 240, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
        );
      }
      return;
    }

    if (leaving && !wasLeaving.current) {
      wasLeaving.current = true;
      const computed = getComputedStyle(el);
      const fromTransform = computed.transform === "none" ? "translateX(0px)" : computed.transform;
      const fromOpacity = Number(computed.opacity);
      animRef.current?.cancel();
      if (reduced) {
        animRef.current = el.animate(
          [{ opacity: Number.isFinite(fromOpacity) ? fromOpacity : 1 }, { opacity: 0 }],
          { duration: 120, easing: "linear", fill: "forwards" },
        );
      } else if (kind === "sheet") {
        animRef.current = el.animate(
          [
            { opacity: Number.isFinite(fromOpacity) ? fromOpacity : 1, transform: fromTransform },
            { opacity: 0, transform: "translateY(40px)" },
          ],
          { duration: 180, easing: "cubic-bezier(0.4, 0, 1, 1)", fill: "forwards" },
        );
      } else {
        animRef.current = el.animate(
          [{ transform: fromTransform }, { transform: "translateX(100%)" }],
          { duration: 180, easing: "cubic-bezier(0.4, 0, 1, 1)", fill: "forwards" },
        );
      }
      return;
    }

    if (!leaving && wasLeaving.current) {
      wasLeaving.current = false;
      const computed = getComputedStyle(el);
      const fromTransform = computed.transform === "none" ? "translateX(0px)" : computed.transform;
      const fromOpacity = Number(computed.opacity);
      animRef.current?.cancel();
      if (reduced) {
        animRef.current = el.animate(
          [{ opacity: Number.isFinite(fromOpacity) ? fromOpacity : 0 }, { opacity: 1 }],
          { duration: 120, easing: "linear" },
        );
      } else if (kind === "sheet") {
        animRef.current = el.animate(
          [
            { opacity: Number.isFinite(fromOpacity) ? fromOpacity : 0, transform: fromTransform },
            { opacity: 1, transform: "translateY(0)" },
          ],
          { duration: 240, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
        );
      } else {
        animRef.current = el.animate(
          [{ transform: fromTransform }, { transform: "translateX(0)" }],
          { duration: 240, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
        );
      }
    }
  }, [ref, kind, leaving, instant, enabled]);

  useEffect(() => () => animRef.current?.cancel(), []);
}

export interface Row<T> {
  item: T;
  key: string;
  state: "still" | "enter" | "leave";
}

/**
 * 列表增删的过渡：新出现的 key 播入场，消失的 key 先留 exitMs 播退场再摘掉。
 * 首次渲染、或 resetTag 变了（换了助手）不播，避免整列一起动。keyOf 要是稳定的函数。
 */
export function useRows<T>(
  items: T[],
  keyOf: (item: T) => string,
  resetTag = "",
  exitMs = 200,
): Row<T>[] {
  const [enter, setEnter] = useState<string[]>([]);
  const [gone, setGone] = useState<Row<T>[]>([]);
  const known = useRef<Set<string> | null>(null);
  const tag = useRef(resetTag);
  const prev = useRef<T[]>([]);
  const timers = useRef<number[]>([]);

  useEffect(() => {
    const keys = items.map(keyOf);
    if (known.current === null || tag.current !== resetTag) {
      known.current = new Set(keys);
      tag.current = resetTag;
      prev.current = items;
      return;
    }
    const added = keys.filter((k) => !known.current!.has(k));
    const removed = prev.current.filter((it) => !keys.includes(keyOf(it)));
    known.current = new Set(keys);
    prev.current = items;
    if (added.length) {
      setEnter((cur) => [...cur, ...added]);
      timers.current.push(
        window.setTimeout(() => setEnter((cur) => cur.filter((k) => !added.includes(k))), 1000),
      );
    }
    if (removed.length) {
      const rows = removed.map((item) => ({ item, key: keyOf(item), state: "leave" as const }));
      setGone((cur) => [...cur, ...rows]);
      timers.current.push(
        window.setTimeout(() => setGone((cur) => cur.filter((r) => !rows.some((x) => x.key === r.key))), exitMs),
      );
    }
  }, [items, keyOf, resetTag, exitMs]);

  useEffect(() => {
    const list = timers.current;
    return () => {
      for (const t of list) window.clearTimeout(t);
    };
  }, []);

  const rows: Row<T>[] = items.map((item) => {
    const key = keyOf(item);
    return { item, key, state: enter.includes(key) ? "enter" : "still" };
  });
  return [...rows, ...gone];
}
