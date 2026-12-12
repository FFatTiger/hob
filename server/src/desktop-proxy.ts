// 云桌面每屏出口代理预设、URL 校验与脱敏、凭据安全存储（secrets.json）及语言/时区校验。
import type {
  DesktopProxyPreset,
  DesktopProxyProtocol,
  DesktopScreenProxyInfo,
} from "../../shared/types.ts";
import { readSecrets, writeSecret, type Secrets } from "./secrets.ts";
import { checkTimezone } from "./time.ts";

export const DESKTOP_PROXY_CAPABILITY = "screen-proxy";
export const DESKTOP_LOCALE_CAPABILITY = "screen-locale";
export const UPGRADE_DESKTOP_PROXY_ERROR =
  "当前云桌面镜像版本不支持每屏独立出口代理（缺少 screen-proxy 能力），请升级 hob-desktop 镜像。";
export const UPGRADE_DESKTOP_LOCALE_ERROR =
  "当前云桌面镜像版本不支持每屏时区或语言覆盖（缺少 screen-locale 能力），请升级 hob-desktop 镜像。";
export const INLINE_PROXY_CREDENTIALS_ERROR =
  "代理用户名和密码不能通过对话或工具参数明文传递，请先在「设置 → 云桌面」添加出口代理预设并用 proxy_preset 引用。";

export const PROXY_PRESET_ID_RE = /^[a-z0-9-]{1,32}$/;
export const MAX_DESKTOP_PROXY_PRESETS = 50;

const LANG_TAG_RE = /^([A-Za-z]{2,3})(?:-([A-Za-z]{4}))?(?:-([A-Za-z]{2}|[0-9]{3}))?$/;
const FORBIDDEN_IN_PROXY_URL = /[\s;,#?]|[\x00-\x1f\x7f]/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const INLINE_URL_CRED_RE = /\b(https?|socks5h?):\/\/[^\s/@]+@/gi;
const REDACTED = "[已隐藏]";

const PROTOCOL_MAP: Record<string, DesktopProxyProtocol> = {
  http: "http",
  https: "https",
  socks5: "socks5",
  socks5h: "socks5",
  "http:": "http",
  "https:": "https",
  "socks5:": "socks5",
  "socks5h:": "socks5",
};

const DEFAULT_PORTS: Record<DesktopProxyProtocol, number> = {
  http: 80,
  https: 443,
  socks5: 1080,
};

const FORBIDDEN_TOOL_CREDENTIAL_KEYS = new Set([
  "username",
  "password",
  "proxy_username",
  "proxy_password",
  "proxyusername",
  "proxypassword",
  "credentials",
  "proxy_credentials",
  "proxycredentials",
  "proxyurl",
  "proxy_url",
  "auth",
  "proxy_auth",
  "proxyauth",
]);

export interface DesktopProxyCredentials {
  username: string;
  password: string;
}

export type RemoteDesktopProxyMeta = Pick<DesktopScreenProxyInfo, "protocol" | "host" | "port" | "hasAuth">;

export type ProxyRedactInput =
  | string
  | null
  | undefined
  | { username?: string; password?: string; proxyUrl?: string; url?: string };

export interface ParsedDesktopProxyUrl {
  protocol: DesktopProxyProtocol;
  host: string;
  port: number;
  hasAuth: boolean;
  username: string;
  password: string;
  info: DesktopScreenProxyInfo;
}

function charLength(value: string): number {
  return [...value].length;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function tryDecodeURIComponent(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

export function formatProxyHostForUrl(host: string): string {
  const bare = host.replace(/^\[|\]$/g, "");
  return bare.includes(":") ? `[${bare}]` : bare;
}

export function hasForbiddenProxyCredentialKey(obj: Record<string, unknown>): string | undefined {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_TOOL_CREDENTIAL_KEYS.has(key.toLowerCase())) return key;
  }
  return undefined;
}

export function hasInlineProxyCredentials(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.includes("@")) return true;
  return false;
}

export function normalizeDesktopProxyProtocol(raw: unknown): DesktopProxyProtocol {
  if (typeof raw !== "string") {
    throw new Error("代理协议须为 http、https 或 socks5。");
  }
  const normalized = PROTOCOL_MAP[raw.trim().toLowerCase()];
  if (!normalized) {
    throw new Error("代理协议仅支持 http、https 或 socks5。");
  }
  return normalized;
}

export function normalizeDesktopProxyHost(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new Error("代理主机地址无效。");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("代理主机地址不能为空。");
  }
  // 绝不回显原始输入，防止误传含密地址被打印进日志或对话
  if (trimmed.includes("@") || trimmed.includes("://")) {
    throw new Error("代理主机地址不能包含协议前缀、用户名或密码，仅填主机名或 IP。");
  }
  if (/[\s/?#;,]/.test(trimmed) || CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error("代理主机地址包含非法字符，仅允许主机名或 IP。");
  }
  const unbracketed = trimmed.replace(/^\[|\]$/g, "");
  if (!unbracketed) {
    throw new Error("代理主机地址不能为空。");
  }
  // 检测非 IPv6 的 host:port 写法（避免误把端口拼进 host）
  const colonCount = (unbracketed.match(/:/g) ?? []).length;
  if (colonCount === 1) {
    throw new Error("代理主机地址不能包含端口，请把端口单独填在 port 字段。");
  }
  const formatted = unbracketed.includes(":") ? `[${unbracketed}]` : unbracketed;
  let parsed: URL;
  try {
    parsed = new URL(`http://${formatted}:80`);
  } catch {
    throw new Error("代理主机地址格式无效。");
  }
  if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new Error("代理主机地址格式无效。");
  }
  const canonical = parsed.hostname.replace(/^\[|\]$/g, "");
  if (!canonical) {
    throw new Error("代理主机地址格式无效。");
  }
  return canonical;
}

export function normalizeDesktopProxyPort(raw: unknown): number {
  const n = typeof raw === "number" ? raw : Number.NaN;
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error("代理端口须为 1–65535 之间的整数。");
  }
  return n;
}

export function normalizeDesktopTimezone(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new Error("时区须为有效的 IANA 时区字符串（如 Asia/Tokyo、America/New_York）。");
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw || /[\s\\]/.test(trimmed) || CONTROL_CHAR_RE.test(trimmed) || trimmed.includes("..") || trimmed.startsWith("/")) {
    throw new Error("时区格式无效（请使用 IANA 时区名，如 Asia/Tokyo、America/New_York）。");
  }
  return checkTimezone(trimmed);
}

export function normalizeDesktopLang(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new Error("语言标签须为 BCP 47 字符串（如 zh-CN、en-US、ja-JP）。");
  }
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error("语言标签格式无效（请使用 BCP 47 标签，如 zh-CN、en-US、ja-JP）。");
  }
  const match = LANG_TAG_RE.exec(trimmed);
  if (!match) {
    throw new Error("语言标签格式无效（请使用 BCP 47 标签，如 zh-CN、en-US、ja-JP）。");
  }
  const lang = match[1]!.toLowerCase();
  const script = match[2] ? match[2][0]!.toUpperCase() + match[2].slice(1).toLowerCase() : "";
  const region = match[3] ? match[3].toUpperCase() : "";
  return [lang, script, region].filter(Boolean).join("-");
}

export function normalizeProxyPresetId(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new Error("代理预设 ID 格式无效（须为小写字母、数字和连字符，1–32 字符）。");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("代理预设 ID 不能为空。");
  }
  if (trimmed.includes("@") || trimmed.includes("://")) {
    throw new Error(INLINE_PROXY_CREDENTIALS_ERROR);
  }
  if (!PROXY_PRESET_ID_RE.test(trimmed)) {
    throw new Error("代理预设 ID 格式无效（仅支持小写字母、数字和连字符，1–32 字符）。");
  }
  return trimmed;
}

/**
 * 严格解析出口代理 URL。
 * - 默认 allowCredentials=false：任何包含 username、password 或 `@` 的地址一律硬拒绝且绝不回显原始输入；
 * - 任何校验错误均不回显原始字符串，杜绝畸形含密 URL 泄漏到日志或对话。
 */
export function parseDesktopProxyUrl(
  raw: unknown,
  options: { allowCredentials?: boolean } = {},
): ParsedDesktopProxyUrl {
  if (typeof raw !== "string") {
    throw new Error("代理地址须为字符串（支持 http://、https://、socks5://、socks5h://）。");
  }
  const value = raw.trim();
  if (!value) {
    throw new Error("代理地址不能为空。");
  }
  const allowCredentials = options.allowCredentials === true;
  if (!allowCredentials && value.includes("@")) {
    throw new Error(INLINE_PROXY_CREDENTIALS_ERROR);
  }
  if (FORBIDDEN_IN_PROXY_URL.test(value)) {
    throw new Error("代理地址格式无效：不能包含空白、控制字符、分号、逗号、查询串或片段。");
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("代理地址格式无效，仅支持不含路径的 http://、https://、socks5:// 或 socks5h:// 地址。");
  }
  const protocol = PROTOCOL_MAP[url.protocol.toLowerCase()];
  if (!protocol) {
    throw new Error("代理协议仅支持 http://、https://、socks5:// 或 socks5h://。");
  }
  if (url.search || url.hash || (url.pathname && url.pathname !== "/")) {
    throw new Error("代理地址不能包含路径、查询参数或片段。");
  }
  if ((url.username || url.password) && !allowCredentials) {
    throw new Error(INLINE_PROXY_CREDENTIALS_ERROR);
  }
  const rawHost = url.hostname.replace(/^\[|\]$/g, "");
  if (!rawHost || /[\s/@?]/.test(rawHost)) {
    throw new Error("代理主机地址无效。");
  }
  const host = normalizeDesktopProxyHost(rawHost);
  const port = url.port ? Number(url.port) : DEFAULT_PORTS[protocol];
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("代理端口须为 1–65535 之间的整数。");
  }
  let username = "";
  let password = "";
  try {
    username = url.username ? decodeURIComponent(url.username) : "";
    password = url.password ? decodeURIComponent(url.password) : "";
  } catch {
    throw new Error("代理凭据编码无效。");
  }
  const hasAuth = Boolean(username || password);
  if (hasAuth && !allowCredentials) {
    throw new Error(INLINE_PROXY_CREDENTIALS_ERROR);
  }
  return {
    protocol,
    host,
    port,
    hasAuth,
    username,
    password,
    info: {
      protocol,
      host,
      port,
      hasAuth,
    },
  };
}

export function normalizeDesktopProxyCredentials(
  usernameRaw: unknown,
  passwordRaw: unknown,
): DesktopProxyCredentials {
  const username = usernameRaw === undefined || usernameRaw === null ? "" : usernameRaw;
  const password = passwordRaw === undefined || passwordRaw === null ? "" : passwordRaw;
  if (typeof username !== "string" || typeof password !== "string") {
    throw new Error("代理用户名和密码须为字符串。");
  }
  if (/[\0\r\n]/.test(username) || /[\0\r\n]/.test(password)) {
    throw new Error("代理用户名和密码不能包含换行符或空字符。");
  }
  const cleanUser = username.trim();
  if (!cleanUser && !password) {
    throw new Error("请填写代理用户名或密码。");
  }
  return { username: cleanUser, password };
}

export function normalizeDesktopProxyPreset(raw: unknown): DesktopProxyPreset {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("出口代理预设格式无效。");
  }
  const obj = raw as Record<string, unknown>;
  const forbidden = hasForbiddenProxyCredentialKey(obj);
  if (forbidden || "url" in obj) {
    throw new Error("出口代理预设非敏感配置不能包含用户名、密码或完整代理 URL；凭据请通过受保护的配置表单或密钥卡录入。");
  }
  const id = normalizeProxyPresetId(obj.id);
  if (typeof obj.name !== "string" || /[\0\r\n]/.test(obj.name)) {
    throw new Error("出口代理预设名称无效。");
  }
  const name = obj.name.trim();
  if (!name || charLength(name) > 40) {
    throw new Error("出口代理预设名称须为 1–40 字。");
  }
  const protocol = normalizeDesktopProxyProtocol(obj.protocol);
  const host = normalizeDesktopProxyHost(obj.host);
  const port = normalizeDesktopProxyPort(obj.port);
  if (obj.hasAuth !== undefined && typeof obj.hasAuth !== "boolean") {
    throw new Error("出口代理预设 hasAuth 须为布尔值。");
  }
  const hasAuth = obj.hasAuth === true;
  let defaultTimezone: string | undefined;
  if (obj.defaultTimezone !== undefined && obj.defaultTimezone !== null && obj.defaultTimezone !== "") {
    defaultTimezone = normalizeDesktopTimezone(obj.defaultTimezone);
  }
  let defaultLang: string | undefined;
  if (obj.defaultLang !== undefined && obj.defaultLang !== null && obj.defaultLang !== "") {
    defaultLang = normalizeDesktopLang(obj.defaultLang);
  }
  return {
    id,
    name,
    protocol,
    host,
    port,
    hasAuth,
    ...(defaultTimezone !== undefined ? { defaultTimezone } : {}),
    ...(defaultLang !== undefined ? { defaultLang } : {}),
  };
}

export function normalizeDesktopProxyPresets(raw: unknown): DesktopProxyPreset[] {
  if (!Array.isArray(raw)) {
    throw new Error("出口代理预设列表须为数组。");
  }
  if (raw.length > MAX_DESKTOP_PROXY_PRESETS) {
    throw new Error(`出口代理预设数量不能超过 ${MAX_DESKTOP_PROXY_PRESETS} 个。`);
  }
  const seen = new Set<string>();
  const out: DesktopProxyPreset[] = [];
  for (const item of raw) {
    const preset = normalizeDesktopProxyPreset(item);
    if (seen.has(preset.id)) {
      throw new Error(`出口代理预设 ID 重复：${preset.id}。`);
    }
    seen.add(preset.id);
    out.push(preset);
  }
  return out;
}

/** 从 settings.json 读取时安全归一化：忽略损坏条目、剔除任何意外敏感键。 */
export function normalizeStoredDesktopProxyPresets(raw: unknown): DesktopProxyPreset[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: DesktopProxyPreset[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    try {
      const sanitized = normalizeDesktopProxyPreset({
        id: obj.id,
        name: obj.name,
        protocol: obj.protocol,
        host: obj.host,
        port: obj.port,
        hasAuth: obj.hasAuth === true,
        ...(obj.defaultTimezone !== undefined ? { defaultTimezone: obj.defaultTimezone } : {}),
        ...(obj.defaultLang !== undefined ? { defaultLang: obj.defaultLang } : {}),
      });
      if (seen.has(sanitized.id)) continue;
      seen.add(sanitized.id);
      out.push(sanitized);
    } catch {
      continue;
    }
  }
  return out;
}

/** 校验并裁剪为脱敏的 DesktopScreenProxyInfo（类型与运行时均剥离凭据字段）。 */
export function sanitizeDesktopScreenProxyInfo(raw: unknown): DesktopScreenProxyInfo {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("屏幕代理配置无效。");
  }
  const obj = raw as Record<string, unknown>;
  const protocol = normalizeDesktopProxyProtocol(obj.protocol);
  const host = normalizeDesktopProxyHost(obj.host);
  const port = normalizeDesktopProxyPort(obj.port);
  if (typeof obj.hasAuth !== "boolean") {
    throw new Error("屏幕代理配置 hasAuth 须为布尔值。");
  }
  let presetId: string | undefined;
  if (obj.presetId !== undefined) {
    presetId = normalizeProxyPresetId(obj.presetId);
  }
  let presetName: string | undefined;
  if (obj.presetName !== undefined) {
    if (typeof obj.presetName !== "string" || /[\0\r\n]/.test(obj.presetName)) {
      throw new Error("代理预设名称无效。");
    }
    const trimmed = obj.presetName.trim();
    if (trimmed) presetName = [...trimmed].slice(0, 40).join("");
  }
  return {
    protocol,
    host,
    port,
    hasAuth: obj.hasAuth,
    ...(presetId !== undefined ? { presetId } : {}),
    ...(presetName !== undefined ? { presetName } : {}),
  };
}

/** 仅保留 desktopd 协议允许的 4 个脱敏字段（presetId / presetName 留在 Hob 本地）。 */
export function toRemoteDesktopProxyMeta(proxy: Pick<DesktopScreenProxyInfo, "protocol" | "host" | "port" | "hasAuth">): RemoteDesktopProxyMeta {
  return {
    protocol: proxy.protocol,
    host: proxy.host,
    port: proxy.port,
    hasAuth: proxy.hasAuth,
  };
}

export function remoteProxyMetaEqual(
  a: RemoteDesktopProxyMeta | null | undefined,
  b: RemoteDesktopProxyMeta | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.protocol === b.protocol && a.host === b.host && a.port === b.port && a.hasAuth === b.hasAuth;
}

export function buildRuntimeProxyUrl(
  proxy: Pick<DesktopScreenProxyInfo, "protocol" | "host" | "port">,
  credentials?: DesktopProxyCredentials,
): string {
  const host = formatProxyHostForUrl(proxy.host);
  if (credentials && (credentials.username || credentials.password)) {
    const user = encodeURIComponent(credentials.username);
    const pass = encodeURIComponent(credentials.password);
    return `${proxy.protocol}://${user}:${pass}@${host}:${proxy.port}`;
  }
  return `${proxy.protocol}://${host}:${proxy.port}`;
}

export function formatDesktopProxyEndpoint(proxy: Pick<DesktopScreenProxyInfo, "protocol" | "host" | "port">): string {
  return `${proxy.protocol}://${formatProxyHostForUrl(proxy.host)}:${proxy.port}`;
}

export function formatDesktopProxySummary(proxy: DesktopScreenProxyInfo): string {
  const endpoint = formatDesktopProxyEndpoint(proxy);
  const auth = proxy.hasAuth ? "，需认证" : "";
  if (proxy.presetName || proxy.presetId) {
    const label = proxy.presetName ?? proxy.presetId!;
    return `${label}（${endpoint}${auth}）`;
  }
  return `${endpoint}${auth ? `（需认证）` : ""}`;
}

/* ---------------- secrets.json 存取 ---------------- */

export function proxyPresetSecretKey(presetId: string): string {
  return `desktop:proxy:${presetId}`;
}

export function screenProxySecretKey(screenId: string): string {
  return `desktop:screen-proxy:${screenId}`;
}

function parseStoredCredentials(raw: string | undefined): DesktopProxyCredentials | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as { username?: unknown; password?: unknown };
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const username = typeof parsed.username === "string" ? parsed.username : "";
    const password = typeof parsed.password === "string" ? parsed.password : "";
    if (/[\0\r\n]/.test(username) || /[\0\r\n]/.test(password)) return undefined;
    if (!username && !password) return undefined;
    return { username, password };
  } catch {
    return undefined;
  }
}

export function readProxyCredentialsFromMap(secrets: Secrets, key: string): DesktopProxyCredentials | undefined {
  return parseStoredCredentials(secrets[key]);
}

export function hasProxyCredentialsFromMap(secrets: Secrets, key: string): boolean {
  return Boolean(readProxyCredentialsFromMap(secrets, key));
}

export function readProxyCredentials(home: string, key: string): DesktopProxyCredentials | undefined {
  try {
    return parseStoredCredentials(readSecrets(home)[key]);
  } catch {
    return undefined;
  }
}

export function hasProxyCredentials(home: string, key: string): boolean {
  return Boolean(readProxyCredentials(home, key));
}

export function writeProxyCredentials(home: string, key: string, credentials: DesktopProxyCredentials | null): void {
  if (!credentials || (!credentials.username && !credentials.password)) {
    writeSecret(home, key, "");
    return;
  }
  const normalized = normalizeDesktopProxyCredentials(credentials.username, credentials.password);
  writeSecret(home, key, JSON.stringify(normalized));
}

export function deleteProxyPresetSecret(home: string, presetId: string): void {
  writeSecret(home, proxyPresetSecretKey(presetId), "");
}

export function deleteScreenProxySecret(home: string, screenId: string): void {
  writeSecret(home, screenProxySecretKey(screenId), "");
}

export function collectStoredDesktopProxySecrets(home: string): ProxyRedactInput[] {
  let all: Secrets;
  try {
    all = readSecrets(home);
  } catch {
    return [];
  }
  const out: ProxyRedactInput[] = [];
  for (const [key, raw] of Object.entries(all)) {
    if (!key.startsWith("desktop:proxy:") && !key.startsWith("desktop:screen-proxy:")) continue;
    const creds = parseStoredCredentials(raw);
    if (creds) out.push(creds);
    else if (raw) out.push(raw);
  }
  return out;
}

/* ---------------- 凭据擦除（错误/日志/输出） ---------------- */

function collectSecretForms(inputs: readonly ProxyRedactInput[]): string[] {
  const forms = new Set<string>();
  const add = (value: string | undefined) => {
    if (!value) return;
    forms.add(value);
    const encoded = encodeURIComponent(value);
    if (encoded !== value) forms.add(encoded);
    const decoded = tryDecodeURIComponent(value);
    if (decoded !== value) forms.add(decoded);
  };
  for (const item of inputs) {
    if (!item) continue;
    if (typeof item === "string") {
      add(item);
      continue;
    }
    if (item.proxyUrl) add(item.proxyUrl);
    if (item.url) add(item.url);
    const user = item.username ?? "";
    const pass = item.password ?? "";
    add(user);
    add(pass);
    if (user || pass) {
      add(`${user}:${pass}`);
      add(`${encodeURIComponent(user)}:${encodeURIComponent(pass)}`);
      add(Buffer.from(`${user}:${pass}`, "utf8").toString("base64"));
    }
  }
  return [...forms].filter(Boolean);
}

/**
 * 擦除文本中的代理凭据与令牌（含原文、percent-encoding、Basic base64、完整 proxyUrl 与任何内联 scheme://user:pass@）。
 */
export function redactDesktopProxySecrets(text: string, secrets: readonly ProxyRedactInput[]): string {
  if (!text) return text;
  let output = text;
  const forms = collectSecretForms(secrets)
    .sort((a, b) => b.length - a.length)
    .map((form) => {
      const guardStart = form.length <= 3 ? "(?<![0-9A-Za-z])" : "";
      const guardEnd = form.length <= 3 ? "(?![0-9A-Za-z])" : "";
      return `${guardStart}${escapeRegExp(form)}${guardEnd}`;
    });
  if (forms.length) {
    output = output.replace(new RegExp(forms.join("|"), "gi"), REDACTED);
  }
  output = output.replace(INLINE_URL_CRED_RE, (_match, scheme: string) => `${scheme}://${REDACTED}@`);
  return output;
}
