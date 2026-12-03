import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { getMimeType } from "hono/utils/mime";
import { t } from "../../shared/i18n.ts";
import { newVisitorId, VISITOR_COOKIE, VISITOR_TTL_SECONDS } from "./app-stats.ts";
import { APP_ID_RE, type AppRecord } from "./apps.ts";
import { COOKIE, validCookie } from "./http.ts";
import type { HobRuntime } from "./runtime.ts";

/**
 * 应用的请求入口，两个端口共用（见 docs/architecture.md「应用」）：
 * - 应用主机名（apps.url 的 {app} 子域名，或固定域名）：应用 id 从主机名取，或者从路径 /<id>/ 取；
 * - 应用端口：路径 /<id>/；
 * - Hob 端口：只有 sameOrigin 的 /apps/<id>/ 和 /apps-auth 归应用，其余返回 undefined 交给 Hob 自己的路由。
 * 返回 undefined 的请求才是 Hob 的。
 */
export async function appsResponse(runtime: HobRuntime, request: Request, listener: "hob" | "apps"): Promise<Response | undefined> {
  const apps = runtime.apps;
  const cfg = runtime.config.apps;
  const url = new URL(request.url);
  const host = request.headers.get("host") ?? url.host;
  const byHost = cfg.url ? matchHost(cfg.url, host) : undefined;
  if (byHost?.id) return serveApp(runtime, byHost.id, url.pathname, request, "origin");
  if (byHost || listener === "apps") {
    const route = pathRoute(url.pathname);
    if (route) return serveApp(runtime, route.id, route.rest, request, "origin", route.redirect);
    if (byHost) return text(404, t("这个地址没有页面。"));
    return text(404, t("应用端口只提供应用，地址形如 /<应用 id>/。"));
  }
  if (listener === "hob") {
    if (cfg.sameOrigin) {
      const m = /^\/apps\/([a-z0-9][a-z0-9-]*)(\/.*)?$/.exec(url.pathname);
      if (m) return serveApp(runtime, m[1]!, m[2] ?? "/", request, "same");
    }
    if (url.pathname === "/apps-auth") return authStart(runtime, request, url);
    // 只认登录了的请求：没登录的人能随便填 Host / X-Forwarded-Host，记下来就能把应用的登录跳转和令牌引到别的网站
    if (validCookie(runtime.config, cookieValue(request, COOKIE))) apps.recordOrigin(request);
  }
  return undefined;
}

/** apps.url 的主机名对得上 Host 时：带 {app} 就取出 id（第一段按模板前后缀切），固定域名只表示「归应用管」。 */
function matchHost(template: string, hostHeader: string): { id?: string } | undefined {
  const [hostname, port] = splitHost(hostHeader);
  const tplHost = template.replace(/^https?:\/\//, "").split("/")[0]!;
  const tplName = tplHost.replace(/:\d+$/, "");
  const tplPort = /:(\d+)$/.exec(tplHost)?.[1];
  if (tplPort && port !== tplPort) return undefined;
  if (!template.includes("{app}")) return hostname === tplName.toLowerCase() ? {} : undefined;
  const firstTpl = tplName.split(".")[0]!;
  const rest = tplName.slice(firstTpl.length);
  if (!hostname.endsWith(rest)) return undefined;
  const first = hostname.slice(0, hostname.length - rest.length);
  const [pre, post] = firstTpl.split("{app}") as [string, string];
  if (first.length < pre.length + post.length || !first.startsWith(pre) || !first.endsWith(post)) return undefined;
  const id = first.slice(pre.length, first.length - post.length);
  return APP_ID_RE.test(id) ? { id } : undefined;
}

function splitHost(header: string): [string, string | undefined] {
  const m = /^(.*?)(?::(\d+))?$/.exec(header.toLowerCase());
  return [m?.[1] ?? header.toLowerCase(), m?.[2]];
}

/** /<id>、/<id>/...：返回应用 id 和应用内的路径；只写 /<id> 的重定向到带斜杠的地址。 */
function pathRoute(pathname: string): { id: string; rest: string; redirect?: boolean } | undefined {
  const m = /^\/([a-z0-9][a-z0-9-]*)(\/.*)?$/.exec(pathname);
  if (!m || !APP_ID_RE.test(m[1]!)) return undefined;
  if (m[2] === undefined) return { id: m[1]!, rest: "/", redirect: true };
  return { id: m[1]!, rest: m[2] };
}

function cookieValue(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${name}=`)) return trimmed.slice(name.length + 1);
  }
  return undefined;
}

function appCookieName(id: string): string {
  return `hob-app-${id}`;
}

/** 请求的公开地址（协议、主机、路径）：过了反代时协议取 X-Forwarded-Proto。 */
function publicUrl(request: Request): URL {
  const url = new URL(request.url);
  const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() || url.protocol.slice(0, -1);
  return new URL(`${proto}://${request.headers.get("host") ?? url.host}${url.pathname}${url.search}`);
}

async function serveApp(runtime: HobRuntime, id: string, rest: string, request: Request, mode: "origin" | "same", redirect = false): Promise<Response> {
  const apps = runtime.apps;
  const url = new URL(request.url);
  const rec = apps.get(id);
  if (redirect && rec) return new Response(null, { status: 301, headers: { location: `${url.pathname}/${url.search}` } });
  if (!rec || (mode === "same" && !rec.web)) return text(404, t("没有这个应用。"));
  if (rest === "/.hob/ping") {
    // 探测用：不带登录态，只回答「这里是 Hob 的应用地址」；允许 Hob 自己的页面跨源读
    const origin = request.headers.get("origin");
    const headers: Record<string, string> = { "content-type": "application/json", "cache-control": "no-store" };
    if (origin && apps.hobOrigin && apps.hobBase() === origin) headers["access-control-allow-origin"] = origin;
    return new Response(JSON.stringify({ hob: true, app: id }), { headers });
  }
  if (rest === "/.hob/auth" && mode === "origin") return finishAuth(runtime, rec, request, url);
  const allowed = rec.public || (mode === "same" ? validCookie(runtime.config, cookieValue(request, COOKIE)) : apps.validAppCookie(id, cookieValue(request, appCookieName(id))));
  if (!allowed) {
    if (mode === "same") return redirectTo("/");
    const base = apps.hobOrigin ? apps.hobBase() : undefined;
    if (!base) return text(401, t("先打开 Hob 登录，再打开这个应用。"));
    return redirectTo(`${base}/apps-auth?app=${encodeURIComponent(id)}&next=${encodeURIComponent(publicUrl(request).href)}`);
  }
  if (!rec.running) return text(503, t("应用没在运行（{status}）。在 Hob 里看它的输出，或用 show_app 看原因。", { status: statusText(rec) }));
  // 打开页面才算访问：接口、图片、脚本的请求只记进请求数（见 docs/architecture.md「应用」）
  const page = rec.web && isPageRequest(request);
  const seen = page ? cookieValue(request, VISITOR_COOKIE) : undefined;
  const visitor = page ? seen ?? newVisitorId() : undefined;
  let response: Response;
  if (!rec.command) response = serveStatic(rec, rest);
  else if (!apps.alive(id)) return text(503, t("应用没在运行（{status}）。在 Hob 里看它的输出，或用 show_app 看原因。", { status: statusText(rec) }));
  else response = await proxy(runtime, rec, rest, request, url);
  apps.recordRequest(rec, { page, status: response.status, ...(visitor ? { visitor } : {}) });
  // 第一次来的浏览器种一个访客 cookie；应用看不到它（转发时和 hob-app-* 一起剥掉）
  return visitor && !seen ? withVisitorCookie(response, visitor, publicUrl(request).protocol === "https:") : response;
}

/** 打开页面的请求：GET，而且浏览器要的是网页（Sec-Fetch-Dest: document）；没带这个头时看 Accept 里有没有 text/html。 */
export function isPageRequest(request: Request): boolean {
  if (request.method !== "GET") return false;
  const dest = request.headers.get("sec-fetch-dest");
  if (dest) return dest === "document";
  return (request.headers.get("accept") ?? "").includes("text/html");
}

/** 给响应加一个访客 cookie：Path 和应用自己的 cookie 一样，一年有效。 */
function withVisitorCookie(response: Response, visitor: string, secure: boolean): Response {
  const headers = new Headers(response.headers);
  headers.append("set-cookie", `${VISITOR_COOKIE}=${visitor}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${VISITOR_TTL_SECONDS}${secure ? "; Secure" : ""}`);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function statusText(rec: AppRecord): string {
  return rec.status === "failed" ? t("出错停下") : rec.status === "stopped" ? t("已停止") : t("正在重启");
}

/** 登录握手的第二步（应用源）：令牌对得上就换成应用自己的 cookie，再跳回原来的页面。 */
function finishAuth(runtime: HobRuntime, rec: AppRecord, request: Request, url: URL): Response {
  const apps = runtime.apps;
  if (!apps.consumeToken(rec.id, url.searchParams.get("t") ?? "")) {
    return text(403, t("登录链接已经失效（60 秒内只能用一次）。回到 Hob 重新打开这个应用。"));
  }
  const own = publicUrl(request);
  const next = url.searchParams.get("next") ?? "";
  // next 不合法就回这个应用的首页（路径方式是 /<id>/，子域名方式是 /）
  let target = `${own.origin}${url.pathname.replace(/\/\.hob\/auth$/, "")}`;
  try { if (new URL(next).origin === own.origin) target = next; } catch { /* 不合法就回应用首页 */ }
  const secure = own.protocol === "https:" ? "; Secure" : "";
  return new Response(null, {
    status: 302,
    headers: {
      location: target,
      "set-cookie": `${appCookieName(rec.id)}=${apps.appCookieValue(rec.id)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${secure}`,
    },
  });
}

/** 登录握手的第一步（Hob 端）：Hob 已登录，发一次性令牌（60 秒、绑定应用）跳到应用源；没登录先去 Hob 的登录页，登录后回到这里。 */
function authStart(runtime: HobRuntime, request: Request, url: URL): Response {
  if (!validCookie(runtime.config, cookieValue(request, COOKIE))) return redirectTo(`/?next=${encodeURIComponent(url.href)}`);
  const rec = runtime.apps.get(url.searchParams.get("app") ?? "");
  if (!rec?.web) return text(404, t("没有这个应用。"));
  const address = runtime.apps.address(rec).url;
  if (!address) return text(409, t("这个应用还没有对外地址。"));
  let next: URL;
  try { next = new URL(url.searchParams.get("next") ?? ""); }
  catch { return text(400, t("next 地址不对。")); }
  if (next.origin !== new URL(address).origin) return text(400, t("next 不在这个应用的地址上。"));
  const target = new URL(".hob/auth", address);
  target.searchParams.set("t", runtime.apps.issueToken(rec.id));
  target.searchParams.set("next", next.href);
  return redirectTo(target.href);
}

/** 静态网页：目录里的文件，目录取 index.html；不许跑出应用目录。 */
function serveStatic(rec: AppRecord, rest: string): Response {
  let decoded: string;
  try { decoded = decodeURIComponent(rest); } catch { return text(400, t("路径不对。")); }
  const root = resolve(rec.dir);
  let file = resolve(root, `.${decoded}`);
  if (file !== root && !file.startsWith(`${root}${sep}`)) return text(404, t("没有这个文件。"));
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
  if (!existsSync(file) || !statSync(file).isFile()) return text(404, t("没有这个文件。"));
  // ponytail: 整个文件读进内存再发，静态网页不大；大文件再改成流式
  return new Response(readFileSync(file), { headers: { "content-type": getMimeType(file) ?? "application/octet-stream", "cache-control": "no-cache" } });
}

/** Hob 自己的 cookie：登录态（hob）、私有应用在应用源上的登录态（hob-app-<id>）和访客 id（hob-app-vid），都不许带到应用程序那里。 */
function isHobCookie(pair: string): boolean {
  const name = pair.trimStart().split("=", 1)[0]!.toLowerCase();
  return name === COOKIE || name.startsWith(`${COOKIE}-app-`);
}

/** 转发给应用进程：删掉 Hob 的 cookie（请求和 Set-Cookie 两个方向），请求不要压缩以免改写响应。 */
async function proxy(runtime: HobRuntime, rec: AppRecord, rest: string, request: Request, url: URL): Promise<Response> {
  const headers = new Headers(request.headers);
  const cookies = (request.headers.get("cookie") ?? "").split(";").map((part) => part.trim()).filter((part) => part && !isHobCookie(part));
  if (cookies.length) headers.set("cookie", cookies.join("; "));
  else headers.delete("cookie");
  headers.delete("accept-encoding");
  const own = publicUrl(request);
  headers.set("x-forwarded-host", own.host);
  headers.set("x-forwarded-proto", own.protocol.slice(0, -1));
  const bodyless = request.method === "GET" || request.method === "HEAD";
  try {
    const upstream = await fetch(`http://127.0.0.1:${runtime.apps.port(rec.id)}${rest}${url.search}`, {
      method: request.method,
      headers,
      body: bodyless ? undefined : request.body,
      redirect: "manual",
      signal: request.signal,
      // Node 的 fetch 发流式请求体必须声明 duplex（类型里没有这个字段）
      ...({ duplex: "half" } as object),
    });
    const out = new Headers(upstream.headers);
    out.delete("set-cookie");
    for (const cookie of upstream.headers.getSetCookie()) if (!isHobCookie(cookie)) out.append("set-cookie", cookie);
    out.delete("transfer-encoding");
    out.delete("connection");
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: out });
  } catch (error) {
    return text(502, t("应用没有响应：{error}。在 Hob 里看它的输出。", { error: error instanceof Error ? error.message : String(error) }));
  }
}

function text(status: number, body: string): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}

function redirectTo(location: string): Response {
  return new Response(null, { status: 302, headers: { location } });
}
