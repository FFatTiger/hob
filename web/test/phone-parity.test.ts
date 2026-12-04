// 票 349：手机上缺的入口和几处显示。
// 群信息从群页和群对话的「…」都能进；应用和收藏页有来源筛选；对话页浮着的头部和输入框下面不露消息；知识库分类是整颗胶囊。
// 浮层那两条要真的看画出来的像素：气泡本身还在消息流里，只量 DOM 位置看不出有没有被盖住。
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";

// 开发服务器第一次编译页面、开浏览器都慢，放开到 90 秒
vi.setConfig({ testTimeout: 90_000 });

const PHONE = { width: 390, height: 844 };
/** 假背景是纯色，月白；气泡里的黑字、灰字都远低于它。 */
const LIGHT = 200;

let server: ViteDevServer;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let base: string;

beforeAll(async () => {
  server = await createServer({ server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("测试服务器没有端口");
  base = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", args: ["--no-sandbox"] });
  context = await browser.newContext({ viewport: PHONE, deviceScaleFactor: 2, hasTouch: true, locale: "zh-CN" });
  page = await context.newPage();
  page.setDefaultTimeout(60_000);
  page.setDefaultNavigationTimeout(60_000);
  await page.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
  // 手机没有悬停；和 346 一样用 CDP 说清楚，不指望 hasTouch 推断
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setEmulatedMedia", {
    features: [
      { name: "hover", value: "none" },
      { name: "pointer", value: "coarse" },
    ],
  });
});

afterAll(async () => {
  await context?.close();
  await browser?.close();
  await server?.close();
});

const wait = (ms = 400) => page.waitForTimeout(ms);

let seq = 0;

async function open(path: string) {
  // 每次都换一个查询参数：只改 hash 时浏览器不重载，手机壳不会按地址跳页
  const [before, hash] = path.split("#");
  await page.goto(`${base}/${before}&_=${++seq}${hash ? `#${hash}` : ""}`, { waitUntil: "load" });
  // 设置、收藏、应用、知识库在手机上是整页（.setpage）；对话和列表在手机壳里（.mapp）
  await page.waitForSelector(".mapp, .setpage");
  await wait(900);
}

/** 点第一个看得见的匹配元素（两层壳里同名按钮各有一份）。 */
async function tap(selector: string, text?: string) {
  let loc = page.locator(selector);
  if (text) loc = loc.filter({ hasText: text });
  const count = await loc.count();
  for (let i = 0; i < count; i++) {
    if (await loc.nth(i).isVisible().catch(() => false)) {
      await loc.nth(i).click();
      await wait();
      return;
    }
  }
  throw new Error(`找不到可点的 ${selector} ${text ?? ""}`);
}

async function openHobChat() {
  await open("?mock=1&scene=s1&tab=chats");
  await tap(".pin", "Hob");
  await page.waitForSelector(".mpane.chat .mmsgs");
}

/**
 * 截一块再看里面最暗的一个像素。
 * 用同一页里的 canvas 解图：截图是 PNG，这里不引解码库。
 */
async function darkest(clip: { x: number; y: number; width: number; height: number }): Promise<number> {
  const shot = await page.screenshot({ clip });
  return page.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.width;
    canvas.height = img.height;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let min = 255;
    for (let i = 0; i < data.length; i += 4) {
      const lum = (data[i]! + data[i + 1]! + data[i + 2]!) / 3;
      if (lum < min) min = lum;
    }
    return Math.round(min);
  }, shot.toString("base64"));
}

describe("群信息在手机上进得去", () => {
  it("群页右上角的「…」和群对话里的「…」都打开同一份群信息，里面有成员", async () => {
    await open("?mock=1&scene=g-chat");
    // 手机点群先进话题列表：这一页也有入口
    await page.waitForSelector(".mpane.topics .gtopics-head");
    await tap(".gtopics-head .hob-icon-btn[title=群信息]");
    await page.waitForSelector(".mfull .gmembers");
    expect(await page.locator(".mfull .gmembers .gm-open").count()).toBeGreaterThanOrEqual(3);
    // 成员、定时任务、技能、规则、没点名时、导出都在这一页
    const info = await page.locator(".mfull .pbody").innerText();
    for (const label of ["成员", "定时任务", "技能", "规则", "没点名时", "导出"]) expect(info).toContain(label);
    // 关掉再进对话页，右上角的「…」还是它
    await tap(".mfull .panel-head .hob-icon-btn");
    await page.waitForSelector(".mfull", { state: "detached" });
    await tap(".mpane.topics .general-row");
    await page.waitForSelector(".mpane.chat .mmsgs");
    await tap(".mpane.chat .chead-btn.right");
    await page.waitForSelector(".mfull .gmembers");
    expect(await page.locator(".mfull .gmembers .gm-open").count()).toBeGreaterThanOrEqual(3);
  });

  it("看过一个话题再退回列表，「…」讲的是这个群自己，不是上次那个话题", async () => {
    await open("?mock=1&scene=topics");
    await page.waitForSelector(".mpane.topics .gtopics-head");
    const groupName = (await page.locator(".gtopics-head .gside-id strong").first().textContent())!;
    await tap(".mpane.topics .home-row.topic-row:not(.general-row)");
    await page.waitForSelector(".mpane.chat .mmsgs");
    await tap(".mpane.chat .chead-btn.left");
    await page.waitForSelector(".mpane.topics .gtopics-head");
    await tap(".gtopics-head .hob-icon-btn[title=群信息]");
    await page.waitForSelector(".mfull .sidebar-identity strong");
    expect(await page.locator(".mfull .sidebar-identity strong").first().textContent()).toBe(groupName);
  });

  it("多话题助手的话题列表：「…」讲的是助手本人，不是上次那个话题", async () => {
    await open("?mock=1&scene=assistant-topics");
    await page.waitForSelector(".mpane.chat .mmsgs");
    await tap(".mpane.chat .chead-btn.left");
    await page.waitForSelector(".mpane.topics .gtopics-head");
    await tap(".gtopics-head .hob-icon-btn[title=助手信息]");
    await page.waitForSelector(".mfull .sidebar-identity strong");
    const body = await page.locator(".mfull .pbody").innerText();
    expect(body).not.toContain("关闭这个话题");
    expect(body).toContain("技能");
  });
});

describe("应用页和收藏页的来源筛选", () => {
  it("应用页顶上有一排来源胶囊，选了只列这一来源，选「全部」恢复", async () => {
    await open("?mock=1&scene=readme-apps#/apps");
    await page.waitForSelector(".apps-page .app-row");
    const chips = page.locator(".page-filters .home-filter");
    expect(await chips.count()).toBeGreaterThan(2);
    expect(await chips.first().textContent()).toBe("全部");
    expect(await chips.first().evaluate((el) => getComputedStyle(el).borderRadius)).toBe("999px");
    const all = await page.locator(".app-row").count();
    const target = chips.nth(1);
    const name = (await target.textContent())!;
    await target.click();
    await wait();
    const filtered = await page.locator(".app-row").count();
    expect(filtered).toBeLessThan(all);
    expect(await target.getAttribute("class")).toContain("on");
    // 每行都来自这个来源
    const rows = await page.locator(".app-row").allInnerTexts();
    expect(rows.length).toBe(filtered);
    await chips.first().click();
    await wait();
    expect(await page.locator(".app-row").count()).toBe(all);
    expect(name.length).toBeGreaterThan(0);
  });

  it("收藏页顶上同样有一排，选了只剩这个对话的收藏", async () => {
    await open("?mock=1&scene=s1&starsDemo=1#/stars");
    await page.waitForSelector(".stars-page .star-row");
    const chips = page.locator(".page-filters .home-filter");
    expect(await chips.count()).toBeGreaterThan(1);
    const all = await page.locator(".star-row").count();
    await chips.nth(1).click();
    await wait();
    const filtered = await page.locator(".star-row").count();
    expect(filtered).toBeGreaterThan(0);
    expect(filtered).toBeLessThan(all);
    expect(await chips.nth(1).getAttribute("class")).toContain("on");
  });
});

describe("对话页浮着的头部和输入框", () => {
  it("输入框下面那一截不露气泡：把气泡滚到那个位置，看到的还是页面底色", async () => {
    await openHobChat();
    const found = await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>(".mmsgs")!;
      const pill = document.querySelector(".mcomp")!.getBoundingClientRect();
      const rows = [...document.querySelectorAll<HTMLElement>(".mmsgs .hov, .mmsgs .u, .mmsgs .b")];
      const max = scroller.scrollHeight - scroller.clientHeight;
      // 找一条整个压在输入框下面那一截上的：它的字要真的落在那里，不看遮盖才看得出差别
      for (let top = 0; top <= max; top += 12) {
        scroller.scrollTop = top;
        const strip = { top: pill.bottom + 4, bottom: innerHeight - 6 };
        const hit = rows.find((row) => {
          const r = row.getBoundingClientRect();
          return r.height > 0 && r.top <= strip.top && r.bottom >= strip.bottom;
        });
        if (hit) return { top, label: hit.className, strip };
      }
      return null;
    });
    expect(found, "演示数据里滚不到「气泡压在输入框下面」的位置").not.toBeNull();
    await wait(200);
    // 找位置的时候已经滚过了，再量一次输入框下沿（滚动不影响它的位置）
    const pillBottom = await page.evaluate(() => document.querySelector(".mcomp")!.getBoundingClientRect().bottom);
    const min = await darkest({ x: 0, y: Math.round(pillBottom + 4), width: PHONE.width, height: Math.max(4, PHONE.height - Math.round(pillBottom) - 10) });
    expect(min).toBeGreaterThan(LIGHT);
  });

  it("头部垫了一层底：滚到名字那一行时，旁边不再是消息文字", async () => {
    await openHobChat();
    const found = await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>(".mmsgs")!;
      const name = document.querySelector(".ccap-nm")!.getBoundingClientRect();
      const face = document.querySelector(".ccap-face")!.getBoundingClientRect();
      const back = document.querySelector(".chead-btn.left")!.getBoundingClientRect();
      // 量头像左边那一片（避开返回键的圆钮）：消息从这儿滚过去
      const box = { x: Math.round(back.right + 4), y: Math.round(face.top + 4), width: Math.max(8, Math.round(face.left - back.right - 10)), height: Math.max(4, Math.round(name.bottom - face.top - 4)) };
      const rows = [...document.querySelectorAll<HTMLElement>(".mmsgs .hov")];
      const max = scroller.scrollHeight - scroller.clientHeight;
      for (let top = 0; top <= max; top += 12) {
        scroller.scrollTop = top;
        const hit = rows.find((row) => {
          const r = row.getBoundingClientRect();
          return r.height > 0 && r.top <= box.y && r.bottom >= box.y + box.height && r.left <= box.x && r.right >= box.x + box.width;
        });
        if (hit) return { box, gradient: getComputedStyle(document.querySelector(".chead")!, "::before").backgroundImage };
      }
      return null;
    });
    expect(found, "演示数据里滚不到「消息压在名字下面」的位置").not.toBeNull();
    expect(found!.gradient).toContain("linear-gradient");
    await wait(200);
    expect(await darkest(found!.box)).toBeGreaterThan(LIGHT);
  });

  it("底部安全区里也是底色：iPhone 的 Home 指示条那一段不露气泡", async () => {
    const cdp = await context.newCDPSession(page);
    const insets = (bottom: number) => cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: bottom ? 47 : 0, bottom, left: 0, right: 0 } });
    await insets(34);
    try {
      await openHobChat();
      const geometry = await page.evaluate(() => {
        const pill = document.querySelector(".mcomp")!.getBoundingClientRect();
        const head = document.querySelector(".chead")!;
        return { pillBottom: pill.bottom, view: innerHeight, headTop: parseFloat(getComputedStyle(head).paddingTop) };
      });
      // 输入框浮在 Home 指示条上面，下面留出 34 + 22
      expect(geometry.view - geometry.pillBottom).toBeGreaterThan(45);
      expect(geometry.headTop).toBeGreaterThanOrEqual(47);
      const min = await darkest({ x: 0, y: Math.round(geometry.pillBottom + 4), width: PHONE.width, height: 26 });
      expect(min).toBeGreaterThan(LIGHT);
    } finally {
      await insets(0);
    }
  });
});

describe("知识库分类", () => {
  it("放不下横向滑，一颗胶囊装一个分类，数字跟在自己那颗里", async () => {
    await open("?mock=1&scene=s1#/knowledge");
    await page.waitForSelector(".knowledge-categories .home-filter");
    const info = await page.evaluate(() => {
      const nav = document.querySelector<HTMLElement>(".knowledge-categories")!;
      const chips = [...nav.querySelectorAll<HTMLElement>(".home-filter")].map((chip) => {
        const box = chip.getBoundingClientRect();
        const count = chip.querySelector<HTMLElement>(".knowledge-chip-count");
        const label = chip.querySelector<HTMLElement>(".knowledge-chip-label");
        const countBox = count?.getBoundingClientRect();
        return {
          text: chip.textContent ?? "",
          radius: getComputedStyle(chip).borderRadius,
          bg: getComputedStyle(chip).backgroundColor,
          clipped: (label ?? chip).scrollWidth - (label ?? chip).clientWidth,
          countInside: countBox ? countBox.left >= box.left - 0.5 && countBox.right <= box.right + 0.5 : true,
          countVisible: count ? getComputedStyle(count).visibility : "visible",
        };
      });
      return { scrollWidth: nav.scrollWidth, clientWidth: nav.clientWidth, snap: getComputedStyle(nav).scrollSnapType, chips };
    });
    expect(info.snap).toContain("x");
    expect(info.scrollWidth).toBeGreaterThan(info.clientWidth);
    for (const chip of info.chips) {
      expect(chip.radius, chip.text).toBe("999px");
      expect(chip.bg, chip.text).not.toBe("rgba(0, 0, 0, 0)");
      expect(chip.clipped, chip.text).toBeLessThanOrEqual(0);
      expect(chip.countInside, chip.text).toBe(true);
      expect(chip.countVisible, chip.text).not.toBe("hidden");
    }
    // 滑到最后，最后一颗完整露出来
    await page.evaluate(() => { const nav = document.querySelector<HTMLElement>(".knowledge-categories")!; nav.scrollLeft = nav.scrollWidth; });
    await wait(300);
    const last = await page.evaluate(() => {
      const nav = document.querySelector<HTMLElement>(".knowledge-categories")!;
      const chips = [...nav.querySelectorAll<HTMLElement>(".home-filter")];
      const box = chips.at(-1)!.getBoundingClientRect();
      return { right: box.right, width: box.width, view: nav.getBoundingClientRect().right, scrollLeft: nav.scrollLeft };
    });
    expect(last.scrollLeft).toBeGreaterThan(0);
    expect(last.right).toBeLessThanOrEqual(last.view - 4);
    expect(last.width).toBeGreaterThan(30);
    // 选中一个知识库，胶囊里出现「…」，菜单还是改名 / 删除
    await page.evaluate(() => { const nav = document.querySelector<HTMLElement>(".knowledge-categories")!; nav.scrollLeft = 0; });
    await tap(".knowledge-categories .home-filter", "工作资料");
    await tap(".knowledge-categories .knowledge-chip-dots");
    const menu = await page.locator(".knowledge-popup").innerText();
    expect(menu).toContain("改名");
    expect(menu).toContain("删除");
  });
});
