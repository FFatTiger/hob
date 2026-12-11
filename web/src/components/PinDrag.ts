// 置顶头像按住拖动换位置：鼠标和触摸走同一套指针事件，松手后按新先后保存。
// 换位置的算法在 ../pin-drag.ts，这里只管指针、拖动中的预览和落盘。
// 松手的那一格从松手的地方滑回格子，其他让位的格子平移过去（FLIP）；减弱动态效果时都是瞬间到位。
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, RefObject } from "react";
import { VelocityTracker, prefersReducedMotion } from "../motion.ts";
import { dropIndex, reorderAt, type Box } from "../pin-drag.ts";
import { closeAssistantMenu, pinConversation, saveListOrder, savePinOrder, shallow, useAppSelect, type State } from "../store.ts";

/** 拖动只在菜单开着、或者正在搜索时才改行为：切页不牵动这几行。 */
const pickMenuOpen = (s: State) => s.menu !== null;
const pickPinDrag = (s: State) => ({ menu: s.menu, query: s.query });

/** 按住后移动超过这么多像素才算在拖：点一下照旧打开对话，长按照旧弹菜单。 */
const SLOP = 6;
/** 落位、让位的平移用多久，曲线是减速的那条（--ease-in）。 */
const SETTLE_MS = 200;
const EASE_IN = "cubic-bezier(0.22, 1, 0.36, 1)";
/** 松手时还有速度：起步先朝这个方向走这么久（秒），再拐回格子。 */
const LEAD_S = 0.08;
/** 松手速度低于这个（px/s）就不带方向。 */
const MIN_FLICK = 50;

export interface PinHandlers {
  onPointerDown: (e: ReactPointerEvent) => void;
}

/** 一个置顶头像要接的东西：指针事件挂在头像上，抬起时的点击不算数。 */
export interface PinDragTarget {
  handlers: PinHandlers;
  takeMoved: () => boolean;
}

export interface PinDrag<T> {
  /** 包住头像那一层：从这里往下找带 data-pin 的头像格子 */
  grid: RefObject<HTMLDivElement | null>;
  /** 这一排是不是不让拖（搜索时只显示筛出来的几位，这时候排位置会把别的助手的挤掉） */
  locked: boolean;
  /** 拖动中的先后；没在拖就是传进来的先后 */
  order: T[];
  /** 正拖着的那一个助手 */
  lifted: string | null;
  /** 每个头像接的指针事件 */
  target: (id: string) => PinDragTarget;
  /** 包住头像那一层的类名：抬起的那一格加 lift，跟着指针走 */
  className: (id: string) => string | undefined;
}

interface Press {
  id: string;
  pointerId: number;
  /** 按下时的指针位置 */
  from: { x: number; y: number };
  /** 手指落在头像里的位置，拖动时这一块始终对着手指 */
  grab: { x: number; y: number };
  active: boolean;
}

/**
 * 量一格在格子里的位置（不含它自己的位移）：量到的矩形减去它此刻的 translate，
 * 跟着手指走的、正在落位动画里的都量得准，不用先改它的样式。
 */
function measure(el: HTMLElement): Box {
  const r = el.getBoundingClientRect();
  const t = getComputedStyle(el).transform;
  if (!t || t === "none") return { left: r.left, top: r.top, width: r.width, height: r.height };
  const m = new DOMMatrix(t);
  return { left: r.left - m.e, top: r.top - m.f, width: r.width, height: r.height };
}

/** 松手的那一格：从哪儿（屏幕上左上角）、带着什么速度落回格子。 */
interface Drop {
  id: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
}

/** 从 (dx, dy) 这么偏的地方平移回格子；带了速度就先朝速度方向多走一小段。 */
function settleInto(el: HTMLElement, dx: number, dy: number, drop?: Drop) {
  const frames: Keyframe[] = [{ transform: `translate(${dx}px, ${dy}px)` }];
  if (drop && Math.hypot(drop.vx, drop.vy) >= MIN_FLICK) {
    frames.push({ transform: `translate(${dx + drop.vx * LEAD_S}px, ${dy + drop.vy * LEAD_S}px)`, offset: 0.3 });
  }
  frames.push({ transform: "translate(0, 0)" });
  el.animate(frames, { duration: SETTLE_MS, easing: EASE_IN });
}

export function usePinDrag<T extends { id: string }>(pins: T[], locked = false): PinDrag<T> {
  const menuOpen = useAppSelect(pickMenuOpen);
  const grid = useRef<HTMLDivElement | null>(null);
  /** 拖动中的先后（只存 id）；松手就清掉，跟着保存后的先后走 */
  const [orderIds, setOrderIds] = useState<string[] | null>(null);
  const [press, setPress] = useState<Press | null>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  /** 这次按下有没有真拖过：拖过就跟一次点击，别顺手打开对话 */
  const moved = useRef(false);
  const velocity = useRef(new VelocityTracker());
  /** 上一回量到的每一格在格子里的位置（相对 grid 容器）：先后变了以后比一比，挪了的从原位平移过来 */
  const slots = useRef(new Map<string, { left: number; top: number }>());
  const prevIds = useRef<string | null>(null);
  const prevGridWidth = useRef(0);
  /** 刚松手的那一格，下一帧从松手的地方落回格子 */
  const drop = useRef<Drop | null>(null);

  const order = useMemo(() => {
    if (!orderIds) return pins;
    const byId = new Map(pins.map((a) => [a.id, a]));
    const out = orderIds.map((id) => byId.get(id)).filter((a): a is T => Boolean(a));
    // 拖动的同时别处加减了置顶：新来的接在后面
    for (const a of pins) if (!orderIds.includes(a.id)) out.push(a);
    return out;
  }, [orderIds, pins]);

  /** 每一格现在的位置：只认当前先后里的那几个，离场动画里的行不算。抬起的那一格按没位移的位置算。 */
  const boxes = (ids: string[]): Box[] => {
    const root = grid.current;
    if (!root) return [];
    return [...root.querySelectorAll<HTMLElement>("[data-pin]")]
      .filter((el) => ids.includes(el.dataset.pin ?? ""))
      .map((el) => measure(el));
  };
  const find = (id: string) => [...(grid.current?.querySelectorAll<HTMLElement>("[data-pin]") ?? [])].find((x) => x.dataset.pin === id);

  useEffect(() => {
    if (!press) return;
    const onMove = (e: PointerEvent) => {
      if (e.pointerId !== press.pointerId) return;
      velocity.current.add(e.timeStamp, e.clientX, e.clientY);
      if (!press.active) {
        if (Math.abs(e.clientX - press.from.x) <= SLOP && Math.abs(e.clientY - press.from.y) <= SLOP) return;
        // 开始拖了：长按菜单让位
        closeAssistantMenu();
        moved.current = true;
        // 上一回松手的落位动画还没播完就又拖它：停在屏幕上此刻的位置，抓取偏移按这个位置重新记，从这里接着拖
        let grab = press.grab;
        const el = find(press.id);
        if (el) {
          const r = el.getBoundingClientRect();
          const t = getComputedStyle(el).transform;
          if (t !== "none") {
            for (const a of el.getAnimations()) a.cancel();
            el.style.transform = t;
            grab = { x: e.clientX - r.left, y: e.clientY - r.top };
          }
        }
        setPress({ ...press, active: true, grab });
      }
      setPos({ x: e.clientX, y: e.clientY });
      const ids = orderIds ?? pins.map((a) => a.id);
      const next = reorderAt(ids, boxes(ids), press.id, e.clientX, e.clientY);
      if (next !== ids) setOrderIds(next);
    };
    const onUp = (e: PointerEvent) => {
      if (e.pointerId !== press.pointerId) return;
      const ids = orderIds ?? pins.map((a) => a.id);
      if (press.active) {
        const v = velocity.current.velocity(e.timeStamp);
        drop.current = { id: press.id, x: e.clientX - press.grab.x, y: e.clientY - press.grab.y, vx: v?.x ?? 0, vy: v?.y ?? 0 };
      }
      velocity.current.reset();
      setPress(null);
      setPos(null);
      setOrderIds(null);
      if (press.active) void savePinOrder(ids);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, [press, orderIds, pins]);

  // 抬起的那一格跟着指针：量它现在这一格的布局位置，再平移到手指下的位置。
  useLayoutEffect(() => {
    if (!press) return;
    const el = find(press.id);
    if (!el) return;
    if (!press.active || !pos) {
      el.style.transform = "";
      return;
    }
    const r = measure(el);
    el.style.transform = `translate(${pos.x - press.grab.x - r.left}px, ${pos.y - press.grab.y - r.top}px)`;
    return () => {
      el.style.transform = "";
    };
  }, [press, pos, order]);

  // 只在置顶成员或先后真的变了、或刚松手落位时做 FLIP；数据刷新（未读/最后一句）、父层滑走（.away/.back）或栏宽变化都不晃。
  // 坐标相对 grid 容器本身算，避免祖先的 translateX(-30%) 或滚动偏移混进 slots。
  const idsKey = order.map((item) => item.id).join("\0");
  useLayoutEffect(() => {
    const root = grid.current;
    if (!root) return;
    const base = root.getBoundingClientRect();
    if (!base.width) return;
    const dragged = press?.active ? press.id : null;
    const dropped = drop.current;
    drop.current = null;
    const reordered = prevIds.current !== null && prevIds.current !== idsKey;
    const resized = prevGridWidth.current > 0 && Math.abs(base.width - prevGridWidth.current) >= 1;
    const hidden = Boolean(root.closest(".away, .back, [inert], [hidden]"));
    const animate = !prefersReducedMotion() && !hidden && !resized && (Boolean(dropped) || reordered);
    const next = new Map<string, { left: number; top: number }>();
    for (const el of root.querySelectorAll<HTMLElement>("[data-pin]")) {
      const id = el.dataset.pin ?? "";
      const r = measure(el);
      // 藏着的页（手机上没切到的标签）量出来全是 0：不记，也不拿它当起点
      if (!r.width) continue;
      const left = r.left - base.left;
      const top = r.top - base.top;
      next.set(id, { left, top });
      if (!animate || id === dragged) continue;
      const was = dropped?.id === id
        ? { left: dropped.x - base.left, top: dropped.y - base.top }
        : slots.current.get(id);
      if (!was) continue;
      const dx = was.left - left;
      const dy = was.top - top;
      if (Math.hypot(dx, dy) < 1) continue;
      settleInto(el, dx, dy, dropped?.id === id ? dropped : undefined);
    }
    slots.current = next;
    prevIds.current = idsKey;
    prevGridWidth.current = base.width;
  }, [idsKey, press?.active]);

  const target = (id: string): PinDragTarget => ({
    handlers: {
      onPointerDown(e) {
        if (e.pointerType === "mouse" && e.button !== 0) return;
        // 菜单开着：这一下算点别处关菜单，不接拖动；搜索时这一排是筛出来的几位，也不接
        if (menuOpen || locked) return;
        const el = find(id);
        if (!el) return;
        const r = el.getBoundingClientRect();
        moved.current = false;
        velocity.current.reset();
        setPress({
          id,
          pointerId: e.pointerId,
          from: { x: e.clientX, y: e.clientY },
          grab: { x: e.clientX - r.left, y: e.clientY - r.top },
          active: false,
        });
        setPos({ x: e.clientX, y: e.clientY });
      },
    },
    takeMoved() {
      const was = moved.current;
      moved.current = false;
      return was;
    },
  });

  return {
    grid,
    locked,
    order,
    lifted: press?.active ? press.id : null,
    target,
    className: (id) => (press?.active && press.id === id ? "lift" : undefined),
  };
}

/**
 * 日常里的助手按住拖：拖进置顶区就置顶，落在哪一格就排在哪；在日常里上下拖就换先后（先后也存在 pinOrder，
 * 只和同一组的比）。只接鼠标：触摸在列表上是滚动，长按留给菜单。
 */
/** 会话行（助手或群）要拖的东西：往置顶区拖就置顶，在行里上下拖就换先后。 */
export function useRowToPin(item: { id: string; pinned: boolean; hidden: boolean }, reorder = false) {
  const app = useAppSelect(pickPinDrag, shallow);
  const menuOpen = app.menu !== null;
  // 搜索时日常只显示筛出来的几位，换先后会把别的挤乱：只许拖进置顶
  const searching = app.query.trim().length > 0;
  const [press, setPress] = useState<{ pointerId: number; from: { x: number; y: number }; active: boolean } | null>(null);
  const [pos, setPos] = useState<{ x: number; y: number; over: boolean } | null>(null);
  const moved = useRef(false);

  useEffect(() => {
    if (!press) return;
    const grid = () => document.querySelector<HTMLElement>(".pins:not(.locked)");
    const over = (x: number, y: number) => {
      const r = grid()?.getBoundingClientRect();
      return !!r && x >= r.left && x <= r.right && y >= r.top - 12 && y <= r.bottom + 12;
    };
    const rows = () => [...document.querySelectorAll<HTMLElement>(".home-row[data-row]")];
    /** 在日常里落到哪：插在第几行前面，画线的那一行和画在上边还是下边 */
    const slot = (x: number, y: number) => {
      const list = rows();
      if (searching || !list.length) return null;
      const first = list[0].getBoundingClientRect();
      const last = list[list.length - 1].getBoundingClientRect();
      if (x < first.left || x > first.right || y < first.top - 20 || y > last.bottom + 20) return null;
      const index = list.findIndex((el) => { const r = el.getBoundingClientRect(); return y < r.top + r.height / 2; });
      return index < 0 ? { index: list.length, el: list[list.length - 1], after: true } : { index, el: list[index], after: false };
    };
    const clearMarks = () => {
      grid()?.classList.remove("drop");
      for (const el of rows()) el.classList.remove("drop-before", "drop-after");
    };
    const onMove = (e: PointerEvent) => {
      if (e.pointerId !== press.pointerId) return;
      if (!press.active) {
        if (Math.abs(e.clientX - press.from.x) <= SLOP && Math.abs(e.clientY - press.from.y) <= SLOP) return;
        closeAssistantMenu();
        moved.current = true;
        setPress({ ...press, active: true });
      }
      const hit = over(e.clientX, e.clientY);
      clearMarks();
      if (hit) grid()?.classList.add("drop");
      else {
        const at = slot(e.clientX, e.clientY);
        at?.el.classList.add(at.after ? "drop-after" : "drop-before");
      }
      setPos({ x: e.clientX, y: e.clientY, over: hit });
    };
    const onUp = (e: PointerEvent) => {
      if (e.pointerId !== press.pointerId) return;
      const root = grid();
      clearMarks();
      setPress(null);
      setPos(null);
      if (!press.active) return;
      if (!root || !over(e.clientX, e.clientY)) {
        const at = slot(e.clientX, e.clientY);
        if (!at || (!reorder && item.hidden)) return;
        const ids = rows().map((el) => el.dataset.row ?? "");
        const from = ids.indexOf(item.id);
        if (from < 0) return;
        const next = ids.filter((id) => id !== item.id);
        next.splice(at.index > from ? at.index - 1 : at.index, 0, item.id);
        void (reorder ? saveListOrder(next) : savePinOrder(next));
        return;
      }
      const cells = [...root.querySelectorAll<HTMLElement>("[data-pin]")];
      const ids = cells.map((el) => el.dataset.pin ?? "");
      const at = dropIndex(cells.map((el) => measure(el)), e.clientX, e.clientY);
      // 落在那一格的右半边就排在它后面
      const r = at < 0 ? null : cells[at].getBoundingClientRect();
      const index = at < 0 ? ids.length : e.clientX > r!.left + r!.width / 2 ? at + 1 : at;
      void (async () => {
        if (await pinConversation(item.id)) return;
        await savePinOrder([...ids.slice(0, index), item.id, ...ids.slice(index)]);
      })();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, [press, item.id, item.hidden, searching, reorder]);

  return {
    onPointerDown(e: ReactPointerEvent) {
      // 触摸只在编辑时按住把手才拖，别处照常滚动
      const onGrip = e.target instanceof Element && e.target.closest(".grip") !== null;
      if (e.pointerType !== "mouse" && !(reorder && onGrip) || e.pointerType === "mouse" && e.button !== 0 || menuOpen) return;
      moved.current = false;
      setPress({ pointerId: e.pointerId, from: { x: e.clientX, y: e.clientY }, active: false });
    },
    /** 拖着走的那个小头像的位置；没在拖是 null */
    ghost: press?.active && pos ? pos : null,
    takeMoved() {
      const was = moved.current;
      moved.current = false;
      return was;
    },
  };
}
