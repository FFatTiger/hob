import { describe, expect, it } from "vitest";
import { canonicalTotp, pickTotpSecret, totpSetupAvailable, type TotpCandidate } from "../src/totp-setup.ts";
import { parseTotpSecret } from "../src/totp.ts";
import { makeHob } from "./helpers.ts";

const KEY = "KRSXG5CTMVRXEZLUKE3TG6ZA";

describe("save_2fa_secret", () => {
  it("is offered only when a credential plugin with the save role has the fill-2FA switch on", () => {
    const hob = makeHob({}, { env: { HOB_DESKTOP_URL: "http://127.0.0.1:1", HOB_DESKTOP_TOKEN: "t" } });
    try {
      const plugin = { pluginId: "vault", providerName: "测试密码库", service: "vault", tool: "credentials_save", role: "save" as const };
      const runtime = { ...hob.runtime, plugins: { credentialProviders: () => [plugin], fillsTotp: () => false } } as any;
      expect(totpSetupAvailable(runtime, "hob")).toBe(false);
      runtime.plugins.fillsTotp = () => true;
      expect(totpSetupAvailable(runtime, "hob")).toBe(true);
      expect(totpSetupAvailable({ ...runtime, plugins: { credentialProviders: () => [], fillsTotp: () => true } }, "hob")).toBe(false);
    } finally { hob.close(); }
  });

  it("prefers the otpauth:// link, then an input value, then text near a hint; text needs a digit so long uppercase words don't pass", () => {
    const groups = KEY.match(/.{4}/g)!.join(" ");
    const link = `otpauth://totp/Example:lin%40example.com?secret=${KEY}&issuer=Example`;
    expect(pickTotpSecret([{ value: groups, where: "text", hint: "扫不了二维码？手动输入密钥，或者复制这串字：" }, { value: link, where: "link", hint: "手动输入密钥" }])).toEqual({ value: KEY, shown: [KEY, groups, link] });
    expect(pickTotpSecret([{ value: groups, where: "text", hint: "或者复制这串字" }])?.value).toBe(KEY);
    expect(pickTotpSecret([{ value: groups, where: "input", hint: "" }, { value: groups, where: "text", hint: "密钥" }])?.shown).toEqual([KEY, groups]);
    // 全字母的大写单词、太短的、带 0/1/8/9 的都不算
    expect(pickTotpSecret([{ value: "AUTHENTICATION", where: "text", hint: "两步验证密钥" }])).toBeUndefined();
    expect(pickTotpSecret([{ value: "AUTHENTICATION TOKEN REQUIRED", where: "text", hint: "secret" }])).toBeUndefined();
    expect(pickTotpSecret([{ value: "JBSWY3DP", where: "text", hint: "secret" }])).toBeUndefined();
    expect(pickTotpSecret([{ value: "KRSXG5CTMVRXEZLUKE3TG6ZA", where: "text", hint: "" }])?.value).toBe(KEY);
    expect(pickTotpSecret([])).toBeUndefined();
  });

  it("stores a plain base32 key for default parameters and keeps the otpauth:// address when it carries other parameters", () => {
    const secret = parseTotpSecret(`otpauth://totp/X?secret=${KEY}`);
    expect(canonicalTotp(secret as { kind: "key" }, `otpauth://totp/X?secret=${KEY}`)).toBe(KEY);
    const custom = `otpauth://totp/X?secret=${KEY}&digits=8&period=60&algorithm=SHA256`;
    expect(canonicalTotp(parseTotpSecret(custom) as { kind: "key" }, custom)).toBe(custom);
    const candidates: TotpCandidate[] = [{ value: custom, where: "link", hint: "密钥" }];
    expect(pickTotpSecret(candidates)).toEqual({ value: custom, shown: [custom] });
  });
});
