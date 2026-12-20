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
  React.createElement(DesktopAgentGlow, {screen, taken, arrow: location.search.includes('mock=1')}))) };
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

async function emit(page: Page, event: object) {
  await page.evaluate((event) => (window as any).agent.emit(event), event);
}
async function waitActive(page: Page, active: boolean) {
  await page.waitForFunction((active) => document.querySelector(".desktop-agent-glow")?.classList.contains("is-working") === active, active);
}

describe.skipIf(!findChromeExecutable())("desktop agent glow in Chrome", () => {
  it("plays a coherent mock form operation with synchronized page content and cursor", async () => {
    // The demo copy follows the browser language; the assertions below read the Chinese original.
    const page = await browser.newPage({ locale: "zh-CN" });
    page.setDefaultTimeout(8_000);
    try {
      await page.clock.install();
      await page.goto(`${vite.url}/__agent-glow?mock=1&desktop=ready`);
      await page.waitForSelector('[data-demo-step="0"]');
      await waitActive(page, true);
      expect(await page.locator(".desktop-agent-cursor").count()).toBe(0);
      await page.clock.fastForward(2_100);
      await page.waitForSelector('[data-demo-step="1"]');
      expect(await page.locator(".desktop-agent-cursor").getAttribute("data-agent-action")).toBe("click");
      await page.clock.fastForward(3_900);
      await page.waitForSelector('[data-demo-step="2"]');
      expect(await page.locator(".desktop-shot").textContent()).toContain("周末阅读清单");
      expect(await page.locator(".desktop-agent-cursor").getAttribute("data-agent-action")).toBe("other");
      await page.clock.fastForward(1_000);
      await page.waitForSelector('[data-demo-step="3"]');
      expect(await page.locator(".desktop-demo-page").getAttribute("style")).toContain("-260px");
      expect(await page.locator(".desktop-agent-cursor").getAttribute("data-agent-action")).toBe("scroll");
      await page.clock.fastForward(3_000);
      await page.waitForSelector('[data-demo-step="4"]');
      expect(await page.locator(".desktop-agent-cursor").getAttribute("style")).toContain("translate(465px, 310px)");
      await waitActive(page, true);
      await page.clock.fastForward(5_500);
      await page.waitForSelector('[data-demo-step="6"]');
      await waitActive(page, false);
    } finally { await page.close(); }
  });

  it("stays lit through pauses, follows input, fades on exit and hides during takeover", async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(8_000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      await page.goto(`${vite.url}/__agent-glow`);
      await page.waitForSelector(".desktop-agent-glow.is-active", { state: "attached" });
      const event = { type: "desktop-agent-activity", screen: "desk", active: true, at: 1 };
      await emit(page, event);
      await waitActive(page, true);
      expect(await page.locator(".desktop-agent-cursor").count()).toBe(0);
      expect(await page.locator(".desktop-agent-glow-edge").evaluate((el) => getComputedStyle(el).animationName)).toBe("desktop-agent-breathe");
      await page.clock.install();
      await page.clock.fastForward(12_000);
      await waitActive(page, true);
      await emit(page, { ...event, at: 2, x: 200, y: 100, action: "click", screenWidth: 1280, screenHeight: 800 });
      await page.waitForSelector(".desktop-agent-cursor", { state: "attached" });
      expect(await page.locator(".desktop-agent-cursor").getAttribute("style")).toContain("translate(100px, 50px)");
      // A real desktop shows its own system pointer there; drawing another arrow would show two.
      expect(await page.locator(".desktop-agent-cursor-arrow").count()).toBe(0);
      await emit(page, { ...event, at: 3, x: 800, y: 600, action: "scroll" });
      await page.waitForFunction(() => document.querySelector(".desktop-agent-cursor")?.getAttribute("style")?.includes("translate(400px, 300px)"));
      await page.clock.fastForward(12_000);
      expect(await page.locator(".desktop-agent-cursor").count()).toBe(1);
      await emit(page, { type: "desktop-control", screen: "other", taken: true });
      await waitActive(page, true);
      await emit(page, { type: "desktop-control", screen: "desk", taken: true });
      await waitActive(page, false);
      expect(await page.locator(".desktop-agent-glow.is-active").count()).toBe(0);
      expect(await page.locator(".desktop-agent-cursor").count()).toBe(0);
      await emit(page, { type: "desktop-control", screen: "desk", taken: false });
      await waitActive(page, true);
      await page.emulateMedia({ reducedMotion: "reduce" });
      expect(await page.locator(".desktop-agent-glow-edge").evaluate((el) => getComputedStyle(el).animationName)).toBe("none");
      await emit(page, { ...event, active: false, at: 4 });
      await waitActive(page, false);
      // Between turns the glow stays on: the screen is still the assistant's until the user takes over.
      expect(await page.locator(".desktop-agent-glow.is-active").count()).toBe(1);
      expect(await page.locator(".desktop-agent-cursor").count()).toBe(0);
      await emit(page, { ...event, at: 5 });
      await waitActive(page, true);
      expect(await page.locator(".desktop-agent-cursor").count()).toBe(0);
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it("restores the current cursor from a fresh snapshot and protects events arriving during refresh", async () => {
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
      await page.reload();
      await page.waitForSelector(".desktop-agent-glow", { state: "attached" });
      await page.evaluate(() => (window as any).agent.refresh());
      await waitActive(page, true);
      let release!: () => void;
      const pending = new Promise<void>((resolve) => { release = resolve; });
      await page.route("**/api/desktop/screens", async (route) => { await pending; await route.fulfill({ json: snapshot }); });
      await page.evaluate(() => { void (window as any).agent.refresh(); });
      await emit(page, { type: "desktop-agent-activity", screen: "desk", active: false, at: 11 });
      release();
      await waitActive(page, false);
      await page.evaluate(() => (window as any).agent.mount("other"));
      await waitActive(page, false);
    } finally { await page.close(); }
  });
});
