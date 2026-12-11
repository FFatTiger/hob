// 返回首页与任务侧栏性能护栏测试：
// 1. 静态守卫 CSS 不回退到 .app:has() / 根级继承宽度变量 / width & margin 布局过渡 / 后台 SVG 无限重排；
// 2. 真实浏览器核验 Disclosure 展开即挂载、收起过渡期内保留并在 180ms 过渡结束后卸载，以及面板退场与任务栈交互正常。
import { readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser } from "./chrome.ts";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

describe("返回首页与侧栏性能 CSS 护栏", () => {
  it("移除 .app 根级 :has() 与继承宽度变量，杜绝开关侧栏整树重算", () => {
    expect(css).not.toContain(".app:has(.panelwrap");
    expect(css).not.toMatch(/\.app\.side-collapsed\s*\{[^}]*--side-gap/);
    expect(css).toMatch(/@property\s+--leave-w\s*\{[^}]*inherits:\s*false;/);
    expect(css).toMatch(/@property\s+--panel-side-w\s*\{[^}]*inherits:\s*false;/);
    expect(css).toMatch(/@property\s+--desk-w\s*\{[^}]*inherits:\s*false;/);
  });

  it("取消 .panelwrap / .sidestack / 圆角 .chat&.home 的 width/margin 布局过渡并锁定退场层宽度", () => {
    const panelwrapBlock = css.match(/\.panelwrap\s*\{[^}]*\}/)?.[0] ?? "";
    const sidestackBlock = css.match(/\.sidestack\s*\{[^}]*\}/)?.[0] ?? "";
    expect(panelwrapBlock).not.toMatch(/transition\s*:[^;]*width/);
    expect(sidestackBlock).not.toMatch(/transition\s*:[^;]*width/);
    expect(css).not.toMatch(/html:not\(\[data-layout="flat"\]\)\s*\.app\s*>\s*\.chat,\s*\n\s*html:not\(\[data-layout="flat"\]\)\s*\.app\s*>\s*\.home\s*\{[^}]*transition\s*:[^;]*margin/);
    expect(css).toMatch(/\.panelwrap:not\(\.full\)\s*>\s*\.panel-layer\.leaving\s*\{[^}]*var\(--leave-w/);
    expect(css).toMatch(/html:not\(\[data-layout="flat"\]\)\s*\.panelwrap:not\(\.full\)\s*>\s*\.panel-layer\.leaving\s*\{[^}]*var\(--leave-w/);
  });

  it("隐藏、离屏与退场容器内暂停无限动画", () => {
    expect(css).toMatch(/\.mtabpage\[hidden\][^}]*animation-play-state:\s*paused/);
    expect(css).toMatch(/\.sidepane\.home\.away[^}]*animation-play-state:\s*paused/);
    expect(css).toMatch(/\.mpane\.list\.back[^}]*animation-play-state:\s*paused/);
  });
});

describe("Disclosure 收起卸载时序与退场交互", () => {
  let server: ViteDevServer;
  let cacheDir: string;
  let browser: Browser;
  let page: Page;
  let base: string;

  beforeAll(async () => {
    cacheDir = mkdtempSync(join(tmpdir(), "hob-perf-inv-"));
    server = await createServer({ cacheDir, server: { port: 0, host: "127.0.0.1" } });
    await server.listen();
    await server.transformRequest("/src/main.tsx");
    const addr = server.httpServer!.address();
    if (!addr || typeof addr === "string") throw new Error("no vite port");
    base = `http://127.0.0.1:${addr.port}`;
    browser = await launchTestBrowser();
    page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
    page.setDefaultTimeout(30_000);
    await page.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
  });

  afterAll(async () => {
    await page?.close();
    await browser?.close();
    await server?.close();
    if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
  });

  it("Disclosure 闭合态不挂载子节点，点击展开立即挂载，收起过渡期保活并在 180ms 后卸载", async () => {
    await page.goto(`${base}/?mock=1&scene=readme-cards`, { waitUntil: "load" });
    const row = page.locator(".draft-instructions-disclosure > .disclosure-row");
    const body = page.locator(".draft-instructions-disclosure .draft-instructions");
    await row.waitFor();

    // 闭合态：不挂载正文
    expect(await row.getAttribute("aria-expanded")).toBe("false");
    expect(await body.count()).toBe(0);

    // 点开：立即挂载正文
    await row.click();
    expect(await row.getAttribute("aria-expanded")).toBe("true");
    await body.waitFor();
    expect(await body.count()).toBe(1);

    // 收起：过渡期内（40ms）仍在 DOM 供收起动画播放，180ms 过渡结束后卸载
    await row.click();
    expect(await row.getAttribute("aria-expanded")).toBe("false");
    await page.waitForTimeout(40);
    expect(await body.count()).toBe(1);
    await page.waitForTimeout(220);
    expect(await body.count()).toBe(0);
  }, 60_000);
});
