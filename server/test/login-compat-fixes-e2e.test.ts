// 两处实测兼容问题的隔离真 Chrome 红绿验证：
// 1) 第三方按钮内嵌 IdP iframe 打开有真实 opener 的 IdP 顶层弹窗（含合法放行与严格安全边界对照）；
// 2) Bitwarden 原生通行密钥格式（UUID / b64. / base64url 无填充的 credentialId、keyValue、userHandle）
//    在真实 Chrome WebAuthn.addCredential 中的出示、签名验证、原 ID 更新计数、去重与零凭据泄露。
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, createPublicKey, createVerify, generateKeyPairSync, webcrypto } from "node:crypto";
import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import type { HobEvent } from "../../shared/types.ts";
import { answerApproval } from "../src/actions.ts";
import { inspectPageTargetIdentity } from "../src/desktop-tools.ts";
import { clearLoginScreenCache, fillCandidate, settlePasskeyOutcome } from "../src/login.ts";
import { LoginTargetMismatchError } from "../src/login-flow.ts";
import { passkeySessions } from "../src/passkey.ts";
import { call, makeHob, text, waitFor, type TestHob } from "./helpers.ts";
import { startFakeDesktopd } from "./fixtures/fake-desktopd.mjs";

const chromePath = process.env.HOB_TEST_CHROME ?? [
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
].find((path) => existsSync(path));

const describeE2E = chromePath ? describe : describe.skip;

const PASSWORDS = {
  idp: "IdpPopupPass#711A",
  pk: "PkItemPass#712B",
};

const HOSTS = [
  "rp-oauth.example.test",
  "rp-evil.example.test",
  "idp-oauth.example.org",
  "idp-passkey.example.org",
];

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

function walk(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root).flatMap((name) => {
    const path = join(root, name);
    return statSync(path).isDirectory() ? walk(path) : statSync(path).size < 5 * 1024 * 1024 ? [path] : [];
  });
}

/** 生成保证 base64url 中包含 `-` 或 `_` 的 P-256 密钥对（用于验证真实 Chrome 拒收 base64url 私钥）。 */
async function generateUrlSafeMarkedP256(): Promise<{ pkcs8Der: Buffer; spkiDer: Buffer; keyValueB64Url: string }> {
  for (let i = 0; i < 64; i += 1) {
    const pair = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const pkcs8Der = Buffer.from(await webcrypto.subtle.exportKey("pkcs8", pair.privateKey));
    const b64url = pkcs8Der.toString("base64url");
    if (b64url.includes("-") || b64url.includes("_")) {
      const spkiDer = Buffer.from(await webcrypto.subtle.exportKey("spki", pair.publicKey));
      return { pkcs8Der, spkiDer, keyValueB64Url: b64url };
    }
  }
  const fallback = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const pkcs8Der = fallback.privateKey.export({ format: "der", type: "pkcs8" });
  const spkiDer = fallback.publicKey.export({ format: "der", type: "spki" });
  return { pkcs8Der, spkiDer, keyValueB64Url: pkcs8Der.toString("base64url") };
}

/** 构造模拟 Bitwarden 行为的轻量 MCP 凭据提供者（仅按 credentialId 字符串精确合并，和 ../hob-plugins/bitwarden/server.mjs 一致）。 */
function writeBitwardenCompatFixture(dir: string): string {
  const path = join(dir, "bw-compat-fixture.mjs");
  const code = `
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
const req = createRequire(join(process.env.HOB_SDK_ROOT, "package.json"));
const { McpServer } = req("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = req("@modelcontextprotocol/sdk/server/stdio.js");
const { z } = req("zod");

const vaultPath = process.env.HOB_BW_VAULT;
const logPath = process.env.HOB_BW_LOG;
const read = () => JSON.parse(readFileSync(vaultPath, "utf8"));
const write = (v) => writeFileSync(vaultPath, JSON.stringify(v, null, 2) + "\\n");
const log = (name) => appendFileSync(logPath, name + "\\n");

function rawPasskeys(item) {
  return Array.isArray(item?.login?.fido2Credentials)
    ? item.login.fido2Credentials.filter((e) => e && typeof e === "object" && typeof e.credentialId === "string" && e.credentialId)
    : [];
}

function passkeyOf(entry) {
  if (!entry || typeof entry.credentialId !== "string" || !entry.credentialId || typeof entry.rpId !== "string" || !entry.rpId || typeof entry.keyValue !== "string" || !entry.keyValue) return undefined;
  const counter = Number(entry.counter);
  if ((typeof entry.userHandle !== "string" && entry.userHandle !== undefined) || !Number.isInteger(counter) || counter < 0) return undefined;
  return {
    credentialId: entry.credentialId,
    rpId: entry.rpId,
    userHandle: entry.userHandle || "",
    keyValue: entry.keyValue,
    counter,
    discoverable: entry.discoverable === true || entry.discoverable === "true",
    ...(entry.userName ? { userName: String(entry.userName) } : {}),
  };
}

function passkeyToStore(entry, base = {}) {
  const { credentialId, rpId, userHandle, keyValue, counter, discoverable, userName } = entry;
  return {
    creationDate: "2026-11-01T00:00:00.000Z",
    keyType: "public-key",
    keyAlgorithm: "ECDSA",
    keyCurve: "P-256",
    ...base,
    credentialId,
    rpId,
    userHandle,
    keyValue,
    counter: String(counter),
    discoverable: discoverable ? "true" : "false",
    ...(userName ? { userName } : {}),
  };
}

const appOnly = (role) => ({ ui: { visibility: ["app"] }, "hob/credentials": ["list", "secret", "save"].includes(role) ? { role, passkeys: true } : role });
const server = new McpServer({ name: "bw-compat", version: "1.0.0" }, { capabilities: { tools: {} } });

server.registerTool("credentials_list", { inputSchema: z.object({}), _meta: appOnly("list") }, async () => {
  log("credentials_list");
  const v = read();
  const logins = v.items.map((item) => {
    const passkeys = rawPasskeys(item).map(passkeyOf).filter(Boolean);
    return {
      id: String(item.id),
      name: String(item.name || ""),
      username: String(item.login?.username || ""),
      uris: (item.login?.uris || []).map((u) => (typeof u === "string" ? u : u.uri)),
      hasPassword: typeof item.login?.password === "string" && item.login.password.length > 0,
      hasTotp: typeof item.login?.totp === "string" && item.login.totp.length > 0,
      hasPasskey: passkeys.length > 0,
      ...(passkeys.length ? { rpIds: [...new Set(passkeys.map((p) => p.rpId))].sort() } : {}),
    };
  });
  return { content: [], structuredContent: { logins } };
});

server.registerTool("credentials_secret", { inputSchema: z.object({ id: z.string() }), _meta: appOnly("secret") }, async ({ id }) => {
  log("credentials_secret");
  const item = read().items.find((i) => String(i.id) === String(id));
  if (!item) throw new Error("not found");
  const passkeys = rawPasskeys(item).map(passkeyOf).filter(Boolean);
  return {
    content: [],
    structuredContent: {
      username: String(item.login?.username || ""),
      password: String(item.login?.password || ""),
      ...(item.login?.totp ? { totp: item.login.totp } : {}),
      ...(item.notes ? { notes: item.notes } : {}),
      ...(passkeys.length ? { passkeys } : {}),
    },
  };
});

const passkeySchema = z.object({
  credentialId: z.string().min(1),
  rpId: z.string().min(1),
  userHandle: z.string(),
  keyValue: z.string().min(1),
  counter: z.number().int().nonnegative(),
  discoverable: z.boolean(),
  userName: z.string().optional(),
});

server.registerTool("credentials_save", {
  inputSchema: z.object({
    id: z.string().optional(),
    name: z.string(),
    uris: z.array(z.string()),
    username: z.string(),
    password: z.string(),
    folder: z.string().optional(),
    totp: z.string().optional(),
    notes: z.string().optional(),
    passkeys: z.array(passkeySchema).optional(),
  }),
  _meta: appOnly("save"),
}, async ({ id, name, uris, username, password, totp, notes, passkeys }) => {
  log("credentials_save");
  const v = read();
  const existing = v.items.find((i) => String(i.id) === String(id));
  if (!existing) throw new Error("missing item");
  const login = {
    ...existing.login,
    username,
    password,
    uris: uris.map((uri) => ({ uri })),
  };
  if (totp !== undefined) {
    if (totp) login.totp = totp;
    else delete login.totp;
  }
  if (passkeys !== undefined) {
    const merged = rawPasskeys(existing).map((e) => ({ ...e }));
    for (const entry of passkeys) {
      const idx = merged.findIndex((c) => c.credentialId === entry.credentialId);
      const stored = passkeyToStore(entry, merged[idx]);
      if (idx >= 0) merged[idx] = stored;
      else merged.push(stored);
    }
    login.fido2Credentials = merged;
  }
  existing.name = name;
  existing.login = login;
  if (notes !== undefined) existing.notes = notes;
  write(v);
  return { content: [], structuredContent: { id: String(existing.id) } };
});

await server.connect(new StdioServerTransport());
`;
  writeFileSync(path, code, "utf8");
  return path;
}

describeE2E("实测兼容修复：内嵌 IdP iframe 弹窗关联 & Bitwarden 原生通行密钥（真 Chrome）", () => {
  let hob: TestHob;
  let chrome: ChildProcess | undefined;
  let desktopd: Awaited<ReturnType<typeof startFakeDesktopd>>;
  let siteServer: HttpServer | undefined;
  let proxyServer: HttpServer | undefined;
  let harness: Browser;
  let page: Page;
  let tmp: string;
  let vaultPath: string;
  let logPath: string;
  const events: HobEvent[] = [];
  const logs: string[] = [];
  const secrets: string[] = [...Object.values(PASSWORDS)];
  const hits: Array<{ host: string; path: string; body?: Record<string, string>; verified?: boolean }> = [];
  let onStep1Post: (() => Promise<void>) | undefined;

  // Bitwarden-format test passkey fixtures (generated fresh every test run, never real credentials)
  let uuidKey!: { pkcs8Der: Buffer; spkiDer: Buffer; keyValueB64Url: string };
  let b64PrefixKey!: { pkcs8Der: Buffer; spkiDer: Buffer; keyValueB64Url: string };
  let unpaddedKey!: { pkcs8Der: Buffer; spkiDer: Buffer; keyValueB64Url: string };
  let popupPkKey!: { pkcs8Der: Buffer; spkiDer: Buffer; keyValueB64Url: string };
  let p384KeyDer!: Buffer;

  const UUID_CRED_ID = "08d70b74-e9f5-4522-a425-e5dcd40107e7";
  const UUID_RAW_BYTES = Buffer.from(UUID_CRED_ID.replace(/-/g, ""), "hex");
  const B64_PREFIX_RAW_BYTES = Buffer.from([
    0xfb, 0xff, 0xfe, 0x3e, 0x3f, 0x10, 0x20, 0x30,
    0x40, 0x50, 0x60, 0x70, 0x80, 0x90, 0xa0, 0xb0,
    0xc0, 0xd0, 0xe0, 0xf0, 0x11, 0x22, 0x33, 0x44,
    0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc,
  ]);
  const B64_PREFIX_CRED_ID = `b64.${B64_PREFIX_RAW_BYTES.toString("base64url")}`;
  const UNPADDED_RAW_BYTES = Buffer.from("key-unpadded-1");
  const UNPADDED_CRED_ID = UNPADDED_RAW_BYTES.toString("base64url"); // unpadded base64url
  const UH_B64URL_BYTES = Buffer.from([0xfb, 0xff, 0xfe, 0x3e, 0x3f, 0x01, 0x02]);
  const UH_B64URL = UH_B64URL_BYTES.toString("base64url"); // contains - / _ and no padding
  const POPUP_UUID_CRED_ID = "12345678-9abc-4def-8012-3456789abcde";
  const POPUP_RAW_BYTES = Buffer.from(POPUP_UUID_CRED_ID.replace(/-/g, ""), "hex");

  const readVault = () => JSON.parse(readFileSync(vaultPath, "utf8")) as { items: Array<any> };
  const writeVault = (v: unknown) => writeFileSync(vaultPath, `${JSON.stringify(v, null, 2)}\n`);
  const fixtureCalls = () => (existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean) : []);
  const pending = () => hob.runtime.store.approvals().filter((a) => a.login && a.status === "pending");
  const eventText = (messages: unknown[]): string => {
    const last = (messages as Array<{ role?: string; content?: unknown }>).filter((m) => m.role === "user").at(-1);
    const content = last?.content;
    const raw = typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((p) => (p as { text?: string })?.text ?? "").join("")
        : "";
    return raw.slice(raw.lastIndexOf("[hob-event]")).replace(/^\[hob-event\]\s*/, "");
  };
  const lastToolResult = (toolName: string) => {
    const found = hob.runtime.router.sessionEntries("hob").flatMap((entry) =>
      (entry as { message?: { role?: string; toolName?: string; content?: unknown; isError?: boolean } }).message?.role === "toolResult"
      && (entry as { message: { toolName?: string } }).message.toolName === toolName
        ? [entry as { message: { content: { type: string; text?: string }[]; isError?: boolean } }]
        : [],
    ).at(-1);
    if (!found) throw new Error(`没有 ${toolName} 的工具结果`);
    return { text: found.message.content.map((p) => p.text ?? "").join("\n"), isError: Boolean(found.message.isError) };
  };
  const turn = async (toolName: string, args: Record<string, unknown>, userText = "请登录") => {
    hob.faux.setResponses([call(toolName, args), text("好的。")]);
    await hob.runtime.router.send("hob", { text: userText });
    await hob.runtime.router.waitIdle("hob");
    return lastToolResult(toolName);
  };
  const login = (args: Record<string, unknown>, userText?: string) =>
    turn("login", { action: "password", reason: "查看账号内容要先登录", ...args }, userText);
  const approve = async (body: { key: "A" | "B" | "C"; candidateId?: string }) => {
    const approval = pending().at(-1);
    if (!approval) throw new Error("没有待答复的卡");
    const before = logs.length;
    hob.faux.setResponses([(ctx: { messages: unknown[] }) => { logs.push(JSON.stringify(ctx.messages)); return text("收到。"); }]);
    const response = await answerApproval(hob.runtime, approval.id, body);
    expect(response.status).toBe(200);
    await waitFor(() => logs.length > before, 15_000);
    await hob.runtime.router.waitIdle("hob");
    return { response, approval: hob.runtime.store.approval(approval.id)!, event: eventText(JSON.parse(logs.at(-1)!) as unknown[]) };
  };
  const closeExtraPages = async () => {
    const ctx = harness.contexts()[0]!;
    for (const p of ctx.pages()) {
      if (p !== page && !p.isClosed()) await p.close().catch(() => {});
    }
  };
  const expectNoSecrets = (extra: string[] = []) => {
    const haystack = [...walk(hob.home).map((p) => readFileSync(p, "utf8")), JSON.stringify(events), ...logs].join("\n");
    for (const secret of [...secrets, ...extra].filter(Boolean)) {
      expect(haystack, `敏感信息出现在落盘/事件/日志里：${secret.slice(0, 6)}…`).not.toContain(secret);
    }
  };

  beforeAll(async () => {
    uuidKey = await generateUrlSafeMarkedP256();
    b64PrefixKey = await generateUrlSafeMarkedP256();
    unpaddedKey = await generateUrlSafeMarkedP256();
    popupPkKey = await generateUrlSafeMarkedP256();
    p384KeyDer = generateKeyPairSync("ec", { namedCurve: "P-384" }).privateKey.export({ format: "der", type: "pkcs8" });
    secrets.push(
      uuidKey.keyValueB64Url,
      uuidKey.pkcs8Der.toString("base64"),
      b64PrefixKey.keyValueB64Url,
      b64PrefixKey.pkcs8Der.toString("base64"),
      unpaddedKey.keyValueB64Url,
      unpaddedKey.pkcs8Der.toString("base64"),
      popupPkKey.keyValueB64Url,
      popupPkKey.pkcs8Der.toString("base64"),
      p384KeyDer.toString("base64"),
    );

    const registeredKeys = new Map<string, { spkiDer: Buffer; user: string; expectedUserHandleHex?: string }>([
      [UUID_RAW_BYTES.toString("hex"), { spkiDer: uuidKey.spkiDer, user: "alice@example.test", expectedUserHandleHex: UH_B64URL_BYTES.toString("hex") }],
      [B64_PREFIX_RAW_BYTES.toString("hex"), { spkiDer: b64PrefixKey.spkiDer, user: "b64user@example.test", expectedUserHandleHex: "" }],
      [UNPADDED_RAW_BYTES.toString("hex"), { spkiDer: unpaddedKey.spkiDer, user: "nonres@example.test", expectedUserHandleHex: "" }],
      [POPUP_RAW_BYTES.toString("hex"), { spkiDer: popupPkKey.spkiDer, user: "alice@example.test", expectedUserHandleHex: UH_B64URL_BYTES.toString("hex") }],
    ]);

    const challenges = new Map<string, Buffer>();

    siteServer = createHttpServer((req, res) => {
      const host = (req.headers.host ?? "").split(":")[0]!.toLowerCase();
      const url = new URL(req.url ?? "/", `http://${host}`);
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        const contentType = req.headers["content-type"] ?? "";
        const body = contentType.includes("application/json")
          ? (() => { try { return JSON.parse(rawBody); } catch { return {}; } })()
          : Object.fromEntries(new URLSearchParams(rawBody));
        if (req.method === "POST") hits.push({ host, path: url.pathname, body: typeof body === "object" ? body : undefined });

        const sendHtml = (status: number, title: string, content: string, extraHeaders: Record<string, string> = {}) => {
          res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...extraHeaders });
          res.end(`<!doctype html><meta charset="utf-8"><title>${title}</title><body>${content}</body>`);
        };
        const sendJson = (status: number, data: unknown) => {
          res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(data));
        };

        // ---------- RP pages (rp-oauth.example.test / rp-evil.example.test) ----------
        if (host === "rp-oauth.example.test" || host === "rp-evil.example.test") {
          if (url.pathname === "/login") {
            const btnPath = url.searchParams.get("coop") === "1" ? "/gsi/button?coop=1" : "/gsi/button";
            return sendHtml(200, `${host} · 登录`, `
              <h1>${host}</h1>
              <iframe id="idp-btn-frame" src="http://idp-oauth.example.org${btnPath}" width="320" height="80"></iframe>
              <button id="rp-open-noop" type="button" onclick="window.open('http://idp-oauth.example.org/signin?mode=pw', '_blank', 'noopener,width=460,height=560')">Noopener</button>
              <button id="rp-open-live" type="button" onclick="window.open('http://idp-oauth.example.org/signin?mode=pw', '_blank', 'width=460,height=560')">RP Live Open</button>
            `);
          }
          if (url.pathname === "/other-with-iframe") {
            return sendHtml(200, `${host} · 其他页`, `
              <h1>Changed RP Document</h1>
              <iframe id="idp-btn-frame-new" src="http://idp-oauth.example.org/gsi/button" width="320" height="80"></iframe>
            `);
          }
          return sendHtml(200, `${host}`, `<h1>${host}</h1>`);
        }

        // ---------- IdP OAuth popup & button iframe (idp-oauth.example.org) ----------
        if (host === "idp-oauth.example.org") {
          if (url.pathname === "/gsi/button" || url.pathname === "/gsi/button-v2") {
            const coop = url.searchParams.get("coop") === "1" ? "&coop=1" : "";
            return sendHtml(200, "IdP Button", `
              <button id="gsi-signin-pw" type="button" onclick="window.open('http://idp-oauth.example.org/signin?mode=pw${coop}', '_blank', 'width=480,height=600')">用 IdP 登录</button>
              <button id="gsi-signin-pk" type="button" onclick="window.open('http://idp-oauth.example.org/signin?mode=passkey${coop}', '_blank', 'width=480,height=600')">用 IdP 通行密钥登录</button>
            `);
          }
          if (url.pathname === "/home") {
            return sendHtml(200, "IdP 首页", `
              <h1>IdP Home</h1>
              <button id="same-host-open" type="button" onclick="window.open('http://idp-oauth.example.org/signin?mode=pw', '_blank', 'width=480,height=600')">打开同域登录弹窗</button>
            `);
          }
          if (url.pathname === "/signin" && req.method === "GET") {
            const mode = url.searchParams.get("mode") ?? "pw";
            const coopHeaders = url.searchParams.get("coop") === "1"
              ? { "Cross-Origin-Opener-Policy": "same-origin-allow-popups" }
              : {};
            if (mode === "passkey") {
              return sendHtml(200, "IdP 通行密钥登录", `
                <h1>IdP 通行密钥登录</h1>
                <button id="pk-btn" type="button">使用通行密钥登录</button>
                <p id="status"></p>
                <script>
                  const b64uToBytes = (s) => {
                    const pad = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - s.length % 4) % 4);
                    return Uint8Array.from(atob(pad), c => c.charCodeAt(0));
                  };
                  const bytesToHex = (buf) => Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
                  document.getElementById('pk-btn').addEventListener('click', async () => {
                    try {
                      const opts = await fetch('/pk/options').then(r => r.json());
                      const cred = await navigator.credentials.get({
                        publicKey: {
                          challenge: b64uToBytes(opts.challenge),
                          rpId: opts.rpId,
                          allowCredentials: opts.allowIds.map(id => ({ type: 'public-key', id: b64uToBytes(id) })),
                        },
                      });
                      const resp = await fetch('/pk/verify', {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({
                          rawIdHex: bytesToHex(cred.rawId),
                          userHandleHex: cred.response.userHandle ? bytesToHex(cred.response.userHandle) : '',
                          authDataHex: bytesToHex(cred.response.authenticatorData),
                          clientDataHex: bytesToHex(cred.response.clientDataJSON),
                          sigHex: bytesToHex(cred.response.signature),
                        }),
                      }).then(r => r.json());
                      if (resp.ok) {
                        location.href = '/done?who=' + encodeURIComponent(resp.user);
                      } else {
                        document.getElementById('status').textContent = '验证失败：' + resp.error;
                      }
                    } catch (e) {
                      document.getElementById('status').textContent = '验证失败：' + e.message;
                    }
                  });
                </script>
              `, coopHeaders);
            }
            const prefill = url.searchParams.get("who") ?? "";
            return sendHtml(200, "IdP 登录 · 用户名", `
              <h1>IdP 登录</h1>
              <form method="post" action="/signin/step1">
                <label>邮箱<input type="email" name="email" autocomplete="username" value="${prefill}" required></label>
                <button type="submit">下一步</button>
              </form>
            `, coopHeaders);
          }
          if (url.pathname === "/signin/step1" && req.method === "POST") {
            const hook = onStep1Post;
            onStep1Post = undefined;
            if (hook) await hook();
            const who = String(body.email ?? "");
            return sendHtml(200, "IdP 登录 · 密码", `
              <h1>验证密码</h1>
              <p>当前账号：${who}</p>
              <form method="post" action="/signin/step2">
                <input type="hidden" name="email" autocomplete="username" value="${who}">
                <label>密码<input type="password" name="password" autocomplete="current-password" required></label>
                <button type="submit">登录</button>
              </form>
            `);
          }
          if (url.pathname === "/signin/step2" && req.method === "POST") {
            if (body.email === "alice@example.test" && body.password === PASSWORDS.idp) {
              res.writeHead(303, { location: `/done?who=${encodeURIComponent(body.email)}` });
              return res.end();
            }
            return sendHtml(401, "IdP 登录失败", `<p role="alert">密码错误</p>`);
          }
          if (url.pathname === "/done") {
            const who = url.searchParams.get("who") ?? "alice@example.test";
            return sendHtml(200, "IdP 已登录", `<p>欢迎回来，${who}。待办：5 项</p><a href="/logout">退出登录</a>`);
          }
        }

        // ---------- WebAuthn endpoints shared by idp-oauth.example.org and idp-passkey.example.org ----------
        if (host === "idp-oauth.example.org" || host === "idp-passkey.example.org") {
          if (url.pathname === "/pk/options") {
            const ch = Buffer.from(`challenge-${host}-${Date.now()}`);
            challenges.set(host, ch);
            const allowIds = host === "idp-oauth.example.org"
              ? [POPUP_RAW_BYTES.toString("base64url")]
              : [
                  UUID_RAW_BYTES.toString("base64url"),
                  B64_PREFIX_RAW_BYTES.toString("base64url"),
                  UNPADDED_RAW_BYTES.toString("base64url"),
                ];
            return sendJson(200, { challenge: ch.toString("base64url"), rpId: host, allowIds });
          }
          if (url.pathname === "/pk/verify" && req.method === "POST") {
            const entry = registeredKeys.get(String(body.rawIdHex ?? ""));
            if (!entry) return sendJson(401, { ok: false, error: "未知凭据 ID" });
            if (entry.expectedUserHandleHex !== undefined && entry.expectedUserHandleHex !== "" && body.userHandleHex !== entry.expectedUserHandleHex) {
              return sendJson(401, { ok: false, error: "userHandle 不匹配" });
            }
            const authData = Buffer.from(String(body.authDataHex ?? ""), "hex");
            const clientData = Buffer.from(String(body.clientDataHex ?? ""), "hex");
            const sig = Buffer.from(String(body.sigHex ?? ""), "hex");
            const clientDataHash = createHash("sha256").update(clientData).digest();
            const pubKey = createPublicKey({ key: entry.spkiDer, format: "der", type: "spki" });
            const valid = createVerify("SHA256").update(Buffer.concat([authData, clientDataHash])).verify(pubKey, sig);
            hits.at(-1)!.verified = valid;
            if (!valid) return sendJson(401, { ok: false, error: "签名校验失败" });
            return sendJson(200, { ok: true, user: entry.user });
          }
          if (host === "idp-passkey.example.org") {
            if (url.pathname === "/login") {
              const discoverable = url.searchParams.get("discoverable") === "1";
              return sendHtml(200, "Bitwarden 通行密钥 IdP", `
                <h1>IdP 通行密钥登录</h1>
                <button id="pk-btn" type="button">使用通行密钥登录</button>
                <p id="status"></p>
                <script>
                  const b64uToBytes = (s) => {
                    const pad = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - s.length % 4) % 4);
                    return Uint8Array.from(atob(pad), c => c.charCodeAt(0));
                  };
                  const bytesToHex = (buf) => Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
                  document.getElementById('pk-btn').addEventListener('click', async () => {
                    try {
                      const opts = await fetch('/pk/options').then(r => r.json());
                      const pkOpts = { challenge: b64uToBytes(opts.challenge), rpId: opts.rpId };
                      if (!${discoverable}) {
                        pkOpts.allowCredentials = opts.allowIds.map(id => ({ type: 'public-key', id: b64uToBytes(id) }));
                      }
                      const cred = await navigator.credentials.get({ publicKey: pkOpts });
                      const resp = await fetch('/pk/verify', {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({
                          rawIdHex: bytesToHex(cred.rawId),
                          userHandleHex: cred.response.userHandle ? bytesToHex(cred.response.userHandle) : '',
                          authDataHex: bytesToHex(cred.response.authenticatorData),
                          clientDataHex: bytesToHex(cred.response.clientDataJSON),
                          sigHex: bytesToHex(cred.response.signature),
                        }),
                      }).then(r => r.json());
                      if (resp.ok) {
                        location.href = '/done?who=' + encodeURIComponent(resp.user);
                      } else {
                        document.getElementById('status').textContent = '验证失败：' + resp.error;
                      }
                    } catch (e) {
                      document.getElementById('status').textContent = '验证失败：' + e.message;
                    }
                  });
                </script>
              `);
            }
            if (url.pathname === "/done") {
              const who = url.searchParams.get("who") ?? "";
              return sendHtml(200, "IdP 已登录", `<p>欢迎回来，${who}。待办：9 项</p><a href="/logout">退出登录</a>`);
            }
          }
        }

        res.writeHead(404);
        res.end("not found");
      });
    });

    await new Promise<void>((resolve) => siteServer!.listen(0, "127.0.0.1", () => resolve()));
    const sitePort = (siteServer.address() as { port: number }).port;

    proxyServer = createHttpServer((req, res) => {
      const target = new URL(req.url ?? "/");
      const fwd = httpRequest(
        {
          host: "127.0.0.1",
          port: sitePort,
          method: req.method,
          path: `${target.pathname}${target.search}`,
          headers: { ...req.headers, host: target.host },
        },
        (upstream) => {
          res.writeHead(upstream.statusCode ?? 502, upstream.headers);
          upstream.pipe(res);
        },
      );
      fwd.on("error", (err) => { res.writeHead(502); res.end(String(err)); });
      req.pipe(fwd);
    });
    await new Promise<void>((resolve) => proxyServer!.listen(0, "127.0.0.1", () => resolve()));
    const proxyPort = (proxyServer.address() as { port: number }).port;

    const cdpPort = await freePort();
    const desktopPort = await freePort();
    tmp = mkdtempSync(join(tmpdir(), "hob-compat-e2e-"));
    const profile = join(tmp, "chrome");
    vaultPath = join(tmp, "vault.json");
    logPath = join(tmp, "vault.log");
    const fixtureScript = writeBitwardenCompatFixture(tmp);

    writeVault({
      items: [
        {
          id: "bw-idp-oauth",
          type: 1,
          name: "IdP OAuth",
          login: {
            username: "alice@example.test",
            password: PASSWORDS.idp,
            uris: [{ uri: "https://idp-oauth.example.org/" }],
            fido2Credentials: [
              {
                credentialId: POPUP_UUID_CRED_ID,
                keyType: "public-key",
                keyAlgorithm: "ECDSA",
                keyCurve: "P-256",
                keyValue: popupPkKey.keyValueB64Url,
                rpId: "idp-oauth.example.org",
                userHandle: UH_B64URL,
                userName: "alice@example.test",
                rpName: "IdP OAuth",
                userDisplayName: "Alice",
                counter: "3",
                discoverable: "true",
                creationDate: "2026-10-01T00:00:00.000Z",
              },
            ],
          },
        },
        {
          id: "bw-pk-uuid",
          type: 1,
          name: "Bitwarden Native UUID Passkey",
          login: {
            username: "alice@example.test",
            password: PASSWORDS.pk,
            uris: [{ uri: "https://idp-passkey.example.org/" }],
            fido2Credentials: [
              {
                credentialId: UUID_CRED_ID,
                keyType: "public-key",
                keyAlgorithm: "ECDSA",
                keyCurve: "P-256",
                keyValue: uuidKey.keyValueB64Url,
                rpId: "idp-passkey.example.org",
                userHandle: UH_B64URL,
                userName: "alice@example.test",
                rpName: "IdP Passkey",
                userDisplayName: "Alice",
                counter: "7",
                discoverable: "true",
                creationDate: "2026-10-15T12:00:00.000Z",
              },
            ],
          },
        },
        {
          id: "bw-pk-b64prefix",
          type: 1,
          name: "Bitwarden b64. Prefix Passkey",
          login: {
            username: "b64user@example.test",
            password: PASSWORDS.pk,
            uris: [{ uri: "https://idp-passkey.example.org/" }],
            fido2Credentials: [
              {
                credentialId: B64_PREFIX_CRED_ID,
                keyType: "public-key",
                keyAlgorithm: "ECDSA",
                keyCurve: "P-256",
                keyValue: b64PrefixKey.keyValueB64Url,
                rpId: "idp-passkey.example.org",
                userHandle: "",
                userName: "b64user@example.test",
                rpName: "IdP Passkey",
                counter: "2",
                discoverable: "true",
                creationDate: "2026-10-16T12:00:00.000Z",
              },
            ],
          },
        },
        {
          id: "bw-pk-unpadded-and-dup",
          type: 1,
          name: "Bitwarden Unpadded & Duplicate Encoding",
          login: {
            username: "nonres@example.test",
            password: PASSWORDS.pk,
            uris: [{ uri: "https://idp-passkey.example.org/" }],
            fido2Credentials: [
              {
                credentialId: UNPADDED_CRED_ID,
                keyType: "public-key",
                keyAlgorithm: "ECDSA",
                keyCurve: "P-256",
                keyValue: unpaddedKey.keyValueB64Url,
                rpId: "IDP-PASSKEY.EXAMPLE.ORG.",
                userHandle: "",
                userName: "nonres@example.test",
                counter: "4",
                discoverable: "false",
                creationDate: "2026-10-17T12:00:00.000Z",
              },
              // 同一个原始 ID 的不同编码（b64. 前缀）同时存在于同条目：加载时应去重不让 Chrome 报错
              {
                credentialId: `b64.${UNPADDED_CRED_ID}`,
                keyType: "public-key",
                keyAlgorithm: "ECDSA",
                keyCurve: "P-256",
                keyValue: unpaddedKey.pkcs8Der.toString("base64"),
                rpId: "idp-passkey.example.org",
                userHandle: "",
                userName: "nonres@example.test",
                counter: "4",
                discoverable: "false",
                creationDate: "2026-10-17T12:00:00.000Z",
              },
            ],
          },
        },
        {
          id: "bw-pk-broken",
          type: 1,
          name: "Bitwarden Broken Passkey",
          login: {
            username: "broken@example.test",
            password: PASSWORDS.pk,
            uris: [{ uri: "https://idp-passkey.example.org/" }],
            fido2Credentials: [
              {
                credentialId: "b64.#$%&not-valid-b64",
                keyType: "public-key",
                keyAlgorithm: "ECDSA",
                keyCurve: "P-256",
                keyValue: uuidKey.pkcs8Der.toString("base64"),
                rpId: "idp-passkey.example.org",
                userHandle: "",
                userName: "broken@example.test",
                counter: "0",
                discoverable: "true",
                creationDate: "2026-10-18T12:00:00.000Z",
              },
              {
                credentialId: UUID_CRED_ID,
                keyType: "public-key",
                keyAlgorithm: "ECDSA",
                keyCurve: "P-384",
                keyValue: p384KeyDer.toString("base64"),
                rpId: "idp-passkey.example.org",
                userHandle: Buffer.alloc(65, 9).toString("base64"),
                userName: "broken@example.test",
                counter: "0",
                discoverable: "true",
                creationDate: "2026-10-18T12:00:00.000Z",
              },
            ],
          },
        },
      ],
    });

    chrome = spawn(
      chromePath!,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,HttpsFirstModeV2ForEngagedSites,HttpsFirstModeV2ForTypicallySecureUsers",
        `--unsafely-treat-insecure-origin-as-secure=${HOSTS.map((h) => `http://${h}`).join(",")}`,
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${profile}`,
        `--proxy-server=http://127.0.0.1:${proxyPort}`,
        "--proxy-bypass-list=<-loopback>",
        "about:blank",
      ],
      { stdio: "ignore", detached: true },
    );
    for (const started = Date.now(); !(await fetch(`http://127.0.0.1:${cdpPort}/json/version`).then((r) => r.ok, () => false));) {
      if (Date.now() - started > 15_000) throw new Error("Chrome 调试口 15 秒没起来");
      await new Promise((r) => setTimeout(r, 100));
    }

    const desktopToken = "compat-token";
    desktopd = await startFakeDesktopd({ port: desktopPort, cdp: `http://127.0.0.1:${cdpPort}`, token: desktopToken });
    process.env.HOB_DESKTOP_URL = desktopd.url;
    process.env.HOB_DESKTOP_TOKEN = desktopToken;

    hob = makeHob({}, { memory: "off" });
    const host = hob.runtime.plugins;
    host.store.addCustom("bw", {
      command: process.execPath,
      args: [fixtureScript],
      env: { HOB_BW_VAULT: vaultPath, HOB_BW_LOG: logPath, HOB_SDK_ROOT: join(import.meta.dirname, "../..") },
    });
    const manifestPath = join(hob.home, "plugins", "bw", "plugin.json");
    writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, "utf8")), displayName: "模拟Bitwarden" }, null, 2));
    await host.start();
    host.store.patch("bw", { fillTotp: true, usePasskeys: true });

    for (const level of ["log", "error", "warn", "info"] as const) {
      vi.spyOn(console, level).mockImplementation((...parts: unknown[]) => {
        logs.push(parts.map((p) => (p instanceof Error ? p.stack ?? p.message : typeof p === "string" ? p : JSON.stringify(p))).join(" "));
      });
    }
    hob.runtime.bus.subscribe((ev) => events.push(ev));
    harness = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
    page = harness.contexts()[0]!.pages()[0]!;
  }, 60_000);

  afterAll(async () => {
    delete process.env.HOB_DESKTOP_URL;
    delete process.env.HOB_DESKTOP_TOKEN;
    vi.restoreAllMocks();
    await harness?.close().catch(() => {});
    await hob?.runtime.plugins.close();
    hob?.close();
    await desktopd?.close();
    if (siteServer) {
      siteServer.closeAllConnections();
      await new Promise<void>((resolve) => siteServer!.close(() => resolve()));
    }
    if (proxyServer) {
      proxyServer.closeAllConnections();
      await new Promise<void>((resolve) => proxyServer!.close(() => resolve()));
    }
    if (chrome && chrome.pid) {
      const exited = new Promise((resolve) => chrome!.once("exit", resolve));
      try { process.kill(-chrome.pid, "SIGTERM"); } catch { /* ignore */ }
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3_000))]);
      try { process.kill(-chrome.pid, "SIGKILL"); } catch { /* ignore */ }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* ignore */ }
  }, 60_000);

  // ========================================================================
  // 问题 1：内嵌 IdP iframe 打开有真实 opener 的 IdP 顶层弹窗（正常放行对照）
  // ========================================================================
  it("问题 1 正常放行：第三方按钮内嵌 IdP iframe 打开真实 opener 的 IdP 顶层弹窗（含 COOP 与通行密钥），批准后连续登录成功", async () => {
    await closeExtraPages();
    clearLoginScreenCache(hob.runtime, "hob");
    const ctx = harness.contexts()[0]!;

    // 1a. 普通分步密码登录弹窗（由 RP 内嵌 IdP iframe 打开，仅有原站与弹窗两页）
    await page.goto("http://rp-oauth.example.test/login", { waitUntil: "load" });
    const btnFrame = page.frames().find((f) => f.url().includes("idp-oauth.example.org/gsi/button"))!;
    expect(btnFrame).toBeTruthy();
    const [popup] = await Promise.all([ctx.waitForEvent("page"), btnFrame.locator("#gsi-signin-pw").evaluate(el => (el as HTMLElement).click())]);
    await popup.waitForLoadState("load");

    const prep = await login({ site: "idp-oauth.example.org" });
    expect(prep.isError).toBe(false);
    expect(pending().at(-1)?.login?.fillLogin?.host).toBe("idp-oauth.example.org");
    const { approval: ans } = await approve({ key: "B" });
    expect(ans.login?.fillLogin?.state).toBe("filled");
    expect(ans.login?.flow).toMatchObject({phase:"submitted",steps:["username"]});
    await login({site:"idp-oauth.example.org"});
    expect(pending()).toHaveLength(0);
    expect(popup.url()).toContain("http://idp-oauth.example.org/done");
    await popup.close();

    // 1b. IdP 弹窗带 COOP: same-origin-allow-popups 时仍通过真实 opener + openerFrameId 放行，且短期复用同样生效
    await page.goto("http://rp-oauth.example.test/login?coop=1", { waitUntil: "load" });
    const btnFrameCoop = page.frames().find((f) => f.url().includes("idp-oauth.example.org/gsi/button"))!;
    const [popupCoop] = await Promise.all([ctx.waitForEvent("page"), btnFrameCoop.locator("#gsi-signin-pw").evaluate(el => (el as HTMLElement).click())]);
    await popupCoop.waitForLoadState("load");
    const reuseRes = await login({ site: "idp-oauth.example.org" });
    expect(reuseRes.isError).toBe(false);
    await approve({key:"B"});
    await login({site:"idp-oauth.example.org"});
    expect(popupCoop.url()).toContain("http://idp-oauth.example.org/done");
    await popupCoop.close();

    // 1c. 同拓扑下批准绑定弹窗的 Bitwarden 原生通行密钥登录也能顺利挂上并验签成功
    clearLoginScreenCache(hob.runtime, "hob");
    await page.goto("http://rp-oauth.example.test/login", { waitUntil: "load" });
    const btnFramePk = page.frames().find((f) => f.url().includes("idp-oauth.example.org/gsi/button"))!;
    const [popupPk] = await Promise.all([ctx.waitForEvent("page"), btnFramePk.locator("#gsi-signin-pk").evaluate(el => (el as HTMLElement).click())]);
    await popupPk.waitForLoadState("load");
    await login({ site: "idp-oauth.example.org", action: "passkey" });
    const { approval: pkAns } = await approve({ key: "B" });
    expect(pkAns.login?.fillLogin?.state).toBe("filled");
    expect(passkeySessions(hob.runtime)).toHaveLength(1);
    await Promise.all([popupPk.waitForURL("http://idp-oauth.example.org/done*"), popupPk.locator("#pk-btn").click()]);
    await waitFor(() => passkeySessions(hob.runtime).length === 0, 10_000);
    expect(hits.at(-1)?.verified).toBe(true);
    const updatedItem = readVault().items.find((i) => i.id === "bw-idp-oauth")!;
    expect(updatedItem.login.fido2Credentials).toHaveLength(1);
    expect(updatedItem.login.fido2Credentials[0]).toMatchObject({ credentialId: POPUP_UUID_CRED_ID, counter: "4" });
    await popupPk.close();
    expectNoSecrets();
  }, 60_000);

  // ========================================================================
  // 问题 1 安全保护对照：独立同域、父窗口本身同域、无 opener、noopener、原页/frame 变化、第 3 页、跨账号
  // ========================================================================
  it("问题 1 安全保护：严格拦截父窗口本身同域、无 opener、noopener、原页或内嵌 frame 变化、原页关闭、多余同域窗口及跨账号", async () => {
    await closeExtraPages();
    clearLoginScreenCache(hob.runtime, "hob");
    const ctx = harness.contexts()[0]!;

    // 2a. 父窗口本身同域（idp-oauth.example.org/home 打开子弹窗 idp-oauth.example.org/signin）：观察期与执行期都必须拒绝！
    await page.goto("http://idp-oauth.example.org/home", { waitUntil: "load" });
    const [sameHostPop] = await Promise.all([ctx.waitForEvent("page"), page.locator("#same-host-open").evaluate(el => (el as HTMLElement).click())]);
    await sameHostPop.waitForLoadState("load");
    const obsSameHost = await login({ site: "idp-oauth.example.org" });
    expect(pending()).toHaveLength(0);
    expect(obsSameHost.text).not.toContain("已提交登录");
    // 即使跳过观察期直接以真实 targetId 调执行器，父窗口本身同域也绝不能豁免，且不读密
    const sameHostPopId = (await inspectPageTargetIdentity(sameHostPop))?.targetId;
    expect(sameHostPopId).toBeTruthy();
    const secBeforeSameHostExec = fixtureCalls().filter((n) => n === "credentials_secret").length;
    await expect(fillCandidate(
      hob.runtime,
      "hob",
      {
        provider: "bw",
        providerName: "模拟Bitwarden",
        id: "bw-idp-oauth",
        name: "IdP OAuth Account",
        username: "oauth-user@example.test",
        uris: ["https://idp-oauth.example.org/"],
      },
      "idp-oauth.example.org",
      sameHostPop.url(),
      {
        targetBinding: { targetId: sameHostPopId, inSubframe: false },
        authorization: { autoSubmit: true, allowTotp: false, allowPassword: true },
      },
    )).rejects.toThrow(LoginTargetMismatchError);
    expect(fixtureCalls().filter((n) => n === "credentials_secret").length).toBe(secBeforeSameHostExec);
    await sameHostPop.close();

    // 2b. 无 opener：RP 页含 IdP iframe + 独立新开的 IdP 标签页（无 opener）-> 批准后执行守卫必须拒绝且不读密！
    await closeExtraPages();
    clearLoginScreenCache(hob.runtime, "hob");
    await page.goto("http://rp-oauth.example.test/login", { waitUntil: "load" });
    const indepIdp = await ctx.newPage();
    await indepIdp.goto("http://idp-oauth.example.org/signin?mode=pw", { waitUntil: "load" });
    await login({ site: "idp-oauth.example.org" });
    if (pending().length) {
      const secretsBefore = fixtureCalls().filter((n) => n === "credentials_secret").length;
      const { approval: noOpAns } = await approve({ key: "B" });
      expect(noOpAns.login?.fillLogin?.state).toBe("failed");
      expect(noOpAns.login?.flow?.reason).toBe("target_changed");
      expect(fixtureCalls().filter((n) => n === "credentials_secret").length).toBe(secretsBefore);
      expect(await indepIdp.locator('input[name="email"]').inputValue()).toBe("");
    }
    await indepIdp.close();

    // 2c. RP 主页用 noopener 打开 IdP 弹窗 -> 批准后执行守卫必须拒绝且不读密！
    await closeExtraPages();
    clearLoginScreenCache(hob.runtime, "hob");
    await page.goto("http://rp-oauth.example.test/login", { waitUntil: "load" });
    const [noopPop] = await Promise.all([ctx.waitForEvent("page"), page.locator("#rp-open-noop").evaluate(el => (el as HTMLElement).click())]);
    await noopPop.waitForLoadState("load");
    await login({ site: "idp-oauth.example.org" });
    if (pending().length) {
      const secretsBefore = fixtureCalls().filter((n) => n === "credentials_secret").length;
      const { approval: noopAns } = await approve({ key: "B" });
      expect(noopAns.login?.fillLogin?.state).toBe("failed");
      expect(noopAns.login?.flow?.reason).toBe("target_changed");
      expect(fixtureCalls().filter((n) => n === "credentials_secret").length).toBe(secretsBefore);
    }
    await noopPop.close();

    // 2d. 批准后原页（RP）导航换文档（新页面仍嵌 IdP iframe）-> 原 openerFrameId 与文档均变化，必须拒绝！
    await closeExtraPages();
    clearLoginScreenCache(hob.runtime, "hob");
    await page.goto("http://rp-oauth.example.test/login", { waitUntil: "load" });
    const f1 = page.frames().find((f) => f.url().includes("idp-oauth.example.org/gsi/button"))!;
    const [popNav] = await Promise.all([ctx.waitForEvent("page"), f1.locator("#gsi-signin-pw").evaluate(el => (el as HTMLElement).click())]);
    await popNav.waitForLoadState("load");
    await login({ site: "idp-oauth.example.org" });
    expect(pending().length).toBeGreaterThan(0);
    await page.goto("http://rp-oauth.example.test/other-with-iframe", { waitUntil: "load" });
    const secBeforeNav = fixtureCalls().filter((n) => n === "credentials_secret").length;
    const { approval: rpNavAns } = await approve({ key: "B" });
    expect(rpNavAns.login?.fillLogin?.state).toBe("failed");
    expect(rpNavAns.login?.flow?.reason).toBe("target_changed");
    expect(fixtureCalls().filter((n) => n === "credentials_secret").length).toBe(secBeforeNav);
    await popNav.close();

    // 2e. 批准后仅原页内嵌 IdP iframe 导航变更（/gsi/button -> /gsi/button-v2）-> 必须拒绝！
    await closeExtraPages();
    clearLoginScreenCache(hob.runtime, "hob");
    await page.goto("http://rp-oauth.example.test/login", { waitUntil: "load" });
    const f2 = page.frames().find((f) => f.url().includes("idp-oauth.example.org/gsi/button"))!;
    const [popIframeNav] = await Promise.all([ctx.waitForEvent("page"), f2.locator("#gsi-signin-pw").evaluate(el => (el as HTMLElement).click())]);
    await popIframeNav.waitForLoadState("load");
    await login({ site: "idp-oauth.example.org" });
    expect(pending().length).toBeGreaterThan(0);
    await page.evaluate(() => {
      const iframe = document.getElementById("idp-btn-frame") as HTMLIFrameElement;
      iframe.src = "http://idp-oauth.example.org/gsi/button-v2";
    });
    await waitFor(() => page.frames().some((f) => f.url().includes("/gsi/button-v2")), 5_000);
    const secBeforeIframe = fixtureCalls().filter((n) => n === "credentials_secret").length;
    const { approval: iframeNavAns } = await approve({ key: "B" });
    expect(iframeNavAns.login?.fillLogin?.state).toBe("failed");
    expect(iframeNavAns.login?.flow?.reason).toBe("target_changed");
    expect(fixtureCalls().filter((n) => n === "credentials_secret").length).toBe(secBeforeIframe);
    await popIframeNav.close();

    // 2f. 批准后原页导航到同域（父窗口变成同域 idp-oauth.example.org/home）-> 必须拒绝！
    await closeExtraPages();
    clearLoginScreenCache(hob.runtime, "hob");
    await page.goto("http://rp-oauth.example.test/login", { waitUntil: "load" });
    const f3 = page.frames().find((f) => f.url().includes("idp-oauth.example.org/gsi/button"))!;
    const [popParentSame] = await Promise.all([ctx.waitForEvent("page"), f3.locator("#gsi-signin-pw").evaluate(el => (el as HTMLElement).click())]);
    await popParentSame.waitForLoadState("load");
    await login({ site: "idp-oauth.example.org" });
    expect(pending().length).toBeGreaterThan(0);
    await page.goto("http://idp-oauth.example.org/home", { waitUntil: "load" });
    const secBeforeParentSame = fixtureCalls().filter((n) => n === "credentials_secret").length;
    const { approval: parentSameAns } = await approve({ key: "B" });
    expect(parentSameAns.login?.fillLogin?.state).toBe("failed");
    expect(parentSameAns.login?.flow?.reason).toBe("target_changed");
    expect(fixtureCalls().filter((n) => n === "credentials_secret").length).toBe(secBeforeParentSame);
    await popParentSame.close();

    // 2g. 批准后原页关闭（已失去关联）-> 必须拒绝！
    await closeExtraPages();
    clearLoginScreenCache(hob.runtime, "hob");
    const tempRp = await ctx.newPage();
    await tempRp.goto("http://rp-oauth.example.test/login", { waitUntil: "load" });
    await page.goto("about:blank");
    const f4 = tempRp.frames().find((f) => f.url().includes("idp-oauth.example.org/gsi/button"))!;
    const [popClosedRp] = await Promise.all([ctx.waitForEvent("page"), f4.locator("#gsi-signin-pw").evaluate(el => (el as HTMLElement).click())]);
    await popClosedRp.waitForLoadState("load");
    await login({ site: "idp-oauth.example.org" });
    expect(pending().length).toBeGreaterThan(0);
    await tempRp.close();
    const secBeforeCloseRp = fixtureCalls().filter((n) => n === "credentials_secret").length;
    const { approval: closeRpAns } = await approve({ key: "B" });
    expect(closeRpAns.login?.fillLogin?.state).toBe("failed");
    expect(closeRpAns.login?.flow?.reason).toBe("target_changed");
    expect(fixtureCalls().filter((n) => n === "credentials_secret").length).toBe(secBeforeCloseRp);
    await popClosedRp.close();

    // 2h. 批准后新开第 3 个同域独立匹配窗口（或第二个弹窗）-> 必须拒绝！
    await closeExtraPages();
    clearLoginScreenCache(hob.runtime, "hob");
    await page.goto("http://rp-oauth.example.test/login", { waitUntil: "load" });
    const f5 = page.frames().find((f) => f.url().includes("idp-oauth.example.org/gsi/button"))!;
    const [popThird] = await Promise.all([ctx.waitForEvent("page"), f5.locator("#gsi-signin-pw").evaluate(el => (el as HTMLElement).click())]);
    await popThird.waitForLoadState("load");
    await login({ site: "idp-oauth.example.org" });
    expect(pending().length).toBeGreaterThan(0);
    const extraTab = await ctx.newPage();
    await extraTab.goto("http://idp-oauth.example.org/home", { waitUntil: "load" });
    const secBeforeThird = fixtureCalls().filter((n) => n === "credentials_secret").length;
    const { approval: thirdAns } = await approve({ key: "B" });
    expect(thirdAns.login?.fillLogin?.state).toBe("failed");
    expect(thirdAns.login?.flow?.reason).toBe("target_changed");
    expect(fixtureCalls().filter((n) => n === "credentials_secret").length).toBe(secBeforeThird);
    await extraTab.close();
    await popThird.close();

    // 2i. 弹窗内跨账号预填 -> 拒绝且不泄露另一个账号名
    await closeExtraPages();
    clearLoginScreenCache(hob.runtime, "hob");
    await page.goto("http://rp-oauth.example.test/login", { waitUntil: "load" });
    const f6 = page.frames().find((f) => f.url().includes("idp-oauth.example.org/gsi/button"))!;
    const [popWrongAcct] = await Promise.all([ctx.waitForEvent("page"), f6.locator("#gsi-signin-pw").evaluate(el => (el as HTMLElement).click())]);
    await popWrongAcct.waitForLoadState("load");
    await login({ site: "idp-oauth.example.org" });
    await popWrongAcct.locator('input[name="email"]').fill("mallory@example.test");
    const { approval: wrongAcctAns, event: wrongAcctEv } = await approve({ key: "B" });
    expect(wrongAcctAns.login?.fillLogin?.state).toBe("failed");
    expect(wrongAcctAns.login?.flow?.reason).toBe("account_mismatch");
    expect(wrongAcctEv).not.toContain("mallory@example.test");
    await popWrongAcct.close();

    // 2j. 连续后步中途原页（RP）关闭：第 1 步用户名提交后原页消失，第 2 步密码前必须拦截且不填密码！
    await closeExtraPages();
    clearLoginScreenCache(hob.runtime, "hob");
    const tempRpMid = await ctx.newPage();
    await tempRpMid.goto("http://rp-oauth.example.test/login", { waitUntil: "load" });
    await page.goto("about:blank");
    const f7 = tempRpMid.frames().find((f) => f.url().includes("idp-oauth.example.org/gsi/button"))!;
    const [popMidClose] = await Promise.all([ctx.waitForEvent("page"), f7.locator("#gsi-signin-pw").evaluate(el => (el as HTMLElement).click())]);
    await popMidClose.waitForLoadState("load");
    await login({ site: "idp-oauth.example.org" });
    expect(pending().length).toBeGreaterThan(0);
    // 弹窗提交第 1 步后、密码页返回前立刻关闭原 RP 页，确定性模拟分步推进中途失去 opener 关联
    onStep1Post = async () => {
      if (!tempRpMid.isClosed()) await tempRpMid.close();
    };
    const { approval: midCloseAns } = await approve({ key: "B" });
    expect(midCloseAns.login?.flow?.reason).toBe("target_changed");
    expect(popMidClose.url()).toContain("/signin/step1");
    expect(await popMidClose.locator('input[name="password"]').inputValue()).toBe("");
    await popMidClose.close();

    // 2k. 跨屏保护：不存在或不属于当前助手的屏幕拒绝执行，绝不回落主屏偷读密
    await closeExtraPages();
    clearLoginScreenCache(hob.runtime, "hob");
    await page.goto("http://idp-oauth.example.org/signin?mode=pw", { waitUntil: "load" });
    const secBeforeCrossScreen = fixtureCalls().filter((n) => n === "credentials_secret").length;
    await expect(fillCandidate(
      hob.runtime,
      "hob",
      {
        provider: "bw",
        providerName: "模拟Bitwarden",
        id: "bw-idp-oauth",
        name: "IdP OAuth Account",
        username: "oauth-user@example.test",
        uris: ["https://idp-oauth.example.org/"],
      },
      "idp-oauth.example.org",
      page.url(),
      {
        screenId: "ep-other-assistant-screen",
        authorization: { autoSubmit: true, allowTotp: false, allowPassword: true },
      },
    )).rejects.toThrow("不存在或不属于当前助手");
    expect(fixtureCalls().filter((n) => n === "credentials_secret").length).toBe(secBeforeCrossScreen);

    expectNoSecrets(["mallory@example.test"]);
  }, 90_000);

  // ========================================================================
  // 问题 2：Bitwarden 原生通行密钥兼容（UUID / b64. / base64url / 去重 / 原 ID 回写计数 / 零泄露）
  // ========================================================================
  it("问题 2：单顶层 IdP 页出示 Bitwarden 原生 UUID、b64. 前缀与无填充 base64url 通行密钥，真 Chrome 验签并按原 ID 更新计数不重复写入", async () => {
    await closeExtraPages();
    clearLoginScreenCache(hob.runtime, "hob");

    // 3a. 原生 UUID credentialId + base64url 私钥（含 -/_）+ base64url userHandle（含 -/_ 无填充）
    await page.goto("http://idp-passkey.example.org/login", { waitUntil: "load" });
    await login({ site: "idp-passkey.example.org", account: "alice@example.test", action: "passkey" });
    const { approval: uuidAns } = await approve({ key: "B", candidateId: "bw:bw-pk-uuid" });
    expect(uuidAns.login?.fillLogin?.state).toBe("filled");
    expect(passkeySessions(hob.runtime)).toHaveLength(1);
    await Promise.all([page.waitForURL("http://idp-passkey.example.org/done*"), page.locator("#pk-btn").click()]);
    await waitFor(() => passkeySessions(hob.runtime).length === 0, 10_000);
    expect(hits.at(-1)?.verified).toBe(true);
    expect(await page.locator("body").innerText()).toContain("alice@example.test");

    // 核对模拟 Bitwarden 保管库：原 UUID credentialId、原 base64url keyValue/userHandle 与元数据完整保留，仅 counter 7 -> 8，零重复！
    const uuidItem = readVault().items.find((i) => i.id === "bw-pk-uuid")!;
    expect(uuidItem.login.fido2Credentials).toHaveLength(1);
    expect(uuidItem.login.fido2Credentials[0]).toEqual({
      credentialId: UUID_CRED_ID,
      keyType: "public-key",
      keyAlgorithm: "ECDSA",
      keyCurve: "P-256",
      keyValue: uuidKey.keyValueB64Url,
      rpId: "idp-passkey.example.org",
      userHandle: UH_B64URL,
      userName: "alice@example.test",
      rpName: "IdP Passkey",
      userDisplayName: "Alice",
      counter: "8",
      discoverable: "true",
      creationDate: "2026-10-15T12:00:00.000Z",
    });

    // 3b. b64. 前缀非 UUID credentialId + 空 userHandle + discoverable=true
    clearLoginScreenCache(hob.runtime, "hob");
    await page.goto("http://idp-passkey.example.org/login", { waitUntil: "load" });
    await login({ site: "idp-passkey.example.org", account: "b64user@example.test", action: "passkey" });
    const { approval: b64Ans } = await approve({ key: "B", candidateId: "bw:bw-pk-b64prefix" });
    expect(b64Ans.login?.fillLogin?.state).toBe("filled");
    await Promise.all([page.waitForURL("http://idp-passkey.example.org/done*"), page.locator("#pk-btn").click()]);
    await waitFor(() => passkeySessions(hob.runtime).length === 0, 10_000);
    expect(hits.at(-1)?.verified).toBe(true);
    const b64Item = readVault().items.find((i) => i.id === "bw-pk-b64prefix")!;
    expect(b64Item.login.fido2Credentials).toHaveLength(1);
    expect(b64Item.login.fido2Credentials[0]).toMatchObject({
      credentialId: B64_PREFIX_CRED_ID,
      keyValue: b64PrefixKey.keyValueB64Url,
      userHandle: "",
      counter: "3",
      discoverable: "true",
    });

    // 3c. 无填充 base64url credentialId + 大写带点 rpId + 同原始 ID 双编码并存（去重不让 Chrome 报错）+ 不可发现钥匙
    clearLoginScreenCache(hob.runtime, "hob");
    await page.goto("http://idp-passkey.example.org/login", { waitUntil: "load" });
    await login({ site: "idp-passkey.example.org", account: "nonres@example.test", action: "passkey" });
    const { approval: dupAns } = await approve({ key: "B", candidateId: "bw:bw-pk-unpadded-and-dup" });
    expect(dupAns.login?.fillLogin?.state).toBe("filled");
    await Promise.all([page.waitForURL("http://idp-passkey.example.org/done*"), page.locator("#pk-btn").click()]);
    await waitFor(() => passkeySessions(hob.runtime).length === 0, 10_000);
    expect(hits.at(-1)?.verified).toBe(true);
    const dupItem = readVault().items.find((i) => i.id === "bw-pk-unpadded-and-dup")!;
    expect(dupItem.login.fido2Credentials).toHaveLength(2);
    expect(dupItem.login.fido2Credentials[0]).toMatchObject({ credentialId: UNPADDED_CRED_ID, counter: "5" });

    // 3d. 格式损坏 / 非 P-256 / 超长 userHandle 通行密钥：给出清晰无敏感值的报错，不泄露私钥或凭据内容
    clearLoginScreenCache(hob.runtime, "hob");
    await page.goto("http://idp-passkey.example.org/login", { waitUntil: "load" });
    await login({ site: "idp-passkey.example.org", account: "broken@example.test", action: "passkey" });
    const { approval: brokenAns, event: brokenEv } = await approve({ key: "B", candidateId: "bw:bw-pk-broken" });
    expect(brokenAns.login?.fillLogin?.state).toBe("failed");
    expect(passkeySessions(hob.runtime)).toHaveLength(0);
    expect(brokenEv).not.toContain("b64.#$%&");
    expect(brokenEv).not.toContain("Invalid parameters");

    // 3e. 重复注册保护 & 并发删除防插脏条目：
    // 若结算 created 时库里已存在同原始字节的 UUID 凭据，应复用原 UUID 合并而不追加重复项
    const settledCreated = await settlePasskeyOutcome(
      hob.runtime,
      "hob",
      {
        provider: "bw",
        providerName: "模拟Bitwarden",
        id: "bw-pk-uuid",
        name: "Bitwarden Native UUID Passkey",
        username: "alice@example.test",
        uris: ["https://idp-passkey.example.org/"],
      },
      "idp-passkey.example.org",
      {
        kind: "created",
        credential: {
          credentialId: UUID_RAW_BYTES.toString("base64"),
          rpId: "idp-passkey.example.org",
          privateKey: uuidKey.pkcs8Der.toString("base64"),
          userHandle: UH_B64URL_BYTES.toString("base64"),
          signCount: 9,
          isResidentCredential: true,
          userName: "alice@example.test",
        },
      },
      "register",
    );
    expect(settledCreated.flow.phase).toBe("completed");
    const afterDupReg = readVault().items.find((i) => i.id === "bw-pk-uuid")!;
    expect(afterDupReg.login.fido2Credentials).toHaveLength(1);
    expect(afterDupReg.login.fido2Credentials[0].credentialId).toBe(UUID_CRED_ID);

    // 若出示断言结算时原条目已在库中被删除，不应把 CDP 的 base64 ID 凭空插回原库
    const curVault = readVault();
    curVault.items.find((i) => i.id === "bw-pk-b64prefix")!.login.fido2Credentials = [];
    writeVault(curVault);
    const settledMissing = await settlePasskeyOutcome(
      hob.runtime,
      "hob",
      {
        provider: "bw",
        providerName: "模拟Bitwarden",
        id: "bw-pk-b64prefix",
        name: "Bitwarden b64. Prefix Passkey",
        username: "b64user@example.test",
        uris: ["https://idp-passkey.example.org/"],
      },
      "idp-passkey.example.org",
      {
        kind: "asserted",
        credential: {
          credentialId: B64_PREFIX_RAW_BYTES.toString("base64"),
          rpId: "idp-passkey.example.org",
          privateKey: b64PrefixKey.pkcs8Der.toString("base64"),
          userHandle: "",
          signCount: 10,
          isResidentCredential: true,
        },
        check: { phase: "submitted", reason: "passkey_asserted", host: "idp-passkey.example.org", pageUrl: "http://idp-passkey.example.org/done" },
      },
      "present",
    );
    expect(settledMissing.result).toContain("计数没存回");
    expect(settledMissing.result).toContain("未写入重复记录");
    expect(readVault().items.find((i) => i.id === "bw-pk-b64prefix")!.login.fido2Credentials).toHaveLength(0);

    // 3f. 真 Chrome 挂载后、结算前库中同 UUID 条目被换站且轮换私钥：网站仍正常完成验签登录，但计数回写必须安全跳过且不覆盖新条目元数据
    clearLoginScreenCache(hob.runtime, "hob");
    await page.goto("http://idp-passkey.example.org/login", { waitUntil: "load" });
    await login({ site: "idp-passkey.example.org", account: "alice@example.test", action: "passkey" });
    const { approval: midMutAns } = await approve({ key: "B", candidateId: "bw:bw-pk-uuid" });
    expect(midMutAns.login?.fillLogin?.state).toBe("filled");
    expect(passkeySessions(hob.runtime)).toHaveLength(1);
    const rotatedKeyB64Url = generateKeyPairSync("ec", { namedCurve: "P-256" })
      .privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url");
    secrets.push(rotatedKeyB64Url);
    const mutVault = readVault();
    const mutItem = mutVault.items.find((i) => i.id === "bw-pk-uuid")!;
    mutItem.name = "Mutated Other Bank";
    mutItem.login.uris = [{ uri: "https://mutated-bank.example.net/" }];
    mutItem.login.fido2Credentials[0].keyValue = rotatedKeyB64Url;
    const counterBeforeMut = mutItem.login.fido2Credentials[0].counter;
    writeVault(mutVault);
    const savesBeforeMut = fixtureCalls().filter((n) => n === "credentials_save").length;
    await Promise.all([page.waitForURL("http://idp-passkey.example.org/done*"), page.locator("#pk-btn").click()]);
    await waitFor(() => passkeySessions(hob.runtime).length === 0, 10_000);
    expect(hits.at(-1)?.verified).toBe(true);
    await waitFor(() => Boolean(hob.runtime.store.approval(midMutAns.id)?.login?.fillLogin?.result?.includes("计数没存回")), 5_000);
    const finalMutApproval = hob.runtime.store.approval(midMutAns.id)!;
    expect(finalMutApproval.login?.flow).toMatchObject({ phase: "submitted", reason: "passkey_save_failed" });
    expect(fixtureCalls().filter((n) => n === "credentials_save").length).toBe(savesBeforeMut);
    const persistedAfterMut = readVault().items.find((i) => i.id === "bw-pk-uuid")!;
    expect(persistedAfterMut.name).toBe("Mutated Other Bank");
    expect(persistedAfterMut.login.uris).toEqual([{ uri: "https://mutated-bank.example.net/" }]);
    expect(persistedAfterMut.login.fido2Credentials).toHaveLength(1);
    expect(persistedAfterMut.login.fido2Credentials[0]).toMatchObject({
      credentialId: UUID_CRED_ID,
      keyValue: rotatedKeyB64Url,
      counter: counterBeforeMut,
    });

    expectNoSecrets(["b64.#$%&", rotatedKeyB64Url]);
  }, 90_000);
});
