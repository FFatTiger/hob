import { describe, expect, it, vi } from "vitest";

vi.stubGlobal("location", { protocol: "http:", host: "127.0.0.1:30148" } as Location);
const { desktopVncUrl } = await import("../src/desktop-vnc.ts");

const params = (url: string) => new URL(url).searchParams;

describe("desktopVncUrl：预览连接与普通连接", () => {
  it("右栏小屏的预览连接带 preview=1，desktopd 不把它算作在看", () => {
    const url = desktopVncUrl("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "a-hob", true);
    expect(url.startsWith("ws://127.0.0.1:30148/api/desktop/vnc?")).toBe(true);
    expect(params(url).get("preview")).toBe("1");
    expect(params(url).get("screen")).toBe("a-hob");
    expect(params(url).get("client")).toBe("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
  });

  it("全屏、接管、在侧栏展开用普通连接，不带 preview", () => {
    const url = desktopVncUrl("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "a-hob");
    expect(params(url).has("preview")).toBe(false);
    expect(params(url).get("screen")).toBe("a-hob");
  });

  it("https 页面用 wss", () => {
    vi.stubGlobal("location", { protocol: "https:", host: "hob.example" } as Location);
    expect(desktopVncUrl("client-id", "screen-a", true).startsWith("wss://hob.example/api/desktop/vnc?")).toBe(true);
    vi.stubGlobal("location", { protocol: "http:", host: "127.0.0.1:30148" } as Location);
  });
});
