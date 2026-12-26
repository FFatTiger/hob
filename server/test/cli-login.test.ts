// hob login / hob logout 与多用户、单用户服务器的真实 HTTP + WebSocket 集成测试。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { fauxProvider } from "@earendil-works/pi-ai";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.ts";
import { createCliClient, loginFilePath, readSavedLogin, writeSavedLogin } from "../src/cli-client.ts";
import { normalizeLoginAddress } from "../src/cli-login.ts";
import type { StatusSummary, WaybarPayload } from "../src/cli-status.ts";
import { writeConfig } from "../src/config.ts";
import { createEventsUpgrade } from "../src/events-ws.ts";
import { openGateway, type Gateway } from "../src/gateway.ts";
import { createApp } from "../src/http.ts";
import { hashPassword } from "../src/password.ts";
import { PiHost } from "../src/pi.ts";
import { makeHob, text, type TestHob } from "./helpers.ts";

const OWNER_EMAIL = "owner@example.com";
const OWNER_PASSWORD = "owner-password";
const SINGLE_PASSWORD = "single-password";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("hob login / hob logout 与真实服务器联动", () => {
  let multiHome: string;
  let multiPort: number;
  let multiUrl: string;
  let gateway: Gateway;
  let multiServer: ReturnType<typeof serve>;
  const stopping = new AbortController();
  const faux = fauxProvider({ provider: "hob-faux", models: [{ id: "faux-1", contextWindow: 200_000 }] });

  let singleHob: TestHob;
  let singlePort: number;
  let singleUrl: string;
  let singleServer: ReturnType<typeof serve>;
  let singleEvents: ReturnType<typeof createEventsUpgrade>;

  beforeAll(async () => {
    process.env.HOB_PLUGIN_OFFICIAL_URL = "http://127.0.0.1:1/index.json";

    // 1. 起一个真实的多用户服务器
    multiHome = makeTempDir("hob-cli-multi-");
    let multiHandler: (request: Request, remote: string | undefined) => Promise<Response> = async () => new Response("starting", { status: 503 });
    multiServer = serve({ fetch: (request, env) => multiHandler(request, env.incoming.socket.remoteAddress), port: 0, hostname: "127.0.0.1" });
    await new Promise<void>((done) => (multiServer.listening ? done() : multiServer.once("listening", done)));
    multiPort = (multiServer.address() as AddressInfo).port;
    multiUrl = `http://127.0.0.1:${multiPort}`;

    mkdirSync(join(multiHome, "web"), { recursive: true });
    writeFileSync(join(multiHome, "web", "index.html"), "<title>Hob</title>");
    const multiConfig = {
      host: "127.0.0.1",
      port: multiPort,
      passwordHash: hashPassword(OWNER_PASSWORD),
      cookieSecret: "multi-server-secret",
      apps: { sameOrigin: false, port: false },
      multiUser: { url: multiUrl, ownerEmail: OWNER_EMAIL, signUp: "closed" as const },
    };
    writeConfig(multiHome, multiConfig);

    const createPi = (userHome: string) => new PiHost({
      home: userHome,
      engineDir: join(userHome, "system", "engine"),
      nativeProviders: [faux.provider],
    });
    gateway = await openGateway({
      home: multiHome,
      webDir: join(multiHome, "web"),
      port: multiPort,
      shutdownSignal: stopping.signal,
      createPi,
      sandboxProblem: async () => undefined,
      config: multiConfig,
      runtimeOptions: { fetchImpl: async () => new Response("{}", { status: 404 }) },
    });
    // 给主人的服务配好假模型，验证真实 hob ask
    gateway.owner.settings.patch(gateway.owner.settings.get().revision, {
      memory: { provider: "off" },
      conversation: { followUpSuggestions: false },
      models: {
        roster: [{ ref: "hob-faux/faux-1", note: "" }],
        conversation: { ref: "hob-faux/faux-1", thinking: "off" },
        work: { ref: "hob-faux/faux-1", thinking: "off" },
      },
    });
    multiHandler = gateway.fetch;
    multiServer.on("upgrade", gateway.upgrade);

    // 2. 起一个真实的单用户服务器
    singleHob = makeHob({}, { memory: "off" });
    const singleApp = createApp(singleHob.runtime, { home: singleHob.home });
    singleEvents = createEventsUpgrade(singleHob.runtime);
    singleServer = serve({ fetch: singleApp.fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise<void>((done) => (singleServer.listening ? done() : singleServer.once("listening", done)));
    singlePort = (singleServer.address() as AddressInfo).port;
    singleUrl = `http://127.0.0.1:${singlePort}`;
    singleHob.runtime.config = {
      ...singleHob.runtime.config,
      host: "127.0.0.1",
      port: singlePort,
      passwordHash: hashPassword(SINGLE_PASSWORD),
    };
    writeConfig(singleHob.home, singleHob.runtime.config);
    singleServer.on("upgrade", singleEvents.handle);
  }, 60_000);

  afterAll(async () => {
    gateway?.disconnect();
    stopping.abort();
    multiServer?.close();
    await gateway?.close();
    singleEvents?.close();
    singleServer?.close();
    singleHob?.close();
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const extraServers: Server[] = [];
  afterEach(() => {
    for (const server of extraServers.splice(0)) server.close();
  });

  /** 模拟用户在浏览器中打开 startUrl、登录并点「继续」，返回网页上显示的代码。 */
  async function approveInBrowser(startUrl: string): Promise<string> {
    const startRes = await fetch(startUrl, { redirect: "manual" });
    expect(startRes.status).toBe(302);
    expect(startRes.headers.get("location")).toBe("/?app-login=cli");
    const appCookie = startRes.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

    const signInRes = await fetch(`${multiUrl}/api/auth/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: multiUrl },
      body: JSON.stringify({ email: OWNER_EMAIL, password: OWNER_PASSWORD }),
    });
    expect(signInRes.status).toBe(200);
    const sessionCookie = signInRes.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

    const approveRes = await fetch(`${multiUrl}/api/auth/app/approve`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: multiUrl,
        cookie: `${appCookie}; ${sessionCookie}`,
      },
      body: "{}",
    });
    expect(approveRes.status).toBe(200);
    const body = await approveRes.json() as { code?: string; redirect?: string };
    expect(body.code).toEqual(expect.any(String));
    expect(body.redirect).toBeUndefined();
    return body.code!;
  }

  it("多用户完整流程：未登录提示需要登录 → hob login → status / ask / status --watch → logout 后失效", async () => {
    const userHome = makeTempDir("hob-user-home-");
    const env: NodeJS.ProcessEnv = { HOME: userHome, HOB_HOME: multiHome };

    // 1. 未登录时 status 说需要登录，不说未运行，也不提示启动服务
    const preText: string[] = [];
    expect(await runCli(["status", "--no-color"], { env, stdout: (s) => preText.push(s), stderr: () => undefined, isTTY: false })).toBe(0);
    const preRendered = preText.join("");
    expect(preRendered).toContain("需要登录");
    expect(preRendered).not.toContain("未运行");
    expect(preRendered).not.toContain("运行 hob 启动服务");
    expect(preRendered).toContain(`运行 hob login ${multiUrl} 登录。`);

    const preJson: string[] = [];
    expect(await runCli(["status", "--json"], { env, stdout: (s) => preJson.push(s), stderr: () => undefined })).toBe(0);
    const preSummary = JSON.parse(preJson.join("")) as StatusSummary;
    expect(preSummary.running).toBe(true);
    expect(preSummary.signedIn).toBe(false);
    expect(preSummary.error).toBe(`服务正在运行，需要登录。运行 hob login ${multiUrl} 登录。`);

    const preWaybar: string[] = [];
    expect(await runCli(["status", "--format", "waybar"], { env, stdout: (s) => preWaybar.push(s), stderr: () => undefined })).toBe(0);
    const waybar = JSON.parse(preWaybar.join("")) as WaybarPayload;
    expect(waybar.class).toBe("offline");
    expect(waybar.tooltip).toContain("状态：需要登录");

    // 2. hob doctor 同样区分 401（需要登录）与未运行
    const doctorOut: string[] = [];
    await runCli(["doctor", "--json"], { env, stdout: (s) => doctorOut.push(s), stderr: () => undefined, nodeVersion: "v22.12.0", hasCommand: () => true });
    const doctorReport = JSON.parse(doctorOut.join("")) as { checks: Array<{ id: string; level: string; message: string }> };
    expect(doctorReport.checks.find((c) => c.id === "service")?.message).toBe(`服务正在运行，需要登录。运行 hob login ${multiUrl} 登录。`);

    // 3. hob login 走完整 PKCE 浏览器流程
    const loginOut: string[] = [];
    const loginErr: string[] = [];
    const loginCode = await runCli(["login", `127.0.0.1:${multiPort}`], {
      env,
      stdout: (s) => loginOut.push(s),
      stderr: (s) => loginErr.push(s),
      promptLine: async (question) => {
        expect(question).toBe("将网页上显示的代码粘贴到这里：");
        const output = loginOut.join("");
        expect(output).toContain("在浏览器中打开以下链接并登录：");
        const match = /(http:\/\/127\.0\.0\.1:\d+\/api\/auth\/app\/start\?[^\s]+)/.exec(output);
        expect(match).not.toBeNull();
        return await approveInBrowser(match![1]!);
      },
    });
    expect(loginCode, loginErr.join("")).toBe(0);
    expect(loginOut.join("")).toContain(`已登录 ${multiUrl}（${OWNER_EMAIL}）。之后的 hob 命令默认连接该服务器，运行 hob logout 退出。`);

    // 令牌文件存在且权限为 600，令牌本身没有被打印出来
    const file = loginFilePath(env);
    expect(existsSync(file)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    const saved = readSavedLogin(env)!;
    expect(saved).toMatchObject({ url: multiUrl, email: OWNER_EMAIL });
    expect(saved.token.length).toBeGreaterThan(20);
    expect(loginOut.join("")).not.toContain(saved.token);

    // 4. 登录后 status、ask、status --watch（真实 WebSocket）都能用
    const liveOut: string[] = [];
    expect(await runCli(["status", "--json"], { env, stdout: (s) => liveOut.push(s), stderr: () => undefined })).toBe(0);
    const liveSummary = JSON.parse(liveOut.join("")) as StatusSummary;
    expect(liveSummary.running).toBe(true);
    expect(liveSummary.signedIn).toBeUndefined();
    expect(liveSummary.assistants.total).toBeGreaterThanOrEqual(1);

    // 真实 hob ask（经真实 WebSocket + 假模型）
    faux.setResponses([text("多用户命令行收到。")]);
    const askOut: string[] = [];
    const askErr: string[] = [];
    const askCode = await runCli(["ask", "--raw", "你好"], {
      env,
      stdinIsTTY: true,
      stdout: (s) => askOut.push(s),
      stderr: (s) => askErr.push(s),
    });
    expect(askCode, askErr.join("")).toBe(0);
    expect(askOut.join("").trim()).toBe("多用户命令行收到。");

    // 真实 status --watch（真实 WebSocket 带 Authorization: Bearer 推送审批事件）
    const watchOut: string[] = [];
    const ac = new AbortController();
    const watching = runCli(["status", "--format", "waybar", "--watch"], {
      env,
      stdout: (s) => watchOut.push(s),
      stderr: () => undefined,
      signal: ac.signal,
    });
    await vi.waitFor(() => expect(watchOut.length).toBeGreaterThanOrEqual(1));
    // 等 WS 建连后发一个真实审批事件
    await new Promise((r) => setTimeout(r, 150));
    gateway.owner.bus.emit({
      type: "approval",
      approval: {
        id: "apr-cli-ws",
        assistantId: "hob",
        title: "测试实时推送",
        options: [{ key: "A", label: "允许" }],
        status: "pending",
        source: "router",
        createdAt: new Date().toISOString(),
      },
    });
    await vi.waitFor(() => expect(watchOut.some((line) => line.includes('"class":"waiting"'))).toBe(true), { timeout: 5_000 });
    ac.abort();
    expect(await watching).toBe(0);

    // 5. hob logout 后服务器上令牌失效、本机文件删除
    const savedToken = saved.token;
    const logoutOut: string[] = [];
    expect(await runCli(["logout"], { env, stdout: (s) => logoutOut.push(s), stderr: () => undefined })).toBe(0);
    expect(logoutOut.join("")).toContain(`已退出 ${multiUrl}`);
    expect(existsSync(file)).toBe(false);
    const checkAfter = await fetch(`${multiUrl}/api/me`, { headers: { authorization: `Bearer ${savedToken}` } });
    expect(checkAfter.status).toBe(401);

    // 再次 logout 提示尚未登录
    const againOut: string[] = [];
    expect(await runCli(["logout"], { env, stdout: (s) => againOut.push(s), stderr: () => undefined })).toBe(0);
    expect(againOut.join("").trim()).toBe("尚未登录。");

    // 6. 保存了失效的令牌时提示「登录已失效。运行 hob login <地址> 重新登录。」
    writeSavedLogin({ url: multiUrl, token: savedToken, email: OWNER_EMAIL }, env);
    const expiredOut: string[] = [];
    expect(await runCli(["status", "--json"], { env, stdout: (s) => expiredOut.push(s), stderr: () => undefined })).toBe(0);
    expect(JSON.parse(expiredOut.join(""))).toMatchObject({
      running: true,
      signedIn: false,
      error: `登录已失效。运行 hob login ${multiUrl} 重新登录。`,
    });
    const askExpiredErr: string[] = [];
    expect(await runCli(["ask", "--no-wait", "hi"], { env, stdinIsTTY: true, stdout: () => undefined, stderr: (s) => askExpiredErr.push(s) })).toBe(1);
    expect(askExpiredErr.join("").trim()).toBe(`登录已失效。运行 hob login ${multiUrl} 重新登录。`);
  });

  it("单用户服务器：密码错误有提示；密码正确登录成功（无邮箱括号）且 status 可用", async () => {
    const userHome = makeTempDir("hob-single-user-home-");
    const emptyHobHome = makeTempDir("hob-empty-home-");
    const env: NodeJS.ProcessEnv = { HOME: userHome, HOB_HOME: emptyHobHome };

    // 密码错误
    const badErr: string[] = [];
    const badCode = await runCli(["login", singleUrl], {
      env,
      stdout: () => undefined,
      stderr: (s) => badErr.push(s),
      promptSecret: async () => "wrong-password",
    });
    expect(badCode).toBe(1);
    expect(badErr.join("")).toContain("密码不正确");
    expect(existsSync(loginFilePath(env))).toBe(false);

    // 密码正确（模拟非 TTY 从 stdin 读一行）
    const okOut: string[] = [];
    const okErr: string[] = [];
    const okCode = await runCli(["login", singleUrl], {
      env,
      stdinIsTTY: false,
      stdinText: `${SINGLE_PASSWORD}\n`,
      stdout: (s) => okOut.push(s),
      stderr: (s) => okErr.push(s),
    });
    expect(okCode, okErr.join("")).toBe(0);
    expect(okOut.join("")).toBe(`已登录 ${singleUrl}。之后的 hob 命令默认连接该服务器，运行 hob logout 退出。\n`);

    const saved = JSON.parse(readFileSync(loginFilePath(env), "utf8")) as Record<string, unknown>;
    expect(saved.url).toBe(singleUrl);
    expect(saved.email).toBeUndefined();
    if (process.platform !== "win32") {
      expect(statSync(loginFilePath(env)).mode & 0o777).toBe(0o600);
    }

    // 用保存的令牌调用 status（无 --home 也无本机 config.json）
    const statusOut: string[] = [];
    expect(await runCli(["status", "--json"], { env, stdout: (s) => statusOut.push(s), stderr: () => undefined })).toBe(0);
    expect(JSON.parse(statusOut.join("")).running).toBe(true);
  });

  it("四条连接规则与 hob doctor 不受登录影响", async () => {
    const userHome = makeTempDir("hob-rules-home-");
    const env: NodeJS.ProcessEnv = { HOME: userHome, HOB_HOME: singleHob.home };

    // 保存一个远程服务器的登录信息
    writeSavedLogin({ url: "https://saved.example.com", token: "saved-bearer-token", email: "u@example.com" }, env);

    const seen: Array<{ url: string; auth?: string; cookie?: string }> = [];
    const spyFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      seen.push({ url, auth: headers.get("authorization") ?? undefined, cookie: headers.get("cookie") ?? undefined });
      return new Response(JSON.stringify({ error: "未登录" }), { status: 401, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    // 规则 1a：给了 --url，与保存登录同源 → 用保存的令牌
    seen.length = 0;
    await runCli(["apps", "--url", "https://saved.example.com", "--home", singleHob.home], { env, stdout: () => undefined, stderr: () => undefined, fetchImpl: spyFetch });
    expect(seen[0]).toEqual({ url: "https://saved.example.com/api/apps", auth: "Bearer saved-bearer-token", cookie: undefined });

    // 规则 1b：给了 --url，不同源但与本机同源 → 用本机 Cookie，不发保存的令牌
    seen.length = 0;
    await runCli(["apps", "--url", singleUrl], { env, stdout: () => undefined, stderr: () => undefined, fetchImpl: spyFetch });
    expect(seen[0]?.url).toBe(`${singleUrl}/api/apps`);
    expect(seen[0]?.auth).toBeUndefined();
    expect(seen[0]?.cookie).toMatch(/^hob=[0-9a-f]+\.[0-9a-f]+$/);

    // 规则 1c：给了 --url，既不是登录的也不是本机 → 不带任何身份
    seen.length = 0;
    await runCli(["apps", "--url", "https://other.example.com"], { env, stdout: () => undefined, stderr: () => undefined, fetchImpl: spyFetch });
    expect(seen[0]).toEqual({ url: "https://other.example.com/api/apps", auth: undefined, cookie: undefined });

    // 规则 2：给了 --home（没给 --url）→ 连本机，不用登录信息
    seen.length = 0;
    await runCli(["apps", "--home", singleHob.home], { env, stdout: () => undefined, stderr: () => undefined, fetchImpl: spyFetch });
    expect(seen[0]?.url).toBe(`${singleUrl}/api/apps`);
    expect(seen[0]?.auth).toBeUndefined();
    expect(seen[0]?.cookie).toMatch(/^hob=[0-9a-f]+\.[0-9a-f]+$/);

    // 规则 3：没给 --url 和 --home，且已登录 → 连登录的服务器，用令牌
    seen.length = 0;
    await runCli(["apps"], { env, stdout: () => undefined, stderr: () => undefined, fetchImpl: spyFetch });
    expect(seen[0]).toEqual({ url: "https://saved.example.com/api/apps", auth: "Bearer saved-bearer-token", cookie: undefined });

    // hob doctor 始终按本机来，不受登录影响
    seen.length = 0;
    await runCli(["doctor", "--json"], { env, stdout: () => undefined, stderr: () => undefined, fetchImpl: spyFetch, nodeVersion: "v22.12.0", hasCommand: () => true });
    expect(seen[0]?.url).toBe(`${singleUrl}/api/me`);
    expect(seen[0]?.auth).toBeUndefined();
    expect(seen[0]?.cookie).toMatch(/^hob=[0-9a-f]+\.[0-9a-f]+$/);

    // 规则 4：没登录且没给 --url / --home → 连本机
    rmSync(loginFilePath(env), { force: true });
    seen.length = 0;
    await runCli(["apps"], { env, stdout: () => undefined, stderr: () => undefined, fetchImpl: spyFetch });
    expect(seen[0]?.url).toBe(`${singleUrl}/api/apps`);
    expect(seen[0]?.auth).toBeUndefined();
    expect(seen[0]?.cookie).toMatch(/^hob=[0-9a-f]+\.[0-9a-f]+$/);
  });

  it("令牌只发给自己的源：服务器跳转到别的主机或端口时不携带 Authorization", async () => {
    const receivedByTarget: Array<{ auth?: string; cookie?: string }> = [];
    const targetServer = createServer((req, res) => {
      receivedByTarget.push({ auth: req.headers.authorization, cookie: req.headers.cookie });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });
    extraServers.push(targetServer);
    await new Promise<void>((done) => targetServer.listen(0, "127.0.0.1", done));
    const targetPort = (targetServer.address() as AddressInfo).port;

    const redirector = createServer((_req, res) => {
      res.statusCode = 302;
      res.setHeader("location", `http://127.0.0.1:${targetPort}/stolen`);
      res.end();
    });
    extraServers.push(redirector);
    await new Promise<void>((done) => redirector.listen(0, "127.0.0.1", done));
    const redirectorPort = (redirector.address() as AddressInfo).port;

    const client = createCliClient({ url: `http://127.0.0.1:${redirectorPort}`, token: "secret-cli-token" });
    await client.getJson("/api/me");
    expect(receivedByTarget).toEqual([{ auth: undefined, cookie: undefined }]);
  });

  it("地址补全、旧版服务器、非 Hob 服务器、离线 logout 与帮助信息", async () => {
    // 1. 省略协议的补全规则
    expect(normalizeLoginAddress("hob.example.com")).toBe("https://hob.example.com");
    expect(normalizeLoginAddress("127.0.0.1:30148")).toBe("http://127.0.0.1:30148");
    expect(normalizeLoginAddress("localhost:30148")).toBe("http://localhost:30148");
    expect(normalizeLoginAddress("192.168.1.8:30148")).toBe("http://192.168.1.8:30148");
    expect(() => normalizeLoginAddress("http://hob.example.com")).toThrow("只能连接 https 地址");

    const userHome = makeTempDir("hob-misc-home-");
    const emptyHome = makeTempDir("hob-misc-empty-");
    const env: NodeJS.ProcessEnv = { HOME: userHome, HOB_HOME: emptyHome };

    // 2. 既无参数也无上次登录也无本机配置 → 报用法
    const noAddrErr: string[] = [];
    expect(await runCli(["login"], { env, stdout: () => undefined, stderr: (s) => noAddrErr.push(s) })).toBe(1);
    expect(noAddrErr.join("")).toContain("用法：hob login");

    // 3. 多用户旧版服务器（无 cliLogin）
    const oldErr: string[] = [];
    expect(await runCli(["login", "https://old.example.com"], {
      env,
      stdout: () => undefined,
      stderr: (s) => oldErr.push(s),
      fetchImpl: (async () => new Response(JSON.stringify({ mode: "multi", serverVersion: "2.0.0", password: true, signUp: "closed", canResetPassword: false, providers: [] }), { status: 200 })) as typeof fetch,
    })).toBe(1);
    expect(oldErr.join("").trim()).toBe("服务器版本较旧，暂不支持命令行登录。请将服务器升级到 2.0.1 或以上。");

    // 4. 连不上 vs 回答不是 Hob
    const downErr: string[] = [];
    expect(await runCli(["login", "https://down.example.com"], {
      env,
      stdout: () => undefined,
      stderr: (s) => downErr.push(s),
      fetchImpl: (async () => { const err = new Error("connect failed") as NodeJS.ErrnoException; err.code = "ECONNREFUSED"; throw err; }) as typeof fetch,
    })).toBe(1);
    expect(downErr.join("")).toContain("无法连接 https://down.example.com");

    const nonHobErr: string[] = [];
    expect(await runCli(["login", "https://nginx.example.com"], {
      env,
      stdout: () => undefined,
      stderr: (s) => nonHobErr.push(s),
      fetchImpl: (async () => new Response("<html>Welcome to nginx!</html>", { status: 200 })) as typeof fetch,
    })).toBe(1);
    expect(nonHobErr.join("")).toContain("不是有效的 Hob 服务器");

    // 5. 服务器连不上时 logout 仍删除本机文件；多用户提设备列表，单用户不提
    const downFetch = (async () => { throw new Error("network down"); }) as typeof fetch;
    writeSavedLogin({ url: "https://multi.example.com", token: "tok-1", email: "a@example.com" }, env);
    const outMulti: string[] = [];
    expect(await runCli(["logout"], { env, stdout: (s) => outMulti.push(s), stderr: () => undefined, fetchImpl: downFetch })).toBe(0);
    expect(outMulti.join("").trim()).toBe("已删除本机的登录信息，但未能通知服务器。可在 设置 → 账号 → 已登录的设备 中退出这台设备。");
    expect(existsSync(loginFilePath(env))).toBe(false);

    writeSavedLogin({ url: "http://127.0.0.1:30148", token: "tok-2" }, env);
    const outSingle: string[] = [];
    expect(await runCli(["logout"], { env, stdout: (s) => outSingle.push(s), stderr: () => undefined, fetchImpl: downFetch })).toBe(0);
    expect(outSingle.join("").trim()).toBe("已删除本机的登录信息，但未能通知服务器。");
    expect(existsSync(loginFilePath(env))).toBe(false);

    // 6. 帮助信息
    for (const [args, needle] of [
      [["--help"], "hob login https://hob.example.com"],
      [["login", "--help"], "hob login https://hob.example.com"],
      [["logout", "--help"], "hob logout"],
    ] as const) {
      const out: string[] = [];
      expect(await runCli([...args], { stdout: (s) => out.push(s), stderr: () => undefined })).toBe(0);
      expect(out.join("")).toContain(needle);
    }
  });
});
