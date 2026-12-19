import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CANDIDATE_SUMMARY_CHARS, mergeCandidates, roundRobinCandidates, type FeedCandidate } from "../src/feed-watch.ts";
import { createApp } from "../src/http.ts";
import { makeHob } from "./helpers.ts";

const DAY = 86_400_000;
const start = new Date("2026-12-01T13:00:00Z");
const at = (days: number) => new Date(start.getTime() + days * DAY);
function candidate(id: string, itemId = "w-a", kind: FeedCandidate["kind"] = "github"): FeedCandidate {
  return { id, assistantId: "hob", itemId, kind, target: kind === "github" ? "fiction/compiler" : "https://example.test/feed", why: "用户在用它", title: id, url: `https://example.test/${id}`, foundAt: start.toISOString() };
}
function seed(home: string, file: string, records: unknown[]) {
  mkdirSync(join(home, "feed"), { recursive: true });
  writeFileSync(join(home, "feed", file), records.map((record) => JSON.stringify(record)).join("\n") + "\n");
}
function page() { return new Response("<html><title>更新</title><body>新内容</body></html>", { headers: { "content-type": "text/html" } }); }
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe("动态来源与候选", () => {
  it("30 个版本一次巡查只产生一个候选，保留最新说明、最早/最新标题与其余标题", async () => {
    let releases = 0;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(`<feed xmlns="http://www.w3.org/2005/Atom">${Array.from({ length: releases + 1 }, (_, index) => {
      const n = releases - index;
      return `<entry><id>release-${n}</id><title>v${n}</title><updated>2026-12-01T${String(Math.floor(n / 2)).padStart(2, "0")}:${n % 2 ? "30" : "00"}:00Z</updated><link href="https://github.com/fiction/compiler/releases/tag/v${n}"/><content>${n === 30 ? "最新说明" + "长".repeat(70_000) : "小修复"}</content></entry>`;
    }).join("")}</feed>`)));
    const hob = makeHob({}, { memory: "off" });
    try {
      hob.runtime.feed.setWatch("hob", [{ kind: "github", target: "fiction/compiler", why: "编译项目依赖它" }], start);
      await hob.runtime.feed.patrol(start);
      releases = 30;
      await hob.runtime.feed.patrol(at(0.1));
      const pending = hob.runtime.feed.pendingCandidates(at(0.1));
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({ count: 30, firstTitle: "v1", lastTitle: "v30", url: "https://github.com/fiction/compiler/releases/tag/v30" });
      expect(pending[0]!.title).toContain("新增 30 个版本");
      expect(pending[0]!.summary).toContain("最新说明");
      expect(pending[0]!.summary).toContain("v29");
      expect(pending[0]!.summary!.length).toBeLessThanOrEqual(CANDIDATE_SUMMARY_CHARS);
      const legacy = { ...pending[0]!, summary: "长".repeat(70_000) };
      expect(hob.runtime.feed.judgeFactsText(hob.runtime.store.assistant("hob")!, [legacy], start).length).toBeLessThan(6_000);
    } finally { hob.close(); }
  });

  it("不同关注项轮流取，单项队列仍按原顺序", () => {
    const queue = [...Array.from({ length: 30 }, (_, i) => candidate(`a${i}`)), candidate("b", "w-b", "rss"), candidate("c", "w-c", "page")];
    expect(roundRobinCandidates(queue, 5).map((entry) => entry.id)).toEqual(["a0", "b", "c", "a1", "a2"]);
    expect(mergeCandidates([candidate("single")]).title).toBe("single");
  });

  it("7 天冷却的候选超过 3 天仍保留，到期只判断一次周合并，普通过期候选照常丢弃", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      seed(hob.home, "posts.jsonl", [{ id: "f-old", assistantId: "hob", at: start.toISOString(), text: "上次版本", source: { kind: "github", target: "fiction/compiler" } }]);
      seed(hob.home, "candidates.jsonl", [
        { ...candidate("v1"), foundAt: at(0.1).toISOString() },
        { ...candidate("v2"), foundAt: at(1).toISOString() },
        { ...candidate("unrelated", "w-b", "rss"), foundAt: start.toISOString() },
      ]);
      const run = vi.spyOn(hob.runtime.feed, "runJudge").mockResolvedValue();
      await hob.runtime.feed.judge(at(4));
      expect(run).not.toHaveBeenCalled();
      expect(hob.runtime.feed.pendingCandidates(at(4))).toHaveLength(1);
      await hob.runtime.feed.judge(at(7));
      expect(run).toHaveBeenCalledTimes(1);
      expect(run.mock.calls[0]![1]).toHaveLength(1);
      expect(run.mock.calls[0]![1][0]).toMatchObject({ count: 2, title: "这周新增 2 个版本：最早 v1，最新 v2", url: "https://example.test/v2" });
    } finally { hob.close(); }
  });

  it("发布入口按来源挡 7 天重复，GitHub 全局每天两条，旧记录与不同助手也计入", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => page()));
    const hob = makeHob({}, { memory: "off" });
    try {
      seed(hob.home, "posts.jsonl", [
        { id: "old-a", assistantId: "other", at: start.toISOString(), text: "旧数据", link: { url: "https://github.com/fiction/compiler/releases/tag/old" } },
        { id: "old-b", assistantId: "other", at: start.toISOString(), text: "另一个仓库", source: { kind: "github", target: "fiction/runtime" } },
      ]);
      expect(await hob.runtime.feed.addPost("hob", "同项目新版本", "https://github.com/Fiction/compiler/releases/tag/new", at(1))).toMatchObject({ ok: false, blocked: "source" });
      expect(await hob.runtime.feed.addPost("hob", "第三个仓库", "https://github.com/fiction/third/releases/tag/new", at(0.1))).toMatchObject({ ok: false, blocked: "source" });
      expect(await hob.runtime.feed.addPost("hob", "普通消息", "https://example.test/notice", at(0.1))).toMatchObject({ ok: true });
      expect(await hob.runtime.feed.addPost("hob", "一周后", "https://github.com/fiction/compiler/releases/tag/new", at(7))).toMatchObject({ ok: true });
    } finally { hob.close(); }
  });

  it("两次反馈暂停，重复反馈幂等，撤销恢复计数，界面恢复后继续巡查且替换清单保留状态", async () => {
    const fetchMock = vi.fn(async () => new Response("<rss><channel/></rss>"));
    vi.stubGlobal("fetch", fetchMock);
    const hob = makeHob({}, { memory: "off" });
    try {
      const spec = [{ kind: "rss", target: "https://example.test/feed", why: "关注生活里的新事" }];
      hob.runtime.feed.setWatch("hob", spec, start);
      const item = hob.runtime.feed.watchItems("hob")[0]!;
      seed(hob.home, "posts.jsonl", ["a", "b"].map((id) => ({ id, assistantId: "hob", at: start.toISOString(), text: id, source: { kind: item.kind, target: item.target } })));
      hob.runtime.feed.setReaction("a", "less");
      hob.runtime.feed.setReaction("a", "less");
      expect(hob.runtime.feed.watchItems("hob")[0]).toMatchObject({ lessCount: 1, paused: false });
      hob.runtime.feed.setReaction("b", "less");
      expect(hob.runtime.feed.watchView().groups[0]!.items[0]).toMatchObject({ lessCount: 2, paused: true });
      hob.runtime.feed.setWatch("hob", spec, start);
      await hob.runtime.feed.patrol(at(1));
      expect(fetchMock).not.toHaveBeenCalled();
      hob.runtime.feed.setReaction("b", null);
      expect(hob.runtime.feed.watchItems("hob")[0]).toMatchObject({ lessCount: 1, paused: false });
      hob.runtime.feed.setReaction("b", "less");
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const response = await app.request(`/api/feed/watch/hob/${item.id}/resume`, { method: "POST", headers: { cookie } });
      expect(response.status).toBe(200);
      hob.runtime.feed.setReaction("a", "less");
      expect(hob.runtime.feed.watchItems("hob")[0]!.paused).toBe(false);
      await hob.runtime.feed.patrol(at(2));
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(hob.runtime.feed.factsText(hob.runtime.store.assistant("hob")!, start)).toContain("不感兴趣");
    } finally { hob.close(); }
  });
});
