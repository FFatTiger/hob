// 469：手机长按长消息：浮起气泡内部可滚且不关菜单；「选择文字」打开全屏阅读页（不预先全选、自由滚动、原生选字、复制全部、关闭与返回键）；对话列表滚动照旧关菜单。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };
const TIMEOUT = 90_000;

let server: TestViteServer;
let browser: Browser;
let base: string;

async function newPhonePage() {
  const ctx = await browser.newContext({ viewport: PHONE, hasTouch: true, isMobile: true, locale: "zh-CN" });
  const page = await ctx.newPage();
  page.setDefaultTimeout(30_000);
  await page.addInitScript(() => {
    localStorage.setItem("hob.push-prompt-dismissed", "1");
    (window as unknown as { __copied?: string }).__copied = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as unknown as { __copied?: string }).__copied = text;
        },
      },
    });
  });
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("Emulation.setEmulatedMedia", {
    features: [
      { name: "hover", value: "none" },
      { name: "pointer", value: "coarse" },
    ],
  });
  expect(await page.evaluate(() => matchMedia("(hover: none)").matches)).toBe(true);
  return { ctx, page };
}

/** 模拟触屏长按指定消息气泡直到菜单弹出。 */
async function longPressBubble(page: Page, itemId: string, pointerId = 10, release = true) {
  await page.locator(`[data-item-id="${itemId}"]`).scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
  await page.evaluate(
    ({ id, pid }) => {
      const row = document.querySelector<HTMLElement>(`[data-item-id="${id}"]`)!;
      const bubble = row.querySelector<HTMLElement>(".b, .u")!;
      const r = bubble.getBoundingClientRect();
      const x = r.left + Math.min(48, r.width / 2);
      const y = Math.max(80, Math.min(window.innerHeight - 120, r.top + Math.min(40, r.height / 2)));
      bubble.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: pid, pointerType: "touch", clientX: x, clientY: y }));
    },
    { id: itemId, pid: pointerId },
  );
  await page.waitForSelector(".message-popup-menu", { timeout: 5000 });
  if (!release) return;
  await page.evaluate((pid) => {
    document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: pid, pointerType: "touch" }));
  }, pointerId);
}

beforeAll(async () => {
  server = await startTestVite("hob-mobile-long-press-");
  base = server.url;
  browser = await launchTestBrowser();
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

describe("手机长按长消息与全屏文字阅读页", () => {
  it("长消息浮起后内部可滚到底且菜单不关，滚动对话列表照旧收起", async () => {
    const { ctx, page } = await newPhonePage();
    try {
      await page.goto(`${base}/?mock=1&lang=zh-CN&scene=long-message#/chat/hob`, { waitUntil: "load" });
      await page.waitForSelector('[data-item-id="long-reply"] .b');

      await longPressBubble(page, "long-reply", 1);

      const lifted = await page.evaluate(() => {
        const el = document.querySelector<HTMLElement>(".message-lifted")!;
        const cs = getComputedStyle(el);
        return {
          scrollableClass: el.classList.contains("message-scrollable"),
          overflowY: cs.overflowY,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
        };
      });
      expect(lifted.scrollableClass).toBe(true);
      expect(lifted.overflowY).toBe("auto");
      expect(lifted.scrollHeight).toBeGreaterThan(lifted.clientHeight + 100);

      // 选中一段文字并在浮起气泡内部滚动到底：菜单不关，选中不丢
      const afterInternalScroll = await page.evaluate(async () => {
        const el = document.querySelector<HTMLElement>(".message-lifted")!;
        const firstP = el.querySelector("p");
        if (firstP?.firstChild) {
          const range = document.createRange();
          range.setStart(firstP.firstChild, 0);
          range.setEnd(firstP.firstChild, Math.min(10, firstP.firstChild.textContent?.length ?? 0));
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
        }
        el.scrollTop = el.scrollHeight - el.clientHeight;
        el.dispatchEvent(new Event("scroll"));
        await new Promise((r) => setTimeout(r, 240));
        const menu = document.querySelector<HTMLElement>(".message-popup-menu:popover-open");
        return {
          atBottom: el.scrollTop + el.clientHeight >= el.scrollHeight - 2,
          scrollTop: el.scrollTop,
          menuOpen: Boolean(menu && !menu.classList.contains("closing")),
          selection: window.getSelection()?.toString() ?? "",
        };
      });
      expect(afterInternalScroll.atBottom).toBe(true);
      expect(afterInternalScroll.scrollTop).toBeGreaterThan(100);
      expect(afterInternalScroll.menuOpen).toBe(true);
      expect(afterInternalScroll.selection.length).toBeGreaterThan(0);

      // 滚动对话列表本身：浮起的气泡与菜单照旧关闭
      await page.evaluate(() => {
        const list = document.querySelector<HTMLElement>(".mmsgs")!;
        list.scrollTop = Math.max(0, list.scrollTop - 120);
        list.dispatchEvent(new Event("scroll"));
      });
      await page.waitForFunction(() => !document.querySelector(".message-popup-menu"), { timeout: 3000 });
      expect(await page.locator(".message-lifted").count()).toBe(0);
    } finally {
      await ctx.close();
    }
  }, TIMEOUT);

  it("长按唤起菜单时按着不放不能选字，松手后浮起的气泡才可以选字", async () => {
    const { ctx, page } = await newPhonePage();
    try {
      await page.goto(`${base}/?mock=1&lang=zh-CN&scene=long-message#/chat/hob`, { waitUntil: "load" });
      await page.waitForSelector('[data-item-id="long-reply"] .b');
      await longPressBubble(page, "long-reply", 3, false);
      const selectAt = () => page.evaluate(() => getComputedStyle(document.querySelector<HTMLElement>(".message-lifted p")!).userSelect);
      expect(await selectAt()).toBe("none");
      await page.evaluate(() => document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 3, pointerType: "touch" })));
      expect(await selectAt()).toBe("text");
    } finally {
      await ctx.close();
    }
  }, TIMEOUT);

  it("「选择文字」打开全屏阅读页：不预先全选、自由滚动且选字不丢、复制全部、关闭与返回键", async () => {
    const { ctx, page } = await newPhonePage();
    try {
      await page.goto(`${base}/?mock=1&lang=zh-CN&scene=long-message#/chat/hob`, { waitUntil: "load" });
      await page.waitForSelector('[data-item-id="long-reply"] .b');

      await longPressBubble(page, "long-reply", 2);
      await page.locator(".message-popup-menu button", { hasText: "选择文字" }).click();

      await page.waitForSelector(".tr .tr-body");
      // 菜单已关闭，不会盖在阅读页上
      expect(await page.locator(".message-popup-menu").count()).toBe(0);

      // 打开时不预先全选，且按现有 Markdown 渲染并可自由滚动
      const initial = await page.evaluate(() => {
        const body = document.querySelector<HTMLElement>(".tr-body")!;
        return {
          selection: window.getSelection()?.toString() ?? "",
          hasHeading: Boolean(body.querySelector(".tr-md h2")),
          hasCode: Boolean(body.querySelector(".tr-md pre code")),
          scrollHeight: body.scrollHeight,
          clientHeight: body.clientHeight,
          userSelect: getComputedStyle(body).userSelect,
        };
      });
      expect(initial.selection).toBe("");
      expect(initial.hasHeading).toBe(true);
      expect(initial.hasCode).toBe(true);
      expect(initial.scrollHeight).toBeGreaterThan(initial.clientHeight + 100);
      expect(initial.userSelect).toBe("text");

      // 在全屏页里选一段文字再往下滚到底：选中保持不丢失
      const afterReaderScroll = await page.evaluate(async () => {
        const body = document.querySelector<HTMLElement>(".tr-body")!;
        const p = body.querySelector("p")!;
        const range = document.createRange();
        range.setStart(p.firstChild!, 0);
        range.setEnd(p.firstChild!, Math.min(12, p.firstChild!.textContent?.length ?? 0));
        const sel = window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
        body.scrollTop = body.scrollHeight - body.clientHeight;
        body.dispatchEvent(new Event("scroll"));
        await new Promise((r) => setTimeout(r, 100));
        return {
          atBottom: body.scrollTop + body.clientHeight >= body.scrollHeight - 2,
          selection: window.getSelection()?.toString() ?? "",
        };
      });
      expect(afterReaderScroll.atBottom).toBe(true);
      expect(afterReaderScroll.selection.length).toBeGreaterThan(0);

      // 顶栏右边「复制全部」复制整条原文并反馈「已复制」
      const copyBtn = page.locator(".tr-head .tr-copy");
      expect(await copyBtn.textContent()).toContain("复制全部");
      await copyBtn.click();
      await expect.poll(() => copyBtn.textContent()).toContain("已复制");
      const copied = await page.evaluate(() => (window as unknown as { __copied?: string }).__copied ?? "");
      expect(copied).toContain("秋季两天一晚山脊徒步与露营清单");
      expect(copied).toContain("结尾核对：出发前一晚再查一次山顶风速与日落时间。");

      // 顶栏左边关闭按钮关闭阅读页
      await page.locator('.tr-head button[aria-label="关闭"]').click();
      await page.locator(".tr").waitFor({ state: "detached", timeout: 3000 });

      // 再打开一次，走浏览器后退（手机返回键 / 侧滑）只关阅读页、留在对话里
      await longPressBubble(page, "long-reply", 3);
      await page.locator(".message-popup-menu button", { hasText: "选择文字" }).click();
      await page.waitForSelector(".tr .tr-body");
      await page.evaluate(() => history.back());
      await page.locator(".tr").waitFor({ state: "detached", timeout: 3000 });
      expect(await page.locator('[data-item-id="long-reply"]').isVisible()).toBe(true);
    } finally {
      await ctx.close();
    }
  }, TIMEOUT);

  it("用户消息显示原文，带内嵌卡片的助手回复退回成纯文本，其余菜单项与左滑回复不变", async () => {
    const { ctx, page } = await newPhonePage();
    try {
      await page.goto(`${base}/?mock=1&lang=zh-CN&scene=long-message#/chat/hob`, { waitUntil: "load" });
      await page.waitForSelector('[data-item-id="long-user"] .u');

      // 用户消息：保留原文与换行，不按 Markdown 解析
      await longPressBubble(page, "long-user", 4);
      await page.locator(".message-popup-menu button", { hasText: "选择文字" }).click();
      await page.waitForSelector(".tr .tr-plain");
      const userPlain = await page.locator(".tr .tr-plain").textContent();
      expect(userPlain).toContain("保留 **原文星号** 不要渲染");
      expect(await page.locator(".tr strong").count()).toBe(0);
      await page.locator('.tr-head button[aria-label="关闭"]').click();
      await page.locator(".tr").waitFor({ state: "detached", timeout: 3000 });

      // 带卡片的助手回复：卡片退回为纯文本
      await longPressBubble(page, "long-card-a", 5);
      await page.locator(".message-popup-menu button", { hasText: "选择文字" }).click();
      await page.waitForSelector(".tr .tr-md");
      const cardText = await page.locator(".tr .tr-md").textContent();
      expect(cardText).toContain("北岭环线概览");
      expect(cardText).toContain("营地海拔 2100 米");
      expect(await page.locator(".tr .inline-card").count()).toBe(0);
      await page.locator('.tr-head button[aria-label="关闭"]').click();
      await page.locator(".tr").waitFor({ state: "detached", timeout: 3000 });

      // 菜单其余项：回复、收藏
      await longPressBubble(page, "long-user", 6);
      await page.locator(".message-popup-menu button", { hasText: "回复" }).click();
      await page.waitForSelector(".comp-quote");
      expect(await page.locator(".comp-quote .quote").textContent()).toContain("第一行：请按两天一晚准备");
      await page.locator('.comp-quote button[title="取消引用"]').click();
      await page.locator(".comp-quote").waitFor({ state: "detached", timeout: 3000 });

      // 左滑回复照旧工作
      await page.locator('[data-item-id="long-intro-a"]').scrollIntoViewIfNeeded();
      await page.waitForTimeout(100);
      await page.evaluate(() => {
        const el = document.querySelector<HTMLElement>('[data-item-id="long-intro-a"]')!;
        const r = el.getBoundingClientRect();
        const x = r.left + r.width * 0.7;
        const y = r.top + r.height * 0.5;
        el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 7, pointerType: "touch", clientX: x, clientY: y }));
        el.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 7, pointerType: "touch", clientX: x - 30, clientY: y }));
        el.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 7, pointerType: "touch", clientX: x - 90, clientY: y }));
        el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 7, pointerType: "touch", clientX: x - 90, clientY: y }));
      });
      await page.waitForSelector(".comp-quote");
      expect(await page.locator(".comp-quote .quote").textContent()).toContain("收到，我先把概览");
    } finally {
      await ctx.close();
    }
  }, TIMEOUT);

  it("桌面端不受影响：仍使用悬停工具行，不触发触屏长按菜单", async () => {
    const ctx = await browser.newContext({ viewport: DESKTOP, locale: "zh-CN" });
    const page = await ctx.newPage();
    page.setDefaultTimeout(30_000);
    try {
      await page.goto(`${base}/?mock=1&lang=zh-CN&scene=long-message#/chat/hob`, { waitUntil: "load" });
      await page.waitForSelector('[data-item-id="long-reply"] .b');
      expect(await page.locator('[data-item-id="long-reply"] .tools button[aria-label="复制"]').count()).toBe(1);
      expect(await page.locator(".message-popup-menu").count()).toBe(0);
    } finally {
      await ctx.close();
    }
  }, TIMEOUT);
});
