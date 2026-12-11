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

    // 回到全部来源 + 全部类型，输入搜索词「日志」，核对类型、分类、来源数量
    await sourceSelect.click();
    await page.locator('.select-popup [role="option"]', { hasText: "全部来源" }).click();
    await page.locator(".plugin-type-seg button").first().click();
    await page.locator(".plugin-search input").fill("日志");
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

  it("默认不显示已安装的插件和应用，打开「显示已安装」后显示并同步更新各选项数量", async () => {
    await openMarket(1440, 900);

    const installedToggle = page.locator(".plugin-installed-toggle");
    expect(await installedToggle.getAttribute("aria-checked")).toBe("false");

    // 默认状态下已安装的插件（GitHub、Gmail、密码库、Bitwarden）不出现在市场列表
    const initialAll = Number(await page.locator(".plugin-type-seg button").nth(0).locator(".plugin-chip-count").textContent());
    const initialPlugins = Number(await page.locator(".plugin-type-seg button").nth(1).locator(".plugin-chip-count").textContent());
    const initialApps = Number(await page.locator(".plugin-type-seg button").nth(2).locator(".plugin-chip-count").textContent());
    expect(await page.locator(".plugin-grid .plugin-card .plugin-state", { hasText: "已安装" }).count()).toBe(0);
    expect(await page.locator(".plugin-grid .plugin-card .name", { hasText: /^GitHub$/ }).count()).toBe(0);

    // 默认切到「应用」也不显示已安装的「日常账本」
    await page.locator(".plugin-type-seg button", { hasText: "应用" }).click();
    expect(await page.locator(".plugin-grid .plugin-card").count()).toBe(initialApps);
    expect(await page.locator(".plugin-grid .plugin-card .name", { hasText: "日常账本" }).count()).toBe(0);

    // 打开「显示已安装」：已安装应用出现，类型数量同步增加
    await installedToggle.click();
    expect(await installedToggle.getAttribute("aria-checked")).toBe("true");
    const expandedApps = Number(await page.locator(".plugin-type-seg button").nth(2).locator(".plugin-chip-count").textContent());
    expect(expandedApps).toBeGreaterThan(initialApps);
    expect(await page.locator(".plugin-grid .plugin-card").count()).toBe(expandedApps);
    expect(await page.locator(".plugin-grid .plugin-card .name", { hasText: "日常账本" }).count()).toBe(1);

    // 切回「全部」：已安装插件（如 GitHub、Gmail）也出现，总数等于未安装 + 已安装
    await page.locator(".plugin-type-seg button").first().click();
    const expandedAll = Number(await page.locator(".plugin-type-seg button").nth(0).locator(".plugin-chip-count").textContent());
    const expandedPlugins = Number(await page.locator(".plugin-type-seg button").nth(1).locator(".plugin-chip-count").textContent());
    expect(expandedPlugins).toBeGreaterThan(initialPlugins);
    expect(expandedAll).toBeGreaterThan(initialAll);
    expect(await page.locator(".plugin-grid .plugin-card .name", { hasText: /^GitHub$/ }).count()).toBe(1);
    expect(await countAllPages()).toBe(expandedAll);
  });

  it("每页固定 24 条、卡片尺寸一致、换页后滚回列表顶部，手机端翻页点击区不小于 44px", async () => {
    await openMarket(1440, 900);

    const measureCards = () =>
      page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>(".plugin-grid .plugin-card")].map((el) => {
          const r = el.getBoundingClientRect();
          return {
            title: el.querySelector(".name")?.textContent?.trim() ?? "",
            width: Math.round(r.width),
            height: Math.round(r.height),
          };
        }),
      );

    const cards1440 = await measureCards();
    expect(cards1440.length).toBe(24);
    expect(new Set(cards1440.map((c) => c.width)).size).toBe(1);
    expect(new Set(cards1440.map((c) => c.height)).size).toBe(1);

    // 向下滚动再翻到第 2 页，页面自动滚回顶部
    await page.evaluate(() => {
      const main = document.querySelector<HTMLElement>(".plugin-main")!;
      main.scrollTop = main.scrollHeight;
    });
    expect(await page.evaluate(() => document.querySelector<HTMLElement>(".plugin-main")!.scrollTop)).toBeGreaterThan(0);
    await page.getByRole("button", { name: "下一页" }).click();
    await expect.poll(() => page.locator(".plugin-page-status").textContent()).toMatch(/^2\s*\//);
    expect(await page.evaluate(() => document.querySelector<HTMLElement>(".plugin-main")!.scrollTop)).toBe(0);
    expect((await measureCards()).length).toBe(24);

    // 缩小到 1280×720：每页数量仍是固定 24 条
    await page.setViewportSize({ width: 1280, height: 720 });
    const cards1280 = await measureCards();
    expect(cards1280.length).toBe(24);
    expect(new Set(cards1280.map((c) => c.height)).size).toBe(1);

    // 手机 390×844：顶栏「已安装」「市场」带数量、每页同样固定 24 条、翻页按钮点击区不小于 44px
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForSelector(".plugin-categories .hob-chip");
    const mobileTabs = page.locator(".plugin-categories .hob-chip");
    const mobileInstalledCount = Number(await mobileTabs.nth(0).locator(".plugin-chip-count").textContent());
    const mobileMarketCount = Number(await mobileTabs.nth(1).locator(".plugin-chip-count").textContent());
    expect(mobileInstalledCount).toBeGreaterThan(0);
    expect(mobileMarketCount).toBeGreaterThan(48);
    if (!(await mobileTabs.nth(1).evaluate((el) => el.classList.contains("on")))) {
      await mobileTabs.nth(1).click();
    }
    await page.waitForSelector(".plugin-grid .plugin-card");
    const cards390 = await measureCards();
    expect(cards390.length).toBe(24);
    expect(new Set(cards390.map((c) => c.height)).size).toBe(1);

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
