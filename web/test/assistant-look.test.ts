import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import { chromium, type Browser, type Page } from "playwright-core";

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
  browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", args: ["--no-sandbox"] });
  page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
});

afterAll(async () => { await browser?.close(); await server?.close(); });

const settings = (id: string) => page.goto(`${base}/?mock=1&scene=s1#/chat/${id}/assistant`);
const block = () => page.locator(".sidebar-page-assistant");

describe("助手设置里的形象定义", () => {
  it("写好的：标志物、代表色、气质都显示，「重新写」；从火苗的道具推出来的标志目标一句", async () => {
    await settings("bird");
    await block().getByText("形象定义").waitFor();
    expect(await block().getByLabel("标志物").inputValue()).toBe("小望远镜");
    expect(await block().getByLabel("气质").inputValue()).toBe("消息灵通，说话干脆");
    expect(await block().getByText("蓝", { exact: true }).count()).toBeGreaterThan(0);
    expect(await block().getByText("重新写").count()).toBe(1);
    expect(await block().getByText("来自火苗的道具").count()).toBe(0);
    expect(await block().getByText("只在画头像时用，助手工作时看不到。").count()).toBe(1);
    // 服务器只写了气质：标志物从道具推出来，旁边注一句
    await settings("server");
    await block().getByLabel("标志物").waitFor();
    expect(await block().getByLabel("标志物").inputValue()).toBe("小机箱");
    expect(await block().getByLabel("气质").inputValue()).toBe("沉着，先查再说");
    expect(await block().getByText("来自火苗的道具").count()).toBe(1);
  }, 30000);

  it("没写的：两格显示「还没写」和「让模型写」；点了先显示正在写，写完填上", async () => {
    await settings("house");
    const emblem = block().getByLabel("标志物");
    await emblem.waitFor();
    expect(await emblem.getAttribute("placeholder")).toBe("还没写");
    expect(await emblem.inputValue()).toBe("");
    expect(await block().getByLabel("气质").inputValue()).toBe("");
    expect(await block().getByText("让模型写").count()).toBe(1);
    await block().getByRole("button", { name: "让模型写" }).click();
    await block().getByText("正在写…").waitFor();
    await block().getByText("正在让模型写…").waitFor();
    await block().getByRole("button", { name: "重新写" }).waitFor({ timeout: 10_000 });
    expect(await emblem.inputValue()).toBe("小相框");
    expect(await block().getByLabel("气质").inputValue()).toBe("念旧，东西都收得妥妥当当");
    expect(await block().getByText("来自火苗的道具").count()).toBe(0);
  }, 30000);

  it("正在编辑：改标志物和气质后保存，换一页回来还在；气质只改气质", async () => {
    await settings("coin");
    await block().getByLabel("标志物").waitFor();
    const emblem = block().getByLabel("标志物");
    await emblem.fill("小账本");
    await emblem.blur();
    await block().getByText("已保存").first().waitFor();
    const vibe = block().getByLabel("气质");
    expect(await vibe.inputValue()).toBe("细心稳重，账目清清楚楚");
    await vibe.fill("一丝不苟");
    await vibe.blur();
    await page.waitForFunction(() => document.querySelector(".sidebar-page-assistant input[aria-label='气质']")?.value === "一丝不苟");
    await settings("page");
    await block().getByLabel("标志物").waitFor();
    await settings("coin");
    await block().getByLabel("标志物").waitFor();
    expect(await block().getByLabel("标志物").inputValue()).toBe("小账本");
    expect(await block().getByLabel("气质").inputValue()).toBe("一丝不苟");
    // 写作没单独写过：标志物从道具推（一页纸），气质还没写
    await settings("page");
    await block().getByLabel("气质").waitFor();
    expect(await block().getByLabel("标志物").inputValue()).toBe("一页纸");
    expect(await block().getByText("来自火苗的道具").count()).toBe(1);
    expect(await block().getByLabel("气质").inputValue()).toBe("");
    expect(await block().getByText("让模型写").count()).toBe(1);
  }, 30000);

  it("主助手没有标志物：只显示一句说明和气质，代表色那行有「更换」", async () => {
    await settings("hob");
    await block().getByText("主助手没有标志物").waitFor();
    expect(await block().getByLabel("标志物").count()).toBe(0);
    expect(await block().getByText("橙", { exact: true }).count()).toBeGreaterThan(0);
    expect(await block().getByRole("button", { name: "更换", exact: true }).count()).toBe(1);
    // 点「更换」打开上面头像的选择器（颜色在它那一排）
    await block().getByRole("button", { name: "更换", exact: true }).click();
    await block().locator(".sprite-colors").waitFor();
  }, 30000);
});
