import { strict as assert } from "node:assert";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { answerApproval } from "../src/actions.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { DesktopToolSession, filledSecretsFor } from "../src/desktop-tools.ts";
import { ADD_PASSKEY_DESCRIPTION, credentialCandidates, decideLogin, hostsMatch, loginCard, matchingCandidates, pageInfo, prepareLogin, preparePasskeyAdd, rememberAutoLogin, savedUriFor, type PageInfo } from "../src/login.ts";
import { passkeySessions, stopPasskeySessions } from "../src/passkey.ts";
import { readLoginAuto, saveLoginAuto } from "../src/login-auto.ts";
import { answerLoginCapture } from "../src/login-capture.ts";
import { URI_MATCH_BASE_DOMAIN, URI_MATCH_EXACT, URI_MATCH_HOST, URI_MATCH_NEVER, URI_MATCH_REGEX, URI_MATCH_STARTS_WITH } from "../src/uri-match.ts";
import { makeHob } from "./helpers.ts";

/** 一把 P-256 私钥（PKCS#8，base64）：测试里当通行密钥的 keyValue。 */
const PKCS8 = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");

describe("通行密钥页：存了通行密钥、插件开了「使用通行密钥」才由 Hob 挂到浏览器上代为验证，其余请用户自己登录并说明原因", () => {
  const page = (url: string): PageInfo => ({ url, pageUrl: url, host: new URL(url).hostname, port: "", frameUrl: url, frameOrdinal: 0, inputs: [] });
  const logins = [
    { id: "key", name: "Example 钥匙站", username: "lin@example.com", uris: ["https://passkey.example.org/"], hasPasskey: true, rpIds: ["passkey.example.org"] },
    { id: "key-none", name: "Example 钥匙站（没存钥匙）", username: "lin2@example.com", uris: ["https://passkey.example.org/"], hasPasskey: false },
  ];
  const makeRuntime = (hob: ReturnType<typeof makeHob>, options: { logins?: unknown[]; usesPasskeys?: boolean; secret?: Record<string, unknown> } = {}) => ({
    ...hob.runtime,
    plugins: {
      hasCredentialProvider: () => true,
      credentialProviders: (_assistant: string, role: string) => [{ pluginId: "vault", providerName: "测试密码库", service: "vault", tool: role, role }],
      callCredential: async (provider: { role: string }) => provider.role === "list" ? { logins: options.logins ?? logins } : options.secret ?? { username: "lin@example.com", password: "", passkeys: [] },
      fillsTotp: () => false,
      usesPasskeys: () => options.usesPasskeys ?? false,
      credentialRolesForPlugin: () => ["list", "secret", "save"],
      supportsPasskeys: () => true,
    },
  }) as any;

  it("开关关着：页面上没有账号密码框、登录存了通行密钥 → 自己登录卡，卡上和回模型的那句都说清开关在哪，不让人白找登录框", async () => {
    const hob = makeHob();
    try {
      const prepared = await decideLogin(makeRuntime(hob), "hob", "passkey.example.org", undefined, page("https://passkey.example.org/login"));
      expect(prepared.kind).toBe("self");
      if (prepared.kind !== "self") throw new Error("unreachable");
      expect(prepared.title).toBe("需要登录：passkey.example.org");
      expect(prepared.detail).toBe("测试密码库里存了 passkey.example.org 的通行密钥，但没开「使用通行密钥」，请你自己登录。要 Hob 以后代办，到「插件 → 测试密码库」打开这个开关。");
      expect(prepared.why).toBe("测试密码库里存了 passkey.example.org 的通行密钥，但测试密码库没开「使用通行密钥」，请用户自己登录。要 Hob 以后代办，到「插件 → 测试密码库」打开「使用通行密钥」。");
      const card = loginCard(prepared, "passkey.example.org", "看钥匙串要先登录");
      expect(card.options).toEqual([{ key: "A", label: "已登录" }]);
      expect(card.endTurn).toBe(`${prepared.why}已请用户在云桌面里自己登录 passkey.example.org，这一轮先到这里；用户登录完会告诉你。`);
    } finally { hob.close(); }
  });

  it("开关开着：出批准卡（用通行密钥登录），不出「没有账号密码框」那句", async () => {
    const hob = makeHob();
    try {
      const prepared = await decideLogin(makeRuntime(hob, { usesPasskeys: true }), "hob", "passkey.example.org", undefined, page("https://passkey.example.org/login"));
      expect(prepared).toMatchObject({ kind: "approval", passkey: true, title: "用通行密钥登录 passkey.example.org", detail: "Hob 从 测试密码库 取出 passkey.example.org 的通行密钥，批准后交给云桌面的浏览器代为验证，助手看不到。", approval: { host: "passkey.example.org", pageUrl: "https://passkey.example.org/login", candidates: [{ provider: "vault", id: "key", hasPasskey: true }], state: "pending", passkey: { rpIds: ["passkey.example.org"] } } });
      expect(loginCard(prepared as any, "passkey.example.org", "看钥匙串要先登录").endTurn).toBe("已请用户批准用通行密钥登录 passkey.example.org，这一轮先到这里；用户批准后 Hob 会把通行密钥挂到页面上并告诉你。");
    } finally { hob.close(); }
  });

  it("页面上还有账号框：照旧填密码；助手明说 passkey 时才按通行密钥走", async () => {
    const hob = makeHob();
    const withFields: PageInfo = { ...page("https://passkey.example.org/login"), inputs: [], usernameIndex: 0 };
    try {
      const prepared = await decideLogin(makeRuntime(hob, { usesPasskeys: true, secret: { username: "lin@example.com", password: "pw-value" } }), "hob", "passkey.example.org", undefined, withFields);
      expect(prepared).toMatchObject({ kind: "approval", title: "在 passkey.example.org 登录" });
      expect((prepared as any).passkey).toBeUndefined();
      const explicit = await decideLogin(makeRuntime(hob, { usesPasskeys: true }), "hob", "passkey.example.org", undefined, withFields, { passkey: true });
      expect(explicit).toMatchObject({ kind: "approval", passkey: true, title: "用通行密钥登录 passkey.example.org" });
    } finally { hob.close(); }
  });

  it("登录没存通行密钥：隐式触发时不走这条路（照旧回「没有账号密码框」），助手明说 passkey 时自己登录卡并指路 add_passkey", async () => {
    const hob = makeHob();
    try {
      const implicit = await decideLogin(makeRuntime(hob, { usesPasskeys: true, logins: [logins[1]] }), "hob", "passkey.example.org", undefined, page("https://passkey.example.org/login"));
      expect(implicit.kind).toBe("message");
      if (implicit.kind !== "message") throw new Error("unreachable");
      expect(implicit.text).toContain("上没有账号密码框");
      const explicit = await decideLogin(makeRuntime(hob, { usesPasskeys: true, logins: [logins[1]] }), "hob", "passkey.example.org", undefined, page("https://passkey.example.org/login"), { passkey: true });
      expect(explicit.kind === "self" ? explicit.why : "").toBe("密码管理器里 passkey.example.org 的登录（测试密码库里的 lin2@example.com）没有存通行密钥，Hob 没有钥匙可用，请用户自己登录；在网站上添加通行密钥时让助手用 add_passkey 办，新钥匙存进密码管理器以后 Hob 才能代办。");
    } finally { hob.close(); }
  });

  it("add_passkey 只在有能存取通行密钥的插件时提供（开关开不开都提供：关着时调了会说明开关在哪）；说明只写做什么、参数怎么填", () => {
    const hob = makeHob();
    try {
      hob.runtime.desktop.view = () => ({ revision: 1, enabled: true, url: "http://127.0.0.1:6080", deployed: false, tokenConfigured: true });
      const plugins = hob.runtime.plugins as any;
      plugins.hasCredentialProvider = () => true;
      const provider = { pluginId: "vault", providerName: "测试密码库", service: "vault", tool: "credentials_list", role: "list", passkeys: true };
      plugins.credentialProviders = (_assistant: string, role?: string) => role && role !== "list" ? [] : [provider];
      plugins.credentialRolesForPlugin = () => ["list", "secret", "save"];
      plugins.supportsPasskeys = () => true;
      plugins.usesPasskeys = () => false;
      const names = buildRouterTools(hob.runtime, "hob").map((tool) => tool.name);
      expect(names).toContain("add_passkey");
      expect(buildRouterTools(hob.runtime, "hob").find((tool) => tool.name === "login")!.parameters.properties).toEqual({ site: expect.anything(), reason: expect.anything(), account: expect.anything(), self: expect.anything(), passkey: expect.anything() });
      const tool = buildRouterTools(hob.runtime, "hob").find((item) => item.name === "add_passkey")!;
      expect(tool.description).toBe(ADD_PASSKEY_DESCRIPTION);
      expect(Object.keys(tool.parameters.properties)).toEqual(["site", "account"]);
      plugins.supportsPasskeys = () => false;
      expect(buildRouterTools(hob.runtime, "hob").map((item) => item.name)).not.toContain("add_passkey");
    } finally { hob.close(); }
  });

  it("add_passkey：开关关着或密码管理器里没有这个网站的登录时直接回一句原因和下一步；都齐了出批准卡（没有「以后都允许」）", async () => {
    const hob = makeHob();
    const fakePage = { url: () => "https://passkey.example.org/account/passkeys", mainFrame: () => fakePage, frames: () => [fakePage], locator: () => ({ evaluateAll: async () => [] }) };
    const spy = vi.spyOn(DesktopToolSession.prototype, "withCurrentPage").mockImplementation(async (run) => run(fakePage as any));
    const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
    try {
      const off = await preparePasskeyAdd(makeRuntime(hob), "hob", "passkey.example.org", undefined);
      expect(off).toEqual({ kind: "message", text: "测试密码库没开「使用通行密钥」，Hob 不能替用户注册通行密钥。告诉用户：要 Hob 代办，到「插件 → 测试密码库」打开「使用通行密钥」；不打开就请用户自己在网站上添加，用手机或 USB 安全密钥。" });
      const none = await preparePasskeyAdd(makeRuntime(hob, { usesPasskeys: true, logins: [] }), "hob", "passkey.example.org", undefined);
      expect(none).toEqual({ kind: "message", text: "密码管理器里没有 passkey.example.org 的登录，不知道把新的通行密钥存到哪一条。先用 login 登录一次（没存账号时 Hob 会请用户在卡片上填，存进密码管理器），再回到添加通行密钥的页面调一次。" });
      const prepared = await preparePasskeyAdd(makeRuntime(hob, { usesPasskeys: true, logins: [logins[1]] }), "hob", undefined, undefined);
      expect(prepared).toMatchObject({ kind: "approval", passkey: true, title: "在 passkey.example.org 添加通行密钥", detail: "Hob 在你批准后给这个页面挂上临时的认证器，助手去点网站的「添加通行密钥」；网站创建好以后 Hob 把新钥匙存进 测试密码库 里的这条登录，助手看不到私钥。", approval: { host: "passkey.example.org", pageUrl: "https://passkey.example.org/account/passkeys", state: "pending", passkey: { rpIds: [], register: true }, candidates: [{ provider: "vault", id: "key-none" }] } });
      expect(loginCard(prepared as any, "passkey.example.org", "加一个").endTurn).toBe("已请用户批准在 passkey.example.org 添加通行密钥，这一轮先到这里；用户批准后 Hob 会挂上认证器并告诉你。");
    } finally {
      spy.mockRestore();
      disposeSpy.mockRestore();
      hob.close();
    }
  });

  it("「以后都允许」或 10 分钟内批准过：直接出示，回模型的那句带有效期，不提密码；这一轮挂着，直到网站回应或超时才摘掉", async () => {
    const hob = makeHob();
    const sent: string[] = [];
    const listeners = new Map<string, () => void>();
    const cdp = {
      send: async (method: string) => { sent.push(method); return method === "WebAuthn.addVirtualAuthenticator" ? { authenticatorId: "auth-1" } : {}; },
      on: (name: string, listener: () => void) => { listeners.set(name, listener); },
      off: () => {},
      detach: async () => {},
    };
    const browser = { on: () => {}, off: () => {} };
    const fakePage = { url: () => "https://passkey.example.org/login", mainFrame: () => fakePage, frames: () => [fakePage], locator: () => ({ evaluateAll: async () => [] }), context: () => ({ newCDPSession: async () => cdp }) };
    const openSpy = vi.spyOn(DesktopToolSession.prototype, "openCurrentPage").mockImplementation(async () => ({ page: fakePage as any, browser: browser as any, close: async () => {} }));
    const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
    try {
      const runtime = makeRuntime(hob, { usesPasskeys: true, secret: { username: "lin@example.com", password: "", passkeys: [{ credentialId: "a2V5", rpId: "passkey.example.org", userHandle: "", keyValue: PKCS8, counter: 3, discoverable: true }] } });
      rememberAutoLogin(runtime, { provider: "vault", providerName: "测试密码库", id: "key", name: "Example 钥匙站", username: "lin@example.com", uris: ["https://passkey.example.org/"] }, "passkey.example.org");
      const prepared = await prepareLogin(runtime, "hob", "passkey.example.org");
      expect(prepared.kind === "failed" ? prepared.text : prepared.kind).toBe("message");
      if (prepared.kind !== "message") throw new Error("unreachable");
      expect(prepared.text).toBe("已按你之前的允许，用 lin@example.com 的通行密钥登录 passkey.example.org：Hob 把通行密钥挂到了这个页面上（2 分钟内有效）。现在去点页面上的登录或验证按钮，网站发起验证时由 Hob 回应；验证完或 2 分钟后 Hob 会把通行密钥摘掉，没等到验证会告诉你。");
      // 挂上了：开了 WebAuthn、建了认证器、装了这把钥匙；还挂着（等网站回应）
      expect(sent.slice(0, 3)).toEqual(["WebAuthn.enable", "WebAuthn.addVirtualAuthenticator", "WebAuthn.addCredential"]);
      expect(passkeySessions(runtime)).toHaveLength(1);
      // 网站发起验证：新的计数存回密码管理器，然后摘掉
      stopPasskeySessions(runtime);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(sent.at(-1)).toBe("WebAuthn.removeVirtualAuthenticator");
      expect(passkeySessions(runtime)).toHaveLength(0);
    } finally {
      openSpy.mockRestore();
      disposeSpy.mockRestore();
      hob.close();
    }
  });
});

describe("login safety boundaries", () => {
  it("only accepts the saved host or one of its subdomains", () => {
    expect(hostsMatch("login.example.net", "example.net")).toBe(true);
    expect(hostsMatch("example.net", "login.example.net")).toBe(false);
    expect(hostsMatch("forum-example.net.verify-login.io", "forum.example.net")).toBe(false);
    expect(hostsMatch("example.net.", "example.net")).toBe(true);
  });

  it("persists only the auto-fill identity and never a password", () => {
    const hob = makeHob();
    const password = "unique-password-that-must-not-be-written";
    try {
      saveLoginAuto(hob.home, { provider: "bitwarden", itemId: "item-1", host: "forum.example.net", username: "user@example.net" });
      assert.deepEqual(readLoginAuto(hob.home), [{ provider: "bitwarden", itemId: "item-1", host: "forum.example.net", username: "user@example.net", at: readLoginAuto(hob.home)[0]!.at }]);
      expect(readFileSync(join(hob.home, "system", "login-auto.json"), "utf8")).not.toContain(password);
    } finally { hob.close(); }
  });

  it("login 没有凭据提供者时只请用户自己登录：没有 account 参数，说明是那一段短话", () => {
    const hob = makeHob();
    try {
      const tool = buildRouterTools(hob.runtime, "hob").find((tool) => tool.name === "login")!;
      expect(tool).toBeDefined();
      expect(tool.parameters.properties).toEqual({ site: expect.anything(), reason: expect.anything() });
      expect(tool.description).toBe("请用户在云桌面里登录一个网站：会出一张卡，用户登录完会告诉你；登录信息所有助手共用，登一次就行。site 写哪个网站，reason 一句话写为什么要登录。");
      expect(buildRouterTools(hob.runtime, "hob").some((tool) => tool.name === "login")).toBe(true);
    } finally { hob.close(); }
  });

  it("finds candidates by name and by host, including a saved parent or child domain, exact host first", async () => {
    const logins = [
      { id: "community", name: "Example 社区", username: "reader@example.net", uris: ["https://example.net/"], folder: "论坛账号" },
      { id: "forum-alt", name: "Example 论坛（小号）", username: "lin.alt@example.com", uris: ["https://forum.example.net/"] },
      { id: "photo", name: "摄影社区", username: "linphoto", uris: ["https://photo.example.org/"] },
    ];
    const runtime = { plugins: { credentialProviders: () => [{ pluginId: "vault", providerName: "测试密码库" }], callCredential: async () => ({ logins }) } } as any;
    const ids = async (site: string, account?: string) => (await credentialCandidates(runtime, "hob", site, account)).map((candidate) => candidate.id);
    // 页面 login.example.net、保存 example.net：按页面网址找也找得到
    expect(await ids("login.example.net")).toEqual(["community"]);
    // 完全一样的排前面，父域名的跟在后面；别的站点不进来
    expect(await ids("forum.example.net")).toEqual(["forum-alt", "community"]);
    expect(await ids("Example 论坛")).toEqual(["forum-alt"]);
    expect(await ids("example.net", "lin.alt")).toEqual(["forum-alt"]);
    expect(await ids("photo.example.org")).toEqual(["photo"]);
    expect(await ids("wiki.example.org")).toEqual([]);
  });

  it("deduplicates identical provider+id entries while preserving distinct entries that share a username", async () => {
    const runtime = {
      plugins: {
        credentialProviders: () => [
          { pluginId: "bitwarden", providerName: "Bitwarden" },
          { pluginId: "bitwarden", providerName: "Bitwarden" },
        ],
        callCredential: async () => ({
          logins: [
            { id: "bw-1", name: "云盘（个人）", username: "13800138000", uris: ["https://cloud.example.org/"] },
            { id: "bw-1", name: "云盘（个人）", username: "13800138000", uris: ["https://cloud.example.org/"] },
            { id: "bw-2", name: "云盘（备用）", username: "13800138000", uris: ["https://cloud.example.org/"] },
          ],
        }),
      },
    } as any;
    const list = await credentialCandidates(runtime, "hob", "cloud.example.org");
    expect(list.map((candidate) => `${candidate.provider}:${candidate.id}`)).toEqual(["bitwarden:bw-1", "bitwarden:bw-2"]);
  });

  it("filters same-IP different-port accounts when provider returns Host match, while supporting legacy strings and other match modes", async () => {
    const makeRuntime = (logins: unknown[]) => ({
      plugins: { credentialProviders: () => [{ pluginId: "bitwarden", providerName: "Bitwarden" }], callCredential: async () => ({ logins }) },
    }) as any;

    // 老插件纯字符串和未设 match 的默认按基础域名：8080 和 9090 都命中，但「从不」和坏正则不命中
    const legacyLogins = [
      { id: "svc-legacy", name: "内网看板", username: "ops-a", uris: ["http://10.0.0.5:8080/login"] },
      { id: "svc-unset", name: "内网仓库", username: "ops-b", uris: [{ uri: "http://10.0.0.5:9090/login", match: null }] },
      { id: "svc-regex-bad", name: "坏正则条目", username: "ops-bad", uris: [{ uri: "[invalid-regex(", match: URI_MATCH_REGEX }] },
      { id: "svc-never", name: "不自动匹配", username: "ops-never", uris: [{ uri: "http://10.0.0.5:8080/login", match: URI_MATCH_NEVER }] },
    ];
    const baseCandidates = await credentialCandidates(makeRuntime(legacyLogins), "hob", "10.0.0.5", undefined, "http://10.0.0.5:8080/login");
    expect(matchingCandidates(baseCandidates, "http://10.0.0.5:8080/login").map((c) => c.id)).toEqual(["svc-legacy", "svc-unset"]);

    // 插件把 match 设为「主机」(1) 时，同 IP 不同端口（9090）不再被列出来；单条覆盖为基础域名（0）的仍命中
    const hostLogins = [
      { id: "svc-8080", name: "内网看板", username: "ops-a", uris: [{ uri: "http://10.0.0.5:8080/login", match: URI_MATCH_HOST }] },
      { id: "svc-9090", name: "内网仓库", username: "ops-b", uris: [{ uri: "http://10.0.0.5:9090/login", match: URI_MATCH_HOST }] },
      { id: "svc-base-override", name: "全端口共用", username: "ops-all", uris: [{ uri: "http://10.0.0.5:7000", match: URI_MATCH_BASE_DOMAIN }] },
      { id: "svc-starts", name: "前缀匹配", username: "ops-prefix", uris: [{ uri: "http://10.0.0.5:8080/login", match: URI_MATCH_STARTS_WITH }] },
      { id: "svc-exact", name: "精确匹配", username: "ops-exact", uris: [{ uri: "http://10.0.0.5:8080/login", match: URI_MATCH_EXACT }] },
    ];
    const hostCandidates = await credentialCandidates(makeRuntime(hostLogins), "hob", "10.0.0.5", undefined, "http://10.0.0.5:8080/login?from=home");
    expect(matchingCandidates(hostCandidates, "http://10.0.0.5:8080/login?from=home").map((c) => c.id)).toEqual(["svc-8080", "svc-starts", "svc-base-override"]);
  });

  it("always-allow recorded on one port does not auto-fill another port under Host match", async () => {
    const hob = makeHob();
    const filled: { url: string; values: string[] }[] = [];
    let currentUrl = "http://10.0.0.5:8080/login";
    const values = ["", ""];
    const fakePage = {
      url: () => currentUrl,
      mainFrame: () => fakePage,
      frames: () => [fakePage],
      locator: () => ({
        evaluateAll: async (_fn: unknown, arg?: { usernameIndex?: number; passwordIndex?: number }) => {
          if (arg) return { username: values[arg.usernameIndex ?? 0], passwordLength: values[arg.passwordIndex ?? 1].length, submitDisabled: false };
          return [
            { type: "text", autocomplete: "username", name: "user", id: "user", value: values[0], index: 0 },
            { type: "password", autocomplete: "current-password", name: "pass", id: "pass", value: "", index: 1 },
          ];
        },
        nth: (index: number) => ({ fill: async (value: string) => { values[index] = value; filled.push({ url: currentUrl, values: [value] }); } }),
      }),
    };
    const spy = vi.spyOn(DesktopToolSession.prototype, "withCurrentPage").mockImplementation(async (run) => run(fakePage as any));
    const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
    try {
      const logins = [
        {
          id: "shared-item",
          name: "内网管理",
          username: "admin",
          uris: [
            { uri: "http://10.0.0.5:8080", match: URI_MATCH_HOST },
            { uri: "http://10.0.0.5:9090", match: URI_MATCH_HOST },
          ],
        },
      ];
      const runtime = {
        ...hob.runtime,
        plugins: {
          hasCredentialProvider: () => true,
          credentialProviders: (_assistant: string, role: string) => [{ pluginId: "bitwarden", providerName: "Bitwarden", service: "bw", tool: role, role }],
          callCredential: async (provider: { role: string }) => provider.role === "list" ? { logins } : { username: "admin", password: "secret-port-value" },
        },
      } as any;

      // 在 8080 端口记下「总是允许」
      rememberAutoLogin(runtime, { provider: "bitwarden", providerName: "Bitwarden", id: "shared-item", name: "内网管理", username: "admin", uris: logins[0]!.uris }, "10.0.0.5:8080");

      // 打开 8080 端口：自动填写，不出批准卡
      currentUrl = "http://10.0.0.5:8080/login";
      const port8080 = await prepareLogin(runtime, "hob", "10.0.0.5:8080");
      expect(port8080.kind).toBe("message");
      expect(filled.some((entry) => entry.url === "http://10.0.0.5:8080/login")).toBe(true);

      // 打开同一 IP 的 9090 端口：不会自动填写，必须出批准卡
      filled.length = 0;
      currentUrl = "http://10.0.0.5:9090/login";
      const port9090 = await prepareLogin(runtime, "hob", "10.0.0.5:9090");
      expect(port9090.kind).toBe("approval");
      expect(filled).toHaveLength(0);
    } finally {
      spy.mockRestore();
      disposeSpy.mockRestore();
      hob.close();
    }
  });

  it("picks the login username field instead of header search, footer email, or checkbox/submit inputs", async () => {
    const makeFramePage = (scanned: Array<{ type: string; autocomplete: string; name: string; id: string; value: string; index: number; formIndex?: number; isSearch?: boolean }>) => {
      const fakePage = {
        url: () => "https://registry.example.test/login",
        mainFrame: () => fakePage,
        frames: () => [fakePage],
        locator: () => ({ evaluateAll: async () => scanned }),
      };
      return fakePage as any;
    };

    // 页头搜索框 + 登录框 + 记住登录复选框 + 提交按钮 + 页脚订阅邮箱
    const page1 = makeFramePage([
      { type: "search", autocomplete: "", name: "q", id: "search-user", value: "", index: 0, formIndex: 0, isSearch: true },
      { type: "text", autocomplete: "", name: "handle", id: "handle", value: "", index: 1, formIndex: 1, isSearch: false },
      { type: "password", autocomplete: "current-password", name: "password", id: "password", value: "", index: 2, formIndex: 1, isSearch: false },
      { type: "checkbox", autocomplete: "", name: "login_remember", id: "login_remember", value: "on", index: 3, formIndex: 1, isSearch: false },
      { type: "submit", autocomplete: "", name: "login", id: "login_btn", value: "Sign in", index: 4, formIndex: 1, isSearch: false },
      { type: "email", autocomplete: "email", name: "newsletter", id: "newsletter", value: "", index: 5, formIndex: 2, isSearch: false },
    ]);
    expect(await pageInfo(page1)).toMatchObject({ usernameIndex: 1, passwordIndex: 2 });

    // 没有 <form> 的 SPA：页头 text 搜索框在密码框之前，页脚邮箱在密码框之后
    const page2 = makeFramePage([
      { type: "text", autocomplete: "", name: "q", id: "user-search", value: "", index: 0, formIndex: -1, isSearch: false },
      { type: "text", autocomplete: "", name: "handle", id: "handle", value: "", index: 1, formIndex: -1, isSearch: false },
      { type: "password", autocomplete: "current-password", name: "password", id: "password", value: "", index: 2, formIndex: -1, isSearch: false },
      { type: "email", autocomplete: "", name: "newsletter", id: "newsletter", value: "", index: 3, formIndex: -1, isSearch: false },
    ]);
    expect(await pageInfo(page2)).toMatchObject({ usernameIndex: 1, passwordIndex: 2 });

    // 只有页头搜索框、没有登录框的页面
    const page3 = makeFramePage([
      { type: "text", autocomplete: "", name: "q", id: "search-box", value: "", index: 0, formIndex: 0, isSearch: false },
    ]);
    expect((await pageInfo(page3)).usernameIndex).toBeUndefined();
  });

  it("updates existing same-site same-username login in entry approval and login capture instead of creating duplicates", async () => {
    const hob = makeHob();
    const values = ["", ""];
    const fakePage = {
      url: () => "https://registry.example.test/packages/demo/settings",
      mainFrame: () => fakePage,
      frames: () => [fakePage],
      locator: () => ({
        evaluateAll: async (_fn: unknown, arg?: { usernameIndex?: number; passwordIndex?: number }) => {
          if (arg) return { username: values[arg.usernameIndex ?? 0], passwordLength: values[arg.passwordIndex ?? 1].length, submitDisabled: false };
          return [
            { type: "text", autocomplete: "username", name: "user", id: "user", value: values[0], index: 0 },
            { type: "password", autocomplete: "current-password", name: "pass", id: "pass", value: "", index: 1 },
          ];
        },
        nth: (index: number) => ({ fill: async (value: string) => { values[index] = value; } }),
      }),
    };
    const spy = vi.spyOn(DesktopToolSession.prototype, "withCurrentPage").mockImplementation(async (run) => run(fakePage as any));
    const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
    try {
      expect(savedUriFor("registry.example.test", "https://registry.example.test/packages/demo/settings")).toBe("https://registry.example.test");
      expect(savedUriFor("127.0.0.1:8080", "http://127.0.0.1:8080/packages/demo/settings")).toBe("http://127.0.0.1:8080");
      expect(savedUriFor("auth.example.test", "https://auth.example.test/oauth/login")).toBe("https://auth.example.test");

      const items = [
        { id: "item-1", name: "Example 包仓库", username: "alice", password: "old-password", uris: [{ uri: "https://registry.example.test", match: URI_MATCH_HOST }] },
      ];
      const runtime = {
        ...hob.runtime,
        plugins: {
          hasCredentialProvider: () => true,
          credentialProviders: (_assistant: string, role: string) => [{ pluginId: "ext", providerName: "外部密码库", service: "ext", tool: role, role }],
          callCredential: async (provider: { role: string }, args: Record<string, unknown>) => {
            if (provider.role === "list") return { logins: items.map(({ password: _p, ...rest }) => rest) };
            if (provider.role === "save") {
              if (args.id) {
                const idx = items.findIndex((item) => item.id === args.id);
                items[idx] = { ...items[idx]!, name: String(args.name), username: String(args.username), password: String(args.password), uris: (args.uris as string[]).map((uri) => ({ uri, match: URI_MATCH_HOST })) };
                return { id: String(args.id) };
              }
              const id = `item-${items.length + 1}`;
              items.push({ id, name: String(args.name), username: String(args.username), password: String(args.password), uris: (args.uris as string[]).map((uri) => ({ uri, match: URI_MATCH_HOST })) });
              return { id };
            }
            return {};
          },
        },
      } as any;
      vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);

      // 1. 录入卡保存时，若同插件里已有同网站 + 同用户名，更新原条目而不是新建
      const entryApproval = {
        id: "appr-entry",
        assistantId: "hob",
        title: "在 registry.example.test 登录",
        options: [{ key: "A", label: "不登录" }, { key: "B", label: "保存并登录" }],
        status: "pending" as const,
        createdAt: new Date().toISOString(),
        login: {
          site: "registry.example.test",
          reason: "登录",
          entry: {
            host: "registry.example.test",
            pageUrl: "https://registry.example.test/packages/demo/settings",
            providers: [{ provider: "ext", providerName: "外部密码库" }],
            state: "pending" as const,
          },
        },
      };
      hob.runtime.store.saveApproval(entryApproval);
      const entryRes = await answerApproval({ ...hob.runtime, plugins: runtime.plugins } as any, "appr-entry", { key: "B", username: "alice", password: "new-entry-password", provider: "ext" });
      expect(entryRes.status).toBe(200);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ id: "item-1", password: "new-entry-password" });

      // 同插件内不同端口在 Host(1) 匹配下互不覆盖，会按规则新建一条
      hob.runtime.store.saveApproval({
        ...entryApproval,
        id: "appr-entry-port",
        login: {
          ...entryApproval.login,
          entry: { ...entryApproval.login.entry, host: "registry.example.test:8443", pageUrl: "https://registry.example.test:8443/login" },
        },
      });
      // mock 页面切到 8443 端口
      fakePage.url = () => "https://registry.example.test:8443/login";
      const portRes = await answerApproval({ ...hob.runtime, plugins: runtime.plugins } as any, "appr-entry-port", { key: "B", username: "alice", password: "port-password", provider: "ext" });
      expect(portRes.status).toBe(200);
      expect(items).toHaveLength(2);
      expect(items[1]).toMatchObject({ password: "port-password", uris: [{ uri: "https://registry.example.test:8443" }] });
    } finally {
      spy.mockRestore();
      disposeSpy.mockRestore();
      hob.close();
    }
  });
});

describe("验证码页：存了两步验证密钥、插件开了代填才由 Hob 算出验证码填，其余请用户自己填并说明原因", () => {
  const TOTP = "JBSWY3DPEHPK3PXP";
  const otpPage = (url: string): PageInfo => ({ url, pageUrl: url, host: new URL(url).hostname, port: "", frameUrl: url, frameOrdinal: 0, inputs: [], otpIndex: 0 });
  const logins = [
    { id: "bank", name: "Example 银行", username: "lin@example.com", uris: ["https://bank.example.org/"], hasTotp: true },
    { id: "bank-no-totp", name: "Example 银行（没存密钥）", username: "lin2@example.com", uris: ["https://bank.example.org/"], hasTotp: false },
  ];
  const makeRuntime = (hob: ReturnType<typeof makeHob>, options: { logins?: unknown[]; fillsTotp?: boolean; secret?: Record<string, unknown> } = {}) => ({
    ...hob.runtime,
    plugins: {
      hasCredentialProvider: () => true,
      credentialProviders: (_assistant: string, role: string) => [{ pluginId: "vault", providerName: "测试密码库", service: "vault", tool: role, role }],
      callCredential: async (provider: { role: string }) => provider.role === "list" ? { logins: options.logins ?? logins } : options.secret ?? { username: "lin@example.com", password: "bank-password-value", totp: TOTP },
      fillsTotp: () => options.fillsTotp ?? false,
    },
  }) as any;

  it("开关关着：请用户自己填，原因里说在哪个插件的设置里开", async () => {
    const hob = makeHob();
    try {
      const prepared = await decideLogin(makeRuntime(hob), "hob", "bank.example.org", undefined, otpPage("http://bank.example.org/verify"));
      expect(prepared.kind).toBe("self");
      if (prepared.kind !== "self") throw new Error("unreachable");
      expect(prepared.title).toBe("需要登录：bank.example.org");
      expect(prepared.why).toContain("测试密码库里存了 bank.example.org 的两步验证密钥");
      expect(prepared.why).toContain("没开「代填两步验证码」");
      expect(prepared.why).toContain("到「插件 → 测试密码库」打开「代填两步验证码」");
      expect(prepared.why).not.toContain(TOTP);
      // 卡上写给人看的那句：这一轮到卡就结束，模型没机会转述，开关在哪要写在卡上
      expect(prepared.detail).toBe("测试密码库里存了 bank.example.org 的两步验证密钥，但没开「代填两步验证码」，两步验证码请你自己填。要 Hob 以后代填，到「插件 → 测试密码库」打开这个开关。");
      const card = loginCard(prepared, "bank.example.org", "看余额要先验证");
      expect(card.detail).toBe(prepared.detail);
      expect(card.endTurn).toBe(`${prepared.why}已请用户在云桌面里自己完成这一步两步验证，这一轮先到这里；用户完成后会告诉你。`);
      expect(card.options).toEqual([{ key: "A", label: "已登录" }]);
    } finally { hob.close(); }
  });

  it("开关开着、存了密钥：出批准卡（候选只有存了密钥的那条），说明是算出验证码填", async () => {
    const hob = makeHob();
    try {
      const prepared = await decideLogin(makeRuntime(hob, { fillsTotp: true }), "hob", "bank.example.org", undefined, otpPage("http://bank.example.org/verify"));
      expect(prepared).toMatchObject({ kind: "approval", totp: true, title: "在 bank.example.org 填两步验证码", detail: "Hob 从 测试密码库 取出两步验证密钥，算出当前的验证码填进页面，助手看不到。", approval: { host: "bank.example.org", pageUrl: "http://bank.example.org/verify", candidates: [{ provider: "vault", id: "bank", hasTotp: true }] } });
      expect(JSON.stringify(prepared)).not.toContain(TOTP);
      expect(loginCard(prepared as any, "bank.example.org", "看余额要先验证").endTurn).toBe("已请用户批准在 bank.example.org 填两步验证码，这一轮先到这里；用户批准后 Hob 会填好并告诉你。");
    } finally { hob.close(); }
  });

  it("没存密钥、没有这个网站的登录、保存的网址对不上：各自说明原因", async () => {
    const hob = makeHob();
    try {
      const noSecret = await decideLogin(makeRuntime(hob, { fillsTotp: true, logins: [logins[1]] }), "hob", "bank.example.org", undefined, otpPage("http://bank.example.org/verify"));
      expect(noSecret.kind === "self" ? noSecret.why : "").toBe("密码管理器里 bank.example.org 的登录（测试密码库里的 lin2@example.com）没有存两步验证密钥，验证码只能用户自己填；把密钥存进密码管理器、在插件里打开「代填两步验证码」以后 Hob 才能代填。");
      expect(noSecret.kind === "self" ? noSecret.detail : "").toBe("测试密码库里的这条登录没有存两步验证密钥，两步验证码只能你自己填。");
      const none = await decideLogin(makeRuntime(hob, { fillsTotp: true, logins: [] }), "hob", "bank.example.org", undefined, otpPage("http://bank.example.org/verify"));
      expect(none.kind === "self" ? none.why : "").toBe("密码管理器里没有 bank.example.org 的登录，两步验证码只能用户自己填。");
      expect(none.kind === "self" ? none.detail : "").toBe("密码管理器里没有 bank.example.org 的登录，两步验证码只能你自己填。");
      const mismatch = await decideLogin(makeRuntime(hob, { fillsTotp: true }), "hob", "bank.example.org", undefined, otpPage("http://bank-example.net.verify-login.io/verify"));
      expect(mismatch.kind === "self" ? mismatch.why : "").toContain("保存的网址（bank.example.org）和验证码页 bank-example.net.verify-login.io 对不上");
      expect(mismatch.kind === "self" ? mismatch.detail : "").toBe("密码管理器里保存的网址和这个验证码页对不上，Hob 没有填验证码，请你自己填。");
    } finally { hob.close(); }
  });

  it("开关开着、十分钟内批准过或以后都允许：直接算出验证码填进去，返回里没有码，码登记进抹掉清单", async () => {
    const hob = makeHob();
    const filled: string[] = [];
    const fakePage = {
      url: () => "http://bank.example.org/verify",
      mainFrame: () => fakePage,
      frames: () => [fakePage],
      locator: () => ({
        evaluateAll: async () => [{ type: "text", autocomplete: "one-time-code", name: "otp", id: "otp", value: "", index: 0 }],
        nth: () => ({ fill: async (value: string) => { filled.push(value); } }),
      }),
    };
    const spy = vi.spyOn(DesktopToolSession.prototype, "withCurrentPage").mockImplementation(async (run) => run(fakePage as any));
    const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
    try {
      const runtime = makeRuntime(hob, { fillsTotp: true });
      rememberAutoLogin(runtime, { provider: "vault", providerName: "测试密码库", id: "bank", name: "Example 银行", username: "lin@example.com", uris: ["https://bank.example.org/"] }, "bank.example.org");
      const prepared = await prepareLogin(runtime, "hob", "bank.example.org");
      expect(prepared.kind).toBe("message");
      if (prepared.kind !== "message") throw new Error("unreachable");
      expect(prepared.text).toBe("已在 bank.example.org 填好两步验证码，接下来点验证按钮。");
      expect(filled).toHaveLength(1);
      expect(filled[0]).toMatch(/^\d{6}$/);
      expect(prepared.text).not.toContain(filled[0]!);
      expect(JSON.stringify(prepared)).not.toContain(TOTP);
      expect(filledSecretsFor(runtime, "hob")).toContain(filled[0]);
    } finally {
      spy.mockRestore();
      disposeSpy.mockRestore();
      hob.close();
    }
  });
});
