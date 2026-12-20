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
  history?: { currentIndex: number; entries: { id: number }[] };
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
  private completions = new Map<number, { session: string; sequence: number }>();
  private historyRequests = new Map<number, string>();
  private requests = new Map<number, (message?: Message) => void>();
  private commandId = INTERNAL_ID_START;
  private generation = 0;
  private closed = false;
  private sequence = 0;

  constructor(private runtime: HobRuntime, private screen: string, private upstream: WebSocket) {}

  private page(session: string): PageState {
    let page = this.pages.get(session);
    if (!page) this.pages.set(session, page = { mouseDown: false });
    return page;
  }

  private canPresent(generation = this.generation): boolean {
    return !this.closed && generation === this.generation && !this.runtime.desktopControl?.state("", this.screen).taken;
  }

  private emit(action?: DesktopAgentAction, point?: DesktopAgentPoint, geometry?: BrowserViewportGeometry) {
    if (!this.canPresent()) return;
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
    const sequence = this.sequence;
    page.query = (async () => {
      const reply = await this.query(session, "Runtime.evaluate", { expression: GEOMETRY_AND_FOCUS, returnByValue: true, silent: true, timeout: QUERY_TIMEOUT_MS });
      if (!this.canPresent(generation)) return;
      const value = reply?.result?.result?.value;
      if (value && [value.x, value.y, value.offsetX, value.offsetY, value.dpr].every(Number.isFinite) && value.dpr > 0) {
        const geometry: BrowserViewportGeometry = { window: { x: value.x, y: value.y }, contentOffset: { x: value.offsetX, y: value.offsetY }, devicePixelRatio: value.dpr,
          ...(Number.isFinite(value.width) && value.width > 0 && Number.isFinite(value.height) && value.height > 0 ? { screen: { width: value.width, height: value.height } } : {}) };
        if ([value.innerWidth, value.innerHeight].every((n) => Number.isFinite(n) && n > 0)) {
          geometry.content = { ...browserViewportToScreenPoint({ x: 0, y: 0 }, geometry), width: value.innerWidth * value.dpr, height: value.innerHeight * value.dpr };
        }
        page.geometry = geometry;
        if (focus && sequence === this.sequence && value.focus && [value.focus.x, value.focus.y].every(Number.isFinite)) this.emit("type", browserViewportToScreenPoint(value.focus, geometry), geometry);
      }
    })().finally(() => {
      page.query = undefined;
      if (page.focusAgain && generation === this.generation && !this.closed) { page.focusAgain = false; void this.geometry(session, true); }
    });
    return page.query;
  }

  /** Send synchronously, unchanged. The returned promise is viewing work only; never await it in the relay. */
  forward(raw: unknown, send: () => void): Promise<void> {
    send();
    const generation = this.generation;
    return Promise.resolve().then(async () => {
      if (!this.canPresent(generation)) return;
      let message: Message;
      try { message = JSON.parse(String(raw)); } catch { return; }
      const session = message.sessionId ?? "";
      if (message.method === "Page.getNavigationHistory" && message.id !== undefined) {
        this.historyRequests.set(message.id, session);
        return;
      }
      if (!isBrowserAgentCommand(message.method, message.params)) return;
      const sequence = ++this.sequence;
      const page = this.page(session);
      this.emit();
      // Classify in send order, before asynchronous lookups; later replies cannot rewind the cursor.
      let action: DesktopAgentAction = "read";
      const params = message.params ?? {};
      if (message.method === "Input.dispatchMouseEvent") {
        action = params.type === "mousePressed" ? "click" : params.type === "mouseWheel" ? "scroll" : params.type !== "mouseReleased" && page.mouseDown ? "drag" : "move";
        if (params.type === "mousePressed") page.mouseDown = true;
        if (params.type === "mouseReleased") page.mouseDown = false;
      } else if (message.method === "Page.navigate") action = "navigate";
      else if (message.method === "Page.reload") action = "reload";
      else if (message.method === "Page.navigateToHistoryEntry") {
        // Playwright reads history before navigating. A query after send may already see the destination,
        // so only the previous snapshot can establish direction; otherwise use the navigation gesture.
        const history = page.history;
        const target = history?.entries.findIndex((entry) => entry.id === params.entryId) ?? -1;
        action = history && target >= 0 && target !== history.currentIndex ? (target > history.currentIndex ? "forward" : "back") : "navigate";
        if (history && target >= 0) page.history = { ...history, currentIndex: target };
      } else if (["Input.insertText", "Input.dispatchKeyEvent", "DOM.focus"].includes(message.method!)) action = "type";
      if (message.id !== undefined && ["Input.insertText", "Input.dispatchKeyEvent", "DOM.focus", "Runtime.callFunctionOn", "Runtime.evaluate"].includes(message.method!)) {
        this.completions.set(message.id, { session, sequence });
      }
      if (!page.geometry) await this.geometry(session);
      if (!this.canPresent(generation)) return;
      // Parking is independent of both forwarding and event delivery, including a stalled HTTP request.
      void parkDesktopPointer(this.runtime, this.screen, page.geometry?.screen, () => {
        if (!this.canPresent(generation)) throw new Error("Browser viewing activity ended.");
      }).catch(() => {});
      if (sequence !== this.sequence) return;
      let point: DesktopAgentPoint | undefined;
      if (page.geometry) {
        if (message.method === "Input.dispatchMouseEvent" && [params.x, params.y].every(Number.isFinite)) {
          point = browserViewportToScreenPoint({ x: params.x, y: params.y }, page.geometry);
        } else if (["navigate", "reload", "back", "forward"].includes(action)) point = browserToolbarPoint(action, page.geometry);
      }
      this.emit(action, point, page.geometry);
    }).catch(() => { /* Observation errors must never close the relay or affect command replies. */ });
  }

  /** Return true only for internal replies. Script navigation is reported by Chrome, not inferred from source text. */
  observe(raw: unknown, _fromClient = false): boolean {
    if (this.closed || (!Buffer.isBuffer(raw) && typeof raw !== "string")) return false;
    // Chrome puts the envelope id/method first. Inspect only a bounded header: screenshot and
    // snapshot replies, or streaming frames, must not decode/parse megabytes for cursor viewing.
    const header = Buffer.isBuffer(raw) ? raw.subarray(0, 256).toString("utf8") : raw.slice(0, 256);
    const idMatch = /^\s*\{\s*"id"\s*:\s*(\d+)/.exec(header);
    const id = idMatch ? Number(idMatch[1]) : undefined;
    const internal = id !== undefined && id > INTERNAL_ID_START && id <= this.commandId;
    if (id !== undefined && !internal && !this.completions.has(id) && !this.historyRequests.has(id)) return false;
    const method = /^\s*\{\s*"method"\s*:\s*"([^"]+)"/.exec(header)?.[1];
    if (method && method !== "Page.frameRequestedNavigation") return false;
    if (!this.requests.size && !this.completions.size && !this.historyRequests.size && !internal
      && !raw.includes("Page.frameRequestedNavigation")) return false;
    let message: Message;
    try { message = JSON.parse(raw.toString()); } catch { return false; }
    if (typeof message.id === "number" && message.id > INTERNAL_ID_START && message.id <= this.commandId) {
      this.requests.get(message.id)?.(message);
      return true;
    }
    if (message.id !== undefined && this.historyRequests.has(message.id)) {
      const session = this.historyRequests.get(message.id)!;
      this.historyRequests.delete(message.id);
      const history = message.result;
      if (this.canPresent() && Number.isInteger(history?.currentIndex) && Array.isArray(history?.entries)
        && history.entries.every((entry: { id?: unknown }) => Number.isInteger(entry?.id))) {
        this.page(session).history = { currentIndex: history.currentIndex, entries: history.entries };
      }
    }
    if (message.id !== undefined && this.completions.has(message.id)) {
      const { session, sequence } = this.completions.get(message.id)!;
      this.completions.delete(message.id);
      if (!message.error && sequence === this.sequence && this.canPresent()) void this.geometry(session, true).catch(() => {});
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
    this.historyRequests.clear();
    this.pages.clear();
  }

  dispose(): void { this.closed = true; this.endActivity(); }
}
