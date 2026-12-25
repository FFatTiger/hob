import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

let server: TestViteServer;
let browser: Browser;
beforeAll(async () => {
  server = await startTestVite("hob-settings-save-", { server: { port: 31503, strictPort: true, proxy: {} } });
  browser = await launchTestBrowser();
});
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

async function callCount(page: Page) {
  return page.evaluate(() => (window as any).settingsTest.calls.length);
}
async function release(page: Page) {
  await page.evaluate(() => (window as any).settingsTest.release());
}

describe("设置控件保存期间", () => {
  it("不同开关和同一开关可连续点击；只写改动字段且等待前一请求确认", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
    try {
      await page.goto(`${server.url}/test/settings-save-fixture.html`);
      const followUp = page.getByRole("button", { name: "推荐提问", exact: true });
      const home = page.getByRole("button", { name: "首页推荐", exact: true });
      await followUp.waitFor();
      const initial = await followUp.getAttribute("aria-pressed");
      await followUp.click();
      expect(await followUp.getAttribute("aria-pressed")).not.toBe(initial);
      expect(await home.isEnabled()).toBe(true);
      await home.click();
      expect(await home.getAttribute("aria-pressed")).toBe("false");
      await followUp.click();
      expect(await followUp.getAttribute("aria-pressed")).toBe(initial);
      expect(await callCount(page)).toBe(1);
      expect(await page.locator(".setmain :disabled").count()).toBe(0);
      await release(page);
      await page.waitForFunction(() => (window as any).settingsTest.calls.length === 2);
      const calls = await page.evaluate(() => (window as any).settingsTest.calls);
      expect(calls[0].patch).toEqual({ general: { background: { followUp: false } } });
      expect(calls[1].patch).toEqual({ general: { background: { homeSuggestions: false } } });
      expect(calls[1].revision).toBe(calls[0].revision + 1);
      expect(await followUp.getAttribute("aria-pressed")).toBe(initial);
      expect(await home.getAttribute("aria-pressed")).toBe("false");
      await release(page);
      await page.waitForFunction(() => (window as any).settingsTest.calls.length === 3);
      await release(page);
    } finally { await page.close(); }
  }, 90_000);

  it("灵感开关只写自己这一项", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
    try {
      await page.goto(`${server.url}/test/settings-save-fixture.html`);
      const ideas = page.getByRole("button", { name: "灵感", exact: true });
      await ideas.waitFor();
      await ideas.click();
      expect(await ideas.getAttribute("aria-pressed")).toBe("false");
      expect(await page.evaluate(() => (window as any).settingsTest.calls.at(-1).patch)).toEqual({ general: { background: { ideas: false } } });
      await release(page);
    } finally { await page.close(); }
  }, 90_000);

  it("外观保存不锁语言，清理一项不锁其他项", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
    try {
      await page.goto(`${server.url}/test/settings-save-fixture.html`);
      await page.waitForFunction(() => Boolean((window as any).settingsTest));
      await page.evaluate(() => (window as any).settingsTest.section("appearance"));
      await page.getByRole("radio", { name: "深色", exact: true }).click();
      expect(await page.getByRole("radio", { name: "English", exact: true }).isEnabled()).toBe(true);
      await page.getByRole("radio", { name: "浅色", exact: true }).click();
      expect(await page.evaluate(() => (window as any).settingsTest.state().theme)).toBe("light");
      await release(page);
      await page.waitForFunction(() => (window as any).settingsTest.calls.length === 2);
      await release(page);
      await page.evaluate(() => (window as any).settingsTest.section("storage"));
      const cleanup = page.getByRole("switch", { name: "自动清理", exact: true });
      await cleanup.waitFor();
      if (await cleanup.getAttribute("aria-checked") === "false") {
        await cleanup.click();
        await page.waitForFunction(() => (window as any).settingsTest.calls.length === 3);
        await release(page);
      }
      const cache = page.getByRole("checkbox", { name: "缓存自动清理", exact: true });
      const before = await cache.isChecked();
      await cache.click();
      expect(await cache.isChecked()).toBe(!before);
      expect(await page.getByRole("checkbox", { name: "任务工作目录自动清理", exact: true }).isEnabled()).toBe(true);
      expect(await cleanup.isEnabled()).toBe(true);
      await page.waitForFunction(() => (window as any).settingsTest.calls.at(-1)?.patch.cleanup?.cache !== undefined);
      const lastPatch = await page.evaluate(() => (window as any).settingsTest.calls.at(-1).patch);
      expect(lastPatch).toEqual({ cleanup: { cache: !before } });
      await release(page);
    } finally { await page.close(); }
  }, 90_000);
});
