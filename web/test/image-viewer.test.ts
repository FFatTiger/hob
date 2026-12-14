import { afterAll, beforeAll, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

let server: TestViteServer;
let browser: Browser;

beforeAll(async () => {
  server = await startTestVite("hob-viewer-");
  browser = await launchTestBrowser();
});
afterAll(async () => { await browser?.close(); await server?.close(); });

async function open(page: Page, scene: string) {
  page.setDefaultTimeout(15_000);
  await page.goto(`${server.url}/?mock=1&lang=zh-CN&scene=${scene}#/chat/hob`);
}

it("折叠相册定位到同一对话里的第 5 张，按钮和键盘翻到头就停", async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  try {
    await open(page, "bubbles");
    await page.locator('[data-item-id="bubble-album-4"] .album-stack').click();
    const count = page.locator(".iv-count");
    const prev = page.getByRole("button", { name: "上一张" });
    const next = page.getByRole("button", { name: "下一张" });
    expect(await count.innerText()).toBe("5 / 8");
    await page.waitForFunction(() => [...document.querySelectorAll<HTMLImageElement>(".iv-preload")].filter(img => img.naturalWidth).length === 2);
    await next.click();
    expect(await count.innerText()).toBe("6 / 8");
    expect(await page.locator(".iv-img").getAttribute("src")).toBe("/mock/photo2.jpg");
    await prev.click();
    for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowLeft");
    expect(await count.innerText()).toBe("1 / 8");
    expect(await prev.isDisabled()).toBe(true);
    for (let i = 0; i < 8; i++) await page.keyboard.press("ArrowRight");
    expect(await count.innerText()).toBe("8 / 8");
    expect(await next.isDisabled()).toBe(true);
    await page.keyboard.press("Escape");
    await page.locator(".iv").waitFor({ state: "detached" });
    await open(page, "image");
    await page.locator(".igen-img").click();
    await page.locator(".iv-img").waitFor();
    expect(await page.locator(".iv-count, .iv-nav").count()).toBe(0);
  } finally { await page.close(); }
}, 60_000);

it("手机铺满时跟手横滑，放大时只移动，换页重置缩放", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, reducedMotion: "reduce" });
  try {
    await open(page, "bubbles");
    await page.locator('[data-item-id="bubble-album-4"] .album-stack').tap();
    const count = page.locator(".iv-count");
    const percent = page.locator(".iv-pct");
    const fit = await percent.innerText();
    const cdp = await page.context().newCDPSession(page);
    async function swipe(zoomed: boolean) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 300, y: 420 }] });
      for (const x of [240, 180, 100]) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: 420 }] });
      await expect.poll(() => page.locator(".iv-page:not([inert])").evaluate(el => Math.round(el.getBoundingClientRect().left))).toBe(zoomed ? 0 : -200);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    }
    await page.getByRole("button", { name: "放大", exact: true }).tap();
    expect(await percent.innerText()).not.toBe(fit);
    await swipe(true);
    expect(await count.innerText()).toBe("5 / 8");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowLeft");
    expect(await percent.innerText()).toBe(fit);
    await swipe(false);
    expect(await count.innerText()).toBe("6 / 8");
  } finally { await page.close(); }
}, 60_000);
