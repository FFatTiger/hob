import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Page } from "playwright-core";
import { assertBoundPageExclusive, currentPage, DesktopToolSession } from "../src/desktop-tools.ts";
import { prepareLogin } from "../src/login.ts";
import { PasskeySession } from "../src/passkey.ts";
import { makeHob } from "./helpers.ts";

interface FakePageOptions {
  url: string;
  focus?: boolean;
  visible?: boolean;
  frames?: string[];
  hasPasswordInput?: boolean;
  onCdpAttach?: () => void;
}

function makeFakePage(opts: FakePageOptions): Page {
  const inputs = opts.hasPasswordInput
    ? [{ type: "password", autocomplete: "current-password", name: "password", id: "pw", value: "", index: 0, formIndex: 0, isSearch: false }]
    : [];
  const mainFrame = {
    url: () => opts.url,
    evaluate: async (fn:Function) => fn.toString().includes("innerText") ? "" : [],
  };
  const subFrames = (opts.frames ?? []).map((frameUrl) => ({
    url: () => frameUrl,
    locator: () => ({ evaluateAll: async () => [] }),
  }));
  const allFrames = [mainFrame, ...subFrames];
  const fakeCdp = {
    on: () => {},
    off: () => {},
    send: async (method: string) => {
      if (method === "WebAuthn.enable") opts.onCdpAttach?.();
      if (method === "Target.getTargetInfo") return {targetInfo:{targetId:opts.url}};
      if (method === "Page.getFrameTree") return {frameTree:{frame:{id:"f1",loaderId:"d1",url:opts.url}}};
      if (method === "WebAuthn.addVirtualAuthenticator") return { authenticatorId: "auth-1" };
      if (method === "WebAuthn.getCredentials") return { credentials: [] };
      return {};
    },
    detach: async () => {},
  };
  return {
    url: () => opts.url,
    mainFrame: () => mainFrame,
    frames: () => allFrames,
    evaluate: async () => ({ focus: opts.focus ?? false, visible: opts.visible ?? true }),
    context: () => ({
      pages: () => [],
      newCDPSession: async () => {
        return fakeCdp;
      },
    }),
  } as unknown as Page;
}

function generateTestPasskey(rpId: string) {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const keyValue = privateKey.export({ type: "pkcs8", format: "der" }).toString("base64url");
  return {
    credentialId: Buffer.from("cred-popup-1").toString("base64url"),
    rpId,
    userHandle: Buffer.from("user-popup-1").toString("base64url"),
    keyValue,
    counter: 1,
    discoverable: true,
  };
}

describe("currentPage site matching for multi-window / popup login", () => {
  it("picks the third-party popup page matching site even when the origin window is first and visible/focused", async () => {
    const origin = makeFakePage({ url: "https://app.example.com/login", focus: true, visible: true });
    const popup = makeFakePage({ url: "https://accounts.thirdparty.example/verify", focus: false, visible: true });

    // Without site: keeps existing focus -> visible -> last rule
    expect(await currentPage([origin, popup])).toBe(origin);

    // With full URL, exact host, or base domain: picks the third-party popup
    expect(await currentPage([origin, popup], "https://accounts.thirdparty.example/verify")).toBe(popup);
    expect(await currentPage([origin, popup], "accounts.thirdparty.example")).toBe(popup);
    expect(await currentPage([origin, popup], "thirdparty.example")).toBe(popup);
  });

  it("matches sub-frames when no main frame matches, and prefers main-frame match over sub-frame match", async () => {
    const other = makeFakePage({ url: "https://news.other.example/", focus: true, visible: true });
    const withIframe = makeFakePage({
      url: "https://app.example.com/login",
      focus: false,
      visible: true,
      frames: ["https://accounts.thirdparty.example/embed"],
    });
    const popup = makeFakePage({
      url: "https://accounts.thirdparty.example/verify",
      focus: false,
      visible: true,
    });

    expect(await currentPage([other, withIframe], "accounts.thirdparty.example")).toBe(withIframe);
    expect(await currentPage([withIframe, popup], "accounts.thirdparty.example")).toBe(popup);
  });

  it("respects explicit ports and falls back to focus/visible rule when site does not match or is a plain name", async () => {
    const portA = makeFakePage({ url: "http://127.0.0.1:4101/login", focus: true, visible: true });
    const portB = makeFakePage({ url: "http://127.0.0.1:4102/login", focus: false, visible: true });
    const defaultPort = makeFakePage({ url: "http://127.0.0.1/login", focus: false, visible: true });

    expect(await currentPage([portA, portB], "http://127.0.0.1:4102/login")).toBe(portB);
    expect(await currentPage([portA, defaultPort], "http://127.0.0.1/login")).toBe(defaultPort);
    expect(await currentPage([portA, portB], "unmatched.example.org")).toBe(portA);
    expect(await currentPage([portA, portB], "Example 论坛")).toBe(portA);
  });

  it("single page control: behavior is unchanged with or without site", async () => {
    const only = makeFakePage({ url: "https://app.example.com/login", focus: false, visible: true });
    expect(await currentPage([only])).toBe(only);
    expect(await currentPage([only], "app.example.com")).toBe(only);
    expect(await currentPage([only], "accounts.thirdparty.example")).toBe(only);
  });

  it("prepareLogin and PasskeySession.mount pick the third-party popup and mount the passkey on it, while single-page mismatch still rejects", async () => {
    const hob = makeHob();
    const passkey = generateTestPasskey("idp.example.org");
    const cdpAttachedTo: string[] = [];
    const originPage = makeFakePage({
      url: "https://app.example.com/login",
      focus: false,
      visible: true,
      hasPasswordInput: true,
      onCdpAttach: () => cdpAttachedTo.push("origin"),
    });
    const popupPage = makeFakePage({
      url: "https://idp.example.org/verify",
      focus: false,
      visible: true,
      hasPasswordInput: false,
      onCdpAttach: () => cdpAttachedTo.push("popup"),
    });

    let openPages: Page[] = [originPage, popupPage];
    const openSpy = vi.spyOn(DesktopToolSession.prototype, "openCurrentPage").mockImplementation(async (site?: string) => {
      const picked = await currentPage(openPages, site);
      if (!picked) throw new Error("no page");
      return {
        page: picked,
        browser: { on: () => {}, off: () => {}, close: async () => {} } as any,
        close: async () => {},
      };
    });
    const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
    const origPlugins = hob.runtime.plugins;
    const candidate = {
      provider: "vault",
      providerName: "测试密码库",
      id: "pk-idp-1",
      name: "第三方账号",
      username: "alex@example.org",
      uris: ["https://idp.example.org/"],
      hasPasskey: true,
      rpIds: ["idp.example.org"],
    };
    (hob.runtime as any).plugins = {
      hasCredentialProvider: () => true,
      credentialProviders: (_assistant: string, role: string) => [{ pluginId: "vault", providerName: "测试密码库", service: "vault", tool: role, role }],
      callCredential: async (provider: { role: string }) => provider.role === "list"
        ? { logins: [candidate] }
        : { username: candidate.username, password: "", passkeys: [passkey] },
      fillsTotp: () => false,
      usesPasskeys: () => true,
      supportsPasskeys: () => true,
      credentialRolesForPlugin: () => ["list", "secret", "save"],
      hasPasswordGenerator: () => false,
    };

    try {
      // Two visible pages (origin window first + third-party popup second): site=idp.example.org matches popup's passkey
      const prep = await prepareLogin(hob.runtime, "hob", "https://idp.example.org/verify",undefined,{action:"passkey"});
      expect(prep.kind).toBe("approval");
      if (prep.kind !== "approval") throw new Error("expected approval");
      expect(prep.passkey).toBe(true);
      expect(prep.approval.host).toBe("idp.example.org");
      expect(prep.approval.pageUrl).toBe("https://idp.example.org");
      expect(prep.approval.candidates).toHaveLength(1);
      expect(prep.approval.candidates[0]!.id).toBe("pk-idp-1");

      // Mounting the passkey attaches WebAuthn virtual authenticator to the popup page, not the origin window
      const mounted = await PasskeySession.mount(hob.runtime, "hob", {
        uris: candidate.uris,
        expectedUrl: prep.approval.pageUrl,
        host: prep.approval.host,
        passkeys: [passkey],
        purpose: "present",
      });
      expect(cdpAttachedTo).toEqual(["popup"]);
      await mounted.dispose();

      // Control: when only the origin page is open (no popup), site=idp.example.org still reports mismatch
      openPages = [originPage];
      const singlePagePrep = await prepareLogin(hob.runtime, "hob", "https://idp.example.org/verify",undefined,{action:"passkey"});
      expect(singlePagePrep.kind).toBe("mismatch");
    } finally {
      (hob.runtime as any).plugins = origPlugins;
      openSpy.mockRestore();
      disposeSpy.mockRestore();
      hob.close();
    }
  });

  it("isolates same-host tabs by non-default port while still blocking same-endpoint and http/https collisions", async () => {
    const makeContextPages = (specs: Array<{ url: string; targetId: string; frames?: string[] }>): Page[] => {
      const pages: Page[] = [];
      for (const spec of specs) {
        const base = makeFakePage({ url: spec.url, frames: spec.frames });
        const fakeCdp = {
          on: () => {},
          off: () => {},
          send: async (method: string) => {
            if (method === "Target.getTargetInfo") return { targetInfo: { targetId: spec.targetId } };
            if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "f1", loaderId: "d1", url: spec.url } } };
            return {};
          },
          detach: async () => {},
        };
        pages.push({
          ...base,
          context: () => ({
            pages: () => pages,
            newCDPSession: async () => fakeCdp,
          }),
        } as unknown as Page);
      }
      return pages;
    };

    // Different non-default ports on the same IP/host are distinct services and must not collide
    const [appA, appB] = makeContextPages([
      { url: "http://10.0.0.1:5244/login", targetId: "t-a" },
      { url: "http://10.0.0.1:5666/home", targetId: "t-b" },
    ]);
    await expect(assertBoundPageExclusive(appA!, { targetId: "t-a", site: "http://10.0.0.1:5244/login" })).resolves.toBeUndefined();

    // Non-default port and default port (80/443) on the same host do not collide either, even with a bare host hint
    const [nonDefault, stdPort] = makeContextPages([
      { url: "http://10.0.0.1:5244/login", targetId: "t-nd" },
      { url: "http://10.0.0.1/status", targetId: "t-80" },
    ]);
    await expect(assertBoundPageExclusive(nonDefault!, { targetId: "t-nd", site: "10.0.0.1" })).resolves.toBeUndefined();
    await expect(assertBoundPageExclusive(stdPort!, { targetId: "t-80", site: "http://10.0.0.1/status" })).resolves.toBeUndefined();

    // IPv6 distinct ports do not collide, while identical IPv6 host:port collides
    const [v6a, v6b] = makeContextPages([
      { url: "http://[::1]:5244/login", targetId: "t-v6a" },
      { url: "http://[::1]:5666/", targetId: "t-v6b" },
    ]);
    await expect(assertBoundPageExclusive(v6a!, { targetId: "t-v6a", site: "http://[::1]:5244/login" })).resolves.toBeUndefined();
    const [v6c, v6d] = makeContextPages([
      { url: "http://[::1]:5244/login", targetId: "t-v6c" },
      { url: "http://[::1]:5244/files", targetId: "t-v6d" },
    ]);
    await expect(assertBoundPageExclusive(v6c!, { targetId: "t-v6c", site: "http://[::1]:5244/login" })).rejects.toThrow("同域存在其他标签页");

    // Same host and same non-default port must still reject (both same-scheme and http/https)
    const [samePort1, samePort2] = makeContextPages([
      { url: "http://10.0.0.1:5244/login", targetId: "t-s1" },
      { url: "http://10.0.0.1:5244/files", targetId: "t-s2" },
    ]);
    await expect(assertBoundPageExclusive(samePort1!, { targetId: "t-s1", site: "http://10.0.0.1:5244/login" })).rejects.toThrow("同域存在其他标签页");

    const [samePortHttp, samePortHttps] = makeContextPages([
      { url: "http://10.0.0.1:5244/login", targetId: "t-sh1" },
      { url: "https://10.0.0.1:5244/files", targetId: "t-sh2" },
    ]);
    await expect(assertBoundPageExclusive(samePortHttp!, { targetId: "t-sh1", site: "http://10.0.0.1:5244/login" })).rejects.toThrow("同域存在其他标签页");

    // Default ports on the same host (http:80 vs https:443) still collide to prevent scheme-downgrade confusion
    const [httpsStd, httpStd] = makeContextPages([
      { url: "https://auth.example.test/login", targetId: "t-https" },
      { url: "http://auth.example.test/dashboard", targetId: "t-http" },
    ]);
    await expect(assertBoundPageExclusive(httpsStd!, { targetId: "t-https", site: "https://auth.example.test/login" })).rejects.toThrow("同域存在其他标签页");

    // Another tab embedding an iframe on the same non-default port without verified opener must reject
    const [targetPort, iframeTab] = makeContextPages([
      { url: "http://10.0.0.1:5244/login", targetId: "t-tp" },
      { url: "http://10.0.0.1:3000/app", targetId: "t-if", frames: ["http://10.0.0.1:5244/embed"] },
    ]);
    await expect(assertBoundPageExclusive(targetPort!, { targetId: "t-tp", site: "http://10.0.0.1:5244/login" })).rejects.toThrow("同域存在其他标签页");
  });
});
