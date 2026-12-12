import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser } from "./chrome.ts";
import { CARDS_V2_ENTRIES } from "../src/mock-cards-v2.ts";
import { validateCard } from "../../server/src/cards.ts";

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };
const TIMEOUT = 90_000;

let server: ViteDevServer;
let browser: Browser;
let base: string;

async function useTouchMedia(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setEmulatedMedia", {
    features: [
      { name: "hover", value: "none" },
      { name: "pointer", value: "coarse" },
    ],
  });
}

/** 顺着虚拟列表滚一遍，把需要检查的卡片或表单带进 DOM。 */
async function scrollToCard(page: Page, selector: string, titleText: string) {
  const scroller = page.locator(selector).first();
  await scroller.waitFor();
  const maxScroll = await scroller.evaluate((el) => el.scrollHeight);
  for (let y = 0; y <= maxScroll + 600; y += 350) {
    await scroller.evaluate((el, top) => { el.scrollTop = top; }, y);
    await page.waitForTimeout(80);
    const hit = page.locator(".hc", { hasText: titleText }).first();
    if (await hit.count()) {
      await hit.scrollIntoViewIfNeeded();
      await page.waitForTimeout(80);
      return hit;
    }
  }
  throw new Error(`找不到卡片「${titleText}」`);
}

describe("407 卡片改版演示数据校验", () => {
  it("cards-v2 演示里的每张卡片都通过服务端 validateCard 校验", () => {
    for (const entry of CARDS_V2_ENTRIES) {
      const result = validateCard(entry.card);
      expect(result.ok, `演示卡片 ${entry.id} 校验失败：${result.ok ? "" : result.error.error}`).toBe(true);
    }
  });
});

describe("407 卡片样式与手机交互", () => {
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

  it("桌面端演示场景出现全部新组件，使用白底细边框圆角卡片样式", async () => {
    const context = await browser.newContext({ viewport: DESKTOP, locale: "zh-CN" });
    const page = await context.newPage();
    page.setDefaultTimeout(60_000);
    try {
      await page.goto(`${base}/?mock=1&scene=cards-v2`, { waitUntil: "load" });
      await page.waitForSelector(".msgs .hc");

      const shell = await page.evaluate(() => {
        const el = document.querySelector<HTMLElement>(".msgs .hc")!;
        const cs = getComputedStyle(el);
        return {
          bg: cs.backgroundColor,
          borderWidth: cs.borderTopWidth,
          radius: cs.borderTopLeftRadius,
        };
      });
      expect(shell.bg).toBe("rgb(255, 255, 255)");
      expect(shell.borderWidth).toBe("1px");
      expect(shell.radius).toBe("20px");

      const seen = new Set<string>();
      const scroller = page.locator(".msgs").first();
      const collect = async () => {
        const found = await page.evaluate(() => {
          const out: string[] = [];
          for (const sel of [
            ".hc-stats", ".hc-stat", ".hc-badge", ".hc-items", ".hc-item",
            ".hc-progress-steps", ".hc-progress-segs", ".hc-callout",
            ".hc-table td.num", ".hc-done-badge", ".hc-radio-dot",
          ]) {
            if (document.querySelector(sel)) out.push(sel);
          }
          return out;
        });
        for (const item of found) seen.add(item);
      };

      const total = await scroller.evaluate((el) => el.scrollHeight);
      for (let y = 0; y <= total + 600; y += 450) {
        await scroller.evaluate((el, top) => { el.scrollTop = top; }, y);
        await page.waitForTimeout(80);
        await collect();
      }

      for (const expected of [
        ".hc-stats", ".hc-stat", ".hc-badge", ".hc-items", ".hc-item",
        ".hc-progress-steps", ".hc-progress-segs", ".hc-callout",
        ".hc-table td.num", ".hc-done-badge", ".hc-radio-dot",
      ]) {
        expect(seen.has(expected), `演示场景里缺少 ${expected}`).toBe(true);
      }
    } finally {
      await context.close();
    }
  }, TIMEOUT);

  it("手机端点击区不小于 44px、输入框字号不小于 16px、宽表首列固定、长选项底部面板盖住顶栏、单选与开关不重复", async () => {
    const context = await browser.newContext({ viewport: PHONE, hasTouch: true, locale: "zh-CN" });
    const page = await context.newPage();
    page.setDefaultTimeout(60_000);
    await page.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
    await useTouchMedia(page);
    try {
      await page.goto(`${base}/?mock=1&scene=cards-v2`, { waitUntil: "load" });
      await page.waitForSelector(".mmsgs .hc");

      // 检查宽表格首列粘性固定
      const tableCard = await scrollToCard(page, ".mmsgs", "照片冷备存储对比");
      const stickyPos = await tableCard.locator(".hc-table-sticky th:first-child").evaluate((el) => getComputedStyle(el).position);
      expect(stickyPos).toBe("sticky");

      // 检查表单卡片的输入框字号、触屏点击区高度、单选无重复勾、开关无重复标题、校验提示、以及底部选择面板覆盖顶栏
      const formCard = await scrollToCard(page, ".mmsgs", "科普分享会场地预约");
      const metrics = await formCard.evaluate((card) => {
        const inputs = [...card.querySelectorAll<HTMLElement>(".hc-input, .hc-select-button, .hc-date")].map((el) => ({
          cls: el.className,
          fontSize: parseFloat(getComputedStyle(el).fontSize),
          height: el.getBoundingClientRect().height,
        }));
        const controls = [...card.querySelectorAll<HTMLElement>(".hob-btn, .hc-option-row, .hc-checker")].map((el) => ({
          text: el.textContent?.trim() ?? "",
          height: el.getBoundingClientRect().height,
        }));
        const chips = [...card.querySelectorAll<HTMLElement>(".hc-options .hob-chip")].map((el) => {
          const rect = el.getBoundingClientRect();
          const after = getComputedStyle(el, "::after");
          const top = parseFloat(after.top) || 0;
          const bottom = parseFloat(after.bottom) || 0;
          const hitHeight = after.content && after.content !== "none" ? rect.height - top - bottom : rect.height;
          return { text: el.textContent?.trim() ?? "", hitHeight };
        });
        const radioSvgs = card.querySelectorAll(".hc-option-row.active > svg").length;
        const checkerField = card.querySelector(".hc-field:has(.hc-checker)");
        const checkerOuterLabel = checkerField?.querySelector(".hc-label")?.textContent?.trim() ?? null;
        return { inputs, controls, chips, radioSvgs, checkerOuterLabel };
      });

      expect(metrics.radioSvgs).toBe(0);
      expect(metrics.checkerOuterLabel).toBeNull();

      expect(metrics.inputs.length).toBeGreaterThan(0);
      for (const item of metrics.inputs) {
        expect(item.fontSize, `${item.cls} 字号小于 16px`).toBeGreaterThanOrEqual(16);
        expect(item.height, `${item.cls} 高度小于 44px`).toBeGreaterThanOrEqual(43.5);
      }
      for (const ctrl of metrics.controls) {
        expect(ctrl.height, `控件「${ctrl.text}」高度小于 44px`).toBeGreaterThanOrEqual(43.5);
      }
      for (const chip of metrics.chips) {
        expect(chip.hitHeight, `胶囊「${chip.text}」点击区高度小于 44px`).toBeGreaterThanOrEqual(43.5);
      }

      // 点击 8 个选项的单选：弹出底部面板并验证遮罩盖住顶栏头像和返回键
      await formCard.locator(".hc-field", { hasText: "可选时段" }).locator(".hc-select-button").click();
      await page.waitForSelector(".hc-sheet");
      const maskCoversHeader = await page.evaluate(() => {
        const back = document.querySelector<HTMLElement>(".chead.mobile .chead-btn.left");
        const av = document.querySelector<HTMLElement>(".chead.mobile .ccap-face");
        const hitAt = (el: HTMLElement | null) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.className ?? null;
        };
        return {
          z: Number(getComputedStyle(document.querySelector(".hc-sheet-mask")!).zIndex),
          backHit: hitAt(back),
          avHit: hitAt(av),
        };
      });
      expect(maskCoversHeader.z).toBeGreaterThanOrEqual(1300);
      expect(maskCoversHeader.backHit).toBe("hc-sheet-mask");
      expect(maskCoversHeader.avHit).toBe("hc-sheet-mask");
      expect(await page.locator(".hc-sheet-opt").count()).toBe(8);
      await page.locator(".hc-sheet-opt", { hasText: "周六 14:00" }).click();
      await page.waitForSelector(".hc-sheet", { state: "detached" });
      expect(await formCard.locator(".hc-field", { hasText: "可选时段" }).locator(".hc-select-button").textContent()).toContain("周六 14:00");

      // 点击 7 项多选：弹出底部面板、勾一项再点「完成」
      await formCard.locator(".hc-field", { hasText: "配套器材" }).locator(".hc-select-button").click();
      await page.waitForSelector(".hc-sheet");
      await page.locator(".hc-sheet-opt", { hasText: "翻页激光笔" }).click();
      await page.locator(".hc-sheet-close").click();
      await page.waitForSelector(".hc-sheet", { state: "detached" });
      expect(await formCard.locator(".hc-field", { hasText: "配套器材" }).locator(".hc-select-button").textContent()).toContain("翻页激光笔");

      // 不填必填项「分享主题」直接提交：看到报错和底部汇总提示
      await formCard.locator('button[type="submit"]').click();
      await formCard.locator(".hc-error").first().waitFor();
      expect(await formCard.locator(".hc-error").first().textContent()).toContain("这是必填项");
      expect(await formCard.locator(".hc-error-summary").textContent()).toContain("需要检查");
    } finally {
      await context.close();
    }
  }, TIMEOUT);

  it("回复里写的表单卡片：点选项、拨开关只改值，点提交按钮才一起交", async () => {
    const page = await browser.newPage({ viewport: DESKTOP, locale: "zh-CN" });
    try {
      await page.goto(`${base}/?mock=1&scene=inline-cards`, { waitUntil: "load" });
      const card = page.locator(".hc", { hasText: "定下一期的时间" }).first();
      await card.waitFor();
      await card.locator(".hc-option-row", { hasText: "周日 10:00–12:00" }).click();
      await card.locator(".hc-checker input").click();
      await page.waitForTimeout(300);
      expect(await card.evaluate((el) => el.classList.contains("hc-disabled"))).toBe(false);
      expect(await card.locator(".hc-option-row.active").textContent()).toContain("周日 10:00–12:00");
      await card.getByRole("button", { name: "就定这个时间" }).click();
      await page.locator(".hc.hc-disabled", { hasText: "定下一期的时间" }).waitFor();
      expect(await card.locator(".hc-option-row.active").textContent()).toContain("周日 10:00–12:00");
      expect(await card.locator(".hc-checker input").isChecked()).toBe(false);
    } finally {
      await page.close();
    }
  }, TIMEOUT);
});
