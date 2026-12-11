import { createHmac } from "node:crypto";

/**
 * 两步验证码（RFC 6238）。密码管理插件 `secret` 角色返回的 `totp` 有三种写法，这里都认：
 * 纯 base32 密钥（JBSWY3DPEHPK3PXP，可带空格或短横线）、`otpauth://totp/...?secret=…&digits=…&period=…&algorithm=…` 地址、
 * 以及按老文档写的「当前验证码」本身（6–8 位纯数字，直接用）。
 */
export type TotpAlgorithm = "SHA1" | "SHA256" | "SHA512";
export type TotpSecret = { kind: "key"; key: Buffer; digits: number; period: number; algorithm: TotpAlgorithm } | { kind: "code"; code: string };

/** 离周期结束不到这么久就不填，等下一个周期再算，免得刚填完就过期。 */
export const TOTP_SAFE_MARGIN_MS = 3_000;

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function decodeBase32(text: string): Buffer {
  const clean = text.toUpperCase().replace(/[\s=-]/g, "");
  if (!clean || /[^A-Z2-7]/.test(clean)) throw new Error("两步验证密钥不是 base32 格式。");
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of clean) {
    value = (value << 5) | BASE32.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  if (bytes.length < 8) throw new Error("两步验证密钥太短。");
  return Buffer.from(bytes);
}

export function encodeBase32(key: Buffer): string {
  let bits = 0;
  let value = 0;
  let text = "";
  for (const byte of key) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      text += BASE32[(value >>> bits) & 31];
    }
  }
  if (bits) text += BASE32[(value << (5 - bits)) & 31];
  return text;
}

/** 把插件给的 totp 字段解析成能算码的东西；不是密钥也不是验证码时报错（错误里不带原值）。 */
export function parseTotpSecret(value: string): TotpSecret {
  const text = value.trim();
  if (/^\d{6,8}$/.test(text)) return { kind: "code", code: text };
  if (/^otpauth:\/\//i.test(text)) {
    let url: URL;
    try { url = new URL(text); } catch { throw new Error("otpauth:// 地址格式不对。"); }
    if (url.protocol !== "otpauth:" || url.host.toLowerCase() !== "totp") throw new Error("otpauth:// 地址不是 totp 类型。");
    const secret = url.searchParams.get("secret") ?? "";
    const digits = Number(url.searchParams.get("digits") ?? 6);
    const period = Number(url.searchParams.get("period") ?? 30);
    const algorithm = (url.searchParams.get("algorithm") ?? "SHA1").toUpperCase();
    if (!secret || !/^[A-Za-z2-7\s=-]+$/.test(secret)) throw new Error("otpauth:// 地址里没有可用的 secret。");
    if (!Number.isInteger(digits) || digits < 6 || digits > 8) throw new Error("otpauth:// 地址里的 digits 要是 6–8。");
    if (!Number.isInteger(period) || period < 1 || period > 300) throw new Error("otpauth:// 地址里的 period 不合理。");
    if (algorithm !== "SHA1" && algorithm !== "SHA256" && algorithm !== "SHA512") throw new Error("otpauth:// 地址里的 algorithm 不支持。");
    return { kind: "key", key: decodeBase32(secret), digits, period, algorithm };
  }
  return { kind: "key", key: decodeBase32(text), digits: 6, period: 30, algorithm: "SHA1" };
}

function hotp(key: Buffer, counter: number, digits: number, algorithm: TotpAlgorithm): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac(algorithm.toLowerCase() as "sha1" | "sha256" | "sha512", key).update(message).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary = ((digest[offset]! & 0x7f) << 24) | (digest[offset + 1]! << 16) | (digest[offset + 2]! << 8) | digest[offset + 3]!;
  return String(binary % 10 ** digits).padStart(digits, "0");
}

/** 某个时刻的验证码（不给 now 就是现在）。 */
export function totpAt(secret: TotpSecret, now: number = Date.now()): string {
  if (secret.kind === "code") return secret.code;
  return hotp(secret.key, Math.floor(Math.floor(now / 1000) / secret.period), secret.digits, secret.algorithm);
}

/** 离当前周期结束还有多久。 */
export function totpRemainingMs(secret: TotpSecret, now: number = Date.now()): number {
  if (secret.kind === "code") return Number.POSITIVE_INFINITY;
  const period = secret.period * 1000;
  return period - (now % period);
}

export type TotpNow = { now?: () => number; sleep?: (ms: number) => Promise<void> };

/**
 * 算出要填进页面的验证码：离周期结束不到 TOTP_SAFE_MARGIN_MS 时先等到下一个周期。
 * 返回 waitedMs 让调用方和测试知道等了多久。
 */
export async function totpCode(value: string, timing: TotpNow = {}): Promise<{ code: string; waitedMs: number }> {
  const secret = parseTotpSecret(value);
  const now = timing.now ?? Date.now;
  const sleep = timing.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const remaining = totpRemainingMs(secret, now());
  if (remaining < TOTP_SAFE_MARGIN_MS) {
    const wait = remaining + 50;
    await sleep(wait);
    return { code: totpAt(secret, now()), waitedMs: wait };
  }
  return { code: totpAt(secret, now()), waitedMs: 0 };
}
