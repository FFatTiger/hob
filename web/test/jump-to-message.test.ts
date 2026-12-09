import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Approval, AssistantSummary, AssistantTopicSummary, GroupItem, GroupSummary, Item } from "../../shared/types.ts";

const makeAssistant = (id: string, name: string, extra: Partial<AssistantSummary> = {}): AssistantSummary => ({
  id,
  name,
  duty: "测试",
  sprite: "hob",
  primary: id === "hob",
  pinned: false,
  hidden: false,
  notify: true,
  createdAt: "2026-01-01T00:00:00Z",
  unread: 0,
  busy: false,
  ...extra,
});

const makeGroup = (id: string, name: string, parentId?: string): GroupSummary => ({
  id,
  name,
  purpose: "协作",
  ownerId: "hob",
  members: ["hob"],
  createdAt: "2026-01-01T00:00:00Z",
  unread: 0,
  busy: [],
  ...(parentId ? { parentId } : {}),
});

const msg = (id: string, text = id): Item => ({ kind: "assistant", id, at: "2026-01-01T00:00:00Z", text });
const gmsg = (id: string, text = id): GroupItem => ({ kind: "assistant", id, speaker: "hob", at: "2026-01-01T00:00:00Z", text });

describe("消息定位与分页加载", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal("location", { search: "", hash: "" });
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
    vi.stubGlobal("window", {
      innerWidth: 1440,
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    });
    vi.stubGlobal("document", {
      visibilityState: "visible",
      hasFocus: () => true,
      querySelectorAll: () => [],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("单聊、助手话题、群、群话题跳到未加载的较早消息时只发 1 次 around= 请求并设置 scrollTarget 与 hasMoreAfter", async () => {
    const { realApi } = await import("../src/api.ts");
    const store = await import("../src/store.ts");
    const plannerTopic: AssistantTopicSummary = {
      id: "tp-1",
      assistantId: "planner",
      name: "季度预算",
      createdAt: "2026-01-01T00:00:00Z",
      createdBy: "user",
      unread: 0,
      busy: false,
    };
    Object.assign(store.getState(), {
      assistants: [makeAssistant("hob", "Hob"), makeAssistant("planner", "规划", { topics: { enabledAt: "2026-01-01T00:00:00Z" } })],
      assistantTopics: [plannerTopic],
      groups: [makeGroup("g-1", "项目群"), makeGroup("gt-1", "上线清单", "g-1")],
    });

    vi.spyOn(realApi, "visibility").mockResolvedValue(undefined);
    vi.spyOn(realApi, "profile").mockResolvedValue({ assistant: store.getState().assistants[0]!, rules: [], routines: [], worklog: [] });
    const itemsSpy = vi.spyOn(realApi, "items").mockImplementation(async (_id, query) => {
      expect(query).toEqual({ around: "m-old", limit: 60 });
      return { items: [msg("m-old"), msg("m-mid")], hasMore: true, hasMoreAfter: true, jobs: [], approvals: [], drafts: [] };
    });
    const topicSpy = vi.spyOn(realApi, "assistantTopicItems").mockImplementation(async (_aid, _tid, query) => {
      expect(query).toEqual({ around: "tp-old", limit: 60 });
      return { items: [msg("tp-old")], hasMore: true, hasMoreAfter: true, jobs: [], approvals: [], drafts: [] };
    });
    const groupSpy = vi.spyOn(realApi, "groupItems").mockImplementation(async (gid, query) => {
      expect(query).toEqual({ around: `${gid}-old`, limit: 60 });
      return { items: [gmsg(`${gid}-old`)], hasMore: false, hasMoreAfter: true, jobs: [], approvals: [] };
    });

    // 1. 单聊较早消息：一次 around= 直达
    await store.jumpToHistory({ kind: "assistant", id: "hob" }, "m-old");
    expect(itemsSpy).toHaveBeenCalledTimes(1);
    expect(store.getState().sel).toBe("hob");
    expect(store.getState().items.hob.map((i) => i.id)).toEqual(["m-old", "m-mid"]);
    expect(store.getState().itemPages.hob.hasMoreAfter).toBe(true);
    expect(store.getState().scrollTarget).toMatchObject({ key: "hob", itemId: "m-old", ready: true });

    // 2. 助手话题较早消息
    await store.jumpToHistory({ kind: "topic", id: "tp-1" }, "tp-old");
    expect(topicSpy).toHaveBeenCalledTimes(1);
    expect(store.getState().sel).toBe("planner");
    expect(store.getState().tsel).toBe("tp-1");
    expect(store.getState().items["planner@tp-1"].map((i) => i.id)).toEqual(["tp-old"]);
    expect(store.getState().itemPages["planner@tp-1"].hasMoreAfter).toBe(true);
    expect(store.getState().scrollTarget).toMatchObject({ key: "planner@tp-1", itemId: "tp-old", ready: true });

    // 3. 群综合较早消息
    await store.jumpToHistory({ kind: "group", id: "g-1" }, "g-1-old");
    expect(store.getState().gsel).toBe("g-1");
    expect(store.getState().groupItems["g-1"].map((i) => i.id)).toEqual(["g-1-old"]);
    expect(store.getState().groupPages["g-1"].hasMoreAfter).toBe(true);
    expect(store.getState().scrollTarget).toMatchObject({ key: "group:g-1", itemId: "g-1-old", ready: true });

    // 4. 群话题较早消息
    await store.jumpToHistory({ kind: "group", id: "gt-1" }, "gt-1-old");
    expect(groupSpy).toHaveBeenCalledTimes(2);
    expect(store.getState().gsel).toBe("gt-1");
    expect(store.getState().groupItems["gt-1"].map((i) => i.id)).toEqual(["gt-1-old"]);
    expect(store.getState().groupPages["gt-1"].hasMoreAfter).toBe(true);
    expect(store.getState().scrollTarget).toMatchObject({ key: "group:gt-1", itemId: "gt-1-old", ready: true });
  });

  it("手机端跳到开启多话题助手的主对话消息时直接进对话页而非话题列表", async () => {
    vi.stubGlobal("window", {
      innerWidth: 390,
      screen: { width: 390 },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    });
    const { realApi } = await import("../src/api.ts");
    const store = await import("../src/store.ts");
    Object.assign(store.getState(), {
      assistants: [makeAssistant("planner", "规划", { topics: { enabledAt: "2026-01-01T00:00:00Z" } })],
      assistantTopics: [],
      groups: [],
    });
    vi.spyOn(realApi, "visibility").mockResolvedValue(undefined);
    vi.spyOn(realApi, "profile").mockResolvedValue({ assistant: store.getState().assistants[0]!, rules: [], routines: [], worklog: [] });
    vi.spyOn(realApi, "items").mockResolvedValue({ items: [msg("main-1")], hasMore: false, hasMoreAfter: false, jobs: [], approvals: [], drafts: [] });

    await store.jumpToHistory({ kind: "assistant", id: "planner" }, "main-1");
    expect(store.getState().mobile).toBe("chat");
    expect(store.getState().scrollTarget).toMatchObject({ key: "planner", itemId: "main-1", ready: true });
  });

  it("点当前对话未加载的引用走 around= 一次直达，前后翻页与回到最新正确拼接且不接收旧段上的实时推送", async () => {
    const { realApi } = await import("../src/api.ts");
    const store = await import("../src/store.ts");
    const ap: Approval = {
      id: "ap-1",
      assistantId: "hob",
      title: "确认继续？",
      options: [{ key: "A", label: "继续" }],
      status: "pending",
      source: "router",
      createdAt: "2026-01-01T00:00:00Z",
    };
    Object.assign(store.getState(), {
      assistants: [makeAssistant("hob", "Hob")],
      approvals: { "ap-1": ap },
      groups: [],
    });
    vi.spyOn(realApi, "visibility").mockResolvedValue(undefined);
    vi.spyOn(realApi, "profile").mockResolvedValue({ assistant: store.getState().assistants[0]!, rules: [], routines: [], worklog: [] });
    const itemsSpy = vi.spyOn(realApi, "items").mockImplementation(async (_id, query) => {
      if (!query) {
        return { items: [{ kind: "question", id: "q-1", at: "2026-01-01T00:00:00Z", approvalId: "ap-1" }, msg("latest")], hasMore: true, hasMoreAfter: false, jobs: [], approvals: [ap], drafts: [] };
      }
      if (query === "m-2") {
        return { items: [msg("m-1")], hasMore: false, hasMoreAfter: true, jobs: [], approvals: [], drafts: [] };
      }
      if (typeof query === "object" && query.around === "quoted-old") {
        return { items: [msg("m-2"), msg("quoted-old"), msg("m-4")], hasMore: true, hasMoreAfter: true, jobs: [], approvals: [], drafts: [] };
      }
      if (typeof query === "object" && query.around === "m-4") {
        return { items: [msg("quoted-old"), msg("m-4"), msg("m-5"), msg("latest")], hasMore: true, hasMoreAfter: false, jobs: [], approvals: [], drafts: [] };
      }
      return { items: [], hasMore: false, hasMoreAfter: false, jobs: [], approvals: [], drafts: [] };
    });

    await store.jumpToApproval("ap-1");
    expect(store.getState().scrollTarget).toMatchObject({ key: "hob", domId: "approval-ap-1", ready: true });
    expect(itemsSpy).toHaveBeenCalledTimes(1);

    // 命中已加载列表时不发请求
    await store.jumpToCurrentItem("latest");
    expect(itemsSpy).toHaveBeenCalledTimes(1);
    expect(store.getState().scrollTarget).toMatchObject({ key: "hob", itemId: "latest", ready: true });

    // 点未加载的旧引用：只发 1 次 around= 请求，不循环翻页
    await store.jumpToCurrentItem("quoted-old");
    expect(itemsSpy).toHaveBeenCalledTimes(2);
    expect(store.getState().items.hob.map((i) => i.id)).toEqual(["m-2", "quoted-old", "m-4"]);
    expect(store.getState().itemPages.hob).toMatchObject({ hasMore: true, hasMoreAfter: true });
    expect(store.getState().scrollTarget).toMatchObject({ key: "hob", itemId: "quoted-old", ready: true });

    // 处于不连续历史段时，实时流推送不混入旧窗口
    store.applyEvent({ type: "item", assistantId: "hob", item: msg("live-new") });
    expect(store.getState().items.hob.map((i) => i.id)).toEqual(["m-2", "quoted-old", "m-4"]);

    // 处于不连续历史段时点「回到最新」一次切回最新页，再重新跳回旧段测前后拼接
    await store.jumpToLatestItems("hob");
    expect(store.getState().items.hob.map((i) => i.id)).toEqual(["q-1", "latest"]);
    expect(store.getState().itemPages.hob.hasMoreAfter).toBe(false);
    expect(store.getState().scrollTarget).toBeNull();

    await store.jumpToCurrentItem("quoted-old");
    expect(store.getState().itemPages.hob.hasMoreAfter).toBe(true);

    // 往上翻接上更早的消息，且保留 hasMoreAfter=true
    await store.loadOlderItems("hob");
    expect(store.getState().items.hob.map((i) => i.id)).toEqual(["m-1", "m-2", "quoted-old", "m-4"]);
    expect(store.getState().itemPages.hob).toMatchObject({ hasMore: false, hasMoreAfter: true });

    // 往下翻接上更新的消息，直到底部恢复连续（hasMoreAfter=false）
    await store.loadNewerItems("hob");
    expect(store.getState().items.hob.map((i) => i.id)).toEqual(["m-1", "m-2", "quoted-old", "m-4", "m-5", "latest"]);
    expect(store.getState().itemPages.hob.hasMoreAfter).toBe(false);
  });

  it("群时间线支持前后翻页拼接与回到最新", async () => {
    const { realApi } = await import("../src/api.ts");
    const store = await import("../src/store.ts");
    Object.assign(store.getState(), {
      assistants: [makeAssistant("hob", "Hob")],
      groups: [makeGroup("g-1", "项目群")],
    });
    vi.spyOn(realApi, "visibility").mockResolvedValue(undefined);
    vi.spyOn(realApi, "groupItems").mockImplementation(async (_gid, query) => {
      if (!query) return { items: [gmsg("g-9"), gmsg("g-10")], hasMore: true, hasMoreAfter: false, jobs: [], approvals: [] };
      if (query === "g-4") return { items: [gmsg("g-3")], hasMore: true, hasMoreAfter: true, jobs: [], approvals: [] };
      if (typeof query === "object" && query.around === "g-5") return { items: [gmsg("g-4"), gmsg("g-5"), gmsg("g-6")], hasMore: true, hasMoreAfter: true, jobs: [], approvals: [] };
      if (typeof query === "object" && query.around === "g-6") return { items: [gmsg("g-5"), gmsg("g-6"), gmsg("g-7")], hasMore: true, hasMoreAfter: true, jobs: [], approvals: [] };
      return { items: [], hasMore: false, hasMoreAfter: false, jobs: [], approvals: [] };
    });

    await store.jumpToHistory({ kind: "group", id: "g-1" }, "g-5");
    expect(store.getState().groupItems["g-1"].map((i) => i.id)).toEqual(["g-4", "g-5", "g-6"]);
    expect(store.getState().groupPages["g-1"].hasMoreAfter).toBe(true);

    await store.loadOlderGroupItems("g-1");
    await store.loadNewerGroupItems("g-1");
    expect(store.getState().groupItems["g-1"].map((i) => i.id)).toEqual(["g-3", "g-4", "g-5", "g-6", "g-7"]);
    expect(store.getState().groupPages["g-1"].hasMoreAfter).toBe(true);

    await store.jumpToLatestGroupItems("g-1");
    expect(store.getState().groupItems["g-1"].map((i) => i.id)).toEqual(["g-9", "g-10"]);
    expect(store.getState().groupPages["g-1"].hasMoreAfter).toBe(false);
  });
});
