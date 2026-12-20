import { describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { HobRuntime } from "../src/runtime.ts";
import { BrowserAgentObserver } from "../src/desktop-browser-activity.ts";
import { desktopAgentSnapshot, desktopPointerMoved } from "../src/desktop-agent-glow.ts";

function setup() {
  const sent: any[] = [], events: any[] = [], moves: any[] = [], forwarded: any[] = [];
  let taken = false, fail = false, autoReply = true, holdParking = false;
  const geometry = { x: 100, y: 200, offsetX: 8, offsetY: 82, dpr: 1, width: 1280, height: 800, innerWidth: 1000, innerHeight: 500 };
  const runtime = {
    bus: { emit: (event: unknown) => events.push(event) },
    desktopControl: { state: () => ({ taken }) },
    desktop: { request: async (_path: string, init: { body: string }) => {
      moves.push(JSON.parse(init.body).actions);
      if (fail) throw new Error("unsupported");
      if (holdParking) await new Promise(() => {});
      return new Response("{}");
    } },
  } as unknown as HobRuntime;
  const upstream = { readyState: WebSocket.OPEN, send: (raw: string) => {
    const message = JSON.parse(raw); sent.push(message);
    if (autoReply) queueMicrotask(() => observer.observe(JSON.stringify({ id: message.id, result: message.method === "Page.getNavigationHistory"
      ? { currentIndex: 1, entries: [{ id: 10 }, { id: 20 }, { id: 30 }] }
      : { result: { value: geometry } } })));
  } } as WebSocket;
  const observer = new BrowserAgentObserver(runtime, "desk", upstream);
  const command = (method: string, params = {}, id = 1, sessionId = "page-a") => observer.forward(JSON.stringify({ id, method, params, sessionId }), () => forwarded.push({ method, moves: moves.length }));
  const response = (id: number, value?: unknown) => observer.observe(JSON.stringify({ id, result: { result: { value } } }));
  return { observer, runtime, command, response, sent, events, moves, forwarded, geometry,
    state: () => desktopAgentSnapshot(runtime).desk, take: () => { taken = true; }, fail: () => { fail = true; }, hold: () => { autoReply = false; },
    holdParking: () => { holdParking = true; } };
}

describe("browser activity observation", () => {
  it.each([false, true])("does not parse large replies or frames, pending viewing request: %s", async (pending) => {
    const f = setup();
    f.hold();
    const work = pending ? f.command("Page.navigate") : Promise.resolve();
    await Promise.resolve();
    const data = "x".repeat(3 * 1024 * 1024);
    const messages = [
      JSON.stringify({ id: 42, result: { data } }),
      JSON.stringify({ id: 12345, result: { snapshot: data } }),
      JSON.stringify({ method: "Page.screencastFrame", params: { data } }),
    ];
    const parse = vi.spyOn(JSON, "parse");
    try {
      for (const message of messages) {
        expect(f.observer.observe(message)).toBe(false);
        expect(f.observer.observe(Buffer.from(message))).toBe(false);
      }
      expect(parse).not.toHaveBeenCalled();
    } finally { parse.mockRestore(); f.observer.dispose(); await work; }
  });

  it("sends synchronously in original order while geometry, parking and history never reply", async () => {
    const f = setup();
    f.hold(); f.holdParking();
    try {
      const first = f.command("Page.navigate", { url: "https://example.org" }, 10);
      const drag = f.command("Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 10 }, 11);
      const history = f.command("Page.getNavigationHistory", {}, 12);
      expect(f.forwarded.map((entry) => entry.method)).toEqual(["Page.navigate", "Input.dispatchMouseEvent", "Page.getNavigationHistory"]);
      expect(f.sent).toHaveLength(0); // Even observation starts after the send has returned.
      await Promise.resolve();
      expect(f.sent).toHaveLength(1);
      const move = f.command("Input.dispatchMouseEvent", { type: "mouseMoved", x: 20, y: 30 }, 13);
      expect(f.forwarded).toHaveLength(4);
      f.response(f.sent[0].id, f.geometry);
      await Promise.all([first, drag, move, history]);
      expect(f.moves).toHaveLength(1); // The HTTP promise is still unresolved.
      expect(f.state()).toMatchObject({ action: "drag", x: 128, y: 312 });
      const back = f.command("Page.navigateToHistoryEntry", { entryId: 10 }, 14);
      expect(f.forwarded).toHaveLength(5);
      await back;
      expect(f.state()?.action).toBe("navigate"); // No previous history: do not invent a direction.
      f.take();
      const takeover = f.command("Page.reload", {}, 15);
      expect(f.forwarded).toHaveLength(6);
      await takeover;
      expect(f.moves).toHaveLength(1);
    } finally { f.observer.dispose(); }
  });

  it("forwards unmodified payloads even after observation ends or throws", async () => {
    const f = setup();
    const payloads: unknown[] = [];
    const raw = Buffer.from('{"id":1,"method":"Page.reload","params":{}}');
    try {
      f.runtime.desktopControl.state = () => { throw new Error("view unavailable"); };
      const failed = f.observer.forward(raw, () => payloads.push(raw));
      expect(payloads).toEqual([raw]);
      await failed;
      f.observer.dispose();
      const invalid = "not a CDP message";
      const closed = f.observer.forward(invalid, () => payloads.push(invalid));
      expect(payloads).toEqual([raw, invalid]);
      await closed;
    } finally { f.observer.dispose(); }
  });

  it("ignores setup and heartbeats and reports toolbar positions after sending commands", async () => {
    const f = setup();
    try {
      for (const method of ["Browser.getVersion", "Target.setAutoAttach", "Runtime.enable", "Runtime.evaluate", "Page.screencastFrameAck", "Page.captureScreenshot", "DOM.getDocument", "DOMSnapshot.captureSnapshot", "Accessibility.getFullAXTree"]) await f.command(method);
      expect(f.state()).toBeUndefined();
      await f.command("Page.navigate", { url: "https://example.org" });
      expect(f.sent[0]).toMatchObject({ method: "Runtime.evaluate", sessionId: "page-a" });
      expect(f.sent[0].params.expression).not.toMatch(/\.focus\(|\.scroll/);
      expect(f.moves).toEqual([[{ type: "move", x: 1279, y: 799 }]]);
      expect(f.forwarded.at(-1)).toMatchObject({ moves: 0 });
      expect(f.state()).toMatchObject({ action: "navigate", x: 428, y: 261, content: { x: 108, y: 282, width: 1000, height: 500 } });
      await f.command("Page.reload");
      expect(f.state()).toMatchObject({ action: "reload", x: 208, y: 261 });
      await f.command("Page.getNavigationHistory", {}, 20);
      f.observer.observe(JSON.stringify({ id: 20, result: { currentIndex: 1, entries: [{ id: 10 }, { id: 20 }, { id: 30 }] } }));
      await f.command("Page.navigateToHistoryEntry", { entryId: 10 });
      expect(f.state()).toMatchObject({ action: "back", x: 132, y: 261 });
      await f.command("Page.navigateToHistoryEntry", { entryId: 30 });
      expect(f.state()).toMatchObject({ action: "forward", x: 170, y: 261 });
      expect(f.moves).toHaveLength(1);
    } finally { f.observer.dispose(); }
  });

  it("forwards read traffic without starting or refreshing viewing activity", async () => {
    const f = setup();
    const reads = ["Page.captureScreenshot", "DOM.getDocument", "DOMSnapshot.captureSnapshot", "Accessibility.getFullAXTree"];
    try {
      for (const method of reads) await f.command(method);
      expect(f.state()).toBeUndefined();
      expect(f.sent).toHaveLength(0);
      expect(f.moves).toHaveLength(0);
      await f.command("Page.navigate");
      const before = f.state();
      for (const method of reads) await f.command(method);
      expect(f.state()).toEqual(before);
      expect(f.forwarded).toHaveLength(9);
      expect(f.moves).toHaveLength(1);
    } finally { f.observer.dispose(); }
  });

  it("tracks click, hover, drag and wheel without moving the system pointer again", async () => {
    const f = setup();
    try {
      for (const [type, action] of [["mousePressed", "click"], ["mouseMoved", "drag"], ["mouseReleased", "move"], ["mouseMoved", "move"], ["mouseWheel", "scroll"]]) {
        await f.command("Input.dispatchMouseEvent", { type, x: 50, y: 40 });
        expect(f.state()).toMatchObject({ action, x: 158, y: 322 });
      }
      expect(f.moves).toHaveLength(1);
      desktopPointerMoved(f.runtime, "desk");
      await f.command("Page.reload");
      expect(f.moves).toHaveLength(2);
      f.observer.endActivity();
      await f.command("Page.reload");
      expect(f.moves).toHaveLength(3);
    } finally { f.observer.dispose(); }
  });

  it("keeps forwarding during takeover and viewing failures", async () => {
    const f = setup();
    try {
      f.fail();
      await f.command("Page.navigate");
      await f.command("Page.reload");
      expect(f.moves).toHaveLength(1);
      expect(f.forwarded).toHaveLength(2);
      desktopPointerMoved(f.runtime, "desk");
      f.take();
      const before = f.state();
      await f.command("Page.reload");
      expect(f.moves).toHaveLength(1);
      expect(f.forwarded).toHaveLength(3);
      expect(f.state()).toEqual(before);
    } finally { f.observer.dispose(); }
  });

  it("shares parking across connections and keeps page geometry separate", async () => {
    const f = setup();
    const other = new BrowserAgentObserver(f.runtime, "desk", { readyState: WebSocket.CLOSED } as WebSocket);
    try {
      await f.command("Page.reload");
      await other.forward(JSON.stringify({ method: "Page.reload" }), () => {});
      f.geometry.x = 0;
      await f.command("Input.dispatchMouseEvent", { type: "mouseMoved", x: 10, y: 20 }, 2, "page-b");
      expect(f.state()).toMatchObject({ x: 18, y: 302 });
      expect(f.moves).toHaveLength(1);
    } finally { other.dispose(); f.observer.dispose(); }
  });

  it("coalesces focus queries, suppresses late replies and reports script navigation", async () => {
    const f = setup();
    try {
      await f.command("Input.insertText", { text: "sample" }, 7);
      f.hold();
      f.response(7);
      await f.command("Input.insertText", { text: "more" }, 8);
      f.response(8);
      expect(f.sent).toHaveLength(2);
      f.response(f.sent[1].id, { ...f.geometry, focus: { x: 22, y: 33 } });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(f.sent).toHaveLength(3);
      f.response(f.sent[2].id, { ...f.geometry, focus: { x: 22, y: 33 } });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(f.state()).toMatchObject({ action: "type", x: 130, y: 315 });
      f.observer.observe(JSON.stringify({ method: "Page.frameRequestedNavigation", sessionId: "page-a", params: { reason: "scriptInitiated" } }));
      expect(f.state()).toMatchObject({ action: "navigate", x: 428, y: 261 });
      await f.command("Input.insertText", { text: "last" }, 9);
      f.response(9);
      f.observer.endActivity();
      expect(f.response(f.sent[3].id, f.geometry)).toBe(true);
      expect(f.state()).toBeUndefined();
    } finally { f.observer.dispose(); }
  });
});
