import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import { chromium, type Browser, type Page } from "playwright-core";

let server: ViteDevServer;
let browser: Browser;
let page: Page;
const BROWSER_TEST_TIMEOUT = 90_000;

beforeAll(async () => {
  server = await createServer({ server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", args: ["--no-sandbox"] });
  page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  page.setDefaultTimeout(60_000);
  page.setDefaultNavigationTimeout(60_000);
});
afterAll(async () => { await page?.close().catch(() => undefined); await browser?.close(); await server?.close(); });

async function fixture() {
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("测试服务器没有端口");
  await page.goto(`http://127.0.0.1:${address.port}/test/avatar-picker-fixture.html`);
  await page.waitForSelector(".avatar-rows");
}

const shapeCard = (name: string) => page.getByRole("radio", { name: `形象：${name}` });
const styles = () => page.getByRole("radiogroup", { name: "画风" }).getByRole("radio");
const styleCard = (name: string | RegExp) => styles().filter({ hasText: name });
const value = () => page.locator("#value").textContent();
const opened = async () => (await page.locator("#log").textContent()) ?? "";

describe("设置 → 外观 → 头像", () => {
  it("第一行形象、第二行画风：点形象切换第二行，点画风才换过去", async () => {
    await fixture();
    // 当前用的是火苗：火苗那张形象卡选中，第二行只有「像素」一种画风，而且是选中状态
    expect(await shapeCard("火苗").getAttribute("aria-checked")).toBe("true");
    expect(await shapeCard("动物").getAttribute("aria-checked")).toBe("false");
    expect(await styles().count()).toBe(1);
    expect(await styleCard("像素").getAttribute("aria-checked")).toBe("true");
    expect(await styleCard("像素").locator(".avatar-check").count()).toBe(1);
    expect(await shapeCard("火苗").locator(".avatar-card-meta").textContent()).toBe("1 种画风");
    expect(await shapeCard("动物").locator(".avatar-card-meta").textContent()).toBe("6 种画风");

    // 点动物：第二行换成动物的四种自带画风 + 两套自己做的；只是看看，还没换过去
    await shapeCard("动物").click();
    expect(await shapeCard("动物").getAttribute("aria-checked")).toBe("true");
    expect(await shapeCard("火苗").getAttribute("aria-checked")).toBe("false");
    expect(await styles().allTextContents()).toEqual(["扁平插画", "黏土玩偶", "像素", "手绘动画", "水彩动物", "水墨动物设计中"]);
    expect(await value()).toBe("flame");
    expect(await styles().filter({ has: page.locator(".avatar-check") }).count()).toBe(0);

    // 点黏土玩偶：换到这一套，选中状态和勾都在它上面
    await styleCard("黏土玩偶").click();
    expect(await value()).toBe("animals-clay");
    expect(await styleCard("黏土玩偶").getAttribute("aria-checked")).toBe("true");
    expect(await styleCard("黏土玩偶").locator(".avatar-check").count()).toBe(1);
    expect(await styleCard("扁平插画").getAttribute("aria-checked")).toBe("false");
    expect(await styles().filter({ has: page.locator(".avatar-check") }).count()).toBe(1);
  }, BROWSER_TEST_TIMEOUT);

  it("草稿标「设计中」并进设计页；出错的系列说清原因", async () => {
    await fixture();
    await shapeCard("动物").click();
    // 同一形象下还在设计的画风：标「设计中」，点了进设计页，不启用
    expect(await styleCard("水墨动物").locator(".tag").textContent()).toBe("设计中");
    await styleCard("水墨动物").click();
    expect(await value()).toBe("flame");
    expect(await opened()).toContain("open:user-ink034");
    // 自己设计的草稿是一个单独的形象：标「设计中」，点了接着做
    expect(await shapeCard("圆脸机器人").locator(".tag").textContent()).toBe("设计中");
    expect(await shapeCard("圆脸机器人").locator(".avatar-card-meta").textContent()).toBe("1 种画风");
    await shapeCard("圆脸机器人").click();
    expect(await opened()).toContain("open:user-robots");
    // 没加载的系列照旧说清哪里不对
    expect(await page.getByRole("alert").textContent()).toBe("头像「坏掉的头像」没有加载：缺少 hob 主助手角色");
  }, BROWSER_TEST_TIMEOUT);

  it("再点一次正在用的画风进这一套的详情页，「＋」进设计页", async () => {
    await fixture();
    await shapeCard("动物").click();
    await styleCard("黏土玩偶").click();
    expect(await value()).toBe("animals-clay");
    // 已经在用的那种画风上有个很轻的「›」，再点一次进去看这一套
    expect(await styleCard("黏土玩偶").locator(".avatar-style-chev").count()).toBe(1);
    await styleCard("黏土玩偶").click();
    expect(await opened()).toContain("open:animals-clay");
    // 还没启用的画风点一次是换过去，再点一次才进去
    await shapeCard("火苗").click();
    await styleCard("像素").click();
    expect(await value()).toBe("flame");
    await styleCard("像素").click();
    expect(await opened()).toContain("open:flame");
    //「＋」在形象那一行最后，进设计页
    expect(await page.locator(".avatar-row").first().locator(".avatar-new").count()).toBe(1);
    await page.getByRole("button", { name: "设计一套新的" }).click();
    expect(await opened()).toContain("design:new");
  }, BROWSER_TEST_TIMEOUT);
});
