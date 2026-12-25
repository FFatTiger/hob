// 灵感的三个动作：开始（服务端发话，这里只打开对话）、聊聊（放进引用不发送）、不需要（先拿掉，失败放回）。
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../../shared/i18n.ts";
import type { Idea } from "../../shared/types.ts";

const api = vi.hoisted(() => ({ startIdea: vi.fn(), dismissIdea: vi.fn(), sendMessage: vi.fn(), items: vi.fn(), profile: vi.fn(), stars: vi.fn() }));

vi.mock("./api.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./api.ts")>();
  return { ...original, realApi: { ...original.realApi, ...api } };
});
vi.mock("./theme.ts", () => ({ resolveTheme: () => ({ dark: false }), updateStatusColor: () => undefined, updateManifest: () => undefined, isNarrow: () => window.innerWidth < 768 }));

let store: typeof import("./store.ts");
const ideas: Idea[] = [
  { id: "i-1", assistantId: "hob", at: "2026-12-03T02:00:00.000Z", text: "周末一起把书架理一遍？", action: "来吧", say: "来吧，理书架。" },
  { id: "i-2", assistantId: "hob", at: "2026-12-03T01:00:00.000Z", text: "陪你练一段点餐的西语？", action: "练一段", say: "练一段点餐的西语。" },
];

beforeAll(async () => {
  vi.stubGlobal("location", { search: "", hash: "" });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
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
  state.ideas = [...ideas];
  state.page = "ideas";
  state.sel = null;
  state.composerDrafts = new Map();
  store.dismissNotice();
  api.items.mockResolvedValue({ items: [], hasMore: false, jobs: [], approvals: [], drafts: [] });
  api.profile.mockResolvedValue({});
});

describe("灵感", () => {
  it("开始：打开那个助手的对话，前端不再发一遍", async () => {
    api.startIdea.mockResolvedValue({ assistantId: "hob" });
    await store.startIdea("i-1");
    expect(api.startIdea).toHaveBeenCalledWith("i-1");
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(store.getState()).toMatchObject({ page: "main", sel: "hob" });
    expect(store.getState().ideas.map((idea) => idea.id)).toEqual(["i-2"]);
  });

  it("开始失败：停在原页、这一条还在、说明原因", async () => {
    api.startIdea.mockRejectedValue(new Error("网络超时"));
    await store.startIdea("i-1");
    expect(store.getState().page).toBe("ideas");
    expect(store.getState().ideas).toHaveLength(2);
    expect(store.getState().notice).toContain("网络超时");
  });

  it("聊聊：放进引用、不发送、灵感还在", async () => {
    await store.chatIdea(ideas[0]!);
    expect(store.getState().sel).toBe("hob");
    expect(store.composerDraft(store.getState()).quote).toEqual({ itemId: "i-1", text: ideas[0]!.text });
    expect(store.composerDraft(store.getState()).text).toBe("");
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(store.getState().ideas).toHaveLength(2);
  });

  it("不需要：先从界面拿掉；失败放回原来的位置并报错", async () => {
    let fail!: (error: Error) => void;
    api.dismissIdea.mockImplementation(() => new Promise((_resolve, reject) => { fail = reject; }));
    const pending = store.dismissIdea("i-1");
    expect(store.getState().ideas.map((idea) => idea.id)).toEqual(["i-2"]);
    fail(new Error("服务暂时不可用"));
    await pending;
    expect(store.getState().ideas.map((idea) => idea.id)).toEqual(["i-1", "i-2"]);
    expect(store.getState().notice).toContain("服务暂时不可用");
  });

  it("从首页点进来带着要定位的那一条；离开后清掉", () => {
    store.openIdeas("i-2");
    expect(store.getState()).toMatchObject({ page: "ideas", ideaFocusId: "i-2" });
    store.goHome();
    expect(store.getState()).toMatchObject({ page: "main", ideaFocusId: null });
  });
});
