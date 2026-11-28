/**
 * 界面样式（layout）：圆角画布 / 平铺。只换桌面上的布局，不动颜色、不动手机。
 *
 * 和配色一样只存在这台设备的浏览器里（localStorage 的 hob.layout），不进 settings.json、不上传服务端：
 * 同一台 Hob 在电脑和手机上各挑各的，换浏览器也不互相覆盖。
 *
 * 默认是圆角画布。圆角用的是样式表里 html:not([data-layout="flat"]) 下那一块，
 * 没选过就不挂属性，所以首屏不用等脚本也不会先闪一下平铺；选了平铺才挂 data-layout="flat"。
 */

export const LAYOUT_IDS = ["rounded", "flat"] as const;

export type Layout = (typeof LAYOUT_IDS)[number];

export const DEFAULT_LAYOUT: Layout = "rounded";

export const LAYOUT_KEY = "hob.layout";

export function isLayout(value: unknown): value is Layout {
  return typeof value === "string" && (LAYOUT_IDS as readonly string[]).includes(value);
}

/** 没存过、或者存的值坏了，都按默认的圆角走。 */
export function layoutOf(value: unknown): Layout {
  return isLayout(value) ? value : DEFAULT_LAYOUT;
}

/** 圆角是默认样式，页面上不用挂 data-layout；平铺才挂。 */
export function layoutAttr(id: Layout): string | null {
  return id === DEFAULT_LAYOUT ? null : id;
}

/** localStorage 里读上次用的界面样式；读不出来（隐私模式、存坏了）就当没选过。 */
export function readStoredLayout(): Layout | null {
  try {
    const value = localStorage.getItem(LAYOUT_KEY);
    return isLayout(value) ? value : null;
  } catch {
    return null;
  }
}

/** 界面样式挂在 <html data-layout="…"> 上，首屏由 index.html 里那段脚本先按存下的值挂好。 */
export function applyLayout(id: Layout) {
  const root = typeof document === "undefined" ? null : document.documentElement;
  if (!root?.setAttribute) return; // 测试里、SSR 时没有真正的 <html>
  const attr = layoutAttr(id);
  if (attr) root.setAttribute("data-layout", attr);
  else root.removeAttribute("data-layout");
}

export function storeLayout(id: Layout) {
  try {
    localStorage.setItem(LAYOUT_KEY, id);
  } catch {
    // 存不下就只在这个页面里生效，不影响使用
  }
}
