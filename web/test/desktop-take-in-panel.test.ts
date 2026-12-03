import { describe, expect, it, vi } from "vitest";

const memory = new Map<string, string>();
vi.stubGlobal("window", Object.assign(globalThis, { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }));
vi.stubGlobal("location", new URL("http://127.0.0.1/"));
vi.stubGlobal("localStorage", { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => memory.set(k, v), removeItem: (k: string) => memory.delete(k) });
vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { headers: { "content-type": "application/json" } })));
const { closeDesktopTake, getState, takeDesktopInPanel, toggleNowWide } = await import("../src/store.ts");

describe("右栏小屏原地接管", () => {
  it("接管时右栏展开成这块屏幕；关掉或缩小右栏就结束，下次展开不会自己接管", () => {
    Object.assign(getState(), { page: "main", sel: "hob", collapsed: true, nowWide: false, panelStack: [{ kind: "jobs" }] });
    takeDesktopInPanel("hob");
    expect(getState()).toMatchObject({ collapsed: false, nowWide: true, deskTake: "hob", panelStack: [] });
    closeDesktopTake();
    expect(getState()).toMatchObject({ nowWide: true, deskTake: null });

    takeDesktopInPanel("hob");
    toggleNowWide();
    expect(getState()).toMatchObject({ nowWide: false, deskTake: null });
    toggleNowWide();
    expect(getState().deskTake).toBeNull();
  });
});
