// 关注清单的纯函数：目标格式、RSS / Atom 解析、指纹和正文变化。
// 巡查和存储的调度在 feed.ts，这里不读文件、不碰网络。
import { createHash } from "node:crypto";
import type { FeedWatchItem, FeedWatchKind } from "../../shared/types.ts";

/** 一个助手最多盯这么多项；再多就查不过来，也说明清单没有取舍。 */
export const WATCH_MAX_ITEMS = 12;
/** 每项最多记这么多指纹：更早的不再参与去重。 */
export const WATCH_MAX_SEEN = 200;
/** 新东西超过这么多天还没判断就丢掉。 */
export const CANDIDATE_DAYS = 3;

export const WATCH_KINDS: FeedWatchKind[] = ["github", "rss", "page", "search"];

/** 巡查用的完整状态：设置页不显示指纹和正文快照。 */
export interface WatchItemState extends FeedWatchItem {
  /** 见过的指纹，新的在后，最多 WATCH_MAX_SEEN 个 */
  seen: string[];
  /** page 上次的正文（规范化后），下一次变了用它算变化的那一段 */
  snapshot?: string;
  /** 上次查失败的时间：失败了也等到下一个间隔再查，一直打不开的地址不会每一拍都去撞 */
  failedAt?: string;
}

/** 一条待判断的新东西；存在 HOB_HOME/feed/candidates.jsonl。 */
export interface FeedCandidate {
  id: string;
  assistantId: string;
  itemId: string;
  kind: FeedWatchKind;
  target: string;
  why: string;
  title: string;
  url?: string;
  /** 这条内容自己的日期（RSS / Atom 里的） */
  date?: string;
  summary?: string;
  foundAt: string;
}

export function isWatchKind(value: string): value is FeedWatchKind {
  return (WATCH_KINDS as string[]).includes(value);
}

/**
 * 不花服务商额度的几类隔多久查一次：GitHub、RSS 和网页都是直接请求对方的网站。
 * 搜索词另算：按每天的搜索预算摊开轮流查（见 FeedService.searchAllowance）。
 */
export function watchIntervalMs(kind: Exclude<FeedWatchKind, "search">): number {
  return kind === "page" ? 2 * 60 * 60 * 1000 : 30 * 60 * 1000;
}

/** GitHub 的 releases.atom 地址；仓库名已经校验过是 owner/repo。 */
export function releaseFeedUrl(target: string): string {
  return `https://github.com/${target.replace(/^\/+|\/+$/g, "")}/releases.atom`;
}

/** 目标格式不对时返回给模型看的原因；对就返回 undefined。 */
export function watchTargetError(kind: FeedWatchKind, target: string): string | undefined {
  const value = target.trim();
  if (!value) return "这项目标是空的。";
  if (kind === "github") {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)) return `「${value}」不是 owner/repo 的形式。`;
    return undefined;
  }
  if (kind === "rss" || kind === "page") {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return `「${value}」不是完整的 http 或 https 地址。`;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return "地址要是 http 或 https。";
    if (!url.hostname) return `「${value}」缺少域名。`;
    return undefined;
  }
  if (kind === "search") {
    if (value.length > 200) return "搜索词太长了，压到 200 个字以内。";
    return undefined;
  }
  return `kind 只能是 github、rss、page、search，不是「${kind}」。`;
}

/** 比较目标时忽略首尾空白、网址末尾的 /、# 后面和 GitHub 仓库名的大小写。 */
export function sameWatchTarget(kind: FeedWatchKind, a: string, b: string): boolean {
  const normalize = (value: string): string => {
    const trimmed = value.trim();
    if (kind === "github") return trimmed.replace(/^\/+|\/+$/g, "").toLowerCase();
    if (kind === "rss" || kind === "page") {
      try {
        const url = new URL(trimmed);
        url.hash = "";
        return url.toString().replace(/\/$/, "");
      } catch {
        return trimmed.replace(/\/$/, "");
      }
    }
    return trimmed;
  };
  return normalize(a) === normalize(b);
}

export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

/** 网页正文只看内容：所有空白去掉再算，换行和空格的变化不算新东西。 */
export function pageFingerprint(text: string): string {
  return `page:${hashText(text.replace(/\s+/g, ""))}`;
}

/** 搜索结果的网址规范化：小写主机名、去掉 # 和末尾 /。 */
export function normalizeSearchUrl(raw: string): string {
  try {
    const url = new URL(raw.trim());
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return raw.trim().replace(/\/$/, "");
  }
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_all, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_all, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&quot;/g, "\"")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function cleanXmlText(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let value = raw.trim();
  const cdata = /^<!\[CDATA\[([\s\S]*)\]\]>$/.exec(value);
  if (cdata) value = cdata[1]!;
  value = value.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  value = decodeEntities(value).replace(/\s+/g, " ").trim();
  return value || undefined;
}

function blocks(xml: string, name: string): string[] {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, "gi");
  return [...xml.matchAll(pattern)].map((match) => match[1] ?? "");
}

/** 标签里的内容：先认 CDATA，也认带命名空间的标签（content:encoded）。 */
function tagText(xml: string, name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, "i");
  return cleanXmlText(pattern.exec(xml)?.[1]);
}

function atomLink(entry: string): string | undefined {
  const links = [...entry.matchAll(/<link\b([^>]*)\/?>/gi)];
  if (!links.length) return undefined;
  const parsed = links.map((match) => {
    const attrs = match[1] ?? "";
    const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
    const rel = /\brel\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
    return { href, rel };
  });
  return (parsed.find((link) => link.href && (!link.rel || link.rel === "alternate")) ?? parsed.find((link) => link.href))?.href;
}

function absoluteLink(link: string | undefined, base?: string): string | undefined {
  if (!link) return undefined;
  try {
    return new URL(link, base).toString();
  } catch {
    return link;
  }
}

export interface FeedEntry {
  title: string;
  link?: string;
  date?: string;
  summary?: string;
  /** guid、id 或链接；都没有时退回标题 */
  fingerprint: string;
}

/** RSS 2.0 和 Atom 够用的解析：标题、链接、日期、摘要，指纹优先 guid / id / 链接。 */
export function parseFeed(xml: string, baseUrl?: string): FeedEntry[] {
  const entries: FeedEntry[] = [];
  for (const item of blocks(xml, "item")) {
    const title = tagText(item, "title");
    const link = absoluteLink(tagText(item, "link"), baseUrl);
    const summary = tagText(item, "description") ?? tagText(item, "summary") ?? tagText(item, "content:encoded");
    const date = tagText(item, "pubDate") ?? tagText(item, "published") ?? tagText(item, "updated") ?? tagText(item, "dc:date");
    const guid = tagText(item, "guid") ?? tagText(item, "id");
    const fingerprint = guid ?? link ?? title ?? date;
    if (!fingerprint) continue;
    entries.push({ title: title ?? fingerprint, ...(link ? { link } : {}), ...(date ? { date } : {}), ...(summary ? { summary } : {}), fingerprint });
  }
  if (entries.length) return entries;
  for (const item of blocks(xml, "entry")) {
    const title = tagText(item, "title");
    const link = absoluteLink(atomLink(item), baseUrl);
    const summary = tagText(item, "summary") ?? tagText(item, "content");
    const date = tagText(item, "published") ?? tagText(item, "updated");
    const id = tagText(item, "id");
    const fingerprint = id ?? link ?? title ?? date;
    if (!fingerprint) continue;
    entries.push({ title: title ?? fingerprint, ...(link ? { link } : {}), ...(date ? { date } : {}), ...(summary ? { summary } : {}), fingerprint });
  }
  if (entries.length) return entries;
  if (/<(rss|feed|rdf:RDF)\b/i.test(xml)) return [];
  throw new Error("这一页不是 RSS 或 Atom。");
}

function commonPrefix(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let index = 0;
  while (index < max && a[index] === b[index]) index += 1;
  return index;
}

function commonSuffix(a: string, b: string, start: number): number {
  const max = Math.min(a.length, b.length) - start;
  let count = 0;
  while (count < max && a[a.length - 1 - count] === b[b.length - 1 - count]) count += 1;
  return count;
}

/** 新旧正文之间变化的那一段，截到 2000 字；没有变化时返回空字符串。 */
export function changedExcerpt(previous: string, next: string, max = 2_000): string {
  if (previous === next) return "";
  const start = commonPrefix(previous, next);
  const suffix = commonSuffix(previous, next, start);
  const added = next.slice(start, next.length - suffix).trim();
  const removed = previous.slice(start, previous.length - suffix).trim();
  if (added) return added.slice(0, max);
  if (removed) return `删掉了：${removed}`.slice(0, max);
  return next.slice(Math.max(0, start - 200), start + 800).trim().slice(0, max);
}
