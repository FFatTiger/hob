import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import type { Browser, Page } from "playwright-core";
import type { Approval, DesktopScreenMeta, HobEvent, Item } from "../../shared/types.ts";
import { findChromeExecutable, launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

const CHROME = findChromeExecutable();
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 390, height: 844 };
const TIMEOUT = 90_000;
const FAKE_RFB_PATH = resolve(process.cwd(), "web/test/login-handback-fake-rfb.ts");

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface ControlCall {
  client: string;
  screen: string;
  action: "take" | "release";
  at: number;
}

interface AnswerCall {
  approvalId: string;
  body: Record<string, unknown>;
  at: number;
}

type ReleaseHandler = (call: ControlCall) => Promise<{
  status: number;
  body: Record<string, unknown>;
} | "abort">;

function makeLoginApproval(id: string, site: string, screenId = "sc-login"): Approval {
  return {
    id,
    assistantId: "hob",
    source: "router",
    prompt: `在 ${site} 登录`,
    options: [
      { key: "A", label: "已登录" },
      { key: "B", label: "取消" },
    ],
    status: "pending",
    createdAt: "2026-12-13T10:00:00.000Z",
    login: {
      site,
      reason: `验证 ${site} 登录交还`,
      screenId,
    },
  };
}

function makeApprovalItem(id: string, approvalId: string): Item {
  return {
    id,
    kind: "question",
    approvalId,
    at: "2026-12-13T10:00:00.000Z",
  };
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(text);
}

class FakeHobBackend {
  readonly server = createHttpServer((req, res) => void this.handle(req, res));
  readonly wss = new WebSocketServer({ noServer: true });
  readonly sockets = new Set<WebSocket>();
  readonly owners = new Map<string, string | null>();
  readonly approvals = new Map<string, Approval>();
  readonly items: Item[] = [];
  readonly controlCalls: ControlCall[] = [];
  readonly answerCalls: AnswerCall[] = [];
  releaseHandler: ReleaseHandler | null = null;
  answerHandler: ((call: AnswerCall) => Promise<{ status: number; body: unknown }>) | null = null;
  port = 0;

  readonly screensMeta: DesktopScreenMeta[] = [
    { id: "sc-login", assistantId: "hob", kind: "primary", loginIsolation: "shared" },
    { id: "sc-other", assistantId: "hob", kind: "named", name: "备用屏幕", loginIsolation: "isolated" },
  ];

  constructor() {
    this.reset();
    this.server.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/api/events/ws") {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.sockets.add(ws);
        ws.on("close", () => this.sockets.delete(ws));
      });
    });
  }

  reset(initialApprovals: Approval[] = [makeLoginApproval("ap-1", "portal.example.test", "sc-login")]) {
    this.owners.clear();
    this.approvals.clear();
    this.items.length = 0;
    this.controlCalls.length = 0;
    this.answerCalls.length = 0;
    this.releaseHandler = null;
    this.answerHandler = null;
    for (const ap of initialApprovals) {
      this.approvals.set(ap.id, ap);
      this.items.push(makeApprovalItem(`item-${ap.id}`, ap.id));
    }
  }

  async start(): Promise<string> {
    await new Promise<void>((resolveListen) => this.server.listen(0, "127.0.0.1", resolveListen));
    this.port = (this.server.address() as AddressInfo).port;
    return `http://127.0.0.1:${this.port}`;
  }

  async close(): Promise<void> {
    for (const ws of this.sockets) ws.close();
    this.sockets.clear();
    await new Promise<void>((resolveClose) => this.wss.close(() => resolveClose()));
    this.server.closeAllConnections?.();
    await new Promise<void>((resolveClose) => this.server.close(() => resolveClose()));
  }

  emit(event: HobEvent) {
    const payload = JSON.stringify(event);
    for (const ws of this.sockets) {
      if (ws.readyState === ws.OPEN) ws.send(payload);
    }
  }

  dropAllWs() {
    for (const ws of [...this.sockets]) {
      ws.close(1012, "test drop");
    }
  }

  addApproval(ap: Approval) {
    this.approvals.set(ap.id, ap);
    const item = makeApprovalItem(`item-${ap.id}`, ap.id);
    this.items.push(item);
    this.emit({ type: "approval", approval: ap });
    this.emit({ type: "item", assistantId: ap.assistantId, item });
  }

  controlState(client: string, screen: string) {
    const owner = this.owners.get(screen) ?? null;
    return { taken: owner !== null, mine: owner !== null && owner === client };
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${this.port}`);
    const path = url.pathname;
    const method = req.method ?? "GET";

    if (method === "GET" && path === "/api/me") return sendJson(res, 200, { ok: true });
    if (method === "GET" && path === "/api/groups") return sendJson(res, 200, { groups: [] });
    if (method === "GET" && path === "/api/apps") return sendJson(res, 200, { apps: [] });
    if (method === "GET" && path === "/api/stars") return sendJson(res, 200, { stars: [] });
    if (method === "GET" && path === "/api/assistants/hob/profile") {
      return sendJson(res, 200, {
        assistant: { id: "hob", name: "小禾", duty: "主助手", sprite: "main", primary: true },
        rules: [],
        skills: [],
        knowledge: [],
      });
    }
    if (method === "POST" && path === "/api/visibility") return sendJson(res, 200, { ok: true });
    if (method === "POST" && path.endsWith("/read")) return sendJson(res, 200, { ok: true });

    if (method === "GET" && path === "/api/bootstrap") {
      return sendJson(res, 200, {
        assistants: [
          {
            id: "hob",
            name: "小禾",
            duty: "主助手",
            sprite: "main",
            primary: true,
            status: "等你处理",
            unread: 0,
            last: { text: "请登录", at: "2026-12-13T10:00:00.000Z" },
          },
        ],
        assistantTopics: [],
        jobs: [],
        delegations: [],
        routines: [],
        approvals: [...this.approvals.values()],
        homeSuggestions: [],
        settings: {
          revision: 1,
          settings: {
            general: { locale: "zh-CN", theme: "light", timezone: "Asia/Shanghai", avatarSeries: "flame" },
            models: { conversation: { ref: "p/m", thinking: "low" }, work: { ref: "p/m", thinking: "low" }, roster: [] },
            image: { source: "off" },
            providers: [],
          },
        },
        avatars: { generated: [], runs: [], series: [], seriesErrors: [] },
        faces: [],
      });
    }

    if (method === "GET" && path === "/api/assistants/hob/items") {
      return sendJson(res, 200, {
        items: this.items,
        approvals: [...this.approvals.values()],
        jobs: [],
        drafts: [],
        cards: [],
        hasMore: false,
      });
    }

    if (method === "GET" && path === "/api/desktop/screens") {
      return sendJson(res, 200, {
        profiles: { hob: "sc-login" },
        screens: [
          { id: "sc-login", running: true, browserRunning: true, viewers: 0, lastActiveAt: null },
          { id: "sc-other", running: true, browserRunning: true, viewers: 0, lastActiveAt: null, isolated: true },
        ],
        catalog: this.screensMeta,
        users: {},
        connected: true,
        capabilities: ["screen-delete", "screen-isolation", "screen-ephemeral", "screen-files", "screen-keep-running"],
      });
    }

    if (method === "POST" && /^\/api\/desktop\/screens\/[^/]+\/start$/.test(path)) {
      return sendJson(res, 200, { ok: true });
    }

    if (method === "POST" && path === "/api/desktop/browser") {
      return sendJson(res, 200, { ok: true });
    }

    if (method === "GET" && path === "/api/desktop/control") {
      const client = url.searchParams.get("client") ?? "";
      const screen = url.searchParams.get("screen") ?? "sc-login";
      return sendJson(res, 200, this.controlState(client, screen));
    }

    if (method === "POST" && path === "/api/desktop/control") {
      const body = await readBody(req);
      const client = String(body.client ?? "");
      const screen = String(body.screen ?? "sc-login");
      const action = body.action === "take" ? "take" : "release";
      const call: ControlCall = { client, screen, action, at: Date.now() };
      this.controlCalls.push(call);

      if (action === "take") {
        const current = this.owners.get(screen) ?? null;
        if (current && current !== client) {
          return sendJson(res, 409, { error: "另一位用户正在操作云桌面。" });
        }
        this.owners.set(screen, client);
        this.emit({ type: "desktop-control", screen, taken: true });
        return sendJson(res, 200, this.controlState(client, screen));
      }

      if (this.releaseHandler) {
        const result = await this.releaseHandler(call);
        if (result === "abort") {
          req.socket.destroy();
          return;
        }
        return sendJson(res, result.status, result.body);
      }

      const current = this.owners.get(screen) ?? null;
      if (current !== client) {
        return sendJson(res, 409, { error: "当前设备没有接管云桌面。" });
      }
      this.owners.set(screen, null);
      this.emit({ type: "desktop-control", screen, taken: false });
      return sendJson(res, 200, this.controlState(client, screen));
    }

    const approvalMatch = method === "POST" ? path.match(/^\/api\/approvals\/([^/]+)$/) : null;
    if (approvalMatch) {
      const approvalId = decodeURIComponent(approvalMatch[1]!);
      const body = await readBody(req);
      const call: AnswerCall = { approvalId, body, at: Date.now() };
      this.answerCalls.push(call);
      if (this.answerHandler) {
        const custom = await this.answerHandler(call);
        return sendJson(res, custom.status, custom.body);
      }
      const existing = this.approvals.get(approvalId);
      if (!existing || existing.status !== "pending") {
        return sendJson(res, 409, { error: "这个审批已失效" });
      }
      const answered: Approval = {
        ...existing,
        status: "answered",
        chosen: typeof body.key === "string" ? body.key : undefined,
        answeredAt: new Date().toISOString(),
      };
      this.approvals.set(approvalId, answered);
      this.emit({ type: "approval", approval: answered });
      return sendJson(res, 200, { approval: answered });
    }

    sendJson(res, 404, { error: `Unhandled ${method} ${path}` });
  }
}

let backend: FakeHobBackend;
let vite: TestViteServer;
let browser: Browser;

beforeAll(async () => {
  if (!CHROME) return;
  backend = new FakeHobBackend();
  const backendUrl = await backend.start();
  vite = await startTestVite("hob-login-handback-vite-", {
    resolve: {
      alias: {
        "@novnc/novnc": FAKE_RFB_PATH,
      },
    },
    server: {
      port: 0,
      host: "127.0.0.1",
      proxy: {
        "/api": { target: backendUrl, ws: true, changeOrigin: false },
      },
    },
  });
  browser = await launchTestBrowser();
}, TIMEOUT);

afterAll(async () => {
  await browser?.close();
  await vite?.close();
  await backend?.close();
});

async function openApp(viewport: { width: number; height: number }): Promise<Page> {
  const mobile = viewport.width < 768;
  const context = await browser.newContext({ viewport, locale: "zh-CN", ...(mobile ? { hasTouch: true } : {}) });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  await page.addInitScript(() => {
    localStorage.setItem("hob.push-prompt-dismissed", "1");
    localStorage.removeItem("hob.locale");
  });
  await page.goto(`${vite.url}/#/chat/hob`, { waitUntil: "load" });
  await page.locator(".qhandoff-bar", { hasText: "在浏览器打开" }).first().waitFor();
  return page;
}

async function openLoginDesktopAndWaitMine(page: Page, siteText = "portal.example.test") {
  const card = page.locator(".b.q.qhandoff", { hasText: siteText }).first();
  await card.locator(".qhandoff-bar", { hasText: "在浏览器打开" }).click();
  const primary = page.locator(".desktop-overlay .desktop-primary-btn");
  await primary.waitFor();
  await expect.poll(() => primary.textContent()).toBe("完成");
  await expect.poll(() => primary.isDisabled()).toBe(false);
  return primary;
}

describe.skipIf(!CHROME)("前端登录卡交还逻辑（真实组件与延迟 HTTP 回应）", () => {
  it.each([
    ["电脑端（右栏内嵌）", DESKTOP],
    ["手机端（全屏覆盖）", MOBILE],
  ])("%s：等待 release+sync 成功后才答卡一次，防重复点击且卸载不重复交还", async (_label, viewport) => {
    backend.reset();
    const gate = deferred<void>();
    let releaseResolvedAt = 0;

    backend.releaseHandler = async (call) => {
      await gate.promise;
      backend.owners.set(call.screen, null);
      backend.emit({ type: "desktop-control", screen: call.screen, taken: false });
      releaseResolvedAt = Date.now();
      return { status: 200, body: { taken: false, mine: false } };
    };

    const page = await openApp(viewport);
    try {
      const primary = await openLoginDesktopAndWaitMine(page);
      expect(backend.controlCalls.filter((c) => c.action === "take")).toHaveLength(1);

      // 同一帧内连续触发两次点击，验证防重入
      await page.evaluate(() => {
        const btn = document.querySelector<HTMLButtonElement>(".desktop-overlay .desktop-primary-btn")!;
        btn.click();
        btn.click();
      });

      await expect.poll(() => backend.controlCalls.filter((c) => c.action === "release").length).toBe(1);
      expect(await primary.isDisabled()).toBe(true);
      // 延迟回应期间绝不能提前答卡，也不能提前关闭视图
      await page.waitForTimeout(120);
      expect(backend.answerCalls).toHaveLength(0);
      expect(await page.locator(".desktop-overlay").count()).toBe(1);

      // 放行 release + browser/sync 成功回应
      gate.resolve();
      await expect.poll(() => backend.answerCalls.length).toBe(1);
      await expect.poll(() => page.locator(".desktop-overlay").count()).toBe(0);
      await page.waitForTimeout(120);

      expect(backend.answerCalls[0]).toMatchObject({ approvalId: "ap-1", body: { key: "A" } });
      expect(backend.answerCalls[0]!.at).toBeGreaterThanOrEqual(releaseResolvedAt);
      // 卸载后不得再发第二次 release
      expect(backend.controlCalls.filter((c) => c.action === "release")).toHaveLength(1);
      expect(backend.controlCalls.filter((c) => c.action === "take")).toHaveLength(1);
    } finally {
      await page.context().close();
    }
  }, TIMEOUT);

  it("网络/同步失败不提前答卡、不自动抢控，保留原卡并支持重试（服务端保持持有与已释放两种形态）", async () => {
    // 形态 1：网络/同步失败但服务端仍持有控制权 -> 按钮维持「完成」，直接点击重试成功
    backend.reset();
    let releaseAttempt = 0;
    backend.releaseHandler = async (call) => {
      releaseAttempt += 1;
      if (releaseAttempt === 1) {
        return { status: 502, body: { error: "浏览器同步超时" } };
      }
      backend.owners.set(call.screen, null);
      backend.emit({ type: "desktop-control", screen: call.screen, taken: false });
      return { status: 200, body: { taken: false, mine: false } };
    };

    const page1 = await openApp(DESKTOP);
    try {
      const primary = await openLoginDesktopAndWaitMine(page1);
      await primary.click();

      await page1.locator('.desktop-overlay .desktop-bar [role="alert"]').waitFor();
      expect(await page1.locator('.desktop-overlay .desktop-bar [role="alert"]').textContent()).toContain("浏览器同步超时");
      expect(backend.answerCalls).toHaveLength(0);
      expect(backend.controlCalls.filter((c) => c.action === "take")).toHaveLength(1);
      expect(await primary.textContent()).toBe("完成");
      expect(await primary.isDisabled()).toBe(false);

      // 重试成功
      await primary.click();
      await expect.poll(() => backend.answerCalls.length).toBe(1);
      await expect.poll(() => page1.locator(".desktop-overlay").count()).toBe(0);
      expect(backend.controlCalls.filter((c) => c.action === "release")).toHaveLength(2);
    } finally {
      await page1.context().close();
    }

    // 形态 2：真实服务端时序——release 已先放开控制并推送事件，但随后的 browser/sync 返回 409
    // 前端不得答卡、不得自动抢控，需诚实退回「接管」，由用户手动重新接管再完成
    backend.reset();
    let syncAttempt = 0;
    backend.releaseHandler = async (call) => {
      syncAttempt += 1;
      backend.owners.set(call.screen, null);
      backend.emit({ type: "desktop-control", screen: call.screen, taken: false });
      if (syncAttempt === 1) {
        return { status: 409, body: { error: "Cookie 同步失败" } };
      }
      return { status: 200, body: { taken: false, mine: false } };
    };

    const page2 = await openApp(MOBILE);
    try {
      const primary = await openLoginDesktopAndWaitMine(page2);
      await primary.click();

      await page2.locator('.desktop-overlay .desktop-bar [role="alert"]').waitFor();
      expect(await page2.locator('.desktop-overlay .desktop-bar [role="alert"]').textContent()).toContain("Cookie 同步失败");
      await page2.waitForTimeout(120);
      expect(backend.answerCalls).toHaveLength(0);
      // 绝不自动抢控
      expect(backend.controlCalls.filter((c) => c.action === "take")).toHaveLength(1);
      await expect.poll(() => primary.textContent()).toBe("接管");

      // 用户手动接管后再完成
      await primary.click();
      await expect.poll(() => primary.textContent()).toBe("完成");
      expect(backend.controlCalls.filter((c) => c.action === "take")).toHaveLength(2);
      await primary.click();
      await expect.poll(() => backend.answerCalls.length).toBe(1);
      await expect.poll(() => page2.locator(".desktop-overlay").count()).toBe(0);
    } finally {
      await page2.context().close();
    }

    // 形态 3：真实网络中断（fetch 抛错）不答卡、不自动抢控，网络恢复后直接点击「完成」重试成功
    backend.reset();
    let netAttempt = 0;
    backend.releaseHandler = async (call) => {
      netAttempt += 1;
      if (netAttempt === 1) return "abort";
      backend.owners.set(call.screen, null);
      backend.emit({ type: "desktop-control", screen: call.screen, taken: false });
      return { status: 200, body: { taken: false, mine: false } };
    };

    const page3 = await openApp(DESKTOP);
    try {
      const primary = await openLoginDesktopAndWaitMine(page3);
      await primary.click();

      await page3.locator('.desktop-overlay .desktop-bar [role="alert"]').waitFor();
      expect(backend.answerCalls).toHaveLength(0);
      expect(backend.controlCalls.filter((c) => c.action === "take")).toHaveLength(1);
      await expect.poll(() => primary.textContent()).toBe("完成");
      await expect.poll(() => primary.isDisabled()).toBe(false);

      await primary.click();
      await expect.poll(() => backend.answerCalls.length).toBe(1);
      await expect.poll(() => page3.locator(".desktop-overlay").count()).toBe(0);
      expect(backend.controlCalls.filter((c) => c.action === "release")).toHaveLength(2);
    } finally {
      await page3.context().close();
    }

    // 形态 4：release+sync 成功但答卡接口失败 -> 不假装已答、不自动抢控、关闭时不重复交还
    backend.reset();
    backend.answerHandler = async () => ({ status: 500, body: { error: "审批写入失败" } });

    const page4 = await openApp(DESKTOP);
    try {
      const primary = await openLoginDesktopAndWaitMine(page4);
      await primary.click();

      await page4.locator('.desktop-overlay .desktop-bar [role="alert"]').waitFor();
      expect(await page4.locator('.desktop-overlay .desktop-bar [role="alert"]').textContent()).toContain("审批写入失败");
      expect(backend.answerCalls).toHaveLength(1);
      expect(backend.approvals.get("ap-1")?.status).toBe("pending");
      expect(backend.controlCalls.filter((c) => c.action === "take")).toHaveLength(1);
      expect(backend.controlCalls.filter((c) => c.action === "release")).toHaveLength(1);

      await page4.locator(".desktop-overlay .desktop-close-btn").click();
      await expect.poll(() => page4.locator(".desktop-overlay").count()).toBe(0);
      await page4.waitForTimeout(100);
      expect(backend.controlCalls.filter((c) => c.action === "release")).toHaveLength(1);
    } finally {
      await page4.context().close();
    }
  }, TIMEOUT);

  it("响应期间他人接管、VNC 断线或实时连接断开均不答卡且不自动抢控", async () => {
    // 1. 响应期间他人接管（POST release 返回 taken: true, mine: false）
    backend.reset();
    const otherGate = deferred<void>();
    backend.releaseHandler = async (call) => {
      backend.owners.set(call.screen, "other-client-0000-0000-0000-000000000000");
      backend.emit({ type: "desktop-control", screen: call.screen, taken: true });
      await otherGate.promise;
      return { status: 200, body: { taken: true, mine: false } };
    };

    const page1 = await openApp(DESKTOP);
    try {
      const primary = await openLoginDesktopAndWaitMine(page1);
      await primary.click();
      await expect.poll(() => backend.controlCalls.filter((c) => c.action === "release").length).toBe(1);
      otherGate.resolve();

      await page1.locator('.desktop-overlay .desktop-bar [role="alert"]').waitFor();
      await page1.waitForTimeout(150);
      expect(backend.answerCalls).toHaveLength(0);
      expect(backend.controlCalls.filter((c) => c.action === "take")).toHaveLength(1);
      expect(await primary.isDisabled()).toBe(true);
    } finally {
      await page1.context().close();
    }

    // 2. 响应期间 VNC 断线
    backend.reset();
    const vncGate = deferred<void>();
    backend.releaseHandler = async (call) => {
      await vncGate.promise;
      backend.owners.set(call.screen, null);
      return { status: 200, body: { taken: false, mine: false } };
    };

    const page2 = await openApp(DESKTOP);
    try {
      const primary = await openLoginDesktopAndWaitMine(page2);
      await primary.click();
      await expect.poll(() => backend.controlCalls.filter((c) => c.action === "release").length).toBe(1);

      await page2.evaluate(() => {
        const list = (window as unknown as { __fakeRfbInstances?: Array<{ triggerDisconnect: () => void }> }).__fakeRfbInstances ?? [];
        list.at(-1)?.triggerDisconnect();
      });
      await page2.locator(".desktop-overlay .desktop-msg .badline").waitFor();

      vncGate.resolve();
      await page2.waitForTimeout(150);
      expect(backend.answerCalls).toHaveLength(0);
      expect(backend.controlCalls.filter((c) => c.action === "take")).toHaveLength(1);
    } finally {
      await page2.context().close();
    }

    // 3. 响应期间实时连接断开（WS drop）
    backend.reset();
    const wsGate = deferred<void>();
    backend.releaseHandler = async (call) => {
      await wsGate.promise;
      backend.owners.set(call.screen, null);
      return { status: 200, body: { taken: false, mine: false } };
    };

    const page3 = await openApp(DESKTOP);
    try {
      const primary = await openLoginDesktopAndWaitMine(page3);
      await primary.click();
      await expect.poll(() => backend.controlCalls.filter((c) => c.action === "release").length).toBe(1);

      backend.dropAllWs();
      await page3.waitForFunction(() => document.body.textContent?.includes("实时连接中断"));
      wsGate.resolve();
      await page3.waitForTimeout(150);
      expect(backend.answerCalls).toHaveLength(0);
    } finally {
      await page3.context().close();
    }
  }, TIMEOUT);

  it("延迟回应期间关闭窗口、原卡过期或被新卡替换时，旧回应既不答旧卡也不答新卡，且不重复交还", async () => {
    // 1. 延迟期间点关闭
    backend.reset();
    const closeGate = deferred<void>();
    backend.releaseHandler = async (call) => {
      await closeGate.promise;
      backend.owners.set(call.screen, null);
      return { status: 200, body: { taken: false, mine: false } };
    };

    const page1 = await openApp(MOBILE);
    try {
      const primary = await openLoginDesktopAndWaitMine(page1);
      await primary.click();
      await expect.poll(() => backend.controlCalls.filter((c) => c.action === "release").length).toBe(1);

      await page1.locator(".desktop-overlay .desktop-close-btn").click();
      await expect.poll(() => page1.locator(".desktop-overlay").count()).toBe(0);

      closeGate.resolve();
      await page1.waitForTimeout(150);
      expect(backend.answerCalls).toHaveLength(0);
      // 关闭时不应再发第二次 release
      expect(backend.controlCalls.filter((c) => c.action === "release")).toHaveLength(1);
    } finally {
      await page1.context().close();
    }

    // 2. 延迟期间打开新登录卡 ap-2 替换 ap-1：旧 release 回应绝不答到 ap-2（也不答 ap-1）
    backend.reset([
      makeLoginApproval("ap-1", "old.example.test", "sc-login"),
      makeLoginApproval("ap-2", "new.example.test", "sc-login"),
    ]);
    const replaceGate = deferred<void>();
    let releaseCount = 0;
    backend.releaseHandler = async (call) => {
      releaseCount += 1;
      if (releaseCount === 1) {
        await replaceGate.promise;
        return { status: 200, body: { taken: false, mine: false } };
      }
      backend.owners.set(call.screen, null);
      backend.emit({ type: "desktop-control", screen: call.screen, taken: false });
      return { status: 200, body: { taken: false, mine: false } };
    };

    const page2 = await openApp(DESKTOP);
    try {
      const primary1 = await openLoginDesktopAndWaitMine(page2, "old.example.test");
      await primary1.click();
      await expect.poll(() => backend.controlCalls.filter((c) => c.action === "release").length).toBe(1);

      // 服务端释放 sc-login 以便新卡视图接管，同时用户在左侧对话点开新卡 ap-2
      backend.owners.set("sc-login", null);
      await page2.locator(".b.q.qhandoff", { hasText: "new.example.test" }).locator(".qhandoff-bar").click();
      await expect.poll(() => backend.controlCalls.filter((c) => c.action === "take").length).toBe(2);
      await expect.poll(() => page2.locator(".desktop-overlay .desktop-primary-btn").textContent()).toBe("完成");
      await expect.poll(() => page2.locator(".desktop-overlay .desktop-primary-btn").isDisabled()).toBe(false);

      // 放行旧卡 ap-1 的延迟 release 回应
      replaceGate.resolve();
      await page2.waitForTimeout(150);

      // 旧卡、新卡都不能被误答，且新卡视图仍保持打开
      expect(backend.answerCalls).toHaveLength(0);
      expect(await page2.locator(".desktop-overlay").count()).toBe(1);
      expect(backend.controlCalls.filter((c) => c.action === "release")).toHaveLength(1);

      // 再点新卡 ap-2 的「完成」：只答 ap-2 一次
      await page2.locator(".desktop-overlay .desktop-primary-btn").click();
      await expect.poll(() => backend.answerCalls.length).toBe(1);
      expect(backend.answerCalls[0]).toMatchObject({ approvalId: "ap-2", body: { key: "A" } });
      expect(backend.approvals.get("ap-1")?.status).toBe("pending");
      expect(backend.approvals.get("ap-2")?.status).toBe("answered");
    } finally {
      await page2.context().close();
    }

    // 3. 延迟期间原卡 ap-1 过期/在别处已答
    backend.reset();
    const expireGate = deferred<void>();
    backend.releaseHandler = async (call) => {
      await expireGate.promise;
      backend.owners.set(call.screen, null);
      return { status: 200, body: { taken: false, mine: false } };
    };

    const page3 = await openApp(DESKTOP);
    try {
      const primary = await openLoginDesktopAndWaitMine(page3);
      await primary.click();
      await expect.poll(() => backend.controlCalls.filter((c) => c.action === "release").length).toBe(1);

      const expired: Approval = { ...backend.approvals.get("ap-1")!, status: "answered", chosen: "B" };
      backend.approvals.set("ap-1", expired);
      backend.emit({ type: "approval", approval: expired });
      await expect.poll(() => page3.locator(".desktop-overlay").count()).toBe(0);

      expireGate.resolve();
      await page3.waitForTimeout(150);
      expect(backend.answerCalls).toHaveLength(0);
      expect(backend.controlCalls.filter((c) => c.action === "release")).toHaveLength(1);
    } finally {
      await page3.context().close();
    }
  }, TIMEOUT);

  it("切到其他屏幕按正常接管/交还且不能完成登录卡；延迟回应期间切屏不答卡；普通桌面不受影响", async () => {
    backend.reset();
    const page = await openApp(DESKTOP);
    try {
      const primary = await openLoginDesktopAndWaitMine(page);
      expect(await primary.textContent()).toBe("完成");

      // 切到其他屏幕 sc-other：不得自动抢控，按钮为「接管」，接管后为「交还」而非「完成」
      await page.locator(".desktop-overlay .desktop-bar button.desktop-open").click();
      await page.locator('[role="option"]', { hasText: "备用屏幕" }).click();

      await expect.poll(() => primary.textContent()).toBe("接管");
      await page.waitForTimeout(100);
      expect(backend.controlCalls.filter((c) => c.screen === "sc-other" && c.action === "take")).toHaveLength(0);

      await primary.click();
      await expect.poll(() => primary.textContent()).toBe("交还");
      await primary.click();
      await expect.poll(() => primary.textContent()).toBe("接管");
      expect(backend.answerCalls).toHaveLength(0);
      expect(backend.approvals.get("ap-1")?.status).toBe("pending");

      // 切回原屏 sc-login：不自动抢控，手动接管后才重新出现「完成」
      await page.locator(".desktop-overlay .desktop-bar button.desktop-open").click();
      await page.locator('[role="option"]', { hasText: "主屏" }).click();
      await expect.poll(() => primary.textContent()).toBe("接管");
      await page.waitForTimeout(100);
      expect(backend.controlCalls.filter((c) => c.screen === "sc-login" && c.action === "take")).toHaveLength(1);

      await primary.click();
      await expect.poll(() => primary.textContent()).toBe("完成");

      // 点击「完成」后延迟回应期间切到 sc-other：旧回应不得答卡，也不得重复 release
      const switchGate = deferred<void>();
      backend.releaseHandler = async (call) => {
        if (call.screen === "sc-login") {
          await switchGate.promise;
        }
        backend.owners.set(call.screen, null);
        backend.emit({ type: "desktop-control", screen: call.screen, taken: false });
        return { status: 200, body: { taken: false, mine: false } };
      };

      const releasesBefore = backend.controlCalls.filter((c) => c.screen === "sc-login" && c.action === "release").length;
      await primary.click();
      await expect.poll(() => backend.controlCalls.filter((c) => c.screen === "sc-login" && c.action === "release").length).toBe(releasesBefore + 1);

      await page.locator(".desktop-overlay .desktop-bar button.desktop-open").click();
      await page.locator('[role="option"]', { hasText: "备用屏幕" }).click();
      await expect.poll(() => primary.textContent()).toBe("接管");

      switchGate.resolve();
      await page.waitForTimeout(150);
      expect(backend.answerCalls).toHaveLength(0);
      expect(backend.controlCalls.filter((c) => c.screen === "sc-login" && c.action === "release")).toHaveLength(releasesBefore + 1);

      // 关掉登录视图，验证普通桌面接管/交还/关闭不受影响
      backend.releaseHandler = null;
      await page.locator(".desktop-overlay .desktop-close-btn").click();
      await expect.poll(() => page.locator(".desktop-overlay").count()).toBe(0);

      const normalTakeCallsBefore = backend.controlCalls.length;
      await page.locator(".focus-head .focus-take, .now-desk .now-btn", { hasText: "接管" }).first().click();
      await expect.poll(() => page.locator(".desktop-overlay .desktop-primary-btn").textContent()).toBe("交还");
      await page.locator(".desktop-overlay .desktop-primary-btn").click();
      await expect.poll(() => page.locator(".desktop-overlay .desktop-primary-btn").textContent()).toBe("接管");
      await page.locator(".desktop-overlay .desktop-close-btn").click();
      await expect.poll(() => page.locator(".desktop-overlay").count()).toBe(0);
      await page.waitForTimeout(100);

      const normalCalls = backend.controlCalls.slice(normalTakeCallsBefore);
      expect(normalCalls.filter((c) => c.action === "take")).toHaveLength(1);
      expect(normalCalls.filter((c) => c.action === "release")).toHaveLength(1);
      expect(backend.answerCalls).toHaveLength(0);
    } finally {
      await page.context().close();
    }
  }, TIMEOUT);
});
