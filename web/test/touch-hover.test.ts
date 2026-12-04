// 346：首页动态那一行的操作（聊聊 / 收藏 / 不感兴趣）在触屏上一直显示、能点；有鼠标时还是悬停才出现。
// 光给 hasTouch 不够：Chrome 的触摸模拟不一定把 hover 报成 none，用 CDP 明确指定。
// 手机壳不画首页（App.tsx 的 narrow 分支直接返回列表页），所以这里挂的是首页模块自己的 fixture。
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

describe("没有悬停的手机", () => {
  it("动态那一行的操作一直显示，标题没被挤掉，点「不感兴趣」真的生效", async () => {
    await phone.goto(`${base}/test/home-feed-fixture.html?mock=1&scene=s1`, { waitUntil: "load" });
    await phone.waitForSelector(".hf-actions");
    // fixture 没有 viewport meta，不能开 isMobile：那样布局宽度会按 980 算，测的就不是手机宽度了
    expect(await phone.evaluate(() => innerWidth)).toBe(PHONE.width);
    expect(await opacityOf(phone, ".hf:not(.hf-less) .hf-actions")).toBe(1);

    const row = phone.locator(".hf:not(.hf-less)").nth(1);
    // 操作落在名字右边、正文框里：不压住名字，也不溢出正文
    const boxes = await row.evaluate((el) => {
      const box = (selector: string) => el.querySelector(selector)!.getBoundingClientRect();
      const name = box(".hf-name");
      const acts = box(".hf-actions");
      return { nameRight: name.right, actsLeft: acts.left, actsRight: acts.right, bodyRight: box(".hf-body").right };
    });
    expect(boxes.nameRight).toBeLessThanOrEqual(boxes.actsLeft + 0.5);
    expect(boxes.actsRight).toBeLessThanOrEqual(boxes.bodyRight + 0.5);

    const less = await phone.locator(".hf-less").count();
    await row.locator(".hf-actions button", { hasText: "不感兴趣" }).click();
    await phone.waitForFunction((n) => document.querySelectorAll(".hf-less").length === n + 1, less);
    expect(await phone.locator(".hf-less .hf-undo").count()).toBeGreaterThan(0);
  }, TIMEOUT);
});

describe("有悬停的电脑", () => {
  it("动态那一行的操作平时隐藏，鼠标移上去才出现", async () => {
    const context = await browser.newContext({ viewport: DESKTOP, locale: "zh-CN" });
    const page = await context.newPage();
    page.setDefaultTimeout(60_000);
    try {
      await page.goto(`${base}/test/home-feed-fixture.html?mock=1&scene=s1`, { waitUntil: "load" });
      await page.waitForSelector(".hf-actions");
      expect(await opacityOf(page, ".hf:not(.hf-less) .hf-actions")).toBe(0);
      await page.locator(".hf:not(.hf-less)").first().hover();
      await page.waitForFunction(() => {
        const el = document.querySelector<HTMLElement>(".hf:not(.hf-less) .hf-actions");
        return el !== null && Number(getComputedStyle(el).opacity) === 1;
      });
      // 移开又收起来
      await page.locator(".home-head").hover();
      await page.waitForFunction(() => {
        const el = document.querySelector<HTMLElement>(".hf:not(.hf-less) .hf-actions");
        return el !== null && Number(getComputedStyle(el).opacity) === 0;
      });
    } finally {
      await context.close();
    }
  }, TIMEOUT);
});
