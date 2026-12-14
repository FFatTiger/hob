import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../../shared/i18n.ts";
import type { AssistantSummary, ModelSettings } from "../../shared/types.ts";
import "../src/i18n/en/index.ts";

const sendSpy = vi.hoisted(() => vi.fn(async () => ({ ok: true })));
const fixture = vi.hoisted(() => ({
  assistants: [] as AssistantSummary[],
  models: {
    roster: [{ ref: "demo/chat", note: "" }],
    conversation: { ref: "demo/chat", thinking: "low" as const },
    work: { ref: "demo/work", thinking: "high" as const },
  } as ModelSettings,
}));

vi.mock("../src/api.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/api.ts")>();
  return {
    ...original,
    realApi: {
      ...original.realApi,
      me: async () => ({}),
      bootstrap: async () => ({
        assistants: fixture.assistants,
        assistantTopics: [
          { id: "tp-main", assistantId: "hob", name: "周末安排", createdAt: "2026-01-01T00:00:00.000Z", createdBy: "user", unread: 0, busy: false },
        ],
        jobs: [],
        routines: [],
        approvals: [],
        settings: {
          revision: 1,
          settings: {
            general: { theme: "light", locale: "zh-CN", timezone: "UTC", proxy: "", noProxy: "", aboutYou: { name: "", language: "", notes: "" } },
            providers: [],
            models: fixture.models,
            image: { source: "off" },
            search: [],
            work: { maxJobs: 2, jobStallMinutes: 15, routerStallMinutes: 6 },
            push: { email: "" },
          },
        },
      }),
      groups: async () => [{ id: "g-1", name: "家庭群", ownerId: "hob", members: ["hob"], unread: 0, busy: [] }],
      projects: async () => [],
      items: async () => ({ items: [], hasMore: false, jobs: [], approvals: [] }),
      groupItems: async () => ({ items: [], hasMore: false, jobs: [], approvals: [] }),
      assistantTopicItems: async () => ({ items: [], hasMore: false, jobs: [], approvals: [] }),
      profile: async () => ({ assistant: fixture.assistants[0], rules: [] }),
      send: sendSpy,
      visibility: async () => undefined,
      events: () => () => undefined,
    },
  };
});

vi.mock("../src/theme.ts", () => ({
  resolveTheme: () => ({ dark: false }),
  updateStatusColor: () => undefined,
  updateManifest: () => undefined,
  isNarrow: () => window.innerWidth < 768,
}));

let store: typeof import("../src/store.ts");
let SettingsPage: typeof import("../src/components/Settings.tsx").SettingsPage;

const primaryPlain: AssistantSummary = {
  id: "hob",
  name: "Hob",
  duty: "主助手",
  sprite: "hob",
  primary: true,
  pinned: true,
  hidden: false,
  notify: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  unread: 0,
  busy: false,
};

const configuredModels: ModelSettings = {
  roster: [{ ref: "demo/chat", note: "" }],
  conversation: { ref: "demo/chat", thinking: "low" },
  work: { ref: "demo/work", thinking: "high" },
};

const emptyModels: ModelSettings = {
  roster: [],
  conversation: { ref: "", thinking: "low" },
  work: { ref: "", thinking: "high" },
};

function setAssistants(assistants: AssistantSummary[]) {
  fixture.assistants = assistants;
  store.getState().assistants = assistants;
}

function setModels(models: ModelSettings) {
  fixture.models = models;
  store.applyEvent({
    type: "settings",
    settings: {
      ...store.getState().settings,
      settings: {
        ...store.getState().settings.settings,
        models,
      },
    },
  });
}

beforeAll(async () => {
  vi.stubGlobal("location", { search: "", hash: "" });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
  vi.stubGlobal("navigator", { languages: ["zh-CN"], language: "zh-CN" });
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { cb(0); return 1; });
  vi.stubGlobal("window", {
    matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }),
    innerWidth: 1440,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
  vi.stubGlobal("document", {
    visibilityState: "visible",
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    getElementById: () => null,
    documentElement: { classList: { toggle: () => undefined }, style: {} },
  });
  fixture.assistants = [{ ...primaryPlain }];
  fixture.models = structuredClone(configuredModels);
  store = await import("../src/store.ts");
  ({ SettingsPage } = await import("../src/components/Settings.tsx"));
  await store.start();
});

beforeEach(() => {
  vi.clearAllMocks();
  setLocale("zh-CN");
  window.innerWidth = 1440;
  setAssistants([{ ...primaryPlain }]);
  setModels(structuredClone(configuredModels));
});

afterEach(() => {
  setLocale("zh-CN");
});

describe("设置页引导主助手代调：渲染显隐、位置与动态文案", () => {
  it("未配置对话模型时桌面和手机均隐藏引导横幅", () => {
    setModels(structuredClone(emptyModels));
    store.openSettingsSection("search");

    const desktopHtml = renderToStaticMarkup(createElement(SettingsPage, { narrow: false, leaving: false }));
    expect(desktopHtml).not.toContain("setmain-ask");
    expect(desktopHtml).not.toContain("去对话调整");

    store.setSection(null);
    const mobileHtml = renderToStaticMarkup(createElement(SettingsPage, { narrow: true, leaving: false }));
    expect(mobileHtml).not.toContain("set-mask-banner");
    expect(mobileHtml).not.toContain("去调整");
  });

  it("无主助手时隐藏引导横幅", () => {
    setAssistants([{ ...primaryPlain, id: "writer", name: "写作", primary: false }]);
    store.openSettingsSection("general");

    const desktopHtml = renderToStaticMarkup(createElement(SettingsPage, { narrow: false, leaving: false }));
    expect(desktopHtml).not.toContain("setmain-ask");
  });

  it("桌面在右侧主画布顶部按分区动态展示，只读分区与子页合理降级；手机一级列表置顶于搜索框上方，进入子分区不渲染", () => {
    store.openSettingsSection("search");
    const desktopHtml = renderToStaticMarkup(createElement(SettingsPage, { narrow: false, leaving: false }));
    expect(desktopHtml).toContain("setmain-ask");
    expect(desktopHtml).toContain("让 Hob 帮你调整「联网搜索」");
    expect(desktopHtml).toContain("直接说明想要的效果，免去逐项翻找");
    expect(desktopHtml).toContain("去对话调整");
    expect(desktopHtml.indexOf("setmain-ask")).toBeGreaterThan(desktopHtml.indexOf("class=\"setmain\""));
    expect(desktopHtml.indexOf("setmain-ask")).toBeLessThan(desktopHtml.indexOf("class=\"setintro\""));

    // 可调分区（webhooks）也带当前分区名
    store.openSettingsSection("webhooks");
    const webhooksHtml = renderToStaticMarkup(createElement(SettingsPage, { narrow: false, leaving: false }));
    expect(webhooksHtml).toContain("让 Hob 帮你调整「Webhook」");

    // 只读分区（about / apps）用通用文案
    store.openSettingsSection("about");
    const aboutHtml = renderToStaticMarkup(createElement(SettingsPage, { narrow: false, leaving: false }));
    expect(aboutHtml).toContain("让 Hob 帮你调整设置");
    expect(aboutHtml).not.toContain("让 Hob 帮你调整「关于」");

    store.openSettingsSection("apps");
    const appsHtml = renderToStaticMarkup(createElement(SettingsPage, { narrow: false, leaving: false }));
    expect(appsHtml).toContain("让 Hob 帮你调整设置");
    expect(appsHtml).not.toContain("让 Hob 帮你调整「应用」");

    // 桌面子页不显示顶栏横幅
    store.openSettingsSection("providers");
    store.openSub({ kind: "addProvider", title: "添加服务商" });
    const subHtml = renderToStaticMarkup(createElement(SettingsPage, { narrow: false, leaving: false }));
    expect(subHtml).not.toContain("setmain-ask");

    // 手机一级列表置顶在搜索框上方
    store.openSettings();
    const mobileRootHtml = renderToStaticMarkup(createElement(SettingsPage, { narrow: true, leaving: false }));
    expect(mobileRootHtml).toContain("set-mask-banner");
    expect(mobileRootHtml).toContain("让 Hob 调整设置");
    expect(mobileRootHtml).toContain("直接说明要改的内容");
    expect(mobileRootHtml).toContain("去调整");
    expect(mobileRootHtml.indexOf("set-mask-banner")).toBeLessThan(mobileRootHtml.indexOf("set-msearch"));

    // 手机进入子分区不渲染横幅
    store.openSettingsSection("search");
    const mobileSectionHtml = renderToStaticMarkup(createElement(SettingsPage, { narrow: true, leaving: false }));
    expect(mobileSectionHtml).not.toContain("setmain-ask");
    expect(mobileSectionHtml).not.toContain("set-mask-banner");

    // 主助手改中文名与英文切换
    setAssistants([{ ...primaryPlain, name: "管家" }]);
    store.openSettingsSection("search");
    const renamedHtml = renderToStaticMarkup(createElement(SettingsPage, { narrow: false, leaving: false }));
    expect(renamedHtml).toContain("让管家帮你调整「联网搜索」");

    setLocale("en");
    const enHtml = renderToStaticMarkup(createElement(SettingsPage, { narrow: false, leaving: false }));
    expect(enHtml).toContain("Ask 管家 to adjust “Web search”");
    expect(enHtml).toContain("Adjust in chat");
  });
});

describe("设置页引导主助手代调：跳转状态、草稿预填与窄屏多话题直达", () => {
  it("从可调分区、webhooks、只读分区和搜索词跳转均清理设置状态并预填对应引导语且不自动发送", () => {
    store.openSettingsSection("search");
    store.openSub({ kind: "addProvider", title: "添加服务商" });
    store.askPrimaryToAdjustSettings({ section: "search" });

    const s = store.getState();
    expect(s.page).toBe("main");
    expect(s.sel).toBe("hob");
    expect(s.gsel).toBeNull();
    expect(s.tsel).toBeNull();
    expect(s.section).toBeNull();
    expect(s.sub).toBeNull();
    expect(s.settingsAnchor).toBeNull();
    expect(s.settingsReturn).toBeNull();
    expect(s.settingsOrigin).toBeNull();
    expect(s.panelStack).toEqual([]);
    expect(store.composerDraft(s).text).toBe("帮我调整「联网搜索」里的设置：");
    expect(s.focusComposerNonce).toBe(s.nonce);
    expect(s.nonce).toBeGreaterThan(0);
    expect(sendSpy).not.toHaveBeenCalled();

    store.openSettingsSection("webhooks");
    store.askPrimaryToAdjustSettings({ section: "webhooks" });
    expect(store.composerDraft(store.getState()).text).toBe("帮我调整「Webhook」里的设置：");

    store.openSettingsSection("apps");
    store.askPrimaryToAdjustSettings({ section: "apps" });
    expect(store.composerDraft(store.getState()).text).toBe("帮我调整 Hob 的设置：");

    store.openSettingsSection("about");
    store.askPrimaryToAdjustSettings({ section: "about" });
    expect(store.composerDraft(store.getState()).text).toBe("帮我调整 Hob 的设置：");

    store.openSettingsSection("models");
    store.askPrimaryToAdjustSettings({ section: "models", query: "  代理白名单  " });
    expect(store.composerDraft(store.getState()).text).toBe("帮我找一下和「代理白名单」相关的设置，并按我的需要调整：");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("窄屏且主助手开启多话题时，点击引导也直接进入一对一主对话聊天页而非话题列表", async () => {
    window.innerWidth = 390;
    setAssistants([{ ...primaryPlain, topics: { enabledAt: "2026-01-01T00:00:00.000Z" } }]);
    await store.openAssistantTopic("hob", "tp-main");
    expect(store.getState().tsel).toBe("tp-main");
    store.openSettings();

    store.askPrimaryToAdjustSettings({ section: null });
    const s = store.getState();
    expect(s.page).toBe("main");
    expect(s.sel).toBe("hob");
    expect(s.gsel).toBeNull();
    expect(s.tsel).toBeNull();
    expect(s.mobile).toBe("chat");
    expect(s.sheet).toBe(false);
    expect(store.composerDraft(s).text).toBe("帮我调整 Hob 的设置：");
    expect(s.focusComposerNonce).toBe(s.nonce);

    await store.select("hob");
    expect(store.getState().focusComposerNonce).toBe(0);
  });

  it("无主助手时调用 askPrimaryToAdjustSettings 保持原页面不变", () => {
    setAssistants([{ ...primaryPlain, id: "writer", name: "写作", primary: false }]);
    store.openSettingsSection("general");
    store.askPrimaryToAdjustSettings({ section: "general" });
    expect(store.getState().page).toBe("settings");
    expect(store.getState().section).toBe("general");
  });
});
