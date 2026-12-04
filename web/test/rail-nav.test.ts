// 350：电脑导航。竖栏（首页 / 对话 / 动态 / 应用，底下「我」）在整页上还在，
// 「我」菜单的四项各自进对应页面。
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
  it("点「动态」：中间换成动态页，左栏和竖栏都还在", async () => {
    await open();
    await page.locator(".side-feed").click();
    await page.waitForSelector(".feedpage .feed-card");
    expect(await page.locator(".rail .side-feed").getAttribute("aria-current")).toBe("page");
    expect(await page.locator(".side .side-top").isVisible()).toBe(true);
    expect(await page.locator(".rail").isVisible()).toBe(true);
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
