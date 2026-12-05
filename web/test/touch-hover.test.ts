// 350：动态从首页模块搬成了一整页。操作（聊聊 / 收藏 / 不感兴趣）常驻在每张卡片底下，
// 不用悬停——触屏和鼠标都一样。这里看真页面：手机上切到「动态」标签，电脑上点竖栏「动态」。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import { chromium, type Browser, type Page } from "playwright-core";

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };
const TIMEOUT = 90_000;

let server: ViteDevServer;
let browser: Browser;
let base: string;
let phone: Page;

const opacityOf = (page: Page, selector: string) =>
  page.locator(selector).first().evaluate((el) => Number(getComputedStyle(el).opacity));

/** 把这一页报成没有悬停的触屏，并确认媒体查询真的生效了。 */
async function useNoHover(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setEmulatedMedia", {
    features: [
      { name: "hover", value: "none" },
      { name: "pointer", value: "coarse" },
    ],
  });
  expect(await page.evaluate(() => matchMedia("(hover: none)").matches)).toBe(true);
}

beforeAll(async () => {
  server = await createServer({ server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("测试服务器没有端口");
  base = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", args: ["--no-sandbox"] });
  const context = await browser.newContext({ viewport: PHONE, hasTouch: true, locale: "zh-CN" });
  phone = await context.newPage();
  phone.setDefaultTimeout(60_000);
  phone.setDefaultNavigationTimeout(60_000);
  await phone.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
  await useNoHover(phone);
});
afterAll(async () => {
  await phone?.close();
  await browser?.close();
  await server?.close();
});

describe("动态一整页的操作", () => {
  it("手机上切到「动态」标签，每张卡片底下的操作一直显示，点「不感兴趣」真的生效", async () => {
    await phone.goto(`${base}/?mock=1&scene=s1&tab=feed`, { waitUntil: "load" });
    await phone.waitForSelector(".feedpage .feed-card .hf-foot");
    expect(await phone.evaluate(() => innerWidth)).toBe(PHONE.width);
    expect(await opacityOf(phone, ".hf:not(.hf-less) .hf-foot")).toBe(1);

    const less = await phone.locator(".hf-less").count();
    await phone.locator(".hf:not(.hf-less) .hf-foot button", { hasText: "不感兴趣" }).first().click();
    await phone.waitForFunction((n) => document.querySelectorAll(".hf-less").length === n + 1, less);
    expect(await phone.locator(".hf-less .hf-undo").count()).toBeGreaterThan(0);
  }, TIMEOUT);

  it("电脑上竖栏「动态」打开同一页，操作也不用悬停", async () => {
    const context = await browser.newContext({ viewport: DESKTOP, locale: "zh-CN" });
    const page = await context.newPage();
    page.setDefaultTimeout(60_000);
    try {
      await page.goto(`${base}/?mock=1&scene=s1`, { waitUntil: "load" });
      await page.locator(".side-feed").click();
      await page.waitForSelector(".feedpage .feed-card .hf-foot");
      expect(await opacityOf(page, ".hf:not(.hf-less) .hf-foot")).toBe(1);
      expect(await page.locator(".hf:not(.hf-less) .hf-foot button", { hasText: "不感兴趣" }).first().isVisible()).toBe(true);
    } finally {
      await context.close();
    }
  }, TIMEOUT);
});
