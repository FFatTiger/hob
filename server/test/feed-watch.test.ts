// 关注清单的纯函数：RSS / Atom 解析、目标格式、各类的检查间隔、网页指纹和变化段落。
import { describe, expect, it } from "vitest";
import {
  WATCH_MAX_SEEN,
  changedExcerpt,
  diffPage,
  lineSkeleton,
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

  it("相同内容返回空；连着在跳的时间戳与计数被忽略，中间新增段落能完整取到", () => {
    expect(changedExcerpt("一样", "一样")).toBe("");
    const navFiller = Array.from({ length: 40 }, (_, i) => `栏目导航 ${i + 1}：观测站概况与仪器手册`).join(" | ");
    const p0 = [
      `当前服务器时间：08:15:20 | ${navFiller}`,
      "天文台观测设备固件更新记录",
      "v3.1.0 修复长曝光快门同步延迟",
      "支持高原低温模式自动预热",
      "页面累计访问：48210 次",
    ].join("\n");
    const p1 = [
      `当前服务器时间：09:15:20 | ${navFiller}`,
      "天文台观测设备固件更新记录",
      "v3.1.0 修复长曝光快门同步延迟",
      "支持高原低温模式自动预热",
      "页面累计访问：48251 次",
    ].join("\n");
    const p2 = [
      `当前服务器时间：10:15:20 | ${navFiller}`,
      "天文台观测设备固件更新记录",
      "v3.2.0 固件修复了赤道仪低温漂移问题",
      "新增离线星表校准接口",
      "v3.1.0 修复长曝光快门同步延迟",
      "支持高原低温模式自动预热",
      "页面累计访问：48295 次",
    ].join("\n");

    // 第一次跳动：尚无上次记录，报一次并记下骨架
    const first = diffPage(p0, p1);
    expect(first.volatileSkeletons).toEqual([
      lineSkeleton(`当前服务器时间：08:15:20 | ${navFiller}`),
      lineSkeleton("页面累计访问：48210 次"),
    ]);
    expect(first.excerpt).toContain("当前服务器时间：09:15:20");

    // 紧接着第二次跳动，且中间新增段落：连着跳的导航时间戳和访问计数不再报
    const second = diffPage(p1, p2, { previousVolatile: first.volatileSkeletons });
    expect(second.excerpt).toContain("+ v3.2.0 固件修复了赤道仪低温漂移问题");
    expect(second.excerpt).toContain("+ 新增离线星表校准接口");
    expect(second.excerpt).toContain("  天文台观测设备固件更新记录");
    expect(second.excerpt).toContain("  v3.1.0 修复长曝光快门同步延迟");
    expect(second.excerpt).not.toContain("10:15:20");
    expect(second.excerpt).not.toContain("48295");
    expect(pageFingerprint(p1, second.jitterSkeletons)).not.toBe(pageFingerprint(p2, second.jitterSkeletons));
  });

  it("时间戳与计数器连着在跳时：第一次报、第二次起不算变化且指纹不变", () => {
    const t0 = [
      "市立植物园温室开放状态",
      "2026-12-09T09:00:00+08:00",
      "当前在馆人数：312",
      "热带兰花区今日正常开放，无需预约。",
    ].join("\n");
    const t1 = [
      "市立植物园温室开放状态",
      "2026-12-09T11:30:00+08:00",
      "当前在馆人数：489",
      "热带兰花区今日正常开放，无需预约。",
    ].join("\n");
    const t2 = [
      "市立植物园温室开放状态",
      "2026-12-10T14:15:00+08:00",
      "当前在馆人数：621",
      "热带兰花区今日正常开放，无需预约。",
    ].join("\n");
    const t3 = [
      "市立植物园温室开放状态",
      "2026-12-11T16:45:00+08:00",
      "当前在馆人数：705",
      "热带兰花区今日正常开放，无需预约。",
    ].join("\n");

    const step1 = diffPage(t0, t1);
    expect(step1.excerpt).toContain("+ 当前在馆人数：489");
    expect(pageFingerprint(t0, step1.jitterSkeletons)).not.toBe(pageFingerprint(t1, step1.jitterSkeletons));

    const step2 = diffPage(t1, t2, { previousVolatile: step1.volatileSkeletons });
    expect(step2.excerpt).toBe("");
    expect(pageFingerprint(t1, step2.jitterSkeletons)).toBe(pageFingerprint(t2, step2.jitterSkeletons));

    const step3 = diffPage(t2, t3, { previousVolatile: step2.volatileSkeletons });
    expect(step3.excerpt).toBe("");
    expect(pageFingerprint(t2, step3.jitterSkeletons)).toBe(pageFingerprint(t3, step3.jitterSkeletons));
  });

  it("无 v 版本号、无币种价格、活动日期、余票排名和文字+数字同行变化都能看出来", () => {
    const prev = [
      "Release 2.4.0",
      "早鸟年卡 198",
      "余票 12",
      "排名 5",
      "12月9日发布会",
      "2026年招生简章",
    ].join("\n");
    const next = [
      "Release 2.5.0",
      "早鸟年卡 248",
      "余票 0",
      "排名 2",
      "12月16日发布会",
      "2027年招生简章",
    ].join("\n");

    const diff = diffPage(prev, next);
    expect(pageFingerprint(prev, diff.jitterSkeletons)).not.toBe(pageFingerprint(next, diff.jitterSkeletons));
    expect(diff.excerpt).toContain("+ Release 2.5.0");
    expect(diff.excerpt).toContain("+ 早鸟年卡 248");
    expect(diff.excerpt).toContain("+ 余票 0");
    expect(diff.excerpt).toContain("+ 排名 2");
    expect(diff.excerpt).toContain("+ 12月16日发布会");
    expect(diff.excerpt).toContain("+ 2027年招生简章");
    expect(diff.excerpt).toContain("删除的行：");
    expect(diff.excerpt).toContain("- Release 2.4.0");
    expect(diff.excerpt).toContain("- 余票 12");

    // 同一行文字和数字一起变：即使旧骨架之前在连续跳动名单里，文字变了（骨架不同）也必须报
    const mixedPrev = "当前余票：12 张";
    const mixedNext = "当前余票：0 张（已售罄）";
    const mixedDiff = diffPage(mixedPrev, mixedNext, {
      previousVolatile: [lineSkeleton(mixedPrev)],
    });
    expect(mixedDiff.excerpt).toContain("+ 当前余票：0 张（已售罄）");
    expect(mixedDiff.excerpt).toContain("- 当前余票：12 张");
    expect(pageFingerprint(mixedPrev, mixedDiff.jitterSkeletons)).not.toBe(
      pageFingerprint(mixedNext, mixedDiff.jitterSkeletons),
    );
  });

  it("删除整段与大量波动行超过上限时的截断都能正常工作", () => {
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

    // 波动行骨架记录也受 WATCH_MAX_SEEN 上限约束
    const label = (i: number) => `${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))}`;
    const manyPrev = Array.from({ length: WATCH_MAX_SEEN + 40 }, (_, i) => `传感器-${label(i)} 读数 10`).join("\n");
    const manyNext = Array.from({ length: WATCH_MAX_SEEN + 40 }, (_, i) => `传感器-${label(i)} 读数 20`).join("\n");
    expect(diffPage(manyPrev, manyNext).volatileSkeletons).toHaveLength(WATCH_MAX_SEEN);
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
