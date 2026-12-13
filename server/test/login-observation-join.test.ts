import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { chromium } from "playwright-core";
import { MULTI_SCREEN_CAPABILITIES } from "../src/desktop-screens.ts";
import {
  sanitizeObservedUrl,
  sanitizeUrlPathname,
} from "../src/desktop-tools.ts";
import { saveLoginAuto } from "../src/login-auto.ts";
import {
  clearLoginScreenCache,
  inspectCurrentPage,
  prepareLogin,
  sanitizeLoginUrl,
} from "../src/login.ts";
import { writeSecret } from "../src/secrets.ts";
import { makeHob, type TestHob } from "./helpers.ts";

const chromePath = process.env.HOB_TEST_CHROME ?? [
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
].find((path) => existsSync(path));

const READ_ONLY_CDP_ALLOWLIST = new Set([
  "Target.getTargets",
  "Browser.getWindowForTarget",
  "Target.attachToTarget",
  "FedCm.enable",
]);

interface MockCdpTarget {
  targetId: string;
  url: string;
  openerId?: string;
  browserContextId?: string;
  windowId?: number;
}

async function startMockCdpDesktopd(options: {
  token?: string;
  targetsByScreen: Map<string, MockCdpTarget[]>;
  fedcmEventsByTargetId?: Map<string, Record<string, unknown>>;
}) {
  const token = options.token ?? "join-desktop-token-44a";
  const recordedCdpMethods: Array<{ screenId: string; method: string; sessionId?: string }> = [];
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });

  const sendJson = (res: ServerResponse, status: number, value: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };

  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      return sendJson(res, 401, { error: "unauthorized" });
    }
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (req.method === "GET" && pathname === "/api/health") {
      return sendJson(res, 200, {
        version: "2.0.0-test",
        display: { width: 1280, height: 800 },
        maxScreens: 6,
        capabilities: [...MULTI_SCREEN_CAPABILITIES],
        screens: [...options.targetsByScreen.keys()].map((id) => ({
          id,
          running: true,
          browserRunning: true,
          viewers: 0,
          lastActiveAt: new Date().toISOString(),
        })),
      });
    }
    const startMatch = /^\/api\/screens\/([a-z0-9-]{1,64})\/browser\/start$/.exec(pathname);
    if (startMatch && req.method === "POST") {
      return sendJson(res, 200, { cdp: `/cdp/${startMatch[1]}` });
    }
    return sendJson(res, 200, {});
  });

  server.on("upgrade", (req, socket, head) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const match = /^\/cdp\/([a-z0-9-]{1,64})$/.exec(pathname);
    if (!match) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const screenId = match[1]!;
    wss.handleUpgrade(req, socket, head, (ws) => {
      const attachedSessions = new Map<string, string>();
      let seq = 1;
      ws.on("message", (raw) => {
        let msg: { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string };
        try { msg = JSON.parse(String(raw)); } catch { return; }
        if (!msg.method || typeof msg.id !== "number") return;
        recordedCdpMethods.push({
          screenId,
          method: msg.method,
          ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
        });
        const targets = options.targetsByScreen.get(screenId) ?? [];

        if (msg.method === "Target.getTargets") {
          ws.send(JSON.stringify({
            id: msg.id,
            result: {
              targetInfos: targets.map((t) => ({
                targetId: t.targetId,
                type: "page",
                url: t.url,
                ...(t.openerId ? { openerId: t.openerId } : {}),
                ...(t.browserContextId ? { browserContextId: t.browserContextId } : {}),
              })),
            },
          }));
          return;
        }
        if (msg.method === "Browser.getWindowForTarget") {
          const targetId = String(msg.params?.targetId ?? "");
          const found = targets.find((t) => t.targetId === targetId);
          ws.send(JSON.stringify({ id: msg.id, result: { windowId: found?.windowId ?? 1 } }));
          return;
        }
        if (msg.method === "Target.attachToTarget") {
          const targetId = String(msg.params?.targetId ?? "");
          const sessionId = `sid-${seq++}-${targetId}`;
          attachedSessions.set(sessionId, targetId);
          ws.send(JSON.stringify({ id: msg.id, result: { sessionId } }));
          return;
        }
        if (msg.method === "FedCm.enable") {
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
          const targetId = msg.sessionId ? attachedSessions.get(msg.sessionId) : undefined;
          const ev = targetId ? options.fedcmEventsByTargetId?.get(targetId) : undefined;
          if (ev && msg.sessionId) {
            ws.send(JSON.stringify({
              method: "FedCm.dialogShown",
              sessionId: msg.sessionId,
              params: ev,
            }));
          }
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      });
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    recordedCdpMethods,
    resetMethods: () => { recordedCdpMethods.length = 0; },
    close: async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

function attachVaultMock(hob: TestHob, uris: string[], options: { hasPasskey?: boolean } = {}) {
  let secretReadCount = 0;
  const candidate = {
    id: "item-rp-1",
    name: "示例应用账号",
    username: "member@example.test",
    uris,
    hasPassword: true,
    hasTotp: false,
    hasPasskey: Boolean(options.hasPasskey),
  };
  const spies = [
    vi.spyOn(hob.runtime.plugins, "hasCredentialProvider").mockReturnValue(true),
    vi.spyOn(hob.runtime.plugins, "hasPasswordGenerator").mockReturnValue(false),
    vi.spyOn(hob.runtime.plugins, "displayName").mockReturnValue("测试密码库"),
    vi.spyOn(hob.runtime.plugins, "credentialProviders").mockImplementation((_assistant: string, role: string) => [
      { pluginId: "vault", providerName: "测试密码库", service: "vault", tool: role, role: role as any },
    ]),
    vi.spyOn(hob.runtime.plugins, "inspectCredentialProviders").mockReturnValue({
      ready: [{
        pluginId: "vault",
        providerName: "测试密码库",
        service: "vault",
        tool: "list",
        role: "list",
        capabilities: {
          canList: true,
          canSecret: true,
          canSave: true,
          fillTotp: true,
          usePasskeys: Boolean(options.hasPasskey),
          supportsPasskeys: Boolean(options.hasPasskey),
        },
      }],
      unavailable: [],
    }),
    vi.spyOn(hob.runtime.plugins, "callCredential").mockImplementation(async (provider: { role: string }) => {
      if (provider.role === "list") return { logins: [candidate] };
      secretReadCount += 1;
      return { username: candidate.username, password: "VAULT_JOIN_SECRET_PASSWORD_999" };
    }),
    vi.spyOn(hob.runtime.plugins, "fillsTotp").mockReturnValue(true),
    vi.spyOn(hob.runtime.plugins, "usesPasskeys").mockReturnValue(Boolean(options.hasPasskey)),
    vi.spyOn(hob.runtime.plugins, "supportsPasskeys").mockReturnValue(Boolean(options.hasPasskey)),
    vi.spyOn(hob.runtime.plugins, "credentialRolesForPlugin").mockReturnValue(["list", "secret", "save"]),
  ];
  return {
    candidate,
    getSecretReadCount: () => secretReadCount,
    restore: () => { for (const spy of spies) spy.mockRestore(); },
  };
}

function enableDesktop(hob: TestHob, url: string, token: string) {
  hob.runtime.settings.setDesktop(hob.runtime.settings.get().revision, { url, enabled: true });
  writeSecret(hob.home, "desktop:token", token);
}

async function freePort(): Promise<number> {
  const srv = createNetServer();
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const port = (srv.address() as AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

async function launchIsolatedChrome(): Promise<{ cdpHttpUrl: string; close: () => Promise<void> }> {
  const port = await freePort();
  const userDataDir = mkdtempSync(join(tmpdir(), "hob-join-chrome-"));
  const proc: ChildProcess = spawn(chromePath!, [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    "about:blank",
  ], { stdio: "ignore", detached: true });

  const cdpHttpUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${cdpHttpUrl}/json/version`);
      if (res.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }

  return {
    cdpHttpUrl,
    close: async () => {
      const pid = proc.pid;
      if (pid && proc.exitCode === null) {
        try { process.kill(-pid, "SIGTERM"); } catch { proc.kill("SIGTERM"); }
        await Promise.race([once(proc, "exit"), new Promise((r) => setTimeout(r, 3_000))]);
        if (proc.exitCode === null) {
          try { process.kill(-pid, "SIGKILL"); } catch { proc.kill("SIGKILL"); }
        }
      }
      for (let i = 0; i < 10; i++) {
        try {
          rmSync(userDataDir, { recursive: true, force: true });
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
    },
  };
}

async function startRealChromeProxyDesktopd(cdpHttpUrl: string, token = "real-join-token-88c") {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  const sendJson = (res: ServerResponse, status: number, value: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };

  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      return sendJson(res, 401, { error: "unauthorized" });
    }
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (req.method === "GET" && pathname === "/api/health") {
      return sendJson(res, 200, {
        version: "2.0.0-test",
        display: { width: 1280, height: 800 },
        maxScreens: 6,
        capabilities: [...MULTI_SCREEN_CAPABILITIES],
        screens: [{ id: "hob", running: true, browserRunning: true, viewers: 0, lastActiveAt: new Date().toISOString() }],
      });
    }
    const startMatch = /^\/api\/screens\/([a-z0-9-]{1,64})\/browser\/start$/.exec(pathname);
    if (startMatch && req.method === "POST") {
      return sendJson(res, 200, { cdp: `/cdp/${startMatch[1]}` });
    }
    return sendJson(res, 200, {});
  });

  server.on("upgrade", (req, socket, head) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (!/^\/cdp\/[a-z0-9-]{1,64}$/.test(pathname)) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    fetch(`${cdpHttpUrl}/json/version`)
      .then((r) => r.json() as Promise<{ webSocketDebuggerUrl?: string }>)
      .then((ver) => {
        if (socket.destroyed || !ver.webSocketDebuggerUrl) { socket.destroy(); return; }
        const upstream = new WebSocket(ver.webSocketDebuggerUrl, { perMessageDeflate: false });
        upstream.once("error", () => { if (!socket.destroyed) socket.destroy(); });
        upstream.once("open", () => {
          if (socket.destroyed) { upstream.close(); return; }
          wss.handleUpgrade(req, socket, head, (ws) => {
            ws.on("message", (data, binary) => { if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary }); });
            upstream.on("message", (data, binary) => { if (ws.readyState === WebSocket.OPEN) ws.send(data, { binary }); });
            const close = () => { ws.close(); upstream.close(); };
            ws.once("close", close);
            ws.once("error", close);
            upstream.once("close", close);
            upstream.once("error", close);
          });
        });
      })
      .catch(() => { if (!socket.destroyed) socket.destroy(); });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    close: async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

async function startFakeOAuthSites() {
  const idpServer: Server = createServer((req, res) => {
    res.setHeader("set-cookie", "idp_secret=IDP_COOKIE_SECRET_777; HttpOnly; Path=/");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><meta charset="utf-8"><title>Fake IdP</title>
      <h1>Fake IdP Authorize</h1>
      <form><input name="account" value="IDP_FORM_SECRET_888" /></form>`);
  });
  idpServer.listen(0, "127.0.0.1");
  await once(idpServer, "listening");
  const idpPort = (idpServer.address() as AddressInfo).port;
  const idpOrigin = `http://127.0.0.1:${idpPort}`;

  const rpServer: Server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    res.setHeader("set-cookie", "rp_secret=RP_COOKIE_SECRET_666; HttpOnly; Path=/");
    if (pathname === "/login") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><meta charset="utf-8"><title>Fake RP Login</title>
        <form action="/signin">
          <input id="email" type="email" name="email" autocomplete="username" />
          <input id="pw" type="password" name="password" autocomplete="current-password" />
          <button type="submit">登录</button>
        </form>
        <button id="open-blank" type="button" onclick="window.__p1 = window.open('about:blank', 'oauth_p1', 'width=480,height=600');">Continue with Fake IdP</button>
        <button id="redirect-idp" type="button" onclick="window.__p1.location.href='${idpOrigin}/oauth/token/gho_PATH_SECRET_111/users/alice.secret@corp.test/authorize?login_hint=alice.secret@corp.test&state=STATE_SECRET_222';">Go IdP</button>
        <button id="callback-rp" type="button" onclick="window.__p1.location.href='/oauth/callback/eyJhbGciOiJIUzI1NiJ9.JWT_PAYLOAD_333.SIG?code=CODE_SECRET_444';">Callback</button>
        <button id="close-p1" type="button" onclick="window.__p1.close(); window.history.pushState({}, '', '/account/usr-445566/billing');">Close Popup</button>
        <button id="open-pa" type="button" onclick="window.__pa = window.open('${idpOrigin}/a', 'pa', 'width=400,height=400');">Open Popup A</button>
        <button id="open-pb" type="button" onclick="window.__pb = window.open('${idpOrigin}/b', 'pb', 'width=400,height=400');">Open Popup B</button>`);
      return;
    }
    if (pathname === "/federated") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><meta charset="utf-8"><title>Federated Only</title>
        <button type="button">Continue with Google</button>`);
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><meta charset="utf-8"><title>RP ${pathname}</title><main>${pathname}</main>`);
  });
  rpServer.listen(0, "127.0.0.1");
  await once(rpServer, "listening");
  const rpPort = (rpServer.address() as AddressInfo).port;
  const rpOrigin = `http://127.0.0.1:${rpPort}`;

  return {
    rpOrigin,
    idpOrigin,
    close: async () => {
      await new Promise<void>((resolve) => { rpServer.close(() => resolve()); rpServer.closeAllConnections(); });
      await new Promise<void>((resolve) => { idpServer.close(() => resolve()); idpServer.closeAllConnections(); });
    },
  };
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  vi.restoreAllMocks();
});

describe("URL path token and identity desensitization across observe + login", () => {
  it("redacts path tokens, UUIDs, secret prefixes, callback codes, emails, and user IDs while keeping static routes", () => {
    const cases: Array<[string, string]> = [
      [
        "https://app.example.test/oauth/callback/eyJhbGciOiJIUzI1NiJ9.payload123.sig456?code=secret#frag",
        "https://app.example.test/oauth/callback/[已省略]",
      ],
      [
        "https://idp.example.test/token/gho_SecretToken999/users/alice.secret@corp.test/billing",
        "https://idp.example.test/token/[已省略]/users/[已省略]/billing",
      ],
      [
        "https://app.example.test/users/alice%40corp.test/profile/jane_doe_99",
        "https://app.example.test/users/[已省略]/profile/[已省略]",
      ],
      [
        "https://app.example.test/account/usr-998877/invoices",
        "https://app.example.test/account/[已省略]/invoices",
      ],
      [
        "https://app.example.test/oauth/callback/550e8400-e29b-41d4-a716-446655440000",
        "https://app.example.test/oauth/callback/[已省略]",
      ],
      [
        "https://app.example.test/oauth/callback/9f8e7d6c5b",
        "https://app.example.test/oauth/callback/[已省略]",
      ],
      [
        "https://app.example.test/account/settings",
        "https://app.example.test/account/settings",
      ],
      [
        "https://app.example.test/oauth/callback/google",
        "https://app.example.test/oauth/callback/google",
      ],
    ];

    for (const [input, expected] of cases) {
      expect(sanitizeObservedUrl(input).sanitizedUrl).toBe(expected);
      expect(sanitizeLoginUrl(input)).toBe(expected);
    }
    expect(sanitizeUrlPathname("/magic-link/shortSecret")).toBe("/magic-link/[已省略]");
  });
});

describe("prepareLogin + inspectCurrentPage + buildHandoffText wired with read-only observation (mock CDP)", () => {
  it("surfaces desensitized native FedCM dialog in prepareLogin without reading secrets, auto-selecting, or calling models", async () => {
    const targetsByScreen = new Map<string, MockCdpTarget[]>([
      ["hob", [{ targetId: "t-fed", windowId: 1, url: "https://rp.example.test/login?hint=alice@corp.test" }]],
    ]);
    const fedcmEventsByTargetId = new Map<string, Record<string, unknown>>([
      [
        "t-fed",
        {
          dialogId: "dlg-fed-1",
          dialogType: "AccountChooser",
          title: "Sign in as Alice Secret",
          subtitle: "alice@corp.test",
          accounts: [
            {
              accountId: "sub-secret-999",
              name: "Alice Secret",
              email: "alice@corp.test",
              idpConfigUrl: "https://idp.example.test/fedcm.json?k=1",
              loginState: "SignIn",
            },
            {
              accountId: "sub-secret-888",
              name: "Bob Secret",
              email: "bob@corp.test",
              idpConfigUrl: "https://idp.example.test/fedcm.json",
            },
          ],
        },
      ],
    ]);

    const desktopd = await startMockCdpDesktopd({ targetsByScreen, fedcmEventsByTargetId });
    cleanups.push(() => desktopd.close());

    const hob = makeHob({}, { memory: "off" });
    cleanups.push(() => hob.close());
    enableDesktop(hob, desktopd.url, desktopd.token);
    const vault = attachVaultMock(hob, ["https://rp.example.test/"], { hasPasskey: true });
    cleanups.push(() => vault.restore());

    const streamSpy = vi.spyOn(hob.faux.provider, "streamSimple").mockImplementation(() => {
      throw new Error("login 工具内部不允许调用模型");
    });
    cleanups.push(() => streamSpy.mockRestore());

    // Mock Playwright page (federated-only page, no password inputs)
    const fakeMainFrame = {
      url: () => "https://rp.example.test/login",
      locator: () => ({ evaluateAll: async () => [] }),
      evaluate: async () => ({
        isEmptyBody: false,
        isLoading: false,
        hasLoginTrigger: false,
        hasFederatedTrigger: true,
        hasPasskeyTrigger: false,
        hasAltMethodTrigger: false,
        hasQrPrompt: false,
        hasDevicePrompt: false,
        hasVisibleError: false,
        readyState: "complete" as const,
        formPurpose: "unknown" as const,
      }),
    };
    const fakePage = {
      url: () => "https://rp.example.test/login",
      mainFrame: () => fakeMainFrame,
      frames: () => [fakeMainFrame],
      context: () => ({ pages: () => [fakePage] }),
    };
    const { DesktopToolSession } = await import("../src/desktop-tools.ts");
    const withPageSpy = vi.spyOn(DesktopToolSession.prototype, "withCurrentPage").mockImplementation(async (run) => run(fakePage as any));
    cleanups.push(() => withPageSpy.mockRestore());

    const prep = await prepareLogin(hob.runtime, "hob", "https://rp.example.test/login");
    expect(prep.kind).toBe("message");
    if (prep.kind !== "message") throw new Error("expected message handoff for FedCM");
    expect(prep.text).toContain("FedCM");
    expect(prep.text).toContain("可选账号数=2");
    expect(prep.text).toContain("https://idp.example.test");
    expect(prep.text).not.toContain("Alice Secret");
    expect(prep.text).not.toContain("alice@corp.test");
    expect(prep.text).not.toContain("sub-secret-999");
    expect(prep.text).not.toContain("Bob Secret");
    expect(prep.text).not.toContain("dlg-fed-1");
    expect(vault.getSecretReadCount()).toBe(0);
    expect(streamSpy).not.toHaveBeenCalled();
    for (const call of desktopd.recordedCdpMethods) {
      expect(READ_ONLY_CDP_ALLOWLIST.has(call.method)).toBe(true);
    }
  });

  it("stops on multiple unclear-purpose pages, Chrome 159 multi-window guard, and user takeover without guessing or filling", async () => {
    const targetsByScreen = new Map<string, MockCdpTarget[]>([
      [
        "hob",
        [
          { targetId: "t-a", windowId: 1, url: "https://docs.unrelated.test/users/secret-a@corp.test" },
          { targetId: "t-b", windowId: 2, url: "https://news.unrelated.test/token/SECRET_TOKEN_XYZ" },
        ],
      ],
    ]);
    const desktopd = await startMockCdpDesktopd({ targetsByScreen });
    cleanups.push(() => desktopd.close());

    const hob = makeHob({}, { memory: "off" });
    cleanups.push(() => hob.close());
    enableDesktop(hob, desktopd.url, desktopd.token);
    const vault = attachVaultMock(hob, ["https://rp.example.test/"]);
    cleanups.push(() => vault.restore());

    // 1. Multiple unclear-purpose pages -> stops with ambiguous handoff, zero unrelated URLs leaked, zero secret reads
    const unclear = await prepareLogin(hob.runtime, "hob", "https://rp.example.test/");
    expect(unclear.kind).toBe("message");
    if (unclear.kind !== "message") throw new Error("expected message");
    expect(unclear.text).toContain("歧义");
    expect(unclear.text).toContain("已停止猜测与填写");
    expect(unclear.text).not.toContain("docs.unrelated.test");
    expect(unclear.text).not.toContain("news.unrelated.test");
    expect(unclear.text).not.toContain("secret-a@corp.test");
    expect(unclear.text).not.toContain("SECRET_TOKEN_XYZ");
    expect(vault.getSecretReadCount()).toBe(0);

    // 2. User takeover -> immediately throws TAKEN before any CDP call
    desktopd.resetMethods();
    const viewer = "22222222-2222-4222-8222-222222222222";
    hob.runtime.desktopControl.connected(viewer, "hob");
    hob.runtime.desktopControl.take(viewer, "hob");
    await expect(prepareLogin(hob.runtime, "hob", "https://rp.example.test/")).rejects.toThrow("用户正在操作云桌面");
    expect(desktopd.recordedCdpMethods).toHaveLength(0);
    hob.runtime.desktopControl.release(viewer, "hob");
    hob.runtime.desktopControl.disconnected(viewer, "hob");

    // 3. clearLoginScreenCache clears screen observation tracker
    targetsByScreen.set("hob", [
      { targetId: "t1", windowId: 1, url: "https://rp.example.test/login" },
      { targetId: "t2", windowId: 2, openerId: "t1", url: "https://idp.example.test/authorize" },
    ]);
    const activePopup = await inspectCurrentPage(hob.runtime, "hob", { screenId: "hob" }, "https://rp.example.test/login");
    expect(activePopup.signals?.browserObservation?.phase).toBe("popup_active");

    clearLoginScreenCache(hob.runtime, "hob");
    targetsByScreen.set("hob", [
      { targetId: "t1", windowId: 1, url: "https://rp.example.test/dashboard" },
    ]);
    // Because cache was cleared, t2 closing is NOT reported as a stale return from before reset
    const { DesktopToolSession } = await import("../src/desktop-tools.ts");
    const fakeFrame = {
      url: () => "https://rp.example.test/dashboard",
      locator: () => ({ evaluateAll: async () => [] }),
      evaluate: async () => ({
        isEmptyBody: false, isLoading: false, hasLoginTrigger: false, hasFederatedTrigger: false,
        hasPasskeyTrigger: false, hasAltMethodTrigger: false, hasQrPrompt: false, hasDevicePrompt: false,
        hasVisibleError: false, readyState: "complete" as const, formPurpose: "unknown" as const,
      }),
    };
    const fakePage = {
      url: () => "https://rp.example.test/dashboard",
      mainFrame: () => fakeFrame,
      frames: () => [fakeFrame],
      context: () => ({ pages: () => [fakePage] }),
    };
    const spy = vi.spyOn(DesktopToolSession.prototype, "withCurrentPage").mockImplementation(async (run) => run(fakePage as any));
    cleanups.push(() => spy.mockRestore());

    const afterClear = await inspectCurrentPage(hob.runtime, "hob", { screenId: "hob" }, "https://rp.example.test/");
    expect(afterClear.signals?.browserObservation?.phase).toBe("on_origin");
    expect(afterClear.signals?.browserObservation?.returnConfirmation).toBeUndefined();
  });
});

describe.skipIf(!chromePath)("isolated real headless Chrome regression through prepareLogin & inspectCurrentPage", () => {
  it("wires delayed blank popup, correlated IdP popup, callback/close return, same-origin multi-page block, multi-popup block, uncorrelated privacy, and takeover end-to-end", async () => {
    const sites = await startFakeOAuthSites();
    cleanups.push(() => sites.close());

    const chrome = await launchIsolatedChrome();
    cleanups.push(() => chrome.close());

    const desktopd = await startRealChromeProxyDesktopd(chrome.cdpHttpUrl);
    cleanups.push(() => desktopd.close());

    const hob = makeHob({}, { memory: "off" });
    cleanups.push(() => hob.close());
    enableDesktop(hob, desktopd.url, desktopd.token);

    const rpHost = new URL(sites.rpOrigin).host;
    const vault = attachVaultMock(hob, [`${sites.rpOrigin}/`]);
    cleanups.push(() => vault.restore());

    // Pre-grant autoFor ("这个网站以后都允许") so ANY unintended guess/fill during popup/ambiguity would immediately leak/fill!
    saveLoginAuto(hob.home, {
      provider: "vault",
      itemId: vault.candidate.id,
      host: rpHost,
      username: vault.candidate.username,
    });

    const streamSpy = vi.spyOn(hob.faux.provider, "streamSimple").mockImplementation(() => {
      throw new Error("login 工具内部不允许调用模型");
    });
    cleanups.push(() => streamSpy.mockRestore());

    const driver = await chromium.connectOverCDP(chrome.cdpHttpUrl);
    cleanups.push(() => driver.close().catch(() => {}));
    const ctx = driver.contexts()[0]!;
    const rpPage = ctx.pages()[0] ?? await ctx.newPage();

    // 1. RP login page opens delayed blank OAuth popup -> prepareLogin must NOT auto-fill background password form!
    await rpPage.goto(`${sites.rpOrigin}/login`, { waitUntil: "domcontentloaded" });
    const [popup] = await Promise.all([
      ctx.waitForEvent("page"),
      rpPage.click("#open-blank"),
    ]);
    await popup.waitForLoadState("domcontentloaded").catch(() => {});

    const blankPrep = await prepareLogin(hob.runtime, "hob", sites.rpOrigin);
    expect(blankPrep.kind).toBe("message");
    if (blankPrep.kind !== "message") throw new Error("expected message");
    expect(blankPrep.text).toContain("about:blank");
    expect(await rpPage.inputValue("#pw")).toBe("");
    expect(vault.getSecretReadCount()).toBe(0);

    // 2. Popup redirects to fake IdP with sensitive path token, email in path, query state, cookie, and form value
    await Promise.all([
      popup.waitForURL(`${sites.idpOrigin}/oauth/token/**`),
      rpPage.click("#redirect-idp"),
    ]);
    await popup.waitForLoadState("domcontentloaded");

    const activePrep = await prepareLogin(hob.runtime, "hob", sites.rpOrigin);
    expect(activePrep.kind).toBe("message");
    if (activePrep.kind !== "message") throw new Error("expected message");
    expect(activePrep.text).toContain(`${sites.idpOrigin}/oauth/token/[已省略]/users/[已省略]/authorize`);
    for (const forbidden of [
      "gho_PATH_SECRET_111",
      "alice.secret@corp.test",
      "STATE_SECRET_222",
      "IDP_COOKIE_SECRET_777",
      "RP_COOKIE_SECRET_666",
      "IDP_FORM_SECRET_888",
      "VAULT_JOIN_SECRET_PASSWORD_999",
      desktopd.token,
    ]) {
      expect(activePrep.text).not.toContain(forbidden);
    }
    expect(await rpPage.inputValue("#pw")).toBe("");
    expect(vault.getSecretReadCount()).toBe(0);

    // 3. Popup redirects back to RP callback with path JWT & query code -> returned_to_origin, sessionVerified=false
    await Promise.all([
      popup.waitForURL(`${sites.rpOrigin}/oauth/callback/**`),
      rpPage.click("#callback-rp"),
    ]);
    await popup.waitForLoadState("domcontentloaded");

    const callbackPrep = await prepareLogin(hob.runtime, "hob", sites.rpOrigin);
    expect(callbackPrep.kind).toBe("message");
    if (callbackPrep.kind !== "message") throw new Error("expected message");
    expect(callbackPrep.text).toContain(`${sites.rpOrigin}/oauth/callback/[已省略]`);
    expect(callbackPrep.text).toContain("尚未证明登录成功");
    expect(callbackPrep.text).not.toContain("JWT_PAYLOAD_333");
    expect(callbackPrep.text).not.toContain("CODE_SECRET_444");
    expect(vault.getSecretReadCount()).toBe(0);

    // 4. Popup closes while RP moves to /account/usr-445566/billing -> returned_to_origin, path identity redacted, still unverified
    await Promise.all([
      popup.waitForEvent("close"),
      rpPage.click("#close-p1"),
    ]);

    const closedPrep = await prepareLogin(hob.runtime, "hob", sites.rpOrigin);
    expect(closedPrep.kind).toBe("message");
    if (closedPrep.kind !== "message") throw new Error("expected message");
    expect(closedPrep.text).toContain("关联登录弹窗已关闭");
    expect(closedPrep.text).toContain(`${sites.rpOrigin}/account/[已省略]/billing`);
    expect(closedPrep.text).toContain("尚未证明登录成功");
    expect(closedPrep.text).not.toContain("usr-445566");
    expect(vault.getSecretReadCount()).toBe(0);

    // 5. Same-origin 2 independent tabs -> prepareLogin stops with ambiguity, NEVER auto-fills even with autoFor granted!
    clearLoginScreenCache(hob.runtime, "hob");
    await rpPage.goto(`${sites.rpOrigin}/login`, { waitUntil: "domcontentloaded" });
    const secondRpTab = await ctx.newPage();
    await secondRpTab.goto(`${sites.rpOrigin}/settings`, { waitUntil: "domcontentloaded" });

    const sameOriginAmbig = await prepareLogin(hob.runtime, "hob", sites.rpOrigin);
    expect(sameOriginAmbig.kind).toBe("message");
    if (sameOriginAmbig.kind !== "message") throw new Error("expected message");
    expect(sameOriginAmbig.text).toContain("多窗口/多标签歧义");
    expect(sameOriginAmbig.text).toContain("已停止猜测与填写");
    expect(await rpPage.inputValue("#pw")).toBe("");
    expect(vault.getSecretReadCount()).toBe(0);
    await secondRpTab.close();

    // 6. Single origin opens TWO correlated popups -> prepareLogin stops with multiple_correlated_popups, zero fill!
    clearLoginScreenCache(hob.runtime, "hob");
    const [popupA] = await Promise.all([
      ctx.waitForEvent("page"),
      rpPage.click("#open-pa"),
    ]);
    await popupA.waitForLoadState("domcontentloaded").catch(() => {});
    const [popupB] = await Promise.all([
      ctx.waitForEvent("page"),
      rpPage.click("#open-pb"),
    ]);
    await popupB.waitForLoadState("domcontentloaded").catch(() => {});

    const multiPopupPrep = await prepareLogin(hob.runtime, "hob", sites.rpOrigin);
    expect(multiPopupPrep.kind).toBe("message");
    if (multiPopupPrep.kind !== "message") throw new Error("expected message");
    expect(multiPopupPrep.text).toContain("同时关联了 2 个弹窗");
    expect(multiPopupPrep.text).toContain("已停止猜测与填写");
    expect(await rpPage.inputValue("#pw")).toBe("");
    expect(vault.getSecretReadCount()).toBe(0);
    await popupA.close();
    await popupB.close();

    // 7. Federated-only RP tab + UNCORRELATED unrelated tab (no opener) -> uncorrelated URL/identity NEVER leaked!
    clearLoginScreenCache(hob.runtime, "hob");
    await rpPage.goto(`${sites.rpOrigin}/federated`, { waitUntil: "domcontentloaded" });
    const unrelatedTab = await ctx.newPage();
    await unrelatedTab.goto(
      `${sites.idpOrigin}/users/bob.private@corp.test/token/UNRELATED_SECRET_555`,
      { waitUntil: "domcontentloaded" },
    );

    const fedPrep = await prepareLogin(hob.runtime, "hob", sites.rpOrigin);
    expect(fedPrep.kind).toBe("message");
    if (fedPrep.kind !== "message") throw new Error("expected message");
    expect(fedPrep.text).toContain("第三方账号登录入口");
    expect(fedPrep.text).not.toContain(sites.idpOrigin);
    expect(fedPrep.text).not.toContain("bob.private@corp.test");
    expect(fedPrep.text).not.toContain("UNRELATED_SECRET_555");
    await unrelatedTab.close();

    // 8. Real Chrome + user takeover -> immediately stops with TAKEN, zero secret read
    const viewer = "33333333-3333-4333-8333-333333333333";
    hob.runtime.desktopControl.connected(viewer, "hob");
    hob.runtime.desktopControl.take(viewer, "hob");
    await expect(prepareLogin(hob.runtime, "hob", sites.rpOrigin)).rejects.toThrow("用户正在操作云桌面");
    hob.runtime.desktopControl.release(viewer, "hob");
    hob.runtime.desktopControl.disconnected(viewer, "hob");

    expect(streamSpy).not.toHaveBeenCalled();
  }, 60_000);
});
