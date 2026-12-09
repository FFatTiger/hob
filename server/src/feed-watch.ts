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

// 日期与时间表达式：整段去掉（含英文月份/星期/时区标识），避免留下散落词。
const DATE_TIME_RE = new RegExp(
  [
    // ISO 8601 或斜杠/点分日期时间（如 2026-12-09T10:30:00Z、2026/12/09 14:30）
    String.raw`\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:[T\s]+\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?\b`,
    // 月/日/年（带斜杠或短横线）或 日.月.4位年（避免误伤 2.4.0 这类版本号）
    String.raw`\b\d{1,2}[-/]\d{1,2}[-/]\d{2,4}\b`,
    String.raw`\b\d{1,2}\.\d{1,2}\.\d{4}\b`,
    // 中文日期（如 2026年12月9日 星期三、12月9号、2026年）
    String.raw`(?:\d{2,4}\s*年\s*)?\d{1,2}\s*月\s*\d{1,2}\s*[日号]?(?:\s*星期[一二三四五六日天])?`,
    String.raw`\d{2,4}\s*年`,
    // 英文日期（如 Tue, 02 Dec 2026、Dec 9, 2026、December 9th, 2026）
    String.raw`(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,?\s+)?(?:\d{1,2}(?:st|nd|rd|th)?\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?)(?:,?\s+\d{4})?`,
    // 24h/12h 时间（如 09:00:00、3:45 PM、08:00:00 GMT）
    String.raw`\b\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM|am|pm))?(?:\s*(?:UTC|GMT|CST|EST|PST|JST))?\b`,
    // 中文时间（如 14时30分20秒、9点15分）
    String.raw`\d{1,2}\s*[时点](?:\s*\d{1,2}\s*分(?:\s*\d{1,2}\s*秒)?)?`,
  ].join("|"),
  "g",
);

// 匹配「价格 / 版本号」以便保留，其余孤立数字（如访问计数、页码、排队人数）一律去掉。
const PRICE_OR_NUMBER_RE = new RegExp(
  [
    // 分组 1：需要保留的数字（带货币符号/单位的价格、价格字段后的数字、v 前缀版本号）
    "(" +
      [
        String.raw`(?:US\$|HK\$|NT\$|AU\$|CA\$|NZ\$|[¥￥$€£₹₩₽]|(?:USD|CNY|RMB|EUR|GBP|JPY|HKD|TWD)\b)\s*\d+(?:[.,]\d+)*`,
        String.raw`\d+(?:[.,]\d+)*\s*(?:元|块|美元|美金|欧元|英镑|日元|港币|港元|台币|人民币|(?:USD|CNY|RMB|EUR|GBP|JPY|HKD|TWD)\b)`,
        String.raw`(?:价格|售价|原价|现价|特价|折后价|优惠价|会员价|早鸟价|团购价|单价|总价|标价|报价|起售价|预售价|票价|门票|月费|年费|学费|租金|押金|资费|收费|费用|price|cost|fee|rate|msrp)\s*[:：为]?\s*\d+(?:[.,]\d+)*`,
        String.raw`\bv\d+(?:\.\d+)+\b`,
      ].join("|") +
    ")",
    // 分组 2：普通数字、千分位计数、小数
    String.raw`(\d+(?:[.,]\d+)*)`,
  ].join("|"),
  "gi",
);

/**
 * 规范化网页的一行：去掉日期、时间和普通数字，保留价格与 v 前缀版本号，再收拢空白。
 * 这样导航栏时间戳、底部访问计数每天每拍跳动时，算出的指纹和行比对都不会误报变化。
 */
function normalizePageLine(line: string): string {
  return line
    .replace(DATE_TIME_RE, " ")
    .replace(PRICE_OR_NUMBER_RE, (full, kept: string | undefined) => (kept ? full : " "))
    .replace(/\s+/g, " ")
    .trim();
}

interface PageLine {
  raw: string;
  norm: string;
}

function parsePageLines(text: string): PageLine[] {
  const lines: PageLine[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const raw = rawLine.replace(/[ \t]+/g, " ").trim();
    if (!raw) continue;
    const norm = normalizePageLine(raw);
    if (!norm) continue;
    lines.push({ raw, norm });
  }
  return lines;
}

/** 网页正文只看内容：去掉空白和只是数字、日期、时间的波动部分再算指纹。 */
export function pageFingerprint(text: string): string {
  const normalized = parsePageLines(text)
    .map((line) => line.norm)
    .join("")
    .replace(/\s+/g, "");
  return `page:${hashText(normalized)}`;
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

/**
 * 短正文阈值：新正文不超过这个字数且变化分散（多处有改动）时，直接交出整段新正文并标出新增行，
 * 让判断模型看到完整上下文；超过这个长度的页面只交出变化行及少量上下文。
 */
const SHORT_PAGE_CHARS = 2_500;
/** 网页变化摘要的默认字数上限：足够容纳短正文全文或长页面的关键新增内容，避免把整页噪音塞给模型。 */
const DEFAULT_EXCERPT_MAX = 4_000;
/** 新增行前后各带这么多行不变内容作为上下文。 */
const EXCERPT_CONTEXT_LINES = 1;
/** LCS 动态规划矩阵上限：超出后退回按行频次集合比对，避免极端大页阻塞主线程。 */
const DIFF_MATRIX_LIMIT = 400_000;

type DiffOp = { kind: "equal" | "add" | "delete"; line: string };

function diffLines(prev: PageLine[], next: PageLine[]): DiffOp[] {
  let prefix = 0;
  while (prefix < prev.length && prefix < next.length && prev[prefix]!.norm === next[prefix]!.norm) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < prev.length - prefix &&
    suffix < next.length - prefix &&
    prev[prev.length - 1 - suffix]!.norm === next[next.length - 1 - suffix]!.norm
  ) {
    suffix += 1;
  }

  const out: DiffOp[] = [];
  for (let i = 0; i < prefix; i += 1) out.push({ kind: "equal", line: next[i]!.raw });

  const prevMid = prev.slice(prefix, prev.length - suffix);
  const nextMid = next.slice(prefix, next.length - suffix);
  if (prevMid.length === 0) {
    for (const entry of nextMid) out.push({ kind: "add", line: entry.raw });
  } else if (nextMid.length === 0) {
    for (const entry of prevMid) out.push({ kind: "delete", line: entry.raw });
  } else if (prevMid.length * nextMid.length <= DIFF_MATRIX_LIMIT) {
    const m = prevMid.length;
    const n = nextMid.length;
    const cols = n + 1;
    const dp = new Int32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i -= 1) {
      const a = prevMid[i]!.norm;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (a === nextMid[j]!.norm) dp[i * cols + j] = dp[(i + 1) * cols + j + 1]! + 1;
        else dp[i * cols + j] = Math.max(dp[(i + 1) * cols + j]!, dp[i * cols + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (prevMid[i]!.norm === nextMid[j]!.norm) {
        out.push({ kind: "equal", line: nextMid[j]!.raw });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
        out.push({ kind: "delete", line: prevMid[i]!.raw });
        i += 1;
      } else {
        out.push({ kind: "add", line: nextMid[j]!.raw });
        j += 1;
      }
    }
    while (i < m) {
      out.push({ kind: "delete", line: prevMid[i]!.raw });
      i += 1;
    }
    while (j < n) {
      out.push({ kind: "add", line: nextMid[j]!.raw });
      j += 1;
    }
  } else {
    // 极端大页退回频次比对：先统计各自规范化行的出现次数，尽量对齐未变的行
    const prevCounts = new Map<string, number>();
    for (const entry of prevMid) prevCounts.set(entry.norm, (prevCounts.get(entry.norm) ?? 0) + 1);
    const nextCounts = new Map<string, number>();
    for (const entry of nextMid) nextCounts.set(entry.norm, (nextCounts.get(entry.norm) ?? 0) + 1);
    for (const entry of prevMid) {
      const rem = nextCounts.get(entry.norm) ?? 0;
      if (rem > 0) nextCounts.set(entry.norm, rem - 1);
      else out.push({ kind: "delete", line: entry.raw });
    }
    for (const entry of nextMid) {
      const rem = prevCounts.get(entry.norm) ?? 0;
      if (rem > 0) {
        prevCounts.set(entry.norm, rem - 1);
        out.push({ kind: "equal", line: entry.raw });
      } else {
        out.push({ kind: "add", line: entry.raw });
      }
    }
  }

  for (let i = next.length - suffix; i < next.length; i += 1) {
    out.push({ kind: "equal", line: next[i]!.raw });
  }
  return out;
}

function countChangeHunks(ops: DiffOp[]): number {
  let hunks = 0;
  let equalRun = Infinity;
  for (const op of ops) {
    if (op.kind === "equal") {
      equalRun += 1;
    } else {
      if (equalRun > EXCERPT_CONTEXT_LINES * 2) hunks += 1;
      equalRun = 0;
    }
  }
  return hunks;
}

interface AddHunk {
  start: number;
  end: number;
  ctxBefore: number;
  ctxAfter: number;
}

function buildAddHunks(nextOps: { kind: "equal" | "add"; line: string }[]): AddHunk[] {
  const raw: { start: number; end: number }[] = [];
  let i = 0;
  while (i < nextOps.length) {
    if (nextOps[i]!.kind !== "add") {
      i += 1;
      continue;
    }
    const start = i;
    while (i < nextOps.length && nextOps[i]!.kind === "add") i += 1;
    raw.push({ start, end: i - 1 });
  }
  const merged: AddHunk[] = [];
  for (const h of raw) {
    const prev = merged[merged.length - 1];
    if (prev && h.start - EXCERPT_CONTEXT_LINES <= prev.end + EXCERPT_CONTEXT_LINES + 1) {
      prev.end = h.end;
    } else {
      merged.push({ start: h.start, end: h.end, ctxBefore: 0, ctxAfter: 0 });
    }
  }
  return merged;
}

function renderAddHunks(
  nextOps: { kind: "equal" | "add"; line: string }[],
  hunks: AddHunk[],
  withContext: boolean,
): string {
  const hasContext = withContext && hunks.some((h) => h.ctxBefore > 0 || h.ctxAfter > 0);
  const header = hasContext ? "新增内容（含上下文）：\n" : "新增内容：\n";
  const blocks = hunks.map((h) => {
    const lines: string[] = [];
    const from = withContext ? Math.max(0, h.start - h.ctxBefore) : h.start;
    const to = withContext ? Math.min(nextOps.length - 1, h.end + h.ctxAfter) : h.end;
    for (let idx = from; idx <= to; idx += 1) {
      const op = nextOps[idx]!;
      lines.push(op.kind === "add" ? `+ ${op.line}` : `  ${op.line}`);
    }
    return lines.join("\n");
  });
  return header + blocks.join("\n...\n");
}

function trimToMax(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  const cut = text.lastIndexOf("\n", max);
  if (cut >= Math.floor(max * 0.7)) return text.slice(0, cut);
  return text.slice(0, max);
}

function appendDeletedWithinBudget(base: string, deletedLines: string[], max: number): string {
  if (!deletedLines.length) return base;
  const prefix = base ? `${base}\n\n删除的行：` : "删除的行：";
  if (prefix.length >= max) return base || trimToMax(prefix, max);
  const kept: string[] = [prefix];
  let len = prefix.length;
  for (const line of deletedLines) {
    const item = `\n- ${line}`;
    if (len + item.length > max) {
      if (kept.length === 1) {
        // 至少保留第一条被删行的前缀，避免只留下空标题
        const room = max - len - 3;
        if (room > 0) return `${prefix}\n- ${line.slice(0, room)}`;
        return base;
      }
      break;
    }
    kept.push(item);
    len += item.length;
  }
  return kept.join("");
}

/**
 * 按行比对新旧网页正文，返回变化摘要；没有实质变化时返回空字符串。
 * 只是数字、日期或时间在变的行不算变化；总长度不超过 max，超出时优先保留新增内容。
 */
export function changedExcerpt(previous: string, next: string, max = DEFAULT_EXCERPT_MAX): string {
  if (previous === next || max <= 0) return "";
  const prevLines = parsePageLines(previous);
  const nextLines = parsePageLines(next);
  const ops = diffLines(prevLines, nextLines);
  const addedCount = ops.filter((op) => op.kind === "add").length;
  const deletedLines = ops.filter((op) => op.kind === "delete").map((op) => op.line);
  if (addedCount === 0 && deletedLines.length === 0) return "";

  // 短正文且变化分散时：在放得下 max 的前提下直接交出整段新正文并标出新增行
  if (next.length <= Math.min(SHORT_PAGE_CHARS, max) && countChangeHunks(ops) >= 2 && addedCount > 0) {
    const body = ops
      .filter((op) => op.kind !== "delete")
      .map((op) => (op.kind === "add" ? `[新增] ${op.line}` : op.line))
      .join("\n");
    const parts = [`以下为更新后的页面正文（标 [新增] 的行为本次新增）：\n${body}`];
    if (deletedLines.length) parts.push(`删除的行：\n${deletedLines.map((line) => `- ${line}`).join("\n")}`);
    const full = parts.join("\n\n");
    if (full.length <= max) return full;
  }

  // 仅删除、无新增
  if (addedCount === 0) {
    return appendDeletedWithinBudget("", deletedLines, max);
  }

  // 含新增行：按「新增行 -> 上下文 -> 删除的行」的优先级组装
  const nextOps = ops.filter((op): op is { kind: "equal" | "add"; line: string } => op.kind !== "delete");
  const hunks = buildAddHunks(nextOps);
  const addedOnly = renderAddHunks(nextOps, hunks, false);
  if (addedOnly.length >= max) return trimToMax(addedOnly, max);

  // 先尝试带满上下文与全部删除行
  const fullHunks = hunks.map((h) => ({
    ...h,
    ctxBefore: Math.min(EXCERPT_CONTEXT_LINES, h.start),
    ctxAfter: Math.min(EXCERPT_CONTEXT_LINES, nextOps.length - 1 - h.end),
  }));
  const fullAdded = renderAddHunks(nextOps, fullHunks, true);
  const fullAll = appendDeletedWithinBudget(fullAdded, deletedLines, Number.MAX_SAFE_INTEGER);
  if (fullAll.length <= max) return fullAll;

  // 超出 max：保住全部新增行后，尽量为删除行留出合理余量，再把其余空间分给上下文与删除行
  const rem = max - addedOnly.length;
  const fullDeletedLen = deletedLines.length
    ? `\n\n删除的行：\n${deletedLines.map((line) => `- ${line}`).join("\n")}`.length
    : 0;
  const reservedForDeleted = deletedLines.length ? Math.min(fullDeletedLen, Math.floor(rem / 2)) : 0;
  const contextLimit = max - reservedForDeleted;

  const chosen = hunks.map((h) => ({ ...h }));
  for (let i = 0; i < chosen.length; i += 1) {
    const h = chosen[i]!;
    const prevEnd = i > 0 ? chosen[i - 1]!.end + chosen[i - 1]!.ctxAfter : -1;
    const nextStart = i + 1 < chosen.length ? chosen[i + 1]!.start : nextOps.length;
    if (h.start - 1 > prevEnd) {
      const candidate = chosen.map((item, idx) => (idx === i ? { ...item, ctxBefore: EXCERPT_CONTEXT_LINES } : item));
      if (renderAddHunks(nextOps, candidate, true).length <= contextLimit) h.ctxBefore = EXCERPT_CONTEXT_LINES;
    }
    if (h.end + 1 < nextStart) {
      const candidate = chosen.map((item, idx) => (idx === i ? { ...item, ctxAfter: EXCERPT_CONTEXT_LINES } : item));
      if (renderAddHunks(nextOps, candidate, true).length <= contextLimit) h.ctxAfter = EXCERPT_CONTEXT_LINES;
    }
  }

  const bodyWithContext = renderAddHunks(nextOps, chosen, true);
  return appendDeletedWithinBudget(bodyWithContext, deletedLines, max);
}
