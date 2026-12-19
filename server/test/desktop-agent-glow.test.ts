import { describe, expect, it } from "vitest";
import {
  DESKTOP_AGENT_IDLE_MS,
  browserViewportToScreenPoint,
  desktopActionPoint,
  isDesktopAgentOperating,
} from "../src/desktop-agent-glow.ts";
import type { DesktopScreenUser } from "../../shared/types.ts";

const user: DesktopScreenUser = { assistantId: "hob", place: {} };

describe("desktop agent glow signals", () => {
  it("maps a browser viewport point through window chrome and device scale", () => {
    expect(browserViewportToScreenPoint(
      { x: 50, y: 40 },
      { window: { x: 100, y: 200 }, contentOffset: { x: 8, y: 72 }, devicePixelRatio: 2 },
    )).toEqual({ x: 208, y: 352 });
  });

  it("only considers a recent action with an agent user as active", () => {
    const now = 10_000;
    expect(isDesktopAgentOperating([user], false, now - DESKTOP_AGENT_IDLE_MS, now)).toBe(true);
    expect(isDesktopAgentOperating([user], false, now - DESKTOP_AGENT_IDLE_MS - 1, now)).toBe(false);
    expect(isDesktopAgentOperating([], false, now, now)).toBe(false);
    expect(isDesktopAgentOperating([user], true, now, now)).toBe(false);
  });

  it("uses the destination for drag and keeps cursor-less actions visible", () => {
    expect(desktopActionPoint({ type: "drag", from: { x: 1, y: 2 }, to: { x: 8, y: 9 } })).toEqual({ action: "drag", point: { x: 8, y: 9 } });
    expect(desktopActionPoint({ type: "key", keys: "ENTER" })).toEqual({ action: "other" });
  });
});
