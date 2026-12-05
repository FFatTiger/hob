// 电脑最左边的竖栏：首页 / 动态 / 应用在上，「我」在最底下。
// 首页这一栏里就是对话：右边是首页或是某个对话，都算在「首页」上；动态是整页，应用也是。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AssistantSummary } from "../../../shared/types.ts";

const state = vi.hoisted(() => ({
  assistants: [{ id: "hob", name: "Hob", duty: "", sprite: "hob", primary: true, createdAt: "2026-01-01" }] as AssistantSummary[],
  page: "main",
  sel: null as string | null,
  gsel: null as string | null,
  feed: [],
  update: null,
  pluginUpdates: [],
  stars: [],
  panelStack: [],
  sheet: false,
}));
const noop = vi.hoisted(() => vi.fn());

vi.mock("../store.ts", () => ({
  MOCK: false,
  useApp: () => state,
  useAppSelect: (pick: (s: unknown) => unknown) => pick(state),
  shallow: () => false,
  goHome: noop,
  openKnowledge: noop,
  openApps: noop,
  openFeed: noop,
  openPlugins: noop,
  openSettings: noop,
  openStars: noop,
  toggleSideCollapsed: noop,
}));
vi.mock("./Chat.tsx", () => ({ sendName: (name: string) => name }));
vi.mock("./CommandPalette.tsx", () => ({ cmdkShortcut: () => null, triggerCommandPalette: noop }));
vi.mock("./SettingsParts.tsx", () => ({ UpdateDot: () => null, availableVersion: () => null }));

import { Rail } from "./Sidebar.tsx";

/** 竖栏里哪一项是选中的（class 上带 on）。 */
function selected(html: string): string[] {
  return [...html.matchAll(/class="rail-i ([\w-]+) on"/g)].map((match) => match[1]!);
}

describe("电脑竖栏", () => {
  it("首页、动态、应用在上，「我」在最底下，没有单独的「对话」", () => {
    state.page = "main";
    const html = renderToStaticMarkup(<Rail />);
    expect([...html.matchAll(/class="rail-t">([^<]+)<\/span>/g)].map((match) => match[1])).toEqual(["首页", "动态", "应用"]);
    expect(html).not.toContain("rail-chats");
    expect(html).toContain('class="rail-me"');
    expect(html).toContain('aria-label="我"');
    expect(html).toContain("side-home");
    expect(html).toContain("side-feed");
    expect(html).toContain("rail-apps");
  });

  it("右边是首页或某个对话，都算在「首页」上", () => {
    state.page = "main";
    state.sel = null;
    expect(selected(renderToStaticMarkup(<Rail />))).toEqual(["side-home"]);
    state.sel = "hob";
    expect(selected(renderToStaticMarkup(<Rail />))).toEqual(["side-home"]);
    state.gsel = "g";
    state.sel = null;
    expect(selected(renderToStaticMarkup(<Rail />))).toEqual(["side-home"]);
    state.gsel = null;
  });

  it("动态、应用各自是整页，选中自己那一项", () => {
    state.page = "feed";
    expect(selected(renderToStaticMarkup(<Rail />))).toEqual(["side-feed"]);
    state.page = "apps";
    expect(selected(renderToStaticMarkup(<Rail />))).toEqual(["rail-apps"]);
    state.page = "main";
  });
});
