import { afterEach, describe, expect, it, vi } from "vitest";
import type { HobRuntime } from "../src/runtime.ts";
import type { HobEvent } from "../../shared/types.ts";
import {
  browserViewportToScreenPoint,
  desktopActionPoint,
  desktopAgentSnapshot,
  emitDesktopAgentActivity,
  stopDesktopAgentActivity,
  isBrowserAgentCommand,
  DESKTOP_AGENT_IDLE_MS,
  parkDesktopPointer,
} from "../src/desktop-agent-glow.ts";

describe("desktop agent glow signals", () => {
  afterEach(() => vi.useRealTimers());

  it("keeps work active between commands, snapshots the last point and expires after a minute", async () => {
    vi.useFakeTimers();
    const events: HobEvent[] = [];
    const runtime = { bus: { emit: (event: HobEvent) => events.push(event) } } as HobRuntime;
    const owner = {};
    emitDesktopAgentActivity(runtime, "desk", "click", { x: 12, y: 34 }, undefined, owner);
    await Promise.resolve();
    expect(events).toHaveLength(1);
    vi.advanceTimersByTime(30_000);
    emitDesktopAgentActivity(runtime, "desk", undefined, undefined, undefined, owner);
    await Promise.resolve();
    expect(events).toHaveLength(1);
    vi.advanceTimersByTime(30_001);
    expect(desktopAgentSnapshot(runtime).desk).toMatchObject({ active: true, x: 12, y: 34 });
    vi.advanceTimersByTime(DESKTOP_AGENT_IDLE_MS);
    expect(events.at(-1)).toMatchObject({ active: false, screen: "desk" });
    expect(desktopAgentSnapshot(runtime)).toEqual({});
  });

  it("ends only the departing source and starts again without a stale cursor", async () => {
    const events: HobEvent[] = [];
    const runtime = { bus: { emit: (event: HobEvent) => events.push(event) } } as HobRuntime;
    const turn = {}, connection = {};
    emitDesktopAgentActivity(runtime, "desk", "click", { x: 1, y: 2 }, undefined, turn);
    emitDesktopAgentActivity(runtime, "desk", undefined, undefined, undefined, connection);
    stopDesktopAgentActivity(runtime, turn);
    expect(desktopAgentSnapshot(runtime).desk?.active).toBe(true);
    stopDesktopAgentActivity(runtime, connection);
    await Promise.resolve();
    expect(events.at(-1)).toMatchObject({ active: false });
    emitDesktopAgentActivity(runtime, "desk", undefined, undefined, undefined, turn);
    expect(desktopAgentSnapshot(runtime).desk?.x).toBeUndefined();
    stopDesktopAgentActivity(runtime, turn);
  });

  it("distinguishes agent actions from daemon setup, keepalive and screenshots", () => {
    for (const method of ["Input.insertText", "Input.dispatchKeyEvent", "Input.dispatchMouseEvent", "Page.navigate", "DOM.focus"]) expect(isBrowserAgentCommand(method)).toBe(true);
    expect(isBrowserAgentCommand("Runtime.callFunctionOn", { userGesture: true })).toBe(true);
    for (const method of ["Browser.getVersion", "Target.getTargets", "Runtime.enable", "Page.enable", "Page.captureScreenshot", "DOM.getDocument", "DOMSnapshot.captureSnapshot", "Accessibility.getFullAXTree", "Page.startScreencast", "Page.screencastFrameAck", "Runtime.evaluate", "Runtime.callFunctionOn"]) expect(isBrowserAgentCommand(method)).toBe(false);
  });
  it("maps a browser viewport point through window chrome and device scale", () => {
    expect(browserViewportToScreenPoint(
      { x: 50, y: 40 },
      { window: { x: 100, y: 200 }, contentOffset: { x: 8, y: 72 }, devicePixelRatio: 2 },
    )).toEqual({ x: 208, y: 352 });
  });


  it("parks native-tool entry using desktopd dimensions and suppresses a late move after exit", async () => {
    const moves: unknown[] = [];
    let release!: (response: Response) => void;
    const runtime = { bus: { emit() {} }, desktopControl: { state: () => ({ taken: false }) }, desktop: {
      request: async (path: string, init?: { body?: string }) => {
        if (path === "/api/health") return new Promise<Response>((resolve) => { release = resolve; });
        moves.push(JSON.parse(init!.body!)); return new Response("{}");
      },
    } } as unknown as HobRuntime;
    const owner = {};
    emitDesktopAgentActivity(runtime, "desk", undefined, undefined, undefined, owner);
    const parking = parkDesktopPointer(runtime, "desk");
    await Promise.resolve();
    release(Response.json({ display: { width: 1600, height: 900 } }));
    await parking;
    expect(moves).toEqual([{ actions: [{ type: "move", x: 1599, y: 899 }] }]);
    await parkDesktopPointer(runtime, "desk");
    expect(moves).toHaveLength(1);
    stopDesktopAgentActivity(runtime, owner);
    emitDesktopAgentActivity(runtime, "desk", undefined, undefined, undefined, owner);
    const late = parkDesktopPointer(runtime, "desk");
    await Promise.resolve();
    stopDesktopAgentActivity(runtime, owner);
    release(Response.json({ display: { width: 1600, height: 900 } }));
    await late;
    expect(moves).toHaveLength(1);
  });

  it("uses the destination for drag and keeps cursor-less actions visible", () => {
    expect(desktopActionPoint({ type: "drag", from: { x: 1, y: 2 }, to: { x: 8, y: 9 } })).toEqual({ action: "drag", point: { x: 8, y: 9 } });
    expect(desktopActionPoint({ type: "key" })).toEqual({ action: "type" });
  });
});
