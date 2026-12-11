import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser } from "playwright-core";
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

describe("设置页错误提示在重新修改时清除", () => {
  it("输入无效内容报错后，再次修改该项时错误文字立即清掉", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
    const page = await context.newPage();
    page.setDefaultTimeout(60_000);
    try {
      await page.goto(`${base}/?mock=1&lang=zh-CN#/settings/general`, { waitUntil: "load" });
      const tzInput = page.locator(".tz input");
      await tzInput.waitFor();
      await tzInput.fill("Invalid/Zone");
      await tzInput.blur();
      await page.locator(".tz .badline").waitFor();
      expect(await page.locator(".tz .badline").textContent()).toContain("时区无效");

      await tzInput.fill("Asia");
      expect(await page.locator(".tz .badline").count()).toBe(0);
    } finally {
      await context.close();
    }
  }, TIMEOUT);
});
