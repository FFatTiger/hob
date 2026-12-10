import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser } from "./chrome.ts";

interface Probe {
  __renders: { items: number; staticItems: number; groupItems: number };
  __tick: () => void;
  __updateJobDone: () => void;
}

let server: ViteDevServer;
let browser: Browser;
let page: Page;
const BROWSER_TEST_TIMEOUT = 90_000;

beforeAll(async () => {
  server = await createServer({ server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  browser = await launchTestBrowser();
  page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: "zh-CN" });
  page.setDefaultTimeout(60_000);
  page.setDefaultNavigationTimeout(60_000);
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

async function openFixture() {
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("测试服务器没有端口");
  await page.goto(`http://127.0.0.1:${address.port}/test/chat-rerender-fixture.html?mock=1&scene=s1`);
  await page.waitForSelector("textarea.ta");
  await page.waitForSelector("#isolated-list [data-item-id]");
  await page.waitForSelector("#static-list [data-item-id]");
  await page.waitForSelector("#isolated-group-list [data-item-id]");
}

describe("聊天页按需订阅与渲染隔离", () => {
  it("输入框打字不重画消息列表；tick 只刷新进行中的任务卡", async () => {
    await page.clock.install();
    await openFixture();
    const initial = await page.evaluate(() => (window as unknown as Probe).__renders);
    expect(initial.items).toBe(1);
    expect(initial.staticItems).toBe(1);
    expect(initial.groupItems).toBe(1);

    const ta = page.locator("textarea.ta");
    await ta.click();
    await page.keyboard.type("连续输入一段话");
    await page.waitForTimeout(80);

    const afterTyping = await page.evaluate(() => (window as unknown as Probe).__renders);
    expect(afterTyping.items).toBe(initial.items);
    expect(afterTyping.staticItems).toBe(initial.staticItems);
    expect(afterTyping.groupItems).toBe(initial.groupItems);

    const beforeTick = await page.locator("#isolated-list #job-job-running .stline").innerText();
    await page.clock.fastForward(60_000);
    await page.evaluate(() => (window as unknown as Probe).__tick());
    await page.waitForTimeout(80);

    const afterTickText = await page.locator("#isolated-list #job-job-running .stline").innerText();
    expect(afterTickText).not.toBe(beforeTick);

    // 只有包含 running 任务的列表发生子卡重画；已结束任务卡和群消息列表完全不动
    const afterTick = await page.evaluate(() => (window as unknown as Probe).__renders);
    expect(afterTick.staticItems).toBe(initial.staticItems);
    expect(afterTick.groupItems).toBe(initial.groupItems);

    // 单个任务变化只更新该卡，不触发无关列表重绘
    await page.evaluate(() => (window as unknown as Probe).__updateJobDone());
    await page.waitForFunction(() => document.querySelector("#isolated-list #job-job-done .jt")?.textContent === "已完成任务-改");
    const afterJobUpdate = await page.evaluate(() => (window as unknown as Probe).__renders);
    expect(afterJobUpdate.groupItems).toBe(initial.groupItems);
  }, BROWSER_TEST_TIMEOUT);
});
