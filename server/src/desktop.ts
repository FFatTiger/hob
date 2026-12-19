import { readFileSync } from "node:fs";
import { fetch as undiciFetch, getGlobalDispatcher, type Dispatcher, type RequestInit as UndiciRequestInit } from "undici";
import type { DesktopProxyPreset, DesktopProxyPresetView, DesktopView } from "../../shared/types.ts";
import {
  collectStoredDesktopProxySecrets,
  hasProxyCredentialsFromMap,
  proxyPresetSecretKey,
  redactDesktopProxySecrets,
  type ProxyRedactInput,
} from "./desktop-proxy.ts";
import { readSecrets } from "./secrets.ts";
import type { SettingsStore } from "./settings.ts";

/** Node 22 / undici 默认的 HTTP 响应头等待上限（5 分钟）。 */
export const DESKTOP_DEFAULT_HEADERS_TIMEOUT_MS = 300_000;

export interface DesktopRequestInit extends RequestInit {
  /**
   * 仅对本次请求生效的 HTTP 响应头等待上限（毫秒，正整数）。
   * 用于已知耗时的长命令，不修改全局 dispatcher 超时。
   */
  headersTimeoutMs?: number;
  /**
   * 本次请求携带的敏感值（如运行时 proxyUrl 与代理凭据），用于擦除任何报错或上游返回文本。
   */
  redactSecrets?: readonly ProxyRedactInput[];
}

function withHeadersTimeout(dispatcher: Dispatcher, headersTimeout: number): Dispatcher {
  if (typeof dispatcher.compose === "function") {
    return dispatcher.compose((dispatch) => (opts, handler) => dispatch({ ...opts, headersTimeout }, handler));
  }
  return {
    dispatch: (opts, handler) => dispatcher.dispatch({ ...opts, headersTimeout }, handler),
  } as Dispatcher;
}

export class DesktopHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string | undefined,
    public readonly detail: string,
    message: string,
  ) {
    super(message);
    this.name = "DesktopHttpError";
  }
}

export class DesktopService {
  constructor(private home: string, private settings: SettingsStore, private env: NodeJS.ProcessEnv = process.env) {}

  get deployed(): boolean {
    return !!(this.env.HOB_DESKTOP_URL && this.deploymentToken());
  }

  token(): string {
    return this.configuration().token;
  }

  private deploymentToken(): string {
    const token = this.env.HOB_DESKTOP_TOKEN;
    if (token) return token;
    const file = this.env.HOB_DESKTOP_TOKEN_FILE;
    if (!file) return "";
    try { return readFileSync(file, "utf8").trim(); } catch { return ""; }
  }

  private configuration() {
    const saved = this.settings.settings.desktop ?? { url: "", enabled: false };
    const deploymentToken = this.env.HOB_DESKTOP_URL ? this.deploymentToken() : "";
    const deployed = !!deploymentToken;
    const token = deployed ? deploymentToken : readSecrets(this.home)["desktop:token"] ?? "";
    return {
      revision: this.settings.get().revision,
      url: deployed ? this.env.HOB_DESKTOP_URL! : saved.url,
      enabled: deployed ? true : saved.enabled,
      deployed,
      tokenConfigured: !!token,
      token,
    };
  }

  defaultProxyPresetId(): string | undefined {
    return this.settings.settings.desktop?.defaultProxyPresetId;
  }

  defaultProxyPreset(): DesktopProxyPreset | undefined {
    const id = this.defaultProxyPresetId();
    return id ? this.proxyPreset(id) : undefined;
  }

  proxyPresets(): DesktopProxyPreset[] {
    return (this.settings.settings.desktop?.proxyPresets ?? []).map((preset) => ({ ...preset }));
  }

  proxyPreset(id: string): DesktopProxyPreset | undefined {
    const found = this.settings.settings.desktop?.proxyPresets?.find((preset) => preset.id === id);
    return found ? { ...found } : undefined;
  }

  proxyPresetViews(): DesktopProxyPresetView[] {
    const secrets = readSecrets(this.home);
    return this.proxyPresets().map((preset) => ({
      ...preset,
      credentialsConfigured: hasProxyCredentialsFromMap(secrets, proxyPresetSecretKey(preset.id)),
    }));
  }

  view(): DesktopView {
    const { token: _token, ...view } = this.configuration();
    return {
      ...view,
      proxyPresets: this.proxyPresetViews(),
      ...(this.defaultProxyPresetId() ? { defaultProxyPresetId: this.defaultProxyPresetId() } : {}),
    };
  }

  connection() {
    const { enabled, url, token } = this.configuration();
    if (!enabled || !url || !token) throw new Error("云桌面未配置或尚未启用。");
    return { url: checkDesktopUrl(url), token };
  }

  private redactText(text: string, token: string, extra?: readonly ProxyRedactInput[]): string {
    const secrets: ProxyRedactInput[] = [token, ...collectStoredDesktopProxySecrets(this.home)];
    if (extra?.length) secrets.push(...extra);
    return redactDesktopProxySecrets(text, secrets);
  }

  async request(path: string, init: DesktopRequestInit = {}): Promise<Response> {
    const { url, token } = this.connection();
    const { headersTimeoutMs, redactSecrets, ...requestInit } = init;
    if (headersTimeoutMs !== undefined && (!Number.isInteger(headersTimeoutMs) || headersTimeoutMs <= 0)) {
      throw new Error("headersTimeoutMs 须为正整数毫秒。");
    }
    const target = new URL(path, url);
    const mergedHeaders = new Headers(requestInit.headers);
    if (!mergedHeaders.has("x-hob-timezone")) {
      mergedHeaders.set("x-hob-timezone", this.settings.settings.general.timezone);
    }
    mergedHeaders.delete("authorization");
    const headers: Record<string, string> = {
      ...Object.fromEntries(mergedHeaders.entries()),
      Authorization: `Bearer ${token}`,
    };
    const signal = requestInit.signal ?? AbortSignal.timeout(10_000);
    let response: Response;
    try {
      response = headersTimeoutMs !== undefined
        ? await undiciFetch(target, {
            ...(requestInit as UndiciRequestInit),
            headers,
            signal,
            redirect: "error",
            dispatcher: withHeadersTimeout(getGlobalDispatcher(), headersTimeoutMs),
          }) as unknown as Response
        : await fetch(target, {
            ...requestInit,
            headers,
            signal,
            redirect: "error",
          });
    } catch (error) {
      if (error instanceof Error) {
        const scrubbed = this.redactText(error.message, token, redactSecrets);
        if (scrubbed !== error.message) {
          const safe = new Error(scrubbed);
          safe.name = error.name;
          throw safe;
        }
      }
      throw error;
    }
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { error?: { code?: unknown; message?: unknown } } | null;
      const code = typeof body?.error?.code === "string" ? body.error.code : undefined;
      const detail = typeof body?.error?.message === "string"
        ? this.redactText(body.error.message, token, redactSecrets)
        : "";
      throw new DesktopHttpError(
        response.status,
        code,
        detail,
        `云桌面请求失败（HTTP ${response.status}）${detail ? `：${detail}` : "。"}`,
      );
    }
    return response;
  }
}

export function checkDesktopUrl(value: string): string {
  if (!value.trim()) return "";
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("云桌面地址无效。"); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error("云桌面地址须为不含凭据或路径的 HTTP(S) 地址。");
  }
  return url.origin;
}
