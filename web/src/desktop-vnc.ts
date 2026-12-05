/**
 * 云桌面画面的 WebSocket 地址。
 * preview：右栏小屏只看画面，desktopd 不把它算作「在看」，屏幕到点照样回收。
 * 全屏、接管、在侧栏展开都传 false，算在看。
 */
export function desktopVncUrl(id: string, screen: string, preview = false): string {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const query = new URLSearchParams({ screen, client: id });
  if (preview) query.set("preview", "1");
  return `${protocol}//${location.host}/api/desktop/vnc?${query}`;
}
