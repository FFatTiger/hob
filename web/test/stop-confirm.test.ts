import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser } from "./chrome.ts";

let server: ViteDevServer;
let browser: Browser;
let base: string;
const TIMEOUT = 90_000;

beforeAll(async () => {
  server = await createServer({ server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("测试服务器没有端口");
  base = `http://127.0.0.1:${address.port}`;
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
  it("任务卡停止钮需点两次确认，点别处或超时 3 秒恢复原样", async () => {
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

      // 点别处恢复原样
      await page.locator(".chead").click();
      expect(await stopBtn.textContent()).toBe("停止");

      // 超过 3 秒不点自动恢复原样
      await stopBtn.click();
      expect(await stopBtn.textContent()).toContain("确认停止");
      await page.waitForTimeout(3150);
      expect(await stopBtn.textContent()).toBe("停止");

      // 3 秒内再点一次才真正停止任务
      await stopBtn.click();
      expect(await stopBtn.textContent()).toContain("确认停止");
      await stopBtn.click();
      await page.waitForFunction(() => document.querySelectorAll(".jobcard .job-stop").length === 0);
    } finally {
      await context.close();
    }
  }, TIMEOUT);

  it("任务详情底部停止钮使用同一确认机制", async () => {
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

      await detailStop.click();
      await page.waitForFunction(() => !document.querySelector(".jd-comp .sendbtn.stop"));
    } finally {
      await context.close();
    }
  }, TIMEOUT);
});
