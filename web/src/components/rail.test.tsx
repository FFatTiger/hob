// 电脑最左边的竖栏：五个去处和手机底部标签栏一一对应，首页 / 对话 / 动态 / 应用在上，「我」在最底下。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AssistantSummary } from "../../../shared/types.ts";

const state = vi.hoisted(() => ({
  assistants: [{ id: "hob", name: "Hob", duty: "", sprite: "hob", primary: true, createdAt: "2026-01-01" }] as AssistantSummary[],
  page: "main",
  sel: null as string | null,
  gsel: null as string | null,
  homeView: "home",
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
  select: noop,
  toggleSideCollapsed: noop,
}));
vi.mock("./Chat.tsx", () => ({ sendName: (name: string) => name }));
vi.mock("./CommandPalette.tsx", () => ({ cmdkShortcut: () => null, triggerCommandPalette: noop }));
vi.mock("./SettingsParts.tsx", () => ({ UpdateDot: () => null, availableVersion: () => null }));

import { Rail } from "./Sidebar.tsx";

describe("电脑竖栏", () => {
  it("首页、对话、动态、应用在上，「我」在最底下", () => {
    const html = renderToStaticMarkup(<Rail />);
    expect([...html.matchAll(/class="rail-t">([^<]+)<\/span>/g)].map((match) => match[1])).toEqual(["首页", "对话", "动态", "应用"]);
    expect(html).toContain('class="rail-me"');
    expect(html).toContain('aria-label="我"');
    expect(html).toContain("side-home");
    expect(html).toContain("side-feed");
    expect(html).toContain("rail-apps");
  });
});
