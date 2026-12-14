import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright-core";
import { launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

let server: TestViteServer;
let browser: Browser;
let base: string;
const TIMEOUT = 90_000;

beforeAll(async () => {
  server = await startTestVite("hob-settings-ask-vite-");
  base = server.url;
  browser = await launchTestBrowser();
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

describe("设置页引导主助手代调真实浏览器交互", () => {
  it("桌面从首页进设置后点击顶部暖调横幅按钮，新建挂载对话并预填分区引导语且聚焦末尾；搜索无结果展示兜底按钮", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
    const page = await context.newPage();
    page.setDefaultTimeout(60_000);
    await page.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
    try {
      await page.goto(`${base}/?mock=1&scene=s1`, { waitUntil: "load" });
      await page.locator(".side-home").click();
      await page.waitForSelector("main.home");
      await page.locator(".rail-settings").click();
      await page.waitForSelector(".setmain-ask .setmain-ask-btn");
      await page.locator(".setnav .navrow", { hasText: "Webhook" }).click();
      await page.locator(".setmain-ask .setmain-ask-btn").click();

      const ta = page.locator("main.chat textarea.ta");
      await ta.waitFor();
      const state = await ta.evaluate((el: HTMLTextAreaElement) => ({
        value: el.value,
        focused: document.activeElement === el,
        selStart: el.selectionStart,
        selEnd: el.selectionEnd,
        hash: location.hash,
      }));
      expect(state).toEqual({
        value: "帮我调整「Webhook」里的设置：",
        focused: true,
        selStart: "帮我调整「Webhook」里的设置：".length,
        selEnd: "帮我调整「Webhook」里的设置：".length,
        hash: "#/chat/hob",
      });

      await page.locator(".rail-settings").click();
      await page.locator(".setnav-search input").fill("代理白名单");
      await page.locator(".setnav-empty-action").click();
      await ta.waitFor();
      expect(await ta.inputValue()).toBe("帮我找一下和「代理白名单」相关的设置，并按我的需要调整：");
    } finally {
      await context.close();
    }
  }, TIMEOUT);

  it("手机一级列表有输入词时收起顶部横幅，无结果时展示兜底按钮并可直达主助手对话", async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "zh-CN", isMobile: true, hasTouch: true });
    const page = await context.newPage();
    page.setDefaultTimeout(60_000);
    await page.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
    try {
      await page.goto(`${base}/?mock=1&scene=s1#/settings`, { waitUntil: "load" });
      await page.waitForSelector(".set-mask-banner");
      expect(await page.locator(".set-mask-banner").count()).toBe(1);

      const input = page.locator(".setnav-search input");
      await input.fill("通知");
      expect(await page.locator(".set-mask-banner").count()).toBe(0);
      expect(await page.locator(".setnav-empty-action").count()).toBe(0);

      await input.fill("不存在的项");
      await page.waitForSelector(".setnav-empty-action");
      expect(await page.locator(".set-mask-banner").count()).toBe(0);

      await page.locator(".setnav-empty-action").click();
      const ta = page.locator(".mpane.chat textarea.ta");
      await ta.waitFor();
      const state = await ta.evaluate((el: HTMLTextAreaElement) => ({
        value: el.value,
        focused: document.activeElement === el,
        selStart: el.selectionStart,
      }));
      expect(state).toEqual({
        value: "帮我找一下和「不存在的项」相关的设置，并按我的需要调整：",
        focused: true,
        selStart: "帮我找一下和「不存在的项」相关的设置，并按我的需要调整：".length,
      });
    } finally {
      await context.close();
    }
  }, TIMEOUT);

  it("未配置对话模型时桌面与手机均隐藏引导入口，且搜索无结果仅保留「没有匹配的设置」", async () => {
    const emptyBootstrap = {
      assistants: [{
        id: "hob",
        name: "Hob",
        duty: "主助手",
        sprite: "hob",
        primary: true,
        pinned: true,
        hidden: false,
        notify: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        unread: 0,
        busy: false,
      }],
      assistantTopics: [],
      jobs: [],
      routines: [],
      approvals: [],
      drafts: [],
      cards: [],
      homeSuggestions: [],
      settings: {
        revision: 1,
        settings: {
          general: { theme: "light", locale: "zh-CN", timezone: "UTC", proxy: "", noProxy: "", aboutYou: { name: "", language: "", notes: "" }, avatarSeries: "flame" },
          providers: [],
          models: { roster: [], conversation: { ref: "", thinking: "low" }, work: { ref: "", thinking: "high" } },
          image: { source: "off" },
          search: [],
          work: { maxJobs: 2, jobStallMinutes: 15, routerStallMinutes: 6 },
          push: { email: "" },
        },
      },
    };
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      const mobile = viewport.width < 768;
      const context = await browser.newContext({ viewport, locale: "zh-CN", isMobile: mobile, hasTouch: mobile });
      const page = await context.newPage();
      page.setDefaultTimeout(60_000);
      await page.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
      await page.route("**/api/**", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/api/me") return route.fulfill({ json: {} });
        if (url.pathname === "/api/bootstrap") return route.fulfill({ json: emptyBootstrap });
        if (url.pathname === "/api/groups" || url.pathname === "/api/projects") return route.fulfill({ json: [] });
        if (url.pathname === "/api/events") return route.fulfill({ status: 200, contentType: "text/event-stream", body: "" });
        return route.fulfill({ json: {} });
      });
      try {
        await page.goto(`${base}/#/settings${mobile ? "" : "/general"}`, { waitUntil: "load" });
        await page.waitForSelector(".setnav-search input");
        expect(await page.locator(".setmain-ask, .set-mask-banner").count()).toBe(0);

        await page.locator(".setnav-search input").fill("不存在的项");
        await page.waitForSelector(".setnav-empty");
        expect((await page.locator(".setnav-empty").textContent())?.trim()).toBe("没有匹配的设置");
        expect(await page.locator(".setnav-empty-action").count()).toBe(0);
      } finally {
        await context.close();
      }
    }
  }, TIMEOUT);
});
