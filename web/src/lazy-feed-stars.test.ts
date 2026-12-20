import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../../shared/i18n.ts";
import type { Settings } from "../../shared/types.ts";

const storage = new Map<string, string>();
const api = vi.hoisted(() => ({
  me: vi.fn(),
  bootstrap: vi.fn(),
  putSettings: vi.fn(),
  groups: vi.fn(),
  apps: vi.fn(),
  events: vi.fn(),
  visibility: vi.fn(),
  feed: vi.fn(),
  feedWatch: vi.fn(),
  feedSeen: vi.fn(),
  stars: vi.fn(),
  addStar: vi.fn(),
  deleteStar: vi.fn(),
  items: vi.fn(),
  profile: vi.fn(),
  markRead: vi.fn(),
}));

vi.mock("./api.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./api.ts")>();
  return { ...original, realApi: { ...original.realApi, ...api } };
});
vi.mock("./theme.ts", () => ({
  resolveTheme: () => ({ dark: false }),
  updateStatusColor: () => undefined,
  updateManifest: () => undefined,
  isNarrow: () => false,
}));

let store: typeof import("./store.ts");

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
    visibilityState: "visible",
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
  store = await import("./store.ts");
});

beforeEach(() => {
  vi.clearAllMocks();
  setLocale("zh-CN");
  const baseSettings: Settings = {
    general: { theme: "system", timezone: "UTC", proxy: "", noProxy: "localhost,127.0.0.1,::1", aboutYou: { name: "", language: "", notes: "" }, locale: "zh-CN" },
    providers: [],
    models: { roster: [], conversation: { ref: "", thinking: "low" }, work: { ref: "", thinking: "high" } },
    image: { source: "off" },
    search: [],
    work: { maxJobs: 2, jobStallMinutes: 15, routerStallMinutes: 6 },
    push: { email: "" },
  };
  api.me.mockResolvedValue({ user: "proxy" });
  api.bootstrap.mockResolvedValue({
    assistants: [{ id: "hob", name: "Hob", duty: "", primary: true, hidden: false, unread: 0, createdAt: "2026-01-01" }],
    assistantTopics: [],
    jobs: [],
    delegations: [],
    routines: [],
    approvals: [],
    homeSuggestions: [],
    settings: { revision: 1, settings: baseSettings },
    feedUnreadCount: 3,
  });
  api.groups.mockResolvedValue([]);
  api.apps.mockResolvedValue({ apps: [] });
  api.events.mockReturnValue(() => undefined);
  api.visibility.mockResolvedValue(undefined);
  api.items.mockResolvedValue({
    items: [
      { kind: "user", id: "u-1", at: "2026-01-01T00:00:00Z", text: "你好" },
      { kind: "assistant", id: "a-1", at: "2026-01-01T00:00:01Z", text: "在的" },
    ],
    hasMore: false,
    jobs: [],
    approvals: [],
    drafts: [],
    starredIds: ["a-1"],
  });
  api.profile.mockResolvedValue({ assistant: store.getState().assistants[0], rules: [], routines: [], worklog: [] });
  api.feed.mockResolvedValue({
    posts: [
      { id: "p-1", assistantId: "hob", at: "2026-01-01T00:00:00Z", text: "第一条", unread: true },
      { id: "p-2", assistantId: "hob", at: "2026-01-01T00:01:00Z", text: "第二条", unread: false },
    ],
  });
  api.feedWatch.mockResolvedValue({ assistants: [], items: [] });
  api.stars.mockResolvedValue({ stars: [] });
  api.feedSeen.mockResolvedValue({ ok: true });
  api.markRead.mockResolvedValue(undefined);

  Object.assign(store.getState(), {
    page: "main",
    sel: null,
    gsel: null,
    tsel: null,
    newTopic: null,
    panelStack: [],
    stars: [],
    starsLoaded: false,
    conversationStars: {},
    feed: [],
    feedLoaded: false,
    feedUnreadCount: 0,
  });
});

describe("feed / stars 懒加载与精准星标状态", () => {
  it("首屏启动不拉 /api/stars 与 /api/feed，但保留 feedUnreadCount 角标", async () => {
    await store.start();
    expect(api.bootstrap).toHaveBeenCalledTimes(1);
    expect(api.stars).not.toHaveBeenCalled();
    expect(api.feed).not.toHaveBeenCalled();
    expect(api.feedWatch).not.toHaveBeenCalled();
    expect(store.getState().feedUnreadCount).toBe(3);

    // 重连拉回同一份旧设置，排队中的主题/语言及其 DOM、存储副作用仍然可见。
    let finish!: (value: unknown) => void;
    api.putSettings.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const saved = store.saveSettings({ general: { theme: "dark", locale: "en" } });
    api.events.mock.calls[0]![0].onReconnect();
    await vi.waitFor(() => expect(api.bootstrap).toHaveBeenCalledTimes(2));
    expect(store.getState().theme).toBe("dark");
    expect(store.getState().locale).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(storage.get("hob.theme")).toBe("dark");
    expect(storage.get("hob.locale")).toBe("en");
    finish({ ...store.getState().settings, revision: 2 });
    expect(await saved).toBe(true);
  });

  it("进入对话直接用当页 starredIds 渲染星标；切换星标不拉全量 /api/stars", async () => {
    await store.select("hob");
    expect(api.stars).not.toHaveBeenCalled();
    expect(store.isItemStarred(store.getState(), { kind: "assistant", id: "hob" }, "a-1")).toBe(true);
    expect(store.isItemStarred(store.getState(), { kind: "assistant", id: "hob" }, "u-1")).toBe(false);

    api.addStar.mockResolvedValue({
      star: { conversation: { kind: "assistant", id: "hob" }, itemId: "u-1", speaker: "user", at: "2026-01-01T00:00:00Z", starredAt: "2026-01-01T00:00:02Z", text: "你好" },
    });
    await store.toggleStar({ kind: "assistant", id: "hob" }, "u-1");
    expect(api.stars).not.toHaveBeenCalled();
    expect(store.isItemStarred(store.getState(), { kind: "assistant", id: "hob" }, "u-1")).toBe(true);

    api.deleteStar.mockResolvedValue({ ok: true });
    await store.toggleStar({ kind: "assistant", id: "hob" }, "a-1");
    expect(api.stars).not.toHaveBeenCalled();
    expect(store.isItemStarred(store.getState(), { kind: "assistant", id: "hob" }, "a-1")).toBe(false);
  });

  it("在对话页收到 stars 事件仅按当前会话过滤请求；切进收藏页才拉全量 /api/stars", async () => {
    await store.select("hob");
    api.stars.mockResolvedValue({
      stars: [{ conversation: { kind: "assistant", id: "hob" }, itemId: "u-1", speaker: "user", at: "2026-01-01T00:00:00Z", starredAt: "2026-01-01T00:00:02Z", text: "你好" }],
    });
    store.applyEvent({ type: "stars" });
    await vi.waitFor(() => {
      expect(api.stars).toHaveBeenCalledWith({ kind: "assistant", id: "hob" });
    });
    expect(store.isItemStarred(store.getState(), { kind: "assistant", id: "hob" }, "u-1")).toBe(true);
    expect(store.isItemStarred(store.getState(), { kind: "assistant", id: "hob" }, "a-1")).toBe(false);

    api.stars.mockClear();
    store.openStars();
    await vi.waitFor(() => {
      expect(api.stars).toHaveBeenCalledWith();
    });
  });

  it("在非动态页收到 feed 事件只更新 feedUnreadCount；进入动态页才拉 /api/feed，看过后未读数递减", async () => {
    store.applyEvent({ type: "feed", unreadCount: 5 });
    expect(api.feed).not.toHaveBeenCalled();
    expect(store.getState().feedUnreadCount).toBe(5);

    store.openFeed();
    await vi.waitFor(() => {
      expect(api.feed).toHaveBeenCalledTimes(1);
      expect(api.feedWatch).toHaveBeenCalledTimes(1);
    });
    expect(store.getState().feedUnreadCount).toBe(1);

    await store.seenFeed("p-1");
    expect(store.getState().feedUnreadCount).toBe(0);
  });

  it("收藏和取消收藏立即更新本地状态，失败退回并给提示", async () => {
    await store.select("hob");
    let resolveAdd!: (value: { star: Record<string, unknown> }) => void;
    api.addStar.mockImplementationOnce(() => new Promise((resolve) => { resolveAdd = resolve; }));
    const addPromise = store.toggleStar({ kind: "assistant", id: "hob" }, "u-1");
    expect(store.isItemStarred(store.getState(), { kind: "assistant", id: "hob" }, "u-1")).toBe(true);
    resolveAdd({ star: { conversation: { kind: "assistant", id: "hob" }, itemId: "u-1", speaker: "user", at: "2026-01-01T00:00:00Z", starredAt: "2026-01-01T00:00:02Z", text: "你好" } });
    await addPromise;

    api.addStar.mockRejectedValueOnce(new Error("存储异常"));
    await store.toggleStar({ kind: "assistant", id: "hob" }, "u-2");
    expect(store.isItemStarred(store.getState(), { kind: "assistant", id: "hob" }, "u-2")).toBe(false);
    expect(store.getState().notice).toContain("收藏操作失败：存储异常");

    api.deleteStar.mockRejectedValueOnce(new Error("权限不足"));
    await store.toggleStar({ kind: "assistant", id: "hob" }, "a-1");
    expect(store.isItemStarred(store.getState(), { kind: "assistant", id: "hob" }, "a-1")).toBe(true);
    expect(store.getState().notice).toContain("收藏操作失败：权限不足");
  });

  it("闲时首页冷启动通过 ensureHomeFeed 按需拉取并防重，关闭动态或失败时优雅降级", async () => {
    await store.start();
    expect(api.feed).not.toHaveBeenCalled();

    let resolveFeed!: (value: { posts: Array<{ id: string; assistantId: string; at: string; text: string; unread: boolean }> }) => void;
    api.feed.mockImplementationOnce(() => new Promise((resolve) => { resolveFeed = resolve; }));

    // 连续两次调用合并为一次真实请求，不触发 feedWatch
    const p1 = store.ensureHomeFeed();
    const p2 = store.ensureHomeFeed();
    expect(api.feed).toHaveBeenCalledTimes(1);
    expect(api.feedWatch).not.toHaveBeenCalled();

    resolveFeed({
      posts: [{ id: "p-1", assistantId: "hob", at: "2026-01-01T00:00:00Z", text: "第一条", unread: true }],
    });
    await Promise.all([p1, p2]);
    expect(store.getState().feedLoaded).toBe(true);
    expect(store.getState().feed.map((p) => p.id)).toEqual(["p-1"]);
    // 首页预览不标记已读，未读计数来自数据本身
    expect(api.feedSeen).not.toHaveBeenCalled();

    // 已在首页加载过时，收到 feed 事件刷新首页预览；切到对话页不再拉
    api.feed.mockResolvedValueOnce({
      posts: [
        { id: "p-3", assistantId: "hob", at: "2026-01-01T00:05:00Z", text: "最新动态", unread: true },
        { id: "p-1", assistantId: "hob", at: "2026-01-01T00:00:00Z", text: "第一条", unread: true },
      ],
    });
    store.applyEvent({ type: "feed", unreadCount: 2 });
    await vi.waitFor(() => {
      expect(api.feed).toHaveBeenCalledTimes(2);
    });
    expect(store.getState().feed[0]?.id).toBe("p-3");

    // 动态开关关闭时不拉 /api/feed
    api.feed.mockClear();
    Object.assign(store.getState(), {
      feed: [],
      feedLoaded: false,
      feedError: null,
      settings: {
        revision: 2,
        settings: {
          ...store.getState().settings!.settings,
          general: {
            ...store.getState().settings!.settings.general,
            feed: { enabled: false, dailyLimit: 5, searchBudget: 30 },
          },
        },
      },
    });
    await store.ensureHomeFeed();
    expect(api.feed).not.toHaveBeenCalled();

    // 开启但接口失败时只记错，不抛异常，且不重复刷请求
    Object.assign(store.getState(), {
      settings: {
        revision: 3,
        settings: {
          ...store.getState().settings!.settings,
          general: {
            ...store.getState().settings!.settings.general,
            feed: { enabled: true, dailyLimit: 5, searchBudget: 30 },
          },
        },
      },
    });
    api.feed.mockRejectedValueOnce(new Error("网络波动"));
    await store.ensureHomeFeed();
    expect(api.feed).toHaveBeenCalledTimes(1);
    expect(store.getState().feedError).toContain("网络波动");
    await store.ensureHomeFeed();
    expect(api.feed).toHaveBeenCalledTimes(1);
  });
});
