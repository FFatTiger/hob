import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantSummary, PageSummary } from "../../../shared/types.ts";

const state = vi.hoisted(() => ({
  assistants: [] as AssistantSummary[],
  pages: [] as PageSummary[],
  pagesError: null as string | null,
  pagesFilter: null as string | null,
  openPageId: null as string | null,
  pageUpdating: false,
}));
const actions = vi.hoisted(() => ({
  closePage: vi.fn(),
  deletePage: vi.fn(),
  goHome: vi.fn(),
  openPage: vi.fn(),
  refreshPage: vi.fn(),
  setPageSchedule: vi.fn(),
  setPagesFilter: vi.fn(),
  showPageInChat: vi.fn(),
}));

vi.mock("../store.ts", () => ({
  useApp: () => state,
  fileUrl: (path: string) => `/files${path}`,
  ...actions,
}));
vi.mock("./SettingsParts.tsx", () => ({ SetNavHead: ({ title }: { title: string }) => <div className="setnav-head">{title}</div> }));
vi.mock("./use-menu.ts", () => ({ useMenu: () => ({ menu: null, box: { current: null }, close: vi.fn(), toggle: vi.fn() }) }));

import { Pages } from "./Pages.tsx";

const assistants = [
  { id: "house", name: "家里 NAS", duty: "", sprite: "hob", createdAt: "2026-01-01" },
  { id: "coin", name: "记账", duty: "", sprite: "hob", createdAt: "2026-01-01" },
] as AssistantSummary[];

const pages = [
  { id: "page-move", title: "搬家的清单和进度", summary: "按房间排的打包清单。", assistantId: "house", updatedAt: new Date(Date.now() - 5 * 60 * 60_000).toISOString(), path: "/mock/pages/move-list.html", itemId: "i-move" },
  { id: "page-menu", title: "每周菜单", summary: "周一到周日的菜。", assistantId: "house", updatedAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString(), path: "/mock/pages/weekly-menu.html", itemId: "i-menu", schedule: { every: "daily" as const, at: "08:00" } },
  { id: "page-fund", title: "基金净值对比", summary: "四只基金的净值和涨跌。", assistantId: "coin", updatedAt: new Date(Date.now() - 35 * 60_000).toISOString(), path: "/mock/pages/fund-nav.html", itemId: "i-fund", schedule: { every: "hourly" as const } },
] as PageSummary[];

beforeEach(() => {
  state.assistants = assistants;
  state.pages = pages;
  state.pagesError = null;
  state.pagesFilter = null;
  state.openPageId = null;
  state.pageUpdating = false;
  for (const spy of Object.values(actions)) spy.mockClear();
});

describe("页面列表", () => {
  it("定时更新的排在前面，写清标题、摘要、助手和更新时间", () => {
    const html = renderToStaticMarkup(<Pages narrow />);
    expect(html).toContain("每周菜单");
    expect(html).toContain("每天 08:00");
    expect(html).toContain("每小时");
    expect(html).toContain("2 小时前更新");
    expect(html).toContain("家里 NAS");
    expect(html).toContain("按房间排的打包清单。");
    // 定时更新的两个在前，只做了一次的搬家清单在后
    expect(html.indexOf("基金净值对比")).toBeLessThan(html.indexOf("每周菜单"));
    expect(html.indexOf("每周菜单")).toBeLessThan(html.indexOf("搬家的清单和进度"));
  });

  it("按助手筛只留那个助手的页面", () => {
    state.pagesFilter = "coin";
    const html = renderToStaticMarkup(<Pages narrow />);
    expect(html).toContain("基金净值对比");
    expect(html).not.toContain("每周菜单");
  });

  it("还没有页面时只说一句", () => {
    state.pages = [];
    expect(renderToStaticMarkup(<Pages narrow />)).toContain("还没有页面。");
  });
});

describe("打开的一页", () => {
  it("顶上写返回、标题、助手和时间，下面是页面本身", () => {
    state.openPageId = "page-menu";
    const html = renderToStaticMarkup(<Pages narrow={false} />);
    expect(html).toContain("返回");
    expect(html).toContain("每周菜单");
    expect(html).toContain("家里 NAS");
    expect(html).toContain("2 小时前更新");
    expect(html).toContain("更新");
    expect(html).toContain('src="/files/mock/pages/weekly-menu.html#light"');
  });

  it("点了更新以后这一行显示「正在更新」", () => {
    state.openPageId = "page-menu";
    state.pageUpdating = true;
    const html = renderToStaticMarkup(<Pages narrow={false} />);
    expect(html).toContain("正在更新");
    expect(html).not.toContain("2 小时前更新");
  });
});
