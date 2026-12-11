import { afterEach, describe, expect, it, vi } from "vitest";
import { CHAT_MIN_WIDTH, PAGE_MIN_WIDTH, pageOverlayNeeded, sideCrowded, sideHiddenOf } from "../src/side-fit.ts";

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

describe("三栏摆不下时谁让位", () => {
  const at = (viewportWidth: number, panel: Parameters<typeof sideCrowded>[0]["panel"], extra: Partial<Parameters<typeof sideCrowded>[0]> = {}) =>
    sideCrowded({ viewportWidth, viewportHeight: 900, panel, ...extra });

  it("1440 宽：普通右栏摆得下，云桌面、任务页、展开的「正在做」摆不下", () => {
    expect(at(1440, "normal")).toBe(false);
    expect(at(1440, "focus")).toBe(true);
    expect(at(1440, "page")).toBe(true);
    expect(at(1440, "wide")).toBe(true);
  });

  it("够宽的屏幕上都摆得下；右栏关着、整页预览时不用让", () => {
    expect(at(1920, "focus")).toBe(false);
    expect(at(1920, "page")).toBe(false);
    expect(at(1100, "off")).toBe(false);
    expect(at(1100, "full")).toBe(false);
  });

  it("窗口窄了，普通右栏也会挤；左栏拖宽了、云桌面拖宽了更早让", () => {
    expect(at(1100, "normal")).toBe(true);
    expect(at(1300, "normal")).toBe(false);
    expect(at(1300, "normal", { sideWidth: 380 })).toBe(true);
    expect(at(1800, "focus")).toBe(false);
    expect(at(1800, "focus", { deskWidth: 1000 })).toBe(true);
  });

  it("宽页在 768、820 宽下对话会小于 420，改成盖上；900、1024、1280 放得下，照旧挤对话", () => {
    const rail = 72;
    const chatWidthIfSideBySide = (vw: number) => vw - rail - Math.min(640, Math.max(PAGE_MIN_WIDTH, vw - rail - CHAT_MIN_WIDTH));

    for (const vw of [768, 820]) {
      expect(vw - rail - PAGE_MIN_WIDTH).toBeLessThan(CHAT_MIN_WIDTH);
      expect(pageOverlayNeeded(vw)).toBe(true);
    }
    expect(pageOverlayNeeded(851)).toBe(true);
    expect(pageOverlayNeeded(852)).toBe(false);

    for (const vw of [900, 1024, 1280]) {
      expect(chatWidthIfSideBySide(vw)).toBeGreaterThanOrEqual(CHAT_MIN_WIDTH);
      expect(pageOverlayNeeded(vw)).toBe(false);
    }
  });
});

async function freshStore() {
  const storage = new Map<string, string>();
  vi.stubGlobal("window", Object.assign(globalThis, { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }));
  vi.stubGlobal("location", new URL("http://127.0.0.1/"));
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
  return { storage, store: await import("../src/store.ts") };
}

describe("左栏让位和用户的意思", () => {
  it("摆不下就藏，摆得下自己回来，不写进偏好", async () => {
    const { storage, store } = await freshStore();
    store.setSideCrowded(true);
    expect(sideHiddenOf(store.getState())).toBe(true);
    expect(storage.get("hob.ui")).toBeUndefined();
    store.setSideCrowded(false);
    expect(sideHiddenOf(store.getState())).toBe(false);
  });

  it("摆不下时用户点展开：这一阵开着；情况变了以后照规则走", async () => {
    const { storage, store } = await freshStore();
    store.setSideCrowded(true);
    store.toggleSideCollapsed();
    expect(sideHiddenOf(store.getState())).toBe(false);
    expect(storage.get("hob.ui")).toBeUndefined();
    store.setSideCrowded(false);
    store.setSideCrowded(true);
    expect(sideHiddenOf(store.getState())).toBe(true);
  });

  it("用户自己收起的：摆得下也不出来，记进偏好", async () => {
    const { storage, store } = await freshStore();
    store.toggleSideCollapsed();
    expect(JSON.parse(storage.get("hob.ui")!).sideCollapsed).toBe(true);
    store.setSideCrowded(true);
    store.setSideCrowded(false);
    expect(sideHiddenOf(store.getState())).toBe(true);
  });

  it("让位时用户点收起，就是他要收：之后摆得下也不出来", async () => {
    const { store } = await freshStore();
    store.setSideCrowded(true);
    store.toggleSideCollapsed(); // 展开
    store.toggleSideCollapsed(); // 又收起
    store.setSideCrowded(false);
    expect(sideHiddenOf(store.getState())).toBe(true);
  });
});
