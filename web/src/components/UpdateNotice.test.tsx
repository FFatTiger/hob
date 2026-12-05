import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginUpdate, UpdateCheck } from "../../../shared/types.ts";

const state = vi.hoisted(() => ({
  assistants: [],
  groups: [],
  groupPrefs: {},
  query: "",
  search: false,
  sel: null as string | null,
  gsel: null as string | null,
  section: "about" as string | null,
  sub: null,
  update: null as UpdateCheck | null,
  pluginUpdates: [] as PluginUpdate[],
  page: "main",
  feed: [],
  settings: {
    revision: 1,
    settings: {
      general: { theme: "system", timezone: "UTC", proxy: "", noProxy: "", aboutYou: { name: "", language: "", notes: "" } },
      providers: [],
      models: { roster: [], conversation: { ref: "", thinking: "low" }, work: { ref: "", thinking: "high" } },
      image: { source: "off" },
      search: { providers: [] },
      work: { maxJobs: 2, jobStallMinutes: 15, routerStallMinutes: 6 },
      push: { email: "" },
    },
  },
  theme: "system" as const,
  palette: "default" as const,
  locale: "zh-CN" as const,
  globalRules: { rules: [], error: null, busy: false },
}));

vi.mock("../store.ts", () => ({
  useApp: () => state,
  useAppSelect: (pick: (s: unknown) => unknown) => pick(state),
  shallow: () => false,
  getState: () => state,
  goHome: vi.fn(),
  openKnowledge: vi.fn(),
  openPlugins: vi.fn(),
  openSettings: vi.fn(),
  openStars: vi.fn(),
  openApps: vi.fn(),
  openFeed: vi.fn(),
  select: vi.fn(),
  MOCK: false,
  toggleSideCollapsed: vi.fn(),
  closeSettings: vi.fn(),
  closeSub: vi.fn(),
  setSection: vi.fn(),
  loadAbout: vi.fn().mockResolvedValue(null),
}));
vi.mock("./CommandPalette.tsx", () => ({ cmdkShortcut: () => "⌘K", triggerCommandPalette: vi.fn() }));
vi.mock("./HomeSections.tsx", () => ({ HomeSections: () => null, pinLayout: () => ({ cls: "", size: 42 }), Pin: () => null }));
vi.mock("./Groups.tsx", () => ({ GroupPin: () => null }));
vi.mock("./GroupCreate.tsx", () => ({ PlusButton: () => null }));
vi.mock("./PinDrag.ts", () => ({ usePinDrag: () => ({ order: [], locked: false, grid: { current: null }, className: () => "", target: () => ({}) }) }));
vi.mock("./Panel.tsx", () => ({ Panel: () => null }));
vi.mock("./Markdown.tsx", () => ({ Markdown: () => null }));
vi.mock("./Usage.tsx", () => ({ UsageSection: () => null }));

import { MobileMe } from "./Mobile.tsx";
import { SettingsPage } from "./Settings.tsx";
import { MeMenu, Rail } from "./Sidebar.tsx";

describe("新版本小箭头提示", () => {
  beforeEach(() => {
    state.update = null;
    state.pluginUpdates = [];
    state.section = "about";
  });

  it("竖栏的设置有新版本、插件有可更新时各自带圆点，没有时不显示", () => {
    const dotOn = (html: string) => [...html.matchAll(/class="rail-i (rail-[a-z]+)[^"]*"[^>]*><span class="rail-ic">(?:(?!<\/button>).)*?rail-dot/g)].map((m) => m[1]);
    const plain = renderToStaticMarkup(<Rail />);
    expect(plain).not.toContain("rail-dot");

    state.update = { status: "up-to-date", latest: "1.14.0" };
    expect(renderToStaticMarkup(<Rail />)).not.toContain("rail-dot");

    state.update = { status: "error", error: "请求超时" };
    expect(renderToStaticMarkup(<Rail />)).not.toContain("rail-dot");

    state.update = { status: "available", latest: "1.15.0" };
    expect(dotOn(renderToStaticMarkup(<Rail />))).toEqual(["rail-settings"]);

    state.update = null;
    state.pluginUpdates = [{ id: "github", source: "official", current: "1.0.0", latest: "1.2.0" }];
    expect(dotOn(renderToStaticMarkup(<Rail />))).toEqual(["rail-plugins"]);
  });

  it("「我」菜单里插件和设置各带自己的版本提示", () => {
    const plain = renderToStaticMarkup(<MeMenu onPick={() => {}} />);
    expect(plain).toContain(">插件</span>");
    expect(plain).toContain(">设置</span>");
    expect(plain).not.toContain("update-dot");

    state.pluginUpdates = [
      { id: "github", source: "official", current: "1.0.0", latest: "1.2.0" },
      { id: "email", source: "official", current: "1.0.0", latest: "1.1.0" },
    ];
    state.update = { status: "available", latest: "1.15.0" };
    const withUpdate = renderToStaticMarkup(<MeMenu onPick={() => {}} />);
    expect(withUpdate).toMatch(/插件<span class="update-dot" title="2 个插件有新版本" role="img" aria-label="2 个插件有新版本"/);
    expect(withUpdate).toMatch(/设置<span class="update-dot" title="有新版本 1\.15\.0" role="img" aria-label="有新版本 1\.15\.0"/);
  });

  it("手机「我」页的设置、插件入口带小箭头，没有时保持原样", () => {
    const plain = renderToStaticMarkup(<MobileMe />);
    expect(plain).toContain(">设置</span>");
    expect(plain).toContain(">插件</span>");
    expect(plain).not.toContain("update-dot");

    state.update = { status: "available", latest: "1.15.0" };
    state.pluginUpdates = [{ id: "github", source: "official", current: "1.0.0", latest: "1.2.0" }];
    const withUpdate = renderToStaticMarkup(<MobileMe />);
    expect(withUpdate).toMatch(/设置<span class="update-dot" title="有新版本 1\.15\.0" role="img" aria-label="有新版本 1\.15\.0"/);
    expect(withUpdate).toMatch(/插件<span class="update-dot" title="1 个插件有新版本" role="img" aria-label="1 个插件有新版本"/);
  });

  it("设置页桌面导航和手机列表中「关于」有新版本时带小箭头，没有时不显示", () => {
    const desktopPlain = renderToStaticMarkup(<SettingsPage narrow={false} leaving={false} />);
    expect(desktopPlain).not.toContain("update-dot");

    state.section = null;
    const mobilePlain = renderToStaticMarkup(<SettingsPage narrow leaving={false} />);
    expect(mobilePlain).not.toContain("update-dot");

    state.update = { status: "available", latest: "1.15.0" };
    state.section = "about";
    const desktopUpdate = renderToStaticMarkup(<SettingsPage narrow={false} leaving={false} />);
    expect(desktopUpdate).toMatch(/关于<span class="update-dot" title="有新版本 1\.15\.0" role="img" aria-label="有新版本 1\.15\.0">/);

    state.section = null;
    const mobileUpdate = renderToStaticMarkup(<SettingsPage narrow leaving={false} />);
    expect(mobileUpdate).toMatch(/关于<span class="update-dot" title="有新版本 1\.15\.0" role="img" aria-label="有新版本 1\.15\.0">/);
  });
});
