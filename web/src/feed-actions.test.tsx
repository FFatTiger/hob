// 首页动态的三个动作：不感兴趣（可撤销）、收藏（走现有收藏，会话 kind 是 feed）、聊聊（打开助手对话并把动态放进引用）。
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../../shared/i18n.ts";
import type { FeedPost } from "../../shared/types.ts";

const storage = new Map<string, string>();
const api = vi.hoisted(() => ({
  feed: vi.fn(), feedReaction: vi.fn(), feedSeen: vi.fn(), unwatchFeed: vi.fn(), restoreWatchFeed: vi.fn(),
  stars: vi.fn(), addStar: vi.fn(), deleteStar: vi.fn(),
  items: vi.fn(), profile: vi.fn(),
}));

vi.mock("./api.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./api.ts")>();
  return { ...original, realApi: { ...original.realApi, ...api } };
});
vi.mock("./theme.ts", () => ({ resolveTheme: () => ({ dark: false }), updateStatusColor: () => undefined, updateManifest: () => undefined, isNarrow: () => window.innerWidth < 768 }));

let store: typeof import("./store.ts");
const post: FeedPost = { id: "f-1", assistantId: "hob", at: "2026-12-03T02:30:00.000Z", text: "一条动态的正文，够长到放进引用时截成一句。", unread: true };

beforeAll(async () => {
  vi.stubGlobal("location", { search: "", hash: "" });
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false, addEventListener: () => undefined }), innerWidth: 1440 });
  vi.stubGlobal("document", { documentElement: { classList: { toggle: () => undefined }, style: {} } });
  store = await import("./store.ts");
});

beforeEach(() => {
  vi.clearAllMocks();
  setLocale("zh-CN");
  const state = store.getState();
  state.assistants = [{ id: "hob", name: "Hob", duty: "", primary: true, hidden: false, unread: 0, createdAt: "2026-01-01" }] as typeof state.assistants;
  state.assistantTopics = [];
  state.feed = [{ ...post }];
  state.stars = [];
  state.conversationStars = {};
  state.sel = null;
  state.gsel = null;
  state.composerDrafts = new Map();
  api.items.mockResolvedValue({ items: [], hasMore: false, jobs: [], approvals: [], drafts: [] });
  api.profile.mockResolvedValue({});
});

describe("首页动态的三个动作", () => {
  it("不感兴趣先改本地，服务端回来再对齐；撤销一样", async () => {
    api.feedReaction.mockResolvedValue({ post: { ...post, reaction: "less" } });
    await store.reactFeed("f-1", "less");
    expect(store.getState().feed[0]!.reaction).toBe("less");
    expect(api.feedReaction).toHaveBeenCalledWith("f-1", "less");

    api.feedReaction.mockResolvedValue({ post: { ...post } });
    await store.reactFeed("f-1", null);
    expect(store.getState().feed[0]!.reaction).toBeUndefined();
  });

  it("看过就去掉未读点；点聊聊时也告诉服务端这条被拿去聊过", async () => {
    api.feedSeen.mockResolvedValue({ post: { ...post, unread: false } });
    await store.seenFeed("f-1");
    expect(store.getState().feed[0]!.unread).toBe(false);
    expect(api.feedSeen).toHaveBeenCalledWith("f-1", false);
  });

  it("收藏走现有收藏：会话 kind 是 feed，id 是发这条的助手，先亮且不整页重拉", async () => {
    let resolveAdd!: (value: { star: Record<string, unknown> }) => void;
    api.addStar.mockImplementationOnce(() => new Promise((resolve) => { resolveAdd = resolve; }));
    const pending = store.starFeed(post);
    expect(store.getState().feed[0]!.starred).toBe(true);
    expect(api.feed).not.toHaveBeenCalled();
    resolveAdd({ star: {} });
    await pending;
    expect(api.addStar).toHaveBeenCalledWith({ conversation: { kind: "feed", id: "hob" }, itemId: "f-1" });
    expect(api.feed).not.toHaveBeenCalled();
    expect(store.getState().feed[0]!.starred).toBe(true);
  });

  it("收藏动态失败时退回原状并提示原因", async () => {
    api.addStar.mockRejectedValueOnce(new Error("网络超时"));
    await store.starFeed(post);
    expect(store.getState().feed[0]!.starred).toBeUndefined();
    expect(store.getState().notice).toContain("收藏操作失败：网络超时");
    expect(api.feed).not.toHaveBeenCalled();
  });

  it("聊聊打开那个助手的对话，把动态作为引用放进输入框，不直接发", async () => {
    api.feedSeen.mockResolvedValue({ post: { ...post, unread: false } });
    await store.chatFeed(post);
    expect(store.getState().sel).toBe("hob");
    expect(store.composerDraft(store.getState()).quote).toEqual({ itemId: "f-1", text: post.text.slice(0, 60) });
    expect(store.composerDraft(store.getState()).text).toBe("");
    expect(api.feedSeen).toHaveBeenCalledWith("f-1", true);
  });

  it("从动态这一整页回来：聊聊回到对话页，首页键回首页", async () => {
    store.getState().page = "feed";
    api.feedSeen.mockResolvedValue({ post: { ...post, unread: false } });
    await store.chatFeed(post);
    expect(store.getState().page).toBe("main");
    expect(store.getState().sel).toBe("hob");

    store.openFeed();
    expect(store.getState().page).toBe("feed");
    store.goHome();
    expect(store.getState().page).toBe("main");
    expect(store.getState().sel).toBe(null);
  });

  it("取消关注立刻从清单消失并提供撤销提示条，点撤销放回原位且状态不丢", async () => {
    const first = { id: "w-1", kind: "github" as const, target: "acme/a", why: "原因一", createdAt: "2026-12-01T00:00:00Z", foundAt: "2026-12-03T01:00:00Z" };
    const second = { id: "w-2", kind: "rss" as const, target: "https://example.test/b.xml", why: "原因二", createdAt: "2026-12-01T00:00:00Z", checkedAt: "2026-12-03T02:00:00Z" };
    store.getState().feedWatch = {
      groups: [{ assistantId: "hob", assistantName: "Hob", items: [first, second] }],
    };
    store.dismissNotice();
    api.unwatchFeed.mockResolvedValue({
      groups: [{ assistantId: "hob", assistantName: "Hob", items: [second] }],
    });
    api.restoreWatchFeed.mockResolvedValue({
      groups: [{ assistantId: "hob", assistantName: "Hob", items: [first, second] }],
    });

    const ok = await store.unwatchFeed("hob", "w-1");
    expect(ok).toBe(true);
    expect(api.unwatchFeed).toHaveBeenCalledWith("hob", "w-1");
    expect(store.getState().feedWatch?.groups[0]!.items.map((item) => item.id)).toEqual(["w-2"]);
    const notice = store.getState().notices.at(-1);
    expect(notice?.text).toBe("已取消关注");
    expect(notice?.action?.label).toBe("撤销");

    notice?.action?.onClick();
    // 立刻放回原位，随后请求恢复接口
    expect(store.getState().feedWatch?.groups[0]!.items.map((item) => item.id)).toEqual(["w-1", "w-2"]);
    expect(store.getState().feedWatch?.groups[0]!.items[0]!.foundAt).toBe("2026-12-03T01:00:00Z");
    await vi.waitFor(() => expect(api.restoreWatchFeed).toHaveBeenCalledWith("hob", "w-1"));
  });
});
