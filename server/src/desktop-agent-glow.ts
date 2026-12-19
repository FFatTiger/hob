import type { DesktopScreenUser, HobEvent } from "../../shared/types.ts";
import type { HobRuntime } from "./runtime.ts";

/** A short action window keeps a connected but idle browser from looking active. */
export const DESKTOP_AGENT_IDLE_MS = 2_400;

export type DesktopAgentAction = "move" | "click" | "drag" | "scroll" | "other";

export interface BrowserViewportGeometry {
  window: { x: number; y: number };
  contentOffset: { x: number; y: number };
  devicePixelRatio: number;
  screen?: { width: number; height: number };
}

export interface DesktopAgentPoint {
  x: number;
  y: number;
}

/** Convert a browser viewport CSS point to the desktop's screen coordinate space. */
export function browserViewportToScreenPoint(point: DesktopAgentPoint, geometry: BrowserViewportGeometry): DesktopAgentPoint {
  const scale = Number.isFinite(geometry.devicePixelRatio) && geometry.devicePixelRatio > 0 ? geometry.devicePixelRatio : 1;
  return {
    x: Math.round(geometry.window.x + geometry.contentOffset.x + point.x * scale),
    y: Math.round(geometry.window.y + geometry.contentOffset.y + point.y * scale),
  };
}

/** Connected users alone are not activity: the last agent input must still be recent and the user must not own the screen. */
export function isDesktopAgentOperating(
  users: readonly DesktopScreenUser[],
  taken: boolean,
  lastActionAt: number | undefined,
  now = Date.now(),
  idleMs = DESKTOP_AGENT_IDLE_MS,
): boolean {
  return users.length > 0 && !taken && lastActionAt !== undefined && now - lastActionAt <= idleMs;
}

export function emitDesktopAgentActivity(
  runtime: HobRuntime,
  screen: string,
  action?: DesktopAgentAction,
  point?: DesktopAgentPoint,
  screenSize?: { width: number; height: number },
): void {
  const event: Extract<HobEvent, { type: "desktop-agent-activity" }> = {
    type: "desktop-agent-activity",
    screen,
    at: Date.now(),
    active: true,
    ...(action ? { action } : {}),
    ...(point ? { x: point.x, y: point.y } : {}),
    ...(screenSize ? { screenWidth: screenSize.width, screenHeight: screenSize.height } : {}),
  };
  // Input must stay on its original path. Bus listeners only observe the signal.
  queueMicrotask(() => runtime.bus.emit(event));
}

export function desktopActionPoint(action: {
  type?: string;
  x?: number;
  y?: number;
  from?: DesktopAgentPoint;
  to?: DesktopAgentPoint;
}): { action: DesktopAgentAction; point?: DesktopAgentPoint } {
  if (action.type === "drag") return { action: "drag", point: action.to };
  if (action.type === "click") return { action: "click", point: typeof action.x === "number" && typeof action.y === "number" ? { x: action.x, y: action.y } : undefined };
  if (action.type === "move") return { action: "move", point: typeof action.x === "number" && typeof action.y === "number" ? { x: action.x, y: action.y } : undefined };
  if (action.type === "scroll") return { action: "scroll", point: typeof action.x === "number" && typeof action.y === "number" ? { x: action.x, y: action.y } : undefined };
  return { action: "other" };
}
