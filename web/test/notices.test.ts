import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { setLocale } from "../../shared/i18n.ts";

const storage = new Map<string, string>();
const putSettings = vi.hoisted(() => vi.fn());

vi.mock("../src/api.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/api.ts")>();
  return { ...original, realApi: { ...original.realApi, putSettings } };
});
vi.mock("../src/theme.ts", () => ({
  resolveTheme: () => ({ dark: false }),
  updateStatusColor: () => undefined,
  updateManifest: () => undefined,
  isNarrow: () => false,
}));

let store: typeof import("../src/store.ts");

beforeAll(async () => {
  vi.stubGlobal("location", { search: "", hash: "" });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  vi.stubGlobal("window", {
    matchMedia: () => ({ matches: false, addEventListener: () => undefined }),
    innerWidth: 1440,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
  vi.stubGlobal("document", {
    documentElement: { classList: { toggle: () => undefined }, style: {} },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
  store = await import("../src/store.ts");
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  setLocale("zh-CN");
  store.clearNotice();
});

afterEach(() => {
  store.clearNotice();
  vi.useRealTimers();
});

describe("全局提示条与设置错误", () => {
  it("最多叠 3 条，各自按 6 秒独立消失，支持操作按钮和读屏属性", async () => {
    const onUndo = vi.fn();
    store.setNotice("第一条", { label: "撤销", onClick: onUndo });
    vi.advanceTimersByTime(2000);
    store.setNotice("第二条");
    vi.advanceTimersByTime(2000);
    store.setNotice("第三条");
    vi.advanceTimersByTime(1000);

    expect(store.getState().notices.map((n) => n.text)).toEqual(["第一条", "第二条", "第三条"]);

    // t=5000ms 时再来第 4 条：顶掉最早的，保持最多 3 条
    store.setNotice("第四条");
    expect(store.getState().notices.map((n) => n.text)).toEqual(["第二条", "第三条", "第四条"]);

    // t=8000ms（再过 3000ms）：第二条消失，第三、第四条还在
    vi.advanceTimersByTime(3000);
    expect(store.getState().notices.map((n) => n.text)).toEqual(["第三条", "第四条"]);

    // t=10000ms（再过 2000ms）：第三条消失，第四条还在
    vi.advanceTimersByTime(2000);
    expect(store.getState().notices.map((n) => n.text)).toEqual(["第四条"]);

    // t=11000ms（再过 1000ms）：第四条消失
    vi.advanceTimersByTime(1000);
    expect(store.getState().notices).toEqual([]);

    // 带操作按钮和 role="status" aria-live="polite"
    store.setNotice("已删除规则", { label: "撤销", onClick: onUndo });
    const { App } = await import("../src/App.tsx");
    store.getState().phase = "ready";
    const html = renderToStaticMarkup(createElement(App));
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain("已删除规则");
    expect(html).toContain('class="toast-action">撤销</button>');

    store.getState().notices[0]!.action!.onClick();
    expect(onUndo).toHaveBeenCalledTimes(1);
  });

  it("设置页保存失败只在设置页内报错，不重复弹底部提示条", async () => {
    const { SettingsPage } = await import("../src/components/Settings.tsx");
    putSettings.mockRejectedValueOnce(new Error("代理地址无效"));
    store.openSettings();
    store.setSection("general");

    const ok = await store.saveSettings({ general: { proxy: "bad-proxy" } }, { quiet: true });
    expect(ok).toBe(false);
    expect(store.getState().settingsError).toBe("保存失败：代理地址无效");
    expect(store.getState().notices).toEqual([]);
    expect(store.getState().notice).toBeNull();

    const html = renderToStaticMarkup(createElement(SettingsPage, { narrow: false, leaving: false }));
    expect(html).not.toContain("class=\"toast\"");
  });
});
