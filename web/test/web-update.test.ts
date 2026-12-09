import { beforeAll, describe, expect, it, vi } from "vitest";

const { handlers, bootState } = vi.hoisted(() => ({
  handlers: {} as { onReconnect?: () => void },
  bootState: { webVersion: "20261209-000001:aaaa1111bbbb" },
}));

vi.mock("../src/api.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/api.ts")>();
  return {
    ...original,
    realApi: {
      ...original.realApi,
      me: async () => ({}),
      bootstrap: async () => ({
        assistants: [{ id: "a", name: "甲", primary: true }],
        jobs: [],
        routines: [],
        approvals: [],
        settings: { settings: { general: { theme: "light", locale: "zh-CN" } } },
        webVersion: bootState.webVersion,
      }),
      groups: async () => [],
      groupItems: async () => ({ items: [], hasMore: false, jobs: [], approvals: [] }),
      items: async () => ({ items: [], hasMore: false, jobs: [], approvals: [] }),
      profile: async () => ({}),
      markRead: async () => undefined,
      apps: async () => [],
      feed: async () => ({ posts: [] }),
      feedWatch: async () => ({ groups: [] }),
      stars: async () => ({ stars: [] }),
      visibility: async () => undefined,
      events: (h: { onReconnect: () => void }) => {
        handlers.onReconnect = h.onReconnect;
        return () => undefined;
      },
    },
  };
});
vi.mock("../src/theme.ts", () => ({
  resolveTheme: () => ({ dark: false }),
  updateStatusColor: () => undefined,
  updateManifest: () => undefined,
  isNarrow: () => false,
}));

let store: typeof import("../src/store.ts");
const reloadSpy = vi.fn();

beforeAll(async () => {
  vi.stubGlobal("location", { search: "", hash: "", reload: reloadSpy });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false, addEventListener: () => undefined }), innerWidth: 1440 });
  vi.stubGlobal("document", { visibilityState: "visible", addEventListener: () => undefined, documentElement: { classList: { toggle: () => undefined }, style: {} } });
  store = await import("../src/store.ts");
});

describe("前端收到网页新版本通知", () => {
  it("收到 web-update 实时事件或重连后 webVersion 变化时标记 updateReady，且不自动刷新", async () => {
    await store.start();
    expect(store.getState().updateReady).toBe(false);

    // 同版本不触发
    store.applyEvent({ type: "web-update", version: "20261209-000001:aaaa1111bbbb" });
    expect(store.getState().updateReady).toBe(false);

    // 正在输入草稿期间收到新版本：只显示刷新控件，不自动刷新
    await store.select("a");
    store.setText("正在编辑一段很长的消息");
    store.applyEvent({ type: "web-update", version: "20261209-000002:cccc2222dddd" });
    expect(store.getState().updateReady).toBe(true);
    expect(store.composerDraft(store.getState()).text).toBe("正在编辑一段很长的消息");
    expect(reloadSpy).not.toHaveBeenCalled();
  });

  it("重连时若 bootstrap 携带的新 webVersion 变化，也会标记 updateReady", async () => {
    vi.resetModules();
    bootState.webVersion = "20261209-000001:aaaa1111bbbb";
    const freshStore = await import("../src/store.ts");
    await freshStore.start();
    expect(freshStore.getState().updateReady).toBe(false);

    bootState.webVersion = "20261209-000003:eeee3333ffff";
    handlers.onReconnect!();
    await vi.waitFor(() => expect(freshStore.getState().updateReady).toBe(true));
    expect(reloadSpy).not.toHaveBeenCalled();
  });
});
