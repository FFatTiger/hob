// 假网站：登录、两步登录、注册、改密码、仿冒登录页、只有第三方登录按钮的页、验证码页，给填写登录的端到端测试用。
// 每个站点只显示「收到的值对不对」，不回显密码；收到的值留在内存里，由 startFakeSites() 的返回值交给测试核对。
// 用法：node fake-sites.mjs --port 31882   或 import { startFakeSites } 后 await startFakeSites({ expected })。
import { createServer } from "node:http";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

const STYLE = `<style>body{font:16px/1.6 system-ui,sans-serif;max-width:520px;margin:48px auto;padding:0 20px;color:#222}label{display:block;margin:14px 0 4px}input{font:inherit;padding:6px 8px;width:100%;box-sizing:border-box}button{font:inherit;margin-top:16px;padding:6px 14px}.ok{color:#1a7f37}.bad{color:#c62828}.rule{color:#555;font-size:14px}</style>`;

/** 一组站点各自的正确凭据：{ forum: { username, password }, community, books }，由调用方（假密码库）给。 */
export async function startFakeSites({ port = 0, host = "127.0.0.1", expected = {}, onReceived = () => {} } = {}) {
  const received = [];
  const page = (title, body, status = 200) => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title>${STYLE}</head><body><h1>${title}</h1>${body}</body></html>`;
  const mark = (ok) => `<span class="${ok ? "ok" : "bad"}">${ok ? "✓ 正确" : "✗ 不正确"}</span>`;
  const form = (action, fields, button = "登录") => `<form method="post" action="${action}">${fields.map(([label, input]) => `<label>${label}${input}</label>`).join("")}<button type="submit">${button}</button></form>`;
  const readBody = (req) => new Promise((resolve) => { let data = ""; req.on("data", (chunk) => { data += chunk; }); req.on("end", () => resolve(Object.fromEntries(new URLSearchParams(data)))); });
  const sessions = new Map();
  let sessionCounter = 0;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const site = url.hostname;
    const send = (status, body, headers = {}) => { res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers }); res.end(body); };
    if (url.pathname === "/__received") return send(200, JSON.stringify(received), { "content-type": "application/json" });
    const cookies = Object.fromEntries((req.headers.cookie ?? "").split(";").map((part) => part.trim().split("=")).filter((pair) => pair[0]));
    const body = req.method === "POST" ? await readBody(req) : {};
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

    // ---------- bank.example.org：登录以后出验证码页（只有验证码框） ----------
    if (site === "bank.example.org") {
      if (url.pathname === "/login" && req.method === "GET") return send(200, page("Example 银行 · 登录", form("/verify", [["用户名", `<input type="text" name="user" autocomplete="username" required>`], ["密码", `<input type="password" name="password" autocomplete="current-password" required>`]], "下一步")));
      if (url.pathname === "/verify" && req.method === "POST") { const id = `b${++sessionCounter}`; sessions.set(id, body.user); return send(200, page("Example 银行 · 验证码", form("/verify", [["短信验证码", `<input type="text" name="otp" autocomplete="one-time-code" required>`]], "验证")), { "set-cookie": "step=" + id + "; Path=/" }); }
      if (url.pathname === "/verify" && req.method === "GET") return send(200, page("Example 银行 · 验证码", form("/verify", [["短信验证码", `<input type="text" name="otp" autocomplete="one-time-code" required>`]], "验证")));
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
            <form id="login">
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
    return send(404, page("没有这个站点", `<p>${site}${url.pathname}</p>`));
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, host, resolve); });
  const { port: actual } = server.address();
  return {
    url: `http://${host}:${actual}`,
    received,
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { port: { type: "string", default: "31882" } } });
  const { url } = await startFakeSites({ port: Number(values.port) });
  console.log(`假网站 ${url}`);
}
