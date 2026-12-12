// 428：手机上的登录批准卡和多图展开按钮，量 DOM 几何核对对齐、单行高度、按钮收起与候选区分。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { launchTestBrowser } from "./chrome.ts";

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };
const TIMEOUT = 90_000;

let server: ViteDevServer;
let browser: Browser;
let base: string;

async function useTouchMedia(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setEmulatedMedia", {
    features: [
      { name: "hover", value: "none" },
      { name: "pointer", value: "coarse" },
    ],
  });
}

async function openScene(scene: string, size: { width: number; height: number }, dark = false): Promise<{ context: BrowserContext; page: Page; scroller: string }> {
  const mobile = size.width < 768;
  const context = await browser.newContext({ viewport: size, locale: "zh-CN", ...(mobile ? { hasTouch: true } : {}) });
  await context.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  if (mobile) await useTouchMedia(page);
  await page.goto(`${base}/?mock=1&scene=${scene}${dark ? "&dark=1" : ""}`, { waitUntil: "load" });
  const scroller = mobile ? ".mmsgs" : ".msgs";
  await page.waitForSelector(scroller);
  return { context, page, scroller };
}

describe("428 手机上的登录批准卡和多图展开按钮", () => {
  beforeAll(async () => {
    server = await createServer({ server: { port: 0, host: "127.0.0.1" }, logLevel: "silent" });
    await server.listen();
    const address = server.httpServer!.address();
    if (!address || typeof address === "string") throw new Error("测试服务器没有端口");
    base = `http://127.0.0.1:${address.port}`;
    browser = await launchTestBrowser();
  });

  afterAll(async () => {
    await browser?.close();
    await server?.close();
  });

  it("登录批准卡：信息块补充说明和值左对齐，同账号有区分且顺序编号，答完无未选按钮，手机待答按钮排布整齐", async () => {
    for (const [size, dark] of [[PHONE, true], [PHONE, false], [DESKTOP, false]] as const) {
      const { context, page, scroller } = await openScene("login-cards", size, dark);
      try {
        await page.waitForSelector(`${scroller} .b.q.qfill`);

        const metrics = await page.evaluate((scrollerSelector) => {
          const box = document.querySelector<HTMLElement>(scrollerSelector)!;
          const cards = [...box.querySelectorAll<HTMLElement>(".b.q.qfill")];
          const findCard = (text: string) => cards.find((card) => (card.textContent ?? "").includes(text));

          const answered = findCard("portal.example.org");
          const sameAccount = findCard("cloud.example.org");
          const singleAccount = findCard("用通行密钥登录 photo.example.org");
          if (!answered || !sameAccount || !singleAccount) {
            throw new Error("缺少预期的登录批准卡");
          }

          const readAlignments = (card: HTMLElement) =>
            [...card.querySelectorAll<HTMLElement>(".qfill-row")].flatMap((row) => {
              const value = row.querySelector<HTMLElement>(".qfill-value");
              const sub = row.querySelector<HTMLElement>(".qfill-ok, .qfill-bad, .qfill-provider");
              if (!value || !sub) return [];
              const vRect = value.getBoundingClientRect();
              const sRect = sub.getBoundingClientRect();
              return [{
                valueText: value.textContent?.trim() ?? "",
                subText: sub.textContent?.trim() ?? "",
                leftDiff: Math.abs(sRect.left - vRect.left),
                subBelowValue: sRect.top >= vRect.bottom - 1,
              }];
            });

          const optionRows = [...sameAccount.querySelectorAll<HTMLElement>(".qfill-options .opt")].map((opt) => ({
            key: opt.querySelector(".key")?.textContent?.trim() ?? "",
            user: opt.querySelector(".qfill-opt-user")?.textContent?.trim() ?? "",
            meta: opt.querySelector(".qfill-opt-meta")?.textContent?.trim() ?? "",
            full: opt.textContent?.replace(/\s+/g, " ").trim() ?? "",
          }));

          const pendingButtons = [...sameAccount.querySelectorAll<HTMLElement>(".qacts button")].map((button) => {
            const rect = button.getBoundingClientRect();
            return {
              text: button.textContent?.trim() ?? "",
              top: Math.round(rect.top),
              left: Math.round(rect.left),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
            };
          });

          return {
            answeredButtons: answered.querySelectorAll("button").length,
            answeredOptions: answered.querySelectorAll(".qfill-options .opt").length,
            answeredStatus: answered.querySelector(".qfill-result")?.textContent?.trim() ?? "",
            answeredAlignments: readAlignments(answered),
            sameAccountAlignments: readAlignments(sameAccount),
            optionRows,
            singleAccountOptions: singleAccount.querySelectorAll(".qfill-options .opt").length,
            pendingButtons,
          };
        }, scroller);

        // 答完的登录卡：没有未选按钮，也不再留重复候选列表，状态行写清结果
        expect(metrics.answeredButtons).toBe(0);
        expect(metrics.answeredOptions).toBe(0);
        expect(metrics.answeredStatus).toContain("已登录 · 以后都允许");

        // 信息块的补充说明（网址一致、来源）在值下方，左边缘和值对齐
        expect(metrics.answeredAlignments.length).toBeGreaterThanOrEqual(2);
        for (const item of [...metrics.answeredAlignments, ...metrics.sameAccountAlignments]) {
          expect(item.leftDiff).toBeLessThanOrEqual(1.5);
          expect(item.subBelowValue).toBe(true);
        }

        // 同一个账号对应两条不同条目：顺序编号 1、2，且两行内容可区分不重复
        expect(metrics.optionRows.map((row) => row.key)).toEqual(["1", "2"]);
        expect(metrics.optionRows[0]!.meta).not.toBe("");
        expect(metrics.optionRows[1]!.meta).not.toBe("");
        expect(metrics.optionRows[0]!.meta).not.toBe(metrics.optionRows[1]!.meta);
        expect(new Set(metrics.optionRows.map((row) => row.full)).size).toBe(metrics.optionRows.length);

        // 只有一个账号时不显示候选列表和序号
        expect(metrics.singleAccountOptions).toBe(0);

        // 手机待答四颗按钮：主按钮占第 1 行，不允许/这次允许并排第 2 行，我自己登录在第 3 行（不出现 3+1）
        if (size.width < 768) {
          const rows = new Map<number, typeof metrics.pendingButtons>();
          for (const btn of metrics.pendingButtons) {
            const existingKey = [...rows.keys()].find((top) => Math.abs(top - btn.top) <= 4);
            const key = existingKey ?? btn.top;
            rows.set(key, [...(rows.get(key) ?? []), btn]);
          }
          const orderedRows = [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([, list]) => list);
          expect(orderedRows.map((row) => row.length)).toEqual([1, 2, 1]);
          expect(orderedRows[0]![0]!.text).toBe("这个网站以后都允许");
          expect(orderedRows[2]![0]!.text).toBe("我自己登录");
          expect(Math.abs(orderedRows[1]![0]!.width - orderedRows[1]![1]!.width)).toBeLessThanOrEqual(2);
        }

        // 交互验收（深色手机）：选一个候选并点「这个网站以后都允许」，答完后按钮收起、只留结果与对齐的账号行
        if (size.width < 768 && dark) {
          const card = page.locator(`${scroller} .b.q.qfill`, { hasText: "cloud.example.org" }).first();
          await card.locator(".qfill-options .opt").nth(1).click();
          await card.locator(".qacts button", { hasText: "这个网站以后都允许" }).click();
          await card.locator(".qfill-result").waitFor();
          const afterAnswer = await card.evaluate((el) => {
            const rows = [...el.querySelectorAll<HTMLElement>(".qfill-row")].flatMap((row) => {
              const value = row.querySelector<HTMLElement>(".qfill-value");
              const sub = row.querySelector<HTMLElement>(".qfill-ok, .qfill-provider");
              if (!value || !sub) return [];
              return [{ leftDiff: Math.abs(sub.getBoundingClientRect().left - value.getBoundingClientRect().left) }];
            });
            return {
              buttons: el.querySelectorAll("button").length,
              options: el.querySelectorAll(".qfill-options .opt").length,
              status: el.querySelector(".qfill-result")?.textContent?.trim() ?? "",
              text: el.textContent ?? "",
              rows,
            };
          });
          expect(afterAnswer.buttons).toBe(0);
          expect(afterAnswer.options).toBe(0);
          expect(afterAnswer.status).toContain("已登录 · 以后都允许");
          expect(afterAnswer.text).toContain("云盘（备用） · Bitwarden");
          expect(afterAnswer.rows.length).toBeGreaterThanOrEqual(2);
          for (const row of afterAnswer.rows) expect(row.leftDiff).toBeLessThanOrEqual(1.5);
        }
      } finally {
        await context.close();
      }
    }
  }, TIMEOUT);

  it("多图展开按钮：胶囊文字在一行内、高度不超过单行控件，且位于图栈下方靠气泡一侧不被挤压", async () => {
    for (const [size, dark] of [[PHONE, true], [PHONE, false], [DESKTOP, false]] as const) {
      const { context, page, scroller } = await openScene("bubbles", size, dark);
      try {
        await page.waitForSelector(`${scroller} .u-album`);

        const metrics = await page.evaluate((scrollerSelector) => {
          const box = document.querySelector<HTMLElement>(scrollerSelector)!;
          const albums = [...box.querySelectorAll<HTMLElement>(".u-album")];
          return albums.map((album) => {
            const stack = album.querySelector<HTMLElement>(".album-stack");
            const pill = album.querySelector<HTMLElement>(".album-disclosure > .disclosure-row");
            const label = pill?.querySelector<HTMLElement>(".disclosure-label");
            if (!stack || !pill || !label) throw new Error("缺少相册或展开胶囊");
            const stackRect = stack.getBoundingClientRect();
            const pillRect = pill.getBoundingClientRect();
            const range = document.createRange();
            range.selectNodeContents(label);
            const labelRects = [...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0);
            const lineCount = new Set(labelRects.map((rect) => Math.round(rect.top))).size;
            return {
              text: pill.textContent?.replace(/\s+/g, " ").trim() ?? "",
              lineCount,
              pillHeight: pillRect.height,
              pillTop: pillRect.top,
              stackBottom: stackRect.bottom,
              rightAlignedDiff: Math.abs(pillRect.right - stackRect.right),
            };
          });
        }, scroller);

        expect(metrics.length).toBeGreaterThanOrEqual(2);
        for (const item of metrics) {
          expect(item.lineCount).toBe(1);
          expect(item.pillHeight).toBeLessThanOrEqual(40);
          expect(item.pillTop).toBeGreaterThanOrEqual(item.stackBottom - 1);
          expect(item.rightAlignedDiff).toBeLessThanOrEqual(2);
        }
      } finally {
        await context.close();
      }
    }
  }, TIMEOUT);
});
