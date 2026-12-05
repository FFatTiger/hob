// 远程记忆后端共用的安全原语：明文 http 网段限制、URL 校验、防符号链接 0600 原子写、UTF-16 安全截断。
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** 明文 http 只许这些网段（本机 / 局域网 / Tailscale / IPv6 ULA 与 link-local）。 */
const PRIVATE_IPV4_RANGES: readonly (readonly [number, number])[] = [
  [ipv4ToInt([127, 0, 0, 0]), 8],
  [ipv4ToInt([10, 0, 0, 0]), 8],
  [ipv4ToInt([172, 16, 0, 0]), 12],
  [ipv4ToInt([192, 168, 0, 0]), 16],
  [ipv4ToInt([169, 254, 0, 0]), 16],
  [ipv4ToInt([100, 64, 0, 0]), 10], // Tailscale
];

function ipv4ToInt(octets: readonly number[]): number {
  return ((octets[0]! << 24) | (octets[1]! << 16) | (octets[2]! << 8) | octets[3]!) >>> 0;
}

function isPrivateIpv4(hostname: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) return false;
  const octets = match.slice(1).map(Number);
  if (octets.some((octet) => octet > 255)) return false;
  const value = ipv4ToInt(octets);
  return PRIVATE_IPV4_RANGES.some(([base, bits]) => value >>> (32 - bits) === base >>> (32 - bits));
}

/** IPv6 ULA（fc00::/7，含 Tailscale 的 fd7a:115c:a1e0::/48）和 link-local（fe80::/10）。 */
function isPrivateIpv6(hostname: string): boolean {
  if (!hostname.startsWith("[") || !hostname.endsWith("]")) return false;
  const address = hostname.slice(1, -1).toLowerCase();
  return /^f[cd][0-9a-f]{2}:/.test(address) || /^fe[89ab][0-9a-f]:/.test(address);
}

/** 明文 http 只留给不会离开用户自己网络的地址；公网必须 https。 */
export function isPlainHttpAllowedHost(hostname: string): boolean {
  if (LOOPBACK_HOSTNAMES.has(hostname)) return true;
  if (isPrivateIpv4(hostname) || isPrivateIpv6(hostname)) return true;
  return /^[a-z0-9-]+(\.[a-z0-9-]+)*\.(local|ts\.net)$/.test(hostname);
}

export function normalizeBase(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

export function isRedirect(status: number): boolean {
  return status >= 300 && status < 400;
}

export function jsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function errorCodeOf(data: unknown): string | null {
  if (!isRecord(data)) return null;
  const code = data.code;
  return typeof code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : null;
}

/** 按 UTF-16 长度截断，不切开代理对（emoji 等补充平面字符）。 */
export function clip(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  const code = text.charCodeAt(max - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

export function stripControl(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f)) out += ch;
  }
  return out;
}

export function inlineText(text: string): string {
  return stripControl(text).replace(/\s+/g, " ").trim();
}

export function clipWithEllipsis(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 1) return clip(text, max);
  return `${clip(text, max - 1)}…`;
}

export type RemoteBaseUrlCheck =
  | { ok: true; baseUrl: string; url: URL }
  | { ok: false; reason: "invalid_url" | "insecure_http"; message: string };

export interface ValidateRemoteBaseUrlOptions {
  /** 服务显示名（用于报错文案，如 "Lore" / "Kioku"） */
  label: string;
  /** 严格模式：额外禁止空白、控制符、userinfo、query、hash */
  strict?: boolean;
}

/** 校验远程记忆服务地址（http/https + 公网禁明文 http；strict 模式额外禁控制符/userinfo/query/hash）。 */
export function validateRemoteBaseUrl(
  raw: string,
  options: ValidateRemoteBaseUrlOptions,
): RemoteBaseUrlCheck {
  const { label, strict = false } = options;
  if (strict && /\p{Cc}/u.test(raw)) {
    return { ok: false, reason: "invalid_url", message: `${label} 服务地址不能包含空白或控制字符` };
  }
  const clean = normalizeBase(raw);
  if (!clean) {
    return { ok: false, reason: "invalid_url", message: `${label} 服务地址不能为空` };
  }
  if (strict && /[\s\p{Cc}]/u.test(clean)) {
    return { ok: false, reason: "invalid_url", message: `${label} 服务地址不能包含空白或控制字符` };
  }
  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    return { ok: false, reason: "invalid_url", message: `${label} 服务地址不是合法的 URL` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: "invalid_url", message: `${label} 服务地址必须是 http(s)` };
  }
  if (strict && (parsed.username || parsed.password || parsed.search || parsed.hash)) {
    return {
      ok: false,
      reason: "invalid_url",
      message: `${label} 服务地址不能包含用户名、密码、查询参数或片段`,
    };
  }
  if (parsed.protocol === "http:" && !isPlainHttpAllowedHost(parsed.hostname)) {
    return {
      ok: false,
      reason: "insecure_http",
      message: "公网地址必须用 https；明文 http 只允许本机或局域网地址",
    };
  }
  return { ok: true, baseUrl: clean, url: parsed };
}

export function isSymlinkPath(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** 创建 0700 目录并拒绝符号链接（含悬空符号链接）。 */
export function ensureSafeDir(dir: string, label: string): string {
  if (isSymlinkPath(dir)) {
    throw new Error(`${label} 目录是个符号链接，不往里面写`);
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (isSymlinkPath(dir)) {
    throw new Error(`${label} 目录是个符号链接，不往里面写`);
  }
  chmodSync(dir, 0o700);
  return dir;
}

/**
 * 试写探测：确认 dir 下能以 0600 原子写落盘（临时文件 + 同目录重命名 + 清理），但不碰目标文件内容。
 * 用于“远端调用成功后才写本地记录”的场景：写不进去就必须在调远端之前发现，否则远端会重复创建。
 */
export function probeSecureWrite(dir: string, fileName: string, label: string): void {
  ensureSafeDir(dir, label);
  const path = join(dir, fileName);
  if (isSymlinkPath(path)) {
    throw new Error(`${label} 是个符号链接，不往里面写`);
  }
  if (existsSync(path)) {
    let isFile: boolean;
    try {
      isFile = lstatSync(path).isFile();
    } catch {
      throw new Error(`${label} 无法检查，不往里面写`);
    }
    if (!isFile) throw new Error(`${label} 不是普通文件，不往里面写`);
  }
  const tmp = join(dir, `.${fileName}.${process.pid}.${randomUUID().slice(0, 8)}.probe`);
  const moved = `${tmp}.ok`;
  try {
    writeFileSync(tmp, "", { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, moved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    throw new Error(`${label} 所在目录写不进去${code ? `（${code}）` : ""}`);
  } finally {
    for (const name of [tmp, moved]) {
      try {
        rmSync(name, { force: true });
      } catch {
        // 清理探测文件失败忽略
      }
    }
  }
}

/** 0600 原子写 JSON 文件，拒绝目录和目标路径为符号链接（含悬空符号链接）。 */
export function writeSecureJsonAtomic(dir: string, fileName: string, value: unknown, label: string): void {
  ensureSafeDir(dir, label);
  const path = join(dir, fileName);
  if (isSymlinkPath(path)) {
    throw new Error(`${label} 配置文件是个符号链接，不往里面写`);
  }
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // 清理临时文件失败忽略
    }
    throw error;
  }
}
