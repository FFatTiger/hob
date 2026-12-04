// 347：手机首页和顶栏的头像菜单。演示模式（?mock=1&scene=s1）下点真页面看：切换是 store 里那几步，
// 这里只按用户看得见的东西判断——首页的内容是不是首页那一份、推荐胶囊发给了谁、菜单每一项进的是哪一页。
//
// 这个分支还没有进首页的入口（底部悬浮 / 顶部横条各在一条分支上），先用 store 的 openMobileHome 打开。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import { chromium, type Browser, type Page } from "playwright-core";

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
  browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", args: ["--no-sandbox"] });
  page = await browser.newPage({ viewport: PHONE, locale: "zh-CN" });
  page.setDefaultTimeout(60_000);
  // 演示模式下会弹「打开通知」那条提示；它盖在顶栏上，先当作已经关掉
  await page.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
});

afterAll(async () => {
  await page?.close();
  await browser?.close();
  await server?.close();
  if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
});

/** 打开演示数据里的手机列表页。 */
async function openList(): Promise<void> {
  await page.goto(`${base}/?mock=1&scene=s1`);
  await page.waitForSelector(".mpane.list .mhead");
}

/** 打开手机首页（这条分支上还没有入口）。 */
async function openHome(): Promise<void> {
  await openList();
  // 用字符串传：函数形式会被 vitest 那一侧的转换改写，页里跑不了
  await page.evaluate('import("/src/store.ts").then((m) => m.openMobileHome())');
  await page.waitForSelector(".mpane.mhome main.home .home-ask");
}

describe("手机上的头像菜单", () => {
  it("顶栏只剩头像、搜索和新建", async () => {
    await openList();
    const header = page.locator(".mpane.list .mhead");
    expect(await header.locator("button").count()).toBe(3);
    expect(await header.locator(".me").count()).toBe(1);
  });

  it("点头像弹出五项，每项图标加文字，都点得进对应的页面", async () => {
    const items: [string, string][] = [
      ["收藏", ".setpage.stars-page"],
      ["插件", ".setpage.plugins"],
      ["知识库", ".setpage.knowledge"],
      ["应用", ".setpage.apps-page"],
      ["设置", ".setpage.settings-page"],
    ];
    for (const [label, ready] of items) {
      await openList();
      await page.locator(".mpane.list .mhead .me").click();
      const entry = page.locator(".nav-menu button").filter({ hasText: label });
      expect(await entry.count()).toBe(1);
      // 每项左边一个图标，不是光一行字
      expect(await entry.locator("svg").count()).toBe(1);
      await entry.click();
      await page.waitForSelector(ready);
      expect(await page.locator(".nav-menu").count()).toBe(0);
    }
  }, TIMEOUT);
});

describe("手机首页", () => {
  it("从右边推进来，是首页那一份内容：问候、摘要、输入框、推荐胶囊、模块一列往下排", async () => {
    await openHome();
    const home = page.locator(".mpane.mhome");
    expect(await home.isVisible()).toBe(true);
    // 问候和「N 件等你确认 · N 件进行中」那一行
    expect((await home.locator(".home-hi h1").innerText()).trim().length).toBeGreaterThan(0);
    const summary = await home.locator(".home-sum").innerText();
    expect(summary).toMatch(/件等你确认/);
    expect(summary).toMatch(/件进行中/);
    // 输入框左边是选助手的胶囊
    expect(await home.locator(".home-ask .home-who").count()).toBe(1);
    expect(await home.locator(".home-sug .sg").count()).toBeGreaterThan(0);
    // 模块都在，而且是一列：左右位置一样，从上往下排
    const boxes = await home.locator(".hboard .hm-slot").evaluateAll((nodes) =>
      nodes.map((node) => { const r = node.getBoundingClientRect(); return { left: Math.round(r.left), top: Math.round(r.top) }; }),
    );
    expect(boxes.length).toBeGreaterThan(2);
    expect(new Set(boxes.map((box) => box.left)).size).toBe(1);
    expect(boxes.map((box) => box.top)).toEqual([...boxes.map((box) => box.top)].sort((a, b) => a - b));
    // 手机上不排首页
    expect(await home.locator(".home-edit").count()).toBe(0);
  }, TIMEOUT);

  it("左上角的返回回到列表", async () => {
    await openHome();
    await page.locator(".mpane.mhome .chead-btn.left").click();
    await page.waitForSelector(".mpane.mhome", { state: "detached" });
    expect(await page.locator(".mpane.list .mhead").count()).toBe(1);
  }, TIMEOUT);

  it("点推荐胶囊：发给那颗胶囊对应的助手，并进它的对话", async () => {
    await openHome();
    const pill = page.locator('.mpane.mhome .sg[data-assistant="house"]');
    const text = (await pill.innerText()).trim();
    expect(text.length).toBeGreaterThan(0);
    await pill.click();
    await page.waitForSelector(".mpane.chat .mmsgs");
    // 对话页是「家里 NAS」的，用户那条消息就是胶囊上那句话
    expect((await page.locator(".mpane.chat .ccap-nm").innerText()).trim()).toBe("家里 NAS");
    expect((await page.locator(".mpane.chat .hov.right .u-text").last().innerText()).trim()).toBe(text);
  }, TIMEOUT);
});
