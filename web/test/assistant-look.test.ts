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
  it("写好的：标志物和代表色，没有气质那一行；从火苗的道具推出来的标志目标一句，有标志物就是「重新写」", async () => {
    await settings("bird");
    await block().getByText("形象定义").waitFor();
    expect(await block().getByLabel("标志物").inputValue()).toBe("小望远镜");
    expect(await block().getByText("蓝", { exact: true }).count()).toBeGreaterThan(0);
    expect(await block().getByText("代表色").count()).toBe(1);
    // 气质去掉了
    expect(await block().getByText("气质").count()).toBe(0);
    expect(await block().getByLabel("气质").count()).toBe(0);
    expect(await block().getByRole("button", { name: "重新写" }).count()).toBe(1);
    expect(await block().getByText("来自火苗的道具").count()).toBe(0);
    expect(await block().getByText("只在画头像时用，助手工作时看不到。").count()).toBe(1);
    // 服务器没写过：标志物从道具推出来，旁边注一句，也能「重新写」
    await settings("server");
    await block().getByLabel("标志物").waitFor();
    expect(await block().getByLabel("标志物").inputValue()).toBe("小机箱");
    expect(await block().getByText("来自火苗的道具").count()).toBe(1);
    expect(await block().getByRole("button", { name: "重新写" }).count()).toBe(1);
  }, 30000);

  it("没写的：显示「还没写」和「让模型写」；点了先显示正在写，写完填上", async () => {
    await settings("house");
    const emblem = block().getByLabel("标志物");
    await emblem.waitFor();
    expect(await emblem.getAttribute("placeholder")).toBe("还没写");
    expect(await emblem.inputValue()).toBe("");
    expect(await block().getByText("让模型写").count()).toBe(1);
    await block().getByRole("button", { name: "让模型写" }).click();
    await block().getByText("正在写…").waitFor();
    await block().getByText("正在让模型写…").waitFor();
    await block().getByRole("button", { name: "重新写" }).waitFor({ timeout: 10_000 });
    expect(await emblem.inputValue()).toBe("小相框");
    expect(await block().getByText("来自火苗的道具").count()).toBe(0);
  }, 30000);

  it("正在编辑：改标志物后保存，换一页回来还在；从道具推出来的那格也显示推出来的名字", async () => {
    await settings("coin");
    await block().getByLabel("标志物").waitFor();
    const emblem = block().getByLabel("标志物");
    expect(await emblem.inputValue()).toBe("小算盘");
    await emblem.fill("小账本");
    await emblem.blur();
    await block().getByText("已保存").first().waitFor();
    await settings("page");
    await block().getByLabel("标志物").waitFor();
    // 写作没单独写过：标志物从道具推（一页纸）
    expect(await block().getByLabel("标志物").inputValue()).toBe("一页纸");
    expect(await block().getByText("来自火苗的道具").count()).toBe(1);
    await settings("coin");
    await block().getByLabel("标志物").waitFor();
    expect(await block().getByLabel("标志物").inputValue()).toBe("小账本");
    expect(await block().getByText("来自火苗的道具").count()).toBe(0);
  }, 30000);

  it("主助手：没有标志物，没有可写的东西，只显示那一句和代表色", async () => {
    await settings("hob");
    await block().getByText("主助手没有标志物").waitFor();
    expect(await block().getByLabel("标志物").count()).toBe(0);
    expect(await block().getByText("橙", { exact: true }).count()).toBeGreaterThan(0);
    expect(await block().getByRole("button", { name: "更换", exact: true }).count()).toBe(1);
    expect(await block().getByRole("button", { name: "让模型写" }).count()).toBe(0);
    expect(await block().getByRole("button", { name: "重新写" }).count()).toBe(0);
    // 点「更换」打开上面头像的选择器（颜色在它那一排）
    await block().getByRole("button", { name: "更换", exact: true }).click();
    await block().locator(".sprite-colors").waitFor();
  }, 30000);
});
