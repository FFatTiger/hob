import { describe, expect, it } from "vitest";
import { makeHob } from "./helpers.ts";
import { readLoginAuto, saveLoginAuto, savedLoginScope, restrictLoginScope } from "../src/login-auto.ts";
import type { FillLoginCandidate, LoginApprovalScope } from "../../shared/types.ts";

const item = { provider: "tools", itemId: "a", host: "studio.example.org", username: "reader" };
const candidate: FillLoginCandidate = {
  provider: item.provider, providerName: "示例密码库", id: item.itemId, username: item.username,
  name: "资料库", uris: ["https://studio.example.org"], hasPassword: true, hasTotp: true,
  capabilities: { canSecret: true, canSave: true, fillTotp: true, usePasskeys: true, supportsPasskeys: true },
};
const both: LoginApprovalScope = { methods: ["password", "totp"], autoSubmit: true };

describe("复用已有登录授权", () => {
  it("旧记录仅允许填密码，不能静默升级为提交、验证器或通行密钥", () => {
    const hob = makeHob();
    try {
      saveLoginAuto(hob.home, item);
      const saved = readLoginAuto(hob.home)[0]!;
      expect(savedLoginScope(saved, "password")).toEqual({ methods: ["password"], autoSubmit: false });
      expect(savedLoginScope(saved, "totp")).toBeUndefined();
      expect(savedLoginScope(saved, "passkey")).toBeUndefined();
    } finally { hob.close(); }
  });
  it("新批准只对列出的方式生效，改为仅用通行密钥后不能再自动填密码", () => {
    const hob = makeHob();
    try {
      saveLoginAuto(hob.home, { ...item, scope: both });
      const saved = readLoginAuto(hob.home)[0]!;
      expect(savedLoginScope(saved, "password")).toEqual(both);
      expect(savedLoginScope(saved, "totp")).toEqual(both);
      expect(savedLoginScope(saved, "passkey")).toBeUndefined();
      saveLoginAuto(hob.home, { ...item, scope: { methods: ["passkey"] } });
      const next = readLoginAuto(hob.home);
      expect(next).toHaveLength(1);
      expect(savedLoginScope(next[0]!, "password")).toBeUndefined();
      expect(savedLoginScope(next[0]!, "passkey")?.autoSubmit).toBe(false);
    } finally { hob.close(); }
  });
  it("损坏、未知或缺少授权方式的记录不得升级或回退为密码权限", () => {
    for (const scope of [null, {}, { methods: "password" }, { methods: ["password", "other"] }, { methods: [] }]) {
      expect(savedLoginScope({ ...item, at: "", scope } as any, "password")).toBeUndefined();
    }
    expect(savedLoginScope({ ...item, at: "", scope: { methods: ["password"], autoSubmit: "true" } } as any, "password")?.autoSubmit).not.toBe(true);
  });
  it("同名账号的动态口令授权仅限选中时具备该能力且开关已开启的条目", () => {
    expect(restrictLoginScope(both, candidate)).toEqual(both);
    for (const c of [{ ...candidate, hasTotp: false }, { ...candidate, capabilities: { ...candidate.capabilities!, fillTotp: false } }]) {
      expect(restrictLoginScope(both, c)).toEqual({ methods: ["password"], autoSubmit: true });
    }
    expect(restrictLoginScope({ methods: ["password"] }, candidate)?.methods).toEqual(["password"]);
  });
});
