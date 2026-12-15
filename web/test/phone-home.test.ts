// 350：手机底部标签栏（首页、对话、动态、应用、我）和手机首页。
// 演示模式（?mock=1&scene=s1）下点真页面：标签切得过去、切走再回来位置还在、三格数字滚到对应区段、
// 推荐胶囊发给对应助手、等你处理的卡能直接答。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser, freezeClock } from "./chrome.ts";

const PHONE = { width: 390, height: 844 };
const TIMEOUT = 90_000;

let server: ViteDevServer;
let cacheDir: string;
let browser: Browser;
let page: Page;
let base: string;

beforeAll(async () => {
  cacheDir = mkdtempSync(join(tmpdir(), "hob-phone-home-vite-"));
  server = await createServer({ cacheDir, server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  await server.transformRequest("/src/main.tsx");
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("测试服务器没有端口");
  base = `http://127.0.0.1:${address.port}`;
  browser = await launchTestBrowser();
  page = await browser.newPage({ viewport: PHONE, locale: "zh-CN" });
  page.setDefaultTimeout(60_000);
  // 演示模式下会弹「打开通知」那条提示；它盖在顶栏上，先当作已经关掉
  await page.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
  // 首页按真实时间算「今天」，钉住时钟，免得午夜前后跑结果不一样
  await freezeClock(page);
});

afterAll(async () => {
  await page?.close();
  await browser?.close();
  await server?.close();
  if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
});

/** 打开手机首页（默认标签）。 */
async function openHome(): Promise<void> {
  await page.goto(`${base}/?mock=1&scene=s1`);
  await page.waitForSelector(".mtabpage.mhome main.ph");
}

/** 点底部标签。 */
async function openTab(label: string): Promise<void> {
  await page.locator(".mtab", { hasText: label }).click();
}

describe("手机底部标签栏", () => {
  it("五个标签：首页、对话、动态、应用、我，每个都切得过去", async () => {
    await openHome();
    expect(await page.locator(".mtab-label").allInnerTexts()).toEqual(["首页", "对话", "动态", "应用", "我"]);
    const pages = [
      ["首页", ".mtabpage.mhome main.ph"],
      ["对话", ".mtabpage:not([hidden]) .mlist"],
      ["动态", ".feedpage"],
      ["应用", ".mtabpage.mapps .setpage.apps-page"],
      ["我", ".mme .setitem"],
    ] as const;
    for (const [label, ready] of pages) {
      await openTab(label);
      await page.waitForSelector(ready);
      expect(await page.locator(".mtab.on .mtab-label").innerText()).toBe(label);
    }
  }, TIMEOUT);

  it("切走再回来，首页还停在原来的位置", async () => {
    await openHome();
    const scroller = page.locator(".mtabpage.mhome main.ph");
    await scroller.evaluate((el) => el.scrollTo(0, 620));
    await page.waitForTimeout(200);
    const before = await scroller.evaluate((el) => el.scrollTop);
    expect(before).toBeGreaterThan(300);

    await openTab("对话");
    await page.waitForSelector(".mtabpage:not([hidden]) .mlist");
    await openTab("首页");
    await page.waitForSelector(".mtabpage.mhome:not([hidden]) main.ph");
    expect(await scroller.evaluate((el) => el.scrollTop)).toBe(before);
  }, TIMEOUT);

  it("三格数字点了滚到对应的区段", async () => {
    for (const [label, part] of [["等你处理", "asks"], ["进行中", "live"], ["今天做完", "today"]] as const) {
      await openHome();
      await page.locator(".hs-tile", { hasText: label }).click();
      await page.waitForFunction((name) => {
        const scroller = document.querySelector(".mtabpage.mhome main.ph");
        const section = document.querySelector(`main.ph [data-part="${name}"]`);
        if (!scroller || !section) return false;
        const gap = section.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        // 最后一段比剩下的可滚距离高，滚到底时它顶在屏幕上半部，不要求正对滚动区上沿
        return gap >= -2 && gap <= scroller.clientHeight - 40;
      }, part);
    }
  }, TIMEOUT);

  it("点推荐胶囊：发给那颗胶囊对应的助手，并进它的对话", async () => {
    await openHome();
    const pill = page.locator('.ph-sug .sg[data-assistant="page"]').first();
    const text = (await pill.innerText()).trim();
    expect(text.length).toBeGreaterThan(0);
    await pill.click();
    await page.waitForSelector(".mpane.chat .mmsgs");
    expect((await page.locator(".mpane.chat .ccap-nm").innerText()).trim()).toBe("写作");
    // 演示对话里有时间更晚的旧消息排在后面，所以只看这条有没有发进来
    await expect.poll(() => page.locator(".mpane.chat .hov.right .u-text").allInnerTexts(), { timeout: 10_000 }).toContain(text);
  }, TIMEOUT);

  it("等你处理的卡能直接答，答完这张就不在首页了", async () => {
    await openHome();
    const before = await page.locator(".hs-ask").count();
    expect(before).toBeGreaterThan(0);
    const pending = () => page.evaluate(`import("/src/store.ts").then((m) => Object.values(m.getState().approvals).filter((a) => a.status === "pending").map((a) => a.id))`) as Promise<string[]>;
    const ids = await pending();
    const card = page.locator(".hs-ask").first();
    await card.scrollIntoViewIfNeeded();
    await card.locator(".hs-opt").first().click();
    await page.waitForFunction((n) => document.querySelectorAll(".hs-ask").length === n - 1, before);
    const left = await pending();
    expect(ids.some((id) => !left.includes(id))).toBe(true);
  }, TIMEOUT);

  it("「我」页列着收藏、知识库、插件、设置", async () => {
    await openHome();
    await openTab("我");
    await page.waitForSelector(".mme .setitem");
    const labels = await page.locator(".mme .setitem-label").allInnerTexts();
    expect(labels).toEqual(["收藏", "知识库", "插件", "设置"]);
  }, TIMEOUT);
});
