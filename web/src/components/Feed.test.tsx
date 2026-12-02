import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantSummary, FeedItem, StarredMessage } from "../../../shared/types.ts";

const state = vi.hoisted(() => ({
  assistants: [] as AssistantSummary[],
  feed: [] as FeedItem[],
  feedError: null as string | null,
  feedFilter: null as string | null,
  feedUnread: 0,
  stars: [] as StarredMessage[],
}));
const actions = vi.hoisted(() => ({
  markFeedSeen: vi.fn(),
  setFeedFilter: vi.fn(),
  setFeedReaction: vi.fn(),
  setHomeFilter: vi.fn(),
  chatAboutFeed: vi.fn(),
  toggleStar: vi.fn(),
}));

vi.mock("../store.ts", () => ({
  useApp: () => state,
  ...actions,
}));
vi.mock("../sprites.tsx", () => ({ Avatar: () => <span className="avatar" /> }));

import { FeedRow, FeedSection, FeedStream } from "./Feed.tsx";

const assistants = [
  { id: "hob", name: "Hob", duty: "", primary: true, createdAt: "2026-01-01" },
  { id: "travel", name: "旅行助手", duty: "", createdAt: "2026-01-01" },
  { id: "coin", name: "记账", duty: "", createdAt: "2026-01-01" },
] as AssistantSummary[];

const link = { site: "本地气象", title: "周末晴，山区早晨有雾", url: "https://weather.example.test/weekend" };
const items = [
  { id: "feed-hike", assistantId: "travel", at: new Date(Date.now() - 60 * 60_000).toISOString(), unread: true, text: "周末两天都是晴，山里早上有雾。", link },
  { id: "feed-fee", assistantId: "coin", at: new Date(Date.now() - 3 * 60 * 60_000).toISOString(), text: "货币基金的申购费率这周降了。" },
] as FeedItem[];

const renderStream = () => renderToStaticMarkup(<FeedStream filters />);

beforeEach(() => {
  state.assistants = assistants;
  state.feed = items;
  state.feedError = null;
  state.feedFilter = null;
  state.feedUnread = 1;
  state.stars = [];
  for (const spy of Object.values(actions)) spy.mockClear();
});

describe("动态列表", () => {
  it("顶上「全部」加每个发过动态的助手，条目有头像、名字和正文", () => {
    const html = renderStream();
    expect(html).toContain("全部");
    expect(html).toContain("旅行助手");
    expect(html).toContain("记账");
    expect(html).toContain("周末两天都是晴，山里早上有雾。");
    expect(html).toContain("周末晴，山区早晨有雾");
    expect(html).toContain("本地气象");
  });

  it("按助手筛的时候只留这个助手的动态", () => {
    state.feedFilter = "coin";
    const html = renderStream();
    expect(html).toContain("货币基金的申购费率这周降了。");
    expect(html).not.toContain("周末两天都是晴，山里早上有雾。");
  });

  it("没看过的名字后面有小圆点，看过的不带", () => {
    const [first, second] = items.map((item) => renderToStaticMarkup(<FeedRow item={item} />));
    expect(first).toContain('class="feed-new"');
    expect(second).not.toContain('class="feed-new"');
  });

  it("一条都没有时只说一句", () => {
    state.feed = [];
    const html = renderStream();
    expect(html).toContain("还没有动态。");
    expect(html).not.toContain("feed-list");
  });

  it("「不感兴趣」的收起成一行，带「撤销」", () => {
    const html = renderToStaticMarkup(<FeedRow item={{ ...items[1]!, reaction: "less" }} />);
    expect(html).toContain("已减少这类推荐");
    expect(html).toContain("撤销");
    expect(html).not.toContain("货币基金的申购费率这周降了。");
    expect(html).not.toContain("不感兴趣");
  });

  it("「有用」按下去以后标成已选", () => {
    const html = renderToStaticMarkup(<FeedRow item={{ ...items[1]!, reaction: "useful" }} />);
    expect(html).toContain('aria-pressed="true"');
  });

  it("手机「全部」里的动态一节给出最新三条和「全部」入口", () => {
    const html = renderToStaticMarkup(<FeedSection />);
    expect(html).toContain("动态");
    expect(html).toContain("全部");
    expect(html).toContain("周末两天都是晴，山里早上有雾。");
    expect(html).toContain("货币基金的申购费率这周降了。");
  });
});
