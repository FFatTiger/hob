import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_KNOWLEDGE_VIEW,
  KNOWLEDGE_VIEWS,
  KNOWLEDGE_VIEW_KEY,
  isKnowledgeView,
  readStoredKnowledgeView,
  storeKnowledgeView,
} from "../src/knowledge-view.ts";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

function fakeStorage(init?: Record<string, string>) {
  const map = new Map(Object.entries(init ?? {}));
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, String(value)),
  });
  return map;
}

afterEach(() => vi.unstubAllGlobals());

describe("知识库视图偏好", () => {
  it("默认是列表视图，仅接受 list 和 grid", () => {
    expect(DEFAULT_KNOWLEDGE_VIEW).toBe("list");
    expect(KNOWLEDGE_VIEWS).toEqual(["list", "grid"]);
    expect(isKnowledgeView("list")).toBe(true);
    expect(isKnowledgeView("grid")).toBe(true);
    expect(isKnowledgeView(undefined)).toBe(false);
    expect(isKnowledgeView("")).toBe(false);
    expect(isKnowledgeView("cards")).toBe(false);
    expect(isKnowledgeView("grid ")).toBe(false);
  });

  it("切换后写入 localStorage，刷新后保持所选视图", () => {
    const map = fakeStorage();
    expect(readStoredKnowledgeView()).toBe("list");
    storeKnowledgeView("grid");
    expect(map.get(KNOWLEDGE_VIEW_KEY)).toBe("grid");
    expect(readStoredKnowledgeView()).toBe("grid");
    storeKnowledgeView("list");
    expect(map.get(KNOWLEDGE_VIEW_KEY)).toBe("list");
    expect(readStoredKnowledgeView()).toBe("list");
  });

  it("存坏的值或隐私模式下 localStorage 不可用时安全回退默认列表视图", () => {
    fakeStorage({ [KNOWLEDGE_VIEW_KEY]: "invalid-mode" });
    expect(readStoredKnowledgeView()).toBe("list");

    vi.stubGlobal("localStorage", {
      getItem: () => { throw new Error("隐私模式"); },
      setItem: () => { throw new Error("无写入权限"); },
    });
    expect(readStoredKnowledgeView()).toBe("list");
    expect(() => storeKnowledgeView("grid")).not.toThrow();
  });
});

describe("知识库图标视图样式", () => {
  it("图标网格使用自适应多列且无悬停设备与窄屏下操作栏始终可见", () => {
    expect(css).toMatch(/\.knowledge-grid\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*repeat\(auto-fill,\s*minmax\(/);
    expect(css).toMatch(/@media\s*\(hover:\s*none\)\s*\{[\s\S]*?\.knowledge-card-bar\s*\{[\s\S]*?opacity:\s*1;/);
    expect(css).toMatch(/@media\s*\(max-width:\s*767px\)\s*\{[\s\S]*?\.knowledge-card-bar\s*\{[\s\S]*?opacity:\s*1;/);
  });
});
