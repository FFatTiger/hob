import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { chromium, type Browser, type Page } from "playwright-core";
import type { DesktopScreenUser, Place } from "../../shared/types.ts";
import type { HobRuntime } from "./runtime.ts";
import { memoryRegistry, type MemoryRegistry } from "./memory/registry.ts";
import { scrubSubprocessEnv } from "./subprocess-env.ts";
import { placeOf } from "./place.ts";
import { closePlaywrightSessions } from "./playwright-cli.ts";

const TAKEN = "用户正在操作云桌面，等用户操作完再试；着急的话，用 ask_user 问一声。";
const point = Type.Object({ x: Type.Integer(), y: Type.Integer() });
const action = Type.Object({
  type: Type.Union([Type.Literal("click"), Type.Literal("move"), Type.Literal("drag"), Type.Literal("type"), Type.Literal("key"), Type.Literal("scroll"), Type.Literal("wait")]),
  x: Type.Optional(Type.Integer()), y: Type.Optional(Type.Integer()),
  from: Type.Optional(point), to: Type.Optional(point),
  button: Type.Optional(Type.Union([Type.Literal("left"), Type.Literal("right"), Type.Literal("middle")])),
  count: Type.Optional(Type.Integer()), text: Type.Optional(Type.String()), keys: Type.Optional(Type.String()),
  dy: Type.Optional(Type.Integer()), dx: Type.Optional(Type.Integer()), ms: Type.Optional(Type.Integer()),
});

type Release = () => void;
type Claim = () => Release;

async function readJsonBody(request: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error("请求体太大。");
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try { return text ? JSON.parse(text) : {}; } catch { throw new Error("请求体不是 JSON。"); }
}

type RelayConnection = {
  client?: WebSocket;
  upstream?: WebSocket;
  socket?: Duplex;
  release: Release;
};

const jobConnections = new WeakMap<HobRuntime, Map<string, Map<DesktopToolSession, { title: string; user: DesktopScreenUser }>>>();

export function hasActiveDesktopSessions(runtime: HobRuntime): boolean {
  const map = jobConnections.get(runtime);
  if (!map) return false;
  for (const sessions of map.values()) {
    if (sessions.size > 0) return true;
  }
  return false;
}

export interface DesktopToolUser {
  jobId?: string;
  place?: Place;
}

/**
 * 每块屏幕现在给谁用：正连着浏览器的助手会话和任务，加上还挂着的登录卡（助手在等用户到这块屏幕上登录，
 * 右栏要把它当成这个会话正在用的屏幕，而不是「空闲」）。
 */
export function desktopScreenUsers(runtime: HobRuntime): Record<string, DesktopScreenUser[]> {
  const users: Record<string, DesktopScreenUser[]> = {};
  const add = (screen: string, user: DesktopScreenUser) => { (users[screen] ??= []).push(user); };
  for (const [screen, entries] of jobConnections.get(runtime) ?? []) for (const entry of entries.values()) add(screen, entry.user);
  for (const approval of runtime.store.approvals()) {
    if (approval.status !== "pending" || !approval.login) continue;
    const screen = approval.login.screenId ?? desktopProfile(approval.assistantId);
    add(screen, { assistantId: approval.assistantId, ...(approval.jobId ? { jobId: approval.jobId } : {}), place: placeOf(approval) });
  }
  return users;
}

/** 当前正连着这块屏幕的活跃浏览器会话（用于删屏占用检查与 429 让位判定）。 */
export function activeDesktopScreenConnections(runtime: HobRuntime, screenId: string): DesktopScreenUser[] {
  const entries = jobConnections.get(runtime)?.get(screenId);
  if (!entries) return [];
  return [...entries.values()].map((entry) => entry.user);
}

/**
 * Hob 送进网页执行的函数（`evaluate`、`evaluateAll`）都先过这一层。
 * 线上用 tsx 跑，它让 esbuild 把函数里的具名函数编成 `__name(fn, "名字")`；网页里没有 `__name`，一执行就 ReferenceError。
 * playwright 用 `String(fn)` 把源码送进网页，这里换成在源码外面补一个 `__name` 的版本。
 */
export function pageFunction<F extends (...args: never[]) => unknown>(fn: F): F {
  const source = `(...args) => { const __name = (f) => f; return (${fn})(...args); }`;
  return Object.assign(((...args: Parameters<F>) => fn(...args)) as F, { toString: () => source });
}

/** 这个助手的屏幕上 Hob 刚填进去的密码：只放在 Hob 进程的内存里，用来从浏览器命令的输出里抹掉。 */
const filledSecrets = new WeakMap<HobRuntime, Map<string, string[]>>();

export function rememberFilledSecret(runtime: HobRuntime, assistantId: string, ...secrets: string[]): void {
  const screen = desktopProfile(assistantId);
  let byScreen = filledSecrets.get(runtime);
  if (!byScreen) filledSecrets.set(runtime, byScreen = new Map());
  const list = byScreen.get(screen) ?? [];
  for (const secret of secrets) if (secret && !list.includes(secret)) list.push(secret);
  byScreen.set(screen, list.slice(-20));
}

/** 把 Hob 填进页面的密码和验证码从文字里抹掉；纯数字的验证码只在前后都不是数字时才抹，免得把页面上别的长数字挖掉一截。 */
export function redactSecrets(text: string, secrets: string[]): string {
  return secrets.filter(Boolean).reduce((result, secret) => /^\d{6,8}$/.test(secret) ? result.replace(new RegExp(`(?<!\\d)${secret}(?!\\d)`, "g"), "••••") : result.split(secret).join("••••"), text);
}

export function filledSecretsFor(runtime: HobRuntime, assistantId: string): string[] {
  return [...(filledSecrets.get(runtime)?.get(desktopProfile(assistantId)) ?? [])];
}

/** 删屏或归档助手时清掉该屏幕在内存里留着的脱敏凭据。 */
export function clearFilledSecrets(runtime: HobRuntime, screenId: string): void {
  const byScreen = filledSecrets.get(runtime);
  if (!byScreen) return;
  byScreen.delete(screenId);
  const normalized = desktopProfile(screenId);
  if (normalized !== screenId) byScreen.delete(normalized);
}

/**
 * A local-only CDP WebSocket relay. The child process receives only the local
 * endpoint and a short-lived local token; the cloud desktop token stays here.
 */
class BrowserRelay {
  private readonly server: Server;
  private readonly sockets = new Set<RelayConnection>();
  private readonly pending = new Set<RelayConnection>();
  private readonly token = randomBytes(32).toString("base64url");
  private readonly path = `/cdp/${randomBytes(18).toString("base64url")}`;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  private readonly unsubscribe: () => void;
  private port?: number;
  private closed = false;

  constructor(private readonly runtime: HobRuntime, private readonly screen: string, private readonly check: () => void, private readonly claim: Claim) {
    this.server = createServer((request, response) => { void this.status(request, response); });
    this.server.on("upgrade", (request, socket, head) => { void this.upgrade(request, socket, head); });
    this.unsubscribe = runtime.bus.subscribe((event) => {
      if (event.type === "desktop-control" && event.screen === screen && event.taken) this.closeConnections();
    });
  }

  async start(): Promise<{ endpoint: string; token: string }> {
    if (this.port !== undefined) return { endpoint: this.endpoint(), token: this.token };
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => { this.server.off("listening", onListening); reject(error); };
      const onListening = () => { this.server.off("error", onError); resolve(); };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(0, "127.0.0.1");
    });
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("本地浏览器转发入口没有启动。");
    this.port = address.port;
    return { endpoint: this.endpoint(), token: this.token };
  }

  private endpoint(): string {
    if (this.port === undefined) throw new Error("本地浏览器转发入口没有启动。");
    return `ws://127.0.0.1:${this.port}${this.path}`;
  }

  private async status(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.url !== this.path || request.headers.authorization !== `Bearer ${this.token}`) {
      response.writeHead(401).end("浏览器转发凭据无效。");
      return;
    }
    try {
      if (this.closed) throw new Error("浏览器转发会话已结束。");
      this.check();
      await this.runtime.desktop.request("/api/health");
      // 浏览器命令的输出和它写的快照文件先送到这里，把 Hob 填进页面的密码抹掉再还给命令行（密码不出 Hob 进程）
      if (request.method === "POST") {
        const body = await readJsonBody(request, 16 * 1024 * 1024) as { texts?: unknown };
        const secrets = filledSecretsFor(this.runtime, this.screen);
        const texts = Array.isArray(body.texts) ? body.texts : [];
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ texts: texts.map((text) => typeof text === "string" ? redactSecrets(text, secrets) : text) }));
        return;
      }
      response.writeHead(200).end("ok");
    } catch (error) {
      response.writeHead(409, { "content-type": "text/plain; charset=utf-8" }).end(error instanceof Error ? error.message : String(error));
    }
  }

  private reject(socket: Duplex, status: string, message: string): void {
    if (socket.destroyed) return;
    const body = Buffer.from(message);
    socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${body.byteLength}\r\n\r\n`);
    socket.write(body);
    socket.destroy();
  }

  private async upgrade(request: import("node:http").IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== this.path) { socket.destroy(); return; }
    const authorization = request.headers.authorization;
    if (authorization !== `Bearer ${this.token}`) { this.reject(socket, "401 Unauthorized", "浏览器转发凭据无效。"); return; }
    if (this.closed) { this.reject(socket, "410 Gone", "浏览器转发会话已结束。"); return; }

    let release: Release | undefined;
    let upstream: WebSocket | undefined;
    const pending: RelayConnection = { socket, release: () => release?.() };
    this.pending.add(pending);
    try {
      release = this.claim();
      const started = await (await this.runtime.desktop.request(`/api/screens/${encodeURIComponent(this.screen)}/browser/start`, { method: "POST" })).json() as { cdp?: unknown };
      if (started.cdp !== `/cdp/${this.screen}`) throw new Error("云桌面返回了无效的浏览器地址。");
      const connection = this.runtime.desktop.connection();
      const endpoint = new URL(started.cdp, connection.url);
      endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
      upstream = new WebSocket(endpoint.toString(), { headers: { Authorization: `Bearer ${connection.token}` }, perMessageDeflate: false });
      pending.upstream = upstream;
      await new Promise<void>((resolve, reject) => {
        const fail = (error: Error) => { upstream?.off("open", ready); reject(error); };
        const ready = () => { upstream?.off("error", fail); resolve(); };
        upstream!.once("error", fail);
        upstream!.once("open", ready);
      });
      if (this.closed || socket.destroyed) throw new Error("浏览器转发会话已结束。");
      this.check();
      this.pending.delete(pending);
      const connectionState: RelayConnection = { upstream, release };
      this.sockets.add(connectionState);
      this.wss.handleUpgrade(request, socket, head, (client) => {
        connectionState.client = client;
        const close = () => {
          if (!this.sockets.delete(connectionState)) return;
          connectionState.release();
          client.close();
          upstream?.close();
        };
        client.on("message", (data, binary) => {
          if (upstream?.readyState === WebSocket.OPEN) upstream.send(data, { binary });
        });
        upstream?.on("message", (data, binary) => {
          if (client.readyState === WebSocket.OPEN) client.send(data, { binary });
        });
        client.once("close", close);
        client.once("error", close);
        upstream?.once("close", close);
        upstream?.once("error", close);
      });
    } catch (error) {
      this.pending.delete(pending);
      release?.();
      upstream?.close();
      if (!socket.destroyed) this.reject(socket, "409 Conflict", error instanceof Error ? error.message : String(error));
    }
  }

  private closeConnections(): void {
    for (const connection of [...this.pending]) {
      connection.release();
      connection.socket?.destroy();
      connection.upstream?.close();
    }
    this.pending.clear();
    for (const connection of [...this.sockets]) {
      connection.release();
      connection.client?.close(4001, TAKEN);
      connection.upstream?.close();
    }
    this.sockets.clear();
  }

  async dispose(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    this.closeConnections();
    this.wss.close();
    if (this.port !== undefined) await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

export interface PlaywrightCliEnvironment {
  PLAYWRIGHT_MCP_CDP_ENDPOINT: string;
  PLAYWRIGHT_MCP_CDP_HEADERS: string;
  PLAYWRIGHT_CLI_SESSION: string;
  HOB_PLAYWRIGHT_CACHE_HOME: string;
}

export { scrubSubprocessEnv };

export function browserShellEnv(
  env: NodeJS.ProcessEnv,
  cli?: PlaywrightCliEnvironment,
  memory: MemoryRegistry = memoryRegistry,
): NodeJS.ProcessEnv {
  const result = scrubSubprocessEnv(env, memory);
  for (const key of [
    "PLAYWRIGHT_MCP_CDP_ENDPOINT",
    "PLAYWRIGHT_MCP_CDP_HEADERS",
    "PLAYWRIGHT_CLI_SESSION",
    "HOB_PLAYWRIGHT_CACHE_HOME",
    "PWTEST_DAEMON_SESSION_DIR",
  ]) delete result[key];
  return { ...result, ...cli };
}

export class DesktopToolSession {
  private relay?: BrowserRelay;
  private readonly active = new Set<Promise<unknown>>();
  private disposed = false;
  private inUse = false;
  private connectionCount = 0;
  private readonly sessionName = `hob-${randomBytes(12).toString("hex")}`;

  constructor(
    private readonly runtime: HobRuntime,
    private readonly assistantId: string,
    private readonly canSeeImages: boolean | (() => boolean) = false,
    private readonly jobTitle?: string,
    private readonly router = false,
    private readonly screenshotDir = join(runtime.home, "assistants", assistantId, "work", "screenshots"),
    private readonly user?: DesktopToolUser,
  ) {}

  private get screen(): string { return desktopProfile(this.assistantId); }
  private get cacheDir(): string { return join(this.runtime.home, "cache", "playwright", this.sessionName); }
  private get screenUser(): DesktopScreenUser {
    return {
      assistantId: this.assistantId,
      ...(this.user?.jobId ? { jobId: this.user.jobId } : {}),
      place: this.user?.place ? { ...this.user.place } : {},
    };
  }

  private check(): void {
    if (this.disposed) throw new Error("任务已结束。");
    const desktop = this.runtime.desktop.view();
    if (!desktop.enabled || !desktop.url || !desktop.tokenConfigured) throw new Error("云桌面没有开启。");
    if (this.runtime.desktopControl.state("", this.screen).taken) throw new Error(TAKEN);
    const sessions = jobConnections.get(this.runtime)?.get(this.screen) ?? [];
    for (const [session, entry] of sessions) {
      if (session === this || !session.inUse || !entry.title) continue;
      throw new Error(`任务「${entry.title}」正在用浏览器，等它做完，或者用 reply_job 让它停下来。`);
    }
  }

  private claim(): Release {
    this.check();
    this.connectionCount += 1;
    this.inUse = true;
    let sessions = jobConnections.get(this.runtime);
    if (!sessions) jobConnections.set(this.runtime, sessions = new Map());
    let screenSessions = sessions.get(this.screen);
    if (!screenSessions) sessions.set(this.screen, screenSessions = new Map());
    const added = !screenSessions.has(this);
    screenSessions.set(this, { title: this.jobTitle ?? "", user: this.screenUser });
    if (added) this.runtime.desktopEvents?.emit();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.connectionCount -= 1;
      if (this.connectionCount) return;
      this.inUse = false;
      const current = jobConnections.get(this.runtime)?.get(this.screen);
      const removed = current?.delete(this) ?? false;
      if (current && !current.size) jobConnections.get(this.runtime)?.delete(this.screen);
      if (removed) this.runtime.desktopEvents?.emit();
    };
  }

  /** Prepare the per-session environment injected into every bash invocation. */
  async preparePlaywrightCli(): Promise<PlaywrightCliEnvironment> {
    if (this.disposed) throw new Error("任务已结束。");
    const desktop = this.runtime.desktop.view();
    if (!desktop.enabled || !desktop.url || !desktop.tokenConfigured) throw new Error("云桌面没有开启。");
    this.relay ??= new BrowserRelay(this.runtime, this.screen, () => this.check(), () => this.claim());
    const relay = await this.relay.start();
    return {
      PLAYWRIGHT_MCP_CDP_ENDPOINT: relay.endpoint,
      PLAYWRIGHT_MCP_CDP_HEADERS: `Authorization: Bearer ${relay.token}`,
      PLAYWRIGHT_CLI_SESSION: this.sessionName,
      HOB_PLAYWRIGHT_CACHE_HOME: this.cacheDir,
    };
  }

  async withCurrentPage<T>(run: (page: Page) => Promise<T>): Promise<T> {
    const handle = await this.openCurrentPage();
    try { return await run(handle.page); } finally { await handle.close(); }
  }

  /**
   * 连上当前页面交给调用方，调用方用完调 close 断开。withCurrentPage 是用完就断；要连着不断的用这个
   * （挂着 WebAuthn 虚拟认证器等网站发起验证：认证器跟着 CDP 会话走，断了就没了）。
   * 连着期间这块屏幕算这个会话在用；用户接管云桌面时转发入口会断开连接，页面也就跟着没了。
   */
  async openCurrentPage(): Promise<{ page: Page; browser: Browser; close: () => Promise<void> }> {
    if (this.disposed) throw new Error("任务已结束。");
    this.check();
    this.relay ??= new BrowserRelay(this.runtime, this.screen, () => this.check(), () => this.claim());
    const relay = await this.relay.start();
    const browser = await chromium.connectOverCDP(relay.endpoint, { headers: { Authorization: `Bearer ${relay.token}` } });
    try {
      this.check();
      const pages = browser.contexts().flatMap((context) => context.pages());
      // 浏览器刚启动、一个标签页都没有时开一个空白页：后面的人看到的是 about:blank，会按「先打开登录页」处理
      const page = await currentPage(pages) ?? await browser.contexts()[0]?.newPage();
      if (!page) throw new Error("云桌面里没有打开的页面。");
      let closed = false;
      return {
        page,
        browser,
        close: async () => {
          if (closed) return;
          closed = true;
          await browser.close().catch(() => {});
        },
      };
    } catch (error) {
      await browser.close().catch(() => {});
      throw error;
    }
  }

  /** 非网页设备操作仍由任务使用桌面工具。 */
  tools(canSeeImages = this.canSeeImages): ToolDefinition<any, any>[] {
    const make = (name: string, label: string, description: string, parameters: any, run: (params: any, signal?: AbortSignal) => Promise<string | Buffer>): ToolDefinition<any, any> => ({
      name, label, description, parameters,
      execute: async (_id, params, signal) => {
        const operation = (async () => {
          try {
            this.check();
            signal?.throwIfAborted();
            const value = await run(params ?? {}, signal);
            signal?.throwIfAborted();
            if (!Buffer.isBuffer(value)) return { content: [{ type: "text" as const, text: value }], details: undefined };
            const dir = resolve(this.screenshotDir);
            mkdirSync(dir, { recursive: true });
            const files = readdirSync(dir).filter((name) => /^\d{8}T\d{9}\.png$/.test(name)).sort();
            const last = files.at(-1);
            const lastTime = last ? Date.parse(`${last.slice(0, 4)}-${last.slice(4, 6)}-${last.slice(6, 8)}T${last.slice(9, 11)}:${last.slice(11, 13)}:${last.slice(13, 15)}.${last.slice(15, 18)}Z`) : 0;
            let time = Math.max(Date.now(), lastTime + 1);
            let path: string;
            while (true) {
              path = join(dir, `${new Date(time++).toISOString().replace(/[-:.Z]/g, "")}.png`);
              try { writeFileSync(path, value, { flag: "wx" }); break; }
              catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
            }
            const saved = readdirSync(dir).filter((name) => /^\d{8}T\d{9}\.png$/.test(name)).sort();
            for (const name of saved.slice(0, -20)) unlinkSync(join(dir, name));
            const send = this.router ? "使用 send_file 发送" : "在 report 时放进 files";
            if (!(typeof canSeeImages === "function" ? canSeeImages() : canSeeImages)) return { content: [{ type: "text" as const, text: `当前模型无法查看图片。截图已保存到 ${path}：要发送给用户，${send}。` }], details: undefined };
            return { content: [{ type: "image" as const, data: value.toString("base64"), mimeType: "image/png" }, { type: "text" as const, text: `截图已保存到 ${path}。要发送给用户，${send}。` }], details: undefined };
          } catch (error) {
            return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], details: undefined, isError: true };
          }
        })();
        this.active.add(operation);
        try { return await operation; } finally { this.active.delete(operation); }
      },
    });
    const bounded = (signal?: AbortSignal, ms = 10_000) => {
      const timeout = AbortSignal.timeout(ms);
      return signal ? AbortSignal.any([signal, timeout]) : timeout;
    };
    return [
      make("desktop_screenshot", "桌面截图", "截取整个云桌面。", Type.Object({}), async (_params, signal) => {
        await this.runtime.desktop.request(`/api/screens/${this.screen}/start`, { method: "POST", signal: bounded(signal) });
        this.check();
        signal?.throwIfAborted();
        return Buffer.from(await (await this.runtime.desktop.request(`/api/screens/${this.screen}/screenshot`, { signal: bounded(signal) })).arrayBuffer());
      }),
      make("desktop_action", "操作桌面", "按顺序执行桌面动作：click、move、drag、type、key、scroll、wait。", Type.Object({ actions: Type.Array(action, { minItems: 1, maxItems: 100 }) }), async ({ actions }, signal) => {
        await this.runtime.desktop.request(`/api/screens/${this.screen}/start`, { method: "POST", signal: bounded(signal) });
        const health = await (await this.runtime.desktop.request("/api/health", { signal: bounded(signal) })).json() as { screens: { id: string; browserRunning: boolean }[] };
        this.check();
        signal?.throwIfAborted();
        if (health.screens.some((item) => item.id === this.screen && item.browserRunning)) await this.runtime.desktop.request(`/api/screens/${this.screen}/browser/focus`, { method: "POST", signal: bounded(signal) });
        this.check();
        signal?.throwIfAborted();
        await this.runtime.desktop.request(`/api/screens/${this.screen}/input`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actions }), signal: bounded(signal, 60_000) });
        return "桌面操作已完成。";
      }),
    ];
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await Promise.allSettled([...this.active]);
    await this.relay?.dispose();
    await closePlaywrightSessions(this.cacheDir).catch((error) => console.error("关闭浏览器命令会话失败：", error));
    this.relay = undefined;
  }
}

/** 无效或过长的助手 id 用稳定哈希。 */
export function desktopProfile(assistantId: string): string {
  return /^[a-z0-9-]{1,64}$/.test(assistantId) ? assistantId : `p-${createHash("sha256").update(assistantId).digest("hex").slice(0, 62)}`;
}

/**
 * 用户正在看的那个标签页。Playwright 列出的页面顺序和 Chrome 的 Target.getTargets 顺序都不可靠，不能用位置当「当前页面」。
 * 前台标签页 document.hasFocus() 为 true（headless Chrome 里也只能靠它：visibilityState 全是 visible）；
 * 窗口本身没有焦点时（用户在看别的窗口）退到可见的标签页；都没有就取最后一个。
 */
export async function currentPage(pages: Page[]): Promise<Page | undefined> {
  const states: Array<{ page: Page; focus: boolean; visible: boolean }> = [];
  for (const page of pages) {
    states.push({
      page,
      ...(await Promise.race([
        page.evaluate(pageFunction(() => ({ focus: document.hasFocus(), visible: document.visibilityState === "visible" }))).catch(() => ({ focus: false, visible: false })),
        new Promise<{ focus: false; visible: false }>((resolve) => setTimeout(() => resolve({ focus: false, visible: false }), 2_000)),
      ])),
    });
  }
  return states.find((state) => state.focus)?.page ?? states.find((state) => state.visible)?.page ?? pages.at(-1);
}

/** 在云桌面里打开（或提到最前）指定屏幕的浏览器，供用户接管并手动登录。 */
export async function openDesktopBrowserScreen(runtime: HobRuntime, screenId: string): Promise<void> {
  await runtime.desktopScreens.ensureScreenReady(screenId, "browser");
  await runtime.desktop.request(`/api/screens/${encodeURIComponent(screenId)}/browser/focus`, { method: "POST" });
}

/** 在云桌面里打开（或提到最前）这个助手的主屏浏览器，供用户接管并手动登录。 */
export async function openDesktopBrowser(runtime: HobRuntime, assistantId: string): Promise<void> {
  await openDesktopBrowserScreen(runtime, runtime.desktopScreens.primaryScreenId(assistantId));
}

export async function availableDesktopTools(
  runtime: HobRuntime,
  profile: string,
  canSeeImages: boolean,
  jobTitle?: string,
  screenshotDir?: string,
  user?: DesktopToolUser,
): Promise<DesktopToolSession | undefined> {
  const desktop = runtime.desktop.view();
  if (!desktop.enabled || !desktop.url || !desktop.tokenConfigured) return undefined;
  return new DesktopToolSession(runtime, profile, canSeeImages, jobTitle, false, screenshotDir, user);
}
