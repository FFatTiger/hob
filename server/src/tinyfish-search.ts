import { fetchViaGenericHtml } from "@juicesharp/rpiv-web-tools/providers/fetch-helpers.ts";
import type { FetchResponse } from "@juicesharp/rpiv-web-tools/providers/types.ts";
import { isPrivateOrLocalHost } from "./deepseek-search.ts";

/**
 * TinyFish：TinySearch 搜索（GET）与 TinyFetch 网页抓取（POST），共用一个 X-API-Key。
 * 搜索每次返回一页（约 10 条），接口没有数量参数，按 count 截取，不翻页；不传 location/language 时默认美国英文。
 * 文档：https://docs.tinyfish.ai/tinysearch/api/search 、https://docs.tinyfish.ai/tinyfetch/api/fetch
 */
export const TINYFISH_SEARCH_URL = "https://api.search.tinyfish.ai";
export const TINYFISH_FETCH_URL = "https://api.fetch.tinyfish.ai";
const CLIENT_NAME = "hob";
const MAX_QUERY_CHARS = 2000;
// 低于 WebSearch.fetch 的 15 秒总超时，慢网页以单条错误返回而不是整体中断。
const FETCH_PER_URL_TIMEOUT_MS = 12_000;
// 不传 ttl 会接受任意时长的缓存；源站 max-age 可延长 ttl。
const FETCH_CACHE_TTL_SECONDS = 3600;

export interface TinyFishSearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

export interface TinyFishSearchResponse {
  query: string;
  results: TinyFishSearchResultItem[];
}

function normalizeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export function parseTinyFishSearchResults(data: unknown, maxResults: number): TinyFishSearchResultItem[] {
  if (!data || typeof data !== "object" || !Array.isArray((data as { results?: unknown }).results)) {
    throw new Error("TinySearch 响应缺少 results 列表。");
  }
  const items = new Map<string, TinyFishSearchResultItem>();
  for (const raw of (data as { results: unknown[] }).results) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    const url = normalizeHttpUrl(entry.url);
    if (!url || items.has(url)) continue;
    const title = typeof entry.title === "string" && entry.title.trim() ? entry.title.trim() : new URL(url).hostname;
    const snippet = typeof entry.snippet === "string" ? entry.snippet.trim() : "";
    items.set(url, { title, url, snippet });
  }
  return [...items.values()].slice(0, Math.max(1, maxResults));
}

function errorDetail(rawText: string, apiKey: string): string {
  let detail = "";
  try {
    const parsed = JSON.parse(rawText) as { error?: { message?: unknown } | unknown; message?: unknown };
    const nested = parsed?.error && typeof parsed.error === "object" ? (parsed.error as { message?: unknown }).message : undefined;
    const message = nested ?? parsed?.message;
    if (typeof message === "string") detail = message.trim().slice(0, 240);
  } catch {
    // 非 JSON 错误体不展示原文。
  }
  return detail && apiKey ? detail.split(apiKey).join("[已隐藏]") : detail;
}

function formatTinyFishHttpError(status: number, rawText: string, action: "search" | "fetch", apiKey: string): Error {
  const detail = errorDetail(rawText, apiKey);
  const suffix = detail ? `（${detail}）` : "";
  const product = action === "search" ? "TinySearch 搜索" : "TinyFetch 网页抓取";
  if (status === 400) return new Error(`${product}参数无效（HTTP 400）${suffix}`);
  if (status === 401) return new Error(`TinyFish API Key 无效（HTTP 401）${suffix}`);
  if (status === 402) return new Error(`TinyFish 账户额度不足（HTTP 402）${suffix}`);
  if (status === 403) return new Error(`${product}请求被拒绝（HTTP 403）${suffix}`);
  if (status === 429) return new Error(`${product}超过速率限制或额度已用完，请稍后重试（HTTP 429）${suffix}`);
  if (status === 503) return new Error(`${product}暂时不可用，请稍后重试（HTTP 503）${suffix}`);
  if (status === 408 || status === 504) return new Error(`${product}请求超时（HTTP ${status}）${suffix}`);
  return new Error(`${product}请求失败（HTTP ${status}）${suffix}`);
}

export class TinyFishSearchProvider {
  readonly name = "tinyfish";
  readonly label = "TinyFish";
  readonly envVar = "";

  constructor(private readonly apiKey: string) {}

  private headers(): Record<string, string> {
    return { Accept: "application/json", "X-API-Key": this.apiKey, "X-TF-Client-Name": CLIENT_NAME };
  }

  async search(query: string, maxResults = 8, signal?: AbortSignal): Promise<TinyFishSearchResponse> {
    const count = Number.isFinite(maxResults) ? Math.max(1, Math.floor(maxResults)) : 8;
    const trimmed = query.trim();
    if (!trimmed) throw new Error("搜索词不能为空。");
    if (trimmed.length > MAX_QUERY_CHARS) throw new Error(`TinySearch 搜索词不能超过 ${MAX_QUERY_CHARS} 字符。`);
    const response = await fetch(`${TINYFISH_SEARCH_URL}?${new URLSearchParams({ query: trimmed })}`, {
      headers: this.headers(),
      redirect: "error",
      signal,
    });
    const rawText = await response.text().catch(() => "");
    if (!response.ok) throw formatTinyFishHttpError(response.status, rawText, "search", this.apiKey);
    let data: unknown;
    try {
      data = JSON.parse(rawText);
    } catch {
      throw new Error("TinySearch 返回了无效的 JSON 响应。");
    }
    return { query, results: parseTinyFishSearchResults(data, count) };
  }

  async fetch(url: string, raw = false, signal?: AbortSignal): Promise<FetchResponse> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error("网址无效。");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("仅支持 http 和 https 网址。");
    if (!parsed.hostname) throw new Error("网址无效。");
    if (parsed.username || parsed.password) throw new Error("网页抓取不支持包含用户名或密码的网址。");
    if (raw) return await fetchViaGenericHtml(url, true, signal);
    if (isPrivateOrLocalHost(parsed.hostname)) throw new Error("TinyFetch 网页抓取不支持内网或本机地址。");
    const response = await fetch(TINYFISH_FETCH_URL, {
      method: "POST",
      headers: { ...this.headers(), "Content-Type": "application/json" },
      body: JSON.stringify({ urls: [url], format: "markdown", ttl: FETCH_CACHE_TTL_SECONDS, per_url_timeout_ms: FETCH_PER_URL_TIMEOUT_MS }),
      redirect: "error",
      signal,
    });
    const rawText = await response.text().catch(() => "");
    if (!response.ok) throw formatTinyFishHttpError(response.status, rawText, "fetch", this.apiKey);
    let data: unknown;
    try {
      data = JSON.parse(rawText);
    } catch {
      throw new Error("TinyFetch 返回了无效的 JSON 响应。");
    }
    const record = (data && typeof data === "object" ? data : {}) as { results?: unknown; errors?: unknown };
    const result = Array.isArray(record.results) ? (record.results[0] as Record<string, unknown> | undefined) : undefined;
    const text = typeof result?.text === "string" ? result.text : "";
    if (!text.trim()) {
      // 单个网址的失败（被拦截、超时、404 等）在 HTTP 200 的 errors 里返回。
      const failure = Array.isArray(record.errors) ? (record.errors[0] as Record<string, unknown> | undefined) : undefined;
      const code = typeof failure?.error === "string" ? failure.error : "";
      const status = typeof failure?.status === "number" ? ` ${failure.status}` : "";
      throw new Error(code ? `TinyFetch 未能抓取该网页（${code}${status}），可改用 raw=true 直接抓取。` : "TinyFetch 网页抓取未返回正文内容。");
    }
    const title = typeof result?.title === "string" && result.title.trim() ? result.title.trim() : undefined;
    return { text, ...(title ? { title } : {}), contentType: "text/markdown", contentLength: text.length };
  }
}

export function createTinyFishSearchProvider(apiKey: string | undefined): TinyFishSearchProvider {
  const key = apiKey?.trim() ?? "";
  if (!key) throw new Error("未配置 TinyFish 联网搜索 API Key。");
  // fetch 会在错误信息里回显非法的请求头值，所以先拦下。
  if (!/^[\x21-\x7e]+$/.test(key)) throw new Error("TinyFish API Key 含有无效字符。");
  return new TinyFishSearchProvider(key);
}
