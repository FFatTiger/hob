import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

let server: TestViteServer;
let browser: Browser;
const TIMEOUT = 90_000;

beforeAll(async () => {
  server = await startTestVite("hob-427-vite-");
  browser = await launchTestBrowser();
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

async function openFixture(query: string, viewport = { width: 1280, height: 900 }): Promise<{ context: BrowserContext; page: Page }> {
  const mobile = viewport.width < 768;
  const context = await browser.newContext({ viewport, locale: "zh-CN", ...(mobile ? { hasTouch: true } : {}) });
  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  await page.goto(`${server.url}/test/card-display-and-a11y-fixture.html?${query}`, { waitUntil: "load" });
  await page.waitForSelector(".hc");
  return { context, page };
}

describe("427 卡片显示、键盘和读屏", () => {
  it("1：缺测折线断开、柱子留空标签照常，全负/混合/全零柱状的柱顶柱底都在轴域里", async () => {
    const { context, page } = await openFixture("mode=charts");
    try {
      // 缺测折线：10|14||22|30 断开成 2 条 path、4 个圆点、5 个标签
      const gapLine = await page.getByTestId("trend-gap-line").evaluate((box) => {
        const paths = [...box.querySelectorAll(".hc-trend-svg path")].map((el) => el.getAttribute("d") ?? "");
        const dots = box.querySelectorAll(".hc-trend-svg circle").length;
        const labels = [...box.querySelectorAll(".hc-trend-xlabel")].map((el) => el.textContent ?? "");
        return { paths, dots, labels };
      });
      expect(gapLine.paths).toHaveLength(2);
      expect(gapLine.dots).toBe(4);
      expect(gapLine.labels).toEqual(["一", "二", "三", "四", "五"]);

      // 缺测柱状：10||20|30 4 个槽位、第 2 槽位空着、4 个标签都在
      const gapBar = await page.getByTestId("trend-gap-bar").evaluate((box) => {
        const slots = [...box.querySelectorAll(".hc-trend-col-slot")].map((slot) => slot.querySelectorAll(".hc-trend-col").length);
        const labels = [...box.querySelectorAll(".hc-trend-xlabel")].map((el) => el.textContent ?? "");
        return { slots, labels };
      });
      expect(gapBar.slots).toEqual([1, 0, 1, 1]);
      expect(gapBar.labels).toEqual(["一", "二", "三", "四"]);

      // 全负、正负混合、全零柱状：每一根柱子的顶和底都在绘图区（轴域）内，且纵轴包含 0
      for (const id of ["trend-neg-bar", "trend-mixed-bar", "trend-zero-bar"]) {
        const geo = await page.getByTestId(id).evaluate((box) => {
          const cols = box.querySelector<HTMLElement>(".hc-trend-cols")!;
          const plot = cols.getBoundingClientRect();
          const bars = [...box.querySelectorAll<HTMLElement>(".hc-trend-col")].map((el) => {
            const r = el.getBoundingClientRect();
            return { top: r.top, bottom: r.bottom, height: r.height };
          });
          const ticks = [...box.querySelectorAll<HTMLElement>(".hc-trend-yaxis > span:not(.hc-trend-probe)")].map((el) => el.textContent ?? "");
          return { plotTop: plot.top, plotBottom: plot.bottom, plotHeight: plot.height, bars, ticks };
        });
        expect(geo.bars.length, `${id} 应画出柱子`).toBeGreaterThanOrEqual(3);
        for (const bar of geo.bars) {
          expect(bar.top, `${id} 柱顶超出轴域`).toBeGreaterThanOrEqual(geo.plotTop - 1);
          expect(bar.bottom, `${id} 柱底超出轴域`).toBeLessThanOrEqual(geo.plotBottom + 1);
          expect(bar.height, `${id} 柱高超过轴域`).toBeLessThanOrEqual(geo.plotHeight + 1);
        }
        // 纵轴刻度包含 0（最高和最低跨过或落在 0）
        const nums = geo.ticks.map((text) => Number.parseFloat(text.replace(/,/g, "")));
        expect(Math.min(...nums), `${id} 纵轴下界应 <= 0`).toBeLessThanOrEqual(0);
        expect(Math.max(...nums), `${id} 纵轴上界应 >= 0`).toBeGreaterThanOrEqual(0);
      }
    } finally {
      await context.close();
    }
  }, TIMEOUT);

  it("2：超过 5 个选项和显式 dropdown 保留「自己写」入口，表单回车只在有提交按钮时走按钮处理", async () => {
    const { context, page } = await openFixture("mode=interaction", { width: 1280, height: 900 });
    try {
      // 6 个选项自动变下拉：菜单里有「自己写」，选中后出现自定义输入框
      const sixCard = page.getByTestId("six-custom");
      const sixTrigger = sixCard.locator(".hc-select-button");
      expect(await sixTrigger.getAttribute("aria-labelledby")).toBeTruthy();
      await sixTrigger.click();
      await page.getByRole("menuitemradio", { name: "自己写" }).click();
      const customInput = sixCard.locator(".hc-custom-input");
      await customInput.waitFor();
      await customInput.fill("三楼茶水间");
      await sixCard.getByRole("button", { name: "确认" }).click();

      // 显式 display="dropdown"：菜单里同样有「自己写」
      const expCard = page.getByTestId("explicit-dropdown-custom");
      await expCard.locator(".hc-select-button").click();
      await page.getByRole("menuitemradio", { name: "自己写" }).click();
      const expCustom = expCard.locator(".hc-custom-input");
      await expCustom.waitFor();
      await expCustom.fill("步行");
      await expCard.getByRole("button", { name: "提交" }).click();

      // 没有提交按钮的表单：在输入框按回车不提交
      const noSubmitCard = page.getByTestId("form-no-submit");
      const noSubmitInput = noSubmitCard.locator("input.hc-input");
      await noSubmitInput.fill("不要提交");
      await noSubmitInput.press("Enter");

      // 有明确提交按钮的表单：在输入框按回车走该按钮的同一套处理（tag=button，不是 tag=form）
      const withSubmitCard = page.getByTestId("form-with-submit");
      const withSubmitInput = withSubmitCard.locator("input.hc-input");
      await withSubmitInput.fill("按回车提交");
      await withSubmitInput.press("Enter");

      const submits = JSON.parse((await page.getByTestId("submit-log").textContent()) ?? "[]") as Array<{ cardId: string; request: any }>;
      expect(submits.map((s) => s.cardId)).toEqual(["six-custom", "explicit-dropdown-custom", "form-with-submit"]);
      expect(submits[0]!.request.form_value).toMatchObject({ room: "__custom__", room__custom: "三楼茶水间" });
      expect(submits[1]!.request.form_value).toMatchObject({ mode: "__custom__", mode__custom: "步行" });
      expect(submits[2]!.request.action.tag).toBe("button");
      expect(submits[2]!.request.button_text).toBe("保存说明");
      expect(submits[2]!.request.form_value).toMatchObject({ note: "按回车提交" });
    } finally {
      await context.close();
    }
  }, TIMEOUT);

  it("2：手机弹层打开聚焦当前选项、限制焦点在弹层内、完整 radio 语义、关闭还焦点，且另一设备提交时关闭", async () => {
    const { context, page } = await openFixture("mode=interaction", { width: 390, height: 844 });
    try {
      const sixCard = page.getByTestId("six-custom");
      const trigger = sixCard.locator(".hc-select-button");
      await trigger.focus();
      await page.keyboard.press("Enter");
      await page.waitForSelector(".hc-sheet");

      // 打开时焦点放到当前选项（默认选中「三号」）
      const initialFocus = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        return {
          inSheet: Boolean(el?.closest(".hc-sheet")),
          role: el?.getAttribute("role"),
          checked: el?.getAttribute("aria-checked"),
          text: el?.textContent?.trim(),
        };
      });
      expect(initialFocus).toEqual({ inSheet: true, role: "radio", checked: "true", text: "三号" });

      // radiogroup 与题目关联，且单选项有完整 radio 语义（含「自己写」）
      const groupMeta = await page.evaluate(() => {
        const group = document.querySelector<HTMLElement>(".hc-sheet-list")!;
        const labelId = group.getAttribute("aria-labelledby");
        const labelText = labelId ? document.getElementById(labelId)?.textContent?.trim() : "";
        const radios = [...group.querySelectorAll<HTMLElement>('[role="radio"]')];
        return {
          role: group.getAttribute("role"),
          labelText,
          count: radios.length,
          hasPressedAttr: radios.some((el) => el.hasAttribute("aria-pressed")),
          lastText: radios[radios.length - 1]?.textContent?.trim(),
        };
      });
      expect(groupMeta).toEqual({
        role: "radiogroup",
        labelText: "选一间会议室",
        count: 7,
        hasPressedAttr: false,
        lastText: "自己写",
      });

      // 多次按 Tab / Shift+Tab，焦点始终留在弹层内，绝不跑到遮罩下的提交按钮
      for (let i = 0; i < 12; i += 1) {
        await page.keyboard.press("Tab");
        const inSheet = await page.evaluate(() => Boolean(document.activeElement?.closest(".hc-sheet")));
        expect(inSheet, `第 ${i + 1} 次 Tab 焦点跑出弹层`).toBe(true);
      }
      await page.keyboard.press("Shift+Tab");
      expect(await page.evaluate(() => Boolean(document.activeElement?.closest(".hc-sheet")))).toBe(true);

      // Escape 关闭弹层，焦点还给触发按钮
      await page.keyboard.press("Escape");
      await page.waitForSelector(".hc-sheet", { state: "detached" });
      expect(await trigger.evaluate((el) => document.activeElement === el)).toBe(true);

      // 再次打开弹层并用方向键+回车选中「四号」，关闭后焦点还给触发按钮
      await page.keyboard.press("Enter");
      await page.waitForSelector(".hc-sheet");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await page.waitForSelector(".hc-sheet", { state: "detached" });
      expect(await trigger.textContent()).toContain("四号");
      expect(await trigger.evaluate((el) => document.activeElement === el)).toBe(true);

      // 再次打开弹层并选「自己写」，弹层关闭后出现自定义输入框并自动聚焦
      await page.keyboard.press("Enter");
      await page.waitForSelector(".hc-sheet");
      await page.getByRole("radio", { name: "自己写" }).click();
      await page.waitForSelector(".hc-sheet", { state: "detached" });
      const mobileCustomInput = sixCard.locator(".hc-custom-input");
      await mobileCustomInput.waitFor();
      expect(await mobileCustomInput.evaluate((el) => document.activeElement === el)).toBe(true);

      // 弹层开着时另一设备把卡片提交：弹层自动关闭
      await trigger.focus();
      await page.keyboard.press("Enter");
      await page.waitForSelector(".hc-sheet");
      await page.evaluate(() => document.querySelector<HTMLButtonElement>('[data-testid="remote-complete"]')?.click());
      await page.waitForSelector(".hc-sheet", { state: "detached" });
    } finally {
      await context.close();
    }
  }, TIMEOUT);

  it("4：浅色与深色各配色主题下全部小字徽标对比度 >= 4.5:1，趋势图与条形图对读屏可读", async () => {
    const { context, page } = await openFixture("mode=a11y&theme=light&palette=default");
    try {
      const palettes = ["default", "ocean", "forest", "dusk", "rose"] as const;
      const themes = ["light", "dark"] as const;
      for (const theme of themes) {
        for (const palette of palettes) {
          await page.evaluate(({ theme, palette }) => {
            document.documentElement.classList.toggle("dark", theme === "dark");
            if (palette === "default") delete document.documentElement.dataset.palette;
            else document.documentElement.dataset.palette = palette;
          }, { theme, palette });

          const ratios = await page.getByTestId("badges-all-tones").evaluate((box) => {
            const parseRgba = (color: string): [number, number, number, number] => {
              const canvas = document.createElement("canvas");
              canvas.width = 1;
              canvas.height = 1;
              const ctx = canvas.getContext("2d")!;
              ctx.clearRect(0, 0, 1, 1);
              ctx.fillStyle = color;
              ctx.fillRect(0, 0, 1, 1);
              const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
              return [r!, g!, b!, a! / 255];
            };
            const over = (fg: [number, number, number, number], bg: [number, number, number]): [number, number, number] => [
              fg[0] * fg[3] + bg[0] * (1 - fg[3]),
              fg[1] * fg[3] + bg[1] * (1 - fg[3]),
              fg[2] * fg[3] + bg[2] * (1 - fg[3]),
            ];
            const effectiveBg = (el: HTMLElement): [number, number, number] => {
              const layers: [number, number, number, number][] = [];
              let cur: HTMLElement | null = el;
              while (cur) {
                const bg = parseRgba(getComputedStyle(cur).backgroundColor);
                if (bg[3] > 0) layers.push(bg);
                if (bg[3] >= 1) break;
                cur = cur.parentElement;
              }
              let acc: [number, number, number] = [255, 255, 255];
              for (let i = layers.length - 1; i >= 0; i -= 1) acc = over(layers[i]!, acc);
              return acc;
            };
            const lum = (rgb: [number, number, number]) => {
              const [r, g, b] = rgb.map((v) => {
                const c = v / 255;
                return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
              });
              return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
            };
            return [...box.querySelectorAll<HTMLElement>(".hc-badge")].map((badge) => {
              const bg = effectiveBg(badge);
              const fgRaw = parseRgba(getComputedStyle(badge).color);
              const fg = over(fgRaw, bg);
              const [l1, l2] = [lum(fg), lum(bg)].sort((a, b) => b - a);
              return { cls: badge.className, ratio: (l1! + 0.05) / (l2! + 0.05) };
            });
          });
          expect(ratios.length).toBeGreaterThanOrEqual(5);
          for (const item of ratios) {
            expect(item.ratio, `${theme}/${palette} ${item.cls} 对比度不足`).toBeGreaterThanOrEqual(4.5);
          }
        }
      }

      // 读屏结构：单线趋势图
      const singleTrend = await page.getByTestId("a11y-trend-single").evaluate((box) => {
        const root = box.querySelector<HTMLElement>(".hc-trend")!;
        const bodyHidden = root.querySelector(".hc-trend-body .hc-trend-svg")?.getAttribute("aria-hidden");
        const srItems = [...root.querySelectorAll(".sr-only li")].map((li) => li.textContent?.trim());
        const srRect = root.querySelector<HTMLElement>(".sr-only")!.getBoundingClientRect();
        return {
          role: root.getAttribute("role"),
          ariaLabel: root.getAttribute("aria-label"),
          bodyHidden,
          srItems,
          srVisibleSize: { w: srRect.width, h: srRect.height },
        };
      });
      expect(singleTrend.role).toBe("group");
      expect(singleTrend.ariaLabel).toContain("气温变化");
      expect(singleTrend.ariaLabel).toContain("℃");
      expect(singleTrend.bodyHidden).toBe("true");
      expect(singleTrend.srItems).toEqual(["周一：10 ℃", "周二：—", "周三：20 ℃"]);
      expect(singleTrend.srVisibleSize.w).toBeLessThanOrEqual(1);
      expect(singleTrend.srVisibleSize.h).toBeLessThanOrEqual(1);

      // 读屏结构：多线趋势图
      const multiTrend = await page.getByTestId("a11y-trend-multi").evaluate((box) => {
        const root = box.querySelector<HTMLElement>(".hc-trend")!;
        const headers = [...root.querySelectorAll(".sr-only thead th")].map((th) => th.textContent?.trim());
        const rows = [...root.querySelectorAll(".sr-only tbody tr")].map((tr) =>
          [...tr.querySelectorAll("th,td")].map((cell) => cell.textContent?.trim()),
        );
        return { role: root.getAttribute("role"), headers, rows };
      });
      expect(multiTrend.role).toBe("group");
      expect(multiTrend.headers).toEqual(["", "堂食", "外卖"]);
      expect(multiTrend.rows).toEqual([
        ["周一", "12 单", "20 单"],
        ["周二", "15 单", "18 单"],
        ["周三", "11 单", "24 单"],
      ]);

      // 读屏结构：条形图不再用 role="img" 遮住文本，只隐藏装饰条
      const bars = await page.getByTestId("a11y-bars").evaluate((box) => {
        const root = box.querySelector<HTMLElement>(".hc-bars")!;
        const list = root.querySelector<HTMLElement>(".hc-bars-list")!;
        const items = [...root.querySelectorAll<HTMLElement>(".hc-bars-row")].map((row) => ({
          role: row.getAttribute("role"),
          name: row.querySelector(".hc-bars-name")?.textContent?.trim(),
          value: row.querySelector(".hc-bars-value")?.textContent?.trim(),
          trackHidden: row.querySelector(".hc-bars-track")?.getAttribute("aria-hidden"),
        }));
        return { role: root.getAttribute("role"), listRole: list.getAttribute("role"), items };
      });
      expect(bars.role).toBe("group");
      expect(bars.listRole).toBe("list");
      expect(bars.items).toEqual([
        { role: "listitem", name: "华东仓", value: "420 箱", trackHidden: "true" },
        { role: "listitem", name: "华南仓", value: "310 箱", trackHidden: "true" },
      ]);
    } finally {
      await context.close();
    }
  }, TIMEOUT);
});
