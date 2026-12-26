// CLI 客户端：支持本机 config.json 签发 Cookie 与 ~/.hob-login.json 的 Bearer 令牌。
import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import type { AppSummary, Bootstrap, HobEvent } from "../../shared/types.ts";
import { DEFAULT_CONFIG, systemDir } from "./config.ts";

// 服务端来的文字（模型写的标题和回复、应用日志）会原样打到终端：解析时去掉控制字符（保留换行、制表符），
// 免得一段 ESC 序列改写屏幕上已显示的选项，或者经 OSC 52 写进剪贴板。
const CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
function terminalSafe(_key: string, value: unknown): unknown {
  return typeof value === "string" ? value.replace(CONTROL_CHARS, "") : value;
}

export interface LocalConfigSnapshot {
  configPath: string;
  exists: boolean;
  valid: boolean;
  host: string;
  connectHost: string;
  port: number;
  url: string;
  hasPasswordHash: boolean;
  hasCookieSecret: boolean;
  cookieSecret?: string;
  error?: string;
}

export interface DesktopStatusView {
  enabled: boolean;
  url?: string;
  deployed?: boolean;
  tokenConfigured?: boolean;
}

export interface LiveStatusData {
  bootstrap: Bootstrap;
  apps: AppSummary[];
  desktop?: DesktopStatusView;
}

/** 将监听全部网卡的通配地址转为本机回环地址，便于本机 CLI 连接。 */
export function normalizeConnectHost(host: string): string {
  const trimmed = host.trim();
  if (!trimmed || trimmed === "0.0.0.0" || trimmed === "*") return "127.0.0.1";
  if (trimmed === "::" || trimmed === "::0" || trimmed === "[::]") return "[::1]";
  if (trimmed.includes(":") && !trimmed.startsWith("[")) return `[${trimmed}]`;
  return trimmed;
}

/** 复用 server/src/http.ts 的 HMAC-SHA256 签名格式，在内存生成一次本机请求 Cookie，不落盘。 */
export function signLocalCookie(cookieSecret: string): string {
  const token = randomBytes(24).toString("hex");
  const sig = createHmac("sha256", cookieSecret).update(token).digest("hex");
  return `${token}.${sig}`;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** 校验用户传入的服务地址：仅接受合法的 http(s) URL。 */
export function validateServiceUrl(rawUrl: string): string | undefined {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "服务地址不能为空";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return `服务地址必须使用 http:// 或 https:// 协议：${trimmed}`;
    }
    return undefined;
  } catch {
    return `服务地址格式无效：${trimmed}`;
  }
}

function effectivePort(url: URL): string {
  return url.port || (url.protocol === "https:" ? "443" : "80");
}

/** 仅允许向与本地配置同源（同协议、同端口、同主机或同端口回环/本机通配地址）的目标发送本地 cookieSecret 签发的 Cookie，避免 --url 指向远端、异协议或本机其他端口时泄露凭据。 */
export function canUseLocalCookie(targetUrl: string, localConfig: LocalConfigSnapshot): boolean {
  let target: URL;
  let local: URL;
  try {
    target = new URL(targetUrl);
    local = new URL(localConfig.url);
  } catch {
    return false;
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") return false;
  if (target.protocol !== local.protocol || effectivePort(target) !== effectivePort(local)) return false;
  const host = normalizeConnectHost(target.hostname.toLowerCase());
  const localHost = normalizeConnectHost(local.hostname.toLowerCase());
  if (host === localHost) return true;
  return LOOPBACK_HOSTS.has(host) && LOOPBACK_HOSTS.has(localHost);
}

export function resolveLocalAuthCookie(targetUrl: string, localConfig: LocalConfigSnapshot): string | undefined {
  if (!localConfig.cookieSecret) return undefined;
  if (!canUseLocalCookie(targetUrl, localConfig)) return undefined;
  return signLocalCookie(localConfig.cookieSecret);
}

/** 只读检查 HOB_HOME/system/config.json，绝不创建目录或修改文件。 */
export function readLocalConfigSnapshot(home: string, env: NodeJS.ProcessEnv = process.env): LocalConfigSnapshot {
  const configPath = join(systemDir(home), "config.json");
  const fallbackHost = (env.HOB_HOST ?? "").trim() || DEFAULT_CONFIG.host;
  const fallbackPort = Number(env.HOB_PORT) > 0 ? Number(env.HOB_PORT) : DEFAULT_CONFIG.port;
  const fallbackConnectHost = normalizeConnectHost(fallbackHost);

  if (!existsSync(configPath)) {
    return {
      configPath,
      exists: false,
      valid: false,
      host: fallbackHost,
      connectHost: fallbackConnectHost,
      port: fallbackPort,
      url: `http://${fallbackConnectHost}:${fallbackPort}`,
      hasPasswordHash: false,
      hasCookieSecret: false,
    };
  }

  try {
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    const host = (env.HOB_HOST ?? (typeof raw.host === "string" ? raw.host : "")).trim() || DEFAULT_CONFIG.host;
    const envPort = Number(env.HOB_PORT);
    const filePort = Number(raw.port);
    const port = envPort > 0 ? envPort : filePort > 0 ? filePort : DEFAULT_CONFIG.port;
    const connectHost = normalizeConnectHost(host);
    const cookieSecret = typeof raw.cookieSecret === "string" && raw.cookieSecret.trim() ? raw.cookieSecret.trim() : undefined;
    const hasPasswordHash = typeof raw.passwordHash === "string" && raw.passwordHash.trim().length > 0;
    return {
      configPath,
      exists: true,
      valid: true,
      host,
      connectHost,
      port,
      url: `http://${connectHost}:${port}`,
      hasPasswordHash,
      hasCookieSecret: Boolean(cookieSecret),
      ...(cookieSecret ? { cookieSecret } : {}),
    };
  } catch (error) {
    return {
      configPath,
      exists: true,
      valid: false,
      host: fallbackHost,
      connectHost: fallbackConnectHost,
      port: fallbackPort,
      url: `http://${fallbackConnectHost}:${fallbackPort}`,
      hasPasswordHash: false,
      hasCookieSecret: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface SavedLogin {
  url: string;
  token: string;
  /** 单用户没有这一项；多用户有（微信/飞书无邮箱时为空字符串） */
  email?: string;
}

export function userHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME?.trim() || (process.platform === "win32" ? env.USERPROFILE?.trim() : "") || homedir();
}

export function loginFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(userHomeDir(env), ".hob-login.json");
}

export function readSavedLogin(env: NodeJS.ProcessEnv = process.env): SavedLogin | undefined {
  const file = loginFilePath(env);
  if (!existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const url = typeof raw.url === "string" ? raw.url.trim().replace(/\/+$/, "") : "";
    const token = typeof raw.token === "string" ? raw.token.trim() : "";
    if (!url || !token) return undefined;
    return { url, token, ...(typeof raw.email === "string" ? { email: raw.email } : {}) };
  } catch {
    return undefined;
  }
}

export function writeSavedLogin(login: SavedLogin, env: NodeJS.ProcessEnv = process.env): string {
  const file = loginFilePath(env);
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const payload: SavedLogin = {
    url: login.url.replace(/\/+$/, ""),
    token: login.token,
    ...(login.email !== undefined ? { email: login.email } : {}),
  };
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  return file;
}

export function deleteSavedLogin(env: NodeJS.ProcessEnv = process.env): void {
  rmSync(loginFilePath(env), { force: true });
}

export function sameOrigin(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return (ua.protocol === "http:" || ua.protocol === "https:") && ua.origin === ub.origin;
  } catch {
    return false;
  }
}

export function isAuthError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { status?: unknown }).status === 401);
}

export function formatAuthRequired(url: string, usedSavedToken: boolean): string {
  return usedSavedToken
    ? `登录已失效。运行 hob login ${url} 重新登录。`
    : `服务正在运行，需要登录。运行 hob login ${url} 登录。`;
}

export interface CliClientOptions {
  url: string;
  cookie?: string;
  token?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface ResolvedCliConnection {
  url: string;
  client: CliClient;
  localConfig: LocalConfigSnapshot;
  usedSavedToken: boolean;
}

/**
 * 统一解析 CLI 目标地址与认证方式：
 * 1. 给了 --url：同源用保存的令牌，否则照旧（同机用本机 Cookie，别的不带身份）。
 * 2. 给了 --home（或 doctor 查本机）：连本机，不用登录信息。
 * 3. 登录过：连登录的服务器，用令牌。
 * 4. 都没有：连本机。
 */
export function resolveCliConnection(options: {
  home: string;
  homeExplicit?: boolean;
  url?: string;
  env?: NodeJS.ProcessEnv;
  ignoreSavedLogin?: boolean;
  fetchImpl?: typeof fetch;
  clientFactory?: (opts: CliClientOptions) => CliClient;
}): ResolvedCliConnection {
  const env = options.env ?? process.env;
  const localConfig = readLocalConfigSnapshot(options.home, env);
  const saved = options.ignoreSavedLogin ? undefined : readSavedLogin(env);

  let targetUrl: string;
  let token: string | undefined;
  let cookie: string | undefined;

  if (options.url) {
    targetUrl = options.url.replace(/\/+$/, "");
    if (saved && sameOrigin(targetUrl, saved.url)) {
      token = saved.token;
    } else {
      cookie = resolveLocalAuthCookie(targetUrl, localConfig);
    }
  } else if (options.homeExplicit || options.ignoreSavedLogin) {
    targetUrl = localConfig.url.replace(/\/+$/, "");
    cookie = resolveLocalAuthCookie(targetUrl, localConfig);
  } else if (saved) {
    targetUrl = saved.url.replace(/\/+$/, "");
    token = saved.token;
  } else {
    targetUrl = localConfig.url.replace(/\/+$/, "");
    cookie = resolveLocalAuthCookie(targetUrl, localConfig);
  }

  const client = (options.clientFactory ?? createCliClient)({
    url: targetUrl,
    ...(token ? { token } : {}),
    ...(cookie ? { cookie } : {}),
    fetchImpl: options.fetchImpl,
  });

  return { url: targetUrl, client, localConfig, usedSavedToken: Boolean(token) };
}

export interface CliClient {
  url: string;
  getJson: <T>(pathname: string) => Promise<T>;
  postJson: <T>(pathname: string, body?: unknown) => Promise<T>;
  postForm?: <T>(pathname: string, form: FormData) => Promise<T>;
  ping: () => Promise<{ ok: true } | { ok: false; status?: number; error: string }>;
  fetchLiveStatus: () => Promise<LiveStatusData>;
  subscribeEvents: (handlers: {
    onEvent: (event: HobEvent) => void;
    onOpen?: () => void;
    onClose?: () => void;
  }) => () => void;
}

/** 将底层网络异常转为清晰的书面说明。 */
export function describeNetworkError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as Error & { cause?: { code?: unknown; errors?: Array<{ code?: unknown }> } }).cause;
  const code = typeof cause?.code === "string"
    ? cause.code
    : typeof cause?.errors?.[0]?.code === "string"
      ? cause.errors[0].code
      : (error as NodeJS.ErrnoException).code;
  if (code === "ECONNREFUSED") return "端口未监听（服务未启动）";
  if (code === "ETIMEDOUT" || error.name === "TimeoutError" || error.name === "AbortError") return "连接超时";
  if (code === "ENOTFOUND") return "无法解析主机名";
  return code ? `${error.message} (${code})` : error.message;
}

export function createCliClient(options: CliClientOptions): CliClient {
  const baseUrl = options.url.replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const authHeaders: Record<string, string> = options.token ? { authorization: `Bearer ${options.token}` } : options.cookie ? { cookie: `hob=${options.cookie}` } : {};

  const requestJson = async <T>(method: "GET" | "POST", pathname: string, body?: unknown): Promise<T> => {
    // 跳转去了别的源，fetch 自己会去掉 Authorization 和 Cookie
    const reqHeaders: Record<string, string> = { ...authHeaders };
    // 刚启动的服务收第一条消息要先读对话，几秒不够：没等到确认，消息其实已经送到了
    const init: RequestInit = { method, headers: reqHeaders, signal: AbortSignal.timeout(method === "POST" ? Math.max(timeoutMs, 30_000) : timeoutMs) };
    if (body !== undefined) {
      reqHeaders["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${pathname}`, init);
    } catch (error) {
      throw new Error(describeNetworkError(error), { cause: error });
    }
    if (!response.ok) {
      const parsed = await response.text().then((text) => JSON.parse(text, terminalSafe)).catch(() => null) as { error?: unknown } | null;
      const detail = typeof parsed?.error === "string" && parsed.error ? parsed.error : `HTTP ${response.status}`;
      const error = new Error(detail) as Error & { status?: number };
      error.status = response.status;
      throw error;
    }
    return JSON.parse(await response.text(), terminalSafe) as T;
  };

  const getJson = async <T>(pathname: string): Promise<T> => requestJson<T>("GET", pathname);
  const postJson = async <T>(pathname: string, body?: unknown): Promise<T> => requestJson<T>("POST", pathname, body);

  const postForm = async <T>(pathname: string, form: FormData): Promise<T> => {
    const target = new URL(`${baseUrl}${pathname}`);
    let response: Response;
    try {
      response = await fetchImpl(target.toString(), {
        method: "POST",
        headers: { ...authHeaders },
        body: form,
        redirect: "manual",
        signal: AbortSignal.timeout(Math.max(timeoutMs, 30_000)),
      });
    } catch (error) {
      throw new Error(describeNetworkError(error), { cause: error });
    }
    if (!response.ok) {
      const parsed = await response.text().then((text) => JSON.parse(text, terminalSafe)).catch(() => null) as { error?: unknown } | null;
      const detail = typeof parsed?.error === "string" && parsed.error ? parsed.error : `HTTP ${response.status}`;
      const error = new Error(detail) as Error & { status?: number };
      error.status = response.status;
      throw error;
    }
    return JSON.parse(await response.text(), terminalSafe) as T;
  };

  const ping = async (): Promise<{ ok: true } | { ok: false; status?: number; error: string }> => {
    try {
      await getJson<{ ok: boolean }>("/api/me");
      return { ok: true };
    } catch (error) {
      const err = error as Error & { status?: number };
      return { ok: false, ...(err.status ? { status: err.status } : {}), error: err.message || String(error) };
    }
  };

  const fetchLiveStatus = async (): Promise<LiveStatusData> => {
    const bootstrap = await getJson<Bootstrap>("/api/bootstrap");
    const [appsRes, desktopRes] = await Promise.all([
      getJson<{ apps?: AppSummary[] }>("/api/apps").catch(() => ({ apps: [] })),
      getJson<DesktopStatusView>("/api/desktop").catch(() => undefined),
    ]);
    return {
      bootstrap,
      apps: Array.isArray(appsRes.apps) ? appsRes.apps : [],
      ...(desktopRes ? { desktop: desktopRes } : {}),
    };
  };

  const subscribeEvents = (handlers: {
    onEvent: (event: HobEvent) => void;
    onOpen?: () => void;
    onClose?: () => void;
  }): (() => void) => {
    let closed = false;
    let attempt = 0;
    let socket: WebSocket | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const connect = () => {
      if (closed) return;
      const wsUrl = new URL("/api/events/ws", `${baseUrl}/`);
      wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
      // 不传 clientId，避免干扰浏览器/移动端的 Web Push 延迟投递判断。
      socket = new WebSocket(wsUrl.toString(), {
        headers: authHeaders,
        perMessageDeflate: false,
      });
      socket.on("open", () => {
        attempt = 0;
        handlers.onOpen?.();
      });
      socket.on("message", (raw) => {
        try {
          const event = JSON.parse(String(raw), terminalSafe) as HobEvent;
          if (event && typeof event.type === "string") handlers.onEvent(event);
        } catch {
          // 忽略无法解析的帧
        }
      });
      socket.on("error", () => {
        // 断线逻辑统一由 close 处理
      });
      socket.on("close", () => {
        if (closed) return;
        handlers.onClose?.();
        const delay = Math.min(10_000, 1_000 * 2 ** Math.min(attempt, 4));
        attempt += 1;
        timer = setTimeout(connect, delay);
      });
    };

    connect();
    return () => {
      closed = true;
      if (timer) clearTimeout(timer);
      try {
        if (socket?.readyState === WebSocket.CONNECTING) socket.terminate();
        else socket?.close();
      } catch { /* 忽略已断开的连接 */ }
      socket = undefined;
    };
  };

  return { url: baseUrl, getJson, postJson, postForm, ping, fetchLiveStatus, subscribeEvents };
}
