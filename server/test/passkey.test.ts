import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { PasskeyCredential } from "../../shared/types.ts";
import { DesktopToolSession } from "../src/desktop-tools.ts";
import {
  decodePasskeyCredentialId,
  decodePasskeyPrivateKey,
  decodePasskeyUserHandle,
  fromCdpCredential,
  normalizePasskeyRpId,
  PasskeySession,
  passkeysForHost,
  passkeyWaitMs,
  samePasskeyCredentialId,
  toCdpCredential,
  usablePasskeys,
} from "../src/passkey.ts";
import { readPasskeys } from "../src/login.ts";
import { makeHob } from "./helpers.ts";

const pkcs8 = () => generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
const key = (overrides: Partial<PasskeyCredential> = {}): PasskeyCredential => ({ credentialId: "a2V5LTE=", rpId: "example.org", userHandle: "bGlu", keyValue: pkcs8(), counter: 4, discoverable: true, userName: "lin@example.org", ...overrides });

describe("passkey credentials", () => {
  it("maps the protocol shape to the CDP credential and back", () => {
    const value = pkcs8();
    const cdp = toCdpCredential(key({ keyValue: value }));
    expect(cdp).toEqual({ credentialId: "a2V5LTE=", rpId: "example.org", privateKey: value, userHandle: "bGlu", signCount: 4, isResidentCredential: true, userName: "lin@example.org" });
    expect(cdp.privateKey).toMatch(/^MIGH/);
    expect(fromCdpCredential(cdp)).toEqual({ credentialId: "a2V5LTE=", rpId: "example.org", userHandle: "bGlu", keyValue: value, counter: 4, discoverable: true, userName: "lin@example.org" });
    // 不是可发现密钥、没有用户名
    expect(toCdpCredential(key({ discoverable: false, userName: undefined }))).toMatchObject({ isResidentCredential: false });
    expect("userName" in toCdpCredential(key({ userName: undefined }))).toBe(false);
  });

  it("reads passkeys from a provider's secret, dropping malformed entries", () => {
    const good = key();
    const read = readPasskeys([good, { ...good, credentialId: "" }, { ...good, keyValue: 5 }, { ...good, counter: -1 }, null, "x", { ...good, counter: "7" }]);
    expect(read).toHaveLength(1);
    expect(read[0]).toEqual(good);
    expect(readPasskeys(undefined)).toEqual([]);
    expect(readPasskeys({ passkeys: [] })).toEqual([]);
  });

  it("only loads keys whose rpId is the page host or a parent of it, and only usable P-256 keys", () => {
    const keys = [key(), key({ credentialId: "b3RoZXI=", rpId: "login.example.org" }), key({ credentialId: "YmFk=", rpId: "other.test" }), key({ credentialId: "YnJva2Vu", keyValue: "bm90IGEga2V5" })];
    // 页面 login.example.org：rpId 是它自己的、它上级域名 example.org 的都装（坏私钥在这一步不挑，挂的时候才挑）；别的网站的不装
    expect(passkeysForHost(keys, "login.example.org").map((item) => item.credentialId).sort()).toEqual(["a2V5LTE=", "b3RoZXI=", "YnJva2Vu"].sort());
    // 反过来不行：example.org 的页面用不了 login.example.org 的钥匙
    expect(passkeysForHost(keys, "example.org").map((item) => item.credentialId)).toEqual(["a2V5LTE=", "YnJva2Vu"]);
    const { ok, broken } = usablePasskeys(keys);
    expect(ok).toHaveLength(3);
    expect(broken).toBe(1);
    expect(usablePasskeys([key({ keyValue: "bm90IGEga2V5" }), key({ keyValue: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "der", type: "pkcs8" }).toString("base64") })]).ok).toEqual([]);
  });

  it("waits two minutes by default (HOB_PASSKEY_WAIT_MS overrides it; the e2e test sets it to keep the timeout case short)", () => {
    expect(passkeyWaitMs()).toBe(120_000);
  });

  it("PasskeySession.mount targets explicit screenId and ownerJobId without defaulting to primary screen", async () => {
    const hob = makeHob();
    const mountedTargets: Array<{ screenId: string; ownerJobId?: string }> = [];
    const cdpSent: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const fakeCdp = {
      send: async (method: string, params?: Record<string, unknown>) => {
        cdpSent.push({ method, params });
        if (method === "WebAuthn.addVirtualAuthenticator") return { authenticatorId: "auth-sc-1" };
        return {};
      },
      on: () => {},
      off: () => {},
      detach: async () => {},
    };
    const fakeBrowser = { on: () => {}, off: () => {} };
    const fakePage = {
      url: () => "https://example.org/login",
      context: () => ({ newCDPSession: async () => fakeCdp }),
    };
    const openSpy = vi.spyOn(DesktopToolSession.prototype, "openCurrentPage").mockImplementation(async function (this: DesktopToolSession) {
      mountedTargets.push({ screenId: this.screenId, ownerJobId: this.ownerJobId });
      return { page: fakePage as any, browser: fakeBrowser as any, close: async () => {} };
    });
    const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
    const resolveSpy = vi.spyOn(hob.runtime.desktopScreens, "resolve").mockImplementation((screenId: string) => {
      if (screenId === "ep-pk427") return { id: "ep-pk427", assistantId: "hob", kind: "ephemeral", loginIsolation: "isolated" } as any;
      if (screenId === "ep-other") return { id: "ep-other", assistantId: "other", kind: "ephemeral", loginIsolation: "shared" } as any;
      return undefined;
    });
    try {
      const session = await PasskeySession.mount(hob.runtime, "hob", {
        uris: ["https://example.org/"],
        expectedUrl: "https://example.org/login",
        host: "example.org",
        passkeys: [key()],
        purpose: "present",
        screenId: "ep-pk427",
        ownerJobId: "t-pk427",
        place: { topicId: "tp-1" },
      });
      expect(session.screenId).toBe("ep-pk427");
      expect(mountedTargets).toEqual([{ screenId: "ep-pk427", ownerJobId: "t-pk427" }]);
      expect(cdpSent.map((c) => c.method)).toEqual(["WebAuthn.enable", "WebAuthn.addVirtualAuthenticator", "WebAuthn.addCredential"]);
      await session.dispose();

      // 不存在或跨助手屏幕拒绝挂载，不调用 openCurrentPage
      await expect(PasskeySession.mount(hob.runtime, "hob", {
        uris: ["https://example.org/"],
        expectedUrl: "https://example.org/login",
        host: "example.org",
        passkeys: [key()],
        purpose: "present",
        screenId: "ep-missing",
      })).rejects.toThrow("不存在或不属于当前助手");
      await expect(PasskeySession.mount(hob.runtime, "hob", {
        uris: ["https://example.org/"],
        expectedUrl: "https://example.org/login",
        host: "example.org",
        passkeys: [key()],
        purpose: "present",
        screenId: "ep-other",
      })).rejects.toThrow("不存在或不属于当前助手");
      expect(mountedTargets).toHaveLength(1);

      // 异步打开页面后若切屏，中止在 addVirtualAuthenticator 之前
      let checks = 0;
      await expect(PasskeySession.mount(hob.runtime, "hob", {
        uris: ["https://example.org/"],
        expectedUrl: "https://example.org/login",
        host: "example.org",
        passkeys: [key()],
        purpose: "present",
        screenId: "ep-pk427",
        assertScreenUnchanged: () => {
          checks += 1;
          if (checks >= 2) throw new Error("已切换屏幕");
        },
      })).rejects.toThrow("已切换屏幕");
      expect(cdpSent.filter((c) => c.method === "WebAuthn.addVirtualAuthenticator")).toHaveLength(1);
    } finally {
      resolveSpy.mockRestore();
      openSpy.mockRestore();
      disposeSpy.mockRestore();
      hob.close();
    }
  });

  it("decodes Bitwarden native UUID, b64. prefix, unpadded base64url, and PEM passkey formats into canonical CDP base64", () => {
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const der = pair.privateKey.export({ format: "der", type: "pkcs8" });
    const pem = pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const keyB64Url = der.toString("base64url");
    const keyStdB64 = der.toString("base64");

    // 1. UUID credentialId：必须按 16 字节大端 hex 解码，绝不能误按 27 字节 base64url 解码
    const uuid = "08d70b74-e9f5-4522-a425-e5dcd40107e7";
    const uuidBytes = Buffer.from("08d70b74e9f54522a425e5dcd40107e7", "hex");
    expect(decodePasskeyCredentialId(uuid)?.equals(uuidBytes)).toBe(true);
    expect(decodePasskeyCredentialId(uuid.toUpperCase())?.equals(uuidBytes)).toBe(true);
    expect(decodePasskeyCredentialId(uuid)?.length).toBe(16);

    // 2. b64. 前缀（base64url 无填充与 standard base64）和裸无填充 base64url
    const raw32 = Buffer.from([0xfb, 0xff, 0xfe, 0x3e, 0x3f, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    const b64Prefix = `b64.${raw32.toString("base64url")}`;
    expect(decodePasskeyCredentialId(b64Prefix)?.equals(raw32)).toBe(true);
    expect(decodePasskeyCredentialId(`b64.${raw32.toString("base64")}`)?.equals(raw32)).toBe(true);
    expect(decodePasskeyCredentialId(raw32.toString("base64url"))?.equals(raw32)).toBe(true);
    expect(samePasskeyCredentialId(uuid, uuidBytes.toString("base64"))).toBe(true);
    expect(samePasskeyCredentialId(b64Prefix, raw32.toString("base64"))).toBe(true);
    expect(samePasskeyCredentialId(uuid, b64Prefix)).toBe(false);

    // 3. 无效 credentialId 拒绝
    for (const bad of ["", "   ", "b64.", "b64.#$%&", "abc+def-ghi", "abcde", "AB", "a".repeat(2000)]) {
      expect(decodePasskeyCredentialId(bad), `bad=${bad}`).toBeUndefined();
    }

    // 4. userHandle：空串/省略 -> 空 Buffer；base64url（含 -/_ 无填充）正常解码；> 64 字节拒绝
    const uhBytes = Buffer.from([0xff, 0xfe, 0xfb, 0x3e, 0x3f, 0x01, 0x02]);
    expect(decodePasskeyUserHandle("")?.length).toBe(0);
    expect(decodePasskeyUserHandle(undefined)?.length).toBe(0);
    expect(decodePasskeyUserHandle(uhBytes.toString("base64url"))?.equals(uhBytes)).toBe(true);
    expect(decodePasskeyUserHandle(`b64.${uhBytes.toString("base64url")}`)?.equals(uhBytes)).toBe(true);
    expect(decodePasskeyUserHandle(Buffer.alloc(64, 7).toString("base64url"))?.length).toBe(64);
    expect(decodePasskeyUserHandle(Buffer.alloc(65, 7).toString("base64url"))).toBeUndefined();
    expect(decodePasskeyUserHandle("bad!user")).toBeUndefined();

    // 5. 私钥：base64url 无填充 / standard base64 / b64. / PEM 均还原为一致 PKCS#8 P-256 DER；P-384 与 RSA 拒绝
    expect(decodePasskeyPrivateKey(keyB64Url)?.equals(der)).toBe(true);
    expect(decodePasskeyPrivateKey(keyStdB64)?.equals(der)).toBe(true);
    expect(decodePasskeyPrivateKey(`b64.${keyB64Url}`)?.equals(der)).toBe(true);
    expect(decodePasskeyPrivateKey(pem)?.equals(der)).toBe(true);
    const p384 = generateKeyPairSync("ec", { namedCurve: "P-384" }).privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url");
    expect(decodePasskeyPrivateKey(p384)).toBeUndefined();

    // 6. toCdpCredential 输出规范标准 base64、小写无尾点 rpId，且 readPasskeys 兼容省略/null userHandle
    expect(normalizePasskeyRpId("  EXAMPLE.ORG. ")).toBe("example.org");
    const cdp = toCdpCredential({
      credentialId: uuid,
      rpId: "EXAMPLE.ORG.",
      userHandle: uhBytes.toString("base64url"),
      keyValue: keyB64Url,
      counter: 12,
      discoverable: true,
      userName: "alice@example.org",
    });
    expect(cdp).toEqual({
      credentialId: uuidBytes.toString("base64"),
      rpId: "example.org",
      privateKey: keyStdB64,
      userHandle: uhBytes.toString("base64"),
      signCount: 12,
      isResidentCredential: true,
      userName: "alice@example.org",
    });
    const parsedOmittedUh = readPasskeys([{ credentialId: uuid, rpId: "example.org", keyValue: keyB64Url, counter: 0, discoverable: true }]);
    expect(parsedOmittedUh).toHaveLength(1);
    expect(parsedOmittedUh[0]!.userHandle).toBe("");

    // 7. usablePasskeys 拦截坏 credentialId、超长 userHandle、溢出 counter 并给出脱敏原因
    const checked = usablePasskeys([
      key({ credentialId: "b64.#$%&" }),
      key({ userHandle: Buffer.alloc(65, 1).toString("base64") }),
      key({ counter: 0x1_0000_0000 }),
    ]);
    expect(checked.ok).toHaveLength(0);
    expect(checked.broken).toBe(3);
    expect(checked.issues).toEqual(["invalid_credential_id", "invalid_user_handle", "invalid_counter"]);
  });

  it("PasskeySession.mount deduplicates equivalent credentialIds across encodings and scrubs CDP errors without leaking secrets", async () => {
    const hob = makeHob();
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const der = pair.privateKey.export({ format: "der", type: "pkcs8" });
    const uuid = "08d70b74-e9f5-4522-a425-e5dcd40107e7";
    const uuidB64 = Buffer.from(uuid.replace(/-/g, ""), "hex").toString("base64");
    const cdpCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let failAddCredential = false;
    const fakeCdp = {
      send: async (method: string, params?: Record<string, unknown>) => {
        cdpCalls.push({ method, params });
        if (method === "WebAuthn.addVirtualAuthenticator") return { authenticatorId: "auth-dedup" };
        if (method === "WebAuthn.addCredential" && failAddCredential) {
          throw new Error(`Protocol error (WebAuthn.addCredential): Invalid parameters privateKey=${der.toString("base64")}`);
        }
        return {};
      },
      on: () => {},
      off: () => {},
      detach: async () => {},
    };
    const fakePage = {
      url: () => "https://example.org/login",
      context: () => ({ newCDPSession: async () => fakeCdp }),
    };
    const openSpy = vi.spyOn(DesktopToolSession.prototype, "openCurrentPage").mockResolvedValue({
      page: fakePage as any,
      browser: { on: () => {}, off: () => {} } as any,
      close: async () => {},
    });
    const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
    try {
      // 同一原始 credentialId 以 UUID 与 standard base64 两种编码并存时只装载一次（即使是 non-resident）
      const session = await PasskeySession.mount(hob.runtime, "hob", {
        uris: ["https://example.org/"],
        expectedUrl: "https://example.org/login",
        host: "example.org",
        passkeys: [
          key({ credentialId: uuid, keyValue: der.toString("base64url"), discoverable: false }),
          key({ credentialId: uuidB64, keyValue: der.toString("base64"), discoverable: false }),
        ],
        purpose: "present",
      });
      expect(cdpCalls.filter((c) => c.method === "WebAuthn.addCredential")).toHaveLength(1);
      await session.dispose();

      // CDP 拒绝 addCredential 时：清除已挂虚拟认证器，且报错不泄露私钥与原始 Invalid parameters
      cdpCalls.length = 0;
      failAddCredential = true;
      let caught: unknown;
      try {
        await PasskeySession.mount(hob.runtime, "hob", {
          uris: ["https://example.org/"],
          expectedUrl: "https://example.org/login",
          host: "example.org",
          passkeys: [key({ credentialId: uuid, keyValue: der.toString("base64url") })],
          purpose: "present",
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const msg = (caught as Error).message;
      expect(msg).not.toContain(der.toString("base64"));
      expect(msg).not.toContain("Invalid parameters");
      expect(cdpCalls.some((c) => c.method === "WebAuthn.removeVirtualAuthenticator")).toBe(true);
    } finally {
      openSpy.mockRestore();
      disposeSpy.mockRestore();
      hob.close();
    }
  });
});
