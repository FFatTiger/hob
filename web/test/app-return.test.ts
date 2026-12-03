import { describe, expect, it, vi } from "vitest";

const memory = new Map<string, string>();
vi.stubGlobal("window", Object.assign(globalThis, { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }));
vi.stubGlobal("location", new URL("http://127.0.0.1/"));
vi.stubGlobal("localStorage", { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => memory.set(k, v), removeItem: (k: string) => memory.delete(k) });
vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ apps: [], lines: [] }), { headers: { "content-type": "application/json" } })));
const { closeApp, getState, openApp, openApps } = await import("../src/store.ts");

describe("应用页的返回", () => {
  it("从对话里点进应用，返回回到对话，右栏照原样；从列表点进的回到列表", () => {
    const panel = [{ kind: "jobs" as const }];
    Object.assign(getState(), { page: "main", sel: "hob", panelStack: panel });
    openApp("a1", true);
    expect(getState()).toMatchObject({ page: "apps", openAppId: "a1" });
    closeApp();
    expect(getState()).toMatchObject({ page: "main", sel: "hob", openAppId: null, panelStack: panel });

    openApps();
    openApp("a1");
    closeApp();
    expect(getState()).toMatchObject({ page: "apps", openAppId: null });
  });
});
