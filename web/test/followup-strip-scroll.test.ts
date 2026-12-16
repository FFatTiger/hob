import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright-core";
import { launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

let server: TestViteServer;
let browser: Browser;
const TIMEOUT = 90_000;
// 演示数据里的消息按钟点排，和视觉测试一样固定时区和时间，结果不随跑测试的机器变。
const FIXED_TIME = new Date("2026-05-15T14:00:00+09:00");
const TIMEZONE = "Asia/Tokyo";

beforeAll(async () => {
  server = await startTestVite("hob-followup-scroll-vite-");
  browser = await launchTestBrowser();
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

async function measureSendDownwardJump(
  url: string,
  viewport: { width: number; height: number },
  msgSel: string,
  action: "type" | "pick",
  taSel: string,
  sendSel: string,
) {
  const context = await browser.newContext({ viewport, locale: "zh-CN", timezoneId: TIMEZONE });
  const page = await context.newPage();
  await page.clock.setFixedTime(FIXED_TIME);
  try {
    await page.goto(url, { waitUntil: "networkidle" });
    await page.waitForSelector(`${msgSel} .followup-strip .hob-chip`, { timeout: 15_000 });
    await page.waitForTimeout(250);

    await page.evaluate((sel) => {
      const sc = document.querySelector(sel)!;
      const last = [...sc.querySelectorAll("[data-item-id]")].at(-1)!;
      const lastId = last.getAttribute("data-item-id")!;
      const baseTop = last.getBoundingClientRect().top;
      (window as unknown as { __probe: { frames: { t: number; top: number; delta: number; hasLeaving: boolean }[] } }).__probe = { frames: [] };
      const t0 = performance.now();
      const step = () => {
        const el = sc.querySelector(`[data-item-id="${lastId}"]`);
        if (el) {
          const top = el.getBoundingClientRect().top;
          (window as unknown as { __probe: { frames: { t: number; top: number; delta: number; hasLeaving: boolean }[] } }).__probe.frames.push({
            t: performance.now() - t0,
            top,
            delta: top - baseTop,
            hasLeaving: Boolean(sc.querySelector(".followup-strip.leaving")),
          });
        }
        if (performance.now() - t0 < 280) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    }, msgSel);

    if (action === "type") {
      await page.fill(taSel, "好");
      await page.click(sendSel);
    } else {
      await page.click(`${msgSel} .followup-strip .hob-chip`);
    }
    await page.waitForTimeout(300);

    const frames = await page.evaluate(
      () => (window as unknown as { __probe: { frames: { t: number; top: number; delta: number; hasLeaving: boolean }[] } }).__probe.frames,
    );
    let maxDownFromBase = 0;
    let maxDownStep = 0;
    let sawLeaving = false;
    for (let i = 0; i < frames.length; i++) {
      if (frames[i].delta > maxDownFromBase) maxDownFromBase = frames[i].delta;
      if (frames[i].hasLeaving) sawLeaving = true;
      if (i > 0) {
        const diff = frames[i].top - frames[i - 1].top;
        if (diff > maxDownStep) maxDownStep = diff;
      }
    }
    return { maxDownFromBase, maxDownStep, sawLeaving, count: frames.length };
  } finally {
    await context.close();
  }
}

describe("推荐问消失不引起气泡下移", () => {
  it("桌面与手机发送新消息或点推荐问时，推荐问立即收起且已有气泡不下移", async () => {
    const desktopSend = await measureSendDownwardJump(
      `${server.url}/?mock=1&scene=s1#/chat/page`,
      { width: 1440, height: 900 },
      ".msgs",
      "type",
      ".comp .ta",
      ".comp .sendbtn",
    );
    expect(desktopSend.count).toBeGreaterThan(3);
    expect(desktopSend.sawLeaving).toBe(false);
    expect(desktopSend.maxDownFromBase).toBeLessThanOrEqual(0.5);
    expect(desktopSend.maxDownStep).toBeLessThanOrEqual(0.5);

    const mobilePick = await measureSendDownwardJump(
      `${server.url}/?mock=1&scene=s1#/chat/page`,
      { width: 390, height: 844 },
      ".mmsgs",
      "pick",
      ".mcomp .ta",
      ".mcomp .sendbtn",
    );
    expect(mobilePick.count).toBeGreaterThan(3);
    expect(mobilePick.sawLeaving).toBe(false);
    expect(mobilePick.maxDownFromBase).toBeLessThanOrEqual(0.5);
    expect(mobilePick.maxDownStep).toBeLessThanOrEqual(0.5);

    const shortChat = await measureSendDownwardJump(
      `${server.url}/?mock=1&scene=assistant-topics#/chat/planner/topic/tp-move`,
      { width: 390, height: 844 },
      ".mmsgs",
      "type",
      ".mcomp .ta",
      ".mcomp .sendbtn",
    );
    expect(shortChat.count).toBeGreaterThan(3);
    expect(shortChat.sawLeaving).toBe(false);
    expect(shortChat.maxDownFromBase).toBeLessThanOrEqual(0.5);
    expect(shortChat.maxDownStep).toBeLessThanOrEqual(0.5);
  }, TIMEOUT);
});
