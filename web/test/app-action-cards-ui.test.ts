// 市场应用安装确认卡（AppInstallCard）与应用环境变量安全配置卡（AppEnvCard）前端端到端交互测试。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

let server: TestViteServer;
let browser: Browser;
let page: Page;
let baseUrl: string;

beforeAll(async () => {
  server = await startTestVite("hob-app-action-cards-vite-");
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
  await page.waitForSelector(".app-action-card");
}

describe("市场应用安装确认卡与安全配置卡交互", () => {
  it("安装确认卡：必填校验、展开详情、填密钥提交后收成一行零明文、取消态与 TOCTOU 过期态", async () => {
    await visit("/?mock=1&lang=zh-CN&scene=app-market-env-cards", 1440, 900);

    const openInstallCard = page.locator(".app-action-card", { hasText: "Webhook 转发器" });
    await openInstallCard.waitFor({ state: "visible" });
    expect(await openInstallCard.textContent()).toContain("第三方");
    expect(await openInstallCard.textContent()).toContain("以 Hob 的权限运行");
    // 准备命令、启动命令默认收在「会运行什么」折叠区里
    expect(await openInstallCard.textContent()).not.toContain("npm ci --omit=dev");
    await openInstallCard.locator(".disclosure-row", { hasText: "会运行什么" }).click();
    expect(await openInstallCard.textContent()).toContain("npm ci --omit=dev");
    expect(await openInstallCard.textContent()).toContain("node server.mjs");
    expect(await openInstallCard.textContent()).toContain("API_TOKEN");

    // 预填值 CHECK_INTERVAL 为 30
    const intervalInput = openInstallCard.locator("[data-env-key='CHECK_INTERVAL'] input");
    expect(await intervalInput.inputValue()).toBe("30");

    // 敏感项输入框带占位提示「加密保存在本机」
    const tokenField = openInstallCard.locator("[data-env-key='API_TOKEN']");
    expect(await tokenField.locator("input").getAttribute("placeholder")).toBe("加密保存在本机");

    // 不填必填敏感项 API_TOKEN 直接点「安装」→ 就地标红，保持待处理态
    await openInstallCard.locator(".hc-actions .hob-btn-primary").click();
    await tokenField.locator(".hc-error", { hasText: "此项为必填" }).waitFor({ state: "visible" });

    // 填入敏感令牌并点击「安装」→ 整张卡收成一行，DOM 中绝无明文
    const SECRET = "ui-install-secret-998877";
    await tokenField.locator("input").fill(SECRET);
    await openInstallCard.locator(".hc-actions .hob-btn-primary").click();

    await openInstallCard.locator(".aac-compact", { hasText: "已安装 Webhook 转发器 v1.3.0" }).waitFor({ state: "visible" });
    expect(await openInstallCard.locator(".aac-link", { hasText: "打开" }).count()).toBe(1);
    expect(await openInstallCard.locator(".hc-actions").count()).toBe(0);
    expect(await page.evaluate(() => document.body.innerHTML)).not.toContain(SECRET);

    // 验证取消态与 TOCTOU 过期态（均收成一行）
    const cancelledCard = page.locator(".app-action-card", { hasText: "订阅聚合" });
    expect(await cancelledCard.getAttribute("class")).toContain("hc-disabled");
    expect(await cancelledCard.textContent()).toContain("已取消安装 订阅聚合 v0.9.2");
    expect(await cancelledCard.locator(".hc-actions").count()).toBe(0);

    const expiredCard = page.locator(".app-action-card", { hasText: "值班排班表" });
    expect(await expiredCard.getAttribute("class")).toContain("hc-disabled");
    expect(await expiredCard.textContent()).toContain("发卡后市场应用清单或文件已变动");
    expect(await expiredCard.locator(".hc-actions").count()).toBe(0);

    // 官方源安装卡不显示第三方提醒
    await visit("/?mock=1&lang=zh-CN&scene=app-market-env-cards&card=install-official", 1440, 900);
    const officialCard = page.locator(".app-action-card", { hasText: "站点巡检" });
    await officialCard.waitFor({ state: "visible" });
    expect(await officialCard.textContent()).toContain("官方");
    expect(await officialCard.textContent()).not.toContain("以 Hob 的权限运行");
  });

  it("应用环境变量安全配置卡：留空保留、清空/取消清空、开关与主按钮文案联动、零明文定格", async () => {
    await visit("/?mock=1&lang=zh-CN&scene=app-market-env-cards", 1440, 900);

    // 1. 运行中应用配置卡（站点巡检）：验证清空 / 取消清空 与 留空保留 + 保存并重启
    const runningCard = page.locator(".app-action-card", { hasText: "需要轮换探测令牌" });
    await runningCard.waitFor({ state: "visible" });
    expect(await runningCard.locator(".aac-actions .hob-btn-primary").textContent()).toContain("保存并重启");

    const apiField = runningCard.locator(".app-env-field", { hasText: "API_TOKEN" });
    expect(await apiField.textContent()).toContain("已设置");
    const clearBtn = apiField.locator("button", { hasText: "清空" });
    await clearBtn.click();
    await apiField.locator("button", { hasText: "取消清空" }).waitFor({ state: "visible" });
    await apiField.locator("button", { hasText: "取消清空" }).click();
    await apiField.locator("button", { hasText: "清空" }).waitFor({ state: "visible" });

    // 留空 API_TOKEN（保持不变），填写必填自定义敏感项 SLACK_WEBHOOK，提交保存并重启
    const ENV_SECRET = "ui-slack-secret-665544";
    await runningCard.locator(".app-env-field", { hasText: "SLACK_WEBHOOK" }).locator("input").fill(ENV_SECRET);
    await runningCard.locator(".aac-actions .hob-btn-primary").click();

    await runningCard.locator(".aac-result", { hasText: "配置已保存并重启" }).waitFor({ state: "visible" });
    const runningFrozen = await runningCard.textContent();
    expect(runningFrozen).toContain("•••••• · 保持不变");
    expect(runningFrozen).toContain("•••••• · 已保存");
    expect(await page.evaluate(() => document.body.innerHTML)).not.toContain(ENV_SECRET);

    // 2. 停机缺必填应用配置卡（告警中继）：验证「保存后启动应用」开关联动「保存并启动」↔「保存」
    const stoppedCard = page.locator(".app-action-card", { hasText: "告警中继" }).first();
    await stoppedCard.waitFor({ state: "visible" });
    const primaryBtn = stoppedCard.locator(".aac-actions .hob-btn-primary");
    const startToggle = stoppedCard.locator(".aac-toggle-row button[role='switch']");

    expect(await startToggle.getAttribute("aria-checked")).toBe("true");
    expect(await primaryBtn.textContent()).toContain("保存并启动");

    await startToggle.click();
    expect(await startToggle.getAttribute("aria-checked")).toBe("false");
    expect(await primaryBtn.textContent()).toBe("保存");

    await startToggle.click();
    expect(await startToggle.getAttribute("aria-checked")).toBe("true");
    expect(await primaryBtn.textContent()).toContain("保存并启动");

    // 填写必填项并提交
    const RELAY_SECRET = "ui-relay-secret-332211";
    await stoppedCard.locator(".app-env-field", { hasText: "API_TOKEN" }).locator("input").fill(RELAY_SECRET);
    await stoppedCard.locator(".app-env-field", { hasText: "WEBHOOK_URL" }).locator("input").fill("https://hooks.example.test/alerts");
    await primaryBtn.click();

    await stoppedCard.locator(".aac-result", { hasText: "配置已保存并启动" }).waitFor({ state: "visible" });
    expect(await stoppedCard.textContent()).toContain("•••••• · 已保存");
    expect(await stoppedCard.textContent()).toContain("https://hooks.example.test/alerts");
    expect(await page.evaluate(() => document.body.innerHTML)).not.toContain(RELAY_SECRET);

    // 3. 验证已保存含 restartError 定格态
    const savedWithErrCard = page.locator(".app-action-card", { hasText: "配置已保存，但重启未成功" });
    expect(await savedWithErrCard.textContent()).toContain("•••••• · 保持不变");
    expect(await savedWithErrCard.textContent()).toContain("•••••• · 已保存");
    expect(await savedWithErrCard.textContent()).toContain("已删除");
    expect(await savedWithErrCard.textContent()).toContain("15 秒内未就绪");
  });

  it("桌面 1440×900 与手机 390×844 下零横向溢出（含深色模式）", async () => {
    for (const [scene, width, height] of [
      ["app-market-env-cards", 1440, 900],
      ["app-market-env-cards", 390, 844],
      ["app-market-env-cards-dark", 390, 844],
    ] as const) {
      await visit(`/?mock=1&lang=zh-CN&scene=${scene}`, width, height);
      const overflow = await page.evaluate(() => {
        const doc = document.documentElement;
        const cards = [...document.querySelectorAll<HTMLElement>(".app-action-card")];
        const cardOverflows = cards.filter((el) => el.scrollWidth > el.clientWidth + 1).length;
        return {
          pageOverflow: doc.scrollWidth > doc.clientWidth + 1,
          scrollWidth: doc.scrollWidth,
          clientWidth: doc.clientWidth,
          cardOverflows,
          cardCount: cards.length,
        };
      });
      expect(overflow.cardCount).toBeGreaterThanOrEqual(7);
      expect(overflow.pageOverflow, `${scene} @ ${width}x${height} page overflow (${overflow.scrollWidth} > ${overflow.clientWidth})`).toBe(false);
      expect(overflow.cardOverflows, `${scene} @ ${width}x${height} card overflow`).toBe(0);
    }
  });
});
