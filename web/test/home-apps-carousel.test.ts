import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser } from "./chrome.ts";

interface Probe {
  ms: number;
  perPage: number;
  mount: (count: number) => void;
  page: () => number;
  dotCount: () => number;
  cardHeight: () => number;
  visibleApps: () => string[];
}

let server: ViteDevServer;
let cacheDir: string;
let browser: Browser;

beforeAll(async () => {
  cacheDir = mkdtempSync(join(tmpdir(), "hob-apps-carousel-vite-"));
  server = await createServer({ cacheDir, server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  await server.transformRequest("/test/home-apps-carousel-fixture.tsx");
  browser = await launchTestBrowser();
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
  if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
});

async function openFixture(opts: { reducedMotion?: boolean; viewport?: { width: number; height: number } } = {}): Promise<Page> {
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("测试服务器没有端口");
  const context = await browser.newContext({
    viewport: opts.viewport ?? { width: 1280, height: 800 },
    locale: "zh-CN",
    reducedMotion: opts.reducedMotion ? "reduce" : "no-preference",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  await page.clock.install();
  await page.goto(`http://127.0.0.1:${address.port}/test/home-apps-carousel-fixture.html`);
  await page.waitForFunction(() => Boolean((window as unknown as { __appsCarousel?: Probe }).__appsCarousel));
  return page;
}

describe("首页应用轮播", () => {
  it("超过 4 个时自动换页、高度稳定、点击页码点跳页，悬停和焦点时暂停", async () => {
    const page = await openFixture();
    try {
      const initial = await page.evaluate(() => {
        const p = (window as unknown as { __appsCarousel: Probe }).__appsCarousel;
        return { ms: p.ms, page: p.page(), dots: p.dotCount(), height: p.cardHeight(), apps: p.visibleApps() };
      });
      expect(initial.page).toBe(0);
      expect(initial.dots).toBe(2);
      expect(initial.apps).toEqual(["应用 1", "应用 2", "应用 3", "应用 4"]);

      // 自动换到第 2 页
      await page.clock.runFor(initial.ms + 50);
      const page2 = await page.evaluate(() => {
        const p = (window as unknown as { __appsCarousel: Probe }).__appsCarousel;
        return { page: p.page(), height: p.cardHeight(), apps: p.visibleApps() };
      });
      expect(page2.page).toBe(1);
      expect(page2.apps).toEqual(["应用 5", "应用 6", "应用 7"]);
      // 最后一页不满（3 个）时高度不跳，且每个应用卡片等高、无横向溢出
      expect(page2.height).toBe(initial.height);
      const tileMetrics = await page.evaluate(() => {
        const grid = document.querySelector<HTMLElement>('.ha-page:not([aria-hidden="true"]) .ha-grid');
        const tiles = [...(grid?.querySelectorAll<HTMLElement>(".ha") ?? [])];
        return {
          heights: tiles.map((el) => Math.round(el.getBoundingClientRect().height)),
          overflow: grid ? grid.scrollWidth > grid.clientWidth + 1 : true,
        };
      });
      expect(tileMetrics.overflow).toBe(false);
      expect(new Set(tileMetrics.heights).size).toBe(1);

      // 悬停在模块里时暂停轮播
      await page.hover(".hm-apps-g");
      await page.clock.runFor(initial.ms * 2);
      expect(await page.evaluate(() => (window as unknown as { __appsCarousel: Probe }).__appsCarousel.page())).toBe(1);

      // 移开指针后恢复轮播
      await page.mouse.move(10, 750);
      await page.clock.runFor(initial.ms + 50);
      expect(await page.evaluate(() => (window as unknown as { __appsCarousel: Probe }).__appsCarousel.page())).toBe(0);

      // 键盘焦点在模块里时暂停，焦点离开后恢复
      await page.keyboard.press("Tab");
      await page.evaluate(() => (document.querySelector(".hm-apps-g .ha") as HTMLElement)?.focus());
      await page.clock.runFor(initial.ms * 2);
      expect(await page.evaluate(() => (window as unknown as { __appsCarousel: Probe }).__appsCarousel.page())).toBe(0);
      await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
      await page.clock.runFor(initial.ms + 50);
      expect(await page.evaluate(() => (window as unknown as { __appsCarousel: Probe }).__appsCarousel.page())).toBe(1);

      // 点击第 1 页页码点跳回第 1 页
      await page.click('.ha-dot-btn[aria-label="第 1 页"]');
      expect(await page.evaluate(() => (window as unknown as { __appsCarousel: Probe }).__appsCarousel.page())).toBe(0);

      // 切到后台标签页时暂停
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await page.mouse.move(10, 750);
      await page.clock.runFor(initial.ms * 2);
      expect(await page.evaluate(() => (window as unknown as { __appsCarousel: Probe }).__appsCarousel.page())).toBe(0);

      // 回到前台恢复
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await page.clock.runFor(initial.ms + 50);
      expect(await page.evaluate(() => (window as unknown as { __appsCarousel: Probe }).__appsCarousel.page())).toBe(1);
    } finally {
      await page.context().close();
    }
  }, 60_000);

  it("prefers-reduced-motion 时不自动换页，仍可手动点页码点翻页", async () => {
    const page = await openFixture({ reducedMotion: true });
    try {
      const ms = await page.evaluate(() => (window as unknown as { __appsCarousel: Probe }).__appsCarousel.ms);
      await page.clock.runFor(ms * 3);
      expect(await page.evaluate(() => (window as unknown as { __appsCarousel: Probe }).__appsCarousel.page())).toBe(0);
      await page.click('.ha-dot-btn[aria-label="第 2 页"]');
      expect(await page.evaluate(() => (window as unknown as { __appsCarousel: Probe }).__appsCarousel.page())).toBe(1);
    } finally {
      await page.context().close();
    }
  }, 60_000);

  it("4 个以内不出现页码点和轮播轨道", async () => {
    const page = await openFixture();
    try {
      await page.evaluate(() => (window as unknown as { __appsCarousel: Probe }).__appsCarousel.mount(4));
      await page.waitForFunction(() => document.querySelectorAll(".ha").length === 4);
      const state = await page.evaluate(() => ({
        dots: document.querySelectorAll(".ha-dot-btn").length,
        tracks: document.querySelectorAll(".ha-track").length,
      }));
      expect(state).toEqual({ dots: 0, tracks: 0 });
    } finally {
      await page.context().close();
    }
  }, 60_000);

  it("手机窄屏下页码点点击区不小于 44×44", async () => {
    const page = await openFixture({ viewport: { width: 390, height: 844 } });
    try {
      const sizes = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>(".ha-dot-btn")].map((el) => {
          const r = el.getBoundingClientRect();
          return { width: Math.round(r.width), height: Math.round(r.height) };
        }),
      );
      expect(sizes.length).toBe(2);
      for (const box of sizes) {
        expect(box.width).toBeGreaterThanOrEqual(44);
        expect(box.height).toBeGreaterThanOrEqual(44);
      }
    } finally {
      await page.context().close();
    }
  }, 60_000);
});
