import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser } from "./chrome.ts";

let server: ViteDevServer;
let browser: Browser;
let page: Page;

beforeAll(async () => {
  server = await createServer({ server: { port: 31861, strictPort: true, host: "127.0.0.1" } });
  await server.listen();
  browser = await launchTestBrowser();
  page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  page.setDefaultTimeout(30_000);
});
afterAll(async () => { await browser?.close(); await server?.close(); });

describe("服务商详情", () => {
  it("管理模型、思考档和连接修改，并保护默认模型", async () => {
    await page.goto("http://127.0.0.1:31861/?mock=1&lang=zh-CN#/settings/providers");
    await page.getByRole("button", { name: /我的代理/ }).click();
    expect(await page.getByRole("button", { name: "保存", exact: true }).count()).toBe(0);
    const gpt = page.locator(".provider-model").filter({ hasText: "GPT X" });
    expect(await gpt.count()).toBe(1);
    const roster = gpt.getByRole("button", { name: "加入可用模型" });
    expect(await roster.getAttribute("aria-pressed")).toBe("false");
    await roster.click();
    await expect.poll(() => roster.getAttribute("aria-pressed")).toBe("true");
    await roster.click();
    await expect.poll(() => roster.getAttribute("aria-pressed")).toBe("false");
    await roster.click();
    await expect.poll(() => roster.getAttribute("aria-pressed")).toBe("true");

    await gpt.locator(".provider-model-label").click();
    const image = gpt.getByRole("button", { name: "能看图", exact: true });
    expect(await image.getAttribute("aria-pressed")).toBe("true");
    await image.click();
    await expect.poll(() => image.getAttribute("aria-pressed")).toBe("false");
    await gpt.locator(".think-levels > .disclosure-row").click();
    const level = gpt.locator('input[title="留空则按服务商协议的默认值发送"]').first();
    await level.fill("off-value");
    await level.blur();
    await expect.poll(() => gpt.getByText("已保存思考档").isVisible()).toBe(true);

    await page.evaluate(async () => {
      const load = new Function("return import('/src/store.ts')") as () => Promise<{ saveSettings: (patch: unknown) => Promise<boolean> }>;
      const store = await load();
      await store.saveSettings({ models: { conversation: { ref: "my-proxy/gpt-x", thinking: "off" } } });
    });
    await expect.poll(() => gpt.getByText("默认模型", { exact: true }).count()).toBe(1);
    expect(await gpt.getByRole("button", { name: "加入可用模型" }).count()).toBe(0);

    const gemini = page.locator(".provider-model").filter({ hasText: "Gemini Sample" });
    await gemini.locator(".provider-model-label").click();
    await gemini.getByRole("button", { name: "从这个服务商移除这个模型" }).click();
    await gemini.getByRole("button", { name: "确认移除" }).click();
    await expect.poll(() => gemini.count()).toBe(0);

    await page.locator(".formcard input").first().fill("示例代理");
    expect(await page.getByRole("button", { name: "保存", exact: true }).isVisible()).toBe(true);
    expect(await page.getByRole("button", { name: "取消", exact: true }).isVisible()).toBe(true);
  }, 90_000);

  it("服务商页把添加服务商放最上、Claude 不可用时收成一行，兼容接口保存放表单最后", async () => {
    await page.goto("http://127.0.0.1:31861/?mock=1&lang=zh-CN#/settings/providers");
    await page.waitForSelector(".claude-compact");

    // 「添加服务商」在「已配置的服务商」和「Claude 订阅」之上，且 Claude 不可用时不显示「保存」
    const layout = await page.evaluate(() => {
      const addBtn = [...document.querySelectorAll(".setmain button")].find((el) => el.textContent?.includes("添加服务商"));
      const configuredLbl = [...document.querySelectorAll(".setmain .lbl")].find((el) => el.textContent?.trim() === "已配置的服务商");
      const claude = document.querySelector(".claude-compact");
      const saveBtns = [...document.querySelectorAll(".setmain button")].filter((el) => el.textContent?.trim() === "保存");
      return {
        addTop: addBtn?.getBoundingClientRect().top ?? -1,
        configuredTop: configuredLbl?.getBoundingClientRect().top ?? -1,
        claudeTop: claude?.getBoundingClientRect().top ?? -1,
        saveCount: saveBtns.length,
      };
    });
    expect(layout.addTop).toBeGreaterThan(0);
    expect(layout.configuredTop).toBeGreaterThan(layout.addTop);
    expect(layout.claudeTop).toBeGreaterThan(layout.configuredTop);
    expect(layout.saveCount).toBe(0);

    // 点进添加兼容接口：保存按钮在模型区块下面
    await page.getByRole("button", { name: "添加服务商" }).click();
    await page.getByRole("button", { name: /兼容接口/ }).click();
    const formOrder = await page.evaluate(() => {
      const modelsLbl = [...document.querySelectorAll(".setmain .lbl")].find((el) => el.textContent?.trim() === "模型");
      const saveBtn = [...document.querySelectorAll(".setmain button")].find((el) => el.textContent?.trim() === "保存");
      const formCard = document.querySelector(".setmain .formcard");
      return {
        modelsTop: modelsLbl?.getBoundingClientRect().top ?? -1,
        saveTop: saveBtn?.getBoundingClientRect().top ?? -1,
        saveInsideFormCard: Boolean(formCard && saveBtn && formCard.contains(saveBtn)),
      };
    });
    expect(formOrder.modelsTop).toBeGreaterThan(0);
    expect(formOrder.saveTop).toBeGreaterThan(formOrder.modelsTop);
    expect(formOrder.saveInsideFormCard).toBe(false);
  }, 90_000);

  it("只有一个可用模型时不标「请确认用途」，多个时才标", async () => {
    await page.goto("http://127.0.0.1:31861/?mock=1&lang=zh-CN#/settings/models");
    await page.waitForSelector(".model-row");
    // 将可用模型设为 1 个未确认用途的模型
    await page.evaluate(async () => {
      const load = new Function("return import('/src/store.ts')") as () => Promise<{ saveSettings: (patch: unknown) => Promise<boolean> }>;
      const store = await load();
      await store.saveSettings({
        models: {
          roster: [{ ref: "faux/fast", note: "", scoresConfirmed: false }],
          conversation: { ref: "faux/fast", thinking: "low" },
          work: { ref: "faux/fast", thinking: "low" },
        },
      });
    });
    await expect.poll(() => page.locator(".model-row").count()).toBe(1);
    expect(await page.locator(".model-use-warning").count()).toBe(0);

    // 多个可用模型时显示「请确认用途」
    await page.evaluate(async () => {
      const load = new Function("return import('/src/store.ts')") as () => Promise<{ saveSettings: (patch: unknown) => Promise<boolean> }>;
      const store = await load();
      await store.saveSettings({
        models: {
          roster: [
            { ref: "faux/fast", note: "", scoresConfirmed: false },
            { ref: "faux/smart", note: "", scoresConfirmed: false },
          ],
        },
      });
    });
    await expect.poll(() => page.locator(".model-row").count()).toBe(2);
    expect(await page.locator(".model-use-warning").count()).toBe(2);
  }, 90_000);
});
