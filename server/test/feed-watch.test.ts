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

  it("GitHub 和 RSS 半小时、网页两小时（搜索词按预算另算）", () => {
    expect(watchIntervalMs("github")).toBe(30 * 60 * 1000);
    expect(watchIntervalMs("rss")).toBe(30 * 60 * 1000);
    expect(watchIntervalMs("page")).toBe(2 * 60 * 60 * 1000);
  });
});

describe("网页指纹和变化段落", () => {
  it("只改空白不算新东西", () => {
    expect(pageFingerprint("第一段\n\n第二段  第三段")).toBe(pageFingerprint("第一段 第二段 第三段"));
    expect(pageFingerprint("第一段 第二段 第三段")).not.toBe(pageFingerprint("第一段 第二段 第四段"));
  });

  it("相同内容返回空；顶部时间戳与底部计数变化时，中间新增段落能完整取到", () => {
    expect(changedExcerpt("一样", "一样")).toBe("");
    const navFiller = Array.from({ length: 40 }, (_, i) => `栏目导航 ${i + 1}：观测站概况与仪器手册`).join(" | ");
    const prev = [
      `当前服务器时间：08:15:20 | ${navFiller}`,
      "天文台观测设备固件更新记录",
      "v3.1.0 修复长曝光快门同步延迟",
      "支持高原低温模式自动预热",
      "页面累计访问：48210 次",
    ].join("\n");
    const next = [
      `当前服务器时间：10:15:20 | ${navFiller}`,
      "天文台观测设备固件更新记录",
      "v3.2.0 固件修复了赤道仪低温漂移问题",
      "新增离线星表校准接口",
      "v3.1.0 修复长曝光快门同步延迟",
      "支持高原低温模式自动预热",
      "页面累计访问：48295 次",
    ].join("\n");

    expect(pageFingerprint(prev)).not.toBe(pageFingerprint(next));
    const excerpt = changedExcerpt(prev, next);
    expect(excerpt).toContain("+ v3.2.0 固件修复了赤道仪低温漂移问题");
    expect(excerpt).toContain("+ 新增离线星表校准接口");
    // 带前后少量上下文，但不把顶部导航时间戳和底部访客计数当变化带进来
    expect(excerpt).toContain("  天文台观测设备固件更新记录");
    expect(excerpt).toContain("  v3.1.0 修复长曝光快门同步延迟");
    expect(excerpt).not.toContain("10:15:20");
    expect(excerpt).not.toContain("48295");
  });

  it("只有日期、时间和计数在变时不算变化，指纹不变", () => {
    const prev = [
      "市立植物园温室开放状态",
      "2026-12-09T09:00:00+08:00",
      "Updated Dec 9, 2026 9:00 AM UTC",
      "最近校准：2026年12月9日 09时10分",
      "当前在馆人数：312",
      "今日累计入园 1,240 人 · 3 分钟前刷新",
      "热带兰花区今日正常开放，无需预约。",
    ].join("\n");
    const next = [
      "市立植物园温室开放状态",
      "2026-12-09T11:30:00+08:00",
      "Updated Dec 10, 2026 2:15 PM UTC",
      "最近校准：2026年12月10日 14时25分",
      "当前在馆人数：489",
      "今日累计入园 2,015 人 · 18 分钟前刷新",
      "热带兰花区今日正常开放，无需预约。",
    ].join("\n");

    expect(pageFingerprint(prev)).toBe(pageFingerprint(next));
    expect(changedExcerpt(prev, next)).toBe("");
  });

  it("真实的删改（改价格、删掉一段）能看出来，删除行单独标出", () => {
    const pricePrev = [
      "北岭滑雪场雪季票价公示",
      "单板全日票：¥360",
      "初级道租借套餐：180 元",
      "会员价：299",
      "在线查询：51",
    ].join("\n");
    const priceNext = [
      "北岭滑雪场雪季票价公示",
      "单板全日票：¥420",
      "初级道租借套餐：210 元",
      "会员价：349",
      "在线查询：68",
    ].join("\n");

    expect(pageFingerprint(pricePrev)).not.toBe(pageFingerprint(priceNext));
    const priceDiff = changedExcerpt(pricePrev, priceNext);
    expect(priceDiff).toContain("+ 单板全日票：¥420");
    expect(priceDiff).toContain("+ 初级道租借套餐：210 元");
    expect(priceDiff).toContain("+ 会员价：349");
    expect(priceDiff).toContain("删除的行：");
    expect(priceDiff).toContain("- 单板全日票：¥360");
    expect(priceDiff).toContain("- 初级道租借套餐：180 元");
    expect(priceDiff).toContain("- 会员价：299");
    expect(priceDiff).not.toContain("+ 在线查询");
    expect(priceDiff).not.toContain("- 在线查询");

    const noticePrev = [
      "社区图书馆本周安排",
      "周二晚间举办地方志阅读分享。",
      "周六上午少儿绘本故事会因场馆维护暂停一次。",
      "周日全天恢复正常借阅。",
    ].join("\n");
    const noticeNext = [
      "社区图书馆本周安排",
      "周二晚间举办地方志阅读分享。",
      "周日全天恢复正常借阅。",
    ].join("\n");

    expect(pageFingerprint(noticePrev)).not.toBe(pageFingerprint(noticeNext));
    const deleteDiff = changedExcerpt(noticePrev, noticeNext);
    expect(deleteDiff).toBe("删除的行：\n- 周六上午少儿绘本故事会因场馆维护暂停一次。");
  });

  it("正文不长且变化分散时，整段交出新正文并标出新增行", () => {
    const prev = [
      "果园春季修剪农技指南",
      "一、休眠期修剪",
      "保留健壮主枝，疏除病虫枯枝。",
      "二、花前复剪",
      "适当回缩过密花枝。",
      "三、春季水肥管理",
      "萌芽前追施一次高氮水溶肥。",
      "四、旧版注意事项",
      "暂不建议早春大水漫灌。",
    ].join("\n");
    const next = [
      "果园春季修剪农技指南",
      "一、休眠期修剪",
      "保留健壮主枝，疏除病虫枯枝。",
      "3 月中旬注意检查花芽冻害情况。",
      "二、花前复剪",
      "适当回缩过密花枝。",
      "三、春季水肥管理",
      "萌芽前追施一次高氮水溶肥。",
      "雨后及时清理排水沟防涝。",
      "四、旧版注意事项",
    ].join("\n");

    const excerpt = changedExcerpt(prev, next);
    expect(excerpt).toContain("以下为更新后的页面正文（标 [新增] 的行为本次新增）：");
    expect(excerpt).toContain("[新增] 3 月中旬注意检查花芽冻害情况。");
    expect(excerpt).toContain("[新增] 雨后及时清理排水沟防涝。");
    expect(excerpt).toContain("保留健壮主枝，疏除病虫枯枝。");
    expect(excerpt).toContain("删除的行：\n- 暂不建议早春大水漫灌。");
  });

  it("很长的页面不超过上限，且优先保留新增内容", () => {
    const longSingle = "新".repeat(5_000);
    const singleExcerpt = changedExcerpt("旧", longSingle, 2_000);
    expect(singleExcerpt.length).toBeLessThanOrEqual(2_000);
    expect(singleExcerpt).toContain("新");

    const filler = Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 条：铁路客运站日常检票口核验规范说明文本。`).join("\n");
    const bigDeleted = Array.from({ length: 30 }, (_, i) => `已废止旧条款 ${i + 1}：${"旧".repeat(80)}`).join("\n");
    const addedLines = Array.from({ length: 12 }, (_, i) => `新增调图车次 ${i + 1}：${"新".repeat(60)}`);
    const prev = [filler, bigDeleted, filler].join("\n");
    const next = [filler, ...addedLines, filler].join("\n");

    const capped = changedExcerpt(prev, next, 1_200);
    expect(capped.length).toBeLessThanOrEqual(1_200);
    // 全部新增行都在预算内优先保住
    for (const line of addedLines) expect(capped).toContain(line);

    // 当新增本身就超出上限时，整段预算优先给新增内容（默认上限同样有效）
    const hugeAdded = Array.from({ length: 30 }, (_, i) => `新增重点修订 ${i + 1}：${"细".repeat(180)}`).join("\n");
    const defaultCapped = changedExcerpt(prev, [filler, hugeAdded, filler].join("\n"));
    expect(defaultCapped.length).toBeLessThanOrEqual(4_000);
    expect(defaultCapped).toContain("新增重点修订 1：");
    expect(defaultCapped).not.toContain("已废止旧条款");
  });
});
