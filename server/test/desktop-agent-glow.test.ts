import { describe, expect, it } from "vitest";
import {
  browserViewportToScreenPoint,
  desktopActionPoint,
} from "../src/desktop-agent-glow.ts";

describe("desktop agent glow signals", () => {
  it("maps a browser viewport point through window chrome and device scale", () => {
    expect(browserViewportToScreenPoint(
      { x: 50, y: 40 },
      { window: { x: 100, y: 200 }, contentOffset: { x: 8, y: 72 }, devicePixelRatio: 2 },
    )).toEqual({ x: 208, y: 352 });
  });


  it("uses the destination for drag and keeps cursor-less actions visible", () => {
    expect(desktopActionPoint({ type: "drag", from: { x: 1, y: 2 }, to: { x: 8, y: 9 } })).toEqual({ action: "drag", point: { x: 8, y: 9 } });
    expect(desktopActionPoint({ type: "key", keys: "ENTER" })).toEqual({ action: "other" });
  });
});
