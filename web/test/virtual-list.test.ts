import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser } from "./chrome.ts";

const TIMEOUT = 60_000;
let server: ViteDevServer;
let browser: Browser;
let base: string;
let cacheDir: string;

beforeAll(async () => {
  // 每个文件用自己的依赖缓存，免得并发时几个 vite 服务互相顶掉预构建结果（504 Outdated Optimize Dep）
  cacheDir = mkdtempSync(join(tmpdir(), "hob-virtual-list-vite-"));
  server = await createServer({ cacheDir, server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  const addr = server.httpServer!.address();
  if (!addr || typeof addr === "string") throw new Error("no vite port");
  base = `http://127.0.0.1:${addr.port}`;
  browser = await launchTestBrowser();
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
  if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
});

async function newDesktopPage(): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  const page = await ctx.newPage();
  await page.goto(`${base}/test/virtual-list-fixture.html`, { waitUntil: "load" });
  await page.evaluate(() => window.__virt!.mount("desktop"));
  await page.waitForSelector(".msgs .vrow");
  return page;
}

describe("VirtualList 消息列表虚拟化不变量", () => {
  it("桌面长对话 DOM 数量有界、向上翻页位置不跳、上方异步撑高不抖、流式输出贴底、跳转定位及工具引用正常", async () => {
    const page = await newDesktopPage();
    try {
      // 1. 初始渲染 240 条消息：只渲染可见窗口，停在底部
      const initStats = await page.evaluate(() => {
        const el = document.querySelector(".msgs")!;
        return {
          vrows: document.querySelectorAll(".msgs .vrow").length,
          gapBottom: el.scrollHeight - el.scrollTop - el.clientHeight,
          hasLast: Boolean(document.querySelector('[data-item-id="m-399"]')),
        };
      });
      expect(initStats.vrows).toBeLessThan(60);
      expect(initStats.gapBottom).toBeLessThan(4);
      expect(initStats.hasLast).toBe(true);

      // 2. 滚到顶部附近，触发向上翻页：记录可见首条元素位置，加载更早 50 条（含表格、代码块等变高消息），位置差 < 2px
      const countBeforeScroll = await page.evaluate(() => window.__virt!.getItemsCount());
      await page.evaluate(() => {
        const el = document.querySelector(".msgs")!;
        el.scrollTop = 100;
      });
      // 滚到顶部附近会触发自动加载更早消息；拼接后锚点让位会把滚动位置推离顶部，
      // 所以不能拿「回到顶部附近」当等待条件，等自动加载真的发生再记录锚点
      await page.waitForFunction((c) => window.__virt!.getItemsCount() > c, countBeforeScroll);
      await page.waitForTimeout(200);
      const anchorBefore = await page.evaluate(() => {
        const el = document.querySelector(".msgs")!;
        const top = el.getBoundingClientRect().top;
        const vis = [...el.querySelectorAll<HTMLElement>("[data-item-id]")].find((n) => n.getBoundingClientRect().bottom > top + 20)!;
        return { id: vis.dataset.itemId!, top: vis.getBoundingClientRect().top, count: window.__virt!.getItemsCount() };
      });
      await page.evaluate(() => window.__virt!.triggerOlder());
      await page.waitForFunction((c) => window.__virt!.getItemsCount() > c, anchorBefore.count);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const anchorAfter = await page.evaluate((id) => {
        const node = document.querySelector<HTMLElement>(`[data-item-id="${id}"]`);
        return node ? node.getBoundingClientRect().top : null;
      }, anchorBefore.id);
      expect(anchorAfter).not.toBeNull();
      expect(Math.abs(anchorAfter! - anchorBefore.top)).toBeLessThan(2);

      // 3. 在非底部区域模拟上方屏幕外一条消息异步撑高（图片/表格/代码块晚加载），可见锚点位置差 < 2px
      await page.evaluate(() => {
        const el = document.querySelector(".msgs")!;
        el.scrollTop = Math.min(el.scrollTop + 400, el.scrollHeight - el.clientHeight - 400);
      });
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const midTarget = await page.evaluate(() => {
        const el = document.querySelector(".msgs")!;
        const elTop = el.getBoundingClientRect().top;
        const rows = [...el.querySelectorAll<HTMLElement>(".vrow")];
        const above = rows.find((r) => r.getBoundingClientRect().bottom <= elTop - 10);
        const visible = rows.find((r) => r.getBoundingClientRect().top > elTop + 80);
        if (!above || !visible) throw new Error("missing above/visible row");
        const visibleTop = visible.getBoundingClientRect().top;
        const spacer = document.createElement("div");
        spacer.style.height = "220px";
        above.appendChild(spacer);
        return { visibleKey: visible.dataset.vkey!, visibleTop };
      });
      await page.waitForTimeout(80);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const visibleTopAfter = await page.evaluate((key) => {
        return document.querySelector<HTMLElement>(`.vrow[data-vkey="${key}"]`)!.getBoundingClientRect().top;
      }, midTarget.visibleKey);
      expect(Math.abs(visibleTopAfter - midTarget.visibleTop)).toBeLessThan(2);

      // 4. 点回最新消息后，流式增量输出持续贴底
      await page.locator("button.jump").click();
      await page.waitForFunction(() => {
        const el = document.querySelector(".msgs")!;
        return el.scrollHeight - el.scrollTop - el.clientHeight < 10;
      });
      await page.evaluate(() => window.__virt!.startStream("stream-live", "流式开始："));
      for (let k = 0; k < 8; k++) {
        await page.evaluate((i) => window.__virt!.streamChunk("stream-live", `\n第 ${i} 行较长增量输出内容用来验证贴底跟随。`, i === 7), k);
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      }
      const streamGap = await page.evaluate(() => {
        const el = document.querySelector(".msgs")!;
        return { gap: el.scrollHeight - el.scrollTop - el.clientHeight, text: document.querySelector('[data-item-id="stream-live"]')?.textContent ?? "" };
      });
      expect(streamGap.gap).toBeLessThan(8);
      expect(streamGap.text).toContain("第 7 行");

      // 5. 从底部跳转到屏幕外很久以前的条目（m-181 已在当前列表 / m-40 触发 around=）：目标精准居中并可见
      await page.evaluate(() => window.__virt!.jumpTo("m-181"));
      await page.waitForFunction(() => Boolean(document.querySelector('[data-item-id="m-181"]')));
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const centered = await page.evaluate(() => {
        const el = document.querySelector(".msgs")!;
        const er = el.getBoundingClientRect();
        const item = document.querySelector<HTMLElement>('[data-item-id="m-181"]')!;
        const ir = item.getBoundingClientRect();
        return {
          inView: ir.top >= er.top && ir.bottom <= er.bottom,
          centerDiff: Math.abs((ir.top + ir.height / 2) - (er.top + er.height / 2)),
        };
      });
      expect(centered.inView).toBe(true);
      expect(centered.centerDiff).toBeLessThan(80);

      // 6. 桌面悬浮工具点击引用按钮正常工作，且 ?around= 跳转超远历史消息 m-40 也能准确居中并回到最新
      const msgRow = page.locator('[data-item-id="m-181"] .hov.msg');
      await msgRow.hover();
      await msgRow.locator('button[aria-label="回复"]').click({ force: true });
      const quote = await page.evaluate(() => window.__virt!.getQuoteText());
      expect(quote).toContain("181");

      await page.evaluate(() => window.__virt!.jumpTo("m-40"));
      await page.waitForFunction(() => Boolean(document.querySelector('[data-item-id="m-40"]')));
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const aroundCenter = await page.evaluate(() => {
        const el = document.querySelector(".msgs")!;
        const er = el.getBoundingClientRect();
        const item = document.querySelector<HTMLElement>('[data-item-id="m-40"]')!;
        const bubble = item.querySelector<HTMLElement>(".hov.msg > .b") ?? item;
        const br = bubble.getBoundingClientRect();
        return br.top >= er.top && br.bottom <= er.bottom && Math.abs((br.top + br.height / 2) - (er.top + er.height / 2)) < 80;
      });
      expect(aroundCenter).toBe(true);

      await page.locator("button.jump").click();
      await page.waitForFunction(() => Boolean(document.querySelector('[data-item-id="m-399"]')));
    } finally {
      await page.context().close();
    }
  }, TIMEOUT);

  it("手机端虚拟滚动下的左滑回复与长按弹窗menu正常工作", async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, locale: "zh-CN" });
    const page = await ctx.newPage();
    try {
      const cdp = await ctx.newCDPSession(page);
      await cdp.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "hover", value: "none" },
          { name: "pointer", value: "coarse" },
        ],
      });
      await page.goto(`${base}/test/virtual-list-fixture.html`, { waitUntil: "load" });
      await page.evaluate(() => window.__virt!.mount("mobile"));
      await page.waitForSelector(".mmsgs .vrow");

      // 跳转到中间一条非底部消息，测试触屏手势
      await page.evaluate(() => window.__virt!.jumpTo("m-220"));
      await page.waitForFunction(() => Boolean(document.querySelector('[data-item-id="m-220"]')));
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

      // 左滑回复
      await page.evaluate(() => {
        const el = document.querySelector<HTMLElement>('[data-item-id="m-220"]')!;
        const r = el.getBoundingClientRect();
        const x = r.left + r.width * 0.7;
        const y = r.top + r.height * 0.5;
        el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, pointerType: "touch", clientX: x, clientY: y }));
        el.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 1, pointerType: "touch", clientX: x - 30, clientY: y }));
        el.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 1, pointerType: "touch", clientX: x - 90, clientY: y }));
        el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1, pointerType: "touch", clientX: x - 90, clientY: y }));
      });
      const mobileQuote = await page.evaluate(() => window.__virt!.getQuoteText());
      expect(mobileQuote).toContain("220");

      // 长按出弹窗菜单
      await page.evaluate(() => {
        const el = document.querySelector<HTMLElement>('[data-item-id="m-220"]')!;
        const r = el.getBoundingClientRect();
        el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 2, pointerType: "touch", clientX: r.left + 40, clientY: r.top + 20 }));
      });
      await page.waitForSelector(".message-popup-menu", { timeout: 3000 });
      await page.evaluate(() => {
        document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 2, pointerType: "touch" }));
      });
    } finally {
      await ctx.close();
    }
  }, TIMEOUT);

  it("群聊长对话（gblock 合并）虚拟化与向上翻页、around= 跳转同样稳定", async () => {
    const page = await newDesktopPage();
    try {
      await page.evaluate(() => window.__virt!.mountGroup());
      await page.waitForSelector(".msgs .vrow .gblock");
      const vrows = await page.locator(".msgs .vrow").count();
      expect(vrows).toBeLessThan(60);

      const groupCountBeforeScroll = await page.evaluate(() => window.__virt!.getGroupItemsCount());
      await page.evaluate(() => { document.querySelector(".msgs")!.scrollTop = 100; });
      // 同上：等滚动触发的自动加载发生、锚点让位落定，再记录锚点
      await page.waitForFunction((c) => window.__virt!.getGroupItemsCount() > c, groupCountBeforeScroll);
      await page.waitForTimeout(200);
      const before = await page.evaluate(() => {
        const el = document.querySelector(".msgs")!;
        const top = el.getBoundingClientRect().top;
        const vis = [...el.querySelectorAll<HTMLElement>("[data-item-id]")].find((n) => n.getBoundingClientRect().bottom > top + 20)!;
        return { id: vis.dataset.itemId!, top: vis.getBoundingClientRect().top, count: window.__virt!.getGroupItemsCount() };
      });
      await page.evaluate(() => window.__virt!.triggerOlderGroup());
      await page.waitForFunction((c) => window.__virt!.getGroupItemsCount() > c, before.count);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const afterTop = await page.evaluate((id) => document.querySelector<HTMLElement>(`[data-item-id="${id}"]`)?.getBoundingClientRect().top ?? null, before.id);
      expect(afterTop).not.toBeNull();
      expect(Math.abs(afterTop! - before.top)).toBeLessThan(2);

      await page.evaluate(() => window.__virt!.jumpTo("m-51"));
      await page.waitForFunction(() => Boolean(document.querySelector('[data-item-id="m-51"]')));
    } finally {
      await page.context().close();
    }
  }, TIMEOUT);
});
