// CLI 本地客户端：只读读取 HOB_HOME/system/config.json 并按服务端同一规则在内存签发请求 Cookie。
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { WebSocket } from "ws";
import type { AppSummary, Bootstrap, HobEvent } from "../../shared/types.ts";
import { DEFAULT_CONFIG, systemDir } from "./config.ts";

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

export interface CliClientOptions {
  url: string;
  cookie?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface CliClient {
  url: string;
  getJson: <T>(pathname: string) => Promise<T>;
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

  const headers = (): Record<string, string> => (
    options.cookie ? { cookie: `hob=${options.cookie}` } : {}
  );

  const getJson = async <T>(pathname: string): Promise<T> => {
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${pathname}`, {
        headers: headers(),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new Error(describeNetworkError(error), { cause: error });
    }
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { error?: unknown } | null;
      const detail = typeof body?.error === "string" && body.error ? body.error : `HTTP ${response.status}`;
      const error = new Error(detail) as Error & { status?: number };
      error.status = response.status;
      throw error;
    }
    return await response.json() as T;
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
        headers: headers(),
        perMessageDeflate: false,
      });
      socket.on("open", () => {
        attempt = 0;
        handlers.onOpen?.();
      });
      socket.on("message", (raw) => {
        try {
          const event = JSON.parse(String(raw)) as HobEvent;
          if (event && typeof event.type === "string") handlers.onEvent(event);
        } catch {
          // 忽略无法解析的帧
        }
      });
      socket.on("error", () => {
        // 断线逻辑统一由 close 处理
      });
      socket.on("close", () => {
        handlers.onClose?.();
        if (closed) return;
        const delay = Math.min(10_000, 1_000 * 2 ** Math.min(attempt, 4));
        attempt += 1;
        timer = setTimeout(connect, delay);
      });
    };

    connect();
    return () => {
      closed = true;
      if (timer) clearTimeout(timer);
      try { socket?.close(); } catch { /* 忽略已断开的连接 */ }
      socket = undefined;
    };
  };

  return { url: baseUrl, getJson, ping, fetchLiveStatus, subscribeEvents };
}
