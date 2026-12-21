import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantSummary, AssistantTopicSummary } from "../../shared/types.ts";

describe("助手多话题 store 状态机", () => {
  let innerWidth = 1440;

  beforeEach(() => {
    vi.resetModules();
    innerWidth = 1440;
    vi.stubGlobal("location", { search: "", hash: "" });
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
    vi.stubGlobal("window", {
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      get innerWidth() {
        return innerWidth;
      },
    });
    vi.stubGlobal("document", { visibilityState: "visible", hasFocus: () => true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function setupAssistants(): { primary: AssistantSummary; multi: AssistantSummary; single: AssistantSummary; topic: AssistantTopicSummary } {
    return {
      primary: {
        id: "hob",
        name: "Hob",
        duty: "主助手",
        sprite: "hob",
        primary: true,
        pinned: true,
        hidden: false,
        notify: true,
        createdAt: "2026-11-26T00:00:00Z",
        unread: 0,
        busy: false,
      },
      multi: {
        id: "planner",
        name: "日程统筹",
        duty: "搬家与预约",
        sprite: "page",
        primary: false,
        pinned: true,
        hidden: false,
        notify: true,
        topics: { enabledAt: "2026-11-26T00:00:00Z" },
        createdAt: "2026-11-26T00:00:00Z",
        unread: 1,
        busy: false,
      },
      single: {
        id: "bird",
        name: "简报",
        duty: "每日资讯",
        sprite: "mail",
        primary: false,
        pinned: false,
        hidden: false,
        notify: true,
        createdAt: "2026-11-26T00:00:00Z",
        unread: 0,
        busy: false,
      },
      topic: {
        id: "tp-move",
        assistantId: "planner",
        name: "搬家筹备",
        createdAt: "2026-11-26T01:00:00Z",
        createdBy: "user",
        unread: 2,
        busy: false,
      },
    };
  }

  it("多话题助手桌面 select 开二级页并打开主对话；单会话助手保持原样", async () => {
    const { realApi } = await import("../src/api.ts");
    const store = await import("../src/store.ts");
    const { primary, multi, single, topic } = setupAssistants();

    vi.spyOn(realApi, "items").mockResolvedValue({ items: [], approvals: [], jobs: [], drafts: [], hasMore: false });
    vi.spyOn(realApi, "profile").mockResolvedValue({ assistant: multi, rules: [], routines: [], worklog: [] });
    const markRead = vi.spyOn(realApi, "markRead").mockResolvedValue(undefined);

    Object.assign(store.getState(), { assistants: [primary, multi, single], assistantTopics: [topic] });

    await store.select("planner");
    expect(store.getState().sel).toBe("planner");
    expect(store.getState().tsel).toBeNull();
    expect(store.getState().sideHome).toBe(false);
    expect(store.getState().mobile).toBe("chat");
    expect(markRead).toHaveBeenCalledWith("planner");

    await store.select("bird");
    expect(store.getState().sel).toBe("bird");
    expect(store.getState().tsel).toBeNull();
    expect(store.getState().sideHome).toBe(true);
    expect(store.getState().mobile).toBe("chat");
  });

  it("窄屏下 select 多话题助手先进二级页列表，openAssistantMain 进主对话，leaveChat 回 topics", async () => {
    innerWidth = 390;
    const { realApi } = await import("../src/api.ts");
    const store = await import("../src/store.ts");
    const { primary, multi, single, topic } = setupAssistants();

    const loadItems = vi.spyOn(realApi, "items").mockResolvedValue({ items: [], approvals: [], jobs: [], drafts: [], hasMore: false });
    const loadProfile = vi.spyOn(realApi, "profile").mockResolvedValue({ assistant: multi, rules: [], routines: [], worklog: [] });
    const markRead = vi.spyOn(realApi, "markRead").mockResolvedValue(undefined);

    Object.assign(store.getState(), { assistants: [primary, multi, single], assistantTopics: [topic] });

    await store.select("planner");
    expect(store.getState().mobile).toBe("topics");
    expect(markRead).not.toHaveBeenCalled();
    expect(loadItems).not.toHaveBeenCalled();
    expect(loadProfile).not.toHaveBeenCalled();

    await store.openAssistantMain("planner");
    expect(store.getState().mobile).toBe("chat");
    expect(store.getState().tsel).toBeNull();
    expect(markRead).toHaveBeenCalledWith("planner");
    expect(loadItems).toHaveBeenCalledWith("planner", undefined);
    expect(loadProfile).toHaveBeenCalledWith("planner");

    store.leaveChat();
    expect(store.getState().mobile).toBe("topics");

    await store.select("bird");
    expect(store.getState().mobile).toBe("chat");
    store.leaveChat();
    expect(store.getState().mobile).toBe("list");
  });

  it("新话题空白页不预先创建；未发离开不留空话题；发消息时调用 POST 创建并切换进去", async () => {
    const { realApi } = await import("../src/api.ts");
    const store = await import("../src/store.ts");
    const { primary, multi } = setupAssistants();

    vi.spyOn(realApi, "items").mockResolvedValue({ items: [], approvals: [], jobs: [], drafts: [], hasMore: false });
    vi.spyOn(realApi, "profile").mockResolvedValue({ assistant: multi, rules: [], routines: [], worklog: [] });
    const createTopic = vi.spyOn(realApi, "createAssistantTopic").mockResolvedValue({
      topic: {
        id: "tp-created",
        assistantId: "planner",
        name: "下月出差",
        createdAt: "2026-11-26T02:00:00Z",
        createdBy: "user",
        unread: 0,
        busy: false,
      },
      item: {
        kind: "user",
        id: "u-1",
        at: "2026-11-26T02:00:00Z",
        text: "帮我订下周去上海的高铁票",
      },
    });

    Object.assign(store.getState(), { assistants: [primary, multi], assistantTopics: [] });

    store.openNewAssistantTopic("planner");
    expect(createTopic).not.toHaveBeenCalled();
    expect(store.getState().newTopic).toEqual({ title: "", cwd: "" });
    expect(store.pendingKeyOf(store.getState())).toBe("planner@new");

    // 没发就离开：不建话题、草稿态清空
    await store.openAssistantMain("planner");
    expect(createTopic).not.toHaveBeenCalled();
    expect(store.getState().newTopic).toBeNull();
    expect(store.getState().assistantTopics).toEqual([]);

    // 再次进入新话题，填标题与工作目录并发送第一句话
    store.openNewAssistantTopic("planner");
    store.setNewTopicTitle("下月出差");
    store.setNewTopicCwd("/workspace/trip");
    store.setText("帮我订下周去上海的高铁票");
    await store.send();

    expect(createTopic).toHaveBeenCalledWith("planner", {
      title: "下月出差",
      cwd: "/workspace/trip",
      text: "帮我订下周去上海的高铁票",
    });
    expect(store.getState().newTopic).toBeNull();
    expect(store.getState().tsel).toBe("tp-created");
    expect(store.getState().assistantTopics.map((t) => t.id)).toEqual(["tp-created"]);
    expect(store.getState().items["planner@tp-created"]?.map((i) => i.id)).toEqual(["u-1"]);
    expect(store.composerDraft(store.getState(), "planner@new").text).toBe("");
  });

  it("assistant_topic SSE 更新列表且正在看时自动已读；assistant_removed 一并清理该助手话题", async () => {
    const { realApi } = await import("../src/api.ts");
    const store = await import("../src/store.ts");
    const { primary, multi, single, topic } = setupAssistants();

    vi.spyOn(realApi, "assistantTopicItems").mockResolvedValue({ items: [], approvals: [], jobs: [], drafts: [], hasMore: false });
    vi.spyOn(realApi, "profile").mockResolvedValue({ assistant: multi, rules: [], routines: [], worklog: [] });
    const readTopic = vi.spyOn(realApi, "readAssistantTopic").mockResolvedValue(undefined);

    Object.assign(store.getState(), {
      assistants: [primary, multi, single],
      assistantTopics: [topic],
    });

    await store.openAssistantTopic("planner", "tp-move");
    expect(readTopic).toHaveBeenCalledWith("planner", "tp-move");

    store.applyEvent({
      type: "assistant_topic",
      topic: { ...topic, unread: 3, last: { at: "2026-11-26T03:00:00Z", text: "新消息" } },
    });
    expect(readTopic).toHaveBeenCalledTimes(2);
    expect(store.getState().assistantTopics.find((t) => t.id === "tp-move")?.unread).toBe(0);

    // 另一位助手的话题不受影响，被移除助手的话题全部清掉且回到主助手
    const otherTopic: AssistantTopicSummary = { ...topic, id: "tp-other", assistantId: "bird" };
    Object.assign(store.getState(), {
      assistantTopics: [store.getState().assistantTopics[0]!, otherTopic],
    });
    store.applyEvent({ type: "assistant_removed", id: "planner" });
    expect(store.getState().assistantTopics.map((t) => t.id)).toEqual(["tp-other"]);
    expect(store.getState().sel).toBe("hob");
    expect(store.getState().tsel).toBeNull();
    expect(store.getState().newTopic).toBeNull();
    expect(store.getState().sideHome).toBe(true);
  });

  it("enableAssistantTopics 开启多话题后更新助手与档案并进入二级页/主对话；失败返回真实错误", async () => {
    const { realApi } = await import("../src/api.ts");
    const store = await import("../src/store.ts");
    const { primary, single } = setupAssistants();
    const enabled = { ...single, topics: { enabledAt: "2026-11-26T04:00:00Z" } };

    vi.spyOn(realApi, "items").mockResolvedValue({ items: [], approvals: [], jobs: [], drafts: [], hasMore: false });
    const enableSpy = vi.spyOn(realApi, "enableAssistantTopics")
      .mockRejectedValueOnce(new Error("主助手暂不支持多话题"))
      .mockResolvedValueOnce(enabled);

    Object.assign(store.getState(), {
      assistants: [primary, single],
      profiles: {
        bird: {
          assistant: { ...single, instructions: "保留的提示词", dutyLong: "详细职责" },
          rules: [],
          routines: [],
          worklog: [],
        },
      },
      sel: "bird",
      sideHome: true,
      panelStack: [{ kind: "assistant" }],
    });

    const err = await store.enableAssistantTopics("bird");
    expect(err).toBe("主助手暂不支持多话题");
    expect(store.getState().assistants.find((a) => a.id === "bird")?.topics).toBeUndefined();

    const ok = await store.enableAssistantTopics("bird");
    expect(ok).toBeNull();
    expect(enableSpy).toHaveBeenCalledTimes(2);
    expect(store.getState().assistants.find((a) => a.id === "bird")?.topics).toEqual({ enabledAt: "2026-11-26T04:00:00Z" });
    expect(store.getState().profiles.bird?.assistant.topics).toEqual({ enabledAt: "2026-11-26T04:00:00Z" });
    expect(store.getState().profiles.bird?.assistant.instructions).toBe("保留的提示词");
    expect(store.getState().sideHome).toBe(false);
    expect(store.getState().tsel).toBeNull();
    expect(store.getState().panelStack).toEqual([]);
  });

  it("createDraft 把 topics 开关一并提交给服务端", async () => {
    const { realApi } = await import("../src/api.ts");
    const store = await import("../src/store.ts");
    const createDraftSpy = vi.spyOn(realApi, "createDraft").mockResolvedValue(undefined);

    await store.createDraft("d-1", { topics: true });
    expect(createDraftSpy).toHaveBeenCalledWith("d-1", { topics: true });
  });

  it("话题已读保留并合并 readAt，防旧事件回滚；unread 为 0 但存在未看结束任务时打开会话也推进 readAt", async () => {
    const { realApi } = await import("../src/api.ts");
    const store = await import("../src/store.ts");
    const { primary, multi, single, topic } = setupAssistants();

    vi.spyOn(realApi, "items").mockResolvedValue({ items: [], approvals: [], jobs: [], drafts: [], hasMore: false });
    vi.spyOn(realApi, "assistantTopicItems").mockResolvedValue({ items: [], approvals: [], jobs: [], drafts: [], hasMore: false });
    vi.spyOn(realApi, "profile").mockResolvedValue({ assistant: multi, rules: [], routines: [], worklog: [] });
    const markRead = vi.spyOn(realApi, "markRead").mockResolvedValue(undefined);
    const readTopic = vi.spyOn(realApi, "readAssistantTopic").mockResolvedValue(undefined);

    const oldTopic: AssistantTopicSummary = {
      ...topic,
      unread: 2,
      readAt: "2026-11-26T01:00:00.000Z",
      last: { at: "2026-11-26T02:00:00.000Z", text: "受阻消息" },
    };
    const otherTopic: AssistantTopicSummary = {
      ...topic,
      id: "tp-other",
      name: "另一话题",
      unread: 0,
      readAt: "2026-11-26T01:00:00.000Z",
    };

    Object.assign(store.getState(), {
      assistants: [primary, { ...multi, unread: 0, readAt: "2026-11-26T01:00:00.000Z" }, single],
      assistantTopics: [oldTopic, otherTopic],
      jobs: {
        "t-topic": {
          id: "t-topic",
          assistantId: "planner",
          topicId: "tp-other",
          title: "话题受阻任务",
          instruction: "",
          status: "stuck",
          createdAt: "2026-11-26T01:10:00.000Z",
          endedAt: "2026-11-26T01:20:00.000Z",
          stats: { reads: 0, commands: 0, edits: 0 },
          activity: [],
        },
        "t-group": {
          id: "t-group",
          assistantId: "planner",
          groupId: "g-1",
          title: "群受阻任务",
          instruction: "",
          status: "stuck",
          createdAt: "2026-11-26T01:10:00.000Z",
          endedAt: "2026-11-26T01:25:00.000Z",
          stats: { reads: 0, commands: 0, edits: 0 },
          activity: [],
        },
      },
      delegations: {},
    });

    // 1. 打开有未读的话题：乐观更新 unread=0 与 readAt
    await store.openAssistantTopic("planner", "tp-move");
    const readTopicState = store.getState().assistantTopics.find((t) => t.id === "tp-move")!;
    expect(readTopicState.unread).toBe(0);
    expect(readTopicState.readAt).toBeTruthy();
    expect(readTopicState.readAt! > oldTopic.readAt!).toBe(true);
    expect(readTopic).toHaveBeenCalledWith("planner", "tp-move");

    // 切走后收到旧的 assistant_topic SSE：不恢复未读，也不倒退 readAt
    store.goHome();
    store.applyEvent({ type: "assistant_topic", topic: oldTopic });
    const afterStale = store.getState().assistantTopics.find((t) => t.id === "tp-move")!;
    expect(afterStale.unread).toBe(0);
    expect(afterStale.readAt).toBe(readTopicState.readAt);

    // 收到晚于 readAt 的新消息：正常亮未读，且保留最新 readAt
    const newerAt = new Date(Date.now() + 5000).toISOString();
    store.applyEvent({
      type: "assistant_topic",
      topic: { ...oldTopic, unread: 1, readAt: oldTopic.readAt, last: { at: newerAt, text: "新回复" } },
    });
    const afterNewer = store.getState().assistantTopics.find((t) => t.id === "tp-move")!;
    expect(afterNewer.unread).toBe(1);
    expect(afterNewer.readAt).toBe(readTopicState.readAt);

    // 2. 打开 unread === 0 但有未看结束任务的话题 -> 仍调用已读推进 readAt
    await store.openAssistantTopic("planner", "tp-other");
    expect(readTopic).toHaveBeenCalledWith("planner", "tp-other");
    const otherAfter = store.getState().assistantTopics.find((t) => t.id === "tp-other")!;
    expect(otherAfter.readAt! > "2026-11-26T01:20:00.000Z").toBe(true);

    // 3. 主对话 unread === 0 且只有群任务和其他话题任务 -> 不误标主对话已读
    await store.select("planner");
    expect(markRead).not.toHaveBeenCalled();

    // 4. 主对话新增一个主对话内的未看结束任务 -> 再次打开主对话推进主对话 readAt
    store.getState().jobs["t-main"] = {
      id: "t-main",
      assistantId: "planner",
      title: "主对话受阻任务",
      instruction: "",
      status: "failed",
      createdAt: "2026-11-26T01:10:00.000Z",
      endedAt: "2026-11-26T01:30:00.000Z",
      stats: { reads: 0, commands: 0, edits: 0 },
      activity: [],
    };
    await store.select("planner");
    expect(markRead).toHaveBeenCalledWith("planner");
    expect(store.getState().assistants.find((a) => a.id === "planner")!.readAt! > "2026-11-26T01:30:00.000Z").toBe(true);
  });

  it("重连补拉（mergeAssistantTopicSummaries）与切回前台（onVisibilityReturn）保留最新 readAt 并推进未看结束任务", async () => {
    const docListeners = new Map<string, (() => void)[]>();
    let docVisible = true;
    const computedStyle = { backgroundColor: "#ffffff", getPropertyValue: () => "" };
    vi.stubGlobal("window", {
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      innerWidth: 1440,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      getComputedStyle: () => computedStyle,
    });
    vi.stubGlobal("getComputedStyle", () => computedStyle);
    vi.stubGlobal("document", {
      get visibilityState() {
        return docVisible ? "visible" : "hidden";
      },
      hasFocus: () => docVisible,
      addEventListener: (type: string, fn: () => void) => {
        const list = docListeners.get(type) ?? [];
        list.push(fn);
        docListeners.set(type, list);
      },
      documentElement: {
        classList: { toggle: () => undefined, contains: () => false },
        style: { setProperty: () => undefined, getPropertyValue: () => "", removeProperty: () => "" },
        getAttribute: () => null,
        setAttribute: () => undefined,
        removeAttribute: () => undefined,
      },
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
    });

    const { realApi } = await import("../src/api.ts");
    const store = await import("../src/store.ts");
    const { primary, multi, topic } = setupAssistants();
    const staleTopic: AssistantTopicSummary = {
      ...topic,
      unread: 2,
      readAt: "2026-11-26T01:00:00.000Z",
      last: { at: "2026-11-26T02:00:00.000Z", text: "旧消息" },
    };
    let onReconnect: (() => void) | undefined;

    vi.spyOn(realApi, "me").mockResolvedValue({ authenticated: true });
    vi.spyOn(realApi, "bootstrap").mockResolvedValue({
      assistants: [primary, { ...multi, unread: 0 }],
      assistantTopics: [staleTopic],
      groups: [],
      jobs: [],
      routines: [],
      approvals: [],
      delegations: [],
      settings: { revision: 1, settings: { general: { theme: "light", locale: "zh-CN" } } },
    } as never);
    vi.spyOn(realApi, "groups").mockResolvedValue([]);
    vi.spyOn(realApi, "items").mockResolvedValue({ items: [], approvals: [], jobs: [], drafts: [], hasMore: false });
    vi.spyOn(realApi, "assistantTopicItems").mockResolvedValue({ items: [], approvals: [], jobs: [], drafts: [], hasMore: false });
    vi.spyOn(realApi, "profile").mockResolvedValue({ assistant: multi, rules: [], routines: [], worklog: [] });
    vi.spyOn(realApi, "visibility").mockResolvedValue(undefined);
    vi.spyOn(realApi, "events").mockImplementation((h) => {
      onReconnect = h.onReconnect;
      return () => undefined;
    });
    const readTopic = vi.spyOn(realApi, "readAssistantTopic").mockResolvedValue(undefined);

    await store.start();
    await store.openAssistantTopic("planner", "tp-move");
    const localReadAt = store.getState().assistantTopics.find((t) => t.id === "tp-move")!.readAt!;
    expect(localReadAt > staleTopic.readAt!).toBe(true);
    expect(readTopic).toHaveBeenCalledTimes(1);

    // 切走后重连补拉返回旧的 bootstrap 摘要 -> 保留更新的 localReadAt 且旧消息不恢复未读
    store.goHome();
    onReconnect!();
    await vi.waitFor(() => expect(realApi.bootstrap).toHaveBeenCalledTimes(2));
    const afterReconnect = store.getState().assistantTopics.find((t) => t.id === "tp-move")!;
    expect(afterReconnect.unread).toBe(0);
    expect(afterReconnect.readAt).toBe(localReadAt);

    // 重新打开话题（此时 unread===0 且无未看任务 -> 不多调已读）
    await store.openAssistantTopic("planner", "tp-move");
    expect(readTopic).toHaveBeenCalledTimes(1);

    // 切到后台期间该话题里一个任务结束成 stuck（晚于原 readAt），且未读仍为 0；切回前台时推进 readAt
    docVisible = false;
    const prevRead = new Date(Date.now() - 5000).toISOString();
    const endedLater = new Date(Date.now() - 1000).toISOString();
    store.getState().assistantTopics = store.getState().assistantTopics.map((t) =>
      t.id === "tp-move" ? { ...t, readAt: prevRead, unread: 0 } : t,
    );
    store.applyEvent({
      type: "job",
      job: {
        id: "t-return-stuck",
        assistantId: "planner",
        topicId: "tp-move",
        title: "后台核对",
        instruction: "",
        status: "stuck",
        createdAt: prevRead,
        endedAt: endedLater,
        stats: { reads: 0, commands: 0, edits: 0 },
        activity: [],
      },
    });
    docVisible = true;
    for (const fn of docListeners.get("visibilitychange") ?? []) fn();
    expect(readTopic).toHaveBeenCalledTimes(2);
    expect(readTopic).toHaveBeenLastCalledWith("planner", "tp-move");
    expect(store.getState().assistantTopics.find((t) => t.id === "tp-move")!.readAt! >= endedLater).toBe(true);
  });
});
