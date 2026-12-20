import { describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type { HobRuntime } from "../src/runtime.ts";
import { BrowserAgentObserver } from "../src/desktop-browser-activity.ts";
import { desktopAgentSnapshot } from "../src/desktop-agent-glow.ts";

function setup() {
  const sent: any[] = [];
  const events: any[] = [];
  const runtime = { bus: { emit: (event: unknown) => events.push(event) } } as HobRuntime;
  const upstream = { readyState: WebSocket.OPEN, send: (raw: string) => sent.push(JSON.parse(raw)) } as WebSocket;
  const observer = new BrowserAgentObserver(runtime, "desk", upstream);
  const command = (method: string, params = {}, id = 1, sessionId = "page-a") => observer.observe(JSON.stringify({ id, method, params, sessionId }), true);
  const response = (id: number, value?: unknown) => observer.observe(JSON.stringify({ id, result: { result: { value } } }), false);
  const geometry = { x: 100, y: 200, offsetX: 8, offsetY: 72, dpr: 2, width: 1280, height: 800 };
  const state = () => desktopAgentSnapshot(runtime).desk;
  return { observer, command, response, sent, events, geometry, state };
}

describe("browser activity observation", () => {
  it("ignores daemon traffic; navigation enters with no invented position", async () => {
    const f = setup();
    try {
      for (const method of ["Browser.getVersion", "Target.setAutoAttach", "Runtime.enable", "Runtime.evaluate", "Page.captureScreenshot", "Page.screencastFrameAck"]) f.command(method);
      expect(f.state()).toBeUndefined();
      f.command("Page.navigate", { url: "https://example.org" });
      expect(f.state()).toMatchObject({ active: true });
      expect(f.state()?.x).toBeUndefined();
      expect(f.sent).toEqual([]);
      f.observer.dispose();
      await Promise.resolve();
      expect(f.events.at(-1)).toMatchObject({ active: false });
    } finally { f.observer.dispose(); }
  });

  it("replays the first mouse position, follows wheel/drag/hover and retains it during navigation", () => {
    const f = setup();
    try {
      f.command("Input.dispatchMouseEvent", { type: "mousePressed", x: 50, y: 40 });
      expect(f.state()?.x).toBeUndefined();
      expect(f.sent).toHaveLength(1);
      expect(f.sent[0].sessionId).toBe("page-a");
      expect(f.response(f.sent[0].id, f.geometry)).toBe(true);
      expect(f.state()).toMatchObject({ action: "click", x: 208, y: 352 });
      f.command("Input.dispatchMouseEvent", { type: "mouseMoved", x: 60, y: 70 });
      expect(f.state()).toMatchObject({ action: "drag", x: 228, y: 412 });
      f.command("Input.dispatchMouseEvent", { type: "mouseReleased", x: 60, y: 70 });
      f.command("Input.dispatchMouseEvent", { type: "mouseMoved", x: 20, y: 30 });
      expect(f.state()).toMatchObject({ action: "move", x: 148, y: 332 });
      f.command("Input.dispatchMouseEvent", { type: "mouseWheel", x: 80, y: 90 });
      expect(f.state()).toMatchObject({ action: "scroll", x: 268, y: 452 });
      f.command("Page.navigate", { url: "https://example.org/next" });
      expect(f.state()).toMatchObject({ x: 268, y: 452 });
    } finally { f.observer.dispose(); }
  });

  it.each(["Input.insertText", "Input.dispatchKeyEvent", "DOM.focus", "Runtime.callFunctionOn"])("queries focus after %s completes, with one query at a time", (method) => {
    const f = setup();
    try {
      f.command(method, { userGesture: true }, 7);
      expect(f.sent).toHaveLength(0);
      expect(f.response(7)).toBe(false);
      expect(f.sent).toHaveLength(1);
      expect(f.sent[0].params).toMatchObject({ returnByValue: true, silent: true });
      expect(f.sent[0].params.expression).toContain("document.activeElement");
      expect(f.sent[0].params.expression).not.toMatch(/\.focus\(|\.scroll/);
      f.command(method, { userGesture: true }, 8);
      f.response(8);
      f.command(method, { userGesture: true }, 9);
      f.response(9);
      expect(f.sent).toHaveLength(1);
      f.response(f.sent[0].id, { ...f.geometry, focus: { x: 22, y: 33 } });
      expect(f.state()).toMatchObject({ action: "other", x: 152, y: 338 });
      expect(f.sent).toHaveLength(2);
      f.response(f.sent[1].id, { ...f.geometry, focus: null });
      expect(f.state()).toMatchObject({ x: 152, y: 338 });
    } finally { f.observer.dispose(); }
  });

  it("does not resurrect finished work from a late focus reply, and reads geometry again next turn", () => {
    const f = setup();
    try {
      f.command("Input.insertText", { text: "sample" }, 7);
      f.response(7);
      f.observer.endActivity();
      expect(f.response(f.sent[0].id, { ...f.geometry, focus: { x: 22, y: 33 } })).toBe(true);
      expect(f.state()).toBeUndefined();
      f.command("Input.dispatchMouseEvent", { type: "mouseMoved", x: 50, y: 40 });
      expect(f.sent).toHaveLength(2);
      expect(f.state()?.x).toBeUndefined();
    } finally { f.observer.dispose(); }
  });

  it("isolates geometry by page session and ignores failed focus commands", () => {
    const f = setup();
    try {
      f.command("Input.dispatchMouseEvent", { type: "mouseMoved", x: 50, y: 40 });
      f.response(f.sent[0].id, f.geometry);
      f.command("Input.dispatchMouseEvent", { type: "mouseMoved", x: 10, y: 20 }, 2, "page-b");
      expect(f.sent[1].sessionId).toBe("page-b");
      f.response(f.sent[1].id, { ...f.geometry, x: 0 });
      expect(f.state()?.x).toBe(28);
      f.command("DOM.focus", {}, 3);
      f.observer.observe(JSON.stringify({ id: 3, error: { message: "detached" } }), false);
      expect(f.sent).toHaveLength(2);
    } finally { f.observer.dispose(); }
  });
});
