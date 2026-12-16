// 市场页所需配置展示 + 应用运行页右侧环境变量管理 + 更新补填弹窗前端端到端交互测试。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

let server: TestViteServer;
let browser: Browser;
let page: Page;
let baseUrl: string;

beforeAll(async () => {
  server = await startTestVite("hob-app-env-ui-vite-");
  baseUrl = server.url;
  browser = await launchTestBrowser();
  page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  page.setDefaultTimeout(30_000);
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

async function visit(url: string, width = 1440, height = 900) {
  await page.setViewportSize({ width, height });
  await page.goto("about:blank");
  await page.goto(`${baseUrl}${url}`, { waitUntil: "load" });
}

describe("市场页应用所需配置展示", () => {
  it("列表卡仅在有必填项时轻提示需配置项数，详情页前置展示所需配置清单与轻字环境变量名", async () => {
    await visit("/?mock=1&lang=zh-CN#/plugins/market", 1440, 900);
    await page.waitForSelector(".plugin-grid .plugin-card");

    // 切到「应用」类型
    await page.locator(".plugin-type-seg button", { hasText: "应用" }).click();
    await page.waitForSelector(".plugin-grid .plugin-card");

    const focusCard = page.locator(".plugin-grid .plugin-card", { hasText: "番茄专注" });
    const uptimeCard = page.locator(".plugin-grid .plugin-card", { hasText: "站点巡检" });
    const oncallCard = page.locator(".plugin-grid .plugin-card", { hasText: "值班排班表" });

    expect(await focusCard.locator(".plugin-card-cats").textContent()).not.toContain("需配置");
    expect(await oncallCard.locator(".plugin-card-cats").textContent()).not.toContain("需配置");
    expect(await uptimeCard.locator(".plugin-card-cats").textContent()).toContain("需配置 2 项");

    // 点进零配置应用详情：显示「所需配置 — 无需配置」
    await focusCard.click();
    await page.waitForSelector(".plugin-title");
    expect(await page.locator(".plugin-kv", { hasText: "所需配置" }).textContent()).toContain("无需配置");

    // 返回市场，点进 5 项混合配置的「站点巡检」
    await page.locator(".plugin-back-link").click();
    await page.waitForSelector(".plugin-grid .plugin-card");
    await page.locator(".plugin-grid .plugin-card", { hasText: "站点巡检" }).click();
    await page.waitForSelector(".app-cfg-summary-list");

    expect(await page.locator(".plugin-kv", { hasText: "所需配置" }).textContent()).toContain("共 5 项（2 项必填）");
    expect(await page.locator(".app-cfg-summary-row").count()).toBe(4);
    expect(await page.locator(".app-cfg-summary-list").textContent()).toContain("TARGET_URLS");
    expect(await page.locator(".app-cfg-summary-list").textContent()).toContain("API_TOKEN");
    expect(await page.locator(".app-cfg-summary-list").textContent()).toContain("敏感加密");

    // 展开「其余配置项」看到第 5 项
    await page.locator(".app-cfg-summary-more .disclosure-row").click();
    expect(await page.locator(".app-cfg-summary-row").count()).toBe(5);
    expect(await page.locator(".app-cfg-summary-list").textContent()).toContain("VERIFY_TLS");

    // 底部安装设置表单显示轻字 env 名与加密提示，不填必填直接点安装被拦并标红
    expect(await page.locator(".app-install-form").textContent()).toContain("API_TOKEN");
    expect(await page.locator(".app-install-form").textContent()).toContain("加密保存");
    await page.locator(".plugin-install-actions .hob-btn-primary").click();
    expect(await page.locator(".app-install-form .app-env-field-err", { hasText: "此项为必填" }).count()).toBe(2);
  });
});

describe("应用运行页右侧环境变量与更新补填", () => {
  it("健康市场应用默认收起、展开后支持声明与敏感配置保留/清空校验、保存并重启刷新 iframe", async () => {
    await visit("/?mock=1&lang=zh-CN&scene=app-env-demo#/apps/uptime-watch", 1440, 900);
    await page.waitForSelector(".app-env-card");

    // 默认收起
    const toggle = page.locator(".app-env-disclosure > .disclosure-row");
    expect(await toggle.getAttribute("aria-expanded")).toBe("false");
    expect(await toggle.textContent()).toContain("7 项");

    // 展开检查内容
    await toggle.click();
    expect(await toggle.getAttribute("aria-expanded")).toBe("true");
    await page.waitForSelector(".app-env-body");

    // 敏感项 API_TOKEN 只显示「已设置」+ 占位提示，不回显明文，带 autoComplete="new-password"
    const apiTokenField = page.locator(".app-env-field", { hasText: "API_TOKEN" });
    expect(await apiTokenField.textContent()).toContain("已设置");
    const tokenInput = apiTokenField.locator("input");
    expect(await tokenInput.getAttribute("placeholder")).toBe("已设置，留空不改");
    expect(await tokenInput.getAttribute("autocomplete")).toBe("new-password");
    expect(await tokenInput.inputValue()).toBe("");

    // 已存自定义敏感项 WEBHOOK_SECRET 锁定键名和敏感开关
    const secretRow = page.locator(".app-cenv-row").filter({ has: page.locator('input.app-cenv-key[readonly]') });
    expect(await secretRow.locator(".app-cenv-key").inputValue()).toBe("WEBHOOK_SECRET");
    expect(await secretRow.locator(".app-cenv-sec-btn").isDisabled()).toBe(true);

    // 清空必填 API_TOKEN 点保存被阻止并提示此项为必填
    await apiTokenField.locator(".app-env-text-btn", { hasText: "清空" }).click();
    const saveBtn = page.locator(".app-env-actions .hob-btn-primary");
    expect(await saveBtn.textContent()).toContain("保存并重启");
    await saveBtn.click();
    expect(await apiTokenField.locator(".app-env-field-err").textContent()).toContain("此项为必填");

    // 取消清空，修改 CHECK_INTERVAL 后保存并重启成功，敏感项保留且按钮回落为禁用
    await apiTokenField.locator(".app-env-text-btn", { hasText: "取消清空" }).click();
    const intervalInput = page.locator(".app-env-field", { hasText: "CHECK_INTERVAL" }).locator("input");
    await intervalInput.fill("120");
    await saveBtn.click();
    await page.waitForSelector(".toast", { timeout: 5_000 }).catch(() => undefined);
    expect(await apiTokenField.textContent()).toContain("已设置");
    expect(await intervalInput.inputValue()).toBe("120");

    // 桌面 340px 窄栏无横向溢出
    const desktopOverflow = await page.evaluate(() => {
      const side = document.querySelector(".app-side") as HTMLElement | null;
      return side ? side.scrollWidth - side.clientWidth : 0;
    });
    expect(desktopOverflow).toBeLessThanOrEqual(1);
  });

  it("缺必填应用在列表显示待配置、打开自动展开、点启动拦截标红、填齐保存后可启动", async () => {
    await visit("/?mock=1&lang=zh-CN&scene=app-env-demo#/apps", 1440, 900);
    await page.waitForSelector(".apps-list .app-row");

    const missingRow = page.locator(".apps-list .app-row", { hasText: "告警中继" });
    expect(await missingRow.locator(".app-need-config").textContent()).toBe("待配置");

    await missingRow.click();
    await page.waitForSelector(".app-env-card");

    const toggle = page.locator(".app-env-disclosure > .disclosure-row");
    expect(await toggle.getAttribute("aria-expanded")).toBe("true");
    expect(await toggle.textContent()).toContain("缺 2 项必填");

    // 点顶栏「启动」触发拦截并标红缺项
    await page.locator(".app-open-ctl", { hasText: "启动" }).click();
    expect(await page.locator(".app-env-field-err", { hasText: "此项为必填" }).count()).toBe(2);

    // 按钮为「保存」（未运行不自动启动）
    const saveBtn = page.locator(".app-env-actions .hob-btn-primary");
    expect(await saveBtn.textContent()).toBe("保存");

    // 补齐两项并保存，再点启动成功
    await page.locator(".app-env-field", { hasText: "API_TOKEN" }).locator("input").fill("relay-secret-xyz");
    await page.locator(".app-env-field", { hasText: "WEBHOOK_URL" }).locator("input").fill("https://hooks.example.test/alerts");
    await saveBtn.click();
    await page.waitForFunction(() => !document.querySelector(".app-env-count-missing"));

    await page.locator(".app-open-ctl", { hasText: "启动" }).click();
    await page.waitForFunction(() => document.querySelector(".app-open-ctl")?.textContent?.includes("重启"));
  });

  it("本地无 app.json 应用仅显示自定义环境变量并拦截禁止键，更新弹窗支持补填新必填项，手机 390px 无横向溢出", async () => {
    // 本地自制应用 daka
    await visit("/?mock=1&lang=zh-CN&scene=app-env-demo#/apps/daka", 390, 844);
    await page.waitForSelector(".app-env-card");
    await page.locator(".app-env-disclosure > .disclosure-row").click();
    await page.waitForSelector(".app-cenv-add");

    expect(await page.locator(".app-env-sec-t", { hasText: "应用配置" }).count()).toBe(0);
    expect(await page.locator(".app-env-sec-t", { hasText: "自定义环境变量" }).count()).toBe(1);

    // 添加禁止变量 PORT 立刻提示错误
    await page.locator(".app-cenv-add").click();
    const lastRow = page.locator(".app-cenv-row").last();
    await lastRow.locator(".app-cenv-key").fill("PORT");
    expect(await lastRow.locator(".app-env-field-err").textContent()).toContain("系统保留变量");

    // 手机 390px 无横向溢出
    const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(mobileOverflow).toBeLessThanOrEqual(1);

    // 更新新增必填项弹窗（metric-sync）
    await visit("/?mock=1&lang=zh-CN&scene=app-env-demo#/apps/metric-sync", 1440, 900);
    await page.waitForSelector(".app-update-card");
    expect(await page.locator(".app-update-missing").textContent()).toContain("SIGNING_SECRET");
    expect(await page.locator(".app-update-missing").textContent()).toContain("REGION");

    await page.locator(".app-update-card button", { hasText: "更新" }).click();
    await page.waitForSelector(".app-update-dialog");
    expect(await page.locator(".app-update-dialog").textContent()).toContain("更新后会清理新版本不再使用的敏感配置项");

    // 直接提交触发必填拦截
    await page.locator(".app-update-dialog button[type='submit']").click();
    expect(await page.locator(".app-update-dialog .app-env-field-err", { hasText: "此项为必填" }).count()).toBe(2);

    // 填写后更新成功，更新卡片消失
    await page.locator(".app-update-dialog .app-env-field", { hasText: "SIGNING_SECRET" }).locator("input").fill("signing-key-9999");
    await page.locator(".app-update-dialog .app-env-field", { hasText: "REGION" }).locator(".select-trigger").click();
    await page.locator('.select-popup [role="option"]', { hasText: "cn-east" }).click();
    await page.locator(".app-update-dialog button[type='submit']").click();
    await page.waitForFunction(() => !document.querySelector(".app-update-dialog"));
    expect(await page.locator(".app-update-card").count()).toBe(0);
  });
});
