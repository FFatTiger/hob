import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

let server: TestViteServer;
let browser: Browser;
const TIMEOUT = 90_000;

beforeAll(async () => {
  server = await startTestVite("hob-427-vite-");
  browser = await launchTestBrowser();
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

async function openFixture(query: string, viewport = { width: 1280, height: 900 }): Promise<{ context: BrowserContext; page: Page }> {
  const mobile = viewport.width < 768;
  const context = await browser.newContext({ viewport, locale: "zh-CN", ...(mobile ? { hasTouch: true } : {}) });
  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  await page.goto(`${server.url}/test/card-display-and-a11y-fixture.html?${query}`, { waitUntil: "load" });
  await page.waitForSelector(".hc");
  return { context, page };
}

describe("427 卡片显示、键盘和读屏", () => {
  it("1：缺测折线断开、柱子留空标签照常，全负/混合/全零柱状的柱顶柱底都在轴域里", async () => {
    const { context, page } = await openFixture("mode=charts");
    try {
      // 缺测折线：10|14||22|30 断开成 2 条 path、4 个圆点、5 个标签
      const gapLine = await page.getByTestId("trend-gap-line").evaluate((box) => {
        const paths = [...box.querySelectorAll(".hc-trend-svg path")].map((el) => el.getAttribute("d") ?? "");
        const dots = box.querySelectorAll(".hc-trend-svg circle").length;
        const labels = [...box.querySelectorAll(".hc-trend-xlabel")].map((el) => el.textContent ?? "");
        return { paths, dots, labels };
      });
      expect(gapLine.paths).toHaveLength(2);
      expect(gapLine.dots).toBe(4);
      expect(gapLine.labels).toEqual(["一", "二", "三", "四", "五"]);

      // 缺测柱状：10||20|30 4 个槽位、第 2 槽位空着、4 个标签都在
      const gapBar = await page.getByTestId("trend-gap-bar").evaluate((box) => {
        const slots = [...box.querySelectorAll(".hc-trend-col-slot")].map((slot) => slot.querySelectorAll(".hc-trend-col").length);
        const labels = [...box.querySelectorAll(".hc-trend-xlabel")].map((el) => el.textContent ?? "");
        return { slots, labels };
      });
      expect(gapBar.slots).toEqual([1, 0, 1, 1]);
      expect(gapBar.labels).toEqual(["一", "二", "三", "四"]);

      // 全负、正负混合、全零柱状：每一根柱子的顶和底都在绘图区（轴域）内，且纵轴包含 0
      for (const id of ["trend-neg-bar", "trend-mixed-bar", "trend-zero-bar"]) {
        const geo = await page.getByTestId(id).evaluate((box) => {
          const cols = box.querySelector<HTMLElement>(".hc-trend-cols")!;
          const plot = cols.getBoundingClientRect();
          const bars = [...box.querySelectorAll<HTMLElement>(".hc-trend-col")].map((el) => {
            const r = el.getBoundingClientRect();
            return { top: r.top, bottom: r.bottom, height: r.height };
          });
          const ticks = [...box.querySelectorAll<HTMLElement>(".hc-trend-yaxis > span:not(.hc-trend-probe)")].map((el) => el.textContent ?? "");
          return { plotTop: plot.top, plotBottom: plot.bottom, plotHeight: plot.height, bars, ticks };
        });
        expect(geo.bars.length, `${id} 应画出柱子`).toBeGreaterThanOrEqual(3);
        for (const bar of geo.bars) {
          expect(bar.top, `${id} 柱顶超出轴域`).toBeGreaterThanOrEqual(geo.plotTop - 1);
          expect(bar.bottom, `${id} 柱底超出轴域`).toBeLessThanOrEqual(geo.plotBottom + 1);
          expect(bar.height, `${id} 柱高超过轴域`).toBeLessThanOrEqual(geo.plotHeight + 1);
        }
        // 纵轴刻度包含 0（最高和最低跨过或落在 0）
        const nums = geo.ticks.map((text) => Number.parseFloat(text.replace(/,/g, "")));
        expect(Math.min(...nums), `${id} 纵轴下界应 <= 0`).toBeLessThanOrEqual(0);
        expect(Math.max(...nums), `${id} 纵轴上界应 >= 0`).toBeGreaterThanOrEqual(0);
      }
    } finally {
      await context.close();
    }
  }, TIMEOUT);
});
