import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSummary, AssistantSummary, AssistantTopicSummary, GroupSummary } from "../../shared/types.ts";

// 端到端联合测真实 store.ts + history.ts：覆盖票 367 第 2 节每一行（手机/桌面、侧滑 popstate 与页面返回键）
const memory = new Map<string, string>();
const entries: { state: { hobDepth?: number } | null; url: string }[] = [{ state: { hobDepth: 0 }, url: "/" }];
let histIndex = 0;
let narrowWidth = true;
const popListeners = new Set<(event: { state: unknown }) => void>();
const frames: (() => void)[] = [];
let stopHistory: (() => void) | null = null;

const loc = {
  pathname: "/",
  search: "",
  hash: "",
  origin: "http://127.0.0.1",
};

function setLoc(url: string) {
  const hashIdx = url.indexOf("#");
  loc.hash = hashIdx >= 0 ? url.slice(hashIdx) : "";
}

const pop = () => {
  setLoc(entries[histIndex]!.url);
  for (const fn of popListeners) fn({ state: entries[histIndex]!.state });
};

const swipeBack = async () => {
  if (histIndex > 0) histIndex--;
  pop();
  await Promise.resolve();
  await Promise.resolve();
};

const browserForward = async () => {
  if (histIndex < entries.length - 1) histIndex++;
  pop();
  await Promise.resolve();
  await Promise.resolve();
};

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

const assistants: AssistantSummary[] = [
  { id: "hob", name: "Hob", duty: "主助手", sprite: "hob", primary: true, createdAt: "2026-01-01", unread: 0, busy: false },
  { id: "coin", name: "记账", duty: "记账", sprite: "coin", primary: false, createdAt: "2026-01-01", unread: 0, busy: false },
  { id: "planner", name: "旅行", duty: "多话题", sprite: "hob", primary: false, topics: true, createdAt: "2026-01-01", unread: 0, busy: false },
] as AssistantSummary[];

const assistantTopics: AssistantTopicSummary[] = [
  { id: "tp-move", assistantId: "planner", name: "搬家", createdAt: "2026-01-01", updatedAt: "2026-01-01", unread: 0, busy: false },
] as AssistantTopicSummary[];

const groups: GroupSummary[] = [
  { id: "g-home", name: "家里机器", purpose: "", ownerId: "hob", members: ["hob"], createdAt: "2026-01-01", unread: 0, busy: [] },
  { id: "g-nas", name: "备份", purpose: "", ownerId: "hob", members: ["hob"], parentId: "g-home", createdAt: "2026-01-01", unread: 0, busy: [] },
];

const sampleApps: AppSummary[] = [
  { id: "daka", name: "每日打卡", summary: "打卡", assistantId: "hob", status: "running", since: "2026-01-01T00:00:00Z", autostart: true, itemId: "item-daka" },
  { id: "stock", name: "库存盘点", summary: "盘点", assistantId: "hob", status: "running", since: "2026-01-01T00:00:00Z", autostart: true, web: { access: "private" }, unavailable: "端口未开放" },
  { id: "nas-panel", name: "状态板", summary: "群应用", assistantId: "hob", status: "running", since: "2026-01-01T00:00:00Z", autostart: true, place: { groupId: "g-home" }, itemId: "item-nas" },
  { id: "packlist", name: "打包清单", summary: "话题应用", assistantId: "planner", status: "running", since: "2026-01-01T00:00:00Z", autostart: true, place: { topicId: "tp-move" }, itemId: "item-pack" },
];

let store: typeof import("../src/store.ts");
let hist: typeof import("../src/history.ts");

beforeAll(async () => {
  vi.stubGlobal("location", loc);
  const win = {
    addEventListener: (name: string, fn: (event: { state: unknown }) => void) => { if (name === "popstate") popListeners.add(fn); },
    removeEventListener: (name: string, fn: (event: { state: unknown }) => void) => { if (name === "popstate") popListeners.delete(fn); },
    matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }),
  };
  Object.defineProperty(win, "innerWidth", { get: () => (narrowWidth ? 390 : 1440), configurable: true });
  Object.defineProperty(win, "screen", { get: () => ({ width: narrowWidth ? 390 : 1440 }), configurable: true });
  vi.stubGlobal("window", win);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => memory.get(k) ?? null,
    setItem: (k: string, v: string) => memory.set(k, v),
    removeItem: (k: string) => memory.delete(k),
  });
  vi.stubGlobal("requestAnimationFrame", (fn: () => void) => { frames.push(fn); return 0; });
  vi.stubGlobal("history", {
    get state() { return entries[histIndex]?.state; },
    get length() { return entries.length; },
    replaceState: (state: { hobDepth?: number } | null, _title: string, url: string) => {
      entries[histIndex] = { state, url };
      setLoc(url);
    },
    pushState: (state: { hobDepth?: number } | null, _title: string, url: string) => {
      entries.length = ++histIndex;
      entries.push({ state, url });
      setLoc(url);
    },
    go: (delta: number) => {
      histIndex = Math.max(0, Math.min(entries.length - 1, histIndex + delta));
      queueMicrotask(pop);
    },
  });
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const url = String(input);
    if (url.includes("/api/apps/") && url.endsWith("/log")) return new Response(JSON.stringify({ lines: [] }), { headers: { "content-type": "application/json" } });
    if (url.includes("/api/apps/") && url.endsWith("/stats")) return new Response(JSON.stringify({ today: { visits: 0, visitors: 0 }, days7: { visits: 0, visitors: 0 }, days30: { visits: 0, visitors: 0 }, requests30d: 0, errors30d: 0, restarts7d: 0, days: [] }), { headers: { "content-type": "application/json" } });
    if (url.endsWith("/api/apps")) return new Response(JSON.stringify({ apps: sampleApps }), { headers: { "content-type": "application/json" } });
    if (url.includes("/items")) return new Response(JSON.stringify({ items: [{ kind: "app", id: "item-daka", at: "2026-01-01T00:00:00Z", appId: "daka" }, { kind: "app", id: "item-nas", at: "2026-01-01T00:00:00Z", appId: "nas-panel" }, { kind: "app", id: "item-pack", at: "2026-01-01T00:00:00Z", appId: "packlist" }], hasMore: false, jobs: [], approvals: [], drafts: [], cards: [], delegations: [] }), { headers: { "content-type": "application/json" } });
    if (url.includes("/profile")) return new Response(JSON.stringify({ assistant: assistants[0], rules: [], worklog: [] }), { headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ ok: true, stars: [], posts: [] }), { headers: { "content-type": "application/json" } });
  }));

  store = await import("../src/store.ts");
  hist = await import("../src/history.ts");
});

async function resetMode(narrow: boolean) {
  stopHistory?.();
  stopHistory = null;
  narrowWidth = narrow;
  entries.length = 0;
  entries.push({ state: { hobDepth: 0 }, url: "/" });
  histIndex = 0;
  setLoc("/");
  store.goHome();
  Object.assign(store.getState(), {
    phase: "ready",
    assistants,
    assistantTopics,
    groups,
    apps: [...sampleApps],
    mtab: "home",
    appsFilter: null,
    items: {
      hob: [{ kind: "app", id: "item-daka", at: "2026-01-01T00:00:00Z", appId: "daka" }],
      "planner@tp-move": [{ kind: "app", id: "item-pack", at: "2026-01-01T00:00:00Z", appId: "packlist" }],
    },
    groupItems: {
      "g-home": [{ kind: "app", id: "item-nas", at: "2026-01-01T00:00:00Z", appId: "nas-panel" }],
      "g-nas": [{ kind: "app", id: "item-nas", at: "2026-01-01T00:00:00Z", appId: "nas-panel" }],
    },
  });
  stopHistory = hist.startHistory();
  await flush();
  await flush();
}

describe("应用页返回路径全覆盖（真实 store + history）", () => {
  beforeEach(async () => {
    await resetMode(true);
  });

  it("第 1 节四步复现：手机进对话→点应用卡→侧滑→再进别的助手不再串入应用页", async () => {
    await store.select("hob");
    await flush();
    expect(store.getState()).toMatchObject({ page: "main", mobile: "chat", sel: "hob" });
    expect(loc.hash).toBe("#/chat/hob");

    store.openApp("daka", true);
    await flush();
    expect(store.getState()).toMatchObject({ page: "apps", openAppId: "daka", appReturn: [], mobile: "chat", sel: "hob" });
    expect(loc.hash).toBe("#/apps/daka");
    expect(entries.map((e) => e.state?.hobDepth)).toEqual([0, 1, 2]);

    // 侧滑一次回到 hob 对话
    await swipeBack();
    expect(store.getState()).toMatchObject({ page: "main", openAppId: null, appReturn: null, mobile: "chat", sel: "hob" });
    expect(loc.hash).toBe("#/chat/hob");

    // 再侧滑回到列表
    await swipeBack();
    expect(store.getState()).toMatchObject({ page: "main", openAppId: null, mobile: "list" });

    // 再点进别的助手 coin：进入对话而非应用页
    await store.select("coin");
    await flush();
    expect(store.getState()).toMatchObject({ page: "main", openAppId: null, mobile: "chat", sel: "coin" });
    expect(loc.hash).toBe("#/chat/coin");
  });

  it("首页或侧栏 → 应用列表：手机和桌面退回进来前的页，返回键后再侧滑不多退", async () => {
    // 手机通过 openApps 进入列表
    store.openApps();
    await flush();
    expect(hist.layers(store.getState(), true)).toEqual(["apps"]);
    expect(loc.hash).toBe("#/apps");
    // 侧滑返回首页
    await swipeBack();
    expect(store.getState()).toMatchObject({ page: "main", mobile: "list", openAppId: null });
    expect(histIndex).toBe(0);

    // 用返回键 goHome() 退出后，历史同步退掉，不再留多余条目
    store.openApps();
    await flush();
    store.goHome();
    await flush();
    expect(histIndex).toBe(0);
    expect(store.getState().page).toBe("main");

    // 桌面从对话经侧栏进应用列表，浏览器后退回到原对话
    await resetMode(false);
    await store.select("hob");
    await flush();
    expect(loc.hash).toBe("#/chat/hob");
    store.openApps();
    await flush();
    expect(loc.hash).toBe("#/apps");
    await swipeBack();
    expect(store.getState()).toMatchObject({ page: "main", sel: "hob" });
    expect(loc.hash).toBe("#/chat/hob");
  });

  it("应用列表 → 打开应用：手机底部应用标签与独立列表均保留筛选和滚动位置", async () => {
    // 手机底部应用标签 -> 打开应用 -> 页面返回键 & 侧滑
    store.setMobileTab("apps");
    store.setAppsFilter("hob");
    store.setAppsListScroll(240);
    store.openApp("daka");
    await flush();
    expect(store.getState()).toMatchObject({ page: "apps", openAppId: "daka", appFromTab: true });
    expect(hist.layers(store.getState(), true)).toEqual(["app"]);

    // 页面返回键回到应用标签页，筛选与滚动不变，且不退多余历史
    store.closeApp();
    await flush();
    expect(store.getState()).toMatchObject({ page: "main", mtab: "apps", openAppId: null, appsFilter: "hob" });
    expect(store.getAppsListScroll()).toBe(240);
    expect(histIndex).toBe(0);

    // 再次从标签页打开并侧滑返回
    store.openApp("daka");
    await flush();
    await swipeBack();
    expect(store.getState()).toMatchObject({ page: "main", mtab: "apps", openAppId: null, appsFilter: "hob" });
    expect(store.getAppsListScroll()).toBe(240);

    // 桌面端：列表筛选+滚动 -> 打开应用 -> 后退 / 返回键 -> 列表筛选和滚动不变，前进可回来
    await resetMode(false);
    store.openApps();
    await flush();
    store.setAppsFilter("hob");
    store.setAppsListScroll(180);
    store.openApp("daka");
    await flush();
    expect(loc.hash).toBe("#/apps/daka");
    await swipeBack();
    expect(store.getState()).toMatchObject({ page: "apps", openAppId: null, appsFilter: "hob" });
    expect(store.getAppsListScroll()).toBe(180);
    expect(loc.hash).toBe("#/apps");
    await browserForward();
    expect(store.getState()).toMatchObject({ page: "apps", openAppId: "daka" });
    expect(loc.hash).toBe("#/apps/daka");
    store.closeApp();
    await flush();
    expect(store.getState()).toMatchObject({ page: "apps", openAppId: null, appsFilter: "hob" });
  });

  it("对话应用卡 / 右栏应用页签 / 话题 / 群：退回原会话且右栏照原样", async () => {
    // 单聊右栏应用页签（手机 sheet + panelStack）
    await store.select("hob");
    await flush();
    store.openSheet();
    store.openSidebarPage({ kind: "jobs" });
    await flush();
    const savedPanel = store.getState().panelStack;
    store.openApp("daka", true);
    await flush();
    expect(hist.layers(store.getState(), true)).toEqual(["chat", "sheet", "panelPage", "app"]);
    await swipeBack();
    expect(store.getState()).toMatchObject({ page: "main", sel: "hob", sheet: true, panelStack: savedPanel, openAppId: null });

    // 助手话题里的应用卡
    await resetMode(true);
    await store.openAssistantTopic("planner", "tp-move");
    await flush();
    store.openApp("packlist", true);
    await flush();
    expect(hist.layers(store.getState(), true)).toEqual(["topics", "chat", "app"]);
    store.closeApp();
    await flush();
    expect(store.getState()).toMatchObject({ page: "main", sel: "planner", tsel: "tp-move", mobile: "chat", openAppId: null });

    // 群综合和群话题里的应用卡
    await resetMode(true);
    await store.openGroupHome("g-home");
    await flush();
    store.openApp("nas-panel", true);
    await flush();
    expect(hist.layers(store.getState(), true)).toEqual(["topics", "chat", "app"]);
    await swipeBack();
    expect(store.getState()).toMatchObject({ page: "main", gsel: "g-home", mobile: "chat", openAppId: null });

    // 桌面端从右栏进应用再返回：右栏照原样
    await resetMode(false);
    await store.select("hob");
    await flush();
    store.openSidebarPage({ kind: "jobs" });
    const deskPanel = store.getState().panelStack;
    store.openApp("daka", true);
    await flush();
    store.closeApp();
    await flush();
    expect(store.getState()).toMatchObject({ page: "main", sel: "hob", panelStack: deskPanel, openAppId: null });
  });

  it("在对话里查看（showAppInChat）：跳到对应会话，再退回到上一层不卡死", async () => {
    // 手机从应用页跳进群对话，再侧滑依次退回话题列表和首页
    store.openApps();
    await flush();
    store.openApp("nas-panel");
    await flush();
    await store.showAppInChat(sampleApps[2]!);
    await flush();
    expect(store.getState()).toMatchObject({ page: "main", gsel: "g-home", mobile: "chat", openAppId: null, appReturn: null });
    await swipeBack();
    expect(store.getState()).toMatchObject({ page: "main", gsel: "g-home", mobile: "topics" });
    await swipeBack();
    expect(store.getState()).toMatchObject({ page: "main", gsel: null, mobile: "list" });

    // 桌面端浏览器后退回到打开的应用
    await resetMode(false);
    store.openApps();
    await flush();
    store.openApp("daka");
    await flush();
    await store.showAppInChat(sampleApps[0]!);
    await flush();
    expect(loc.hash).toBe("#/chat/hob");
    await swipeBack();
    expect(store.getState()).toMatchObject({ page: "apps", openAppId: "daka" });
    expect(loc.hash).toBe("#/apps/daka");
  });

  it("地址直接打开 #/apps/<id>：退回列表或首页，不退出 Hob 也不卡住", async () => {
    // 模拟手机直接从 #/apps/daka 启动
    stopHistory?.();
    entries.length = 0;
    entries.push({ state: { hobDepth: 0 }, url: "/#/apps/daka" });
    histIndex = 0;
    setLoc("/#/apps/daka");
    Object.assign(store.getState(), { page: "apps", openAppId: "daka", appReturn: null, appFromTab: false, sel: null, gsel: null, mobile: "list" });
    frames.length = 0;
    stopHistory = hist.startHistory();
    // booting 留一条首页在 index 0，两帧后压 #/apps/daka
    expect(entries[0]!.url).toBe("/");
    frames.shift()!();
    frames.shift()!();
    expect(entries.map((e) => e.state?.hobDepth)).toEqual([0, 2]);
    expect(entries[1]!.url).toBe("/#/apps/daka");

    // 侧滑直接回到首页（不退出 Hob）
    await swipeBack();
    expect(store.getState()).toMatchObject({ page: "main", openAppId: null, mobile: "list" });
    expect(histIndex).toBe(0);
    expect(loc.hash).toBe("");
  });

  it("应用页里的设置子页（openSettingsSection）：退回打开的应用，不掉进设置根列表", async () => {
    await store.select("hob");
    await flush();
    store.openApp("stock", true);
    await flush();
    store.openSettingsSection("apps");
    await flush();
    expect(store.getState()).toMatchObject({ page: "settings", section: "apps" });
    expect(hist.layers(store.getState(), true)).toEqual(["chat", "app", "section"]);

    // 侧滑退回打开的应用
    await swipeBack();
    expect(store.getState()).toMatchObject({ page: "apps", openAppId: "stock", section: null });
    // 用页面返回按钮也可退回应用
    store.openSettingsSection("apps");
    await flush();
    store.setSection(null);
    await flush();
    expect(store.getState()).toMatchObject({ page: "apps", openAppId: "stock", section: null });

    // 桌面端浏览器后退回到应用
    await resetMode(false);
    store.openApp("stock");
    await flush();
    store.openSettingsSection("apps");
    await flush();
    expect(loc.hash).toBe("#/settings/apps");
    await swipeBack();
    expect(store.getState()).toMatchObject({ page: "apps", openAppId: "stock" });
  });

  it("删除当前打开的应用：自动退到上一层，之后返回不出现已删应用也不多退少退", async () => {
    // 手机从对话进应用 -> 收到 app_removed（或 deleteApp）-> 直接回到对话，不再停在应用列表
    await store.select("hob");
    await flush();
    store.openApp("daka", true);
    await flush();
    store.applyEvent({ type: "app_removed", id: "daka" });
    await flush();
    expect(store.getState()).toMatchObject({ page: "main", sel: "hob", mobile: "chat", openAppId: null, appReturn: null });
    // 此时侧滑一次回列表，不多退也不卡住
    await swipeBack();
    expect(store.getState()).toMatchObject({ page: "main", mobile: "list" });

    // 桌面端从列表进应用 -> 删除 -> 退回列表；浏览器后退到已删应用地址时兜底回列表
    await resetMode(false);
    store.openApps();
    await flush();
    store.openApp("daka");
    await flush();
    await store.deleteApp("daka");
    await flush();
    expect(store.getState()).toMatchObject({ page: "apps", openAppId: null });
    expect(loc.hash).toBe("#/apps");
    store.applyRoute("#/apps/daka");
    await flush();
    expect(store.getState()).toMatchObject({ page: "apps", openAppId: null });
  });

  it("额外检查：动态页（feed）与收藏页（stars）返回及无残留", async () => {
    // 手机收藏页返回
    store.openStars();
    await flush();
    expect(hist.layers(store.getState(), true)).toEqual(["stars"]);
    await swipeBack();
    expect(store.getState()).toMatchObject({ page: "main", mobile: "list" });

    // 手机如果落到 page === "feed" 也能识别并侧滑退回
    store.openFeed();
    await flush();
    expect(store.getState()).toMatchObject({ page: "main", mtab: "feed" });
    expect(hist.layers({ ...store.getState(), page: "feed" }, true)).toEqual(["feed"]);

    // 桌面端 feed 前进/后退
    await resetMode(false);
    store.openFeed();
    await flush();
    expect(loc.hash).toBe("#/feed");
    store.openApps();
    await flush();
    expect(loc.hash).toBe("#/apps");
    await swipeBack();
    expect(store.getState().page).toBe("feed");
    expect(loc.hash).toBe("#/feed");
    await browserForward();
    expect(store.getState().page).toBe("apps");
    expect(loc.hash).toBe("#/apps");
  });

  it("票 370：动态页关注清单与助手信息关注子面板在手机和桌面端返回路径正确", async () => {
    // 手机：动态标签 -> 关注清单 -> 侧滑回到动态标签
    store.openFeed();
    await flush();
    expect(store.getState()).toMatchObject({ page: "main", mtab: "feed" });
    store.openFeedWatch();
    await flush();
    expect(store.getState()).toMatchObject({ page: "feed", mtab: "feed", feedWatchOpen: true, feedFromTab: true });
    expect(loc.hash).toBe("#/feed/watch");
    expect(hist.layers(store.getState(), true)).toEqual(["feedWatch"]);
    await swipeBack();
    expect(store.getState()).toMatchObject({ page: "main", mtab: "feed", feedWatchOpen: false, feedFromTab: false });
    expect(loc.hash).toBe("");

    // 手机：从助手信息打开关注子面板 -> 侧滑回到助手信息
    await store.select("hob");
    store.openSheet();
    await flush();
    store.openSidebarPage("watch");
    await flush();
    expect(store.getState().panelStack).toEqual([{ kind: "watch" }]);
    await swipeBack();
    expect(store.getState()).toMatchObject({ page: "main", sel: "hob", mobile: "chat", sheet: true, panelStack: [] });

    // 桌面：#/feed -> #/feed/watch 后退回 #/feed、前进回 #/feed/watch；#/chat/hob/watch 后退回 #/chat/hob
    await resetMode(false);
    store.openFeed();
    await flush();
    expect(loc.hash).toBe("#/feed");
    store.openFeedWatch();
    await flush();
    expect(loc.hash).toBe("#/feed/watch");
    await swipeBack();
    expect(store.getState()).toMatchObject({ page: "feed", feedWatchOpen: false });
    expect(loc.hash).toBe("#/feed");
    await browserForward();
    expect(store.getState()).toMatchObject({ page: "feed", feedWatchOpen: true });
    expect(loc.hash).toBe("#/feed/watch");

    await store.select("hob");
    await flush();
    store.openSidebarPage("watch");
    await flush();
    expect(loc.hash).toBe("#/chat/hob/watch");
    await swipeBack();
    expect(store.getState().panelStack).toEqual([]);
    expect(loc.hash).toBe("#/chat/hob");
  });
});
