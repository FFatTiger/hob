// 428：手机上的登录批准卡和多图展开按钮，量 DOM 几何核对对齐、单行高度、按钮收起与候选区分。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { launchTestBrowser } from "./chrome.ts";

const PHONE = { width: 390, height: 844 };
const NARROW_PHONE = { width: 320, height: 667 };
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

  it("窄屏审批卡居中后，手动登录按钮可以直接点中", async () => {
    const { context, page, scroller } = await openScene("login-cards", { width: 320, height: 667 }, true);
    try {
      const card = page.locator(`${scroller} .qfill`).filter({ hasText: "forum.example.net" }).first();
      await card.waitFor();
      await page.evaluate(() => document.fonts.ready);
      await card.locator(".qfill-options .opt").last().tap();
      await card.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      const self = card.locator(".qacts .qfill-self");
      expect(await self.evaluate(el => {
        const box = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      })).toBe(true);
      await self.tap({ trial: true, timeout: 2500 });
    } finally { await context.close(); }
  }, TIMEOUT);

  it("允许登录前就能核对用途、真实网站和账号来源", async () => {
    for (const size of [NARROW_PHONE, DESKTOP]) {
      const { context, page, scroller } = await openScene("login-cards", size);
      try {
        const card = page.locator(`${scroller} .qfill`).filter({ hasText: "forum.example.net" }).filter({ hasText: "Bitwarden" }).first();
        const info = card.locator(".qfill-group");
        expect(await info.innerText()).toContain("查看新私信");
        expect(await card.locator(".qs").first().innerText()).toContain("只用所选账号");
        expect(await info.innerText()).toContain("forum.example.net");
        const choice = card.locator(".qfill-options .opt").filter({ hasText: "Bitwarden" });
        await choice.click();
        expect(await choice.getAttribute("aria-pressed")).toBe("true");
        expect(await card.locator(".qfill-row").filter({ hasText: "查看新私信" }).count()).toBe(1);
        expect(await info.innerText()).toContain("密码和验证器动态口令");
        expect(await info.innerText()).toContain("自动提交");
        await card.locator(".qfill-options .opt").first().click();
        expect(await info.innerText()).toContain("密码");
        expect(await info.innerText()).not.toContain("动态口令");
        const entry = page.locator(`${scroller} .qfill`).filter({ hasText: "wiki.example.org" }).first();
        expect(await entry.innerText()).toContain("查看收藏");
        expect(await entry.innerText()).toContain("自动提交");
        expect(await info.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      } finally {
        await context.close();
      }
    }
  }, TIMEOUT);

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

        // 手机待答四颗按钮：主按钮占第 1 行，不允许/这次允许并排第 2 行，我自己登录在第 3 行（不出现 3+1），按钮 36–38px 高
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
          for (const btn of metrics.pendingButtons) {
            expect(btn.height).toBeGreaterThanOrEqual(36);
            expect(btn.height).toBeLessThanOrEqual(38);
          }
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

  it("独立登录与共享登录（同站点同账号）：待答按钮布局在 390 与 320 窄屏及桌面均整齐，已答收起按钮并保留屏幕与结果", async () => {
    for (const [size, dark] of [[PHONE, true], [PHONE, false], [NARROW_PHONE, true], [NARROW_PHONE, false], [DESKTOP, false]] as const) {
      const { context, page, scroller } = await openScene("login-cards-screens", size, dark);
      try {
        await page.waitForSelector(`${scroller} .b.q.qfill`);

        const metrics = await page.evaluate((scrollerSelector) => {
          const box = document.querySelector<HTMLElement>(scrollerSelector)!;
          const cards = [...box.querySelectorAll<HTMLElement>(".b.q.qfill")];
          if (cards.length < 4) throw new Error(`预期 4 张对照卡，实际只有 ${cards.length} 张`);

          const inspectCard = (card: HTMLElement) => {
            const alignments = [...card.querySelectorAll<HTMLElement>(".qfill-row")].flatMap((row) => {
              const value = row.querySelector<HTMLElement>(".qfill-value");
              const sub = row.querySelector<HTMLElement>(".qfill-ok, .qfill-bad, .qfill-provider");
              if (!value || !sub) return [];
              const vRect = value.getBoundingClientRect();
              const sRect = sub.getBoundingClientRect();
              return [{
                leftDiff: Math.abs(sRect.left - vRect.left),
                subBelowValue: sRect.top >= vRect.bottom - 1,
              }];
            });
            const buttons = [...card.querySelectorAll<HTMLElement>(".qacts button")].map((button) => {
              const rect = button.getBoundingClientRect();
              return {
                text: button.textContent?.trim() ?? "",
                primary: button.classList.contains("hob-btn-primary"),
                top: Math.round(rect.top),
                left: Math.round(rect.left),
                width: Math.round(rect.width),
                height: Math.round(rect.height),
                overflow: button.scrollWidth - button.clientWidth,
              };
            });
            const cardRect = card.getBoundingClientRect();
            return {
              text: card.textContent?.replace(/\s+/g, " ").trim() ?? "",
              status: card.querySelector(".qfill-result")?.textContent?.trim() ?? "",
              alignments,
              buttons,
              cardOverflow: card.scrollWidth - card.clientWidth,
              rightOverflow: Math.max(0, ...buttons.map((b) => (b.left + b.width) - Math.ceil(cardRect.right))),
            };
          };

          return cards.slice(0, 4).map(inspectCard);
        }, scroller);

        const [isoPending, sharedPending, isoAnswered, sharedAnswered] = metrics as [typeof metrics[0], typeof metrics[0], typeof metrics[0], typeof metrics[0]];
        for (const card of [isoPending, sharedPending, isoAnswered, sharedAnswered]) {
          expect(card.text).toContain("portal.example.org");
          expect(card.text).toContain("alex@example.org");
          expect(card.cardOverflow).toBeLessThanOrEqual(1);
          expect(card.rightOverflow).toBeLessThanOrEqual(1);
          expect(card.alignments.length).toBeGreaterThanOrEqual(3);
          for (const row of card.alignments) {
            expect(row.leftDiff).toBeLessThanOrEqual(1.5);
            expect(row.subBelowValue).toBe(true);
          }
        }

        // 独立登录待答：标注独立登录，无「以后都允许」，「这次允许」为主按钮；手机 36–38px、桌面利落高度
        expect(isoPending.text).toContain("项目演示后台");
        expect(isoPending.text).toContain("独立登录");
        expect(isoPending.buttons.map((b) => b.text)).toEqual(["我自己登录", "不允许", "这次允许"]);
        expect(isoPending.buttons.find((b) => b.text === "这次允许")?.primary).toBe(true);
        for (const btn of isoPending.buttons) {
          if (size.width < 768) {
            expect(btn.height).toBeGreaterThanOrEqual(36);
            expect(btn.height).toBeLessThanOrEqual(38);
          } else {
            expect(btn.height).toBeLessThanOrEqual(36);
          }
          expect(btn.overflow).toBeLessThanOrEqual(1);
        }

        // 共享登录待答：标注共享登录，保留「这个网站以后都允许」为主按钮；手机 36–38px、桌面单行紧凑
        expect(sharedPending.text).toContain("临时 · 文档站核查");
        expect(sharedPending.text).toContain("共享登录");
        expect(sharedPending.buttons.map((b) => b.text)).toEqual(["我自己登录", "不允许", "这次允许", "这个网站以后都允许"]);
        expect(sharedPending.buttons.find((b) => b.text === "这个网站以后都允许")?.primary).toBe(true);
        for (const btn of sharedPending.buttons) {
          if (size.width < 768) {
            expect(btn.height).toBeGreaterThanOrEqual(36);
            expect(btn.height).toBeLessThanOrEqual(38);
          } else {
            expect(btn.height).toBeLessThanOrEqual(36);
          }
          expect(btn.overflow).toBeLessThanOrEqual(1);
        }

        // 手机（含 390 与 320 窄屏）：独立屏三颗排 2+1，共享屏四颗排 1+2+1；间隙 1/3/5px 不命中相反操作
        if (size.width < 768) {
          const groupRows = (buttons: typeof isoPending.buttons) => {
            const rows = new Map<number, typeof buttons>();
            for (const btn of buttons) {
              const existingKey = [...rows.keys()].find((top) => Math.abs(top - btn.top) <= 4);
              const key = existingKey ?? btn.top;
              rows.set(key, [...(rows.get(key) ?? []), btn]);
            }
            return [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([, list]) => list.sort((a, b) => a.left - b.left));
          };

          const isoRows = groupRows(isoPending.buttons);
          expect(isoRows.map((row) => row.length)).toEqual([2, 1]);
          expect(isoRows[0]!.map((b) => b.text)).toEqual(["不允许", "这次允许"]);
          expect(isoRows[1]![0]!.text).toBe("我自己登录");
          expect(Math.abs(isoRows[0]![0]!.width - isoRows[0]![1]!.width)).toBeLessThanOrEqual(2);

          const sharedRows = groupRows(sharedPending.buttons);
          expect(sharedRows.map((row) => row.length)).toEqual([1, 2, 1]);
          expect(sharedRows[0]![0]!.text).toBe("这个网站以后都允许");
          expect(sharedRows[1]!.map((b) => b.text)).toEqual(["不允许", "这次允许"]);
          expect(sharedRows[2]![0]!.text).toBe("我自己登录");
          expect(Math.abs(sharedRows[1]![0]!.width - sharedRows[1]![1]!.width)).toBeLessThanOrEqual(2);
        } else {
          // 桌面端单行排布，「我自己登录」靠左
          const tops = sharedPending.buttons.map((b) => b.top);
          expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(2);
          expect(sharedPending.buttons[0]!.text).toBe("我自己登录");
          expect(sharedPending.buttons[0]!.left + 40).toBeLessThan(sharedPending.buttons[1]!.left);
        }

        // 撤掉相向 ::after 扩区：按钮间隙 1/3/5px 扫描绝不命中任何按钮
        const gapHits = await page.evaluate((sel) => {
          const card = [...document.querySelectorAll(`${sel} .b.q.qfill`)].find((c) => c.querySelector(".qfill-acts-multi"));
          if (!card) return null;
          card.scrollIntoView({ block: "center", behavior: "instant" });
          const btns = [...card.querySelectorAll(".qacts .hob-btn")].map((b) => ({
            text: b.textContent?.trim(),
            afterContent: getComputedStyle(b, "::after").content,
            rect: b.getBoundingClientRect(),
          }));
          const misses: string[] = [];
          for (const a of btns) {
            if (a.afterContent !== "none") misses.push(`after:${a.text}=${a.afterContent}`);
            for (const b of btns) {
              if (a === b) continue;
              const sameRow = Math.abs(a.rect.top - b.rect.top) <= 4;
              if (sameRow && b.rect.left >= a.rect.right) {
                for (const d of [1, 3, 5]) {
                  if (a.rect.right + d >= b.rect.left) continue;
                  const hit = document.elementFromPoint(a.rect.right + d, a.rect.top + a.rect.height / 2)?.closest?.("button");
                  if (hit) misses.push(`h:${a.text}->${b.text}@${d}:${hit.textContent?.trim()}`);
                }
              }
              const sameCol = b.rect.left < a.rect.right && b.rect.right > a.rect.left;
              if (!sameRow && sameCol && b.rect.top >= a.rect.bottom) {
                for (const d of [1, 3, 5]) {
                  if (a.rect.bottom + d >= b.rect.top) continue;
                  const x = (Math.max(a.rect.left, b.rect.left) + Math.min(a.rect.right, b.rect.right)) / 2;
                  const hit = document.elementFromPoint(x, a.rect.bottom + d)?.closest?.("button");
                  if (hit) misses.push(`v:${a.text}->${b.text}@${d}:${hit.textContent?.trim()}`);
                }
              }
            }
          }
          return misses;
        }, scroller);
        expect(gapHits).toEqual([]);

        // 独立登录与共享登录已答卡：均隐藏按钮，分别显示「已登录 · 这次允许」与「已登录 · 以后都允许」
        expect(isoAnswered.buttons).toHaveLength(0);
        expect(isoAnswered.text).toContain("项目演示后台");
        expect(isoAnswered.text).toContain("独立登录");
        expect(isoAnswered.status).toBe("已登录 · 这次允许");

        expect(sharedAnswered.buttons).toHaveLength(0);
        expect(sharedAnswered.text).toContain("临时 · 文档站核查");
        expect(sharedAnswered.text).toContain("共享登录");
        expect(sharedAnswered.status).toBe("已登录 · 以后都允许");
      } finally {
        await context.close();
      }
    }
  }, TIMEOUT);
});
