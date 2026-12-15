import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser, freezeClock } from "./chrome.ts";

type Probe = {
  columns: () => { main: string[]; side: string[] };
  askIds: () => string[];
  approvalStatus: (id: string) => string | undefined;
  suggestions: () => string[];
  draft: () => string;
  target: () => string;
  sentTo: (assistantId: string, text: string) => boolean;
  sel: () => string | null;
  saved: () => unknown;
  panelTop: () => { kind?: string; id?: string } | null;
  routineByName: (name: string) => string | null;
};

/** 在页面里跑一段只用窗口上探针的小函数：探针在 fixture 里挂好，测试从外面点真按钮。 */
const probe = <T>(fn: (p: Probe) => T): Promise<T> =>
  page.evaluate(`(${fn.toString()})(window.__homeFeed)`) as Promise<T>;

let server: ViteDevServer;
let browser: Browser;
let page: Page;
let cacheDir: string;
const BROWSER_TEST_TIMEOUT = 90_000;

beforeAll(async () => {
  // 每个文件用自己的依赖缓存，免得并发时几个 vite 服务互相顶掉预构建结果（504 Outdated Optimize Dep）
  cacheDir = mkdtempSync(join(tmpdir(), "hob-home-feed-vite-"));
  server = await createServer({ cacheDir, server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  browser = await launchTestBrowser();
  page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  page.setDefaultTimeout(60_000);
  page.setDefaultNavigationTimeout(60_000);
  // 每个用例从默认排布开始；要看「刷新后还在」的用例带 keep=1
  await page.addInitScript(() => { if (!location.search.includes("keep=1")) localStorage.removeItem("hob.ui"); });
  // 首页按真实时间算「今天」，钉住时钟，免得午夜前后跑结果不一样
  await freezeClock(page);
});
afterAll(async () => {
  await browser?.close();
  await server?.close();
  if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
});

async function fixture(scene: string, keep = false) {
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("测试服务器没有端口");
  await page.goto(`http://127.0.0.1:${address.port}/test/home-feed-fixture.html?mock=1&scene=${scene}${keep ? "&keep=1" : ""}`);
  await page.waitForFunction(() => Boolean((window as unknown as { __homeFeed?: Probe }).__homeFeed));
  // 首页头部总在；有模块的场景等 HomeBoard 下一帧挂载完成再探针
  await page.waitForFunction(
    (expectBoard) => Boolean(document.querySelector(".home-head")) && (!expectBoard || Boolean(document.querySelector(".hboard"))),
    scene !== "home-empty",
  );
}

describe("电脑首页的模块", () => {
  it("默认两栏：左边等你处理、进行中，右边今天、应用；推荐是输入框下面的胶囊", async () => {
    await fixture("s1");
    expect(await probe((p) => p.columns())).toEqual({ main: ["asks", "live"], side: ["today", "apps"] });
    expect(await page.locator(".hs-row.live").count()).toBeGreaterThan(0);
    expect(await page.locator(".hd-dot").count()).toBeGreaterThan(0);
    expect(await page.locator(".ha").count()).toBeGreaterThan(0);
    // 点开头三个方块去下面的模块
    expect(await page.locator(".hs-tile").count()).toBe(4);
    expect(await page.locator(".hs-tile.hot .hs-l").first().innerText()).toBe("等你处理");
    // 胶囊在输入框正下方、模块上面，最多四颗
    expect(await page.locator(".home-ask + .home-sug .sg").count()).toBeGreaterThan(0);
    expect(await page.locator(".sg").count()).toBeLessThanOrEqual(4);
  }, BROWSER_TEST_TIMEOUT);

  it("四格数字：前三格滚到对应的模块，0 件的格子不能点", async () => {
    await fixture("s1");
    for (const [label, part] of [["等你处理", "asks"], ["进行中", "live"], ["今天做完", "today"]] as const) {
      await page.locator(".hs-tile", { hasText: label }).click();
      await page.waitForFunction((name) => {
        const scroller = document.querySelector("main.home");
        const slot = document.querySelector(`main.home [data-module="${name}"]`);
        if (!scroller || !slot) return false;
        const gap = slot.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        // 最后一格在有内容时滚得到；底部没有更多内容时它停在上半屏
        return gap >= -2 && gap <= scroller.clientHeight - 40;
      }, part);
    }
  }, BROWSER_TEST_TIMEOUT);

  it("下一个定时那格写着钟点，点了打开那个定时", async () => {
    await fixture("s1");
    const tile = page.locator(".hs-tile").nth(3);
    expect((await tile.locator(".hs-n").innerText()).trim()).toMatch(/^\d{2}:\d{2}$/);
    const name = (await tile.locator(".hs-l").innerText()).trim();
    const id = await page.evaluate((routine) => (window as unknown as { __homeFeed: Probe }).__homeFeed.routineByName(routine), name);
    expect(id).toBeTruthy();
    await tile.click();
    expect(await probe((p) => p.panelTop())).toEqual({ kind: "routine", id });
  }, BROWSER_TEST_TIMEOUT);

  it("问题上点选项就走同一套回答，答完就不在首页了", async () => {
    await fixture("s1");
    const ids = await probe((p) => p.askIds());
    expect(ids.length).toBeGreaterThan(0);
    const id = ids[0]!;
    const before = ids.length;
    await page.locator(`.hs-opts[data-approval="${id}"] .hs-opt`).first().click();
    await page.waitForFunction((target) => (window as unknown as { __homeFeed: Probe }).__homeFeed.approvalStatus(target) === "answered", id);
    await page.waitForFunction((n) => document.querySelectorAll(".hs-ask").length === n - 1, before);
    expect(await probe((p) => p.askIds())).not.toContain(id);
  }, BROWSER_TEST_TIMEOUT);

  it("几个问题一起摆出来横着排：宽的两张并排，多了左右滑", async () => {
    await fixture("home-asks");
    const geo = await page.locator(".hs-asks").evaluate((el) => ({
      width: el.clientWidth,
      scrollWidth: el.scrollWidth,
      cards: [...el.querySelectorAll(".hs-ask")].map((card) => { const box = card.getBoundingClientRect(); return { left: box.left, right: box.right }; }),
    }));
    expect(geo.cards).toHaveLength(4);
    const left = geo.cards[0]!.left;
    expect(geo.cards[1]!.right).toBeLessThanOrEqual(left + geo.width + 1);
    expect(geo.cards[2]!.left).toBeGreaterThanOrEqual(left + geo.width);
    expect(geo.scrollWidth).toBeGreaterThan(geo.width);
  }, BROWSER_TEST_TIMEOUT);

  it("什么都没有时不摆模块，摘要安静提示暂无待办事项", async () => {
    await fixture("home-empty");
    expect(await probe((p) => p.columns())).toEqual({ main: [], side: [] });
    expect(await page.locator(".hs-tiles").count()).toBe(1);
    expect(await page.locator(".hs-tile").count()).toBe(0);
    expect((await page.locator(".hs-calm").innerText()).trim()).toBe("今天暂无待办事项");
    const first = (await probe((p) => p.suggestions()))[0]!;
    const who = (await page.locator(".sg").first().getAttribute("data-assistant"))!;
    expect(first.length).toBeGreaterThan(0);
    await page.locator(".sg").first().click();
    await page.waitForFunction(([id, text]) => (window as unknown as { __homeFeed: Probe }).__homeFeed.sentTo(id, text), [who, first]);
    expect(await probe((p) => p.sel())).toBe(who);
    // 不填进输入框，也不留在首页
    expect(await probe((p) => p.draft())).toBe("");
  }, BROWSER_TEST_TIMEOUT);

  it("输入框左上角换了助手，这句话就发给那个助手", async () => {
    await fixture("s1");
    expect(await probe((p) => p.target())).toBe("Hob");
    await page.locator(".home-who").click();
    await page.getByRole("option", { name: /写作/ }).click();
    expect(await probe((p) => p.target())).toBe("写作");
    await page.locator(".home-ask textarea").fill("先把提纲发我");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => (window as unknown as { __homeFeed: Probe }).__homeFeed.sentTo("page", "先把提纲发我"));
    expect(await probe((p) => p.sel())).toBe("page");
  }, BROWSER_TEST_TIMEOUT);

  it("编辑时收起一个模块，它进到添加里；刷新后照旧，加回来放回原来那一栏的最后", async () => {
    await fixture("s1");
    await page.getByRole("button", { name: "编辑首页" }).click();
    await page.getByRole("button", { name: "从首页收起「应用」" }).click();
    expect((await probe((p) => p.columns())).side).toEqual(["today"]);
    expect(await page.locator('.hadd-item[data-module="apps"]').count()).toBe(1);
    expect(await probe((p) => p.saved())).toEqual({ main: ["asks", "live"], side: ["today"] });
    await page.getByRole("button", { name: "完成" }).click();
    await fixture("s1", true);
    expect((await probe((p) => p.columns())).side).toEqual(["today"]);
    await page.getByRole("button", { name: "编辑首页" }).click();
    await page.locator('.hadd-item[data-module="apps"]').click();
    expect((await probe((p) => p.columns())).side).toEqual(["today", "apps"]);
  }, BROWSER_TEST_TIMEOUT);

  it("编辑时按住一个模块拖到另一栏的模块上半截，就排到它前面", async () => {
    await fixture("s1");
    await page.getByRole("button", { name: "编辑首页" }).click();
    await page.dragAndDrop('.hm-slot[data-module="today"]', '.hm-slot[data-module="asks"]', { sourcePosition: { x: 120, y: 60 }, targetPosition: { x: 200, y: 20 } });
    expect(await probe((p) => p.columns())).toEqual({ main: ["today", "asks", "live"], side: ["apps"] });
    expect(await probe((p) => p.saved())).toEqual({ main: ["today", "asks", "live"], side: ["apps"] });
  }, BROWSER_TEST_TIMEOUT);
});
