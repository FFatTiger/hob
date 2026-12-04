import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import { chromium, type Browser, type Page } from "playwright-core";

type Probe = {
  columns: () => { main: string[]; side: string[] };
  askIds: () => string[];
  approvalStatus: (id: string) => string | undefined;
  pager: () => string | null;
  suggestions: () => string[];
  draft: () => string;
  target: () => string;
  sent: () => number;
  sentTo: (assistantId: string, text: string) => boolean;
  sel: () => string | null;
  saved: () => unknown;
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
  // 每个用例从默认排布开始；要看「刷新后还在」的用例带 keep=1
  await page.addInitScript(() => { if (!location.search.includes("keep=1")) localStorage.removeItem("hob.ui"); });
});
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

async function fixture(scene: string, keep = false) {
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("测试服务器没有端口");
  await page.goto(`http://127.0.0.1:${address.port}/test/home-feed-fixture.html?mock=1&scene=${scene}${keep ? "&keep=1" : ""}`);
  await page.waitForFunction(() => Boolean((window as unknown as { __homeFeed?: Probe }).__homeFeed));
  // 首页头部总在；模块可能有也可能一块都没有（空状态）
  await page.waitForFunction(() => Boolean(document.querySelector(".home-head")));
}

describe("电脑首页的模块", () => {
  it("默认两栏：左边等你确认、进行中、动态，右边今天、应用；推荐是输入框下面的胶囊", async () => {
    await fixture("s1");
    await page.waitForFunction(() => document.querySelector('[data-module="feed"]') !== null);
    expect(await probe((p) => p.columns())).toEqual({ main: ["asks", "live", "feed"], side: ["today", "apps"] });
    expect(await page.locator(".hl").count()).toBeGreaterThan(0);
    expect(await page.locator(".hd-dot").count()).toBeGreaterThan(0);
    expect(await page.locator(".hf").count()).toBeGreaterThan(0);
    expect(await page.locator(".ha").count()).toBeGreaterThan(0);
    // 胶囊在输入框正下方、模块上面，最多四颗
    expect(await page.locator(".home-ask + .home-sug .sg").count()).toBeGreaterThan(0);
    expect(await page.locator(".sg").count()).toBeLessThanOrEqual(4);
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
    await page.getByRole("button", { name: "下一个", exact: true }).click();
    expect(await probe((p) => p.pager())).toBe("2 / 4");
    expect(await page.locator(".hq-title").textContent()).not.toBe(first);
  }, BROWSER_TEST_TIMEOUT);

  it("什么都没有时不摆模块；点一颗推荐胶囊，这句话直接进了那个助手", async () => {
    await fixture("home-empty");
    expect(await probe((p) => p.columns())).toEqual({ main: [], side: [] });
    const first = (await probe((p) => p.suggestions()))[0]!;
    const who = (await page.locator(".sg").first().getAttribute("data-assistant"))!;
    expect(first.length).toBeGreaterThan(0);
    await page.locator(".sg").first().click();
    await page.waitForFunction(([id, text]) => (window as unknown as { __homeFeed: Probe }).__homeFeed.sentTo(id, text), [who, first]);
    expect(await probe((p) => p.sel())).toBe(who);
    // 不填进输入框，也不留在首页
    expect(await probe((p) => p.draft())).toBe("");
  }, BROWSER_TEST_TIMEOUT);

  it("输入框左上角换了助手，这句话就发给那个助手", async () => {
    await fixture("s1");
    expect(await probe((p) => p.target())).toBe("Hob");
    await page.locator(".home-who").click();
    await page.getByRole("option", { name: /写作/ }).click();
    expect(await probe((p) => p.target())).toBe("写作");
    await page.locator(".home-ask textarea").fill("先把提纲发我");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => (window as unknown as { __homeFeed: Probe }).__homeFeed.sentTo("page", "先把提纲发我"));
    expect(await probe((p) => p.sel())).toBe("page");
  }, BROWSER_TEST_TIMEOUT);

  it("编辑时收起一个模块，它进到添加里；刷新后照旧，加回来放回原来那一栏的最后", async () => {
    await fixture("s1");
    await page.getByRole("button", { name: "编辑首页" }).click();
    await page.getByRole("button", { name: "从首页收起「应用」" }).click();
    expect((await probe((p) => p.columns())).side).toEqual(["today"]);
    expect(await page.locator('.hadd-item[data-module="apps"]').count()).toBe(1);
    expect(await probe((p) => p.saved())).toEqual({ main: ["asks", "live", "feed"], side: ["today"] });
    await page.getByRole("button", { name: "完成" }).click();
    await fixture("s1", true);
    expect((await probe((p) => p.columns())).side).toEqual(["today"]);
    await page.getByRole("button", { name: "编辑首页" }).click();
    await page.locator('.hadd-item[data-module="apps"]').click();
    expect((await probe((p) => p.columns())).side).toEqual(["today", "apps"]);
  }, BROWSER_TEST_TIMEOUT);

  it("编辑时按住一个模块拖到另一栏的模块上半截，就排到它前面", async () => {
    await fixture("s1");
    await page.getByRole("button", { name: "编辑首页" }).click();
    await page.dragAndDrop('.hm-slot[data-module="today"]', '.hm-slot[data-module="asks"]', { sourcePosition: { x: 120, y: 60 }, targetPosition: { x: 200, y: 20 } });
    expect(await probe((p) => p.columns())).toEqual({ main: ["today", "asks", "live", "feed"], side: ["apps"] });
    expect(await probe((p) => p.saved())).toEqual({ main: ["today", "asks", "live", "feed"], side: ["apps"] });
  }, BROWSER_TEST_TIMEOUT);
});
