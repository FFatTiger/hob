import { describe, expect, it, vi } from "vitest";
import { DesktopToolSession, filledSecretsFor } from "../src/desktop-tools.ts";
import { canonicalTotp, pickTotpSecret, saveTotpFromPage, totpSetupAvailable, type TotpCandidate } from "../src/totp-setup.ts";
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

  it("saveTotpFromPage operates on explicit screenId with ownerJobId and records secrets only on target screenId", async () => {
    const hob = makeHob({}, { env: { HOB_DESKTOP_URL: "http://127.0.0.1:1", HOB_DESKTOP_TOKEN: "t" } });
    const filled: string[] = [];
    const seenSessions: Array<{ screenId: string; ownerJobId?: string }> = [];
    const savedCalls: Record<string, unknown>[] = [];
    const fakeFrame = {
      url: () => "https://bank.example.org/account/2fa",
      locator: () => ({
        nth: () => ({ fill: async (value: string) => { filled.push(value); } }),
      }),
      evaluate: async (fn: Function) => fn.toString().includes("__hobLoginNodes")
        ? [{fields:[{type:"text",autocomplete:"one-time-code",editable:true,index:0}],submitters:[]}]
        : [{ value: `otpauth://totp/Bank:alt%40example.com?secret=${KEY}`, where: "link", hint: "手动输入密钥" }],
    };
    const fakePage = {
      url: () => "https://bank.example.org/account/2fa",
      mainFrame: () => fakeFrame,
      frames: () => [fakeFrame],
    };
    const spy = vi.spyOn(DesktopToolSession.prototype, "withCurrentPage").mockImplementation(async function (this: DesktopToolSession, run) {
      seenSessions.push({ screenId: this.screenId, ownerJobId: this.ownerJobId });
      return run(fakePage as any);
    });
    const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
    try {
      const runtime = {
        ...hob.runtime,
        desktopScreens: {
          primaryScreenId: (id: string) => id,
          resolve: (screenId: string) => screenId === "sc-totp427"
            ? { id: "sc-totp427", assistantId: "hob", kind: "named", loginIsolation: "isolated" }
            : screenId === "sc-other-assistant"
              ? { id: "sc-other-assistant", assistantId: "other", kind: "named", loginIsolation: "shared" }
              : undefined,
        },
        plugins: {
          credentialProviders: (_assistant: string, role: string) => [{ pluginId: "vault", providerName: "测试密码库", service: "vault", tool: role, role }],
          fillsTotp: () => true,
          callCredential: async (provider: { role: string }, args: Record<string, unknown>) => {
            if (provider.role === "list") return { logins: [{ id: "bank-alt", name: "Example 银行", username: "alt@example.com", uris: ["https://bank.example.org/"] }] };
            if (provider.role === "secret") return { username: "alt@example.com", password: "bank-alt-password" };
            savedCalls.push(args);
            return { id: "bank-alt" };
          },
        },
      } as any;

      const reply = await saveTotpFromPage(runtime, "hob", "bank.example.org", "alt@example.com", { screenId: "sc-totp427", ownerJobId: "t-totp427" });
      expect(reply).toContain("已把 bank.example.org 的两步验证密钥存进 测试密码库");
      expect(seenSessions).toEqual([{ screenId: "sc-totp427", ownerJobId: "t-totp427" }]);
      expect(savedCalls).toHaveLength(1);
      expect(savedCalls[0]).toMatchObject({ id: "bank-alt", totp: KEY });
      expect(filled).toHaveLength(1);
      expect(filled[0]).toMatch(/^\d{6}$/);
      // 脱敏仅记在目标 screenId，不串到主屏 hob
      expect(filledSecretsFor(runtime, "sc-totp427")).toEqual(expect.arrayContaining([KEY, filled[0]]));
      expect(filledSecretsFor(runtime, "hob")).toEqual([]);

      // 屏幕不存在或归属其他助手时拒绝执行，不触碰浏览器也不写密码库
      await expect(saveTotpFromPage(runtime, "hob", "bank.example.org", "alt@example.com", { screenId: "sc-missing" })).rejects.toThrow("不存在或不属于当前助手");
      await expect(saveTotpFromPage(runtime, "hob", "bank.example.org", "alt@example.com", { screenId: "sc-other-assistant" })).rejects.toThrow("不存在或不属于当前助手");

      // 异步过程中切屏时中止，不保存 TOTP 也不填表
      let calls = 0;
      await expect(saveTotpFromPage(runtime, "hob", "bank.example.org", "alt@example.com", {
        screenId: "sc-totp427",
        assertScreenUnchanged: () => {
          calls += 1;
          if (calls >= 3) throw new Error("当前会话在登录操作期间已切换屏幕");
        },
      })).rejects.toThrow("已切换屏幕");
      expect(savedCalls).toHaveLength(1);
    } finally {
      spy.mockRestore();
      disposeSpy.mockRestore();
      hob.close();
    }
  });
});
