// 应用的图标（票 359）：用户或助手设过的优先，其次是带网页的应用自己的图标，都没有时是应用名首字。
// 应用自己的图标按这个顺序找：index.html 里 <link rel="apple-touch-icon"> / <link rel="icon"> 指的文件、
// manifest 里最大的那张、根目录的 apple-touch-icon.png / favicon.png / favicon.svg / favicon.ico。只认应用目录里的文件。
import { readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { COLORS, parseSprite } from "../../shared/sprites.ts";
import type { AppIconChoice } from "../../shared/types.ts";

/** 图标认的图片类型；也用来看 start_app 的 icon 参数像不像一张图。 */
export const ICON_EXT = /\.(?:png|jpe?g|gif|webp|avif|svg|ico)$/i;
/** 换上传的图标时把同名的旧文件删掉：这些扩展名都算。 */
export const ICON_EXTS = ["png", "jpg", "jpeg", "webp", "gif", "svg", "avif", "ico"];
/** 根目录里的图标，按这个顺序找。 */
const ROOT_ICONS = ["apple-touch-icon.png", "favicon.png", "favicon.svg", "favicon.ico"];
/** 一个图标最多几个字素：一个 emoji 可能由好几段拼起来（肤色、ZWJ 序列、国旗）。 */
const MAX_EMOJI = 8;

/** 按字素切：不留神会把带肤色的 emoji、国旗切成两半。 */
function graphemes(text: string): string[] {
  const segmenter = typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : undefined;
  if (segmenter) return [...segmenter.segment(text)].map((part) => part.segment);
  return [...text];
}

/** 应用名的第一个字：中文取第一个字，英文取首字母大写；数字、emoji 开头的照原样取（emoji 整颗取）。 */
export function appIconLetter(name: string): string {
  const first = graphemes(name.trim())[0] ?? "";
  if (!first) return "?";
  return /^[a-z]$/.test(first) ? first.toUpperCase() : first;
}

/** 助手 sprite 的代表色（和头像用同一个颜色表）；认不出来时是主助手的橙色。 */
export function assistantAccent(sprite: string | undefined): string {
  const color = sprite ? parseSprite(sprite)?.color : undefined;
  return COLORS[color ?? "orange"].o;
}

/**
 * 应用里的一个文件：rel 是应用目录里的相对路径（<img src> 里怎么写就怎么给，前面带不带斜杠都行）。
 * 和 apps-serve 的 serveStatic 一样检查不许跑出 root；https:// 这类地址、不存在、不是文件时都没有。
 */
export function appFile(root: string, rel: string): string | undefined {
  let path = rel.trim();
  if (!path || /^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith("//")) return undefined;
  path = path.replace(/[?#].*$/, "");
  try { path = decodeURIComponent(path); } catch { /* 保持原样，下一步会当成不存在的文件 */ }
  const base = resolve(root);
  const file = resolve(base, `.${path.startsWith("/") ? path : `/${path}`}`);
  if (file !== base && !file.startsWith(`${base}${sep}`)) return undefined;
  try {
    return statSync(file).isFile() ? file : undefined;
  } catch {
    return undefined;
  }
}

/** 标签里的属性；href 里的 &amp; 这类实体换回来。 */
function attributes(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of text.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)) {
    out[m[1]!.toLowerCase()] = (m[2] ?? m[3] ?? m[4] ?? "").replace(/&amp;|&#0*38;|&#x0*26;/gi, "&");
  }
  return out;
}

/** index.html 里的 <link>，按写的先后。 */
function links(html: string): Record<string, string>[] {
  return [...html.matchAll(/<link\b([^>]*)>/gi)].map((m) => attributes(m[1]!)).filter((attrs) => attrs.href);
}

/** manifest 的 sizes 里最大的一边的平方（「512x512」「48x48 72x72」）；认不出来算 0，「any」按 1 算。 */
function iconArea(sizes: unknown): number {
  if (typeof sizes !== "string") return 0;
  let best = 0;
  for (const part of sizes.trim().split(/\s+/)) {
    const m = /^(\d+)x(\d+)$/i.exec(part);
    if (m) best = Math.max(best, Number(m[1]) * Number(m[2]));
    else if (part.toLowerCase() === "any") best = Math.max(best, 1);
  }
  return best;
}

/** manifest 里最大的那张：icons 的 src 按 manifest 自己所在的目录算。 */
function manifestIcon(html: string, dir: string): string | undefined {
  const link = links(html).find((attrs) => (attrs.rel ?? "").toLowerCase().split(/\s+/).includes("manifest"));
  const file = link?.href ? appFile(dir, link.href) : undefined;
  if (!file) return undefined;
  let data: { icons?: { src?: unknown; sizes?: unknown }[] };
  try { data = JSON.parse(readFileSync(file, "utf8")) as typeof data; } catch { return undefined; }
  let best: { src: string; area: number } | undefined;
  for (const icon of Array.isArray(data.icons) ? data.icons : []) {
    if (typeof icon?.src !== "string" || !icon.src) continue;
    const area = iconArea(icon.sizes);
    if (!best || area > best.area) best = { src: icon.src, area };
  }
  return best ? appFile(dirname(file), best.src) : undefined;
}

/**
 * 带网页的应用自己带的图标（磁盘上的绝对路径）。读不到 index.html 时只找根目录的那几个；
 * 有后端（command）的应用不调用它：它运行时的页面在进程里，Hob 不去请求它的端口。
 */
export function findAppIcon(dir: string): string | undefined {
  const index = appFile(dir, "index.html");
  let html = "";
  if (index) {
    try { html = readFileSync(index, "utf8"); } catch { html = ""; }
  }
  const declared = links(html);
  // apple-touch-icon 是给主屏幕用的、通常是整块方图，排在 <link rel="icon"> 前面
  for (const wanted of [/apple-touch-icon/i, /(?:^|\s)icon(?:\s|$)/i]) {
    for (const attrs of declared) {
      if (!wanted.test((attrs.rel ?? "").toLowerCase())) continue;
      const file = appFile(dir, attrs.href!);
      if (file) return file;
    }
  }
  const fromManifest = manifestIcon(html, dir);
  if (fromManifest) return fromManifest;
  for (const name of ROOT_ICONS) {
    const file = appFile(dir, name);
    if (file) return file;
  }
  return undefined;
}

/** 一个 emoji（最多 MAX_EMOJI 个字素）；太长或空的不是图标。 */
export function iconEmoji(text: string): string | undefined {
  const clean = text.trim();
  if (!clean) return undefined;
  return graphemes(clean).length <= MAX_EMOJI ? clean : undefined;
}

/** start_app 的 icon 参数：一个 emoji，或者应用目录里一张图片的相对路径。 */
export function iconFromArg(dir: string, value: unknown): { ok: true; choice: AppIconChoice } | { ok: false; error: string } {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return { ok: false, error: "icon 要填一个 emoji，或者应用目录里一张图片的相对路径，比如 icons/app.png。" };
  if (ICON_EXT.test(text)) {
    const file = appFile(dir, text);
    if (!file) return { ok: false, error: `应用目录里没有这张图：${text}。路径按应用目录算，用相对路径，比如 icons/app.png。` };
    const path = relative(resolve(dir), file).split(sep).join("/");
    return { ok: true, choice: { kind: "image", path, by: "assistant" } };
  }
  const emoji = iconEmoji(text);
  if (!emoji) return { ok: false, error: `「${text}」不是图标。icon 填一个 emoji，或者应用目录里一张图片的相对路径，比如 icons/app.png。` };
  return { ok: true, choice: { kind: "emoji", text: emoji, by: "assistant" } };
}

/** 上传的图片存成什么扩展名：只收这几种图片类型（mime 认不出来时看文件名），别的（网页、脚本）不收。 */
export function iconUploadExt(mime: string, name: string): string | undefined {
  const byMime: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/svg+xml": "svg",
    "image/avif": "avif",
    "image/x-icon": "ico",
    "image/vnd.microsoft.icon": "ico",
  };
  const clean = mime.split(";")[0]!.trim().toLowerCase();
  if (byMime[clean]) return byMime[clean];
  if (clean && clean !== "application/octet-stream") return undefined;
  const ext = ICON_EXT.exec(name.toLowerCase())?.[0]?.slice(1).toLowerCase();
  if (ext === "jpeg") return "jpg";
  return ext && ICON_EXTS.includes(ext) ? ext : undefined;
}

/** 图标地址里的版本：文件变了版本跟着变，浏览器就不会一直用旧图。 */
export function iconVersion(file: string): string {
  const stat = statSync(file);
  return `${Math.floor(stat.mtimeMs).toString(36)}-${stat.size.toString(36)}`;
}
