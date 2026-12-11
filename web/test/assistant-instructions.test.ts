import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser } from "./chrome.ts";

let server: ViteDevServer;
let browser: Browser;
let page: Page;
let base: string;

beforeAll(async () => {
  server = await createServer({ server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("测试服务器没有端口");
  base = `http://127.0.0.1:${address.port}`;
  browser = await launchTestBrowser();
  page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
});

afterAll(async () => { await browser?.close(); await server?.close(); });

const block = () => page.locator(".panel-layer:not(.leaving) .sidebar-page-assistant");
const row = (label: string) => block().locator(".arow", { hasText: label });

describe("助手说明界面", () => {
  it("资料面板：补充提示词一行只显示第一行摘要，点进去整页写，返回即保存并保留换行", async () => {
    await page.goto(`${base}/?mock=1&scene=s1#/chat/page/assistant`);
    await block().getByText("基本信息").waitFor();
    // 没写过：行里是淡色的「未填写」
    expect(await row("补充提示词").locator(".v").innerText()).toBe("未填写");
    expect(await row("补充提示词").locator(".v.muted").count()).toBe(1);

    await row("补充提示词").click();
    const editor = page.locator(".panel-layer:not(.leaving) .sidebar-page-assistantField");
    const input = editor.locator("textarea");
    await input.waitFor();
    // 推入的那一层：标题是属性名，左上角的返回离开时保存
    expect(await page.locator(".phead .t").last().innerText()).toBe("补充提示词");
    const value = `第一行\n${"详细格式和工作方法。".repeat(400)}\n最后一行`;
    await input.fill(value);
    await page.getByTitle("返回").last().click();

    // 回来后行里是摘要，不是全文
    await expect.poll(() => row("补充提示词").locator(".v").innerText()).toBe("第一行");
    expect(await row("补充提示词").locator(".v").getAttribute("title")).toBe("第一行");

    // 再点开：整段还在，换行没丢
    await row("补充提示词").click();
    await page.locator(".panel-layer:not(.leaving) .sidebar-page-assistantField textarea").waitFor();
    expect(await page.locator(".panel-layer:not(.leaving) .sidebar-page-assistantField textarea").inputValue()).toBe(value);
  }, 30000);

  it("详细职责一样推入编辑页，空着时行里显示「未填写」", async () => {
    // 产品负责人有详细职责；写作没有
    await page.goto(`${base}/?mock=1&scene=s1#/chat/po/assistant`);
    await block().getByText("基本信息").waitFor();
    expect((await row("详细职责").locator(".v").innerText()).startsWith("接住用户和定时任务带来的事")).toBe(true);
    await row("详细职责").click();
    const editor = page.locator(".panel-layer:not(.leaving) .sidebar-page-assistantField textarea");
    await editor.waitFor();
    expect((await editor.inputValue()).startsWith("接住用户和定时任务带来的事")).toBe(true);
    await page.getByTitle("返回").last().click();

    await page.goto(`${base}/?mock=1&scene=s1#/chat/page/assistant`);
    await block().getByText("基本信息").waitFor();
    expect(await row("详细职责").locator(".v").innerText()).toBe("未填写");
  }, 30000);

  it("草稿卡预览说明并用统一展开行展开全文", async () => {
    await page.goto(`${base}/?mock=1&scene=readme-cards`);
    const preview = page.locator(".draft-instructions");
    const disclosure = page.locator(".draft-instructions-disclosure > .disclosure-row");
    await disclosure.waitFor();
    expect(await disclosure.getAttribute("aria-expanded")).toBe("false");
    expect(await preview.count()).toBe(0);
    await disclosure.click();
    expect(await disclosure.getAttribute("aria-expanded")).toBe("true");
    await preview.waitFor();
    expect(await preview.innerText()).toContain("遇到不确定的归属时列出问题。");
    await disclosure.click();
    expect(await disclosure.getAttribute("aria-expanded")).toBe("false");
  }, 30000);
});
