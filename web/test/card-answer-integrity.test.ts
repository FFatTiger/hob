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

  it("第 7 条：两个设备改不同字段与同一字段后提交，版本冲突合入最新值并提示，确认后再交；编辑作废旧提交重试且保存/提交失败互不清", async () => {
    const env = await startRealApp();
    try {
      const reply = [
        '<card title="双端不同字段">',
        '<input name="note" label="备注" placeholder="输入备注" />',
        '<toggle name="apron" label="借围裙" />',
        "<button primary submit>确认报名</button>",
        "</card>",
        "",
        '<card title="双端同一字段">',
        '<input name="city" label="城市" placeholder="输入城市" />',
        "<button primary submit>定下来</button>",
        "</card>",
        "",
        '<card title="重试与失败隔离">',
        '<input name="memo" label="留言" placeholder="输入留言" />',
        "<button primary submit>发出去</button>",
        "</card>",
      ].join("\n");
      env.hob.faux.setResponses([text(reply), text("收到不同字段。"), text("收到城市。"), text("收到留言。")]);
      await env.hob.runtime.router.send("hob", { text: "发三张卡" });
      await env.hob.runtime.router.waitIdle("hob");
      await waitFor(() => env.hob.runtime.store.cards().length === 3);

      const [diffCard, sameCard, retryCard] = env.hob.runtime.store.cards();
      const context = await browser.newContext({ viewport: DESKTOP, locale: "zh-CN" });
      await context.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
      const pageA = await context.newPage();
      const pageB = await context.newPage();
      pageA.setDefaultTimeout(60_000);
      pageB.setDefaultTimeout(60_000);
      try {
        const loginRes = await context.request.post(`${env.url}/api/login`, { data: { password: "test" } });
        expect(loginRes.status()).toBe(200);
        await pageA.goto(`${env.url}/#/chat/hob`, { waitUntil: "load" });
        await pageB.goto(`${env.url}/#/chat/hob`, { waitUntil: "load" });
        await pageA.locator(".hc", { hasText: "双端不同字段" }).waitFor();
        await pageB.locator(".hc", { hasText: "双端不同字段" }).waitFor();

        // 场景 1：不同字段冲突（设备 B 先改 apron=true，通过 HTTP 直接模拟设备 B 已落盘而设备 A 尚未收到推送）
        // 为了稳定复现「设备 A 收到推送前就按提交」，先拦截设备 A 的 POST 请求把设备 A 的 version 保持在旧值 1，
        // 同时让设备 B 通过真实 PATCH 保存 apron=true（版本 1 → 2）
        const cardA1 = pageA.locator(".hc", { hasText: "双端不同字段" }).first();
        const cardB1 = pageB.locator(".hc", { hasText: "双端不同字段" }).first();
        // 先让设备 A 暂停接收 card 推送？直接让设备 A 改 note（还在 250ms 防抖内）并立刻把 POST version 锁定为 1
        // 先由设备 B 勾选 apron 并等服务端版本升到 2
        const diffInitialVersion = env.hob.runtime.store.card(diffCard!.id)!.version!;
        // 拦截 pageA 第一次 POST，把 body.version 改成 diffInitialVersion 以确定性复现 WS 未到前的竞态
        let forceStaleOnce1 = true;
        await pageA.route(`**/api/cards/${diffCard!.id}`, async (route) => {
          if (route.request().method() === "POST" && forceStaleOnce1) {
            forceStaleOnce1 = false;
            const jsonBody = JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>;
            jsonBody.version = diffInitialVersion;
            await route.continue({ postData: JSON.stringify(jsonBody) });
            return;
          }
          await route.continue();
        });

        await cardB1.locator(".hc-checker input").click();
        await waitFor(() => env.hob.runtime.store.card(diffCard!.id)?.version === diffInitialVersion + 1);

        // 设备 A 填自己的 note 并提交 → 触发 409 version_conflict → 合并 apron=true，保留 note="A的备注"
        const noteA = cardA1.locator('input[placeholder="输入备注"]');
        await noteA.fill("A的备注");
        await cardA1.getByRole("button", { name: "确认报名" }).click();
        await cardA1.locator(".hc-fail-submit").waitFor();
        expect(await cardA1.locator(".hc-fail-submit .hc-fail-text").textContent()).toContain("其他设备更新");
        expect(await cardA1.locator(".hc-fail-submit .hc-fail-retry").count()).toBe(0);
        expect(await noteA.inputValue()).toBe("A的备注");
        expect(await cardA1.locator(".hc-checker input").isChecked()).toBe(true);
        expect(env.hob.runtime.store.card(diffCard!.id)?.status).toBe("open");

        // 用户确认后再按一次 → 提交成功，服务端收到双方合并后的完整结果
        await cardA1.getByRole("button", { name: "确认报名" }).click();
        await cardA1.locator(".hc-done-badge", { hasText: "已提交" }).waitFor();
        expect(env.hob.runtime.store.card(diffCard!.id)?.result?.values).toMatchObject({ note: "A的备注", apron: true });

        // 场景 2：同一字段冲突（设备 B 改 city="南京"，设备 A 改 city="上海" 并以旧版本提交 → 表单合并成"南京"）
        const cardA2 = pageA.locator(".hc", { hasText: "双端同一字段" }).first();
        const cardB2 = pageB.locator(".hc", { hasText: "双端同一字段" }).first();
        const sameInitialVersion = env.hob.runtime.store.card(sameCard!.id)!.version!;
        let forceStaleOnce2 = true;
        await pageA.route(`**/api/cards/${sameCard!.id}`, async (route) => {
          if (route.request().method() === "POST" && forceStaleOnce2) {
            forceStaleOnce2 = false;
            const jsonBody = JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>;
            jsonBody.version = sameInitialVersion;
            await route.continue({ postData: JSON.stringify(jsonBody) });
            return;
          }
          await route.continue();
        });
        await cardB2.locator('input[placeholder="输入城市"]').fill("南京");
        await waitFor(() => env.hob.runtime.store.card(sameCard!.id)?.values?.city === "南京");

        const cityA = cardA2.locator('input[placeholder="输入城市"]');
        await cityA.fill("上海");
        // 填完马上按：Playwright 的 click 要等可点、滚动，机器忙时会超过 250ms 的存值防抖，「上海」先存上去就不是同一字段的冲突了
        await cardA2.getByRole("button", { name: "定下来" }).evaluate((button: HTMLButtonElement) => button.click());
        await cardA2.locator(".hc-fail-submit").waitFor();
        expect(await cityA.inputValue()).toBe("南京");
        expect(env.hob.runtime.store.card(sameCard!.id)?.values?.city).toBe("南京");
        expect(env.hob.runtime.store.card(sameCard!.id)?.status).toBe("open");
        await cardA2.getByRole("button", { name: "定下来" }).click();
        await cardA2.locator(".hc-done-badge", { hasText: "已提交" }).waitFor();
        expect(env.hob.runtime.store.card(sameCard!.id)?.result?.values).toMatchObject({ city: "南京" });

        // 场景 3：保存成功不清提交失败，改过输入后旧的提交重试作废
        const cardA3 = pageA.locator(".hc", { hasText: "重试与失败隔离" }).first();
        const patchHeld = deferred<void>();
        const releasePatch3 = deferred<void>();
        let holdPatch3 = true;
        await pageA.route(`**/api/cards/${retryCard!.id}/values`, async (route) => {
          if (holdPatch3) {
            holdPatch3 = false;
            const res = await route.fetch();
            const body = await res.text();
            patchHeld.resolve();
            await releasePatch3.promise;
            await route.fulfill({ status: res.status(), contentType: res.headers()["content-type"] ?? "application/json", body });
            return;
          }
          await route.continue();
        });
        let failPostOnce = true;
        await pageA.route(`**/api/cards/${retryCard!.id}`, async (route) => {
          if (route.request().method() === "POST" && failPostOnce) {
            failPostOnce = false;
            await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "模拟提交失败" }) });
            return;
          }
          await route.continue();
        });

        const memoInput = cardA3.locator('input[placeholder="输入留言"]');
        await memoInput.fill("第一版留言");
        await patchHeld.promise;
        // 在途 PATCH 还没回来时点提交，提交失败出现「重试」
        await cardA3.getByRole("button", { name: "发出去" }).click();
        await cardA3.locator(".hc-fail-submit .hc-fail-retry").waitFor();
        // 放行在途 PATCH 成功：不能把提交失败提示清掉
        releasePatch3.resolve();
        await pageA.waitForTimeout(150);
        expect(await cardA3.locator(".hc-fail-submit .hc-fail-retry").count()).toBe(1);

        // 用户修改输入：旧的提交重试立刻作废（消失），再点主按钮交出的是新值
        await memoInput.fill("修改后的留言");
        expect(await cardA3.locator(".hc-fail-submit").count()).toBe(0);
        await cardA3.getByRole("button", { name: "发出去" }).click();
        await cardA3.locator(".hc-done-badge", { hasText: "已提交" }).waitFor();
        expect(env.hob.runtime.store.card(retryCard!.id)?.result?.values).toMatchObject({ memo: "修改后的留言" });
      } finally {
        await context.close();
      }
    } finally {
      await env.close();
    }
  }, TIMEOUT);

  it("第 14 条前半：250ms 防抖内立即刷新页面，未发出的改动通过 keepalive 发往服务端不丢失", async () => {
    const env = await startRealApp();
    try {
      const reply = [
        '<card title="刷新保值清单">',
        '<input name="note" label="临时记录" placeholder="输入后立即刷新" />',
        '<toggle name="ready" label="已准备好" />',
        "</card>",
      ].join("\n");
      env.hob.faux.setResponses([text(reply)]);
      await env.hob.runtime.router.send("hob", { text: "给我一份清单" });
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
        await page.goto(`${env.url}/#/chat/hob`, { waitUntil: "load" });
        const card = page.locator(".hc", { hasText: "刷新保值清单" }).first();
        await card.waitFor();

        // 在 250ms 防抖触发前立刻输入并刷新页面
        const input = card.locator('input[placeholder="输入后立即刷新"]');
        await input.fill("临刷新前最后一笔");
        await card.locator(".hc-checker input").click();
        // 不等 250ms，立刻 reload
        await page.reload({ waitUntil: "load" });

        // 服务端已收到 keepalive PATCH，刷新后的页面直接显示最后一下改动
        await waitFor(() => env.hob.runtime.store.card(cardId)?.values?.note === "临刷新前最后一笔", 3000);
        const reloadedCard = page.locator(".hc", { hasText: "刷新保值清单" }).first();
        await reloadedCard.waitFor();
        expect(await reloadedCard.locator('input[placeholder="输入后立即刷新"]').inputValue()).toBe("临刷新前最后一笔");
        expect(await reloadedCard.locator(".hc-checker input").isChecked()).toBe(true);
      } finally {
        await context.close();
      }
    } finally {
      await env.close();
    }
  }, TIMEOUT);
});
