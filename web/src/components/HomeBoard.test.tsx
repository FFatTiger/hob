// 首页动态模块：平时每条右边有「聊聊」「收藏」「不感兴趣」；不感兴趣的收成一行「已减少这类推荐 · 撤销」；收藏过的写「已收藏」。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AssistantSummary, FeedPost } from "../../../shared/types.ts";

const actions = vi.hoisted(() => ({ chatFeed: vi.fn(), reactFeed: vi.fn(), seenFeed: vi.fn(), starFeed: vi.fn() }));

vi.mock("../store.ts", () => ({
  useApp: () => ({ assistants: [{ id: "hob", name: "Hob", sprite: "hob" }] as AssistantSummary[] }),
  answer: vi.fn(), jumpToApproval: vi.fn(), loadHomeLayout: () => ({ main: ["feed"], side: [] }), openApp: vi.fn(), openApps: vi.fn(),
  openJob: vi.fn(), openRoutine: vi.fn(), saveHomeLayout: vi.fn(), select: vi.fn(), send: vi.fn(), ...actions,
}));
vi.mock("../sprites.tsx", () => ({ Avatar: () => <span className="avatar" /> }));
vi.mock("./Apps.tsx", () => ({ AppShot: () => null }));
vi.mock("./Chat.tsx", () => ({ examples: () => [], sendName: (name: string) => name }));
vi.mock("./HomeSections.tsx", () => ({ openJobRow: vi.fn() }));
vi.mock("./Panel.tsx", () => ({ activityParts: () => ["", ""] }));

import { HomeSuggest } from "./Home.tsx";
import { Feed } from "./HomeBoard.tsx";

const at = "2026-11-27T01:30:00.000Z";
const posts: FeedPost[] = [
  { id: "f-1", assistantId: "hob", at, text: "周末的路线更新了。", unread: true },
  { id: "f-2", assistantId: "hob", at, text: "这条已经标了不感兴趣。", reaction: "less" },
  { id: "f-3", assistantId: "hob", at, text: "这条收藏了。", starred: true },
];

describe("首页动态", () => {
  it("每条右边有三个动作；不感兴趣的收成一行，可以撤销", () => {
    const html = renderToStaticMarkup(<Feed posts={posts} />);
    expect(html).toContain("聊聊");
    expect(html).toContain("收藏");
    expect(html).toContain("不感兴趣");
    expect(html).toContain("已减少这类推荐");
    expect(html).toContain("撤销");
    expect(html).not.toContain("这条已经标了不感兴趣。");
  });

  it("收藏过的写「已收藏」；没看过的带未读点", () => {
    const html = renderToStaticMarkup(<Feed posts={posts} />);
    expect(html).toContain("已收藏");
    expect(html).toContain("没看过");
  });
});

describe("首页推荐胶囊", () => {
  const assistants = [{ id: "hob", name: "Hob", sprite: "hob" }, { id: "page", name: "写作", sprite: "page" }] as AssistantSummary[];

  it("一颗小头像加一句话，记着这句话发给哪个助手", () => {
    const html = renderToStaticMarkup(<HomeSuggest items={[{ assistantId: "page", text: "提纲先给我看" }]} assistants={assistants} onSend={() => {}} />);
    expect(html).toContain("home-sug");
    expect(html).toContain("提纲先给我看");
    expect(html).toContain("title=\"写作\"");
    expect(html).toContain("data-assistant=\"page\"");
    expect(html).toContain("avatar");
  });

  it("没有推荐时整行不出现", () => {
    expect(renderToStaticMarkup(<HomeSuggest items={[]} assistants={assistants} onSend={() => {}} />)).toBe("");
  });
});
