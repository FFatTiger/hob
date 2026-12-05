import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_LAYOUT, LAYOUT_IDS, applyLayout, isLayout, layoutAttr, layoutOf, readStoredLayout, storeLayout } from "../src/layout.ts";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

/** 假的 <html>：只记属性，够 applyLayout 用。 */
function fakeDocument() {
  const attrs = new Map<string, string>();
  const root = {
    setAttribute: (name: string, value: string) => attrs.set(name, value),
    removeAttribute: (name: string) => attrs.delete(name),
    getAttribute: (name: string) => attrs.get(name) ?? null,
    classList: { toggle: () => undefined, add: () => undefined, remove: () => undefined },
    style: { setProperty: () => undefined, getPropertyValue: () => "" },
  };
  vi.stubGlobal("document", { documentElement: root, addEventListener: () => undefined });
  return attrs;
}

function fakeStorage(init?: Record<string, string>) {
  const map = new Map(Object.entries(init ?? {}));
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, String(value)),
  });
  return map;
}

afterEach(() => vi.unstubAllGlobals());

describe("界面样式", () => {
  it("默认是圆角，只有平铺挂 data-layout", () => {
    expect(DEFAULT_LAYOUT).toBe("rounded");
    expect(LAYOUT_IDS).toEqual(["rounded", "flat"]);
    expect(layoutAttr("rounded")).toBeNull();
    expect(layoutAttr("flat")).toBe("flat");
    expect(layoutOf(undefined)).toBe("rounded");
    expect(layoutOf("square")).toBe("rounded");
    expect(isLayout("flat")).toBe(true);
    expect(isLayout("rounded ")).toBe(false);
  });

  it("切到平铺后存下来、刷新后还是平铺，属性挂在 <html> 上", () => {
    const attrs = fakeDocument();
    const map = fakeStorage();
    storeLayout("flat");
    expect(map.get("hob.layout")).toBe("flat");
    // 首屏那段脚本按存下的值挂属性，页面不用先画一遍平铺
    applyLayout(readStoredLayout() ?? DEFAULT_LAYOUT);
    expect(attrs.get("data-layout")).toBe("flat");
    // 切回圆角：摘掉属性，用的就是样式表里默认那一套
    applyLayout("rounded");
    expect(attrs.has("data-layout")).toBe(false);
  });

  it("没存过、存坏了、隐私模式下都按默认圆角走", () => {
    fakeDocument();
    fakeStorage({ "hob.layout": "nope" });
    expect(readStoredLayout()).toBeNull();
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("隐私模式"); }, setItem: () => { throw new Error("存不下"); } });
    expect(readStoredLayout()).toBeNull();
    expect(() => storeLayout("flat")).not.toThrow();
    expect(() => applyLayout(layoutOf(undefined))).not.toThrow();
  });

  it("设置里换样式立刻生效并记在这台浏览器", async () => {
    const attrs = fakeDocument();
    const map = fakeStorage();
    vi.stubGlobal("location", { search: "", hash: "" });
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false, addEventListener: () => undefined }), innerWidth: 1440, screen: { width: 1440 } });
    const { getState, setLayout } = await import("../src/store.ts");
    expect(getState().layout).toBe("rounded");
    setLayout("flat");
    expect(getState().layout).toBe("flat");
    expect(attrs.get("data-layout")).toBe("flat");
    expect(map.get("hob.layout")).toBe("flat");
  });
});

describe("圆角画布的样式", () => {
  it("画布规则全挂在 html:not([data-layout=flat]) 下", () => {
    const block = css.slice(css.indexOf("@media (min-width: 768px)", css.indexOf("界面样式「圆角」，默认")), css.indexOf("/* 设置搜索")).replace(/\/\*[\s\S]*?\*\//g, "");
    // 手机不套画布：整块都在桌面宽度断点里
    expect(block.trimStart().startsWith("@media (min-width: 768px)")).toBe(true);
    // @media 里的每条规则都缩进两个空格（声明缩进四格）；选择器换行时每行同样以它开头
    const ruleLines = block.split("\n").filter((line) => /^ {2}\S/.test(line) && line.trim() !== "}");
    expect(ruleLines.length).toBeGreaterThan(20);
    for (const line of ruleLines) expect(line.startsWith('  html:not([data-layout="flat"])'), line).toBe(true);
  });

  it("平铺的滚动条和以前一样一直显示，圆角下才藏起来、轨道让开两端", () => {
    expect(css).toMatch(/::-webkit-scrollbar-thumb \{\n  background: var\(--line\);/);
    expect(css).not.toMatch(/(^|\n)::-webkit-scrollbar-track \{\n  background: transparent;\n  margin-block: var\(--sp-9\);/);
    expect(css).toMatch(/html:not\(\[data-layout="flat"\]\) ::-webkit-scrollbar-thumb \{\n  background: transparent;/);
    // 悬停才出现的那条只给有悬停的设备：触屏点一下不会把滚动条粘出来
    expect(css).toMatch(/@media \(hover: hover\) \{\n  html:not\(\[data-layout="flat"\]\) :hover::-webkit-scrollbar-thumb \{\n    background: var\(--line\);/);
    expect(css).toMatch(/html:not\(\[data-layout="flat"\]\) ::-webkit-scrollbar-track \{[^}]*margin-block: var\(--sp-9\);/);
  });
});
