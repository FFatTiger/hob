import type { DesktopAgentActivity } from "../../shared/types.ts";
import type { HobRuntime } from "./runtime.ts";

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

/** A minute covers normal reading/thinking between actions without leaving abandoned work lit. */
export const DESKTOP_AGENT_IDLE_MS = 60_000;
const activity = new WeakMap<HobRuntime, Map<string, { state: DesktopAgentActivity; owners: Map<object, ReturnType<typeof setTimeout>> }>>();

export function desktopAgentSnapshot(runtime: HobRuntime): Record<string, DesktopAgentActivity> {
  return Object.fromEntries([...activity.get(runtime) ?? []].map(([screen, entry]) => [screen, { ...entry.state }]));
}

export function stopDesktopAgentActivity(runtime: HobRuntime, owner: object): void {
  const screens = activity.get(runtime);
  for (const [screen, entry] of screens ?? []) {
    const timer = entry.owners.get(owner);
    if (timer === undefined) continue;
    clearTimeout(timer);
    entry.owners.delete(owner);
    if (entry.owners.size) continue;
    screens!.delete(screen);
    const event = { type: "desktop-agent-activity" as const, screen, active: false, at: Date.now() };
    queueMicrotask(() => runtime.bus.emit(event));
  }
}

/** Only forwarded agent commands count; protocol setup, heartbeats and frame capture do not. */
export function isBrowserAgentCommand(method: unknown, params?: Record<string, unknown>): boolean {
  if (typeof method !== "string") return false;
  return method.startsWith("Input.") || ["Page.navigate", "Page.reload", "Page.navigateToHistoryEntry", "DOM.focus", "DOM.setFileInputFiles"].includes(method)
    || ((method === "Runtime.callFunctionOn" || method === "Runtime.evaluate") && params?.userGesture === true);
}

export function emitDesktopAgentActivity(
  runtime: HobRuntime,
  screen: string,
  action?: DesktopAgentAction,
  point?: DesktopAgentPoint,
  screenSize?: { width: number; height: number },
  owner: object = runtime,
): void {
  let screens = activity.get(runtime);
  if (!screens) activity.set(runtime, screens = new Map());
  let entry = screens.get(screen);
  const entering = !entry;
  if (!entry) screens.set(screen, entry = { state: { active: true, at: Date.now() }, owners: new Map() });
  clearTimeout(entry.owners.get(owner));
  const timer = setTimeout(() => {
    // Expire only this source on this screen; a different session may still be working.
    entry!.owners.delete(owner);
    if (entry!.owners.size || screens!.get(screen) !== entry) return;
    screens!.delete(screen);
    runtime.bus.emit({ type: "desktop-agent-activity", screen, active: false, at: Date.now() });
  }, DESKTOP_AGENT_IDLE_MS);
  timer.unref?.();
  entry.owners.set(owner, timer);
  entry.state = {
    ...entry.state,
    active: true,
    at: Date.now(),
    action,
    ...(point ? { x: point.x, y: point.y } : {}),
    ...(screenSize ? { screenWidth: screenSize.width, screenHeight: screenSize.height } : {}),
  };
  if (!entering && !point) return;
  const event = { type: "desktop-agent-activity" as const, screen, ...entry.state };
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
