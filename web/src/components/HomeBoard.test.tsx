// 「动态」一整页：每条卡片底下常驻「聊聊」「收藏」「不感兴趣」；不感兴趣的收成一行「已减少这类推荐 · 撤销」；收藏过的写「已收藏」。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AssistantSummary } from "../../../shared/types.ts";
import type { FeedPost } from "../api.ts";

const actions = vi.hoisted(() => ({ chatFeed: vi.fn(), reactFeed: vi.fn(), seenFeed: vi.fn(), starFeed: vi.fn(), unwatchFeed: vi.fn(), openFeed: vi.fn(), clearFeedFocus: vi.fn(), openApps: vi.fn(), openApp: vi.fn(), getKnowledgeEntry: vi.fn(), openEmbeddedImage: vi.fn(), openFilePreview: vi.fn(), setNotice: vi.fn() }));
const feed = vi.hoisted(() => ({ posts: [] as FeedPost[] }));

vi.mock("../store.ts", () => ({
  useApp: () => ({ assistants: [{ id: "hob", name: "Hob", sprite: "hob" }] as AssistantSummary[], feed: feed.posts, feedLoaded: true, feedError: null, feedFocusId: null }),
  ...actions,
}));
vi.mock("../sprites.tsx", () => ({ Avatar: () => <span className="avatar" /> }));
vi.mock("./Chat.tsx", () => ({ examples: () => [], sendName: (name: string) => name }));
vi.mock("./HomeSections.tsx", () => ({ openJobRow: vi.fn() }));
vi.mock("./Panel.tsx", () => ({ activityParts: () => ["", ""] }));

import type { AppSummary } from "../../../shared/types.ts";
import { HomeSuggest } from "./Home.tsx";
import { Apps, FeedPage } from "./HomeBoard.tsx";

const at = "2026-11-27T01:30:00.000Z";
const posts: FeedPost[] = [
  { id: "f-1", assistantId: "hob", at, text: "周末的路线更新了。", unread: true },
  { id: "f-2", assistantId: "hob", at, text: "这条已经标了不感兴趣。", reaction: "less" },
  { id: "f-3", assistantId: "hob", at, text: "这条收藏了。", starred: true },
];

const renderFeed = () => {
  feed.posts = posts;
  return renderToStaticMarkup(<FeedPage />);
};

describe("动态一整页", () => {
  it("主动做结果标明来源、任务入口和两种反馈", () => {
    feed.posts = [{ id: "f-done", kind: "done", jobId: "t-guide", assistantId: "hob", at, text: "整理了观测条件对比。" }];
    const html = renderToStaticMarkup(<FeedPage />);
    expect(html).toContain("替你做了");
    expect(html).toContain("查看任务和产出");
    expect(html).toContain("#/chat/hob/job/t-guide");
    expect(html).toContain("有用");
    expect(html).toContain("以后别做这类");
    expect(html).not.toContain("不感兴趣");
    feed.posts = [{ ...feed.posts[0], reaction: "stop" }];
    expect(renderToStaticMarkup(<FeedPage />)).toContain("已反馈：以后别做这类");
  });
  it("每张卡片底下有三个动作；不感兴趣的收成一行，可以撤销", () => {
    const html = renderFeed();
    expect(html).toContain("hf-foot");
    expect(html).toContain("聊聊");
    expect(html).toContain("收藏");
    expect(html).toContain("不感兴趣");
    expect(html).toContain("已减少这类推荐");
    expect(html).toContain("撤销");
    expect(html).not.toContain("这条已经标了不感兴趣。");
  });

  it("收藏过的写「已收藏」；没看过的带未读点", () => {
    const html = renderFeed();
    expect(html).toContain("已收藏");
    expect(html).toContain("没看过");
  });

  it("动态正文按 Markdown 渲染分段、换行与行内格式", () => {
    feed.posts = [{ id: "f-md", assistantId: "hob", at, text: "第一段 **重点**。\n第二行补充。\n\n- 列表一\n- 列表二" }];
    const html = renderToStaticMarkup(<FeedPage />);
    expect(html).toContain("hf-text md");
    expect(html).toContain("<strong>重点</strong>");
    expect(html).toContain("<br>");
    expect(html).toContain("<ul>");
    expect(html).toContain("<li>列表一</li>");
  });

  it("没有动态时说实话，不用空卡片占位，不显示副标题说明句", () => {
    feed.posts = [];
    const html = renderToStaticMarkup(<FeedPage />);
    expect(html).toContain("还没有动态");
    expect(html).not.toContain("hf-text");
    expect(html).not.toContain("助手按你聊过的事找来的内容");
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

describe("首页应用快捷入口", () => {
  const mkApp = (id: string, name: string, extra: Partial<AppSummary> = {}): AppSummary => ({
    id,
    name,
    summary: "",
    assistantId: "hob",
    status: "running",
    since: at,
    autostart: true,
    ...extra,
  });

  it("统一用图标+名称+必要副文案，不再嵌网页缩略图 iframe 或孤立状态点", () => {
    const html = renderToStaticMarkup(
      <Apps
        apps={[
          mkApp("daka", "每日打卡", { web: { access: "private" }, url: "http://example.test/daka/", visitsToday: 4, icon: { kind: "image", url: "mock/app-icons/daka.svg" } }),
          mkApp("orders", "小店订单", { icon: { kind: "preset", name: "orders", color: "orange" } }),
          mkApp("stock", "库存盘点", { web: { access: "private" }, unavailable: "端口未映射" }),
        ]}
      />,
    );
    expect(html).toContain("app-icon");
    expect(html).toContain("每日打卡");
    expect(html).toContain("今天 4 次访问");
    expect(html).toContain("小店订单");
    expect(html).toContain("库存盘点");
    expect(html).toContain("地址打不开");
    expect(html).toContain("ha-sub warn");
    expect(html).not.toContain("ha-frame");
    expect(html).not.toContain("ha-dot");
    expect(html).not.toContain("<iframe");
  });
});
