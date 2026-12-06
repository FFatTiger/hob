// 关注清单的纯函数：RSS / Atom 解析、目标格式、各类的检查间隔、网页指纹和变化段落。
import { describe, expect, it } from "vitest";
import {
  changedExcerpt,
  pageFingerprint,
  parseFeed,
  releaseFeedUrl,
  sameWatchTarget,
  watchIntervalMs,
  watchTargetError,
} from "../src/feed-watch.ts";

const RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>项目动态</title>
<item>
  <title><![CDATA[1.8.0：修掉薄板夹不稳的问题]]></title>
  <link>https://example.test/posts/180</link>
  <guid isPermaLink="false">release-180</guid>
  <pubDate>Tue, 02 Dec 2026 08:00:00 GMT</pubDate>
  <description><![CDATA[<p>这个版本修了 18mm 薄板的<b>夹持</b>。</p>]]></description>
</item>
<item>
  <title>补丁说明 &amp; 已知问题</title>
  <link>https://example.test/posts/181</link>
  <pubDate>Wed, 03 Dec 2026 08:00:00 GMT</pubDate>
  <description>已知问题 &lt;三条&gt;。</description>
</item>
</channel></rss>`;

const ATOM = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>公告</title>
  <entry>
    <id>urn:uuid:9f1</id>
    <title>征集意见：城市绿道规划</title>
    <link rel="alternate" href="/notices/greenway"/>
    <updated>2026-12-02T09:30:00+08:00</updated>
    <summary type="html">意见征集到 12 月 20 日。</summary>
  </entry>
  <entry>
    <title>会议纪要</title>
    <link href="https://example.test/notes/2"/>
    <published>2026-12-01T10:00:00Z</published>
    <content>这次会议没有新公告。</content>
  </entry>
</feed>`;

describe("RSS 和 Atom 解析", () => {
  it("RSS 2.0 取标题、链接、日期、摘要，指纹优先 guid，CDATA 和实体都认", () => {
    const entries = parseFeed(RSS, "https://example.test/feed.xml");
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      title: "1.8.0：修掉薄板夹不稳的问题",
      link: "https://example.test/posts/180",
      date: "Tue, 02 Dec 2026 08:00:00 GMT",
      summary: "这个版本修了 18mm 薄板的 夹持 。",
      fingerprint: "release-180",
    });
    // 没有 guid 的退回链接；摘要里的转义标签不留在文字里
    expect(entries[1]).toMatchObject({ title: "补丁说明 & 已知问题", link: "https://example.test/posts/181", summary: "已知问题 <三条>。", fingerprint: "https://example.test/posts/181" });
  });

  it("Atom 取 id、alternate 链接、updated 和 summary；相对链接按源地址补全", () => {
    const entries = parseFeed(ATOM, "https://example.test/feed.xml");
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      title: "征集意见：城市绿道规划",
      link: "https://example.test/notices/greenway",
      date: "2026-12-02T09:30:00+08:00",
      summary: "意见征集到 12 月 20 日。",
      fingerprint: "urn:uuid:9f1",
    });
    expect(entries[1]).toMatchObject({ title: "会议纪要", link: "https://example.test/notes/2", date: "2026-12-01T10:00:00Z", summary: "这次会议没有新公告。", fingerprint: "https://example.test/notes/2" });
  });

  it("空的订阅也认，普通网页和乱码说清楚不是订阅", () => {
    expect(parseFeed("<rss version=\"2.0\"><channel><title>空</title></channel></rss>")).toEqual([]);
    expect(() => parseFeed("<html><body>普通网页</body></html>")).toThrow(/不是 RSS 或 Atom/);
  });
});

describe("关注目标和间隔", () => {
  it("GitHub 只认 owner/repo，网页和 RSS 只认 http(s)，搜索词不能空", () => {
    expect(watchTargetError("github", "acme/tool")).toBeUndefined();
    expect(watchTargetError("github", "https://github.com/acme/tool")).toBeDefined();
    expect(watchTargetError("github", "acme")).toBeDefined();
    expect(watchTargetError("rss", "https://example.test/feed.xml")).toBeUndefined();
    expect(watchTargetError("page", "example.test/page")).toBeDefined();
    expect(watchTargetError("page", "ftp://example.test/page")).toBeDefined();
    expect(watchTargetError("search", "   ")).toBeDefined();
    expect(watchTargetError("search", "绿道 规划 意见")).toBeUndefined();
    expect(releaseFeedUrl("acme/tool")).toBe("https://github.com/acme/tool/releases.atom");
  });

  it("同一目标忽略网址末尾的 / 和 #（GitHub 忽略大小写），不同目标不相等", () => {
    expect(sameWatchTarget("page", "https://example.test/a/", "https://example.test/a#part")).toBe(true);
    expect(sameWatchTarget("github", "Acme/Tool", "acme/tool")).toBe(true);
    expect(sameWatchTarget("rss", "https://example.test/a", "https://example.test/b")).toBe(false);
  });

  it("GitHub 和 RSS 半小时、网页两小时、搜索四小时", () => {
    expect(watchIntervalMs("github")).toBe(30 * 60 * 1000);
    expect(watchIntervalMs("rss")).toBe(30 * 60 * 1000);
    expect(watchIntervalMs("page")).toBe(2 * 60 * 60 * 1000);
    expect(watchIntervalMs("search")).toBe(4 * 60 * 60 * 1000);
  });
});

describe("网页指纹和变化段落", () => {
  it("只改空白不算新东西", () => {
    expect(pageFingerprint("第一段\n\n第二段  第三段")).toBe(pageFingerprint("第一段 第二段 第三段"));
    expect(pageFingerprint("第一段 第二段 第三段")).not.toBe(pageFingerprint("第一段 第二段 第四段"));
  });

  it("取变化的那一段，没有变化就是空；很长的变化截到 2000 字", () => {
    expect(changedExcerpt("项目 1.7 发布了。", "项目 1.8 发布了。")).toBe("8");
    expect(changedExcerpt("一样", "一样")).toBe("");
    const long = "新".repeat(5_000);
    expect(changedExcerpt("旧", long)).toHaveLength(2_000);
    expect(changedExcerpt("旧的一段话", "新的一段话")).toBe("新");
  });
});
