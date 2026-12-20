import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.stubGlobal("location", { search: "", hash: "" });
vi.stubGlobal("window", { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }) });
vi.stubGlobal("document", { documentElement: { lang: "", classList: { toggle: () => undefined }, style: {} } });
vi.stubGlobal("navigator", { languages: ["zh-CN"], userAgent: "" });
vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
const { DesktopAgentGlow, desktopAgentCursorSize, desktopAgentGlowVisible, pointInFrame } = await import("./DesktopAgentGlow.tsx");

describe("DesktopAgentGlow", () => {
  it("scales the system cursor with the displayed desktop and keeps a small-screen lower bound", () => {
    expect(desktopAgentCursorSize(1280, 1280)).toBe(20);
    expect(desktopAgentCursorSize(640, 1280)).toBe(10);
    expect(desktopAgentCursorSize(200, 1280)).toBe(9);
  });

  it("aligns with a centered desktop on tall mobile and wide landscape frames", () => {
    const point = { x: 200, y: 100, width: 1280, height: 800, key: 1 };
    expect(pointInFrame(point, 640, 800)).toEqual({ x: 100, y: 250, size: 10 });
    expect(pointInFrame(point, 1000, 400)).toEqual({ x: 280, y: 50, size: 10 });
  });

  it("hides the overlay when the user has taken control", () => {
    expect(desktopAgentGlowVisible(true, false, false)).toBe(true);
    expect(desktopAgentGlowVisible(true, true, false)).toBe(false);
    expect(desktopAgentGlowVisible(true, false, true)).toBe(false);
  });

  it("renders one restrained pointer overlay with no avatar or variant marker", () => {
    const html = renderToStaticMarkup(<DesktopAgentGlow screen="hob" taken={false} />);
    expect(html).toContain("desktop-agent-glow-edge");
    expect(html).not.toContain("data-agent-glow-mode");
    expect(html).not.toContain("cursor-avatar");
    expect(html).not.toContain("desktop-agent-label");
    expect(desktopAgentGlowVisible(false, false, false)).toBe(false);
  });
});
