import { WebSocket } from "ws";
import type { HobRuntime } from "./runtime.ts";
import {
  browserViewportToScreenPoint, emitDesktopAgentActivity, isBrowserAgentCommand, stopDesktopAgentActivity,
  type BrowserViewportGeometry, type DesktopAgentAction, type DesktopAgentPoint,
} from "./desktop-agent-glow.ts";

// Read-only, in the same CDP page session as the action. No focus(), scrolling or page mutation.
const GEOMETRY_AND_FOCUS = `(() => {
  const el = document.activeElement;
  const rect = el && el !== document.body && el !== document.documentElement ? el.getBoundingClientRect() : null;
  return { x: screenX, y: screenY, offsetX: (outerWidth - innerWidth) / 2,
    offsetY: outerHeight - innerHeight, dpr: devicePixelRatio, width: screen.width, height: screen.height,
    focus: rect && rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth
      ? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } : null };
})()`;
const INTERNAL_ID_START = 1_000_000_000;
const QUERY_TIMEOUT_MS = 2_000;
interface PageState {
  geometry?: BrowserViewportGeometry;
  pending?: { point: DesktopAgentPoint; action: DesktopAgentAction };
  mouseDown: boolean;
}
interface Message {
  id?: number;
  method?: string;
  sessionId?: string;
  params?: Record<string, unknown>;
  result?: { result?: { value?: Record<string, any> } };
  error?: unknown;
}

const GLIDE_STEPS = 8;
// Each step also spawns xdotool (~30ms), so 8 steps land near the halo's 300ms.
const GLIDE_STEP_MS = 10;

/** Ease-out path for the desktop's own pointer; a jump when the start is unknown or already there. */
export function pointerGlide(from: DesktopAgentPoint | undefined, to: DesktopAgentPoint): { type: "move" | "wait"; x?: number; y?: number; ms?: number }[] {
  if (!from || (from.x === to.x && from.y === to.y)) return [{ type: "move", x: to.x, y: to.y }];
  const actions: { type: "move" | "wait"; x?: number; y?: number; ms?: number }[] = [];
  for (let step = 1; step <= GLIDE_STEPS; step++) {
    const t = 1 - (1 - step / GLIDE_STEPS) ** 3;
    if (step > 1) actions.push({ type: "wait", ms: GLIDE_STEP_MS });
    actions.push({ type: "move", x: Math.round(from.x + (to.x - from.x) * t), y: Math.round(from.y + (to.y - from.y) * t) });
  }
  return actions;
}

/** One observer per relay connection: internal replies and coordinates never cross connections. */
export class BrowserAgentObserver {
  private pages = new Map<string, PageState>();
  private completions = new Map<number, string>();
  private queued = new Map<string, boolean>();
  private request?: { id: number; session: string; focus: boolean; timer: ReturnType<typeof setTimeout> };
  private commandId = INTERNAL_ID_START;
  private closed = false;
  private pointerNext?: DesktopAgentPoint;
  private pointerAt?: DesktopAgentPoint;
  private pointerBusy = false;

  constructor(private runtime: HobRuntime, private screen: string, private upstream: WebSocket) {}

  private page(session: string): PageState {
    let page = this.pages.get(session);
    if (!page) this.pages.set(session, page = { mouseDown: false });
    return page;
  }

  private emit(action?: DesktopAgentAction, point?: DesktopAgentPoint, geometry?: BrowserViewportGeometry) {
    const screenPoint = point && geometry ? browserViewportToScreenPoint(point, geometry) : undefined;
    emitDesktopAgentActivity(this.runtime, this.screen, action, screenPoint, geometry?.screen, this);
    if (screenPoint) this.followPointer(screenPoint);
  }

  /**
   * CDP input never moves the X pointer, and the viewer stream draws that pointer, so it would sit
   * apart from the work. Glide it to the latest point (like a person's hand, and in step with the
   * viewer's 300ms halo); skip while a CDP button is held so a native move cannot interrupt a drag,
   * and keep one request in flight.
   */
  private followPointer(point: DesktopAgentPoint): void {
    if ([...this.pages.values()].some((page) => page.mouseDown)) return;
    this.pointerNext = point;
    if (this.pointerBusy) return;
    this.pointerBusy = true;
    void (async () => {
      while (this.pointerNext && !this.closed) {
        const to = this.pointerNext;
        this.pointerNext = undefined;
        try {
          const response = await this.runtime.desktop.request(`/api/screens/${encodeURIComponent(this.screen)}/input`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ actions: pointerGlide(this.pointerAt, to) }),
            signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
          });
          await response.body?.cancel();
        } catch {
          // Only the viewer's pointer depends on this; the agent's own action already ran.
        }
        this.pointerAt = to;
      }
      this.pointerBusy = false;
    })();
  }

  private query(session: string, focus: boolean): void {
    if (this.closed || this.upstream.readyState !== WebSocket.OPEN) return;
    if (this.request) {
      // Coalesce fast typing; a final read after completion observes the latest focused field.
      this.queued.set(session, focus || this.queued.get(session) === true);
      return;
    }
    const id = ++this.commandId;
    const timer = setTimeout(() => this.finishQuery(), QUERY_TIMEOUT_MS);
    timer.unref?.();
    this.request = { id, session, focus, timer };
    try {
      this.upstream.send(JSON.stringify({ id, method: "Runtime.evaluate", ...(session ? { sessionId: session } : {}),
        params: { expression: GEOMETRY_AND_FOCUS, returnByValue: true, silent: true, timeout: QUERY_TIMEOUT_MS } }));
    } catch { this.finishQuery(); }
  }

  private finishQuery(): void {
    clearTimeout(this.request?.timer);
    this.request = undefined;
    const next = this.queued.entries().next().value;
    if (next) {
      this.queued.delete(next[0]);
      this.query(...next);
    }
  }

  /** Return true only for our own replies, which must not reach Playwright. */
  observe(raw: unknown, fromClient: boolean): boolean {
    if (this.closed || (!Buffer.isBuffer(raw) && typeof raw !== "string")) return false;
    if (fromClient && !["Input.", "Page.", "DOM.", "Runtime."].some((prefix) => raw.includes(prefix))) return false;
    // Avoid parsing screenshot/frame payloads when there is nothing to observe.
    if (!fromClient && !this.request && !this.completions.size && !raw.includes('"id":1')) return false;
    let message: Message;
    try { message = JSON.parse(raw.toString()); } catch { return false; }
    if (!fromClient) {
      if (typeof message.id === "number" && message.id > INTERNAL_ID_START && message.id <= this.commandId) {
        const request = this.request;
        if (message.id !== request?.id) return true;
        const value = message.result?.result?.value;
        const page = this.page(request.session);
        if (value && [value.x, value.y, value.offsetX, value.offsetY, value.dpr].every(Number.isFinite) && value.dpr > 0) {
          page.geometry = { window: { x: value.x, y: value.y }, contentOffset: { x: value.offsetX, y: value.offsetY }, devicePixelRatio: value.dpr,
            ...(Number.isFinite(value.width) && value.width > 0 && Number.isFinite(value.height) && value.height > 0 ? { screen: { width: value.width, height: value.height } } : {}) };
          if (page.pending) {
            this.emit(page.pending.action, page.pending.point, page.geometry);
            page.pending = undefined;
          }
          if (request.focus && value.focus && [value.focus.x, value.focus.y].every(Number.isFinite)) this.emit("other", value.focus, page.geometry);
        }
        this.finishQuery();
        return true;
      }
      if (message.id !== undefined && this.completions.has(message.id)) {
        const session = this.completions.get(message.id)!;
        this.completions.delete(message.id);
        if (!message.error) this.query(session, true);
      }
      return false;
    }
    if (!isBrowserAgentCommand(message.method, message.params)) return false;
    this.emit();
    const session = message.sessionId ?? "";
    const page = this.page(session);
    if (message.method === "Input.dispatchMouseEvent" && message.params) {
      const { type, x, y } = message.params;
      const action = type === "mousePressed" ? "click" : type === "mouseWheel" ? "scroll" : type === "mouseMoved" ? (page.mouseDown ? "drag" : "move") : undefined;
      if (type === "mousePressed") page.mouseDown = true;
      if (type === "mouseReleased") {
        page.mouseDown = false;
        if (page.geometry && typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y)) {
          this.followPointer(browserViewportToScreenPoint({ x, y }, page.geometry));
        }
      }
      if (action && typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y)) {
        if (page.geometry) this.emit(action, { x, y }, page.geometry);
        else {
          page.pending = { action, point: { x, y } };
          if (this.request?.session !== session) this.query(session, false);
        }
      }
    } else if (message.id !== undefined && ["Input.insertText", "Input.dispatchKeyEvent", "DOM.focus", "Runtime.callFunctionOn", "Runtime.evaluate"].includes(message.method!)) {
      this.completions.set(message.id, session);
    }
    return false;
  }

  endActivity(): void {
    stopDesktopAgentActivity(this.runtime, this);
    clearTimeout(this.request?.timer);
    this.request = undefined;
    this.queued.clear();
    this.completions.clear();
    this.pages.clear();
  }

  dispose(): void {
    this.endActivity();
    this.closed = true;
  }
}
