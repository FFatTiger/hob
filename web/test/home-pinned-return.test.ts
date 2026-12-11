import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser } from "./chrome.ts";

let server: ViteDevServer;
let cacheDir: string;
let browser: Browser;
let base: string;

beforeAll(async () => {
  cacheDir = mkdtempSync(join(tmpdir(), "hob-pinned-return-vite-"));
  server = await createServer({ cacheDir, server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  await server.transformRequest("/src/main.tsx");
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("测试服务器没有端口");
  base = `http://127.0.0.1:${address.port}`;
  browser = await launchTestBrowser();
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
  if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
});

async function runReturnCheck(
  url: string,
  enter: (page: Page) => Promise<void>,
  goBack: (page: Page) => Promise<void>,
  after?: (page: Page) => Promise<void>,
) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  page.setDefaultTimeout(30_000);
  await page.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
  try {
    await page.goto(`${base}${url}`, { waitUntil: "networkidle" });
    await page.waitForSelector('.pins [data-pin="hob"]');
    await page.waitForTimeout(300);

    await page.evaluate(() => {
      const w = window as unknown as {
        __pinsEl: Element | null;
        __hobEl: Element | null;
        __pinAnims: { pin: string; keyframes: unknown }[];
        __pinShifts: { value: number; sources: string[] }[];
        __obs: PerformanceObserver;
      };
      w.__pinsEl = document.querySelector(".pins");
      w.__hobEl = document.querySelector('.pins [data-pin="hob"]');
      w.__pinAnims = [];
      const origAnimate = Element.prototype.animate;
      Element.prototype.animate = function (keyframes, options) {
        if (this.matches?.("[data-pin], .pins, .mpins, .pin")) {
          w.__pinAnims.push({ pin: (this as HTMLElement).dataset?.pin ?? this.className, keyframes });
        }
        return origAnimate.call(this, keyframes, options);
      };
      w.__pinShifts = [];
      w.__obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries() as (PerformanceEntry & { value: number; sources?: { node?: Element | null }[] })[]) {
          const pinSources = (entry.sources ?? [])
            .filter((s) => s.node && (s.node.closest?.(".pins") || s.node.classList?.contains("pins")))
            .map((s) => s.node?.className || s.node?.tagName || "");
          if (pinSources.length) w.__pinShifts.push({ value: entry.value, sources: pinSources });
        }
      });
      w.__obs.observe({ type: "layout-shift", buffered: false });
    });

    await enter(page);
    await page.waitForTimeout(350);

    await page.evaluate(() => {
      const w = window as unknown as { __pinAnims: unknown[]; __pinShifts: unknown[] };
      w.__pinAnims = [];
      w.__pinShifts = [];
    });

    await goBack(page);
    await page.waitForTimeout(400);
    if (after) {
      await after(page);
      await page.waitForTimeout(250);
    }

    return await page.evaluate(() => {
      const w = window as unknown as {
        __pinsEl: Element | null;
        __hobEl: Element | null;
        __pinAnims: unknown[];
        __pinShifts: unknown[];
        __obs: PerformanceObserver;
      };
      w.__obs.disconnect();
      return {
        samePins: document.querySelector(".pins") === w.__pinsEl,
        sameHob: document.querySelector('.pins [data-pin="hob"]') === w.__hobEl,
        pinAnims: w.__pinAnims,
        pinShifts: w.__pinShifts,
      };
    });
  } finally {
    await page.close();
  }
}

describe("返回首页时置顶助手稳定不晃动", () => {
  it("从话题页返回首页：置顶区不重新挂载、无异常 FLIP 动画、无 layout shift", async () => {
    const result = await runReturnCheck(
      "/?mock=1&scene=assistant-topics",
      async () => {},
      async (p) => { await p.click('.gside-head button[title="返回首页"]'); },
      async (p) => { await p.click('.pins [data-pin="hob"] button'); },
    );
    expect(result).toEqual({ samePins: true, sameHob: true, pinAnims: [], pinShifts: [] });
  }, 60_000);

  it("从群聊发消息后返回首页：置顶区不重新挂载、无异常 FLIP 动画、无 layout shift", async () => {
    const result = await runReturnCheck(
      "/?mock=1",
      async (p) => {
        await p.locator(".home-row", { hasText: "家里机器" }).first().click();
        await p.waitForSelector('.gside-head button[title="返回首页"]');
        await p.waitForTimeout(300);
        await p.fill(".comp .ta", "测试消息");
        await p.press(".comp .ta", "Enter");
      },
      async (p) => { await p.click('.gside-head button[title="返回首页"]'); },
      async (p) => { await p.click('.pins [data-pin="page"] button'); },
    );
    expect(result).toEqual({ samePins: true, sameHob: true, pinAnims: [], pinShifts: [] });
  }, 60_000);

  it("从助手对话/资料返回首页：置顶区不重新挂载、无异常 FLIP 动画、无 layout shift", async () => {
    const result = await runReturnCheck(
      "/?mock=1",
      async (p) => {
        await p.click('.pins [data-pin="page"] button');
        await p.waitForSelector("main.chat");
      },
      async (p) => { await p.click(".rail-i.side-home"); },
    );
    expect(result).toEqual({ samePins: true, sameHob: true, pinAnims: [], pinShifts: [] });
  }, 60_000);

  it("从设置页返回首页：置顶区不重新挂载、无异常 FLIP 动画、无 layout shift", async () => {
    const result = await runReturnCheck(
      "/?mock=1",
      async (p) => {
        await p.click(".rail-i.rail-settings");
        await p.waitForSelector(".setpage.settings-page");
      },
      async (p) => { await p.click(".rail-i.side-home"); },
    );
    expect(result).toEqual({ samePins: true, sameHob: true, pinAnims: [], pinShifts: [] });
  }, 60_000);

  it("从插件页返回首页：置顶区不重新挂载、无异常 FLIP 动画、无 layout shift", async () => {
    const result = await runReturnCheck(
      "/?mock=1",
      async (p) => {
        await p.click(".rail-i.rail-plugins");
        await p.waitForSelector(".setpage.plugins");
      },
      async (p) => { await p.click(".rail-i.side-home"); },
    );
    expect(result).toEqual({ samePins: true, sameHob: true, pinAnims: [], pinShifts: [] });
  }, 60_000);
});
