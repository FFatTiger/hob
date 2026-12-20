import { WebSocket } from "ws";
import type { HobRuntime } from "./runtime.ts";
import {
  browserViewportToScreenPoint, desktopAgentSnapshot, emitDesktopAgentActivity, isBrowserAgentCommand,
  parkDesktopPointer, stopDesktopAgentActivity,
  type BrowserViewportGeometry, type DesktopAgentAction, type DesktopAgentPoint,
} from "./desktop-agent-glow.ts";

// Read-only and in the action's page session. Never focus, scroll or mutate the page.
const GEOMETRY_AND_FOCUS = `(() => {
  const el = document.activeElement;
  const rect = el && el !== document.body && el !== document.documentElement ? el.getBoundingClientRect() : null;
  return { x: screenX, y: screenY, offsetX: (outerWidth - innerWidth) / 2,
    offsetY: outerHeight - innerHeight, dpr: devicePixelRatio, width: screen.width, height: screen.height,
    innerWidth, innerHeight,
    focus: rect && rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth
      ? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } : null };
})()`;
const INTERNAL_ID_START = 1_000_000_000;
const QUERY_TIMEOUT_MS = 2_000;
interface PageState {
  geometry?: BrowserViewportGeometry;
  mouseDown: boolean;
  query?: Promise<void>;
  focusAgain?: boolean;
}
interface Message {
  id?: number;
  method?: string;
  sessionId?: string;
  params?: Record<string, any>;
  result?: Record<string, any>;
  error?: unknown;
}

/** Fixed Chrome toolbar offsets relative to the measured window/content boundary. */
export function browserToolbarPoint(action: DesktopAgentAction, geometry: BrowserViewportGeometry): DesktopAgentPoint {
  const x = action === "back" ? 24 : action === "forward" ? 62 : action === "reload" ? 100 : 320;
  return { x: geometry.window.x + geometry.contentOffset.x + x * geometry.devicePixelRatio,
    y: geometry.window.y + Math.max(0, geometry.contentOffset.y - 21 * geometry.devicePixelRatio) };
}

/** One observer per relay; parking is shared per screen. Internal replies never reach Playwright. */
export class BrowserAgentObserver {
  private pages = new Map<string, PageState>();
  private completions = new Map<number, string>();
  private requests = new Map<number, (message?: Message) => void>();
  private commandId = INTERNAL_ID_START;
  private generation = 0;
  private closed = false;
  private forwarding = Promise.resolve();

  constructor(private runtime: HobRuntime, private screen: string, private upstream: WebSocket) {}

  private page(session: string): PageState {
    let page = this.pages.get(session);
    if (!page) this.pages.set(session, page = { mouseDown: false });
    return page;
  }

  private emit(action?: DesktopAgentAction, point?: DesktopAgentPoint, geometry?: BrowserViewportGeometry) {
    emitDesktopAgentActivity(this.runtime, this.screen, action, point, geometry?.screen, this, geometry?.content);
  }

  private query(session: string, method: string, params: object = {}): Promise<Message | undefined> {
    if (this.closed || this.upstream.readyState !== WebSocket.OPEN) return Promise.resolve(undefined);
    const id = ++this.commandId;
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish(), QUERY_TIMEOUT_MS);
      timer.unref?.();
      const finish = (message?: Message) => { clearTimeout(timer); this.requests.delete(id); resolve(message); };
      this.requests.set(id, finish);
      try { this.upstream.send(JSON.stringify({ id, method, params, ...(session ? { sessionId: session } : {}) })); }
      catch { finish(); }
    });
  }

  private geometry(session: string, focus = false): Promise<void> {
    const page = this.page(session);
    if (page.query) { page.focusAgain ||= focus; return page.query; }
    const generation = this.generation;
    page.query = (async () => {
      const reply = await this.query(session, "Runtime.evaluate", { expression: GEOMETRY_AND_FOCUS, returnByValue: true, silent: true, timeout: QUERY_TIMEOUT_MS });
      if (generation !== this.generation || this.closed) return;
      const value = reply?.result?.result?.value;
      if (value && [value.x, value.y, value.offsetX, value.offsetY, value.dpr].every(Number.isFinite) && value.dpr > 0) {
        const geometry: BrowserViewportGeometry = { window: { x: value.x, y: value.y }, contentOffset: { x: value.offsetX, y: value.offsetY }, devicePixelRatio: value.dpr,
          ...(Number.isFinite(value.width) && value.width > 0 && Number.isFinite(value.height) && value.height > 0 ? { screen: { width: value.width, height: value.height } } : {}) };
        if ([value.innerWidth, value.innerHeight].every((n) => Number.isFinite(n) && n > 0)) {
          geometry.content = { ...browserViewportToScreenPoint({ x: 0, y: 0 }, geometry), width: value.innerWidth * value.dpr, height: value.innerHeight * value.dpr };
        }
        page.geometry = geometry;
        if (focus && value.focus && [value.focus.x, value.focus.y].every(Number.isFinite)) this.emit("type", browserViewportToScreenPoint(value.focus, geometry), geometry);
      }
    })().finally(() => {
      page.query = undefined;
      if (page.focusAgain && generation === this.generation && !this.closed) { page.focusAgain = false; void this.geometry(session, true); }
    });
    return page.query;
  }

  /** Keep protocol order while parking before the first browser action (or after native input). */
  forward(raw: unknown, send: () => void): Promise<void> {
    const generation = this.generation;
    const next = this.forwarding.then(async () => {
      if (this.closed || generation !== this.generation) return;
      let message: Message;
      try { message = JSON.parse(String(raw)); } catch { send(); return; }
      if (!isBrowserAgentCommand(message.method, message.params)) { send(); return; }
      if (this.runtime.desktopControl?.state("", this.screen).taken) return;
      const session = message.sessionId ?? "";
      const page = this.page(session);
      this.emit();
      if (!page.geometry) await this.geometry(session);
      if (this.closed || generation !== this.generation || this.runtime.desktopControl?.state("", this.screen).taken) return;
      await parkDesktopPointer(this.runtime, this.screen, page.geometry?.screen);
      if (this.closed || generation !== this.generation || this.runtime.desktopControl?.state("", this.screen).taken) return;
      let action: DesktopAgentAction = "read";
      let point: DesktopAgentPoint | undefined;
      const params = message.params ?? {};
      if (message.method === "Input.dispatchMouseEvent") {
        action = params.type === "mousePressed" ? "click" : params.type === "mouseWheel" ? "scroll" : params.type !== "mouseReleased" && page.mouseDown ? "drag" : "move";
        if (params.type === "mousePressed") page.mouseDown = true;
        if (params.type === "mouseReleased") page.mouseDown = false;
        if (page.geometry && [params.x, params.y].every(Number.isFinite)) point = browserViewportToScreenPoint({ x: params.x, y: params.y }, page.geometry);
      } else if (message.method === "Page.navigate") action = "navigate";
      else if (message.method === "Page.reload") action = "reload";
      else if (message.method === "Page.navigateToHistoryEntry") {
        const history = (await this.query(session, "Page.getNavigationHistory"))?.result;
        const target = history?.entries?.findIndex((entry: { id: number }) => entry.id === params.entryId);
        action = typeof target === "number" && target > history!.currentIndex ? "forward" : "back";
      } else if (["Input.insertText", "Input.dispatchKeyEvent", "DOM.focus"].includes(message.method!)) action = "type";
      if (this.closed || generation !== this.generation || this.runtime.desktopControl?.state("", this.screen).taken) return;
      if (page.geometry && ["navigate", "reload", "back", "forward"].includes(action)) point = browserToolbarPoint(action, page.geometry);
      this.emit(action, point, page.geometry);
      if (message.id !== undefined && ["Input.insertText", "Input.dispatchKeyEvent", "DOM.focus", "Runtime.callFunctionOn", "Runtime.evaluate"].includes(message.method!)) this.completions.set(message.id, session);
      send();
    });
    this.forwarding = next.catch(() => {});
    return next;
  }

  /** Return true only for internal replies. Script navigation is reported by Chrome, not inferred from source text. */
  observe(raw: unknown, _fromClient = false): boolean {
    if (this.closed || (!Buffer.isBuffer(raw) && typeof raw !== "string")) return false;
    let message: Message;
    try { message = JSON.parse(raw.toString()); } catch { return false; }
    if (typeof message.id === "number" && message.id > INTERNAL_ID_START && message.id <= this.commandId) {
      this.requests.get(message.id)?.(message);
      return true;
    }
    if (message.id !== undefined && this.completions.has(message.id)) {
      const session = this.completions.get(message.id)!;
      this.completions.delete(message.id);
      if (!message.error) void this.geometry(session, true);
    }
    if (message.method === "Page.frameRequestedNavigation" && message.params?.reason === "scriptInitiated" && desktopAgentSnapshot(this.runtime)[this.screen]?.active) {
      const geometry = this.page(message.sessionId ?? "").geometry;
      if (geometry) this.emit("navigate", browserToolbarPoint("navigate", geometry), geometry);
    }
    return false;
  }

  endActivity(): void {
    this.generation++;
    stopDesktopAgentActivity(this.runtime, this);
    for (const finish of this.requests.values()) finish();
    this.completions.clear();
    this.pages.clear();
  }

  dispose(): void { this.closed = true; this.endActivity(); }
}
