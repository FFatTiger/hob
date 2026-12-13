/**
 * 反向代理子路径托管下的地址解析工具：
 * - 构建产物使用 Vite `base: "./"`，此时 `import.meta.env.BASE_URL` 为 `"./"`；
 * - 开发服务与测试环境默认 `BASE_URL` 为 `"/"`，根路径部署行为保持完全不变。
 */

function configuredBase(): string {
  const base = import.meta.env?.BASE_URL ?? "./";
  return base.endsWith("/") ? base : `${base}/`;
}

/**
 * 将站内相对路径（或服务端返回的根绝对路径）解析为当前托管基路径下的地址。
 * 外部 URL（http(s)://、//、data:、blob: 等）与空字符串原样返回。
 */
export function appUrl(path: string, base = configuredBase()): string {
  if (!path) return path;
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(path)) return path;
  const normalizedBase = base.endsWith("/") ? base : `${base}/`;
  const clean = path.replace(/^(?:\.\/|\/)+/, "");
  return `${normalizedBase}${clean}`;
}

/**
 * 当前页面的托管路径前缀（总以 `/` 开头和结尾，例如 `"/"` 或 `"/assistant-app/"`）。
 * 供 WebSocket 等需要绝对 URL 的连接使用。
 */
export function appBasePath(
  pathname = typeof location !== "undefined" && typeof location.pathname === "string" ? location.pathname : "/",
  base = configuredBase(),
): string {
  if (base.startsWith("/") && base !== "/") return base;
  const normalized = pathname.startsWith("/") ? pathname : `/${pathname}`;
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(0, idx + 1) : "/";
}

/**
 * 构造同源 WebSocket 地址（自动适配 http/https 与反向代理子路径前缀）。
 */
export function wsUrl(path: string, base = configuredBase()): string {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const clean = path.replace(/^(?:\.\/|\/)+/, "");
  return `${protocol}//${location.host}${appBasePath(undefined, base)}${clean}`;
}
