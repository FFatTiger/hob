// 应用地址的显示规则：网址从服务端给的 app.url 来，能不能嵌在 Hob 里看地址和 Hob 在不在同一个站点。
import type { AppSummary } from "../../shared/types.ts";

/** 应用的网址，不带协议：hob.example.com:30149/daka。地址算不出来时没有。 */
export function appAddress(app: AppSummary): string | null {
  if (!app.url) return null;
  return app.url.replace(/^https?:\/\//, "").replace(/\/$/, "");
}

/**
 * 两个地址是不是同一个站点：取主机名的最后两段当注册域。
 * ponytail: `co.uk` 这类二级后缀会判断错（会当成两个站点、不嵌，改用新窗口打开），有人遇到再换成公共后缀表。
 */
export function sameSite(left: string, right: string): boolean {
  const site = (url: string) => {
    try { return new URL(url).hostname.split(".").slice(-2).join("."); }
    catch { return ""; }
  };
  const a = site(left);
  return Boolean(a) && a === site(right);
}

/**
 * 能不能在 Hob 里嵌着打开：应用地址和 Hob 不同站时不嵌。
 * 跨站的 iframe 里，浏览器按第三方 cookie 拦掉应用的登录 cookie，私有应用会一直打不开。
 */
export function canEmbed(app: AppSummary, hobOrigin: string): boolean {
  return Boolean(app.url) && sameSite(app.url!, hobOrigin);
}
