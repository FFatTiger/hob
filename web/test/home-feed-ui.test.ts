import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import { chromium, type Browser, type Page } from "playwright-core";

type Probe = {
  sections: () => string[];
  askIds: () => string[];
  approvalStatus: (id: string) => string | undefined;
  pager: () => string | null;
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
  await page.waitForFunction(() => document.querySelectorAll(".hb").length > 0);
}

describe("电脑首页输入框下面", () => {
  it("默认场景四段都在，顺序固定：等你、此刻、今天、应用", async () => {
    await fixture("s1");
    expect(await probe((p) => p.sections())).toEqual(["等你", "此刻", "今天", "应用"]);
    expect(await page.locator(".hp").count()).toBeGreaterThan(0);
    expect(await page.locator(".ht-dot").count()).toBeGreaterThan(0);
    expect(await page.locator(".ha").count()).toBeGreaterThan(0);
  }, BROWSER_TEST_TIMEOUT);

  it("问题上点选项就走同一套回答，答完换下一个", async () => {
    await fixture("s1");
    const ids = await probe((p) => p.askIds());
    expect(ids).toHaveLength(1);
    const id = ids[0]!;
    await page.locator(`.hq-opts[data-approval="${id}"] .hq-opt`).first().click();
    await page.waitForFunction((target) => (window as unknown as { __homeFeed: Probe }).__homeFeed.approvalStatus(target) === "answered", id);
    expect(await probe((p) => p.askIds())).not.toContain(id);
  }, BROWSER_TEST_TIMEOUT);

  it("一次只摆一个问题，多了翻页", async () => {
    await fixture("home-asks");
    expect(await page.locator(".hq-title").count()).toBe(1);
    expect(await probe((p) => p.pager())).toBe("1 / 4");
    const first = await page.locator(".hq-title").textContent();
    await page.getByRole("button", { name: "下一个" }).click();
    expect(await probe((p) => p.pager())).toBe("2 / 4");
    expect(await page.locator(".hq-title").textContent()).not.toBe(first);
  }, BROWSER_TEST_TIMEOUT);

  it("什么都没有时给三句话，点了填进输入框、不直接发", async () => {
    await fixture("home-empty");
    expect(await probe((p) => p.sections())).toEqual(["试试"]);
    const before = await probe((p) => p.sent());
    const suggestions = await probe((p) => p.suggestions());
    expect(suggestions).toHaveLength(3);
    await page.locator(".hh").first().click();
    await page.waitForFunction((wanted) => (document.querySelector(".home-ask textarea") as HTMLTextAreaElement | null)?.value === wanted, suggestions[0]);
    expect(suggestions[0]!.length).toBeGreaterThan(0);
    expect(await probe((p) => p.sent())).toBe(before);
  }, BROWSER_TEST_TIMEOUT);
});
