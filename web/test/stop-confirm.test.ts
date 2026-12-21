import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

let server: TestViteServer;
let browser: Browser;
let base: string;
const TIMEOUT = 90_000;

beforeAll(async () => {
  server = await startTestVite("hob-stop-confirm-vite-");
  base = server.url;
  browser = await launchTestBrowser();
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

async function openScene(page: Page) {
  await page.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
  await page.goto(`${base}/?mock=1&scene=job-after&lang=zh-CN`, { waitUntil: "load" });
  await page.waitForSelector(".jobcard .job-stop");
}

describe("任务停止二次确认", () => {
  it("任务卡停止钮需点两次确认，超过 4 秒不自动超时，支持显式取消和 Esc 取消并还焦", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
    const page = await context.newPage();
    page.setDefaultTimeout(60_000);
    try {
      await openScene(page);
      const stopBtn = page.locator(".jobcard .job-stop").first();
      expect(await stopBtn.textContent()).toContain("停止");

      // 第一次点击变成确认停止，任务仍在运行
      await stopBtn.click();
      expect(await stopBtn.textContent()).toContain("确认停止");
      expect(await page.locator(".jobcard .job-stop").count()).toBe(1);
      const cancelBtn = page.locator(".jobcard .job-stop-cancel").first();
      expect(await cancelBtn.isVisible()).toBe(true);

      // 等超过 4 秒仍处于确认态，不自动撤销
      await page.waitForTimeout(4100);
      expect(await stopBtn.textContent()).toContain("确认停止");
      expect(await cancelBtn.isVisible()).toBe(true);

      // 点显式「取消」恢复原样
      await cancelBtn.click();
      expect(await stopBtn.textContent()).toBe("停止");

      // Esc 取消确认并将焦点还回停止按钮
      await stopBtn.click();
      expect(await stopBtn.textContent()).toContain("确认停止");
      await page.keyboard.press("Escape");
      expect(await stopBtn.textContent()).toBe("停止");
      const focusedIsStop = await stopBtn.evaluate((el) => document.activeElement === el);
      expect(focusedIsStop).toBe(true);

      // 点别处恢复原样
      await stopBtn.click();
      expect(await stopBtn.textContent()).toContain("确认停止");
      await page.locator(".chead").click();
      expect(await stopBtn.textContent()).toBe("停止");

      // 再点一次确认才真正停止任务
      await stopBtn.click();
      expect(await stopBtn.textContent()).toContain("确认停止");
      await stopBtn.click();
      await page.waitForFunction(() => document.querySelectorAll(".jobcard .job-stop").length === 0);
    } finally {
      await context.close();
    }
  }, TIMEOUT);

  it("任务详情底部停止钮超过 4 秒仍保持确认，Esc 只取消确认不退出详情，点显式取消恢复", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
    const page = await context.newPage();
    page.setDefaultTimeout(60_000);
    try {
      await openScene(page);
      await page.locator(".jobcard").first().click();
      const detailStop = page.locator(".jd-comp .sendbtn.stop");
      await detailStop.waitFor();

      await detailStop.click();
      expect(await detailStop.textContent()).toContain("确认停止");
      expect(await detailStop.isVisible()).toBe(true);
      const cancelBtn = page.locator(".jd-comp .jd-stop-cancel");
      expect(await cancelBtn.isVisible()).toBe(true);

      await page.waitForTimeout(4100);
      expect(await detailStop.textContent()).toContain("确认停止");

      // Esc 只取消确认态并还焦，不退出任务详情页
      await page.keyboard.press("Escape");
      expect(await detailStop.isVisible()).toBe(true);
      expect(await detailStop.textContent()).not.toContain("确认停止");
      expect(await detailStop.evaluate((el) => document.activeElement === el)).toBe(true);

      // 显式取消
      await detailStop.click();
      await cancelBtn.click();
      expect(await detailStop.textContent()).not.toContain("确认停止");

      // 确认停止
      await detailStop.click();
      await detailStop.click();
      await page.waitForFunction(() => !document.querySelector(".jd-comp .sendbtn.stop"));
    } finally {
      await context.close();
    }
  }, TIMEOUT);
});
