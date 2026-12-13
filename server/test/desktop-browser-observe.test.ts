import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { chromium, type Page } from "playwright-core";
import { MULTI_SCREEN_CAPABILITIES } from "../src/desktop-screens.ts";
import {
  BrowserAuthTracker,
  DesktopToolSession,
  clearFilledSecrets,
  detectSafePlaywrightNativeHints,
  evaluateBrowserAuthObservation,
  formatBrowserAuthHint,
  observeScreenBrowserAuth,
  parseSanitizedFedCmDialogShown,
  probeBrowserTargetsOverRawCdp,
  rememberFilledSecret,
  resolveLoginPage,
  sanitizeObservedUrl,
  sanitizeRawTargets,
  shouldProbeBrowserAuthFromPlaywrightOutput,
} from "../src/desktop-tools.ts";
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
  type?: string;
  url: string;
  openerId?: string;
  browserContextId?: string;
  windowId?: number;
  omitWindow?: boolean;
}

async function startMockCdpDesktopd(options: {
  token?: string;
  targetsByScreen: Map<string, MockCdpTarget[]>;
  fedcmEventsByTargetId?: Map<string, Record<string, unknown>>;
  rogueFedCmEvent?: { sessionId: string; params: Record<string, unknown> };
  onCdpUpgrade?: (screenId: string) => void;
}) {
  const token = options.token ?? "obs-desktop-token-91a";
  const recordedCdpMethods: Array<{ screenId: string; method: string; sessionId?: string }> = [];
  let cdpUpgradeCount = 0;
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
    cdpUpgradeCount += 1;
    options.onCdpUpgrade?.(screenId);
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
                type: t.type ?? "page",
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
          if (!found || found.omitWindow) {
            ws.send(JSON.stringify({ id: msg.id, error: { code: -32000, message: "No window" } }));
          } else {
            ws.send(JSON.stringify({ id: msg.id, result: { windowId: found.windowId ?? 1 } }));
          }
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
          if (options.rogueFedCmEvent) {
            ws.send(JSON.stringify({
              method: "FedCm.dialogShown",
              sessionId: options.rogueFedCmEvent.sessionId,
              params: options.rogueFedCmEvent.params,
            }));
          }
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
    getUpgradeCount: () => cdpUpgradeCount,
    resetUpgrades: () => { cdpUpgradeCount = 0; recordedCdpMethods.length = 0; },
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

function enableDesktop(hob: TestHob, url: string, token: string) {
  hob.runtime.settings.setDesktop(hob.runtime.settings.get().revision, { url, enabled: true });
  writeSecret(hob.home, "desktop:token", token);
}

function makeFakePlaywrightPage(opts: {
  url: string;
  opener?: Page | null;
  frames?: string[];
  focus?: boolean;
  visible?: boolean;
}): Page {
  const mainFrame = { url: () => opts.url };
  const frames = [mainFrame, ...(opts.frames ?? []).map((u) => ({ url: () => u }))];
  return {
    url: () => opts.url,
    mainFrame: () => mainFrame,
    frames: () => frames,
    opener: async () => opts.opener ?? null,
    evaluate: async () => ({ focus: opts.focus ?? false, visible: opts.visible ?? true }),
  } as unknown as Page;
}

async function freePort(): Promise<number> {
  const srv = createNetServer();
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const port = (srv.address() as AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

async function launchIsolatedChrome(): Promise<{
  cdpHttpUrl: string;
  close: () => Promise<void>;
}> {
  const port = await freePort();
  const userDataDir = mkdtempSync(join(tmpdir(), "hob-obs-chrome-"));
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
        await Promise.race([
          once(proc, "exit"),
          new Promise((r) => setTimeout(r, 3_000)),
        ]);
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

async function startRealChromeProxyDesktopd(cdpHttpUrl: string, token = "real-chrome-token-77b") {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  let cdpUpgradeCount = 0;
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
    cdpUpgradeCount += 1;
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
    getUpgradeCount: () => cdpUpgradeCount,
    resetUpgradeCount: () => { cdpUpgradeCount = 0; },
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
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    res.setHeader("set-cookie", "idp_secret_session=COOKIE_SECRET_999; HttpOnly; Path=/");
    if (pathname === "/authorize") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Fake IdP Authorize</title></head><body>
        <h1>Fake Identity Provider</h1>
        <form><input name="account" value="SECRET_FORM_VALUE_888" /></form>
      </body></html>`);
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html><body>IdP Home</body></html>");
  });
  idpServer.listen(0, "127.0.0.1");
  await once(idpServer, "listening");
  const idpPort = (idpServer.address() as AddressInfo).port;
  const idpOrigin = `http://127.0.0.1:${idpPort}`;

  const rpServer: Server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    res.setHeader("set-cookie", "rp_secret_cookie=RP_COOKIE_777; HttpOnly; Path=/");
    if (pathname === "/login") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Fake RP Login</title></head><body>
        <h1>Sign in to Fake App</h1>
        <button id="open-blank" onclick="window.__oauthPopup = window.open('about:blank', 'oauth_popup', 'width=480,height=600');">Continue with Fake IdP</button>
        <button id="redirect-popup" onclick="window.__oauthPopup.location.href = '${idpOrigin}/authorize?client_id=demo&login_hint=alice.secret@example.test&state=STATE_SECRET_111';">Redirect Popup</button>
        <button id="callback-popup" onclick="window.__oauthPopup.location.href = '/oauth/callback?code=CODE_SECRET_222&state=STATE_SECRET_111';">Callback Popup</button>
        <button id="close-popup" onclick="window.__oauthPopup.close(); window.history.pushState({}, '', '/account');">Finish And Close</button>
      </body></html>`);
      return;
    }
    if (pathname === "/oauth/callback") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><head><title>OAuth Callback</title></head><body>Returning to app...</body></html>");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>Fake RP ${pathname}</title></head><body><main>${pathname}</main></body></html>`);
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
});

describe("desktop-browser-observe sanitization and privacy guarantees", () => {
  it("strips query params, hash fragments, credentials, and non-http payloads from observed URLs", () => {
    const oauth = sanitizeObservedUrl(
      "https://alice:topsecret@accounts.idp.test/o/oauth2/v2/auth?client_id=cid&login_hint=alice@example.test&code=CODE123#access_token=TOK456",
    );
    expect(oauth).toEqual({
      sanitizedUrl: "https://accounts.idp.test/o/oauth2/v2/auth",
      origin: "https://accounts.idp.test",
      host: "accounts.idp.test",
      port: "443",
      pathname: "/o/oauth2/v2/auth",
      isBlank: false,
      isErrorPage: false,
    });
    expect(JSON.stringify(oauth)).not.toContain("topsecret");
    expect(JSON.stringify(oauth)).not.toContain("alice@example.test");
    expect(JSON.stringify(oauth)).not.toContain("CODE123");
    expect(JSON.stringify(oauth)).not.toContain("TOK456");

    expect(sanitizeObservedUrl("")).toMatchObject({ sanitizedUrl: "about:blank", isBlank: true });
    expect(sanitizeObservedUrl("about:blank#frag")).toMatchObject({ sanitizedUrl: "about:blank", isBlank: true });
    expect(sanitizeObservedUrl("chrome-error://chromewebdata/?q=1")).toMatchObject({
      sanitizedUrl: "chrome-error://chromewebdata/",
      isErrorPage: true,
    });
    expect(sanitizeObservedUrl("data:text/html,<script>secret</script>").sanitizedUrl).toBe("data:");
    expect(sanitizeObservedUrl("blob:https://app.example.test/secret-uuid").sanitizedUrl).toBe("blob:");
  });

  it("parses FedCm.dialogShown without reading or returning accountId, name, email, title, subtitle, or query strings", () => {
    expect(parseSanitizedFedCmDialogShown(null, { targetId: "t1", sanitizedUrl: "https://app.example.test/login" })).toBeUndefined();
    expect(parseSanitizedFedCmDialogShown({ dialogId: "0", dialogType: "Unknown" }, { targetId: "t1", sanitizedUrl: "https://app.example.test/login" })).toBeUndefined();

    const sanitized = parseSanitizedFedCmDialogShown(
      {
        dialogId: "dlg-42",
        dialogType: "AccountChooser",
        title: "Sign in to App as Alice Secret (alice.secret@corp.test)",
        subtitle: "Continue as Alice Secret",
        accounts: [
          {
            accountId: "sub-secret-001",
            name: "Alice Secret",
            givenName: "Alice",
            email: "alice.secret@corp.test",
            picture: "https://idp.example.test/pic?token=PIC_TOK",
            idpConfigUrl: "https://idp.example.test/fedcm.json?secret=CFG_SECRET",
            idpLoginUrl: "https://idp.example.test/login?hint=alice.secret@corp.test",
            loginState: "SignIn",
          },
          {
            accountId: "sub-secret-002",
            name: "Bob Private",
            email: "bob.private@corp.test",
            idpConfigUrl: "https://idp.example.test/fedcm.json",
            loginState: "SignUp",
          },
        ],
      },
      {
        targetId: "t-origin",
        windowId: 7,
        origin: "https://app.example.test",
        sanitizedUrl: "https://app.example.test/login",
      },
    );

    expect(sanitized).toEqual({
      dialogType: "AccountChooser",
      targetId: "t-origin",
      windowId: 7,
      origin: "https://app.example.test",
      sanitizedUrl: "https://app.example.test/login",
      accountCount: 2,
      hasMultipleAccounts: true,
      idpOrigins: ["https://idp.example.test"],
      loginStates: ["SignIn", "SignUp"],
    });

    const dump = JSON.stringify(sanitized);
    for (const forbidden of [
      "dlg-42",
      "sub-secret-001",
      "sub-secret-002",
      "Alice Secret",
      "Bob Private",
      "alice.secret@corp.test",
      "bob.private@corp.test",
      "PIC_TOK",
      "CFG_SECRET",
      "Continue as",
    ]) {
      expect(dump).not.toContain(forbidden);
    }
  });
});

describe("desktop-browser-observe state machine, correlation proof, and negative controls", () => {
  it("tracks delayed blank popup -> stalled -> active OAuth popup -> COOP continuity -> return to origin (never claiming login success)", () => {
    const tracker = new BrowserAuthTracker();
    const base = 1_700_000_000_000;

    // 1. Origin steady state
    const s1 = evaluateBrowserAuthObservation(
      sanitizeRawTargets([{ targetId: "t1", windowId: 1, browserContextId: "ctx1", url: "https://app.example.test/login?ref=nav" }]),
      { screenId: "hob", originSite: "app.example.test", tracker, now: base },
    );
    expect(s1.phase).toBe("on_origin");
    expect(s1.originTarget?.sanitizedUrl).toBe("https://app.example.test/login");

    // 2. Delayed blank popup opened by t1 (t=0)
    const s2 = evaluateBrowserAuthObservation(
      sanitizeRawTargets([
        { targetId: "t1", windowId: 1, browserContextId: "ctx1", url: "https://app.example.test/login" },
        { targetId: "t2", windowId: 2, browserContextId: "ctx1", openerId: "t1", url: "about:blank" },
      ]),
      { screenId: "hob", originSite: "app.example.test", tracker, now: base + 500, blankStallMs: 5_000 },
    );
    expect(s2.phase).toBe("popup_blank_loading");
    expect(s2.correlatedPopup?.targetId).toBe("t2");
    expect(s2.correlatedPopup?.correlationProof).toBe("opener");

    // 3. Still blank past stall threshold (t=6s)
    const s3 = evaluateBrowserAuthObservation(
      sanitizeRawTargets([
        { targetId: "t1", windowId: 1, browserContextId: "ctx1", url: "https://app.example.test/login" },
        { targetId: "t2", windowId: 2, browserContextId: "ctx1", openerId: "t1", url: "about:blank" },
      ]),
      { screenId: "hob", originSite: "app.example.test", tracker, now: base + 6_500, blankStallMs: 5_000 },
    );
    expect(s3.phase).toBe("popup_blank_stalled");
    expect(s3.correlatedPopup?.blankDurationMs).toBe(6_000);

    // 4. Popup redirects to IdP (even if IdP sets COOP and clears openerId on same targetId t2)
    const s4 = evaluateBrowserAuthObservation(
      sanitizeRawTargets([
        { targetId: "t1", windowId: 1, browserContextId: "ctx1", url: "https://app.example.test/login" },
        { targetId: "t2", windowId: 2, browserContextId: "ctx1", url: "https://idp.example.test/oauth/authorize?login_hint=user@example.test&state=s1" },
        { targetId: "t9", windowId: 3, browserContextId: "ctx1", url: "https://unrelated.example.test/" },
      ]),
      { screenId: "hob", originSite: "app.example.test", tracker, now: base + 7_000 },
    );
    expect(s4.phase).toBe("popup_active");
    expect(s4.correlatedPopup?.targetId).toBe("t2");
    expect(s4.correlatedPopup?.sanitizedUrl).toBe("https://idp.example.test/oauth/authorize");
    expect(s4.uncorrelatedTargetCount).toBe(1);
    expect(s4.summaryText).not.toContain("user@example.test");
    expect(s4.summaryText).not.toContain("unrelated.example.test");

    // 5. Popup navigates back to origin callback (query code stripped, sessionVerified=false)
    const s5 = evaluateBrowserAuthObservation(
      sanitizeRawTargets([
        { targetId: "t1", windowId: 1, browserContextId: "ctx1", url: "https://app.example.test/login" },
        { targetId: "t2", windowId: 2, browserContextId: "ctx1", openerId: "t1", url: "https://app.example.test/oauth/callback?code=SECRET_CODE" },
      ]),
      { screenId: "hob", originSite: "app.example.test", tracker, now: base + 9_000 },
    );
    expect(s5.phase).toBe("returned_to_origin");
    expect(s5.returnConfirmation).toEqual({
      signal: "popup_navigated_to_origin",
      originSanitizedUrl: "https://app.example.test/login",
      returnSanitizedUrl: "https://app.example.test/oauth/callback",
      sessionVerified: false,
    });
    expect(s5.summaryText).toContain("尚未证明登录成功");
    expect(s5.summaryText).not.toContain("SECRET_CODE");

    // 6. Popup closes while origin stays alive on /dashboard
    const s6 = evaluateBrowserAuthObservation(
      sanitizeRawTargets([
        { targetId: "t1", windowId: 1, browserContextId: "ctx1", url: "https://app.example.test/dashboard?tab=billing" },
      ]),
      { screenId: "hob", originSite: "app.example.test", tracker, now: base + 10_000 },
    );
    expect(s6.phase).toBe("returned_to_origin");
    expect(s6.returnConfirmation).toEqual({
      signal: "popup_closed_origin_alive",
      originSanitizedUrl: "https://app.example.test/dashboard",
      sessionVerified: false,
    });

    // 7. Subsequent steady-state check does not loop return signal
    const s7 = evaluateBrowserAuthObservation(
      sanitizeRawTargets([
        { targetId: "t1", windowId: 1, browserContextId: "ctx1", url: "https://app.example.test/dashboard" },
      ]),
      { screenId: "hob", originSite: "app.example.test", tracker, now: base + 11_000 },
    );
    expect(s7.phase).toBe("on_origin");
  });

  it("tracks same-tab OAuth redirect and return to origin", () => {
    const tracker = new BrowserAuthTracker();
    const s1 = evaluateBrowserAuthObservation(
      sanitizeRawTargets([{ targetId: "t1", windowId: 1, url: "https://app.example.test/login" }]),
      { screenId: "hob", originSite: "app.example.test", tracker },
    );
    expect(s1.phase).toBe("on_origin");

    const s2 = evaluateBrowserAuthObservation(
      sanitizeRawTargets([{ targetId: "t1", windowId: 1, url: "https://idp.example.test/authorize?state=xyz" }]),
      { screenId: "hob", originSite: "app.example.test", tracker },
    );
    expect(s2.phase).toBe("redirecting_same_tab");
    expect(s2.originTarget?.sanitizedUrl).toBe("https://idp.example.test/authorize");

    const s3 = evaluateBrowserAuthObservation(
      sanitizeRawTargets([{ targetId: "t1", windowId: 1, url: "https://app.example.test/home?code=secret" }]),
      { screenId: "hob", originSite: "app.example.test", tracker },
    );
    expect(s3.phase).toBe("returned_to_origin");
    expect(s3.returnConfirmation?.signal).toBe("same_target_returned");
    expect(s3.returnConfirmation?.sessionVerified).toBe(false);
  });

  it("negative controls: rejects uncorrelated windows, cross-context popups, unrelated FedCM, and multi-window ambiguity", () => {
    // 1. Uncorrelated external IdP tab (no openerId) is NOT correlated
    const uncorrelated = evaluateBrowserAuthObservation(
      sanitizeRawTargets([
        { targetId: "t1", windowId: 1, browserContextId: "ctx1", url: "https://app.example.test/login" },
        { targetId: "t2", windowId: 2, browserContextId: "ctx1", url: "https://idp.example.test/authorize" },
      ]),
      { screenId: "hob", originSite: "app.example.test" },
    );
    expect(uncorrelated.phase).toBe("on_origin");
    expect(uncorrelated.correlatedPopup).toBeUndefined();
    expect(uncorrelated.uncorrelatedTargetCount).toBe(1);

    // 2. Different browserContextId never correlates even if openerId matches
    const crossCtx = evaluateBrowserAuthObservation(
      sanitizeRawTargets([
        { targetId: "t1", windowId: 1, browserContextId: "ctx-A", url: "https://app.example.test/login" },
        { targetId: "t2", windowId: 2, browserContextId: "ctx-B", openerId: "t1", url: "https://idp.example.test/authorize" },
      ]),
      { screenId: "hob", originSite: "app.example.test" },
    );
    expect(crossCtx.phase).toBe("on_origin");
    expect(crossCtx.correlatedPopup).toBeUndefined();

    // 3. FedCM from an unrelated tab is dropped (never misattributed to origin)
    const wrongFedCm = evaluateBrowserAuthObservation(
      sanitizeRawTargets([
        { targetId: "t1", windowId: 1, url: "https://app.example.test/login" },
        { targetId: "t9", windowId: 1, url: "https://other.example.test/login" },
      ]),
      {
        screenId: "hob",
        originSite: "app.example.test",
        fedcm: {
          dialogType: "AccountChooser",
          targetId: "t9",
          windowId: 1,
          origin: "https://other.example.test",
          sanitizedUrl: "https://other.example.test/login",
          accountCount: 1,
          hasMultipleAccounts: false,
          idpOrigins: ["https://idp.example.test"],
          loginStates: ["SignIn"],
        },
        fedcmProbe: { status: "detected" },
      },
    );
    expect(wrongFedCm.phase).toBe("on_origin");
    expect(wrongFedCm.fedcm).toBeUndefined();

    // 4. Multiple independent origin tabs -> ambiguous
    const multiOrigin = evaluateBrowserAuthObservation(
      sanitizeRawTargets([
        { targetId: "t1", windowId: 1, url: "https://app.example.test/login" },
        { targetId: "t2", windowId: 2, url: "https://app.example.test/settings" },
      ]),
      { screenId: "hob", originSite: "app.example.test" },
    );
    expect(multiOrigin.phase).toBe("ambiguous");
    expect(multiOrigin.ambiguity).toEqual({
      reason: "multiple_origin_targets",
      candidateCount: 2,
      distinctWindowCount: 2,
    });

    // 5. Multiple opener-correlated popups from same origin -> ambiguous
    const multiPopup = evaluateBrowserAuthObservation(
      sanitizeRawTargets([
        { targetId: "t1", windowId: 1, url: "https://app.example.test/login" },
        { targetId: "t2", windowId: 2, openerId: "t1", url: "https://idp.example.test/a" },
        { targetId: "t3", windowId: 3, openerId: "t1", url: "https://idp.example.test/b" },
      ]),
      { screenId: "hob", originSite: "app.example.test" },
    );
    expect(multiPopup.phase).toBe("ambiguous");
    expect(multiPopup.ambiguity).toEqual({
      reason: "multiple_correlated_popups",
      candidateCount: 2,
      distinctWindowCount: 2,
    });

    // 6. Unrelated tab closing does NOT trigger returned_to_origin
    const tracker = new BrowserAuthTracker();
    evaluateBrowserAuthObservation(
      sanitizeRawTargets([
        { targetId: "t1", windowId: 1, url: "https://app.example.test/login" },
        { targetId: "t9", windowId: 2, url: "https://unrelated.example.test/" },
      ]),
      { screenId: "hob", originSite: "app.example.test", tracker },
    );
    const afterUnrelatedClosed = evaluateBrowserAuthObservation(
      sanitizeRawTargets([{ targetId: "t1", windowId: 1, url: "https://app.example.test/login" }]),
      { screenId: "hob", originSite: "app.example.test", tracker },
    );
    expect(afterUnrelatedClosed.phase).toBe("on_origin");
    expect(afterUnrelatedClosed.returnConfirmation).toBeUndefined();
  });
});

describe("raw CDP probe safety, FedCM binding, crash guard, and on-demand BrowserRelay integration", () => {
  it("enforces strict read-only CDP allowlist, binds FedCM to exact target, ignores rogue sessions, and guards Chrome 159 multi-window crash", async () => {
    const targetsByScreen = new Map<string, MockCdpTarget[]>([
      [
        "hob",
        [
          { targetId: "t-origin", windowId: 1, url: "https://app.example.test/login?next=/bills" },
          { targetId: "t-other", windowId: 1, url: "https://other.example.test/login" },
        ],
      ],
    ]);
    const fedcmEventsByTargetId = new Map<string, Record<string, unknown>>([
      [
        "t-origin",
        {
          dialogId: "dlg-origin",
          dialogType: "AccountChooser",
          title: "Sign in as Secret Name",
          subtitle: "secret@example.test",
          accounts: [
            {
              accountId: "acc-secret-1",
              name: "Secret Name",
              email: "secret@example.test",
              idpConfigUrl: "https://idp.example.test/fedcm.json?k=1",
              loginState: "SignIn",
            },
          ],
        },
      ],
      [
        "t-other",
        {
          dialogId: "dlg-other",
          dialogType: "Error",
          title: "Other Tab Error",
          accounts: [],
        },
      ],
    ]);

    const desktopd = await startMockCdpDesktopd({
      targetsByScreen,
      fedcmEventsByTargetId,
      rogueFedCmEvent: {
        sessionId: "sid-unmapped-rogue",
        params: { dialogId: "dlg-rogue", dialogType: "Error", title: "Rogue", accounts: [] },
      },
    });
    cleanups.push(() => desktopd.close());

    const hob = makeHob({}, { memory: "off" });
    cleanups.push(() => hob.close());
    enableDesktop(hob, desktopd.url, desktopd.token);

    // 1. Default probeFedCm=false: ZERO FedCm.enable calls
    const noFedCm = await observeScreenBrowserAuth(hob.runtime, "hob", "hob", { originSite: "app.example.test" });
    expect(noFedCm.phase).toBe("on_origin");
    expect(noFedCm.fedcmProbe).toEqual({ status: "not_requested" });
    expect(desktopd.recordedCdpMethods.some((m) => m.method === "FedCm.enable")).toBe(false);
    for (const call of desktopd.recordedCdpMethods) {
      expect(READ_ONLY_CDP_ALLOWLIST.has(call.method), `unexpected CDP method: ${call.method}`).toBe(true);
    }

    // 2. On-demand probeFedCm=true: attaches ONLY to bound t-origin (never t-other), ignores rogue session, strips all PII
    desktopd.resetUpgrades();
    const withFedCm = await observeScreenBrowserAuth(hob.runtime, "hob", "hob", {
      originSite: "app.example.test",
      probeFedCm: true,
    });
    expect(withFedCm.phase).toBe("fedcm_dialog");
    expect(withFedCm.fedcm).toEqual({
      dialogType: "AccountChooser",
      targetId: "t-origin",
      windowId: 1,
      origin: "https://app.example.test",
      sanitizedUrl: "https://app.example.test/login",
      accountCount: 1,
      hasMultipleAccounts: false,
      idpOrigins: ["https://idp.example.test"],
      loginStates: ["SignIn"],
    });
    expect(desktopd.recordedCdpMethods.filter((m) => m.method === "Target.attachToTarget")).toHaveLength(1);
    expect(desktopd.recordedCdpMethods.filter((m) => m.method === "FedCm.enable")).toHaveLength(1);
    for (const call of desktopd.recordedCdpMethods) {
      expect(READ_ONLY_CDP_ALLOWLIST.has(call.method)).toBe(true);
    }
    const serialized = JSON.stringify(withFedCm);
    expect(serialized).not.toContain("Secret Name");
    expect(serialized).not.toContain("secret@example.test");
    expect(serialized).not.toContain("acc-secret-1");
    expect(serialized).not.toContain("next=/bills");

    // 3. Chrome 159 multi-window crash guard: second window without openerId -> skips FedCm.enable completely
    targetsByScreen.set("hob", [
      { targetId: "t-origin", windowId: 1, url: "https://app.example.test/login" },
      { targetId: "t-idp-win", windowId: 2, url: "https://idp.example.test/login" },
    ]);
    desktopd.resetUpgrades();
    const guarded = await observeScreenBrowserAuth(hob.runtime, "hob", "hob", {
      originSite: "app.example.test",
      probeFedCm: true,
    });
    expect(guarded.fedcmProbe).toEqual({ status: "skipped", reason: "multi_window_popup_guard" });
    expect(guarded.phase).toBe("on_origin");
    expect(guarded.correlatedPopup).toBeUndefined();
    expect(desktopd.recordedCdpMethods.some((m) => m.method === "FedCm.enable")).toBe(false);
    expect(desktopd.recordedCdpMethods.some((m) => m.method === "Target.attachToTarget")).toBe(false);
  });

  it("enforces user takeover, screen ownership, screen switch isolation, and tracker cleanup", async () => {
    const targetsByScreen = new Map<string, MockCdpTarget[]>([
      [
        "hob",
        [
          { targetId: "t-a1", windowId: 1, url: "https://app-a.example.test/login" },
          { targetId: "t-a2", windowId: 2, openerId: "t-a1", url: "https://idp.example.test/auth" },
        ],
      ],
      [
        "s-second",
        [
          { targetId: "t-b1", windowId: 1, url: "https://app-b.example.test/login" },
        ],
      ],
    ]);
    const desktopd = await startMockCdpDesktopd({ targetsByScreen });
    cleanups.push(() => desktopd.close());

    const hob = makeHob({}, { memory: "off" });
    cleanups.push(() => hob.close());
    enableDesktop(hob, desktopd.url, desktopd.token);
    await hob.runtime.desktopScreens.refreshHealth();
    const secondMeta = await hob.runtime.desktopScreens.createScreen({
      assistantId: "hob",
      kind: "named",
      name: "二号屏",
      loginIsolation: "isolated",
    });
    targetsByScreen.set(secondMeta.id, [
      { targetId: "t-b1", windowId: 1, url: "https://app-b.example.test/login" },
    ]);
    const otherAssistant = hob.runtime.store.assistant("hob")!;
    hob.runtime.store.saveAssistant({ ...otherAssistant, id: "other", name: "其他助手", primary: false, pinned: false });

    // Cross-assistant screen observation is rejected
    await expect(
      observeScreenBrowserAuth(hob.runtime, "other", secondMeta.id, { originSite: "app-b.example.test" }),
    ).rejects.toThrow("不属于当前助手");

    // User takeover blocks observation
    const viewerClient = "11111111-1111-4111-8111-111111111111";
    hob.runtime.desktopControl.connected(viewerClient, "hob");
    hob.runtime.desktopControl.take(viewerClient, "hob");
    await expect(
      observeScreenBrowserAuth(hob.runtime, "hob", "hob", { originSite: "app-a.example.test" }),
    ).rejects.toThrow("用户正在操作云桌面");
    hob.runtime.desktopControl.release(viewerClient, "hob");
    hob.runtime.desktopControl.disconnected(viewerClient, "hob");

    // Session switchScreen clears authTracker so Screen A popup never leaks into Screen B
    const session = new DesktopToolSession(hob.runtime, "hob");
    cleanups.push(() => session.dispose());
    const obsA = await session.observeBrowserAuth({ originSite: "app-a.example.test" });
    expect(obsA.phase).toBe("popup_active");

    await session.switchScreen(secondMeta.id);
    const obsB = await session.observeBrowserAuth({ originSite: "app-b.example.test" });
    expect(obsB.screenId).toBe(secondMeta.id);
    expect(obsB.phase).toBe("on_origin");
    expect(obsB.correlatedPopup).toBeUndefined();

    // clearFilledSecrets clears persistent runtime screen trackers
    await observeScreenBrowserAuth(hob.runtime, "hob", "hob", { originSite: "app-a.example.test", trackerKey: "login-flow" });
    clearFilledSecrets(hob.runtime, "hob");
    targetsByScreen.set("hob", [{ targetId: "t-a1", windowId: 1, url: "https://app-a.example.test/dashboard" }]);
    const afterClear = await observeScreenBrowserAuth(hob.runtime, "hob", "hob", { originSite: "app-a.example.test", trackerKey: "login-flow" });
    expect(afterClear.phase).toBe("on_origin");
    expect(afterClear.returnConfirmation).toBeUndefined();
  });

  it("BrowserRelay triggers ZERO CDP probes on normal commands, and probes on-demand for auth/popup/return with redaction and dedup", async () => {
    const targetsByScreen = new Map<string, MockCdpTarget[]>([
      [
        "hob",
        [
          { targetId: "t1", windowId: 1, url: "https://app.example.test/login" },
        ],
      ],
    ]);
    const desktopd = await startMockCdpDesktopd({ targetsByScreen });
    cleanups.push(() => desktopd.close());

    const hob = makeHob({}, { memory: "off" });
    cleanups.push(() => hob.close());
    enableDesktop(hob, desktopd.url, desktopd.token);
    rememberFilledSecret(hob.runtime, "hob", "SuperSecretPass#42");

    const session = new DesktopToolSession(hob.runtime, "hob");
    cleanups.push(() => session.dispose());
    const cliEnv = await session.preparePlaywrightCli();
    const relayHttpUrl = cliEnv.PLAYWRIGHT_MCP_CDP_ENDPOINT.replace(/^ws:/, "http:");
    const authHeader = cliEnv.PLAYWRIGHT_MCP_CDP_HEADERS.slice("Authorization: ".length);

    // Connect a persistent client WS (mimicking playwright-cli daemon holding relay socket open)
    const daemonWs = new WebSocket(cliEnv.PLAYWRIGHT_MCP_CDP_ENDPOINT, {
      headers: { Authorization: authHeader },
      perMessageDeflate: false,
    });
    await once(daemonWs, "open");
    cleanups.push(() => { daemonWs.close(); });

    const postRelay = async (stdout: string) => {
      const res = await fetch(relayHttpUrl, {
        method: "POST",
        headers: { Authorization: authHeader, "content-type": "application/json" },
        body: JSON.stringify({ texts: [stdout] }),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { texts: string[] }).texts[0]!;
    };

    // 1. Ordinary non-auth browsing command -> ZERO extra CDP probe, ZERO added hint, secret redacted
    desktopd.resetUpgrades();
    const normalOut = await postRelay("### Page\n- Page URL: https://docs.example.test/guide\n- Secret: SuperSecretPass#42");
    expect(desktopd.getUpgradeCount()).toBe(0);
    expect(normalOut).toBe("### Page\n- Page URL: https://docs.example.test/guide\n- Secret: ••••");

    // 2. Pure-text safe native hint (showOpenFilePicker) -> ZERO CDP probe, no HTTP auth / desktop_browser_ui noise
    desktopd.resetUpgrades();
    const fsaOut = await postRelay("AbortError: Failed to execute 'showOpenFilePicker': Intercepted by Page.setInterceptFileChooserDialog().");
    expect(desktopd.getUpgradeCount()).toBe(0);
    expect(fsaOut).toContain("[Hob 浏览器状态观察]");
    expect(fsaOut).toContain("showOpenFilePicker");
    expect(fsaOut).not.toContain("desktop_browser_ui");
    expect(detectSafePlaywrightNativeHints("ERR_INVALID_AUTH_CREDENTIALS")).toEqual([]);

    // 3. Auth page opens correlated OAuth popup -> on-demand probe fires and appends sanitized popup hint
    targetsByScreen.set("hob", [
      { targetId: "t1", windowId: 1, url: "https://app.example.test/login" },
      { targetId: "t2", windowId: 2, openerId: "t1", url: "https://idp.example.test/oauth?login_hint=hidden@example.test&state=xyz" },
    ]);
    desktopd.resetUpgrades();
    const popupOut = await postRelay("### Page\n- Page URL: https://app.example.test/login\nClicked 'Continue with IdP'");
    expect(desktopd.getUpgradeCount()).toBe(1);
    expect(popupOut).toContain("[Hob 浏览器状态观察]");
    expect(popupOut).toContain("https://idp.example.test/oauth");
    expect(popupOut).not.toContain("hidden@example.test");
    expect(popupOut).not.toContain("state=xyz");
    expect(popupOut).not.toContain(desktopd.token);

    // 4. Consecutive identical state is deduplicated (no noisy repeat)
    const popupOutRepeat = await postRelay("### Page\n- Page URL: https://app.example.test/login");
    expect(popupOutRepeat).not.toContain("[Hob 浏览器状态观察]");

    // 5. Popup closes while origin moves to /dashboard (non-auth URL!) -> active transition still detects return-to-origin!
    targetsByScreen.set("hob", [
      { targetId: "t1", windowId: 1, url: "https://app.example.test/dashboard?session=SECRET_QS" },
    ]);
    desktopd.resetUpgrades();
    const returnedOut = await postRelay("### Page\n- Page URL: https://app.example.test/dashboard");
    expect(desktopd.getUpgradeCount()).toBe(1);
    expect(returnedOut).toContain("[Hob 浏览器状态观察]");
    expect(returnedOut).toContain("关联登录弹窗已关闭");
    expect(returnedOut).toContain("尚未证明登录成功");
    expect(returnedOut).not.toContain("SECRET_QS");

    // 6. After return settled, next ordinary command returns to ZERO CDP probes!
    desktopd.resetUpgrades();
    const afterSettled = await postRelay("### Page\n- Page URL: https://app.example.test/dashboard/invoices");
    expect(desktopd.getUpgradeCount()).toBe(0);
    expect(afterSettled).toBe("### Page\n- Page URL: https://app.example.test/dashboard/invoices");

    // 7. Same-tab redirect & return via BrowserRelay (app -> idp -> app)
    targetsByScreen.set("hob", [{ targetId: "t1", windowId: 1, url: "https://app.example.test/login" }]);
    await postRelay("### Page\n- Page URL: https://app.example.test/login");
    targetsByScreen.set("hob", [{ targetId: "t1", windowId: 1, url: "https://idp.example.test/authorize?state=s99" }]);
    const sameTabOut = await postRelay("### Page\n- Page URL: https://idp.example.test/authorize");
    expect(sameTabOut).toContain("[Hob 浏览器状态观察]");
    expect(sameTabOut).toContain("原页面已同页跳转至 https://idp.example.test/authorize");
    expect(sameTabOut).not.toContain("state=s99");
    targetsByScreen.set("hob", [{ targetId: "t1", windowId: 1, url: "https://app.example.test/account?code=c88" }]);
    const sameTabBack = await postRelay("### Page\n- Page URL: https://app.example.test/account");
    expect(sameTabBack).toContain("[Hob 浏览器状态观察]");
    expect(sameTabBack).toContain("原页面已从外部登录页回跳到原站");
    expect(sameTabBack).toContain("尚未证明登录成功");
    expect(sameTabBack).not.toContain("code=c88");
  });

  it("shouldProbeBrowserAuthFromPlaywrightOutput ignores ordinary pages and triggers on blank/multi-tab/auth signals", () => {
    expect(shouldProbeBrowserAuthFromPlaywrightOutput("### Page\n- Page URL: https://example.test/docs")).toEqual({
      probeTargets: false,
      probeFedCm: false,
    });
    expect(shouldProbeBrowserAuthFromPlaywrightOutput("### Page\n- Page URL: about:blank")).toMatchObject({
      probeTargets: true,
      probeFedCm: false,
      reason: "blank_page",
    });
    expect(shouldProbeBrowserAuthFromPlaywrightOutput("### Open tabs\n- 0: (current) [RP](https://a.test)\n- 1: [IdP](https://b.test)")).toMatchObject({
      probeTargets: true,
      probeFedCm: false,
      reason: "multi_tab",
    });
    expect(shouldProbeBrowserAuthFromPlaywrightOutput("### Page\n- Page URL: https://app.example.test/login")).toMatchObject({
      probeTargets: true,
      probeFedCm: true,
      hintSite: "https://app.example.test",
      reason: "auth_page_url",
    });

    // formatBrowserAuthHint returns undefined for quiet on_origin steady state
    const quiet = evaluateBrowserAuthObservation(
      sanitizeRawTargets([{ targetId: "t1", windowId: 1, url: "https://app.example.test/login" }]),
      { screenId: "hob", originSite: "app.example.test" },
    );
    expect(formatBrowserAuthHint(quiet)).toBeUndefined();
  });
});

describe("resolveLoginPage Playwright-level opener correlation and ambiguity protection", () => {
  it("disambiguates competing IdP popups via real opener proof and rejects unproved or ambiguous windows", async () => {
    const origin = makeFakePlaywrightPage({ url: "https://app.example.test/login", focus: true });
    const unrelatedIdp = makeFakePlaywrightPage({ url: "https://idp.example.test/auth", opener: null, focus: true });
    const correlatedIdp = makeFakePlaywrightPage({ url: "https://idp.example.test/auth", opener: origin, focus: false });

    // Proves correlatedIdp over focused unrelatedIdp
    const picked = await resolveLoginPage([origin, unrelatedIdp, correlatedIdp], {
      site: "idp.example.test",
      originSite: "app.example.test",
    });
    expect(picked).toEqual({
      status: "matched",
      page: correlatedIdp,
      matchKind: "correlated_popup",
      correlationProof: "opener",
    });

    // Negative control: only unrelated IdP open -> refuses cross-window bind
    const refused = await resolveLoginPage([origin, unrelatedIdp], {
      site: "idp.example.test",
      originSite: "app.example.test",
    });
    expect(refused).toEqual({ status: "none", reason: "no_matching_page" });

    // Negative control: two unrelated IdP windows -> ambiguous
    const unrelatedIdp2 = makeFakePlaywrightPage({ url: "https://idp.example.test/auth", opener: null });
    const ambigSite = await resolveLoginPage([origin, unrelatedIdp, unrelatedIdp2], {
      site: "idp.example.test",
      originSite: "app.example.test",
    });
    expect(ambigSite).toEqual({ status: "ambiguous", reason: "multiple_site_matches", candidateCount: 2 });

    // Negative control: two independent origin windows -> ambiguous
    const origin2 = makeFakePlaywrightPage({ url: "https://app.example.test/billing" });
    const ambigOrigin = await resolveLoginPage([origin, origin2], {
      site: "app.example.test",
    });
    expect(ambigOrigin).toEqual({ status: "ambiguous", reason: "multiple_origin_pages", candidateCount: 2 });

    // Same-tab redirect: origin itself navigated to idp.example.test
    const redirectedOrigin = makeFakePlaywrightPage({ url: "https://idp.example.test/authorize" });
    const sameTab = await resolveLoginPage([redirectedOrigin], {
      site: "idp.example.test",
      originPage: redirectedOrigin,
    });
    expect(sameTab).toEqual({
      status: "matched",
      page: redirectedOrigin,
      matchKind: "origin_exact",
      correlationProof: "same_target",
    });
  });
});

describe.skipIf(!chromePath)("real headless Chrome cross-window local fake-site regression & negative controls", () => {
  it("tracks real delayed-blank OAuth popup -> IdP -> callback return -> close, plus uncorrelated & ambiguous negative controls", async () => {
    const sites = await startFakeOAuthSites();
    cleanups.push(() => sites.close());

    const chrome = await launchIsolatedChrome();
    cleanups.push(() => chrome.close());

    const desktopd = await startRealChromeProxyDesktopd(chrome.cdpHttpUrl);
    cleanups.push(() => desktopd.close());

    const hob = makeHob({}, { memory: "off" });
    cleanups.push(() => hob.close());
    enableDesktop(hob, desktopd.url, desktopd.token);

    // Driver browser connects directly to isolated Chrome to simulate user/assistant page navigation
    const driver = await chromium.connectOverCDP(chrome.cdpHttpUrl);
    cleanups.push(() => driver.close().catch(() => {}));
    const ctx = driver.contexts()[0]!;
    const rpPage = ctx.pages()[0] ?? await ctx.newPage();

    const session = new DesktopToolSession(hob.runtime, "hob");
    cleanups.push(() => session.dispose());

    // 1. Navigate to fake RP login page
    await rpPage.goto(`${sites.rpOrigin}/login`, { waitUntil: "domcontentloaded" });
    const t0 = 1_700_100_000_000;
    const obs1 = await session.observeBrowserAuth({ originSite: sites.rpOrigin, now: t0 });
    expect(obs1.phase).toBe("on_origin");
    expect(obs1.originTarget?.sanitizedUrl).toBe(`${sites.rpOrigin}/login`);
    expect(obs1.correlatedPopup).toBeUndefined();

    // 2. Click button to open delayed blank OAuth popup (real window.open('about:blank'))
    const [popupPage] = await Promise.all([
      ctx.waitForEvent("page"),
      rpPage.click("#open-blank"),
    ]);
    await popupPage.waitForLoadState("domcontentloaded").catch(() => {});

    const obsBlankLoading = await session.observeBrowserAuth({
      originSite: sites.rpOrigin,
      now: t0 + 1_000,
      blankStallMs: 5_000,
    });
    expect(obsBlankLoading.phase).toBe("popup_blank_loading");
    expect(obsBlankLoading.correlatedPopup?.correlationProof).toBe("opener");
    expect(obsBlankLoading.correlatedPopup?.isBlank).toBe(true);

    // Still blank past stall threshold -> popup_blank_stalled
    const obsBlankStalled = await session.observeBrowserAuth({
      originSite: sites.rpOrigin,
      now: t0 + 7_000,
      blankStallMs: 5_000,
    });
    expect(obsBlankStalled.phase).toBe("popup_blank_stalled");

    // 3. Popup redirects to fake IdP with sensitive query params, cookie, and form value
    await Promise.all([
      popupPage.waitForURL(`${sites.idpOrigin}/authorize*`),
      rpPage.click("#redirect-popup"),
    ]);
    await popupPage.waitForLoadState("domcontentloaded");

    const obsPopupActive = await session.observeBrowserAuth({ originSite: sites.rpOrigin, now: t0 + 8_000 });
    expect(obsPopupActive.phase).toBe("popup_active");
    expect(obsPopupActive.correlatedPopup?.correlationProof).toBe("opener");
    expect(obsPopupActive.correlatedPopup?.sanitizedUrl).toBe(`${sites.idpOrigin}/authorize`);
    const activeDump = JSON.stringify(obsPopupActive);
    for (const secret of [
      "alice.secret@example.test",
      "STATE_SECRET_111",
      "COOKIE_SECRET_999",
      "RP_COOKIE_777",
      "SECRET_FORM_VALUE_888",
      desktopd.token,
    ]) {
      expect(activeDump).not.toContain(secret);
    }

    // openCorrelatedPage proves and returns the exact correlated popup over real Chrome!
    const corrHandle = await session.openCorrelatedPage({
      site: sites.idpOrigin,
      originSite: sites.rpOrigin,
    });
    expect(corrHandle.status).toBe("matched");
    if (corrHandle.status !== "matched") throw new Error("expected matched popup");
    expect(corrHandle.matchKind).toBe("correlated_popup");
    expect(corrHandle.correlationProof).toBe("opener");
    expect(corrHandle.page.url().startsWith(`${sites.idpOrigin}/authorize`)).toBe(true);
    await corrHandle.close();

    // 4. Popup navigates back to RP callback URL with secret OAuth code
    await Promise.all([
      popupPage.waitForURL(`${sites.rpOrigin}/oauth/callback*`),
      rpPage.click("#callback-popup"),
    ]);
    await popupPage.waitForLoadState("domcontentloaded");

    const obsCallback = await session.observeBrowserAuth({ originSite: sites.rpOrigin, now: t0 + 9_000 });
    expect(obsCallback.phase).toBe("returned_to_origin");
    expect(obsCallback.returnConfirmation).toEqual({
      signal: "popup_navigated_to_origin",
      originSanitizedUrl: `${sites.rpOrigin}/login`,
      returnSanitizedUrl: `${sites.rpOrigin}/oauth/callback`,
      sessionVerified: false,
    });
    expect(JSON.stringify(obsCallback)).not.toContain("CODE_SECRET_222");
    expect(JSON.stringify(obsCallback)).not.toContain("STATE_SECRET_111");

    // 5. Popup closes and RP updates URL to /account -> confirmed return (still sessionVerified: false!)
    await Promise.all([
      popupPage.waitForEvent("close"),
      rpPage.click("#close-popup"),
    ]);
    const obsClosed = await session.observeBrowserAuth({ originSite: sites.rpOrigin, now: t0 + 10_000 });
    expect(obsClosed.phase).toBe("returned_to_origin");
    expect(obsClosed.returnConfirmation).toEqual({
      signal: "popup_closed_origin_alive",
      originSanitizedUrl: `${sites.rpOrigin}/account`,
      sessionVerified: false,
    });

    // 6. Negative control A: open an INDEPENDENT IdP tab (no opener!) -> NOT correlated, openCorrelatedPage refuses!
    const unrelatedIdpPage = await ctx.newPage();
    await unrelatedIdpPage.goto(`${sites.idpOrigin}/authorize?login_hint=unrelated@example.test`, { waitUntil: "domcontentloaded" });

    session.resetBrowserAuthObservation();
    const obsUncorrelated = await session.observeBrowserAuth({ originSite: sites.rpOrigin, now: t0 + 11_000 });
    expect(obsUncorrelated.phase).toBe("on_origin");
    expect(obsUncorrelated.correlatedPopup).toBeUndefined();
    expect(obsUncorrelated.uncorrelatedTargetCount).toBe(1);

    const refusedCrossWindow = await session.openCorrelatedPage({
      site: sites.idpOrigin,
      originSite: sites.rpOrigin,
    });
    expect(refusedCrossWindow).toEqual({ status: "none", reason: "no_matching_page" });

    // 7. Negative control B: open a SECOND independent RP tab -> ambiguous!
    const secondRpPage = await ctx.newPage();
    await secondRpPage.goto(`${sites.rpOrigin}/settings`, { waitUntil: "domcontentloaded" });

    session.resetBrowserAuthObservation();
    const obsAmbiguous = await session.observeBrowserAuth({ originSite: sites.rpOrigin, now: t0 + 12_000 });
    expect(obsAmbiguous.phase).toBe("ambiguous");
    expect(obsAmbiguous.ambiguity?.reason).toBe("multiple_origin_targets");
    expect(obsAmbiguous.ambiguity?.candidateCount).toBe(2);

    const ambigHandle = await session.openCorrelatedPage({ site: sites.rpOrigin });
    expect(ambigHandle).toEqual({
      status: "ambiguous",
      reason: "multiple_origin_pages",
      candidateCount: 2,
    });

    // Clean up extra tabs
    await secondRpPage.close();
    await unrelatedIdpPage.close();

    // 8. Real Chrome + live BrowserRelay on-demand integration (zero probes on normal page, live popup + return hints)
    await rpPage.goto(`${sites.rpOrigin}/login`, { waitUntil: "domcontentloaded" });
    session.resetBrowserAuthObservation();
    const cliEnv = await session.preparePlaywrightCli();
    const relayHttpUrl = cliEnv.PLAYWRIGHT_MCP_CDP_ENDPOINT.replace(/^ws:/, "http:");
    const authHeader = cliEnv.PLAYWRIGHT_MCP_CDP_HEADERS.slice("Authorization: ".length);
    const liveRelayBrowser = await chromium.connectOverCDP(cliEnv.PLAYWRIGHT_MCP_CDP_ENDPOINT, {
      headers: { Authorization: authHeader },
    });
    cleanups.push(() => liveRelayBrowser.close().catch(() => {}));

    const postLiveRelay = async (stdout: string) => {
      const res = await fetch(relayHttpUrl, {
        method: "POST",
        headers: { Authorization: authHeader, "content-type": "application/json" },
        body: JSON.stringify({ texts: [stdout] }),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { texts: string[] }).texts[0]!;
    };

    desktopd.resetUpgradeCount();
    const normalRealOut = await postLiveRelay(`### Page\n- Page URL: ${sites.rpOrigin}/docs`);
    expect(desktopd.getUpgradeCount()).toBe(0);
    expect(normalRealOut).toBe(`### Page\n- Page URL: ${sites.rpOrigin}/docs`);

    const [popup2] = await Promise.all([
      ctx.waitForEvent("page"),
      rpPage.click("#open-blank"),
    ]);
    await Promise.all([
      popup2.waitForURL(`${sites.idpOrigin}/authorize*`),
      rpPage.click("#redirect-popup"),
    ]);
    await popup2.waitForLoadState("domcontentloaded");

    desktopd.resetUpgradeCount();
    const realPopupHint = await postLiveRelay(`### Page\n- Page URL: ${sites.rpOrigin}/login`);
    expect(desktopd.getUpgradeCount()).toBe(1);
    expect(realPopupHint).toContain("[Hob 浏览器状态观察]");
    expect(realPopupHint).toContain(`${sites.idpOrigin}/authorize`);
    expect(realPopupHint).not.toContain("alice.secret@example.test");
    expect(realPopupHint).not.toContain("STATE_SECRET_111");

    await Promise.all([
      popup2.waitForEvent("close"),
      rpPage.click("#close-popup"),
    ]);
    const realReturnHint = await postLiveRelay(`### Page\n- Page URL: ${sites.rpOrigin}/account`);
    expect(realReturnHint).toContain("[Hob 浏览器状态观察]");
    expect(realReturnHint).toContain("关联登录弹窗已关闭");
    expect(realReturnHint).toContain("尚未证明登录成功");
  }, 60_000);
});
