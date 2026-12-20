import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { findChromeExecutable, launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

let vite: TestViteServer;
let browser: Browser;
const fixture = `<!doctype html><html><body><div id="test" style="position:relative;width:640px;height:400px"></div>
<script type="module">
import React from 'react';
import { createRoot } from 'react-dom/client';
import { DesktopAgentGlow } from '/src/components/DesktopAgentGlow.tsx';
import { DesktopMockScreen } from '/src/components/DesktopMockScreen.tsx';
import { applyEvent } from '/src/store.ts';
import { refreshDesktopScreensNow } from '/src/desktop-screens.ts';
import '/src/styles.css';
const root = createRoot(document.getElementById('test'));
window.agent = { emit: applyEvent, refresh: refreshDesktopScreensNow, mount: (screen = 'desk', taken = false) => root.render(React.createElement(React.Fragment, null,
  location.search.includes('mock=1') ? React.createElement(DesktopMockScreen) : null,
  React.createElement(DesktopAgentGlow, {screen, taken}))) };
window.agent.mount();
</script></body></html>`;

beforeAll(async () => {
  if (!findChromeExecutable()) return;
  vite = await startTestVite("hob-agent-glow-", { plugins: [{ name: "agent-glow-fixture", configureServer(server) {
    server.middlewares.use("/__agent-glow", async (_req, res) => {
      res.setHeader("Content-Type", "text/html");
      res.end(await server.transformIndexHtml("/__agent-glow", fixture));
    });
  } }] });
  browser = await launchTestBrowser();
}, 60_000);
afterAll(async () => { await browser?.close(); await vite?.close(); });

async function emit(page: Page, event: object) { await page.evaluate((event) => (window as any).agent.emit(event), event); }
async function waitActive(page: Page, active: boolean) {
  await page.waitForFunction((active) => document.querySelector(".desktop-agent-glow")?.classList.contains("is-working") === active, active);
}
const event = { type: "desktop-agent-activity", screen: "desk", active: true, at: 1, screenWidth: 1280, screenHeight: 800,
  content: { x: 100, y: 100, width: 1000, height: 650 } };
async function open() {
  const page = await browser.newPage();
  page.setDefaultTimeout(8_000);
  await page.goto(`${vite.url}/__agent-glow`);
  await page.waitForSelector(".desktop-agent-glow.is-active", { state: "attached" });
  await page.clock.install();
  return page;
}

describe.skipIf(!findChromeExecutable())("desktop agent theatrics in Chrome", () => {
  it("synchronizes the 20-second mock page and every toolbar/form action", async () => {
    const page = await browser.newPage({ locale: "zh-CN" });
    try {
      await page.clock.install();
      await page.goto(`${vite.url}/__agent-glow?mock=1&desktop=ready`);
      await page.waitForSelector('[data-demo-step="0"]');
      const sequence = ["navigate", "read", "click", "type", "scroll", "reload", "read", "click", "read", "back", "forward", "read"];
      const starts = [0, 1_200, 4_000, 5_000, 7_000, 9_000, 10_200, 12_000, 13_000, 15_000, 16_000, 17_000];
      let elapsed = 0;
      for (let step = 0; step < sequence.length; step++) {
        const target = starts[step] + 300;
        await page.clock.runFor(target - elapsed); elapsed = target;
        await page.waitForSelector(`[data-demo-step="${step}"]`);
        expect(await page.locator(".desktop-agent-cursor").getAttribute("data-agent-action")).toBe(sequence[step]);
        if (step === 0) expect(await page.locator(".desktop-agent-typing").count()).toBe(1);
        if (step === 4) {
          expect(await page.locator(".desktop-demo-page").getAttribute("style")).toContain("-260px");
          expect(await page.locator(".desktop-shot").textContent()).toContain("周末阅读清单");
        }
      }
      await page.clock.runFor(19_500 - elapsed);
      await waitActive(page, false);
      expect(await page.locator(".desktop-agent-cursor").count()).toBe(0);
    } finally { await page.close(); }
  });

  it("draws the arrow on real screens, visits toolbar targets and types after arriving", async () => {
    const page = await open();
    try {
      await emit(page, { ...event, action: "navigate", x: 320, y: 61 });
      await waitActive(page, true);
      await page.waitForSelector(".desktop-agent-cursor-arrow", { state: "attached" });
      expect(await page.locator(".desktop-agent-cursor").getAttribute("style")).toContain("translate(160px, 30.5px)");
      await page.clock.runFor(200);
      expect(await page.locator(".desktop-agent-typing").count()).toBe(1);
      expect(await page.locator(".desktop-agent-click-wave").count()).toBe(1);
      const rippleOffset = await page.locator(".desktop-agent-click-wave").evaluate((el) => {
        const wave = el.getBoundingClientRect(), anchor = el.parentElement!.getBoundingClientRect();
        return Math.hypot(wave.x + wave.width / 2 - anchor.x, wave.y + wave.height / 2 - anchor.y);
      });
      expect(rippleOffset).toBeLessThan(1);
      await page.clock.runFor(500);
      expect(await page.locator(".desktop-agent-typing").count()).toBe(0);
      await emit(page, { ...event, at: 2, action: "reload", x: 100, y: 61 });
      await page.clock.runFor(200);
      expect(await page.locator(".desktop-agent-cursor").getAttribute("style")).toContain("translate(50px, 30.5px)");
      await emit(page, { ...event, at: 3, action: "type", x: 500, y: 300 });
      await page.clock.runFor(200);
      expect(await page.locator(".desktop-agent-cursor.is-typing").count()).toBe(1);
      await emit(page, { ...event, at: 4, action: "scroll", x: 900, y: 500 });
      await page.clock.runFor(200);
      expect(await page.locator(".desktop-agent-cursor-arrow").evaluate((el) => getComputedStyle(el).animationName)).toBe("desktop-agent-scroll");
    } finally { await page.close(); }
  });

  it("reads only inside content after a pause and immediately interrupts for a real target", async () => {
    const page = await open();
    try {
      await emit(page, { ...event, action: "click", x: 200, y: 200 });
      await page.clock.runFor(1_000);
      expect(await page.locator('[data-agent-reading="true"]').count()).toBe(0);
      await page.clock.runFor(100);
      await page.waitForSelector('[data-agent-reading="true"]', { state: "attached" });
      const positions = [];
      for (let i = 0; i < 12; i++) {
        positions.push(await page.locator(".desktop-agent-cursor").evaluate((el) => {
          const matrix = new DOMMatrix((el as HTMLElement).style.transform); return { x: matrix.e, y: matrix.f };
        }));
        await page.clock.runFor(240);
      }
      expect(new Set(positions.map((p) => `${p.x},${p.y}`)).size).toBeGreaterThan(5);
      expect(positions.every((p) => p.x >= 50 && p.x <= 550 && p.y >= 50 && p.y <= 375)).toBe(true);
      await emit(page, { ...event, at: 2, action: "reload", x: 100, y: 61 });
      await page.waitForSelector('[data-agent-action="reload"]', { state: "attached" });
      expect(await page.locator('[data-agent-reading="true"]').count()).toBe(0);
      expect(await page.locator(".desktop-agent-cursor").getAttribute("style")).toContain("translate(50px, 30.5px)");
    } finally { await page.close(); }
  });

  it("skips a burst of stale queued targets and never replays them later", async () => {
    const page = await open();
    try {
      await emit(page, { ...event, action: "move", x: 200, y: 200 });
      await page.waitForSelector(".desktop-agent-cursor", { state: "attached" });
      await page.evaluate((base) => {
        for (let i = 2; i <= 50; i++) (window as any).agent.emit({ ...base, at: i, action: "click", x: i * 20, y: 400 });
      }, event);
      await page.clock.runFor(200);
      expect(await page.locator(".desktop-agent-cursor").getAttribute("style")).toContain("translate(500px, 200px)");
      await page.clock.runFor(600);
      expect(await page.locator(".desktop-agent-cursor").getAttribute("style")).toContain("translate(500px, 200px)");
    } finally { await page.close(); }
  });

  it("disables reading and motion under reduced-motion, keeps ownership glow and hides on takeover", async () => {
    const page = await open();
    try {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await emit(page, { ...event, action: "move", x: 600, y: 400 });
      await page.clock.runFor(4_000);
      expect(await page.locator('[data-agent-reading="true"]').count()).toBe(0);
      expect(await page.locator(".desktop-agent-cursor").getAttribute("style")).toContain("translate(300px, 200px)");
      expect(await page.locator(".desktop-agent-cursor").evaluate((el) => getComputedStyle(el).transitionProperty)).toBe("opacity");
      expect(await page.locator(".desktop-agent-glow-edge").evaluate((el) => getComputedStyle(el).animationName)).toBe("none");
      await emit(page, { type: "desktop-control", screen: "other", taken: true });
      await waitActive(page, true);
      await emit(page, { type: "desktop-control", screen: "desk", taken: true });
      await waitActive(page, false);
      expect(await page.locator(".desktop-agent-cursor").count()).toBe(0);
      await emit(page, { type: "desktop-control", screen: "desk", taken: false });
      await waitActive(page, true);
      await emit(page, { ...event, active: false, at: 2 });
      await waitActive(page, false);
      await page.clock.runFor(240);
      expect(await page.locator(".desktop-agent-cursor").count()).toBe(0);
      expect(await page.locator(".desktop-agent-glow.is-active").count()).toBe(1);
    } finally { await page.close(); }
  });

  it("does not invent content bounds and clears queued motion on exit or screen change", async () => {
    const page = await open();
    try {
      await emit(page, { ...event, content: undefined, action: "move", x: 600, y: 400 });
      await page.clock.runFor(2_000);
      expect(await page.locator('[data-agent-reading="true"]').count()).toBe(0);
      await emit(page, { ...event, at: 2, action: "navigate", x: 320, y: 61 });
      await emit(page, { ...event, at: 3, active: false });
      await page.clock.runFor(2_000);
      expect(await page.locator(".desktop-agent-cursor").count()).toBe(0);
      await page.evaluate(() => (window as any).agent.mount("other"));
      await waitActive(page, false);
    } finally { await page.close(); }
  });

  it("restores a snapshot while protecting newer events from a pending refresh", async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(8_000);
    const snapshot = { screens: [], profiles: {}, catalog: [], users: {}, connected: true,
      agentActivity: { desk: { active: true, at: 10, x: 600, y: 400, action: "move" } } };
    try {
      await page.route("**/api/desktop/screens", (route) => route.fulfill({ json: snapshot }));
      await page.goto(`${vite.url}/__agent-glow`);
      await page.waitForSelector(".desktop-agent-glow", { state: "attached" });
      await page.evaluate(() => (window as any).agent.refresh());
      await waitActive(page, true);
      await page.waitForSelector(".desktop-agent-cursor", { state: "attached" });
      expect(await page.locator(".desktop-agent-cursor").getAttribute("style")).toContain("translate(300px, 200px)");
      let release!: () => void;
      const pending = new Promise<void>((resolve) => { release = resolve; });
      await page.route("**/api/desktop/screens", async (route) => { await pending; await route.fulfill({ json: snapshot }); });
      await page.evaluate(() => { void (window as any).agent.refresh(); });
      await emit(page, { type: "desktop-agent-activity", screen: "desk", active: false, at: 11 });
      release();
      await waitActive(page, false);
    } finally { await page.close(); }
  });
});
