import { serve } from "@hono/node-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright-core";
import { launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";
import { createApp } from "../../server/src/http.ts";
import { attachWebSockets } from "../../server/src/main.ts";
import { makeHob, text, waitFor } from "../../server/test/helpers.ts";

const DESKTOP = { width: 1440, height: 900 };
const TIMEOUT = 90_000;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function startRealApp() {
  const hob = makeHob({}, { memory: "off" });
  const app = createApp(hob.runtime, { home: hob.home });
  const apiServer = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  const detachWs = attachWebSockets(apiServer, hob.runtime);
  await new Promise<void>((resolve) => {
    if (apiServer.listening) resolve();
    else apiServer.once("listening", () => resolve());
  });
  const apiAddr = apiServer.address();
  if (!apiAddr || typeof apiAddr === "string") throw new Error("API server address missing");
  const apiTarget = `http://127.0.0.1:${apiAddr.port}`;
  const proxyVite = await startTestVite("hob-425-proxy-", {
    server: {
      proxy: {
        "/api": {
          target: apiTarget,
          changeOrigin: true,
          ws: true,
          configure: (proxy) => {
            const forwardHost = (proxyReq: { setHeader: (name: string, value: string) => void }, req: { headers: { host?: string } }) => {
              if (req.headers.host) proxyReq.setHeader("x-forwarded-host", req.headers.host);
            };
            proxy.on("proxyReq", forwardHost);
            proxy.on("proxyReqWs", forwardHost);
          },
        },
      },
    },
  });
  return {
    hob,
    url: proxyVite.url,
    close: async () => {
      await proxyVite.close();
      detachWs();
      apiServer.close();
      hob.close();
    },
  };
}

describe("425 卡片作答完整性 · 浏览器端", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await launchTestBrowser();
  });

  afterAll(async () => {
    await browser?.close();
  });

  it("第 6 条：用可控 Promise 打乱 PATCH、POST、推送和分页先后，已提交不会退回可编辑，旧响应不会覆盖新值", async () => {
    const env = await startRealApp();
    try {
      const reply = [
        '<card title="乱序测试卡" badge="待定" tone="warning">',
        '<input name="note" label="备注" placeholder="写点备注" />',
        "<button primary submit>提交</button>",
        "</card>",
      ].join("\n");
      env.hob.faux.setResponses([text(reply), text("已收到最终备注。")]);
      await env.hob.runtime.router.send("hob", { text: "发一张备注卡" });
      await env.hob.runtime.router.waitIdle("hob");
      await waitFor(() => env.hob.runtime.store.cards().length === 1);
      const cardId = env.hob.runtime.store.cards()[0]!.id;

      const context = await browser.newContext({ viewport: DESKTOP, locale: "zh-CN" });
      await context.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
      const page = await context.newPage();
      page.setDefaultTimeout(60_000);
      try {
        const loginRes = await context.request.post(`${env.url}/api/login`, { data: { password: "test" } });
        expect(loginRes.status()).toBe(200);

        // 扣住第一次 PATCH 的响应，等 POST 完成并展示「已提交」后再释放旧响应
        const patchSeen = deferred<void>();
        const releasePatch = deferred<void>();
        let patchCount = 0;
        let stalePageSnapshot: { status: number; body: string; contentType: string } | undefined;

        await page.route(`**/api/cards/${cardId}/values`, async (route) => {
          patchCount += 1;
          const res = await route.fetch();
          const body = await res.text();
          const status = res.status();
          const contentType = res.headers()["content-type"] ?? "application/json";
          if (patchCount === 1) {
            patchSeen.resolve();
            await releasePatch.promise;
          }
          await route.fulfill({ status, contentType, body });
        });

        await page.goto(`${env.url}/#/chat/hob`, { waitUntil: "load" });
        const card = page.locator(".hc", { hasText: "乱序测试卡" }).first();
        await card.waitFor();

        // 先拍一份还在 open 状态的旧分页快照，稍后在已提交后触发旧快照回灌
        const snapRes = await context.request.get(`${env.url}/api/assistants/hob/items?limit=60`);
        stalePageSnapshot = {
          status: snapRes.status(),
          body: await snapRes.text(),
          contentType: snapRes.headers()["content-type"] ?? "application/json",
        };

        // 1. 输入旧值，等待 PATCH 已到达服务端、响应被扣住
        const input = card.locator('input[placeholder="写点备注"]');
        await input.fill("旧值");
        await patchSeen.promise;

        // 2. 在旧 PATCH 响应还没回来前，改成新值并直接提交
        await input.fill("新值");
        await card.getByRole("button", { name: "提交" }).click();
        await card.locator(".hc-done-badge", { hasText: "已提交" }).waitFor();
        expect(await card.evaluate((el) => el.classList.contains("hc-disabled"))).toBe(true);
        expect(await input.inputValue()).toBe("新值");

        // 3. 释放扣住的旧 PATCH 响应（里面是 status: "open", values: { note: "旧值" }）
        releasePatch.resolve();
        await page.waitForTimeout(200);
        // 「已提交」不能退回，输入框仍然是「新值」且禁用
        expect(await card.locator(".hc-done-badge").textContent()).toContain("已提交");
        expect(await card.evaluate((el) => el.classList.contains("hc-disabled"))).toBe(true);
        expect(await input.inputValue()).toBe("新值");

        // 4. 模拟迟到的旧分页快照（通过切去首页再切回，返回之前拍下的 open 旧快照）
        await page.route("**/api/assistants/hob/items*", async (route) => {
          await route.fulfill(stalePageSnapshot!);
        });
        await page.evaluate(() => { window.location.hash = "#/home"; });
        await page.waitForTimeout(100);
        await page.evaluate(() => { window.location.hash = "#/chat/hob"; });
        await card.waitFor();
        await page.waitForTimeout(150);
        expect(await card.locator(".hc-done-badge").textContent()).toContain("已提交");
        expect(await card.evaluate((el) => el.classList.contains("hc-disabled"))).toBe(true);
        expect(await input.inputValue()).toBe("新值");
      } finally {
        await context.close();
      }
    } finally {
      await env.close();
    }
  }, TIMEOUT);
});
