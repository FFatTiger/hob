import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AssistantSummary } from "../../../shared/types.ts";

const state = vi.hoisted(() => ({
  assistants: [{ id: "hob", name: "Hob", duty: "", sprite: "hob", primary: true, createdAt: "2026-01-01" }] as AssistantSummary[],
  assistantTopics: [],
  groups: [],
  groupPrefs: {},
  jobs: {},
  approvals: {},
  delegations: {},
  routines: [],
  query: "",
  tick: 0,
  homeFilter: "all",
  homeOrder: "recent",
  sel: null,
  gsel: null,
  update: null,
  pluginUpdates: [],
  feed: [],
  feedUnread: 0,
  feedError: null,
  feedFilter: null,
  stars: [],
  panelStack: [],
  sheet: false,
  collapsed: true,
}));
const noop = vi.hoisted(() => vi.fn());

vi.mock("../store.ts", () => ({
  MOCK: false,
  useApp: () => state,
  useAppSelect: (pick: (s: unknown) => unknown) => pick(state),
  shallow: () => false,
  goHome: noop,
  openKnowledge: noop,
  openPages: noop,
  openPlugins: noop,
  openSettings: noop,
  openStars: noop,
  select: noop,
  send: noop,
  toggleSideCollapsed: noop,
}));
vi.mock("./Chat.tsx", () => ({ sendName: (name: string) => name }));
vi.mock("./Feed.tsx", () => ({ FeedStream: () => <div className="feed-stream" />, FeedSection: () => <div className="feed-section" /> }));
vi.mock("./CommandPalette.tsx", () => ({ cmdkShortcut: () => null, triggerCommandPalette: noop }));
vi.mock("./HomeSections.tsx", () => ({ HomeSections: () => <div className="home-sections" />, pinLayout: () => ({ size: 42, cls: "" }), Pin: () => null }));
vi.mock("./Groups.tsx", () => ({ GroupPin: () => null }));
vi.mock("./GroupCreate.tsx", () => ({ PlusButton: () => null }));
vi.mock("./PinDrag.ts", () => ({ usePinDrag: () => ({ order: [], grid: { current: null }, locked: false, className: () => "", target: () => null }) }));
vi.mock("./SettingsParts.tsx", () => ({ UpdateDot: () => null, availableVersion: () => null }));

import { Home } from "./Home.tsx";
import { Sidebar } from "./Sidebar.tsx";

describe("真实模式下还没有页面和动态", () => {
  it("左栏底部没有「页面」这一行，还有收藏、插件、知识库和设置", () => {
    const html = renderToStaticMarkup(<Sidebar />);
    expect(html).toContain("收藏");
    expect(html).toContain("知识库");
    expect(html).toContain("设置");
    expect(html).not.toContain("页面");
  });

  it("首页只有问候、概况和输入框，下面不接动态流", () => {
    const html = renderToStaticMarkup(<Home />);
    expect(html).toContain("现在没有要你处理的事");
    expect(html).not.toContain("feed-stream");
    expect(html).not.toContain("动态");
  });
});
