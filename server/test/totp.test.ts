import { describe, expect, it } from "vitest";
import { decodeBase32, parseTotpSecret, TOTP_SAFE_MARGIN_MS, totpAt, totpCode, totpRemainingMs } from "../src/totp.ts";

// RFC 6238 附录 B 的种子和时间（毫秒）
const SEEDS = { SHA1: "12345678901234567890", SHA256: "12345678901234567890123456789012", SHA512: "1234567890123456789012345678901234567890123456789012345678901234" };
const VECTORS: [number, Record<string, string>][] = [
  [59_000, { SHA1: "94287082", SHA256: "46119246", SHA512: "90693936" }],
  [1_111_111_109_000, { SHA1: "07081804", SHA256: "68084774", SHA512: "25091201" }],
  [1_111_111_111_000, { SHA1: "14050471", SHA256: "67062674", SHA512: "99943326" }],
  [1_234_567_890_000, { SHA1: "89005924", SHA256: "91819424", SHA512: "93441116" }],
  [2_000_000_000_000, { SHA1: "69279037", SHA256: "90698825", SHA512: "38618901" }],
  [20_000_000_000_000, { SHA1: "65353130", SHA256: "77737706", SHA512: "47863826" }],
];

describe("totp", () => {
  it("matches the RFC 6238 appendix B vectors for SHA1, SHA256 and SHA512 (8 digits), and truncates to 6", () => {
    for (const [now, expected] of VECTORS) {
      for (const algorithm of ["SHA1", "SHA256", "SHA512"] as const) {
        const key = Buffer.from(SEEDS[algorithm]);
        expect(totpAt({ kind: "key", key, digits: 8, period: 30, algorithm }, now), `${algorithm} @ ${now}`).toBe(expected[algorithm]);
        expect(totpAt({ kind: "key", key, digits: 6, period: 30, algorithm }, now)).toBe(expected[algorithm]!.slice(2));
      }
    }
  });

  it("decodes base32 keys (case, spaces and dashes ignored) and rejects other characters or short keys", () => {
    expect(decodeBase32("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ").toString("latin1")).toBe(SEEDS.SHA1);
    expect(decodeBase32("gezd gnbv gy3t qojq gezd gnbv gy3t qojq")).toEqual(Buffer.from(SEEDS.SHA1));
    expect(decodeBase32("JBSWY3DPEHPK3PXP")).toEqual(Buffer.from("Hello!\xde\xad\xbe\xef", "latin1"));
    expect(() => decodeBase32("not-a-key!")).toThrow(/base32/);
    expect(() => decodeBase32("JBSWY3DP")).toThrow(/太短/);
    // 报错里不带原值
    expect(() => decodeBase32("secret-with-1-and-0")).toThrow(/^两步验证密钥不是 base32 格式。$/);
  });

  it("parses plain keys, otpauth:// addresses and legacy numeric codes", () => {
    expect(parseTotpSecret("JBSWY3DPEHPK3PXP")).toEqual({ kind: "key", key: expect.any(Buffer), digits: 6, period: 30, algorithm: "SHA1" });
    const parsed = parseTotpSecret("otpauth://totp/Example%3Aalice%40example.net?secret=JBSWY3DPEHPK3PXP&issuer=Example&digits=8&period=60&algorithm=SHA256");
    expect(parsed).toEqual({ kind: "key", key: Buffer.from("Hello!\xde\xad\xbe\xef", "latin1"), digits: 8, period: 60, algorithm: "SHA256" });
    // 参数缺省：6 位、30 秒、SHA1
    expect(parseTotpSecret("otpauth://totp/X?secret=JBSWY3DPEHPK3PXP")).toMatchObject({ kind: "key", digits: 6, period: 30, algorithm: "SHA1" });
    expect(parseTotpSecret("otpauth://totp/X?secret=jbsw+y3dp-ehpk-3pxp")).toMatchObject({ kind: "key" });
    // 老插件按老文档直接返回当前验证码
    expect(parseTotpSecret(" 123456 ")).toEqual({ kind: "code", code: "123456" });
    expect(parseTotpSecret("12345678")).toEqual({ kind: "code", code: "12345678" });
    expect(() => parseTotpSecret("otpauth://hotp/X?secret=JBSWY3DPEHPK3PXP")).toThrow(/不是 totp/);
    expect(() => parseTotpSecret("otpauth://totp/X")).toThrow(/secret/);
    expect(() => parseTotpSecret("otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&digits=5")).toThrow(/digits/);
    expect(() => parseTotpSecret("otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&period=0")).toThrow(/period/);
    expect(() => parseTotpSecret("otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&algorithm=MD5")).toThrow(/algorithm/);
    expect(() => parseTotpSecret("12345")).toThrow(/base32/);
  });

  it("honours digits, period and algorithm from the otpauth:// address", () => {
    // 60 秒周期、8 位、SHA256：同一时刻和 30 秒周期的码不同（计数器不同）
    const secret = parseTotpSecret("otpauth://totp/X?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA&digits=8&period=60&algorithm=SHA256");
    expect(secret).toMatchObject({ kind: "key", digits: 8, period: 60, algorithm: "SHA256" });
    expect((secret as { key: Buffer }).key.equals(Buffer.from(SEEDS.SHA256))).toBe(true);
    expect(totpAt(secret, 1_111_111_109_000)).toBe(totpAt({ kind: "key", key: Buffer.from(SEEDS.SHA256), digits: 8, period: 60, algorithm: "SHA256" }, 1_111_111_109_000));
    expect(totpAt(secret, 1_111_111_109_000)).not.toBe("46119246");
  });

  it("returns the legacy numeric code as is and never waits for it", async () => {
    const slept: number[] = [];
    const { code, waitedMs } = await totpCode("123456", { now: () => 59_999, sleep: async (ms) => { slept.push(ms); } });
    expect(code).toBe("123456");
    expect(waitedMs).toBe(0);
    expect(slept).toEqual([]);
  });

  it("waits for the next period when less than 3 seconds remain, then uses the new period's code", async () => {
    const slept: number[] = [];
    let clock = 28_000; // 周期还剩 2 秒
    const { code, waitedMs } = await totpCode("JBSWY3DPEHPK3PXP", { now: () => clock, sleep: async (ms) => { slept.push(ms); clock += ms; } });
    expect(slept).toHaveLength(1);
    expect(slept[0]).toBeGreaterThanOrEqual(TOTP_SAFE_MARGIN_MS - 2_000);
    expect(waitedMs).toBe(slept[0]);
    expect(code).toBe(totpAt(parseTotpSecret("JBSWY3DPEHPK3PXP"), clock));
    expect(totpRemainingMs(parseTotpSecret("JBSWY3DPEHPK3PXP"), clock)).toBeGreaterThan(28_000);

    // 剩得够多就不等
    slept.length = 0;
    clock = 0;
    const quick = await totpCode("JBSWY3DPEHPK3PXP", { now: () => clock, sleep: async (ms) => { slept.push(ms); } });
    expect(slept).toEqual([]);
    expect(quick).toEqual({ code: totpAt(parseTotpSecret("JBSWY3DPEHPK3PXP"), 0), waitedMs: 0 });
    // 刚好 3 秒：不等；差 1 毫秒：等
    clock = 27_000;
    expect(totpRemainingMs(parseTotpSecret("JBSWY3DPEHPK3PXP"), clock)).toBe(TOTP_SAFE_MARGIN_MS);
    expect((await totpCode("JBSWY3DPEHPK3PXP", { now: () => clock, sleep: async (ms) => { slept.push(ms); } })).waitedMs).toBe(0);
    clock = 27_001;
    expect((await totpCode("JBSWY3DPEHPK3PXP", { now: () => clock, sleep: async (ms) => { slept.push(ms); clock += ms; } })).waitedMs).toBeGreaterThan(0);
  });

  it("errors never echo the secret", () => {
    const secret = "SUPER-SECRET-VALUE-1234";
    let message = "";
    try { parseTotpSecret(secret); } catch (error) { message = String((error as Error).message); }
    expect(message).not.toContain("SUPER");
    expect(message).not.toContain("1234");
  });
});
