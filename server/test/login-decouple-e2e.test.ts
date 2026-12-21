// 方案 A（解耦「受信任填写」与「原生自动提交」）端到端验证：真 Chrome + 自建本地假站 + 假密码库。
// 覆盖 SPA 未写 method + checkbox + button[type=button]/submit、无 <form> <div> 登录 + DOM 替换防篡改、
// novalidate 表单、搜索框共存、原生 POST 零回归、以及跨 SPA / 原生 POST 的「以后都允许」复用契约。
import { spawn, type ChildProcess } from "node:child_process";
import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import type { HobEvent } from "../../shared/types.ts";
import { answerApproval } from "../src/actions.ts";
import { clearLoginScreenCache } from "../src/login.ts";
import { readLoginAuto } from "../src/login-auto.ts";
import { call, makeHob, text, waitFor, type TestHob } from "./helpers.ts";
import { startFakeDesktopd } from "./fixtures/fake-desktopd.mjs";

const chromePath = process.env.HOB_TEST_CHROME ?? [
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
].find((path) => existsSync(path));

const describeE2E = chromePath ? describe : describe.skip;

const SPA_HOST = "spa.example.test";
const PANEL_HOST = "panel.example.test";
const HOSTS = [SPA_HOST, PANEL_HOST];
const PASSWORDS = {
  spa: "SpaSecret#914A",
  panel: "PanelSecret#914B",
};

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

function walk(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root).flatMap((name) => {
    const path = join(root, name);
    return statSync(path).isDirectory() ? walk(path) : statSync(path).size < 5 * 1024 * 1024 ? [path] : [];
  });
}

describeE2E("方案 A 解耦受信任填写与原生自动提交端到端（真 Chrome）", () => {
  let hob: TestHob;
  let chrome: ChildProcess | undefined;
  let desktopd: Awaited<ReturnType<typeof startFakeDesktopd>>;
  let siteServer: HttpServer | undefined;
  let proxyServer: HttpServer | undefined;
  let harness: Browser;
  let page: Page;
  let tmp: string;
  let vaultPath: string;
  let logPath: string;
  let failPath: string;
  const events: HobEvent[] = [];
  const logs: string[] = [];
  const secrets = Object.values(PASSWORDS);
  const hits: Array<{ host: string; path: string; method: string; body: Record<string, string> }> = [];

  const html = (title: string, body: string) => `<!doctype html><meta charset="utf-8"><title>${title}</title><body>${body}</body>`;
  const approvals = () => hob.runtime.store.approvals().filter((a) => a.login);
  const pending = () => approvals().filter((a) => a.status === "pending");
  const lastResult = (toolName: string) => {
    const found = hob.runtime.router.sessionEntries("hob").flatMap((entry) =>
      (entry as { message?: { role?: string; toolName?: string; content?: unknown; isError?: boolean } }).message?.role === "toolResult"
      && (entry as { message: { toolName?: string } }).message.toolName === toolName
        ? [entry as { message: { content: { type: string; text?: string }[]; isError?: boolean } }]
        : [],
    ).at(-1);
    if (!found) throw new Error(`没有 ${toolName} 的工具结果`);
    return { text: found.message.content.map((p) => p.text ?? "").join("\n"), isError: Boolean(found.message.isError) };
  };
  const eventText = (messages: unknown[]): string => {
    const last = (messages as Array<{ role?: string; content?: unknown }>).filter((m) => m.role === "user").at(-1);
    const content = last?.content;
    const raw = typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((p) => (p as { text?: string })?.text ?? "").join("")
        : "";
    return raw.slice(raw.lastIndexOf("[hob-event]")).replace(/^\[hob-event\]\s*/, "");
  };
  const turn = async (toolName: string, args: Record<string, unknown>, prompt = "帮我登录") => {
    hob.faux.setResponses([call(toolName, args), text("好的。")]);
    await hob.runtime.router.send("hob", { text: prompt });
    await hob.runtime.router.waitIdle("hob");
    return lastResult(toolName);
  };
  const login = (args: Record<string, unknown>) => turn("login", { action: "password", reason: "查看后台数据要先登录", ...args });
  const approve = async (body: { key: "A" | "B" | "C"; candidateId?: string; username?: string; password?: string }) => {
    const approval = pending().at(-1);
    if (!approval) throw new Error("没有待答复的卡");
    const before = logs.length;
    hob.faux.setResponses([(ctx: { messages: unknown[] }) => { logs.push(JSON.stringify(ctx.messages)); return text("收到。"); }]);
    const response = await answerApproval(hob.runtime, approval.id, body);
    expect(response.status).toBe(200);
    await waitFor(() => logs.length > before, 15_000);
    await hob.runtime.router.waitIdle("hob");
    return { response, approval: hob.runtime.store.approval(approval.id)!, event: eventText(JSON.parse(logs.at(-1)!) as unknown[]) };
  };
  const expectNoSecrets = () => {
    const haystack = [...walk(hob.home).map((p) => readFileSync(p, "utf8")), JSON.stringify(events), ...logs].join("\n");
    for (const secret of secrets) {
      expect(haystack, `密码泄露：${secret.slice(0, 6)}…`).not.toContain(secret);
    }
  };

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "hob-login-decouple-e2e-"));
    const profile = join(tmp, "chrome-profile");
    vaultPath = join(tmp, "vault.json");
    logPath = join(tmp, "fixture.log");
    failPath = join(tmp, "fail.txt");
    const [sitePort, cdpPort, desktopPort] = await Promise.all([freePort(), freePort(), freePort()]);

    siteServer = createHttpServer(async (req, res) => {
      const host = (req.headers.host ?? SPA_HOST).split(":")[0]!.toLowerCase();
      const url = new URL(req.url ?? "/", `http://${host}`);
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const raw = Buffer.concat(chunks).toString("utf8");
      const contentType = req.headers["content-type"] ?? "";
      let body: Record<string, string> = {};
      if (raw) {
        if (contentType.includes("application/json")) {
          try { body = JSON.parse(raw); } catch { body = {}; }
        } else {
          for (const [k, v] of new URLSearchParams(raw)) body[k] = v;
        }
      }
      if (req.method === "POST") hits.push({ host, path: url.pathname, method: "POST", body });
      const sendHtml = (status: number, content: string) => {
        res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
        res.end(content);
      };
      const sendJson = (status: number, data: unknown) => {
        res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(data));
      };

      if (url.pathname === "/api/login" && req.method === "POST") {
        const expectedPw = host === SPA_HOST ? PASSWORDS.spa : PASSWORDS.panel;
        if (body.email === "alice@example.test" && body.password === expectedPw) {
          return sendJson(200, { ok: true, user: body.email });
        }
        return sendJson(401, { ok: false });
      }

      if (host === SPA_HOST) {
        if (url.pathname === "/spa-checkbox") {
          return sendHtml(200, html("SPA Login", `
            <form id="spa-form">
              <input id="email" type="email" autocomplete="username" />
              <span id="hint">请输入邮箱</span>
              <input id="pw" type="password" autocomplete="current-password" />
              <label><input id="keep" type="checkbox" checked /> 保持登录</label>
              <button id="login-btn" type="button">登录</button>
            </form>
            <p id="status">未登录</p>
            <script>
              document.getElementById('email').addEventListener('input', () => {
                document.getElementById('hint').textContent = '';
              });
              document.getElementById('login-btn').addEventListener('click', async () => {
                const email = document.getElementById('email').value;
                const password = document.getElementById('pw').value;
                const res = await fetch('/api/login', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ email, password }),
                }).then(r => r.json());
                document.getElementById('status').textContent = res.ok ? '已登录：' + res.user : '登录失败';
              });
            </script>
          `));
        }
        if (url.pathname === "/spa-submit-btn") {
          return sendHtml(200, html("SPA Submit Button", `
            <form id="spa-form" onsubmit="event.preventDefault(); window.__spaSubmitted = true;">
              <input id="email" type="email" autocomplete="username" />
              <input id="pw" type="password" autocomplete="current-password" />
              <label><input id="keep" type="checkbox" /> 记住我</label>
              <button id="login-btn" type="submit">登录</button>
            </form>
            <script>window.__spaSubmitted = false;</script>
          `));
        }
        if (url.pathname === "/formless") {
          return sendHtml(200, html("Formless Login", `
            <form role="search"><input type="search" placeholder="站内搜索" /></form>
            <div id="login-region">
              <input id="email" type="email" autocomplete="username" />
              <input id="pw" type="password" autocomplete="current-password" />
              <button id="login-btn" type="button">进入系统</button>
            </div>
            <p id="status">未登录</p>
            <script>
              document.getElementById('login-btn').addEventListener('click', async () => {
                const res = await fetch('/api/login', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    email: document.getElementById('email').value,
                    password: document.getElementById('pw').value,
                  }),
                }).then(r => r.json());
                document.getElementById('status').textContent = res.ok ? '已登录：' + res.user : '登录失败';
              });
            </script>
          `));
        }
        if (url.pathname === "/novalidate") {
          return sendHtml(200, html("NoValidate Login", `
            <form method="post" novalidate action="/native-login">
              <input id="email" name="email" type="email" autocomplete="username" />
              <input id="pw" name="password" type="password" autocomplete="current-password" />
              <button id="login-btn" type="submit">提交</button>
            </form>
          `));
        }
        if (url.pathname === "/native-login" && req.method === "GET") {
          return sendHtml(200, html("Native POST Login", `
            <form method="post" action="/native-login">
              <input id="email" name="email" type="email" autocomplete="username" required />
              <input id="pw" name="password" type="password" autocomplete="current-password" required />
              <button id="login-btn" type="submit">登录</button>
            </form>
          `));
        }
        if (url.pathname === "/native-login" && req.method === "POST") {
          if (body.email === "alice@example.test" && body.password === PASSWORDS.spa) {
            return sendHtml(200, html("Home", `<p>欢迎回来，${body.email}</p>`));
          }
          return sendHtml(401, html("Failed", `<p>登录失败</p>`));
        }
      }

      if (host === PANEL_HOST && url.pathname === "/login") {
        return sendHtml(200, html("Panel SPA Entry", `
          <form>
            <input id="email" type="email" autocomplete="username" />
            <input id="pw" type="password" autocomplete="current-password" />
            <button id="login-btn" type="button">登录</button>
          </form>
        `));
      }

      sendHtml(404, html("404", "<p>Not Found</p>"));
    });

    await new Promise<void>((resolve, reject) => siteServer!.once("error", reject).listen(sitePort, "127.0.0.1", resolve));
    const hostSet = new Set(HOSTS);
    proxyServer = createHttpServer((req, res) => {
      const target = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      if (!hostSet.has(target.hostname)) { res.writeHead(404); res.end(); return; }
      const upstream = httpRequest({ host: "127.0.0.1", port: sitePort, method: req.method, path: `${target.pathname}${target.search}`, headers: req.headers }, (upRes) => {
        res.writeHead(upRes.statusCode ?? 500, upRes.headers);
        upRes.pipe(res);
      });
      upstream.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      req.pipe(upstream);
    });
    await new Promise<void>((resolve, reject) => proxyServer!.once("error", reject).listen(0, "127.0.0.1", resolve));
    const proxyPort = (proxyServer.address() as { port: number }).port;

    writeFileSync(vaultPath, JSON.stringify({
      folders: [],
      items: [
        {
          id: "login-spa",
          type: 1,
          name: "SPA 站点",
          login: { username: "alice@example.test", password: PASSWORDS.spa, uris: [{ uri: `https://${SPA_HOST}/` }] },
        },
      ],
    }, null, 2));

    chrome = spawn(chromePath!, [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,HttpsFirstModeV2ForEngagedSites,HttpsFirstModeV2ForTypicallySecureUsers",
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${profile}`,
      `--proxy-server=http://127.0.0.1:${proxyPort}`,
      "--proxy-bypass-list=<-loopback>",
      "about:blank",
    ], { stdio: "ignore", detached: true });
    for (const started = Date.now(); !(await fetch(`http://127.0.0.1:${cdpPort}/json/version`).then((r) => r.ok, () => false));) {
      if (Date.now() - started > 15_000) throw new Error("Chrome 调试口 15 秒没起来");
      await new Promise((r) => setTimeout(r, 100));
    }

    const token = "decouple-e2e-token";
    desktopd = await startFakeDesktopd({ port: desktopPort, cdp: `http://127.0.0.1:${cdpPort}`, token });
    process.env.HOB_DESKTOP_URL = desktopd.url;
    process.env.HOB_DESKTOP_TOKEN = token;
    hob = makeHob({}, { memory: "off" });
    const host = hob.runtime.plugins;
    host.store.addCustom("vault", {
      command: process.execPath,
      args: [join(import.meta.dirname, "fixtures", "credentials-fixture.mjs")],
      env: { HOB_FAKE_VAULT: vaultPath, HOB_FAKE_LOG: logPath, HOB_FAKE_FAIL_FILE: failPath },
    });
    const manifestPath = join(hob.home, "plugins", "vault", "plugin.json");
    writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, "utf8")), displayName: "测试密码库" }, null, 2));
    await host.start();
    hob.runtime.bus.subscribe((ev) => events.push(ev));
    harness = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
    page = harness.contexts()[0]!.pages()[0]!;
  }, 60_000);

  afterAll(async () => {
    delete process.env.HOB_DESKTOP_URL;
    delete process.env.HOB_DESKTOP_TOKEN;
    vi.restoreAllMocks();
    await harness?.close().catch(() => {});
    await hob?.runtime.plugins.close();
    hob?.close();
    await desktopd?.close();
    if (siteServer) { siteServer.closeAllConnections(); await new Promise<void>((r) => siteServer!.close(() => r())); }
    if (proxyServer) { proxyServer.closeAllConnections(); await new Promise<void>((r) => proxyServer!.close(() => r())); }
    if (chrome?.pid) {
      const exited = new Promise((resolve) => chrome!.once("exit", resolve));
      try { process.kill(-chrome.pid, "SIGTERM"); } catch { chrome.kill("SIGTERM"); }
      await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]);
    }
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* ignore */ }
  }, 60_000);

  it("SPA 未写 method + checkbox + button[type=button]：仅安全填写、不改 checkbox、返回 filled_only，助手点按钮完成登录", async () => {
    clearLoginScreenCache(hob.runtime, "hob");
    await page.goto(`http://${SPA_HOST}/spa-checkbox`, { waitUntil: "domcontentloaded" });
    const prep = await login({ site: SPA_HOST });
    expect(prep.isError).toBe(false);
    const card = pending().at(-1)!;
    expect(card.login?.fillLogin?.scope).toEqual({ methods: ["password"], autoSubmit: false });
    expect(card.detail).toContain("仅填写");

    const hitsBefore = hits.length;
    const { approval, event } = await approve({ key: "B" });
    expect(approval.login?.fillLogin).toMatchObject({ state: "filled", result: "已填写，未提交" });
    expect(approval.login?.flow).toMatchObject({ phase: "needs_assistant", reason: "filled_only" });
    expect(event).toContain("已填写，未提交");
    expect(hits.length).toBe(hitsBefore);
    expect(await page.locator("#email").inputValue()).toBe("alice@example.test");
    expect(await page.locator("#pw").inputValue()).toBe(PASSWORDS.spa);
    expect(await page.locator("#keep").isChecked()).toBe(true);

    // 助手侧点击页面登录按钮完成闭环
    await page.locator("#login-btn").click();
    await page.waitForFunction(() => document.getElementById("status")?.textContent?.includes("已登录：alice@example.test"));
    expectNoSecrets();
  }, 60_000);

  it("SPA 未写 method + checkbox（未勾选）+ button[type=submit]：不调 requestSubmit、不改 checkbox", async () => {
    clearLoginScreenCache(hob.runtime, "hob");
    await page.goto(`http://${SPA_HOST}/spa-submit-btn`, { waitUntil: "domcontentloaded" });
    await login({ site: SPA_HOST });
    const card = pending().at(-1)!;
    expect(card.login?.fillLogin?.scope).toEqual({ methods: ["password"], autoSubmit: false });
    const { approval } = await approve({ key: "B" });
    expect(approval.login?.flow).toMatchObject({ phase: "needs_assistant", reason: "filled_only" });
    expect(await page.evaluate(() => (window as unknown as { __spaSubmitted: boolean }).__spaSubmitted)).toBe(false);
    expect(await page.locator("#keep").isChecked()).toBe(false);
    expect(await page.locator("#pw").inputValue()).toBe(PASSWORDS.spa);
    expectNoSecrets();
  }, 60_000);

  it("无 <form> 的 <div> 登录页与搜索框共存：自动选中登录区受信任填写，DOM 替换仍拦截", async () => {
    clearLoginScreenCache(hob.runtime, "hob");
    await page.goto(`http://${SPA_HOST}/formless`, { waitUntil: "domcontentloaded" });
    await login({ site: SPA_HOST });
    const card = pending().at(-1)!;
    expect(card.login?.fillLogin?.scope).toEqual({ methods: ["password"], autoSubmit: false });
    const { approval } = await approve({ key: "B" });
    expect(approval.login?.flow).toMatchObject({ phase: "needs_assistant", reason: "filled_only" });
    expect(await page.locator("#email").inputValue()).toBe("alice@example.test");
    expect(await page.locator("#pw").inputValue()).toBe(PASSWORDS.spa);
    await page.locator("#login-btn").click();
    await page.waitForFunction(() => document.getElementById("status")?.textContent?.includes("已登录：alice@example.test"));

    // 对照：无 <form> 场景下填写前 DOM 替换输入框节点 → 目标一致性校验拦截，绝不填进替换节点
    clearLoginScreenCache(hob.runtime, "hob");
    await page.goto(`http://${SPA_HOST}/formless`, { waitUntil: "domcontentloaded" });
    await login({ site: SPA_HOST });
    await page.evaluate(() => {
      const oldPw = document.getElementById("pw")!;
      const fresh = oldPw.cloneNode(false) as HTMLInputElement;
      oldPw.replaceWith(fresh);
    });
    const { approval: replaced } = await approve({ key: "B" });
    expect(replaced.login?.fillLogin?.state).toBe("failed");
    expect(replaced.login?.flow?.reason).toBe("target_changed");
    expect(await page.locator("#pw").inputValue()).toBe("");
    expectNoSecrets();
  }, 60_000);

  it("带 novalidate 的 POST 表单受信任填写且不自动提交；原生 POST 继续一步自动提交", async () => {
    clearLoginScreenCache(hob.runtime, "hob");
    await page.goto(`http://${SPA_HOST}/novalidate`, { waitUntil: "domcontentloaded" });
    await login({ site: SPA_HOST });
    expect(pending().at(-1)?.login?.fillLogin?.scope).toEqual({ methods: ["password"], autoSubmit: false });
    const hitsBefore = hits.length;
    const { approval: nvAns } = await approve({ key: "B" });
    expect(nvAns.login?.flow).toMatchObject({ phase: "needs_assistant", reason: "filled_only" });
    expect(hits.length).toBe(hitsBefore);
    expect(await page.locator("#pw").inputValue()).toBe(PASSWORDS.spa);

    // 原生 POST 表单零回归
    clearLoginScreenCache(hob.runtime, "hob");
    await page.goto(`http://${SPA_HOST}/native-login`, { waitUntil: "domcontentloaded" });
    await login({ site: SPA_HOST });
    expect(pending().at(-1)?.login?.fillLogin?.scope).toEqual({ methods: ["password"], autoSubmit: true });
    const { approval: nativeAns } = await approve({ key: "B" });
    expect(nativeAns.login?.flow).toMatchObject({ phase: "submitted", reason: "password_submitted" });
    expect(await page.locator("body").innerText()).toContain("欢迎回来，alice@example.test");
    expectNoSecrets();
  }, 60_000);

  it("SPA 上批准「以后都允许」：再访 SPA 与同源原生 POST 均安全复用，不拒绝也不越权自动提交", async () => {
    try {
      clearLoginScreenCache(hob.runtime, "hob");
      await page.goto(`http://${SPA_HOST}/spa-checkbox`, { waitUntil: "domcontentloaded" });
      await login({ site: SPA_HOST });
      const before = approvals().length;
      await approve({ key: "C" });
      expect(readLoginAuto(hob.home)).toEqual([
        expect.objectContaining({ provider: "vault", itemId: "login-spa", host: SPA_HOST, scope: { methods: ["password"], autoSubmit: false } }),
      ]);

      // 再访 SPA：免出卡直接填好，不提交
      await page.goto(`http://${SPA_HOST}/spa-checkbox`, { waitUntil: "domcontentloaded" });
      const spaReuse = await login({ site: SPA_HOST });
      expect(approvals().length).toBe(before);
      expect(spaReuse.text).toContain("已填写，未提交");
      expect(await page.locator("#pw").inputValue()).toBe(PASSWORDS.spa);

      // 再访同源原生 POST：同样免出卡复用，但绝不静默升级为自动提交
      await page.goto(`http://${SPA_HOST}/native-login`, { waitUntil: "domcontentloaded" });
      const hitsBefore = hits.length;
      const nativeReuse = await login({ site: SPA_HOST });
      expect(approvals().length).toBe(before);
      expect(nativeReuse.text).toContain("已填写，未提交");
      expect(hits.length).toBe(hitsBefore);
      expect(await page.locator("#pw").inputValue()).toBe(PASSWORDS.spa);
      expectNoSecrets();
    } finally {
      rmSync(join(hob.home, "system", "login-auto.json"), { force: true });
    }
  }, 60_000);

  it("SPA 录入卡（entry）如实标明 autoSubmit: false 与仅填写说明", async () => {
    clearLoginScreenCache(hob.runtime, "hob");
    await page.goto(`http://${PANEL_HOST}/login`, { waitUntil: "domcontentloaded" });
    await login({ site: PANEL_HOST });
    const card = pending().at(-1)!;
    expect(card.login?.entry?.scope).toEqual({ methods: ["password"], autoSubmit: false });
    expect(card.detail).toContain("仅填写");
    expect(card.detail).not.toContain("自动填写并提交");
    const { approval } = await approve({ key: "B", username: "ops@example.test", password: PASSWORDS.panel });
    expect(approval.login?.entry).toMatchObject({ state: "filled", result: "已填好" });
    expect(approval.login?.flow).toMatchObject({ phase: "needs_assistant", reason: "filled_only" });
    expect(await page.locator("#pw").inputValue()).toBe(PASSWORDS.panel);
    expectNoSecrets();
  }, 60_000);
});
