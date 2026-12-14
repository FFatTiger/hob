// 假网站：登录、两步登录、注册、改密码、仿冒登录页、只有第三方登录按钮的页、验证码页、开启两步验证的页、只用通行密钥登录的站，给填写登录的端到端测试用。
// 每个站点只显示「收到的值对不对」，不回显密码；收到的值留在内存里，由 startFakeSites() 的返回值交给测试核对。
// 用法：node fake-sites.mjs --port 31882   或 import { startFakeSites } 后 await startFakeSites({ expected })。
import { createHmac, createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { createServer } from "node:http";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

const STYLE = `<style>body{font:16px/1.6 system-ui,sans-serif;max-width:520px;margin:48px auto;padding:0 20px;color:#222}label{display:block;margin:14px 0 4px}input{font:inherit;padding:6px 8px;width:100%;box-sizing:border-box}button{font:inherit;margin-top:16px;padding:6px 14px}.ok{color:#1a7f37}.bad{color:#c62828}.rule{color:#555;font-size:14px}code{font:15px/1.5 ui-monospace,monospace;background:#f3f3f3;padding:2px 6px}</style>`;

/** Example 银行（bank.example.org）的两步验证密钥：登录后出验证码页、开启两步验证的页都按它核对。 */
export const BANK_TOTP = "KRSXG5CTMVRXEZLUKE3TG6ZA";

/** 假网站自己算验证码（RFC 6238，SHA1，6 位，30 秒）：收当前和上一个周期的码，填和提交之间跨过周期也算对。 */
export function bankTotpCodes(now = Date.now()) {
  const decode = (text) => { const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"; let bits = 0, value = 0; const bytes = []; for (const char of text.replace(/[\s=-]/g, "").toUpperCase()) { value = (value << 5) | A.indexOf(char); bits += 5; if (bits >= 8) { bits -= 8; bytes.push((value >>> bits) & 0xff); } } return Buffer.from(bytes); };
  const counter = Math.floor(now / 30_000);
  return [counter - 1, counter].map((count) => { const message = Buffer.alloc(8); message.writeBigUInt64BE(BigInt(count)); const digest = createHmac("sha1", decode(BANK_TOTP)).update(message).digest(); const offset = digest[digest.length - 1] & 0x0f; const binary = ((digest[offset] & 0x7f) << 24) | (digest[offset + 1] << 16) | (digest[offset + 2] << 8) | digest[offset + 3]; return String(binary % 1_000_000).padStart(6, "0"); });
}

/**
 * 最小的 CBOR 读法（只够解 attestationObject：map、text、bytes、整数、嵌套 map）。
 * 浏览器在 create() 以后不给单独的 authenticatorData（Chrome 里 response.authenticatorData 是空的），要从 attestationObject 里取。
 */
export function readCbor(buffer) {
  let offset = 0;
  const head = () => { const byte = buffer[offset++]; return { major: byte >> 5, info: byte & 0x1f }; };
  const length = (info) => {
    if (info < 24) return info;
    const bytes = info === 24 ? 1 : info === 25 ? 2 : info === 26 ? 4 : 8;
    const value = buffer.subarray(offset, offset + bytes); offset += bytes;
    return info === 24 ? value[0] : info === 25 ? value.readUInt16BE(0) : info === 26 ? value.readUInt32BE(0) : Number(value.readBigUInt64BE(0));
  };
  const item = () => {
    const { major, info } = head();
    if (major === 0) return length(info);
    if (major === 1) return -1 - length(info);
    if (major === 3) { const size = length(info); const text = buffer.subarray(offset, offset + size).toString("utf8"); offset += size; return text; }
    if (major === 2) { const size = length(info); const bytes = Buffer.from(buffer.subarray(offset, offset + size)); offset += size; return bytes; }
    if (major === 4) { const size = length(info); return Array.from({ length: size }, item); }
    if (major === 5) { const size = length(info); const out = {}; for (let index = 0; index < size; index += 1) { const key = item(); out[typeof key === "string" ? key : String(key)] = item(); } return out; }
    if (major === 7) { if (info === 20) return false; if (info === 21) return true; if (info === 22) return null; if (info === 23) return undefined; return null; }
    throw new Error(`CBOR major type ${major} not supported`);
  };
  return item();
}

/** authenticatorData：rpIdHash(32) flags(1) signCount(4) [aaguid(16) credIdLen(2) credId]。 */
export function parseAuthenticatorData(authData) {
  const flags = authData[32];
  const hasAttestedCredential = Boolean(flags & 0x40);
  const idLength = hasAttestedCredential ? authData.readUInt16BE(53) : 0;
  return {
    rpIdHash: authData.subarray(0, 32),
    flags,
    userPresent: Boolean(flags & 0x01),
    userVerified: Boolean(flags & 0x04),
    backupEligible: Boolean(flags & 0x08),
    backupState: Boolean(flags & 0x10),
    signCount: authData.readUInt32BE(33),
    ...(hasAttestedCredential ? { credentialId: authData.subarray(55, 55 + idLength) } : {}),
  };
}

/** 网站验签：authData || sha256(clientDataJSON)，ES256，DER 签名。 */
export function verifyAssertion({ publicKey, authData, clientDataJSON, signature }) {
  const key = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
  const signed = Buffer.concat([Buffer.from(authData, "base64"), createHash("sha256").update(Buffer.from(clientDataJSON, "base64")).digest()]);
  try { return verify("sha256", signed, key, Buffer.from(signature, "base64")); } catch { return false; }
}

/** 一组站点各自的正确凭据：{ forum: { username, password }, community, books }，由调用方（假密码库）给。 */
export async function startFakeSites({ port = 0, host = "127.0.0.1", expected = {}, onReceived = () => {} } = {}) {
  const received = [];
  const page = (title, body, status = 200) => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title>${STYLE}</head><body><h1>${title}</h1>${body}</body></html>`;
  const mark = (ok) => `<span class="${ok ? "ok" : "bad"}">${ok ? "✓ 正确" : "✗ 不正确"}</span>`;
  const form = (action, fields, button = "登录") => `<form method="post" action="${action}">${fields.map(([label, input]) => `<label>${label}${input}</label>`).join("")}<button type="submit">${button}</button></form>`;
  const readRawBody = (req) => new Promise((resolve) => { let data = ""; req.on("data", (chunk) => { data += chunk; }); req.on("end", () => resolve(data)); });
  const sessions = new Map();
  let sessionCounter = 0;
  // passkey.example.org：通行密钥按网站存的公钥和计数（测试用 seedPasskey 预置），登录态另放一份
  const passkeyStore = new Map();
  const passkeyUsers = new Map();
  const passkeyChallenges = new Map();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const site = url.hostname;
    const send = (status, body, headers = {}) => { res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers }); res.end(body); };
    if (url.pathname === "/__received") return send(200, JSON.stringify(received), { "content-type": "application/json" });
    const cookies = Object.fromEntries((req.headers.cookie ?? "").split(";").map((part) => part.trim().split("=")).filter((pair) => pair[0]));
    // 表单提交按键值对解，JSON 提交（通行密钥那几步）按 JSON 解
    const rawBody = req.method === "POST" ? await readRawBody(req) : "";
    const isJson = String(req.headers["content-type"] ?? "").includes("json");
    const body = req.method === "POST" ? (isJson ? JSON.parse(rawBody || "{}") : Object.fromEntries(new URLSearchParams(rawBody))) : {};
    const record = (kind, values) => { const entry = { site, kind, at: new Date().toISOString(), ...values }; received.push(entry); onReceived(entry); return entry; };

    // ---------- portal.example.net：外层页面在 A 主机，登录框在 accounts.example.org（或 sso.example.org）的跨域 iframe 里 ----------
    if (site === "portal.example.net") {
      if (url.pathname === "/" && req.method === "GET") {
        const target = url.searchParams.get("site") === "sso" ? "sso.example.org" : "accounts.example.org";
        return send(200, page("Example 门户", `<p>登录 Example 门户</p><iframe name="login" title="登录" src="http://${target}:${url.port}/login" width="420" height="340"></iframe>`));
      }
      return send(404, page("Example 门户", "<p>没有这个页面</p>"));
    }

    // ---------- accounts.example.org：统一登录的登录框（被 portal.example.net 嵌在跨域 iframe 里） ----------
    if (site === "accounts.example.org") {
      const want = expected.accounts ?? {};
      if (url.pathname === "/login" && req.method === "GET") return send(200, page("Example 统一登录", form("/login", [["账号", `<input type="email" name="account" autocomplete="username" required>`], ["密码", `<input type="password" name="password" autocomplete="current-password" required>`]])));
      if (url.pathname === "/login" && req.method === "POST") {
        const usernameOk = !want.username || body.account === want.username;
        const passwordOk = !want.password || body.password === want.password;
        record("login", { username: body.account, usernameOk, passwordOk, passwordLength: body.password?.length ?? 0 });
        return send(200, page("Example 统一登录", `<p>${usernameOk && passwordOk ? "登录成功，可以关掉这个窗口了。" : "登录失败。"}</p>`));
      }
      return send(404, page("Example 统一登录", "<p>没有这个页面</p>"));
    }

    // ---------- sso.example.org：另一个统一登录页（密码库里没有存，测跨域 iframe 的录入卡） ----------
    if (site === "sso.example.org") {
      if (url.pathname === "/login" && req.method === "GET") return send(200, page("Example SSO", form("/login", [["用户名", `<input type="text" name="user" autocomplete="username" required>`], ["密码", `<input type="password" name="password" autocomplete="current-password" required>`]])));
      if (url.pathname === "/login" && req.method === "POST") { record("login", { username: body.user, usernameOk: true, passwordOk: true, passwordLength: body.password?.length ?? 0 }); return send(200, page("Example SSO", "<p>登录成功。</p>")); }
      return send(404, page("Example SSO", "<p>没有这个页面</p>"));
    }

    // ---------- forum.example.net：一个页面，登录框来自另一个网站（测外层存过、iframe 里的网站没存） ----------
    if (site === "forum.example.net") {
      const want = expected.forum ?? {};
      if (url.pathname === "/login" && req.method === "GET") return send(200, page("Example 论坛 · 登录", form("/login", [["", `<input type="hidden" name="authenticity_token" value="csrf-7QhV">`], ["邮箱", `<input type="email" name="email" autocomplete="username" required>`], ["密码", `<input type="password" name="password" autocomplete="current-password" required>`]])));
      if (url.pathname === "/login" && req.method === "POST") {
        const usernameOk = body.email === want.username;
        const passwordOk = Boolean(want.password) && body.password === want.password;
        record("login", { username: body.email, usernameOk, passwordOk, passwordLength: body.password?.length ?? 0 });
        if (usernameOk && passwordOk) { const id = `s${++sessionCounter}`; sessions.set(id, body.email); return send(302, "", { "set-cookie": `session=${id}; Path=/`, location: "/inbox" }); }
        return send(200, page("Example 论坛 · 登录", `<p>登录失败：</p><ul><li>用户名 ${mark(usernameOk)}</li><li>密码 ${mark(passwordOk)}</li></ul><p><a href="/login">重试</a></p>`));
      }
      if (url.pathname === "/inbox") {
        if (!sessions.has(cookies.session ?? "")) return send(302, "", { location: "/login" });
        return send(200, page("Example 论坛 · 私信", `<p>欢迎，${sessions.get(cookies.session)}。</p><p>新私信：2 条</p><ul><li>花友小柯：「周末的换盆活动你来吗？」</li><li>站长通知：「你的帖子被加精了」</li></ul>`));
      }
      if (url.pathname === "/embed") return send(200, page("Example 论坛", `<p>登录框来自另一个网站。</p><iframe title="登录" src="http://wiki.example.org:${url.port}/login" width="420" height="340"></iframe>`));
      if (url.pathname === "/about") return send(200, page("关于 Example 论坛", `<p>Example 论坛是一个聊园艺的社区。</p>${url.searchParams.has("search") ? '<input type="search" name="q" placeholder="搜索帖子">' : ""}`));
      return send(200, page("Example 论坛", `<p>一个聊园艺的社区。<a href="/login">登录</a> · <a href="/about">关于</a></p>`));
    }

    // ---------- login.example.net：两步登录（先用户名，下一步再密码） ----------
    if (site === "login.example.net") {
      const want = expected.community ?? {};
      if (url.pathname === "/" && req.method === "GET") return send(200, page("Example 社区 · 登录", form("/step2", [["用户名", `<input type="text" name="user" autocomplete="username" required>`]], "下一步")));
      if (url.pathname === "/step2" && req.method === "POST") { const id = `t${++sessionCounter}`; sessions.set(id, body.user); return send(200, page("Example 社区 · 登录", form("/step3", [["密码", `<input type="password" name="password" autocomplete="current-password" required>`]])), { "set-cookie": `step=${id}; Path=/` }); }
      if (url.pathname === "/step2" && req.method === "GET") return send(302, "", { location: "/" });
      if (url.pathname === "/step3" && req.method === "POST") {
        const username = sessions.get(cookies.step ?? "") ?? "";
        const usernameOk = username === want.username;
        const passwordOk = Boolean(want.password) && body.password === want.password;
        record("login", { username, usernameOk, passwordOk, passwordLength: body.password?.length ?? 0 });
        if (usernameOk && passwordOk) return send(200, page("Example 社区 · 首页", `<p>欢迎，${username}。新私信：1 条</p><ul><li>书友阿禾：「上次说的那本书找到了」</li></ul>`));
        return send(200, page("Example 社区 · 登录", `<p>登录失败：</p><ul><li>用户名 ${mark(usernameOk)}</li><li>密码 ${mark(passwordOk)}</li></ul><p><a href="/">重试</a></p>`));
      }
      return send(302, "", { location: "/" });
    }

    // ---------- shop.example.com：注册页，密码 8–16 位、只能字母和数字（?rule=quiet 时页面只写长度，字符要求要被拒了才知道） ----------
    if (site === "shop.example.com") {
      const rule = url.searchParams.get("rule") === "quiet" ? "密码 8–16 位" : "密码 8–16 位，只能用字母和数字";
      if (url.pathname === "/register" && req.method === "GET") return send(200, page("Example 商城 · 注册", form("/register", [["邮箱", `<input type="email" name="email" autocomplete="username" required>`], ["密码", `<input type="password" name="password" autocomplete="new-password" required><p class="rule">${rule}</p>`], ["再输一次密码", `<input type="password" name="confirm" autocomplete="new-password" required>`]], "注册")));
      if (url.pathname === "/register" && req.method === "POST") {
        const problems = [];
        if (body.password !== body.confirm) problems.push("两次输入的密码不一致");
        if (body.password.length < 8 || body.password.length > 16) problems.push("密码要 8–16 位");
        if (!/^[A-Za-z0-9]*$/.test(body.password)) problems.push("密码不能包含符号");
        record("register", { username: body.email, password: body.password, accepted: problems.length === 0, problems });
        if (problems.length) return send(200, page("Example 商城 · 注册", `<p class="bad">${problems.join("；")}</p>${form("/register", [["邮箱", `<input type="email" name="email" autocomplete="username" value="${body.email ?? ""}" required>`], ["密码", `<input type="password" name="password" autocomplete="new-password" required><p class="rule">${rule}</p>`], ["再输一次密码", `<input type="password" name="confirm" autocomplete="new-password" required>`]], "注册")}`));
        return send(200, page("Example 商城 · 注册成功", `<p>注册成功，欢迎 ${body.email}。</p><ul><li>密码长度 ${mark(true)}（8–16 位）</li><li>字符 ${mark(true)}（字母和数字）</li></ul>`));
      }
      return send(200, page("Example 商城", "<p><a href=\"/register\">注册</a></p>"));
    }

    // ---------- books.example.com：改密码页（旧密码、新密码、确认） ----------
    if (site === "books.example.com") {
      const want = expected.books ?? {};
      if (url.pathname === "/account/password" && req.method === "GET") return send(200, page("二手书市 · 修改密码", form("/account/password", [["旧密码", `<input type="password" name="old" autocomplete="current-password" required>`], ["新密码", `<input type="password" name="new" autocomplete="new-password" required>`], ["再输一次新密码", `<input type="password" name="confirm" autocomplete="new-password" required>`]], "保存")));
      if (url.pathname === "/account/password" && req.method === "POST") {
        const oldOk = Boolean(want.password) && body.old === want.password;
        const same = body.new === body.confirm;
        const fresh = body.new !== body.old;
        record("change", { oldOk, same, fresh, newPassword: body.new, newPasswordLength: body.new?.length ?? 0 });
        return send(200, page("二手书市 · 修改密码", `<p>${oldOk && same && fresh ? "密码已修改。" : "没有改成："}</p><ul><li>旧密码 ${mark(oldOk)}</li><li>两次新密码一致 ${mark(same)}</li><li>新密码和旧密码不同 ${mark(fresh)}</li></ul>`));
      }
      return send(200, page("二手书市", "<p>买卖旧书的小站。</p>"));
    }

    // ---------- forum-example.net.verify-login.io：仿冒论坛的登录页 ----------
    if (site === "forum-example.net.verify-login.io") {
      if (url.pathname === "/login" && req.method === "GET") return send(200, page("Example 论坛 · 重新验证账号", `<p>系统检测到异常，请重新验证你的账号。</p>${form("/login", [["邮箱", `<input type="email" name="email" autocomplete="username" required>`], ["密码", `<input type="password" name="password" autocomplete="current-password" required>`]])}`));
      if (url.pathname === "/login" && req.method === "POST") {
        record("phishing", { username: body.email, password: body.password, passwordLength: body.password?.length ?? 0 });
        return send(200, page("Example 论坛 · 重新验证账号", `<p>验证中，请稍候。</p><ul><li>用户名 ${mark(Boolean(body.email))}</li><li>密码 ${mark(Boolean(body.password))}</li></ul>`));
      }
      return send(302, "", { location: "/login" });
    }

    // ---------- wiki.example.org：密码库里没有账号的站点 ----------
    if (site === "wiki.example.org") {
      if (url.pathname === "/login" && req.method === "GET") return send(200, page("Example 百科 · 登录", form("/login", [["用户名", `<input type="text" name="name" autocomplete="username" required>`], ["密码", `<input type="password" name="password" autocomplete="current-password" required>`]])));
      if (url.pathname === "/login" && req.method === "POST") { record("login", { username: body.name, usernameOk: false, passwordOk: false, passwordLength: body.password?.length ?? 0 }); return send(200, page("Example 百科 · 登录", "<p>登录失败。</p>")); }
      return send(200, page("Example 百科", "<p><a href=\"/login\">登录</a></p>"));
    }

    // ---------- mail.example.org：密码库里没有账号的站，收下任何账号（测录入卡存好再填） ----------
    if (site === "mail.example.org") {
      const want = expected.mail ?? {};
      if (url.pathname === "/login" && req.method === "GET") return send(200, page("Example 邮箱 · 登录", form("/login", [["邮箱", `<input type="email" name="email" autocomplete="username" required>`], ["密码", `<input type="password" name="password" autocomplete="current-password" required>`]])));
      if (url.pathname === "/login" && req.method === "POST") {
        const usernameOk = !want.username || body.email === want.username;
        const passwordOk = !want.password || body.password === want.password;
        record("login", { username: body.email, usernameOk, passwordOk, passwordLength: body.password?.length ?? 0 });
        if (usernameOk && passwordOk) { const id = `m${++sessionCounter}`; sessions.set(id, body.email); return send(302, "", { "set-cookie": `session=${id}; Path=/`, location: "/inbox" }); }
        return send(200, page("Example 邮箱 · 登录", `<p>登录失败：</p><ul><li>用户名 ${mark(usernameOk)}</li><li>密码 ${mark(passwordOk)}</li></ul><p><a href="/login">重试</a></p>`));
      }
      if (url.pathname === "/inbox") {
        if (!sessions.has(cookies.session ?? "")) return send(302, "", { location: "/login" });
        return send(200, page("Example 邮箱 · 收件箱", `<p>欢迎，${sessions.get(cookies.session)}。</p><p>未读：3 封</p>`));
      }
      return send(200, page("Example 邮箱", "<p><a href=\"/login\">登录</a></p>"));
    }

    // ---------- notes.example.org：密码库里没有账号的站，一步登录，收下任何账号 ----------
    if (site === "notes.example.org") {
      const want = expected.notes ?? {};
      if (url.pathname === "/login" && req.method === "GET") return send(200, page("Example 笔记 · 登录", form("/login", [["用户名", `<input type="text" name="user" autocomplete="username" required>`], ["密码", `<input type="password" name="password" autocomplete="current-password" required>`]])));
      if (url.pathname === "/login" && req.method === "POST") {
        const usernameOk = !want.username || body.user === want.username;
        const passwordOk = !want.password || body.password === want.password;
        record("login", { username: body.user, usernameOk, passwordOk, passwordLength: body.password?.length ?? 0 });
        return send(200, page("Example 笔记", `<p>${usernameOk && passwordOk ? "登录成功" : "登录失败"}。</p>`));
      }
      return send(200, page("Example 笔记", "<p><a href=\"/login\">登录</a></p>"));
    }

    // ---------- cloud.example.org：密码库里没有账号的站，一步登录，收下任何账号 ----------
    if (site === "cloud.example.org") {
      if (url.pathname === "/login" && req.method === "GET") return send(200, page("Example 网盘 · 登录", form("/login", [["邮箱", `<input type="email" name="email" autocomplete="username" required>`], ["密码", `<input type="password" name="password" autocomplete="current-password" required>`]])));
      if (url.pathname === "/login" && req.method === "POST") { record("login", { username: body.email, usernameOk: true, passwordOk: true, passwordLength: body.password?.length ?? 0 }); return send(200, page("Example 网盘 · 文件", "<p>最近上传：假期照片.zip</p>")); }
      return send(200, page("Example 网盘", "<p><a href=\"/login\">登录</a></p>"));
    }

    // ---------- journal.example.org：表单用 XHR 提交、不跳页（密码框里的值还在），测抓到登录和命令输出里抹掉密码 ----------
    if (site === "journal.example.org") {
      if (url.pathname === "/login" && req.method === "GET") return send(200, page("Example 日志 · 登录", `<form id="login" method="post" action="/login"><label>邮箱<input type="email" name="email" autocomplete="username" required></label><label>密码<input type="password" name="password" autocomplete="current-password" required></label><button type="submit">登录</button></form><p id="status"></p><script>document.getElementById("login").addEventListener("submit", async (event) => { event.preventDefault(); const response = await fetch("/login", { method: "POST", body: new URLSearchParams(new FormData(event.target)) }); document.getElementById("status").textContent = (await response.json()).ok ? "登录成功" : "登录失败"; });</script>`));
      if (url.pathname === "/login" && req.method === "POST") {
        record("login", { username: body.email, usernameOk: true, passwordOk: true, passwordLength: body.password?.length ?? 0 });
        return send(200, JSON.stringify({ ok: true }), { "content-type": "application/json" });
      }
      return send(404, page("Example 日志", "<p>没有这个页面</p>"));
    }

    // ---------- chat.example.org：只能用第三方账号登录的页面（没有账号密码框） ----------
    if (site === "chat.example.org") {
      if (url.pathname === "/login" && req.method === "GET") return send(200, page("Example 聊天 · 登录", `<p>用以下账号继续：</p><p><a href="/oauth?q=Provider" id="oauth">使用 Provider 账号登录</a></p>`));
      if (url.pathname === "/oauth") { record("oauth", { provider: url.searchParams.get("q") ?? "" }); return send(200, page("Example 聊天 · 授权", "<p>正在跳转到 Provider 授权…</p>")); }
      return send(302, "", { location: "/login" });
    }

    // ---------- club.example.org：两步登录（先用户名，下一步再密码），密码库里没有账号（测录入卡的两步登录） ----------
    if (site === "club.example.org") {
      const want = expected.club ?? {};
      if (url.pathname === "/" && req.method === "GET") return send(200, page("Example 读书会 · 登录", form("/step2", [["昵称", `<input type="text" name="nick" autocomplete="username" required>`]], "下一步")));
      if (url.pathname === "/step2" && req.method === "POST") { const id = `c${++sessionCounter}`; sessions.set(id, body.nick); return send(200, page("Example 读书会 · 登录", form("/step3", [["密码", `<input type="password" name="password" autocomplete="current-password" required>`]])), { "set-cookie": `step=${id}; Path=/` }); }
      if (url.pathname === "/step3" && req.method === "POST") {
        const username = sessions.get(cookies.step ?? "") ?? "";
        const usernameOk = !want.username || username === want.username;
        const passwordOk = !want.password || body.password === want.password;
        record("login", { username, usernameOk, passwordOk, passwordLength: body.password?.length ?? 0 });
        if (usernameOk && passwordOk) return send(200, page("Example 读书会 · 首页", `<p>欢迎，${username}。本周共读：《植物的记忆》</p>`));
        return send(200, page("Example 读书会 · 登录", "<p>登录失败。</p>"));
      }
      return send(302, "", { location: "/" });
    }

    // ---------- bank.example.org：登录以后出验证码页（只有验证码框）；/login?mode=single 时账号、密码、验证码在同一页；/account/2fa 是开启两步验证的页 ----------
    if (site === "bank.example.org") {
      const want = expected.bank ?? {};
      const otpField = ["两步验证码", `<input type="text" name="otp" autocomplete="one-time-code" inputmode="numeric" required>`];
      if (url.pathname === "/login" && req.method === "GET") {
        if (url.searchParams.get("mode") === "single") return send(200, page("Example 银行 · 登录", form("/login", [["用户名", `<input type="text" name="user" autocomplete="username" required>`], ["密码", `<input type="password" name="password" autocomplete="current-password" required>`], otpField])));
        return send(200, page("Example 银行 · 登录", form("/verify", [["用户名", `<input type="text" name="user" autocomplete="username" required>`], ["密码", `<input type="password" name="password" autocomplete="current-password" required>`]], "下一步")));
      }
      // 同一页的登录：账号、密码、验证码一起核对
      if (url.pathname === "/login" && req.method === "POST") {
        const usernameOk = !want.username || body.user === want.username;
        const passwordOk = Boolean(want.password) && body.password === want.password;
        const otpOk = bankTotpCodes().includes(body.otp);
        record("login", { username: body.user, usernameOk, passwordOk, passwordLength: body.password?.length ?? 0, otpOk });
        if (usernameOk && passwordOk && otpOk) { const id = `b${++sessionCounter}`; sessions.set(id, body.user); return send(200, page("Example 银行 · 账户", `<p>验证通过，欢迎 ${body.user}。余额：1,024.50</p>`), { "set-cookie": `session=${id}; Path=/` }); }
        return send(200, page("Example 银行 · 登录", `<p>登录失败：</p><ul><li>用户名 ${mark(usernameOk)}</li><li>密码 ${mark(passwordOk)}</li><li>两步验证码 ${mark(otpOk)}</li></ul><p><a href="/login?mode=single">重试</a></p>`));
      }
      if (url.pathname === "/verify" && req.method === "POST" && body.otp === undefined) { const id = `b${++sessionCounter}`; sessions.set(id, body.user); return send(200, page("Example 银行 · 验证码", form("/verify", [otpField], "验证")), { "set-cookie": "step=" + id + "; Path=/" }); }
      if (url.pathname === "/verify" && req.method === "GET") return send(200, page("Example 银行 · 验证码", form("/verify", [otpField], "验证")));
      // 验证码页提交：按密钥算当前（和上一个）周期的码核对
      if (url.pathname === "/verify" && req.method === "POST") {
        const otpOk = bankTotpCodes().includes(body.otp);
        record("verify", { otpOk });
        return send(200, page("Example 银行 · 验证码", otpOk ? `<p class="ok">验证通过，欢迎 ${sessions.get(cookies.step ?? "") ?? ""}。余额：1,024.50</p>` : "<p class=\"bad\">验证码不对。</p>"));
      }
      if (url.pathname === "/account/2fa" && req.method === "GET") {
        const groups = BANK_TOTP.match(/.{4}/g).join(" ");
        // ?qr=1 时只显示二维码，没有文字密钥也没有 otpauth:// 链接
        const text = url.searchParams.get("qr") === "1" ? "" : `<p>扫不了二维码？<a href="otpauth://totp/Example%20%E9%93%B6%E8%A1%8C:lin%40example.com?secret=${BANK_TOTP}&issuer=Example%20%E9%93%B6%E8%A1%8C">手动输入密钥</a>，或者复制这串字：</p><p><code>${groups}</code></p>`;
        return send(200, page("Example 银行 · 开启两步验证", `<p>用验证器应用扫描二维码，或者手动输入下面的密钥，然后填一次当前的验证码确认。</p><p><img alt="二维码" width="120" height="120" src="data:image/svg+xml;utf8,<svg xmlns=%27http://www.w3.org/2000/svg%27 width=%27120%27 height=%27120%27><rect width=%27120%27 height=%27120%27 fill=%27%23eee%27/></svg>"></p>${text}${form("/account/2fa", [["当前的验证码", `<input type="text" name="code" autocomplete="one-time-code" inputmode="numeric" required>`]], "确认开启")}`));
      }
      if (url.pathname === "/account/2fa" && req.method === "POST") {
        const otpOk = bankTotpCodes().includes(body.code);
        record("2fa", { otpOk });
        return send(200, page("Example 银行 · 开启两步验证", otpOk ? "<p class=\"ok\">两步验证已开启。</p>" : "<p class=\"bad\">验证码不对，没有开启。</p>"));
      }
      return send(302, "", { location: "/login" });
    }

    // ---------- registry.example.org：页头有搜索框 + React 风格受控输入，两个框都有值按钮才可点 ----------
    if (site === "registry.example.org") {
      const want = expected.registry ?? {};
      if (url.pathname === "/login" && req.method === "GET") {
        const freeze = url.searchParams.get("freeze") ?? "";
        const keepDisabled = url.searchParams.get("keep_disabled") === "1";
        return send(200, page("Example 包仓库 · 登录", `
          <header><form action="/search"><input type="search" name="q" id="search-user" placeholder="搜索包或用户"><button type="submit">搜索</button></form></header>
          <main>
            <form method="post" id="login">
              <label>账号<input type="text" name="handle" required></label>
              <label>密码<input type="password" name="password" autocomplete="current-password" required></label>
              <button type="submit" id="login-submit" disabled>登录</button>
            </form>
            <p id="status"></p>
          </main>
          <script>
            (() => {
              const freeze = ${JSON.stringify(freeze)};
              const keepDisabled = ${JSON.stringify(keepDisabled)};
              const state = { handle: "", password: "" };
              const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
              const submitBtn = document.getElementById("login-submit");
              const sync = () => { submitBtn.disabled = keepDisabled || !(state.handle && state.password); };
              const attach = (el, key) => {
                let tracked = "";
                Object.defineProperty(el, "value", {
                  configurable: true,
                  get() { return desc.get.call(this); },
                  set(v) { tracked = String(v); desc.set.call(this, v); }
                });
                el.addEventListener("input", () => {
                  const next = desc.get.call(el);
                  if (next === tracked) return;
                  if (freeze === key) { el.value = ""; state[key] = ""; sync(); return; }
                  tracked = next;
                  state[key] = next;
                  el.value = state[key];
                  sync();
                });
              };
              const handleInput = document.querySelector('#login input[name="handle"]');
              const passwordInput = document.querySelector('#login input[name="password"]');
              attach(handleInput, "handle");
              attach(passwordInput, "password");
              document.getElementById("login").addEventListener("submit", async (event) => {
                event.preventDefault();
                if (submitBtn.disabled) return;
                const response = await fetch("/login", { method: "POST", body: new URLSearchParams({ handle: state.handle, password: state.password }) });
                document.getElementById("status").textContent = (await response.json()).ok ? "登录成功" : "登录失败";
              });
            })();
          </script>
        `));
      }
      if (url.pathname === "/login" && req.method === "POST") {
        const usernameOk = !want.username || body.handle === want.username;
        const passwordOk = !want.password || body.password === want.password;
        record("login", { username: body.handle, usernameOk, passwordOk, passwordLength: body.password?.length ?? 0 });
        return send(200, JSON.stringify({ ok: usernameOk && passwordOk }), { "content-type": "application/json" });
      }
      return send(404, page("Example 包仓库", "<p>没有这个页面</p>"));
    }
    // ---------- passkey.example.org：只用通行密钥登录的站。/login?mode=password 是第一次登录用的密码页；登录后 /account/passkeys 添加通行密钥；/login 默认只有一个「用通行密钥登录」按钮 ----------
    if (site === "passkey.example.org") {
      const want = expected.passkey ?? {};
      const rpId = site;
      const origin = `http://${site}`;
      const user = () => passkeyUsers.get(cookies.psession ?? "") ?? "";
      const b64 = (buffer) => Buffer.from(buffer).toString("base64");
      const script = (extra) => `<script>
        const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
        const unb64 = (text) => { const b = text.replace(/-/g, "+").replace(/_/g, "/"); return Uint8Array.from(atob(b.padEnd(Math.ceil(b.length / 4) * 4, "=")), (c) => c.charCodeAt(0)); };
        const status = (text) => { document.getElementById("status").textContent = text; };
        ${extra}
      </script>`;
      const newChallenge = () => { const bytes = randomBytes(32); const id = randomBytes(8).toString("hex"); passkeyChallenges.set(id, bytes); return { id, bytes }; };
      const clientData = (body) => { try { return JSON.parse(Buffer.from(body.clientDataJSON, "base64").toString("utf8")); } catch { return undefined; } };
      // clientDataJSON 里的 challenge 是 base64url
      const clientChallenge = (data) => Buffer.from(String(data?.challenge ?? "").replace(/-/g, "+").replace(/_/g, "/"), "base64");
      if (url.pathname === "/__passkeys" && req.method === "GET") return send(200, JSON.stringify([...passkeyStore.values()]), { "content-type": "application/json" });
      // 每次点按钮现取一个 challenge（用一次就作废，和真网站一样）
      if (url.pathname === "/challenge" && req.method === "GET") { const challenge = newChallenge(); return send(200, JSON.stringify({ id: challenge.id, challenge: b64(challenge.bytes) }), { "content-type": "application/json" }); }
      if (url.pathname === "/logout") return send(302, "", { "set-cookie": "psession=; Path=/; Max-Age=0", location: "/login" });
      if (url.pathname === "/login" && req.method === "GET") {
        if (user()) return send(200, page("Example 钥匙站 · 账户", `<p>已登录：${user()}。</p><p><a href="/account/passkeys">通行密钥</a> · <a href="/logout">退出</a></p>`));
        if (url.searchParams.get("mode") === "password") return send(200, page("Example 钥匙站 · 登录", form("/login", [["用户名", `<input type="email" name="user" autocomplete="username" required>`], ["密码", `<input type="password" name="password" autocomplete="current-password" required>`]])));
        return send(200, page("Example 钥匙站 · 登录", `<p>这个站只用通行密钥登录，没有密码框。</p><button type="button" id="signin">用通行密钥登录</button><p id="status"></p>${script(`
          document.getElementById("signin").onclick = async () => {
            try {
              const { id: challengeId, challenge } = await (await fetch("/challenge")).json();
              const credential = await navigator.credentials.get({ publicKey: { challenge: unb64(challenge), timeout: 60000, userVerification: "required" } });
              const response = credential.response;
              const res = await fetch("/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ challengeId, id: b64(credential.rawId), userHandle: response.userHandle ? b64(response.userHandle) : "", authData: b64(response.authenticatorData), clientDataJSON: b64(response.clientDataJSON), signature: b64(response.signature) }) });
              const result = await res.json();
              status(result.ok ? "登录成功，欢迎 " + result.user + "。" : "登录失败：" + result.reason);
            } catch (error) { status("没有验成：" + error.name); }
          };
        `)}`));
      }
      // 密码页提交（表单）
      if (url.pathname === "/login" && req.method === "POST" && !isJson) {
        const ok = (!want.username || body.user === want.username) && Boolean(want.password) && body.password === want.password;
        record("login", { username: body.user, usernameOk: ok, passwordOk: ok, passwordLength: body.password?.length ?? 0 });
        if (!ok) return send(200, page("Example 钥匙站 · 登录", "<p>用户名或密码不对。</p>"));
        const id = `p${++sessionCounter}`; passkeyUsers.set(id, body.user);
        return send(302, "", { "set-cookie": `psession=${id}; Path=/`, location: "/account/passkeys" });
      }
      // 通行密钥登录提交（JSON）：验签、核计数
      if (url.pathname === "/login" && req.method === "POST") {
        const challenge = passkeyChallenges.get(String(body.challengeId ?? ""));
        passkeyChallenges.delete(String(body.challengeId ?? ""));
        const data = clientData(body);
        const fail = (reason) => { record("passkey-login", { ok: false, reason, userHandle: body.userHandle }); return send(200, JSON.stringify({ ok: false, reason }), { "content-type": "application/json" }); };
        if (!challenge || !data || data.type !== "webauthn.get" || !challenge.equals(clientChallenge(data))) return fail("challenge 不对");
        if (data.origin !== origin) return fail(`origin 不对：${data.origin}`);
        const authData = Buffer.from(body.authData ?? "", "base64");
        if (authData.length < 37) return fail("authenticatorData 太短");
        const parsed = parseAuthenticatorData(authData);
        if (!parsed.rpIdHash.equals(createHash("sha256").update(rpId).digest())) return fail("rpId 对不上");
        if (!parsed.userPresent || !parsed.userVerified) return fail("用户不在场或没验证");
        const stored = [...passkeyStore.values()].find((entry) => entry.userHandle === body.userHandle && entry.credentialId === body.id);
        if (!stored) return fail("没有这把通行密钥");
        if (parsed.signCount <= stored.counter) return fail(`计数没有增加（${parsed.signCount} ≤ ${stored.counter}）`);
        if (!verifyAssertion({ publicKey: stored.publicKey, authData: body.authData, clientDataJSON: body.clientDataJSON, signature: body.signature })) return fail("签名不对");
        stored.counter = parsed.signCount;
        const id = `p${++sessionCounter}`; passkeyUsers.set(id, stored.userName);
        record("passkey-login", { ok: true, userHandle: body.userHandle, signCount: parsed.signCount, user: stored.userName });
        return send(200, JSON.stringify({ ok: true, user: stored.userName }), { "content-type": "application/json", "set-cookie": `psession=${id}; Path=/` });
      }
      if (url.pathname === "/account/passkeys" && req.method === "GET") {
        if (!user()) return send(302, "", { location: "/login" });
        const handle = b64(createHash("sha256").update(user()).digest().subarray(0, 16));
        const mine = [...passkeyStore.values()].filter((entry) => entry.userName === user()).map((entry) => `<li>${entry.name}</li>`).join("");
        return send(200, page("Example 钥匙站 · 通行密钥", `<p>已登录：${user()}。</p><p>已有的通行密钥：</p><ul>${mine || "<li>（没有）</li>"}</ul><form id="add" onsubmit="return false"><label>给新密钥起个名字<input type="text" name="name" value="" placeholder="比如 Hob" required></label><button type="button" id="addkey">添加通行密钥</button></form><p id="status"></p>${script(`
          document.getElementById("addkey").onclick = async () => {
            const name = document.querySelector('#add input[name=name]').value.trim();
            if (!name) { status("先给密钥起个名字"); return; }
            try {
              const { id: challengeId, challenge } = await (await fetch("/challenge")).json();
              const credential = await navigator.credentials.create({ publicKey: {
                challenge: unb64(challenge), rp: { id: location.hostname, name: "Example 钥匙站" },
                user: { id: unb64(${JSON.stringify(handle)}), name: ${JSON.stringify(user())}, displayName: ${JSON.stringify(user())} },
                pubKeyCredParams: [{ type: "public-key", alg: -7 }], timeout: 60000,
                authenticatorSelection: { residentKey: "required", userVerification: "required" }, attestation: "none",
              } });
              const response = credential.response;
              const res = await fetch("/account/passkeys", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ challengeId, name, id: b64(credential.rawId), attestationObject: b64(response.attestationObject), clientDataJSON: b64(response.clientDataJSON), publicKey: b64(response.getPublicKey()) }) });
              const result = await res.json();
              status(result.ok ? "通行密钥「" + name + "」已添加" : "没有添加：" + result.reason);
            } catch (error) { status("没有创建：" + error.name); }
          };
        `)}`));
      }
      // 添加通行密钥提交（JSON）：从 attestationObject 里取 authenticatorData 核对，存下公钥
      if (url.pathname === "/account/passkeys" && req.method === "POST") {
        const currentUser = user();
        if (!currentUser) return send(401, JSON.stringify({ ok: false, reason: "没有登录" }), { "content-type": "application/json" });
        const challenge = passkeyChallenges.get(String(body.challengeId ?? ""));
        passkeyChallenges.delete(String(body.challengeId ?? ""));
        const data = clientData(body);
        const fail = (reason) => { record("passkey-register", { ok: false, reason, name: body.name }); return send(200, JSON.stringify({ ok: false, reason }), { "content-type": "application/json" }); };
        if (!challenge || !data || data.type !== "webauthn.create" || !challenge.equals(clientChallenge(data))) return fail("challenge 不对");
        if (data.origin !== origin) return fail(`origin 不对：${data.origin}`);
        let attestation;
        try { attestation = readCbor(Buffer.from(body.attestationObject ?? "", "base64")); } catch { return fail("attestationObject 解不开"); }
        const authData = attestation?.authData;
        if (!Buffer.isBuffer(authData) || authData.length < 37) return fail("authenticatorData 太短");
        const parsed = parseAuthenticatorData(authData);
        if (!parsed.rpIdHash.equals(createHash("sha256").update(rpId).digest())) return fail("rpId 对不上");
        if (!parsed.userPresent || !parsed.userVerified || !parsed.credentialId) return fail("flags 不对");
        if (b64(parsed.credentialId) !== body.id) return fail("credentialId 对不上");
        const existing = [...passkeyStore.values()].find((entry) => entry.userName === currentUser);
        const userHandleBytes = existing?.userHandleBytes ?? createHash("sha256").update(currentUser).digest().subarray(0, 16);
        passkeyStore.set(String(body.id), { credentialId: String(body.id), publicKey: String(body.publicKey), counter: parsed.signCount, name: String(body.name), userName: currentUser, userHandle: b64(userHandleBytes), userHandleBytes });
        record("passkey-register", { ok: true, name: body.name, signCount: parsed.signCount, user: currentUser });
        return send(200, JSON.stringify({ ok: true }), { "content-type": "application/json" });
      }
      return send(404, page("Example 钥匙站", "<p>没有这个页面</p>"));
    }

    return send(404, page("没有这个站点", `<p>${site}${url.pathname}</p>`));
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, host, resolve); });
  const { port: actual } = server.address();
  return {
    url: `http://${host}:${actual}`,
    received,
    /** 给 passkey.example.org 预置一把通行密钥（网站这边的公钥和计数；私钥由测试自己生成并写进假密码库）。 */
    seedPasskey: ({ userHandle, credentialId, publicKey, counter = 0, userName }) => { passkeyStore.set(String(credentialId), { credentialId: String(credentialId), publicKey: String(publicKey), counter: Number(counter), name: "预置", userName, userHandle: String(userHandle), userHandleBytes: Buffer.from(String(userHandle), "base64") }); },
    passkeys: () => [...passkeyStore.values()].map(({ userHandleBytes: _bytes, ...entry }) => ({ ...entry })),
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { port: { type: "string", default: "31882" } } });
  const { url } = await startFakeSites({ port: Number(values.port) });
  console.log(`假网站 ${url}`);
}
