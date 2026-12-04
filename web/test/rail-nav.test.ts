// 350：电脑导航。竖栏（首页 / 动态 / 应用，底下「我」）在整页上还在，
// 353 B 版：首页这一栏里是对话列表 + 首页（或选中的对话），动态、应用各自是整页；「我」菜单的四项各自进对应页面。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import { chromium, type Browser, type Page } from "playwright-core";

const VIEW = { width: 1440, height: 900 };
const TIMEOUT = 90_000;

let server: ViteDevServer;
let cacheDir: string;
let browser: Browser;
let page: Page;
let base: string;

beforeAll(async () => {
  cacheDir = mkdtempSync(join(tmpdir(), "hob-rail-nav-vite-"));
  server = await createServer({ cacheDir, server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  await server.transformRequest("/src/main.tsx");
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("测试服务器没有端口");
  base = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", args: ["--no-sandbox"] });
  page = await browser.newPage({ viewport: VIEW, locale: "zh-CN" });
  page.setDefaultTimeout(60_000);
  page.setDefaultNavigationTimeout(60_000);
  await page.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
});

afterAll(async () => {
  await page?.close();
  await browser?.close();
  await server?.close();
  if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
});

async function open(query = ""): Promise<void> {
  await page.goto(`${base}/?mock=1&scene=s1${query}`);
  await page.waitForSelector(".rail");
}

describe("电脑竖栏", () => {
  it("首页这一栏里就是对话：点列表里的一个对话右边换成对话，再点「首页」回到首页", async () => {
    await open();
    await page.locator(".side-home").click();
    await page.waitForSelector("main.home .home-in");
    // 列表和首页同时在：首页并在对话这一栏里
    expect(await page.locator(".side .side-top").isVisible()).toBe(true);
    expect(await page.locator(".rail .side-home").getAttribute("aria-current")).toBe("page");

    await page.locator(".side .home-row .nm", { hasText: "行业动态" }).first().click();
    await page.waitForSelector("main.chat .msgs");
    expect(await page.locator("main.home").count()).toBe(0);
    // 右边是对话时，竖栏还停在「首页」上
    expect(await page.locator(".rail .side-home").getAttribute("aria-current")).toBe("page");

    await page.locator(".side-home").click();
    await page.waitForSelector("main.home .home-in");
    expect(await page.locator("main.chat").count()).toBe(0);
  }, TIMEOUT);

  it("点「动态」：整页，不带对话列表；竖栏固定在左边", async () => {
    await open();
    await page.locator(".side-feed").click();
    await page.waitForSelector(".feedpage.setpage .feed-card");
    // 整页从右边滑进来：等它落定再量位置
    await page.waitForTimeout(500);
    expect(await page.locator(".rail .side-feed").getAttribute("aria-current")).toBe("page");
    expect(await page.locator(".side").count()).toBe(0);
    const rail = await page.locator(".rail.fixed").boundingBox();
    expect(Math.round(rail!.x)).toBe(0);
    const feed = await page.locator(".feedpage").boundingBox();
    expect(Math.round(feed!.x)).toBe(72);

    // 点「首页」回到有对话列表的首页
    await page.locator(".side-home").click();
    await page.waitForSelector("main.home .home-in");
    expect(await page.locator(".side .side-top").isVisible()).toBe(true);

    // 浏览器后退也照现在的规则：动态是地址里的一页（#/feed），退一次回到刚才那页
    await page.locator(".side-feed").click();
    await page.waitForSelector(".feedpage.setpage .feed-card");
    expect(new URL(page.url()).hash).toBe("#/feed");
    await page.goBack();
    await page.waitForSelector("main.home .home-in");
  }, TIMEOUT);

  it("打开应用页、设置页时，竖栏还在最左边", async () => {
    await open();
    await page.locator(".rail-apps").click();
    await page.waitForSelector(".setpage.apps-page");
    expect(await page.locator(".rail.fixed").isVisible()).toBe(true);

    await page.locator(".rail-me").click();
    await page.locator(".rail-menu button", { hasText: "设置" }).click();
    await page.waitForSelector(".setpage.settings-page");
    expect(await page.locator(".rail.fixed").isVisible()).toBe(true);
    const rail = await page.locator(".rail.fixed").boundingBox();
    expect(Math.round(rail!.x)).toBe(0);
  }, TIMEOUT);

  it("「我」菜单四项：收藏、知识库、插件、设置各自进对应页面", async () => {
    const items = [
      ["收藏", ".setpage.stars-page"],
      ["知识库", ".setpage.knowledge"],
      ["插件", ".setpage.plugins"],
      ["设置", ".setpage.settings-page"],
    ] as const;
    for (const [label, ready] of items) {
      await open("&starsDemo=1");
      await page.locator(".rail-me").click();
      await page.locator(".rail-menu button", { hasText: label }).click();
      await page.waitForSelector(ready);
      expect(await page.locator(".rail-menu").count()).toBe(0);
      expect(await page.locator(".rail.fixed").isVisible()).toBe(true);
    }
  }, TIMEOUT);
});
