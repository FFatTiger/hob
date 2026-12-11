import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  phase: "ready", page: "main", mobile: "chat", sel: "hob", sheet: false,
  hasAssistantReply: false,
  assistants: [], panelStack: [] as Array<{ kind: string; id?: string; path?: string; full?: boolean }>,
  livePages: {}, collapsed: true, nowWide: false,
  settings: { revision: 1, settings: { general: { avatarSeries: "flame" } } },
  notice: null as string | null, updateReady: false, offline: null,
  knowledge: { category: "all", q: "", kind: "", assistantId: "", entries: [{ id: "k-1", name: "测试文档.md", kind: "markdown", path: "/mock/test.md", size: 100, updatedAt: "2026-01-01T00:00:00Z", collections: [] }], collections: [], loading: false, hasMore: false, error: null },
}));
vi.mock("./store.ts", () => ({
  panelLogin: () => null, setSideCrowded: vi.fn(), finishLoginDesktop: vi.fn(), closeLoginDesktop: vi.fn(),
  loadDesktopWidth: () => undefined,
  saveDesktopWidth: vi.fn(),
  loadSideWidth: () => undefined,
  saveSideWidth: vi.fn(),
  useApp: () => state,
  useAppSelect: <T,>(fn: (s: typeof state) => T) => fn(state),
  shallow: Object.is,
  backPanel: () => { state.panelStack.pop(); }, closePanelPages: vi.fn(), closeSheet: vi.fn(), collapsePanel: vi.fn(),
  fileUrl: (path: string) => path,
  photoUrl: (path: string) => path,
  fetchFileMeta: vi.fn(), setNotice: vi.fn(), togglePreviewFull: vi.fn(),
  clearNotice: vi.fn(), start: vi.fn(), tick: vi.fn(), openKnowledge: vi.fn(), closeKnowledge: vi.fn(), jumpToItem: vi.fn(), loadKnowledge: vi.fn(), openFilePreview: vi.fn(), openJob: vi.fn(), setKnowledgeFilter: vi.fn(),
}));
vi.mock("./components/Sidebar.tsx", () => ({ Sidebar: () => <aside className="side" />, Rail: () => <nav className="rail" /> }));
vi.mock("./components/Chat.tsx", () => ({ Chat: () => <main className="chat"><input defaultValue="草稿" /></main>, ChatPage: () => null }));
vi.mock("./components/CommandPalette.tsx", () => ({ CommandPalette: () => null }));
vi.mock("./components/Panel.tsx", () => ({ Panel: () => <div>右栏</div> }));
vi.mock("./components/JobDetail.tsx", () => ({ JobOverlay: () => <div className="jd-embedded">任务详情</div> }));
vi.mock("./components/AssistantMenu.tsx", () => ({ AssistantMenu: () => null }));
vi.mock("./components/Login.tsx", () => ({ Login: () => null }));
vi.mock("./components/Mobile.tsx", () => ({ MobileRoot: () => null, Sheet: () => null }));
vi.mock("./components/Settings.tsx", () => ({ SettingsPage: () => null }));
vi.mock("./components/Markdown.tsx", () => ({ Markdown: () => null }));
vi.mock("./pwa.ts", () => ({ applyUpdate: vi.fn() }));
vi.mock("./theme.ts", () => ({ updateStatusColor: vi.fn(), updateManifest: vi.fn(), isNarrow: () => window.innerWidth < 768 }));

import { App } from "./App.tsx";
import { backPanel } from "./store.ts";

describe("桌面文件预览", () => {
  beforeEach(() => {
    vi.stubGlobal("window", { innerWidth: 1440 });
    state.page = "main";
    state.notice = null;
    state.updateReady = false;
    state.panelStack = [{ kind: "file", path: "/mock/page.html", full: false }];
  });

  it("右栏收起时也展开成侧边栏，把对话区挤窄；全宽保留聊天组件", () => {
    let html = renderToStaticMarkup(<App />);
    expect(html).toContain('class="panelwrap wide page"');
    expect(html).toContain('<div class="panel-layer wide"><div class="fp-embedded">');
    expect(html).not.toContain("fpwrap");
    state.panelStack[0]!.full = true;
    html = renderToStaticMarkup(<App />);
    expect(html).toContain('class="app preview-full"');
    expect(html).toContain('class="panelwrap full"');
    expect(html).toContain('value="草稿"');
  });

  it("中等宽度（768、820）打开宽页时盖在对话上，右栏保持原态；900 及以上照旧并排挤对话", () => {
    for (const vw of [768, 820]) {
      vi.stubGlobal("window", { innerWidth: vw, innerHeight: 1024 });
      state.collapsed = true;
      state.panelStack = [{ kind: "job", id: "t-1" }];
      const html = renderToStaticMarkup(<App />);
      expect(html).toContain('class="panelwrap off"');
      expect(html).toContain('class="panel-layer wide overlay"');
    }

    for (const vw of [900, 1024]) {
      vi.stubGlobal("window", { innerWidth: vw, innerHeight: 768 });
      state.panelStack = [{ kind: "job", id: "t-1" }];
      const html = renderToStaticMarkup(<App />);
      expect(html).toContain('class="panelwrap wide page"');
      expect(html).not.toContain('panel-layer wide overlay');
    }
  });

  it("知识库盖在主界面上且预览嵌入知识库页，主界面保活并设为 inert", () => {
    state.page = "knowledge";
    state.panelStack = [];
    let html = renderToStaticMarkup(<App />);
    expect(html).toContain("助手产出");
    expect(html).toContain("对话上传");
    expect(html).toContain("测试文档.md");
    expect(html).toContain('<div class="sidestack" inert="" aria-hidden="true">');
    expect(html).toContain('<div class="panelwrap off" inert="" aria-hidden="true">');
    expect(html).toContain("返回 Hob");
    expect(html).toContain('class="setnav"');
    state.panelStack = [{ kind: "file", path: "/mock/page.html", full: false }];
    html = renderToStaticMarkup(<App />);
    expect(html).toContain('class="knowledge-preview"><div class="fp-embedded"');
    expect(html).not.toContain('<div class="panel-layer');
  });

  it("收起根页时仍可打开任务", () => {
    state.panelStack = [];
    expect(renderToStaticMarkup(<App />)).toContain('class="panelwrap off"');
    state.panelStack = [{ kind: "job", id: "t-1" }];
    expect(renderToStaticMarkup(<App />)).toContain("任务详情");
  });

  it("预览盖在任务详情上，下面那页照常显示；关掉预览露出详情", () => {
    state.panelStack.unshift({ kind: "job", id: "t-1" });
    let html = renderToStaticMarkup(<App />);
    expect(html).toContain('<div>右栏</div><div class="panel-layer wide"><div class="jd-embedded">任务详情</div></div><div class="panel-layer wide"><div class="fp-embedded">');
    expect(html).not.toContain("display:none");
    backPanel();
    html = renderToStaticMarkup(<App />);
    expect(html).toContain('<div class="panel-layer wide"><div class="jd-embedded">任务详情</div></div></div>');
    expect(html).not.toContain("fp-embedded");
  });

  it("新版本就绪时顶部浮出「有新版本，点击更新」，正在显示别的提示时先让提示", () => {
    state.updateReady = true;
    expect(renderToStaticMarkup(<App />)).toContain('class="upd">有新版本，点击更新</button>');
    state.notice = "提示消息";
    const html = renderToStaticMarkup(<App />);
    expect(html).toContain("提示消息");
    expect(html).not.toContain('class="upd"');
  });
});
