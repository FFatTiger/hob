import { describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type { HobRuntime } from "../src/runtime.ts";
import { BrowserAgentObserver, pointerGlide } from "../src/desktop-browser-activity.ts";
import { desktopAgentSnapshot } from "../src/desktop-agent-glow.ts";

function setup() {
  const sent: any[] = [];
  const events: any[] = [];
  const moves: { path: string; actions: any[] }[] = [];
  const runtime = {
    bus: { emit: (event: unknown) => events.push(event) },
    desktop: { request: async (path: string, init: { body: string }) => { moves.push({ path, actions: JSON.parse(init.body).actions }); return new Response("{}"); } },
  } as unknown as HobRuntime;
  const upstream = { readyState: WebSocket.OPEN, send: (raw: string) => sent.push(JSON.parse(raw)) } as WebSocket;
  const observer = new BrowserAgentObserver(runtime, "desk", upstream);
  const command = (method: string, params = {}, id = 1, sessionId = "page-a") => observer.observe(JSON.stringify({ id, method, params, sessionId }), true);
  const response = (id: number, value?: unknown) => observer.observe(JSON.stringify({ id, result: { result: { value } } }), false);
  const geometry = { x: 100, y: 200, offsetX: 8, offsetY: 72, dpr: 2, width: 1280, height: 800 };
  const state = () => desktopAgentSnapshot(runtime).desk;
  return { observer, command, response, sent, events, moves, geometry, state };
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

  it("glides the desktop's own pointer to each point, never during a held button", async () => {
    const f = setup();
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    try {
      f.command("Input.dispatchMouseEvent", { type: "mouseMoved", x: 50, y: 40 });
      f.response(f.sent[0].id, f.geometry);
      await settle();
      // First point: the pointer's start is unknown, so it moves there directly.
      expect(f.moves).toEqual([{ path: "/api/screens/desk/input", actions: [{ type: "move", x: 208, y: 352 }] }]);
      f.command("Input.dispatchMouseEvent", { type: "mousePressed", x: 60, y: 70 });
      f.command("Input.dispatchMouseEvent", { type: "mouseMoved", x: 70, y: 80 });
      await settle();
      expect(f.moves).toHaveLength(1);
      f.command("Input.dispatchMouseEvent", { type: "mouseReleased", x: 70, y: 80 });
      await settle();
      expect(f.moves).toHaveLength(2);
      expect(f.moves[1].actions.at(-1)).toEqual({ type: "move", x: 248, y: 432 });
      expect(f.moves[1].actions.filter((a) => a.type === "move").length).toBeGreaterThan(1);
    } finally { f.observer.dispose(); }
  });
});

describe("pointerGlide", () => {
  it("eases out to the exact target in integer steps with short waits", () => {
    const path = pointerGlide({ x: 0, y: 0 }, { x: 100, y: 50 });
    const moves = path.filter((a) => a.type === "move");
    expect(moves.at(-1)).toEqual({ type: "move", x: 100, y: 50 });
    expect(moves.every((a) => Number.isInteger(a.x) && Number.isInteger(a.y))).toBe(true);
    expect(moves[0].x!).toBeGreaterThan(100 / moves.length); // faster at the start
    expect(path.filter((a) => a.type === "wait").reduce((sum, a) => sum + a.ms!, 0)).toBeLessThanOrEqual(300);
    expect(pointerGlide({ x: 5, y: 5 }, { x: 5, y: 5 })).toEqual([{ type: "move", x: 5, y: 5 }]);
  });
});
