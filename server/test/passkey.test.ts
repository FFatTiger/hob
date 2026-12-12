import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { PasskeyCredential } from "../../shared/types.ts";
import { DesktopToolSession } from "../src/desktop-tools.ts";
import { fromCdpCredential, PasskeySession, passkeysForHost, passkeyWaitMs, toCdpCredential, usablePasskeys } from "../src/passkey.ts";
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
});
