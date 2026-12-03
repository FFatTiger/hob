import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import { chromium, type Browser, type Page } from "playwright-core";

type Probe = {
  sections: () => string[];
  askIds: () => string[];
  approvalStatus: (id: string) => string | undefined;
  more: () => string | null;
  suggestions: () => string[];
  sent: () => number;
};

/** 在页面里跑一段只用窗口上探针的小函数：探针在 fixture 里挂好，测试从外面点真按钮。 */
const probe = <T>(fn: (p: Probe) => T): Promise<T> =>
  page.evaluate(`(${fn.toString()})(window.__homeFeed)`) as Promise<T>;

let server: ViteDevServer;
let browser: Browser;
let page: Page;
const BROWSER_TEST_TIMEOUT = 90_000;

beforeAll(async () => {
  server = await createServer({ server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", args: ["--no-sandbox"] });
  page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  page.setDefaultTimeout(60_000);
  page.setDefaultNavigationTimeout(60_000);
});
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const feed = () => (window as unknown as { __homeFeed: Probe }).__homeFeed;

async function fixture(scene: string) {
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("测试服务器没有端口");
  await page.goto(`http://127.0.0.1:${address.port}/test/home-feed-fixture.html?mock=1&scene=${scene}`);
  await page.waitForFunction(() => Boolean((window as unknown as { __homeFeed?: Probe }).__homeFeed));
  await page.waitForFunction(() => document.querySelectorAll(".hsec-t").length > 0);
}

describe("电脑首页输入框下面", () => {
  it("默认场景四块都在，顺序固定", async () => {
    await fixture("s1");
    expect(await probe((p) => p.sections())).toEqual(["等你确认", "正在做", "今天", "应用"]);
    expect(await page.locator(".hask").count()).toBeGreaterThan(0);
    expect(await page.locator(".hlive").count()).toBeGreaterThan(0);
    expect(await page.locator(".happ").count()).toBeGreaterThan(0);
  }, BROWSER_TEST_TIMEOUT);

  it("问题卡上点选项就走同一套回答，答完那张卡不再挂着", async () => {
    await fixture("s1");
    const ids = await probe((p) => p.askIds());
    expect(ids.length).toBeGreaterThan(0);
    const id = ids[0]!;
    await page.locator(`.hask[data-approval="${id}"] .hopt`).first().click();
    await page.waitForFunction((target) => (window as unknown as { __homeFeed: Probe }).__homeFeed.approvalStatus(target) === "answered", id);
    expect(await probe((p) => p.askIds())).not.toContain(id);
  }, BROWSER_TEST_TIMEOUT);

  it("问题多于三条时先折起来，点了展开", async () => {
    await fixture("home-asks");
    expect(await page.locator(".hask").count()).toBe(3);
    expect(await probe((p) => p.more())).toBe("还有 1 条");
    await page.locator(".hmore").click();
    await page.waitForFunction(() => document.querySelectorAll(".hask").length === 4);
    expect(await probe((p) => p.more())).toBe("收起");
  }, BROWSER_TEST_TIMEOUT);

  it("什么都没有时给三条例子，点了填进输入框、不直接发", async () => {
    await fixture("home-empty");
    expect(await probe((p) => p.sections())).toEqual(["可以这样跟我说"]);
    expect(await page.locator(".hask, .hlive, .hdone, .happ").count()).toBe(0);
    const before = await probe((p) => p.sent());
    const suggestions = await probe((p) => p.suggestions());
    expect(suggestions).toHaveLength(3);
    await page.locator(".hsug").first().click();
    await page.waitForFunction((wanted) => (document.querySelector(".home-ask textarea") as HTMLTextAreaElement | null)?.value === wanted, suggestions[0]);
    expect(suggestions[0]!.length).toBeGreaterThan(0);
    expect(await probe((p) => p.sent())).toBe(before);
    expect(await probe((p) => p.sections())).toEqual(["可以这样跟我说"]);
  }, BROWSER_TEST_TIMEOUT);
});
