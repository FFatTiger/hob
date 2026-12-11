import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser } from "./chrome.ts";

let server: ViteDevServer;
let browser: Browser;
let page: Page;
let baseUrl: string;

beforeAll(async () => {
  server = await createServer({ server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  const addr = server.httpServer?.address() as import("node:net").AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
  browser = await launchTestBrowser();
  page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  page.setDefaultTimeout(30_000);
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

async function openMarket(width = 1440, height = 900) {
  await page.setViewportSize({ width, height });
  await page.goto("about:blank");
  await page.goto(`${baseUrl}/?mock=1&lang=zh-CN#/plugins/market`, { waitUntil: "load" });
  await page.waitForSelector(".plugin-grid .plugin-card");
}

async function countAllPages(): Promise<number> {
  if ((await page.locator(".plugin-page-status").count()) === 0) {
    return page.locator(".plugin-grid .plugin-card").count();
  }
  const statusText = await page.locator(".plugin-page-status").textContent();
  if (!statusText) {
    return page.locator(".plugin-grid .plugin-card").count();
  }
  const match = statusText.match(/(\d+)\s*\/\s*(\d+)/);
  if (!match) return page.locator(".plugin-grid .plugin-card").count();
  const totalPages = Number(match[2]);
  const perPage = await page.locator(".plugin-grid .plugin-card").count();
  // 跳到最后一页核对总数（支持直接点页码或连点下一页）
  for (let i = 1; i < totalPages; i++) {
    await page.getByRole("button", { name: "下一页" }).click();
  }
  const lastPageCount = await page.locator(".plugin-grid .plugin-card").count();
  // 回到第 1 页
  for (let i = 1; i < totalPages; i++) {
    await page.getByRole("button", { name: "上一页" }).click();
  }
  return (totalPages - 1) * perPage + lastPageCount;
}

describe("插件页分类数量与市场分页", () => {
  it("各分类、类型、来源与导航按钮都显示数量，且组合筛选后与展示条数一致", async () => {
    await openMarket(1440, 900);

    // 左侧栏「已安装的插件」数量与实际行一致
    const navInstalledCount = Number(await page.locator(".setnav .knowledge-label .plugin-label-count").textContent());
    const navInstalledRows = await page.locator(".setnav .plugin-navrow").count();
    expect(navInstalledCount).toBe(navInstalledRows);
    expect(navInstalledCount).toBeGreaterThan(0);

    // 默认状态下类型按钮数量之和与分页总条数一致
    const allCount = Number(await page.locator(".plugin-type-seg button").nth(0).locator(".plugin-chip-count").textContent());
    const pluginsCount = Number(await page.locator(".plugin-type-seg button").nth(1).locator(".plugin-chip-count").textContent());
    const appsCount = Number(await page.locator(".plugin-type-seg button").nth(2).locator(".plugin-chip-count").textContent());
    expect(allCount).toBe(pluginsCount + appsCount);
    expect(pluginsCount).toBeGreaterThan(20);
    expect(appsCount).toBeGreaterThan(0);
    expect(await countAllPages()).toBe(allCount);

    // 切换来源为「社区插件源」，再验证类型、分类与实际条数一致
    const sourceSelect = page.locator(".plugin-source-select");
    await sourceSelect.click();
    const communityOption = page.locator('.select-popup [role="option"]', { hasText: "社区插件源" });
    const expectedCommunity = Number(await communityOption.locator(".select-meta").textContent());
    await communityOption.click();
    const communityAll = Number(await page.locator(".plugin-type-seg button").nth(0).locator(".plugin-chip-count").textContent());
    expect(communityAll).toBe(expectedCommunity);
    expect(await countAllPages()).toBe(expectedCommunity);

    // 再切到「应用」类型，验证条数与来源下拉按钮数量一致
    const appsTab = page.locator(".plugin-type-seg button", { hasText: "应用" });
    const expectedCommunityApps = Number(await appsTab.locator(".plugin-chip-count").textContent());
    await appsTab.click();
    expect(await page.locator(".plugin-grid .plugin-card").count()).toBe(expectedCommunityApps);
    expect(await sourceSelect.textContent()).toContain(String(expectedCommunityApps));

    // 回到全部来源 + 全部类型，输入搜索词「代码」，核对类型、分类、来源数量
    await sourceSelect.click();
    await page.locator('.select-popup [role="option"]', { hasText: "全部来源" }).click();
    await page.locator(".plugin-type-seg button").first().click();
    await page.locator(".plugin-search input").fill("代码");
    const searchAll = Number(await page.locator(".plugin-type-seg button").nth(0).locator(".plugin-chip-count").textContent());
    expect(searchAll).toBeGreaterThan(0);
    expect(await countAllPages()).toBe(searchAll);

    // 搜索词下数为 0 的分类带 is-empty 变灰
    expect(await page.locator(".plugin-category-filter button.is-empty").count()).toBeGreaterThan(0);
    const devCatBtn = page.locator(".plugin-category-filter button", { hasText: "开发工具" });
    const expectedDev = Number(await devCatBtn.locator(".plugin-chip-count").textContent());
    await devCatBtn.click();
    expect(await countAllPages()).toBe(expectedDev);
  });

  it("每页数量随窗口变化，不出现垂直滚动条，卡片尺寸一致，且缩放留在包含原首卡的那一页", async () => {
    await openMarket(1440, 900);

    const measureView = () =>
      page.evaluate(() => {
        const main = document.querySelector<HTMLElement>(".plugin-main-market")!;
        const cards = [...document.querySelectorAll<HTMLElement>(".plugin-grid .plugin-card")].map((el) => {
          const r = el.getBoundingClientRect();
          return {
            title: el.querySelector(".name")?.textContent?.trim() ?? "",
            width: Math.round(r.width),
            height: Math.round(r.height),
          };
        });
        return {
          clientHeight: main.clientHeight,
          scrollHeight: main.scrollHeight,
          cards,
        };
      });

    const m1440 = await measureView();
    expect(m1440.scrollHeight).toBeLessThanOrEqual(m1440.clientHeight);
    expect(m1440.cards.length).toBeGreaterThanOrEqual(6);
    // 所有卡片宽高完全一致
    expect(new Set(m1440.cards.map((c) => c.width)).size).toBe(1);
    expect(new Set(m1440.cards.map((c) => c.height)).size).toBe(1);

    // 翻到第 3 页并记录该页第一张卡片
    await page.getByRole("button", { name: "下一页" }).click();
    await page.getByRole("button", { name: "下一页" }).click();
    await expect.poll(() => page.locator(".plugin-page-status").textContent()).toMatch(/^3\s*\//);
    const page3FirstTitle = (await page.locator(".plugin-grid .plugin-card .name").first().textContent())?.trim();
    expect(page3FirstTitle).toBeTruthy();

    // 缩小到 1280×720：每页条数减少、仍无滚动条、且当前页包含原来的首卡
    await page.setViewportSize({ width: 1280, height: 720 });
    await expect.poll(async () => (await measureView()).cards.length).toBeLessThan(m1440.cards.length);
    const m1280 = await measureView();
    expect(m1280.scrollHeight).toBeLessThanOrEqual(m1280.clientHeight);
    expect(m1280.cards.map((c) => c.title)).toContain(page3FirstTitle);
    expect(new Set(m1280.cards.map((c) => c.height)).size).toBe(1);

    // 手机 390×844：顶栏「已安装」「市场」带数量、市场无滚动条、翻页按钮点击区不小于 44px
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForSelector(".plugin-categories .hob-chip");
    const mobileTabs = page.locator(".plugin-categories .hob-chip");
    const mobileInstalledCount = Number(await mobileTabs.nth(0).locator(".plugin-chip-count").textContent());
    const mobileMarketCount = Number(await mobileTabs.nth(1).locator(".plugin-chip-count").textContent());
    expect(mobileInstalledCount).toBeGreaterThan(0);
    expect(mobileMarketCount).toBeGreaterThan(20);
    // 手机上默认如果在市场页，核对单列无滚动条与点击区
    if (!(await mobileTabs.nth(1).evaluate((el) => el.classList.contains("on")))) {
      await mobileTabs.nth(1).click();
    }
    await page.waitForSelector(".plugin-grid .plugin-card");
    const m390 = await measureView();
    expect(m390.scrollHeight).toBeLessThanOrEqual(m390.clientHeight);
    expect(m390.cards.length).toBeLessThan(m1280.cards.length);
    expect(new Set(m390.cards.map((c) => c.height)).size).toBe(1);

    // 核对手机上翻页按钮 ::after 扩出的点击区至少 44×44
    const hitSizes = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>(".plugin-pager .plugin-page-btn")].map((btn) => {
        const rect = btn.getBoundingClientRect();
        const after = getComputedStyle(btn, "::after");
        const top = parseFloat(after.top) || 0;
        const bottom = parseFloat(after.bottom) || 0;
        const left = parseFloat(after.left) || 0;
        const right = parseFloat(after.right) || 0;
        return {
          width: rect.width - left - right,
          height: rect.height - top - bottom,
        };
      }),
    );
    expect(hitSizes.length).toBeGreaterThanOrEqual(2);
    for (const size of hitSizes) {
      expect(size.width).toBeGreaterThanOrEqual(44);
      expect(size.height).toBeGreaterThanOrEqual(44);
    }
  });

  it("翻页按钮与左右方向键可翻页，输入框聚焦时不响应方向键，改筛选回第 1 页，从详情返回保留页码", async () => {
    await openMarket(1440, 900);

    await expect.poll(() => page.locator(".plugin-page-status").textContent()).toMatch(/^1\s*\//);

    // 点页码 2
    await page.getByRole("button", { name: "第 2 页" }).click();
    await expect.poll(() => page.locator(".plugin-page-status").textContent()).toMatch(/^2\s*\//);

    // 键盘右键到第 3 页、左键回第 2 页
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => page.locator(".plugin-page-status").textContent()).toMatch(/^3\s*\//);
    await page.keyboard.press("ArrowLeft");
    await expect.poll(() => page.locator(".plugin-page-status").textContent()).toMatch(/^2\s*\//);

    // 焦点在搜索框里时，左右方向键不翻页
    const search = page.locator(".plugin-search input");
    await search.focus();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowLeft");
    expect(await page.locator(".plugin-page-status").textContent()).toMatch(/^2\s*\//);

    // 从第 2 页点进未安装插件详情再返回，仍停在第 2 页
    const cardOnPage2 = page.locator(".plugin-grid .plugin-card").first();
    const cardTitle = (await cardOnPage2.locator(".name").textContent())?.trim();
    await cardOnPage2.click();
    await page.waitForSelector(".plugin-back-link");
    await page.locator(".plugin-back-link").click();
    await page.waitForSelector(".plugin-grid .plugin-card");
    expect(await page.locator(".plugin-page-status").textContent()).toMatch(/^2\s*\//);
    expect((await page.locator(".plugin-grid .plugin-card .name").first().textContent())?.trim()).toBe(cardTitle);

    // 从第 2 页切进左侧已安装插件详情再点回「市场」，仍停在第 2 页
    await page.locator(".setnav .plugin-navrow").first().click();
    await page.waitForSelector(".plugin-identity");
    await page.locator(".setnav .plugin-market-nav").click();
    await page.waitForSelector(".plugin-grid .plugin-card");
    expect(await page.locator(".plugin-page-status").textContent()).toMatch(/^2\s*\//);

    // 翻到最后一页（包含应用卡片），点进应用详情再返回，仍停在那一页
    const lastPageNum = Number((await page.locator(".plugin-page-status").textContent())?.match(/\/\s*(\d+)/)?.[1] ?? 1);
    await page.getByRole("button", { name: `第 ${lastPageNum} 页` }).click();
    await expect.poll(() => page.locator(".plugin-page-status").textContent()).toMatch(new RegExp(`^${lastPageNum}\\s*/`));
    await page.locator(".plugin-grid .plugin-card").last().click();
    await page.waitForSelector(".plugin-back-link");
    await page.locator(".plugin-back-link").click();
    await page.waitForSelector(".plugin-grid .plugin-card");
    expect(await page.locator(".plugin-page-status").textContent()).toMatch(new RegExp(`^${lastPageNum}\\s*/`));

    // 改筛选条件回到第 1 页
    await page.locator(".plugin-type-seg button", { hasText: "插件" }).click();
    await expect.poll(() => page.locator(".plugin-page-status").textContent()).toMatch(/^1\s*\//);

    // 再翻到第 2 页，输入搜索词也会回到第 1 页
    await page.getByRole("button", { name: "下一页" }).click();
    await expect.poll(() => page.locator(".plugin-page-status").textContent()).toMatch(/^2\s*\//);
    await search.fill("a");
    if ((await page.locator(".plugin-page-status").count()) > 0) {
      expect(await page.locator(".plugin-page-status").textContent()).toMatch(/^1\s*\//);
    }
  });
});
