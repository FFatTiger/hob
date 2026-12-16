// 首页回归（343）：整页（不是只挂 Home 的 fixture）在 1440×900 打开就要看得见左栏的整条。
// 340 给 .home 加的 align-items: flex-start 误伤了同样带 home 类的 .sidepane.home，侧栏被撑到内容高度、
// 滚不动、底部按钮掉出屏幕。这条用真页面拦住它；导航改版后左栏不再有底部按钮，改看竖栏的「我」在屏幕里。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser } from "./chrome.ts";

const VIEW = { width: 1440, height: 900 };
const TIMEOUT = 90_000;

let server: ViteDevServer;
let cacheDir: string;
let browser: Browser;
let page: Page;
let base: string;

beforeAll(async () => {
  cacheDir = mkdtempSync(join(tmpdir(), "hob-home-side-"));
  server = await createServer({ cacheDir, server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  await server.transformRequest("/src/main.tsx");
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("测试服务器没有端口");
  base = `http://127.0.0.1:${address.port}`;
  browser = await launchTestBrowser();
  page = await browser.newPage({ locale: "zh-CN", viewport: VIEW });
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

describe("桌面首页下的左栏和竖栏", () => {
  it("整窗高度；一屏放不下时能滚，竖栏的「我」留在屏幕内", async () => {
    await page.goto(`${base}/?mock=1`, { waitUntil: "load" });
    await page.locator(".side-home").first().click();
    await page.waitForSelector("main.home .hboard");

    const side = await page.locator(".side").boundingBox();
    expect(side).not.toBeNull();
    expect(Math.round(side!.height)).toBe(VIEW.height);

    const scroll = page.locator(".side-scroll");
    const before = await scroll.evaluate((el) => ({ scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, scrollTop: el.scrollTop }));
    expect(before.scrollHeight).toBeGreaterThan(before.clientHeight);
    const after = await scroll.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
      return el.scrollTop;
    });
    expect(after).toBeGreaterThan(0);

    // 左栏不再放收藏、插件、知识库、应用、设置；它们在竖栏上，设置在最底下
    expect(await page.locator(".side-foot").count()).toBe(0);
    const rail = await page.locator(".rail").boundingBox();
    expect(rail).not.toBeNull();
    expect(Math.round(rail!.height)).toBe(VIEW.height);
    const me = await page.locator(".rail-settings").boundingBox();
    expect(me).not.toBeNull();
    expect(me!.y).toBeGreaterThan(0);
    expect(me!.y + me!.height).toBeLessThanOrEqual(VIEW.height);
  }, TIMEOUT);

  it("数字方块里的「等你处理」点了能滚到那个模块", async () => {
    await page.setViewportSize({ width: VIEW.width, height: 620 });
    try {
      await page.goto(`${base}/?mock=1`, { waitUntil: "load" });
      await page.locator(".side-home").first().click();
      await page.waitForSelector('main.home [data-module="asks"]');
      const home = page.locator("main.home");
      await home.evaluate((el) => el.scrollTo(0, el.scrollHeight));
      expect(await home.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
      await page.locator(".hs-tile", { hasText: "等你处理" }).click();
      await page.waitForFunction(() => {
        const main = document.querySelector("main.home")!;
        const asks = document.querySelector('[data-module="asks"]')!;
        const gap = asks.getBoundingClientRect().top - main.getBoundingClientRect().top;
        return gap >= 0 && gap <= 40;
      });
    } finally {
      await page.setViewportSize(VIEW);
    }
  }, TIMEOUT);
});
