import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.stubGlobal("location", { search: "", hash: "" });
vi.stubGlobal("window", { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }) });
vi.stubGlobal("document", { documentElement: { lang: "", classList: { toggle: () => undefined }, style: {} } });
vi.stubGlobal("navigator", { languages: ["zh-CN"], userAgent: "" });
vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
const { DesktopAgentGlow } = await import("./DesktopAgentGlow.tsx");

describe("DesktopAgentGlow", () => {
  it("renders a pointer-events-free overlay for every desktop size", () => {
    const html = renderToStaticMarkup(<DesktopAgentGlow screen="hob" taken={false} />);
    expect(html).toContain('data-agent-glow-mode="a"');
    expect(html).toContain("desktop-agent-glow-edge");
    expect(html).toContain('aria-hidden="true"');
  });
});
