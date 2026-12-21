// 看大图：铺满屏幕。手机双指缩放（超出范围有阻力）、单指拖动（拖到边有阻力，松手带着速度滑一段）、双击放大、单击关闭；
// 电脑滚轮上下看、触控板捏合或 Ctrl/⌘+滚轮缩放、拖动、双击放大、点空白处关闭；底部按钮和 + - 0 键缩放。
// 动画播到一半再按住，从屏幕上此刻的位置接着跟手，不先跳到起点或终点。
import { t } from "../../../shared/i18n.ts";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type SyntheticEvent } from "react";
import { Icon } from "../icons.tsx";
import { useModal } from "./use-modal.ts";
import { VelocityTracker, glideMs, prefersReducedMotion, project, rubberClamp, rubberband, unrubberClamp, unrubberband, type Point } from "../motion.ts";

export type View = { s: number; x: number; y: number };
export type Size = { w: number; h: number };

/** 铺开时四周留的空。 */
const GAP = 16;
/** 两次点击算双击的间隔。 */
const DOUBLE_TAP_MS = 280;
/** 松手速度低于这个（px/s）就不滑，只回到范围内。 */
const MIN_GLIDE = 50;
/** 没速度时回到范围内用多久；带速度滑过去最短也这么久。 */
const SETTLE_MS = 300;
/** 双击和按钮缩放用多久（和 --t-slow 一样）。 */
const ZOOM_MS = 240;

/** 刚打开时的大小：整张放进屏幕，小图最多放大 2 倍；特别长的图（整页截图）按宽度铺开，从顶上往下看。 */
export function fitScale(img: Size, area: Size): number {
  const vw = Math.max(area.w - GAP * 2, 1);
  const vh = Math.max(area.h - GAP * 2, 1);
  if (img.h / img.w > (2 * vh) / vw) return Math.min(1, vw / img.w);
  return Math.min(vw / img.w, vh / img.h, 2);
}

/**
 * 大图的位置和大小：宽高始终是原图的像素数，缩放交给 transform。
 * 放大的时候是拿原图去放大（不是把图缩死再拉），缩放百分比也按原图算。
 */
export function imageStyle(img: Size, view: View): { width: number; height: number; transform: string } {
  return { width: img.w, height: img.h, transform: `translate(${view.x}px, ${view.y}px) scale(${view.s})` };
}

/** 放大的上限：原图的 2 倍，或者铺开大小的 4 倍，取大的。 */
export function maxScale(fit: number): number {
  return Math.max(fit * 4, 2);
}

/** 这一级缩放下图能放的位置：图比屏幕小的方向只有居中一个位置，比屏幕大的方向不许拖出空白。 */
function limits(s: number, length: number, room: number): [number, number] {
  const scaled = length * s;
  return scaled <= room ? [(room - scaled) / 2, (room - scaled) / 2] : [room - scaled, 0];
}

/** 图比屏幕小的方向居中，比屏幕大的方向不许拖出空白。 */
export function clampView(view: View, img: Size, area: Size): View {
  const axis = (pos: number, length: number, room: number) => {
    const [min, max] = limits(view.s, length, room);
    return Math.min(max, Math.max(min, pos));
  };
  return { s: view.s, x: axis(view.x, img.w, area.w), y: axis(view.y, img.h, area.h) };
}

/** 回到范围内：缩放夹在铺开和上限之间，位置夹进边界。松手、按钮、滚轮都停在这儿。 */
export function settleView(next: View, img: Size, area: Size): View {
  const fit = fitScale(img, area);
  return clampView({ ...next, s: Math.min(maxScale(fit), Math.max(fit, next.s)) }, img, area);
}

/** 手指带着的位置（raw）：界内 1:1，越过边界和缩放范围的部分用橡皮筋，越往外越拖不动。 */
export function rubberView(raw: View, img: Size, area: Size, fit: number): View {
  const s = rubberClamp(raw.s, fit, maxScale(fit), fit);
  const [x0, x1] = limits(s, img.w, area.w);
  const [y0, y1] = limits(s, img.h, area.h);
  return { s, x: rubberClamp(raw.x, x0, x1, area.w), y: rubberClamp(raw.y, y0, y1, area.h) };
}

/** rubberView 的逆：屏幕上显示的是这个，手指其实在哪儿。接着抓一个还没弹回来的图时从这儿起算。 */
function unrubberView(shown: View, img: Size, area: Size, fit: number): View {
  const max = maxScale(fit);
  const [x0, x1] = limits(shown.s, img.w, area.w);
  const [y0, y1] = limits(shown.s, img.h, area.h);
  return { s: unrubberClamp(shown.s, fit, max, fit), x: unrubberClamp(shown.x, x0, x1, area.w), y: unrubberClamp(shown.y, y0, y1, area.h) };
}

/** 屏幕上此刻的位置：过渡播到一半时状态里是终点，这里读到的是中途的值。 */
function onScreen(el: HTMLImageElement, fallback: View): View {
  const transform = getComputedStyle(el).transform;
  if (!transform || transform === "none") return fallback;
  const m = new DOMMatrix(transform);
  return { s: m.a, x: m.e, y: m.f };
}

/** 以屏幕上的 point 为中心缩放到 s。 */
function zoomAround(view: View, s: number, point: Point): View {
  const ratio = s / view.s;
  return { s, x: point.x - (point.x - view.x) * ratio, y: point.y - (point.y - view.y) * ratio };
}

export type ViewerSource = { src: string; thumb?: string; download?: string; name: string };

/** 慢拖过四分之一屏，或短促地甩向一侧。反向甩回、取消和越界交给原页回弹。 */
export function swipeStep(dx: number, vx: number, width: number) {
  if (Math.abs(vx) >= 500) return dx * vx > 0 && Math.abs(dx) >= 12 ? -Math.sign(dx) : 0;
  return Math.abs(dx) >= width / 4 ? -Math.sign(dx) : 0;
}

export function ImageViewer({ images, initial = 0, onClose }: { images: ViewerSource[]; initial?: number; onClose: () => void }) {
  const viewerRef = useRef<HTMLDivElement>(null);
  useModal({ ref: viewerRef, active: true, onClose });
  const [index, setIndex] = useState(initial);
  const [drag, setDrag] = useState<number | null>(null);
  const { name, download } = images[index]!;
  const count = images.length;
  const turn = useCallback((step: number) => {
    setDrag(null);
    setIndex(i => Math.max(0, Math.min(count - 1, i + step)));
  }, [count]);

  // 相邻两页的原图在屏幕外就位，翻页时沿用同一个 img，不重新等加载。
  return <div ref={viewerRef} className="iv" role="dialog" aria-modal="true" aria-label={name}>
    {[-1, 0, 1].map(offset => {
      const i = index + offset;
      const source = images[i];
      return source && <ImagePage key={i} source={source} offset={offset} index={index} count={count}
        drag={drag} setDrag={setDrag} turn={turn} onClose={onClose} />;
    })}
    {count > 1 ? <>
      <button className="iv-nav prev" title={t("上一张")} aria-label={t("上一张")} disabled={index === 0} onClick={() => turn(-1)}><Icon name="left" size={22} /></button>
      <button className="iv-nav next" title={t("下一张")} aria-label={t("下一张")} disabled={index === count - 1} onClick={() => turn(1)}><Icon name="chev" size={22} /></button>
      <span className="iv-count" aria-live="polite">{index + 1} / {count}</span>
    </> : null}
    <div className="iv-top">
      {download ? <a title={t("下载")} aria-label={t("下载")} href={download} download={name}><Icon name="dl" size={19} /></a> : null}
      <button title={t("关闭")} aria-label={t("关闭")} onClick={onClose}><Icon name="close" size={20} /></button>
    </div>
  </div>;
}

function ImagePage({ source: { src, thumb, name }, offset, index, count, drag, setDrag, turn, onClose }: {
  source: ViewerSource; offset: number; index: number; count: number;
  drag: number | null; setDrag: (dx: number | null) => void; turn: (step: number) => void; onClose: () => void;
}) {
  const active = offset === 0;
  const box = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const [img, setImg] = useState<Size | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [view, setView] = useState<View | null>(null);
  /** 过渡要多久；null 是不过渡（跟手） */
  const [animMs, setAnimMs] = useState<number | null>(null);
  /** 屏幕上现在的位置：松手、再按住时从这儿算，不等 React 把最后一帧渲染出来 */
  const shown = useRef<View | null>(null);
  const pointers = useRef(new Map<number, Point>());
  /** 手势：start 是手指按住时图在哪儿（没经过橡皮筋的），from 是按下的点 */
  const gesture = useRef<{ start: View; from: Point; dist: number; moved: boolean; pinched: boolean; swipe?: number } | null>(null);
  const velocity = useRef(new VelocityTracker());
  const lastTap = useRef<{ at: number; point: Point } | null>(null);
  const closeTimer = useRef<number | undefined>(undefined);
  const lastType = useRef("mouse");
  // 按下时点在不在图上：setPointerCapture 以后抬起事件的 target 是外层，只能按下时记
  const downOnImage = useRef(false);

  const area = useCallback((): Size => ({ w: box.current?.clientWidth ?? window.innerWidth, h: box.current?.clientHeight ?? window.innerHeight }), []);
  const fit = img ? fitScale(img, area()) : 1;

  /** 把位置画到屏幕上；ms 为 null 时不过渡。 */
  const show = useCallback((next: View, ms: number | null) => {
    shown.current = next;
    setAnimMs(ms);
    setView(next);
  }, []);

  const settle = useCallback((next: View, ms: number | null) => {
    if (!img) return;
    show(settleView(next, img, area()), ms);
  }, [img, area, show]);

  const reset = useCallback((animated = false) => {
    if (!img) return;
    const a = area();
    // 长图从顶上开始看，其余居中
    settle(clampView({ s: fitScale(img, a), x: 0, y: 0 }, img, a), animated ? ZOOM_MS : null);
  }, [img, area, settle]);

  useLayoutEffect(() => {
    reset();
    if (!active) {
      pointers.current.clear();
      gesture.current = lastTap.current = null;
      window.clearTimeout(closeTimer.current);
    }
  }, [reset, active]);

  /** 以 point 为中心缩放，大小限制在铺开和上限之间。 */
  const zoomTo = useCallback((from: View, s: number, point: Point) => {
    settle(zoomAround(from, Math.min(maxScale(fit), Math.max(fit, s)), point), ZOOM_MS);
  }, [fit, settle]);

  /** 双击：没放大就放大到原图大小（至少两倍），放大了就回到铺开。 */
  const toggleAt = useCallback((point: Point) => {
    if (!view || !img) return;
    if (view.s > fit * 1.05) return reset(true);
    zoomTo(view, Math.max(fit * 2, 1), point);
  }, [view, img, fit, reset, zoomTo]);

  const zoomBy = useCallback((factor: number) => {
    if (!view) return;
    zoomTo(view, view.s * factor, { x: area().w / 2, y: area().h / 2 });
  }, [view, area, zoomTo]);

  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
      else if (count > 1 && event.key === "ArrowLeft") turn(-1);
      else if (count > 1 && event.key === "ArrowRight") turn(1);
      else if (event.key === "+" || event.key === "=") zoomBy(1.5);
      else if (event.key === "-") zoomBy(1 / 1.5);
      else if (event.key === "0") reset(true);
      else return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [active, count, turn, onClose, zoomBy, reset]);

  useEffect(() => {
    const onResize = () => reset();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [reset]);

  useEffect(() => () => window.clearTimeout(closeTimer.current), []);

  // 滚轮要能 preventDefault，React 的 onWheel 是 passive，只能自己挂
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const now = shown.current;
      if (!now || !img) return;
      const rect = el.getBoundingClientRect();
      if (event.ctrlKey || event.metaKey) {
        // 触控板捏合在浏览器里就是带 ctrlKey 的滚轮
        const point = { x: event.clientX - rect.left, y: event.clientY - rect.top };
        settle(zoomAround(now, now.s * Math.exp(-event.deltaY * 0.01), point), null);
      } else {
        settle({ s: now.s, x: now.x - event.deltaX, y: now.y - event.deltaY }, null);
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [img, settle]);

  const local = (event: ReactPointerEvent): Point => {
    const rect = box.current!.parentElement!.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };

  /** 两根手指：中点和距离。 */
  const pair = () => {
    const [a, b] = [...pointers.current.values()];
    return { mid: { x: (a!.x + b!.x) / 2, y: (a!.y + b!.y) / 2 }, dist: Math.hypot(a!.x - b!.x, a!.y - b!.y) };
  };

  /** 手指数变了：从屏幕上现在的位置重新算起，不跳。 */
  const restart = (pinched: boolean, start: View) => {
    if (!img || pointers.current.size === 0) return (gesture.current = null);
    const moved = gesture.current?.moved ?? false;
    const raw = unrubberView(start, img, area(), fit);
    if (pointers.current.size >= 2) {
      const { mid, dist } = pair();
      gesture.current = { start: raw, from: mid, dist, moved: true, pinched: true };
    } else {
      gesture.current = { start: raw, from: [...pointers.current.values()][0]!, dist: 0, moved, pinched };
    }
  };

  const onPointerDown = (event: ReactPointerEvent) => {
    if (!view || !img) return;
    if (gesture.current?.swipe !== undefined) setDrag(null);
    lastType.current = event.pointerType;
    if (pointers.current.size === 0) downOnImage.current = (event.target as HTMLElement).tagName === "IMG";
    // 过渡播到一半按住：先把屏幕上的位置读回来写死（关掉过渡），再从这儿跟手
    const live = image.current ? onScreen(image.current, shown.current ?? view) : shown.current ?? view;
    show(live, null);
    velocity.current.reset();
    box.current!.setPointerCapture(event.pointerId);
    pointers.current.set(event.pointerId, local(event));
    restart(gesture.current?.pinched ?? false, live);
  };

  const onPointerMove = (event: ReactPointerEvent) => {
    if (!pointers.current.has(event.pointerId) || !gesture.current || !img) return;
    pointers.current.set(event.pointerId, local(event));
    velocity.current.add(event.timeStamp, event.clientX, event.clientY);
    const g = gesture.current;
    if (pointers.current.size >= 2) {
      const { mid, dist } = pair();
      const zoomed = zoomAround(g.start, g.start.s * (dist / g.dist), g.from);
      show(rubberView({ s: zoomed.s, x: zoomed.x + mid.x - g.from.x, y: zoomed.y + mid.y - g.from.y }, img, area(), fit), null);
      return;
    }
    const point = local(event);
    const dx = point.x - g.from.x;
    const dy = point.y - g.from.y;
    if (!g.moved && Math.hypot(dx, dy) < 6) return;
    // 第一次移动锁定方向。长图仍可竖向看，捏合后留下的单指继续平移。
    if (!g.moved && count > 1 && event.pointerType === "touch" && !g.pinched && g.start.s <= fit * 1.0001 && Math.abs(dx) > Math.abs(dy)) {
      g.swipe = 0;
    }
    g.moved = true;
    if (g.swipe !== undefined) {
      g.swipe = dx;
      const edge = dx > 0 ? index === 0 : index === count - 1;
      return setDrag(edge ? rubberband(dx, area().w) : dx);
    }
    show(rubberView({ s: g.start.s, x: g.start.x + dx, y: g.start.y + dy }, img, area(), fit), null);
  };

  const onPointerUp = (event: ReactPointerEvent) => {
    if (!pointers.current.delete(event.pointerId)) return;
    const g = gesture.current;
    const now = shown.current ?? view;
    if (!now || !img) return;
    if (pointers.current.size > 0) return restart(true, now);
    gesture.current = null;
    const v = event.type === "pointercancel" ? null : velocity.current.velocity(event.timeStamp);
    velocity.current.reset();
    if (g?.swipe !== undefined) return turn(event.type === "pointercancel" ? 0 : swipeStep(g.swipe, v?.x ?? 0, area().w));
    if (g && (g.moved || g.pinched)) {
      // 松手：有速度就按投影滑一段再停（终点夹进范围），没速度只回到范围内。减弱动态效果时直接落位。
      const speed = v ? Math.hypot(v.x, v.y) : 0;
      const still = prefersReducedMotion();
      if (v && speed >= MIN_GLIDE && !still) {
        const target = settleView({ s: now.s, x: now.x + project(v.x), y: now.y + project(v.y) }, img, area());
        return show(target, glideMs(Math.hypot(target.x - now.x, target.y - now.y), speed, SETTLE_MS));
      }
      return settle(now, still ? null : SETTLE_MS);
    }
    const point = local(event);
    if (event.pointerType === "mouse") {
      // 电脑：点空白处关闭，点图不动（双击交给 onDoubleClick）；滑到一半点了一下，接着滑完
      if (!downOnImage.current) return onClose();
      return settle(now, SETTLE_MS);
    }
    // 手机：单击关闭，双击放大；单击要等一下看是不是双击
    const last = lastTap.current;
    if (last && event.timeStamp - last.at < DOUBLE_TAP_MS && Math.hypot(point.x - last.point.x, point.y - last.point.y) < 30) {
      window.clearTimeout(closeTimer.current);
      lastTap.current = null;
      toggleAt(point);
      return;
    }
    lastTap.current = { at: event.timeStamp, point };
    closeTimer.current = window.setTimeout(() => {
      lastTap.current = null;
      onClose();
    }, DOUBLE_TAP_MS);
  };

  const onDoubleClick = (event: ReactMouseEvent) => {
    // 手机的双击自己处理过了，浏览器补发的 dblclick 不再算一次
    if (lastType.current !== "mouse" || !downOnImage.current) return;
    const rect = box.current!.getBoundingClientRect();
    toggleAt({ x: event.clientX - rect.left, y: event.clientY - rect.top });
  };

  const percent = view ? Math.round(view.s * 100) : 100;
  const stop = (event: SyntheticEvent) => event.stopPropagation();

  return (
    <div
      className="iv-page"
      inert={!active}
      style={{ transform: `translateX(calc(${offset * 100}% + ${drag ?? 0}px))`, transition: drag === null ? undefined : "none" }}
      ref={box}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={onDoubleClick}
    >
      <img
        key={attempt}
        src={src}
        alt={name}
        draggable={false}
        ref={image}
        // 没写宽高的 svg 有的浏览器报 0：按 300×150（浏览器的默认尺寸）算
        onLoad={(event) => {
          setFailed(false);
          setImg({ w: event.currentTarget.naturalWidth || 300, h: event.currentTarget.naturalHeight || 150 });
        }}
        onError={() => setFailed(true)}
        className={active ? "iv-img" : "iv-preload"}
        style={img && view ? { ...imageStyle(img, view), transition: animMs === null ? undefined : `transform ${animMs}ms var(--ease-in)` } : { visibility: "hidden" }}
      />
      {!img && !failed ? (
        <div className="iv-wait">
          {thumb ? <img src={thumb} alt="" aria-hidden="true" draggable={false} /> : null}
          <span className="fp-img-spin" aria-label={t("图片加载中")}><Icon name="spin" size={18} w={2.2} className="spin" /></span>
        </div>
      ) : null}
      {failed ? (
        <div className="iv-wait iv-wait-error" role="alert">
          <div className="iv-error-box" onPointerDown={stop} onPointerUp={stop} onClick={stop} onDoubleClick={stop}>
            <span className="iv-error">{t("图片未能加载，请稍后重试")}</span>
            <button
              type="button"
              className="hob-btn hob-btn-sm iv-retry"
              onClick={() => {
                setFailed(false);
                setImg(null);
                setView(null);
                setAttempt((n) => n + 1);
              }}
            >
              <Icon name="retry" size={14} />
              {t("重试")}
            </button>
          </div>
        </div>
      ) : null}
      {active && img && view ? (
        <div className="iv-bar" onPointerDown={stop} onPointerUp={stop} onDoubleClick={stop}>
          <button title={t("缩小")} aria-label={t("缩小")} disabled={view.s <= fit * 1.001} onClick={() => zoomBy(1 / 1.5)}><Icon name="minus" size={18} /></button>
          <button className="iv-pct" title={t("铺满屏幕")} onClick={() => reset(true)}>{percent}%</button>
          <button title={t("放大")} aria-label={t("放大")} disabled={view.s >= maxScale(fit) * 0.999} onClick={() => zoomBy(1.5)}><Icon name="plus" size={18} /></button>
        </div>
      ) : null}
    </div>
  );
}
