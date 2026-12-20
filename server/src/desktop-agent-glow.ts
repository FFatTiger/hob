import type { DesktopAgentActivity } from "../../shared/types.ts";
import type { HobRuntime } from "./runtime.ts";

export type DesktopAgentAction = NonNullable<DesktopAgentActivity["action"]>;

export interface BrowserViewportGeometry {
  window: { x: number; y: number };
  contentOffset: { x: number; y: number };
  devicePixelRatio: number;
  content?: DesktopAgentActivity["content"];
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

const parked = new WeakMap<HobRuntime, Map<string, Promise<void>>>();

/** Native desktop input invalidates parking shared by all browser connections on a screen. */
export function desktopPointerMoved(runtime: HobRuntime, screen: string): void {
  parked.get(runtime)?.delete(screen);
}

/** Best effort: unsupported input or a failed request can leave a second pointer in the stream. */
export async function parkDesktopPointer(runtime: HobRuntime, screen: string, size?: { width: number; height: number }, verifyCurrent?: () => void): Promise<void> {
  if (runtime.desktopControl?.state("", screen).taken) return;
  let screens = parked.get(runtime);
  if (!screens) parked.set(runtime, screens = new Map());
  const existing = screens.get(screen);
  if (existing) return existing;
  const request = Promise.resolve().then(async () => {
    try {
      // Native tools have no CDP geometry. desktopd reports its actual display dimensions in health.
      const display = size ?? (await (await runtime.desktop.request("/api/health", { signal: AbortSignal.timeout(2_000) })).json()).display;
      if (!display || ![display.width, display.height].every((n) => Number.isFinite(n) && n > 0)
        || screens.get(screen) !== request || runtime.desktopControl?.state("", screen).taken) return;
      verifyCurrent?.();
      const response = await runtime.desktop.request(`/api/screens/${encodeURIComponent(screen)}/input`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ actions: [{ type: "move", x: display.width - 1, y: display.height - 1 }] }),
        signal: AbortSignal.timeout(2_000),
      });
      await response.body?.cancel();
    } catch { /* Viewing only: do not fail the agent command or retry on every action. */ }
  });
  screens.set(screen, request);
  return request;
}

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
    desktopPointerMoved(runtime, screen);
    const event = { type: "desktop-agent-activity" as const, screen, active: false, at: Date.now() };
    queueMicrotask(() => runtime.bus.emit(event));
  }
}

/** Only forwarded agent commands count; protocol setup, heartbeats and streaming frame acknowledgements do not. */
export function isBrowserAgentCommand(method: unknown, params?: Record<string, unknown>): boolean {
  if (typeof method !== "string") return false;
  return method.startsWith("Input.") || ["Page.navigate", "Page.reload", "Page.navigateToHistoryEntry", "Page.captureScreenshot", "DOM.getDocument", "DOMSnapshot.captureSnapshot", "Accessibility.getFullAXTree", "DOM.focus", "DOM.setFileInputFiles"].includes(method)
    || ((method === "Runtime.callFunctionOn" || method === "Runtime.evaluate") && params?.userGesture === true);
}

export function emitDesktopAgentActivity(
  runtime: HobRuntime,
  screen: string,
  action?: DesktopAgentAction,
  point?: DesktopAgentPoint,
  screenSize?: { width: number; height: number },
  owner: object = runtime,
  content?: DesktopAgentActivity["content"],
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
    desktopPointerMoved(runtime, screen);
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
    ...(content ? { content } : {}),
    ...(screenSize ? { screenWidth: screenSize.width, screenHeight: screenSize.height } : {}),
  };
  if (!entering && !point && !action) return;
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
  if (action.type === "type" || action.type === "key") return { action: "type" };
  return { action: "other" };
}
