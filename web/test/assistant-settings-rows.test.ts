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

const open = (id: string) => page.goto(`${base}/?mock=1&scene=s1#/chat/${id}/assistant`);
const block = () => page.locator(".panel-layer:not(.leaving) .sidebar-page-assistant");
const row = (label: string) => block().locator(".arow", { hasText: label });
const value = (label: string) => row(label).locator(".v");

describe("助手设置的每一条都是同一种行", () => {
  it("短文本：点整行变成输入框，回车保存，Esc 取消；名字不能为空", async () => {
    await open("page");
    await block().getByText("基本信息").waitFor();
    expect(await value("职责简介").innerText()).toBe("周报和文章");

    await row("职责简介").click();
    const input = block().getByLabel("职责简介");
    await input.fill("周报、公众号和对外稿");
    await page.keyboard.press("Enter");
    await expect.poll(() => value("职责简介").innerText()).toBe("周报、公众号和对外稿");
    expect(await block().getByLabel("职责简介").count()).toBe(0);

    // Esc 取消：退出编辑，值不变
    await row("职责简介").click();
    await block().getByLabel("职责简介").fill("不该保存的内容");
    await page.keyboard.press("Escape");
    expect(await block().getByLabel("职责简介").count()).toBe(0);
    expect(await value("职责简介").innerText()).toBe("周报、公众号和对外稿");

    // 名字清空回车：不保存，给原因
    await row("名字").first().click();
    await block().getByLabel("名字").fill("   ");
    await page.keyboard.press("Enter");
    await expect.poll(() => page.getByText("名字不能为空。").count()).toBe(1);
    expect(await value("名字").innerText()).toBe("写作");
  }, 30000);

  it("选择类：模型那一行显示当前值，点开是选项列表，选完就回来", async () => {
    await open("page");
    await block().getByText("基本信息").waitFor();
    expect(await value("对话模型").innerText()).toBe("跟随全局（Faux Fast）");

    await row("对话模型").click();
    const picker = page.locator(".panel-layer:not(.leaving) .sidebar-page-assistantPick");
    await picker.locator(".pickrow").first().waitFor();
    expect(await page.locator(".phead .t").last().innerText()).toBe("对话模型");
    await picker.locator(".pickrow", { hasText: "Faux Vision" }).click();
    await expect.poll(() => value("对话模型").innerText()).toBe("Faux Vision");

    // 再点开：当前这一项打勾；选回「跟随全局」就回到原来的值
    await row("对话模型").click();
    await picker.locator(".pickrow").first().waitFor();
    expect(await picker.locator(".pickrow.on").innerText()).toContain("Faux Vision");
    await picker.locator(".pickrow", { hasText: "跟随全局" }).click();
    await expect.poll(() => value("对话模型").innerText()).toBe("跟随全局（Faux Fast）");
  }, 30000);

  it("可分派的模型：点开是多选，选完留在这一页，返回后行里显示已选几个", async () => {
    await open("page");
    await block().getByText("基本信息").waitFor();
    expect(await value("可分派的模型").innerText()).toBe("已选 2 个");

    await row("可分派的模型").click();
    const picker = page.locator(".panel-layer:not(.leaving) .sidebar-page-assistantPick");
    await picker.locator(".pickrow").first().waitFor();
    expect(await picker.locator(".pickrow.on").count()).toBe(2);
    // 全部勾上就是「全部」，不再逐个列
    await picker.locator(".pickrow", { hasText: "Faux Fast" }).click();
    await expect.poll(() => picker.locator(".pickrow.on").count()).toBe(4);
    await page.getByTitle("返回").last().click();
    await expect.poll(() => value("可分派的模型").innerText()).toBe("全部");
  }, 30000);

  it("对话方式：点这一行才打开改成多话题的确认框，取消后还是单会话", async () => {
    await open("house");
    await block().getByText("基本信息").waitFor();
    expect(await value("对话方式").innerText()).toBe("单会话");
    await row("对话方式").click();
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    expect(await dialog.innerText()).toContain("改成多话题后不能改回单会话");
    await dialog.getByRole("button", { name: "取消" }).click();
    await expect.poll(() => dialog.count()).toBe(0);
    expect(await value("对话方式").innerText()).toBe("单会话");
  }, 30000);

  it("分组标题上没有按钮，页面上没有成段的说明文字", async () => {
    await open("page");
    await block().getByText("基本信息").waitFor();
    const heads = block().locator(".sech");
    expect(await heads.count()).toBeGreaterThan(0);
    expect(await heads.locator("button").count()).toBe(0);
    expect(await block().locator(".note").count()).toBe(0);
  }, 30000);

  it("每一行一样高，开关贴在行尾和 › 对齐，分组标题上下的空隙一样", async () => {
    await open("page");
    await block().getByText("基本信息").waitFor();
    const rows = await block().locator(".arow").evaluateAll((els) => els.map((el) => {
      const box = el.getBoundingClientRect();
      // 行尾的东西：› 、开关，或只读行里最后一个子元素
      const end = el.querySelector(".go, .tog") ?? [...el.children].at(-1)!;
      return { height: Math.round(box.height), right: Math.round(end.getBoundingClientRect().right) };
    }));
    expect(rows.length).toBeGreaterThan(10);
    expect(new Set(rows.map((r) => r.height)).size).toBe(1);
    // 开关和 › 站在同一条竖线上
    expect(new Set(rows.map((r) => r.right)).size).toBe(1);

    const gaps = await block().locator(".sech").evaluateAll((els) => els.map((el) => {
      const group = el.parentElement!;
      // 上一块：同一组里前面的卡片，没有就看上一组
      const above = (el.previousElementSibling ?? group.previousElementSibling)!.getBoundingClientRect();
      const heading = el.getBoundingClientRect();
      const card = el.nextElementSibling!.getBoundingClientRect();
      return { above: Math.round(heading.top - above.bottom), below: Math.round(card.top - heading.bottom) };
    }));
    expect(gaps.length).toBeGreaterThan(1);
    expect(new Set(gaps.map((g) => g.above)).size).toBe(1);
    expect(new Set(gaps.map((g) => g.below)).size).toBe(1);
  }, 30000);
});
