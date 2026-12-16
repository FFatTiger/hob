import { rubberband } from "./motion.ts";

export type SwipeState = { x: number; y: number; direction: "pending" | "horizontal" | "vertical"; distance: number };

export function moveSwipe(state: SwipeState, x: number, y: number): SwipeState {
  const dx = x - state.x;
  const dy = y - state.y;
  let direction = state.direction;
  if (direction === "pending" && Math.hypot(dx, dy) > 8) {
    if (dx < -8 && Math.abs(dx) > Math.abs(dy) * 1.5) direction = "horizontal";
    else if (Math.abs(dy) > Math.abs(dx) || dx > 8) direction = "vertical";
  }
  return { ...state, direction, distance: direction === "horizontal" ? Math.max(0, -dx) : 0 };
}

export function swipeReply(state: SwipeState): boolean {
  return state.direction === "horizontal" && state.distance > 48;
}

/** 到这么多之前气泡 1:1 跟手，过了开始有阻力（触发阈值 48 在这之内）。 */
export const SWIPE_FULL = 64;

/** 左滑回复时气泡跟着走多远：64px 之前 1:1，过了用橡皮筋越拖越沉，不硬停。room 是这一行的宽度。 */
export function swipeOffset(distance: number, room: number): number {
  return Math.min(distance, SWIPE_FULL) + rubberband(Math.max(0, distance - SWIPE_FULL), room);
}

export type MessageAction = "reply" | "copy" | "select" | "star" | "job" | "turn";

export function actionsFor(kind: string, options?: { hasTurn?: boolean }): MessageAction[] {
  if (kind === "user") return ["reply", "copy", "star", "select"];
  if (kind === "assistant") return options?.hasTurn ? ["reply", "copy", "star", "select", "turn"] : ["reply", "copy", "star", "select"];
  if (kind === "job") return ["reply", "job"];
  if (kind === "question" || kind === "image" || kind === "file") return ["reply"];
  return [];
}

export function menuPosition(bubble: Pick<DOMRect, "top" | "bottom" | "left" | "right">, area: Pick<DOMRect, "top" | "bottom" | "left" | "right">, right: boolean, count: number) {
  const height = count * 48;
  const available = area.bottom - area.top - height - 32;
  const clipped = bubble.bottom - bubble.top > available || (bubble.bottom > area.bottom && bubble.top < area.top + height + 16);
  const top = clipped ? Math.max(area.top + 8, Math.min(bubble.top, area.bottom - height - 24 - Math.min(available, bubble.bottom - bubble.top))) : bubble.top;
  const maxHeight = clipped ? Math.max(0, Math.min(available, area.bottom - height - 24 - top)) : undefined;
  const bottom = maxHeight === undefined ? bubble.bottom : top + maxHeight;
  return {
    top: bottom + 8 + height <= area.bottom - 8 ? bottom + 8 : Math.max(area.top + 8, top - height - 8),
    left: Math.max(area.left + 8, Math.min(right ? bubble.right - 240 : bubble.left, area.right - 248)),
    bubbleTop: top,
    maxHeight,
  };
}
