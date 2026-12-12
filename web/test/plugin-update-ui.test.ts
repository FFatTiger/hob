import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

let server: TestViteServer;
let browser: Browser;
let page: Page;
let baseUrl: string;

beforeAll(async () => {
  server = await startTestVite("hob-plugin-update-vite-");
  baseUrl = server.url;
  browser = await launchTestBrowser();
  page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  page.setDefaultTimeout(30_000);
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

describe("插件更新提示与详情页更新交互", () => {
  it("竖栏「插件」、插件列表与详情页显示有新版本，点击更新后消失", async () => {
    await page.goto(`${baseUrl}/?mock=1&lang=zh-CN`);

    const pluginItem = page.locator(".rail-plugins");
    await expect.poll(() => pluginItem.locator(".rail-dot").count()).toBe(1);

    await pluginItem.click();
    const githubNavRow = page.locator(".plugin-navrow", { hasText: "GitHub" });
    await expect.poll(() => githubNavRow.locator(".update-dot").getAttribute("title")).toBe("有新版本 1.2.0");

    await githubNavRow.click();
    const updateRow = page.locator(".plugin-update-row");
    await expect.poll(() => updateRow.isVisible()).toBe(true);
    expect(await updateRow.textContent()).toContain("有新版本 1.2.0");

    await updateRow.getByRole("button", { name: "更新" }).click();
    await expect.poll(() => updateRow.count()).toBe(0);
    await expect.poll(() => githubNavRow.locator(".update-dot").count()).toBe(0);

    await expect.poll(() => pluginItem.locator(".rail-dot").count()).toBe(0);
  });
});
