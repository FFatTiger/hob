// 首页动态：设置默认值和校验、存储（链接块、发满、重复网址、打不开）、用户反应和未读、调度（安静时段、每天上限、只排最近聊过的助手）。
// 不碰真实模型和真实网络：链接用假的 fetch，调度把 runRound 换掉。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_FEED, feedSettings, isFeedDailyLimit } from "../../shared/feed.ts";
import { defaultSettings, SettingsStore } from "../src/settings.ts";
import type { FeedSettings } from "../../shared/types.ts";
import { makeHob, type TestHob } from "./helpers.ts";

const HTML = `<!doctype html><html><head>
<meta property="og:site_name" content="示例站">
<meta property="og:title" content="新的周末路线">
<meta property="og:image" content="/img/route.png">
<title>页面标题</title></head><body>正文</body></html>`;

function pageResponse(html = HTML): Response {
  return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
}

function withFeed(hob: TestHob, feed: Partial<FeedSettings>): void {
  const revision = hob.runtime.settings.get().revision;
  hob.runtime.settings.patch(revision, { general: { feed: { ...feedSettings(hob.runtime.settings.settings.general), ...feed } } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("动态设置", () => {
  it("新设置默认开、每天最多 5 条；旧设置没有这一节时补默认值", () => {
    expect(defaultSettings("Asia/Shanghai").general.feed).toEqual({ enabled: true, dailyLimit: 5, searchBudget: 30 });
    expect(feedSettings({})).toEqual(DEFAULT_FEED);
    expect(feedSettings({ feed: { enabled: false } as unknown as FeedSettings })).toEqual({ enabled: false, dailyLimit: 5, searchBudget: 30 });
    expect(feedSettings({ feed: { enabled: true, dailyLimit: 4 } as unknown as FeedSettings })).toEqual({ enabled: true, dailyLimit: 5, searchBudget: 30 });
  });

  it("每天条数只认 3、5、10，写错直接报错；保存后读回来", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-feed-settings-"));
    try {
      const store = new SettingsStore(home);
      const saved = store.patch(store.get().revision, { general: { feed: { enabled: false, dailyLimit: 10 } } })!;
      expect(saved.settings.general.feed).toEqual({ enabled: false, dailyLimit: 10, searchBudget: 30 });
      expect(new SettingsStore(home).settings.general.feed).toEqual({ enabled: false, dailyLimit: 10, searchBudget: 30 });
      expect(() => store.patch(store.get().revision, { general: { feed: { enabled: true, dailyLimit: 4 } } })).toThrow(/3、5 或 10/);
      expect(() => store.patch(store.get().revision, { general: { feed: { enabled: "yes", dailyLimit: 5 } as unknown as FeedSettings } })).toThrow(/动态开关/);
      expect(() => store.patch(store.get().revision, { general: { feed: { enabled: true, dailyLimit: 5, searchBudget: 25 } } })).toThrow(/10、30、60 或 120/);
      expect(isFeedDailyLimit(3)).toBe(true);
      expect(isFeedDailyLimit(4)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("动态存储", () => {
  it("链接块的网站名、标题和图片照页面取，存下来是未读", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => pageResponse()));
    const hob = makeHob({}, { memory: "off" });
    try {
      const now = new Date("2026-11-27T01:30:00Z");
      const result = await hob.runtime.feed.addPost("hob", "周末的路线更新了，走西边那条。", "https://example.test/route", now);
      expect(result.ok).toBe(true);
      const post = hob.runtime.feed.posts()[0]!;
      expect(post.text).toBe("周末的路线更新了，走西边那条。");
      expect(post.link).toEqual({ site: "示例站", title: "新的周末路线", url: "https://example.test/route", image: "https://example.test/img/route.png" });
      expect(post.unread).toBe(true);
      expect(post.starred).toBeUndefined();
    } finally {
      hob.close();
    }
  });

  it("发满、重复网址、网址打不开都挡下并说原因", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => pageResponse()));
    const hob = makeHob({}, { memory: "off" });
    try {
      const now = new Date("2026-11-27T01:30:00Z");
      withFeed(hob, { dailyLimit: 3 });
      expect((await hob.runtime.feed.addPost("hob", "一", undefined, now)).ok).toBe(true);
      expect((await hob.runtime.feed.addPost("hob", "二", undefined, new Date(now.getTime() + 30 * 60_000))).ok).toBe(true);
      expect((await hob.runtime.feed.addPost("hob", "三", undefined, new Date(now.getTime() + 60 * 60_000))).ok).toBe(true);
      const full = await hob.runtime.feed.addPost("hob", "四", undefined, new Date(now.getTime() + 90 * 60_000));
      expect(full.ok).toBe(false);
      if (!full.ok) expect(full.reason).toContain("已经发满 3 条");

      // 换一天，重复网址挡下；中间隔过 30 分钟
      const tomorrow = new Date("2026-11-28T01:30:00Z");
      expect((await hob.runtime.feed.addPost("hob", "有链接", "https://example.test/route", tomorrow)).ok).toBe(true);
      const again = await hob.runtime.feed.addPost("hob", "同一个网址", "https://example.test/route#part", new Date(tomorrow.getTime() + 31 * 60_000));
      expect(again.ok).toBe(false);
      if (!again.ok) expect(again.reason).toContain("30 天内发过");

      vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("连不上"); }));
      const broken = await hob.runtime.feed.addPost("hob", "打不开的", "https://example.test/broken", new Date(tomorrow.getTime() + 62 * 60_000));
      expect(broken.ok).toBe(false);
      if (!broken.ok) expect(broken.reason).toContain("网址打不开");
    } finally {
      hob.close();
    }
  });

  it("不感兴趣可以撤销，看过去掉未读，点过聊聊的下一轮知道", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const now = new Date("2026-11-27T01:30:00Z");
      const added = await hob.runtime.feed.addPost("hob", "一条动态", undefined, now);
      expect(added.ok).toBe(true);
      const id = hob.runtime.feed.posts()[0]!.id;
      expect(hob.runtime.feed.setReaction(id, "less")?.reaction).toBe("less");
      expect(hob.runtime.feed.setReaction(id, null)?.reaction).toBeUndefined();
      expect(hob.runtime.feed.markSeen(id)?.unread).toBeUndefined();
      hob.runtime.feed.markSeen(id, true);
      expect(hob.runtime.feed.factsText(hob.runtime.store.assistant("hob")!, now)).toContain("拿去聊过");
      expect(hob.runtime.feed.starOf(id)?.text).toBe("一条动态");
    } finally {
      hob.close();
    }
  });
});

describe("动态调度", () => {
  async function userSaid(hob: TestHob, assistantId: string, text: string): Promise<void> {
    await hob.runtime.router.addItem(assistantId, { kind: "user", text });
  }

  it("只排最近 7 天和用户说过话的助手，一天最多一轮", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const base = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...base, id: "tutor", name: "课程助手", duty: "课程", primary: false, pinned: false });
      const now = new Date("2026-11-27T01:30:00Z"); // 上海 09:30
      await userSaid(hob, "hob", "下周想去山里走走");
      expect(hob.runtime.feed.dueAssistants(now).map((a) => a.id)).toEqual(["hob"]);

      const round = vi.spyOn(hob.runtime.feed, "runRound").mockResolvedValue(undefined);
      await hob.runtime.feed.look(now);
      expect(round).toHaveBeenCalledTimes(1);
      expect(round.mock.calls[0]![0].id).toBe("hob");
      // 同一天再轮：已经轮过，不再跑
      await hob.runtime.feed.look(now);
      expect(round).toHaveBeenCalledTimes(1);
      // 第二天再跑一轮
      await hob.runtime.feed.look(new Date("2026-11-28T01:30:00Z"));
      expect(round).toHaveBeenCalledTimes(2);
    } finally {
      hob.close();
    }
  });

  it("两个助手都有话说：一天各轮一次，一次只跑一个", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const base = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...base, id: "tutor", name: "课程助手", duty: "课程", primary: false, pinned: false });
      const now = new Date("2026-11-27T01:30:00Z");
      await userSaid(hob, "hob", "想找一条周末的路线");
      await userSaid(hob, "tutor", "下周的课程安排还没定");
      const round = vi.spyOn(hob.runtime.feed, "runRound").mockResolvedValue(undefined);
      await hob.runtime.feed.look(now);
      await hob.runtime.feed.look(now);
      await hob.runtime.feed.look(now);
      expect(round).toHaveBeenCalledTimes(2);
      expect(new Set(round.mock.calls.map((call) => call[0].id))).toEqual(new Set(["hob", "tutor"]));
    } finally {
      hob.close();
    }
  });

  it("安静时段不跑；当天发满不跑；关掉开关不跑", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      await userSaid(hob, "hob", "最近在整理露台");
      const round = vi.spyOn(hob.runtime.feed, "runRound").mockResolvedValue(undefined);
      await hob.runtime.feed.look(new Date("2026-11-27T15:30:00Z")); // 上海 23:30
      expect(round).not.toHaveBeenCalled();

      const now = new Date("2026-11-27T01:30:00Z");
      withFeed(hob, { dailyLimit: 3 });
      await hob.runtime.feed.addPost("hob", "一", undefined, new Date(now.getTime() - 90 * 60_000));
      await hob.runtime.feed.addPost("hob", "二", undefined, new Date(now.getTime() - 60 * 60_000));
      await hob.runtime.feed.addPost("hob", "三", undefined, new Date(now.getTime() - 30 * 60_000));
      await hob.runtime.feed.look(now);
      expect(round).not.toHaveBeenCalled();

      withFeed(hob, { enabled: false });
      await hob.runtime.feed.look(new Date("2026-11-28T01:30:00Z"));
      expect(round).not.toHaveBeenCalled();
    } finally {
      hob.close();
    }
  });
});

describe("post_feed 工具", () => {
  it("发出后告诉模型今天还能发几条；挡下时把原因交给模型", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => pageResponse()));
    const hob = makeHob({}, { memory: "off" });
    vi.useFakeTimers();
    try {
      const now = new Date("2026-11-27T01:30:00Z");
      vi.setSystemTime(now);
      withFeed(hob, { dailyLimit: 3 });
      const tool = hob.runtime.feed.postFeedTool("hob");
      const first = await tool.execute("c1", { text: "一条", url: "https://example.test/a" }, undefined as never, undefined as never, undefined as never) as { content: { text: string }[] };
      expect(first.content[0]!.text).toBe("已发出，今天还能发 2 条。");
      vi.setSystemTime(new Date(now.getTime() + 31 * 60_000));
      const second = await tool.execute("c2", { text: "重复", url: "https://example.test/a" }, undefined as never, undefined as never, undefined as never) as { content: { text: string }[]; isError?: boolean };
      expect(second.isError).toBe(true);
      expect(second.content[0]!.text).toContain("30 天内发过");
      await hob.runtime.feed.addPost("hob", "二", undefined, new Date());
      await hob.runtime.feed.addPost("hob", "三", undefined, new Date(now.getTime() + 62 * 60_000));
      vi.setSystemTime(new Date(now.getTime() + 93 * 60_000));
      const full = await tool.execute("c3", { text: "四" }, undefined as never, undefined as never, undefined as never) as { content: { text: string }[] };
      expect(full.content[0]!.text).toContain("已经发满 3 条");
    } finally {
      hob.close();
    }
  });
});
