/**
 * 回复正文里的卡片：`<card …>…</card>`，里面是 Markdown 加组件标签（写法规格见票 408 的 syntax.md）。
 * 服务端在回复写完时用它切出卡片、给交互卡片建记录、把写法问题告诉模型；网页用它把一条回复按顺序显示成「气泡 → 卡片 → 气泡」。
 * 输出直接是 shared/cards.ts 的卡片 JSON，组件名对齐 407（stat、badge、item、progress、callout…）。
 *
 * 宽松原则：写错了不吃亏——能用的部分照常显示，问题记进 issues；不认识的属性忽略，漏了结束标签到结尾补上，
 * 解析不了的部分当普通文字。只有 T 写法；另外代码块里只有一张 `<card>…</card>`、没有别的内容时也当卡片（模型常这么包）。
 */
import type { Card, CardActionResult, CardBadge, CardBadgeTone, CardBarItem, CardBars, CardButton, CardCalloutTone, CardElement, CardInlineSource, CardItem, CardShare, CardShareItem, CardShareStyle, CardStat, CardStatTone, CardState, CardTable, CardText, CardTextWithBadges, CardTimeline, CardTimelineEvent, CardTrend, CardTrendPoint, CardTrendSeries, CardTrendStyle } from "./types.ts";

/** 内部选项值：选择题开启 allow-custom 且用户选择「自己写」时使用。 */
export const CUSTOM_OPTION_VALUE = "__custom__";

export interface CardIssue {
  severity: "warning" | "error";
  code: string;
  /** 给模型看的说明：哪里写错了、该怎么写 */
  message: string;
}

/** 回复切开的一段：文字照旧是气泡，卡片用 CardView。 */
export type ReplySegment =
  | { type: "text"; text: string }
  | {
      type: "card";
      card: Card;
      issues: CardIssue[];
      /** 还在写：没闭合、最后一个标签可能没写完 */
      streaming: boolean;
      /** 卡片是否真的闭合（写了 </card> 或自闭合 <card …/>） */
      closed: boolean;
      /** 解析或自动修复是否影响了字段、按钮等交互语义；为 true 时交互部分只读、不建记录 */
      interactionBroken: boolean;
      /** 这张卡在回复里的原文摘要，用来与记录里的 source 核对归属 */
      digest: string;
    };

export interface ParsedReply {
  segments: ReplySegment[];
  issues: CardIssue[];
  /** 流式：正文末尾是半截 `<ca` / ```xm 这样的开头，先不进气泡，等写完再定 */
  pending: boolean;
}

export interface ParseReplyOptions {
  /** 回复还在生成：末尾没闭合的卡片先出已经写完的部分，不报缺结束标签 */
  streaming?: boolean;
}

type AttrMap = Record<string, string | true>;

interface ScannedTag {
  name: string;
  rawName: string;
  attrs: AttrMap;
  selfClosing: boolean;
  end: number;
  raw: string;
}

/** 卡片里能用的图标（web/src/icons.tsx 的名字）；速查里列的常用几个在前。生造的名字忽略并记一条。 */
export const CARD_ICONS = [
  "check", "alert", "clock", "user", "doc", "file", "star", "info",
  "folder", "table", "code", "globe", "mail", "cal", "bell", "lock", "key", "server", "chart", "tasks", "image", "dl", "retry", "book", "term", "bulb", "layers", "archive", "storage", "backup",
] as const;
const CARD_ICON_SET = new Set<string>(CARD_ICONS);
const ICON_ALIASES: Record<string, string> = {
  link: "out", calendar: "cal", warning: "alert", download: "dl", document: "doc", terminal: "term", settings: "gear",
  refresh: "retry", list: "tasks", photo: "image", done: "check", error: "alert", time: "clock",
};

const HTTP_URL = /^https?:\/\//i;
const IMAGE_URL = /^(?:https:\/\/|data:image\/)/i;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const IMAGE_LINE = /^\s*!\[([^\]]*)\]\((\S+?)\)\s*$/;
const HR_LINE = /^\s*(-{3,}|\*{3,}|_{3,})\s*$/;
/** 标题行后面一行像副标题的才算副标题：不是别的块的开始 */
const BLOCK_START = /^\s*(#|[-*+]\s|\d+[.)]\s|\||>|```|~~~|!\[|---|<\w|\+\+\+)/;
/** 卡片开头的前缀：`<`、`<c`、`<ca`… 或 ```、```x、```xm…（流式时先不进气泡） */
const PARTIAL_FENCE = /^\s*`{1,3}[a-z]*$/i;
const HAS_CARD_TAG = /<card(?=[\s/>]|$)/i;

/** 正文里是否可能包含卡片标签（大小写不敏感），流式和落定共用同一入口判定。 */
export function mayHaveInlineCards(text: string): boolean {
  return HAS_CARD_TAG.test(text);
}

/** 计算卡片原文切片的稳定摘要（前后端共用、同步无依赖），用于核对记录与回复里的哪张卡对应。 */
export function inlineCardDigest(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, "\n").trim();
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < normalized.length; i += 1) {
    const code = normalized.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}-${normalized.length}`;
}

/** 核对卡片记录的来源定位是否与当前回复位置和原文摘要完全一致。 */
export function inlineCardRecordMatches(record: Pick<CardState, "source">, expected: CardInlineSource): boolean {
  const src = record.source;
  if (!src) return false;
  return src.itemId === expected.itemId && src.cardIndex === expected.cardIndex && src.digest === expected.digest;
}

/**
 * 消息条目缺少 cards 对应表（如写 hob.item.update 前进程退出）时，
 * 严格按来源消息 id、卡片位置和原文摘要三项补齐对应关系，不凭次序猜。
 */
export function recoverInlineCards(
  itemId: string,
  text: string,
  candidates: readonly (Pick<CardState, "source"> & { id: string })[],
): (string | null)[] | undefined {
  if (!candidates.length || !mayHaveInlineCards(text)) return undefined;
  const forItem = candidates.filter((card) => card.source?.itemId === itemId);
  if (!forItem.length) return undefined;
  const cardSegments = parseReply(text).segments.filter(
    (s): s is Extract<ReplySegment, { type: "card" }> => s.type === "card",
  );
  if (!cardSegments.length) return undefined;
  const recovered = cardSegments.map((seg, cardIndex) => {
    if (!cardSegmentCanActivate(seg) || !cardNeedsRecord(seg.card)) return null;
    const match = forItem.find((card) => inlineCardRecordMatches(card, { itemId, cardIndex, digest: seg.digest }));
    return match ? match.id : null;
  });
  return recovered.some((id) => id !== null) ? recovered : undefined;
}

const BADGE_TONES: Record<string, CardBadgeTone> = {
  success: "success", active: "active", info: "active", running: "active", ok: "success", good: "success", green: "success", done: "success", 完成: "success", 成功: "success", 进行中: "active",
  warning: "warning", warn: "warning", pending: "warning", yellow: "warning", amber: "warning", orange: "warning", 提醒: "warning", 警告: "warning", 待确认: "warning",
  danger: "danger", error: "danger", fail: "danger", failed: "danger", bad: "danger", red: "danger", 失败: "danger", 风险: "danger",
  neutral: "neutral", default: "neutral", gray: "neutral", grey: "neutral", muted: "neutral", 中性: "neutral",
};
const STAT_TONES: Record<string, CardStatTone> = {
  good: "good", ok: "good", positive: "good", success: "good", up: "good", green: "good", 好: "good",
  bad: "bad", negative: "bad", danger: "bad", error: "bad", fail: "bad", down: "bad", red: "bad", 坏: "bad",
  neutral: "neutral", default: "neutral", normal: "neutral", gray: "neutral", grey: "neutral", 中性: "neutral",
};
const CALLOUT_TONES: Record<string, CardCalloutTone> = {
  info: "info", note: "info", tip: "info", blue: "info", 信息: "info", 提示: "info",
  warning: "warning", warn: "warning", caution: "warning", yellow: "warning", amber: "warning", 提醒: "warning", 警告: "warning",
  danger: "danger", error: "danger", risk: "danger", critical: "danger", red: "danger", 风险: "danger", 危险: "danger",
};

/** `<card>` 和各组件认识的属性；别的忽略并记一条，帮模型下次写对。 */
const KNOWN_ATTRS: Record<string, Set<string>> = {
  card: new Set(["title", "subtitle", "badge", "tone", "badge-tone"]),
  stat: new Set(["label", "value", "note", "unit", "tone", "trend"]),
  badge: new Set(["tone", "text"]),
  item: new Set(["title", "sub", "description", "icon", "thumb", "badge", "tone", "value"]),
  progress: new Set(["label", "steps", "current", "value", "total", "unit"]),
  share: new Set(["title", "unit", "total-label", "style"]),
  part: new Set(["label", "value", "sub", "note", "description"]),
  trend: new Set(["title", "unit", "style", "type", "labels", "values", "label"]),
  series: new Set(["label", "name", "title", "values", "unit", "labels"]),
  point: new Set(["label", "name", "value", "series", "unit"]),
  bars: new Set(["title", "unit", "sort", "order", "labels"]),
  timeline: new Set(["title"]),
  event: new Set(["time", "when", "at", "date", "title", "sub", "note", "description", "label", "tone"]),
  callout: new Set(["tone", "title"]),
  columns: new Set(["weights"]),
  col: new Set(),
  details: new Set(["open"]),
  summary: new Set(),
  button: new Set(["primary", "danger", "ghost", "text", "submit", "url", "action"]),
  input: new Set(["name", "label", "type", "placeholder", "default", "min", "max", "required"]),
  choice: new Set(["name", "label", "options", "default", "multiple", "display", "allow-custom", "required", "placeholder"]),
  date: new Set(["name", "label", "default", "required"]),
  time: new Set(["name", "label", "default", "required"]),
  datetime: new Set(["name", "label", "default", "required"]),
  toggle: new Set(["name", "label", "checked"]),
};

function normalizeAttrKey(key: string): string {
  return key.trim().toLowerCase().replace(/_/g, "-");
}

/** 解析标签上的属性：`名="值"`、`名='值'`、`名=“值”`、不带空格的裸值、光写名字的开关。 */
export function parseAttrs(raw: string): AttrMap {
  const out: AttrMap = {};
  let i = 0;
  const len = raw.length;
  while (i < len) {
    while (i < len && /\s/.test(raw[i]!)) i += 1;
    if (i >= len || raw[i] === "/" || raw[i] === ">") break;
    const keyStart = i;
    while (i < len && /[\w:-]/.test(raw[i]!)) i += 1;
    const key = raw.slice(keyStart, i);
    if (!key) { i += 1; continue; }
    while (i < len && /\s/.test(raw[i]!)) i += 1;
    if (raw[i] !== "=") { out[normalizeAttrKey(key)] = true; continue; }
    i += 1;
    while (i < len && /\s/.test(raw[i]!)) i += 1;
    if (i >= len) { out[normalizeAttrKey(key)] = ""; break; }
    const q = raw[i]!;
    if (q === '"' || q === "'" || q === "“") {
      const closeQ = q === "“" ? "”" : q;
      i += 1;
      let val = "";
      while (i < len && raw[i] !== closeQ) {
        if (raw[i] === "\\" && i + 1 < len && raw[i + 1] === closeQ) { val += closeQ; i += 2; continue; }
        val += raw[i]!;
        i += 1;
      }
      if (i < len && raw[i] === closeQ) i += 1;
      out[normalizeAttrKey(key)] = val;
    } else {
      const valStart = i;
      while (i < len && !/[\s/>]/.test(raw[i]!)) i += 1;
      out[normalizeAttrKey(key)] = raw.slice(valStart, i);
    }
  }
  return out;
}

const attrStr = (attrs: AttrMap, ...keys: string[]): string | undefined => {
  for (const k of keys) {
    const v = attrs[k];
    if (typeof v === "string") return v;
  }
  return undefined;
};

const attrNum = (attrs: AttrMap, ...keys: string[]): number | undefined => {
  const s = attrStr(attrs, ...keys);
  if (s === undefined || s.trim() === "") return undefined;
  const n = Number(s.trim());
  return Number.isFinite(n) ? n : undefined;
};

const attrFlag = (attrs: AttrMap, ...keys: string[]): boolean => {
  for (const k of keys) {
    const v = attrs[k];
    if (v === true || v === "true" || v === "1" || v === "") return true;
  }
  return false;
};

const trim = (s: string | undefined): string | undefined => {
  const t = s?.trim();
  return t ? t : undefined;
};

/** 卡片里的文本（字符串或 { content }）取成普通字符串。 */
const textOf = (value: CardText | undefined): string => (typeof value === "string" ? value : value?.content ?? "");

const splitPipe = (raw: string | undefined): string[] =>
  raw ? raw.split(/\s*\|\s*/).map((s) => s.trim()).filter(Boolean) : [];

/** 从 text[start]（是 `<`）起读一个开头的标签；没读到 `>` 就返回 null（半截）。 */
function scanTagAt(src: string, start: number): ScannedTag | null {
  if (src[start] !== "<") return null;
  const nameMatch = src.slice(start + 1).match(/^([A-Za-z][\w-]*)(?=[\s/>]|$)/);
  if (!nameMatch) return null;
  const rawName = nameMatch[1]!;
  const name = rawName.toLowerCase();
  let i = start + 1 + rawName.length;
  const len = src.length;
  let quote: string | null = null;
  while (i < len) {
    const ch = src[i]!;
    if (quote) {
      const closeQ = quote === "“" ? "”" : quote;
      if (ch === "\\" && i + 1 < len && src[i + 1] === closeQ) { i += 2; continue; }
      if (ch === closeQ) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "“") { quote = ch; i += 1; continue; }
    if (ch === ">") {
      const inner = src.slice(start + 1 + rawName.length, i);
      const selfClosing = /\/\s*$/.test(inner);
      return {
        name,
        rawName,
        attrs: parseAttrs(selfClosing ? inner.replace(/\/\s*$/, "") : inner),
        selfClosing,
        end: i + 1,
        raw: src.slice(start, i + 1),
      };
    }
    i += 1;
  }
  return null;
}

function matchCloseTagAt(src: string, index: number, name?: string): { name: string; end: number } | null {
  if (src[index] !== "<" || src[index + 1] !== "/") return null;
  const m = src.slice(index + 2).match(/^([A-Za-z][\w-]*)\s*>/);
  if (!m) return null;
  const found = m[1]!.toLowerCase();
  if (name && found !== name) return null;
  return { name: found, end: index + 2 + m[0].length };
}

/** 一段正文里的围栏和行内反引号走到哪儿算完：扫标签时跳过它们，代码里的 `<` 不算标签。 */
class CodeTracker {
  fence: string | null = null;
  fenceLen = 0;
  ticks = 0;
  constructor(readonly src: string) {}
  /** 在行首（或 i 是开头）看是不是围栏的开始或结束 */
  line(i: number): { handled: boolean; next: number } {
    if (this.ticks !== 0 || !this.atLineStart(i)) return { handled: false, next: i };
    const lineEnd = this.src.indexOf("\n", i);
    const line = lineEnd === -1 ? this.src.slice(i) : this.src.slice(i, lineEnd);
    const fm = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fm) {
      const ch = fm[1]![0]!;
      const count = fm[1]!.length;
      if (!this.fence) { this.fence = ch; this.fenceLen = count; return { handled: true, next: lineEnd === -1 ? this.src.length : lineEnd + 1 }; }
      if (ch === this.fence && count >= this.fenceLen && fm[2]!.trim() === "") { this.fence = null; this.fenceLen = 0; }
      return { handled: true, next: lineEnd === -1 ? this.src.length : lineEnd + 1 };
    }
    if (this.fence) return { handled: true, next: lineEnd === -1 ? this.src.length : lineEnd + 1 };
    return { handled: false, next: i };
  }
  atLineStart(i: number): boolean {
    return i === 0 || this.src[i - 1] === "\n";
  }
  /** 在非行首、非围栏里遇到反引号：数几个，开或关行内代码 */
  backtick(i: number): number {
    let n = 0;
    while (i + n < this.src.length && this.src[i + n] === "`") n += 1;
    if (this.ticks === 0) this.ticks = n;
    else if (n === this.ticks) this.ticks = 0;
    return n;
  }
  /** 行内代码跨过空行就当它断了 */
  newline(i: number): void {
    if (this.ticks > 0 && this.src[i + 1] === "\n") this.ticks = 0;
  }
  get inCode(): boolean {
    return this.fence !== null || this.ticks > 0;
  }
}

/**
 * 从 from 起找和开标签配对的 `</name>`：同名标签嵌套计数，跳过围栏和行内代码里的。
 * 没找到就到结尾（closed 为 false）。
 */
/**
 * 卡片从 from 起到哪里结束：`</card>`；没等到就到回复结尾（流式里还在写）；
 * 下一张卡片直接开头了（上一张漏了 `</card>`）就在它前面截断，记 beforeNext。
 */
function findCardEnd(src: string, from: number): { body: string; end: number; closed: boolean; beforeNext: boolean } {
  const code = new CodeTracker(src);
  let i = from;
  const len = src.length;
  while (i < len) {
    const line = code.line(i);
    if (line.handled) { i = line.next; continue; }
    if (code.fence) { i += 1; continue; }
    if (src[i] === "`") { i += code.backtick(i); continue; }
    if (code.ticks > 0) { code.newline(i); i += 1; continue; }
    if (src[i] === "<") {
      const close = matchCloseTagAt(src, i, "card");
      if (close) return { body: src.slice(from, i), end: close.end, closed: true, beforeNext: false };
      const open = scanTagAt(src, i);
      if (open?.name === "card") return { body: src.slice(from, i).replace(/\n$/, ""), end: i, closed: false, beforeNext: true };
    }
    i += 1;
  }
  return { body: src.slice(from), end: len, closed: false, beforeNext: false };
}

/** 带子项的容器里，哪些子标签不算「下一个块级组件」（漏了结束标签时不在子项前截断）。 */
const CHILD_TAGS_OF: Record<string, string[]> = {
  share: ["part", "item", "slice"],
  chart: ["part", "item", "slice", "series", "point"],
  pie: ["part", "item", "slice"],
  donut: ["part", "item", "slice"],
  trend: ["series", "point"],
  line: ["series", "point"],
  trendline: ["series", "point"],
  bars: ["part", "item", "bar"],
  bar: ["part", "item", "bar"],
  ranking: ["part", "item", "bar"],
  timeline: ["event", "item", "step"],
  events: ["event", "item", "step"],
};

function findMatchingClose(src: string, from: number, name: string, streaming = false): { body: string; end: number; closed: boolean } {
  const code = new CodeTracker(src);
  let depth = 1;
  let i = from;
  const len = src.length;
  while (i < len) {
    const line = code.line(i);
    if (line.handled) { i = line.next; continue; }
    if (code.fence) { i += 1; continue; }
    if (src[i] === "`") { i += code.backtick(i); continue; }
    if (code.ticks > 0) { code.newline(i); i += 1; continue; }
    if (src[i] === "<") {
      const close = matchCloseTagAt(src, i, name);
      if (close) {
        depth -= 1;
        if (depth === 0) return { body: src.slice(from, i), end: close.end, closed: true };
        i = close.end;
        continue;
      }
      const open = scanTagAt(src, i);
      if (open && open.name === name && !open.selfClosing) { depth += 1; i = open.end; continue; }
    }
    i += 1;
  }
  // 没等到结束标签：在下一个块级组件前截断（后面那些不属于这个容器，不管是在写还是写完了）
  if (name !== "card") {
    // 这些容器的子标签不算「下一个块级组件」：漏了结束标签时别在子项前截断
    const childTags = CHILD_TAGS_OF[name];
    const re = childTags
      ? new RegExp(`\\n[ \\t]*<(?!\\/?(?:${childTags.join("|")})(?=[\\s/>]))[a-z][\\w-]*(?=[\\s/>])`, "i")
      : /\n[ \t]*<[a-z][\w-]*(?=[\s/>])/i;
    const cut = src.slice(from).search(re);
    if (cut > 0) return { body: src.slice(from, from + cut), end: from + cut, closed: false };
  }
  return { body: src.slice(from), end: len, closed: false };
}

/** 流式时把卡片正文末尾没写完的标签切掉：最后一个 `<` 后面没有 `>`，且不在行内代码里。 */
function trimPartialTag(body: string): string {
  const lastLt = body.lastIndexOf("<");
  if (lastLt === -1 || body.indexOf(">", lastLt) !== -1) return body;
  const lineStart = body.lastIndexOf("\n", lastLt) + 1;
  const ticks = (body.slice(lineStart, lastLt).match(/`/g) ?? []).length;
  if (ticks % 2 !== 0) return body;
  const frag = body.slice(lastLt);
  // 像标签开头的才切；`a < b` 这类数学写法留着
  if (/^<\/?[A-Za-z][^<>]*$/s.test(frag) || frag === "<" || /^<\/?$/s.test(frag)) return body.slice(0, lastLt);
  return body;
}

/** 流式时正文末尾是不是半截卡片开头（`<`、`<ca`、`<card title="x`、```xm）：是就先不进气泡。返回要扣掉的开头位置，-1 表示不用。 */
export function pendingCardStart(tail: string): number {
  const lastLt = tail.lastIndexOf("<");
  if (lastLt !== -1 && tail.indexOf(">", lastLt) === -1) {
    const lineStart = tail.lastIndexOf("\n", lastLt) + 1;
    const ticks = (tail.slice(lineStart, lastLt).match(/`/g) ?? []).length;
    // 像卡片开头的才算：`<`、`<c`、`<ca`、`<car`、`<card`、`<card title="x`（别的标签不扣，照常进气泡）
    if (ticks % 2 === 0 && /^<\/?c?(?:a(?:r(?:d(?=[\s/>]|$)[\s\S]*)?)?)?$/i.test(tail.slice(lastLt))) return lastLt;
  }
  const lastNl = tail.lastIndexOf("\n");
  const lastLine = tail.slice(lastNl + 1);
  if (PARTIAL_FENCE.test(lastLine)) return lastNl + 1;
  return -1;
}

interface Block {
  kind: "text" | "card";
  text?: string;
  attrs?: AttrMap;
  body?: string;
  raw?: string;
  closed?: boolean;
  beforeNext?: boolean;
}

/** 把回复切成文字和卡片：`<card>…</card>`，或只装了一张卡片的代码块。代码块和行内代码里的 `<card>` 不算。 */
function splitBlocks(source: string, streaming: boolean): { blocks: Block[]; pending: boolean } {
  const src = source.replace(/\r\n?/g, "\n");
  const blocks: Block[] = [];
  let pending = false;
  const pushText = (chunk: string) => {
    if (!chunk) return;
    const prev = blocks.at(-1);
    if (prev?.kind === "text") prev.text = (prev.text ?? "") + chunk;
    else blocks.push({ kind: "text", text: chunk });
  };
  const code = new CodeTracker(src);
  let i = 0;
  let textStart = 0;
  const len = src.length;
  while (i < len) {
    const line = code.line(i);
    if (line.handled) {
      // 围栏开始：看看这个代码块是不是只装了一张卡片（流式时要等闭合）
      if (code.fence && line.next > i) {
        const close = findFenceEnd(src, line.next, code.fence!, code.fenceLen);
        const inner = src.slice(line.next, close?.bodyEnd ?? len).trim();
        const lowerInner = inner.toLowerCase();
        const looksLikeCard = lowerInner.startsWith("<card") || "<card".startsWith(lowerInner) || /^<card[")\s][\s\S]*/i.test(inner);
        if (close && looksLikeCard) {
          const parsed = cardOnlyInFence(inner);
          if (parsed && (!streaming || close.closed)) {
            pushText(src.slice(textStart, i));
            blocks.push({ ...parsed, raw: src.slice(i, close.end) });
            code.fence = null;
            code.fenceLen = 0;
            i = close.end;
            textStart = i;
            continue;
          }
        }
        // 流式里还没闭合、看起来在包一张卡片：整块先扣住，等写完再定
        if (close && !close.closed && streaming && looksLikeCard) {
          pushText(src.slice(textStart, i));
          textStart = len;
          pending = true;
          i = len;
          break;
        }
      }
      i = line.next;
      continue;
    }
    if (code.fence) { i += 1; continue; }
    if (src[i] === "`") { i += code.backtick(i); continue; }
    if (code.ticks > 0) { code.newline(i); i += 1; continue; }
    if (src[i] === "<") {
      const open = scanTagAt(src, i);
      if (open?.name === "card") {
        const found = open.selfClosing ? { body: "", end: open.end, closed: true, beforeNext: false } : findCardEnd(src, open.end);
        pushText(src.slice(textStart, i));
        blocks.push({ kind: "card", attrs: open.attrs, body: found.body, raw: src.slice(i, found.end), closed: found.closed, beforeNext: found.beforeNext });
        i = found.end;
        textStart = i;
        continue;
      }
    }
    i += 1;
  }
  let tail = src.slice(textStart);
  if (streaming) {
    const cut = pendingCardStart(tail);
    if (cut !== -1) {
      tail = tail.slice(0, cut);
      pending = true;
    }
  }
  pushText(tail);
  return { blocks, pending };
}

/** 从 bodyStart 起找围栏的结束行；返回 null 表示到结尾都没闭合（流式中）。 */
function findFenceEnd(src: string, bodyStart: number, ch: string, count: number): { bodyEnd: number; end: number; closed: boolean } | null {
  let i = bodyStart;
  const re = new RegExp(`^\\s*${ch === "`" ? "`{3,}" : "~{3,}"}\\s*$`);
  while (i < src.length) {
    const lineEnd = src.indexOf("\n", i);
    const line = lineEnd === -1 ? src.slice(i) : src.slice(i, lineEnd);
    const m = line.match(re);
    if (m && m[0].trim().length >= count) {
      return { bodyEnd: i, end: lineEnd === -1 ? src.length : lineEnd + 1, closed: true };
    }
    if (lineEnd === -1) break;
    i = lineEnd + 1;
  }
  return { bodyEnd: src.length, end: src.length, closed: false };
}

/** 代码块里的内容是不是只有一张 `<card>…</card>`（前后空白不算，没写 `</card>` 也算）：是就当卡片，不然照旧当代码。 */
function cardOnlyInFence(inner: string): Block | null {
  const m = inner.match(/^<card(\s[^>]*)?\/\s*$/i);
  if (m) return { kind: "card", attrs: parseAttrs(m[1] ?? ""), body: "", closed: true };
  const open = inner.match(/^<card(\s[^>]*)?>\n?([\s\S]*)$/i);
  if (!open) return null;
  // 卡片闭合了、后面还跟着别的东西：这个代码块装的不只是一张卡片，照旧当代码
  if (/<\/card>[\s\S]*\S/.test(open[2]!)) return null;
  const closed = /<\/card>\s*$/i.test(open[2]!);
  const body = closed ? open[2]!.replace(/<\/card>\s*$/i, "") : open[2]!;
  return { kind: "card", attrs: parseAttrs(open[1] ?? ""), body, closed };
}

interface Ctx {
  issues: CardIssue[];
  streaming: boolean;
  auto: number;
  interactionBroken: boolean;
}

function issue(ctx: Ctx, code: string, message: string, severity: CardIssue["severity"] = "warning"): void {
  ctx.issues.push({ severity, code, message });
}

function unknownAttrs(ctx: Ctx, tag: string, attrs: AttrMap): void {
  const allowed = KNOWN_ATTRS[tag] ?? new Set<string>();
  const unknown = Object.keys(attrs).filter((k) => !allowed.has(k));
  if (unknown.length) issue(ctx, "unknown_attr", `<${tag}> 有不认识的属性：${unknown.join("、")}，已忽略`);
}

function badgeTone(ctx: Ctx, raw: string | undefined, tag: string): CardBadgeTone {
  if (!raw) return "neutral";
  const key = raw.trim().toLowerCase();
  const mapped = BADGE_TONES[key];
  if (!mapped) {
    issue(ctx, "invalid_tone", `<${tag}> 的 tone="${raw}" 不认识，按 neutral 显示（可选 success、active、warning、danger、neutral）`);
    return "neutral";
  }
  return mapped;
}

/** 徽标的语气：认识的归一，不认识的当 neutral（行内徽标渲染时用，不记 issue）。 */
export function badgeToneName(raw: string | undefined): CardBadgeTone {
  const key = raw?.trim().toLowerCase();
  return (key ? BADGE_TONES[key] : undefined) ?? "neutral";
}

function statTrend(ctx: Ctx, raw: string | undefined): number[] | undefined {
  const trimmed = trim(raw);
  if (!trimmed) return undefined;
  if (!ctx.streaming && (/[|｜,，;；]\s*[|｜,，;；]|^[|｜,，;；]|[|｜,，;；]$/.test(trimmed))) {
    issue(ctx, "stat_trend_empty_slot", `<stat> 的 trend 里有空位（${trimmed}），可能改变数值对应的位置；请去掉空位或改用列表`);
    ctx.interactionBroken = true;
  }
  const tokens = trimmed.split(/[|｜,，;；\s]+/).map((item) => item.trim()).filter(Boolean);
  const values = tokens.map((token) => parseNumericToken(token)?.num);
  const bad = tokens.filter((_, idx) => values[idx] === undefined);
  if (bad.length) {
    issue(ctx, "stat_trend_invalid", `<stat> 的 trend 里有不是数字的（${bad.join("、")}），已忽略；写成 trend="12,15,11,18"`);
    return undefined;
  }
  if (values.length < 3) {
    issue(ctx, "stat_trend_short", `<stat> 的 trend 只有 ${values.length} 个点，少于 3 个不画走势线；要画就写近 3 期以上，趋势长就写进 <trend>`);
    return undefined;
  }
  return values as number[];
}

function statTone(ctx: Ctx, raw: string | undefined): CardStatTone {
  if (!raw) return "neutral";
  const mapped = STAT_TONES[raw.trim().toLowerCase()];
  if (!mapped) {
    issue(ctx, "invalid_tone", `<stat> 的 tone="${raw}" 不认识，按 neutral 显示（可选 good、bad、neutral）`);
    return "neutral";
  }
  return mapped;
}

function calloutTone(ctx: Ctx, raw: string | undefined): CardCalloutTone {
  if (!raw) return "info";
  const mapped = CALLOUT_TONES[raw.trim().toLowerCase()];
  if (!mapped) {
    issue(ctx, "invalid_tone", `<callout> 的 tone="${raw}" 不认识，按 info 显示（可选 info、warning、danger）`);
    return "info";
  }
  return mapped;
}

function icon(ctx: Ctx, raw: string | undefined): string | undefined {
  const name = trim(raw)?.toLowerCase();
  if (!name) return undefined;
  const resolved = ICON_ALIASES[name] ?? name;
  if (!CARD_ICON_SET.has(resolved)) {
    issue(ctx, "unknown_icon", `<item> 的 icon="${name}" 不在 Hob 的图标集里，已忽略。常用的有：${CARD_ICONS.slice(0, 8).join("、")}`);
    return undefined;
  }
  return resolved;
}

function stripInline(s: string): string {
  return s.replace(/\*\*(.+?)\*\*|__(.+?)__|`([^`]+)`|\*(.+?)\*/g, (_m, a: string | undefined, b: string | undefined, c: string | undefined, d: string | undefined) => a ?? b ?? c ?? d ?? "").trim();
}

function splitCells(line: string): string[] {
  return line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
}

/** 表格单元格：文字、徽标（可混写）都行；整格只有一颗徽标就给徽标，混写按先后排。 */
function tableCell(raw: string, ctx: Ctx): string | CardBadge | CardTextWithBadges {
  const parts: Array<string | CardBadge> = [];
  let out = "";
  const flushText = () => {
    if (!out) return;
    const text = stripInline(out);
    out = "";
    if (text) parts.push(text);
  };
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === "<") {
      const open = scanTagAt(raw, i);
      if (open?.name === "badge") {
        unknownAttrs(ctx, "badge", open.attrs);
        let label = trim(attrStr(open.attrs, "text")) ?? "";
        let next = open.end;
        if (!open.selfClosing) {
          const close = findMatchingClose(raw, open.end, "badge");
          label = close.body.trim() || label;
          next = close.end;
        }
        if (label) {
          flushText();
          parts.push({ tag: "badge", text: label, tone: badgeTone(ctx, attrStr(open.attrs, "tone"), "badge") });
        } else {
          // 空的徽标当没写
          out += "";
        }
        i = next;
        continue;
      }
    }
    out += raw[i]!;
    i += 1;
  }
  flushText();
  if (!parts.length) return "";
  if (parts.length === 1) return parts[0]!;
  // 只有文字（中间夹了空徽标之类）时还是一句话
  if (parts.every((part) => typeof part === "string")) return parts.join("");
  return { tag: "text_with_badges", parts };
}

/** 普通 Markdown 段：GFM 表格转 table，单独一行的图片转 img，单独一行 --- 转 hr，其余留给 markdown。 */
function parseProse(md: string, ctx: Ctx): CardElement[] {
  const lines = md.split("\n");
  const out: CardElement[] = [];
  let buf: string[] = [];
  let fence: string | null = null;
  const flush = () => {
    const content = buf.join("\n").trim();
    if (content) out.push({ tag: "markdown", content });
    buf = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const fm = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      buf.push(line);
      if (fm && fm[1]![0] === fence) fence = null;
      continue;
    }
    if (fm) { fence = fm[1]![0]!; buf.push(line); continue; }
    if (TABLE_ROW.test(line) && TABLE_SEP.test(lines[index + 1] ?? "")) {
      flush();
      const headers = splitCells(line);
      const aligns = splitCells(lines[index + 1]!);
      const rows: Record<string, unknown>[] = [];
      index += 2;
      while (index < lines.length && TABLE_ROW.test(lines[index]!)) {
        const cells = splitCells(lines[index]!);
        const row: Record<string, unknown> = {};
        headers.forEach((_, col) => { row[`c${col}`] = tableCell(cells[col] ?? "", ctx); });
        rows.push(row);
        index += 1;
      }
      index -= 1;
      out.push({
        tag: "table",
        columns: headers.map((header, col) => ({ name: `c${col}`, display_name: stripInline(header) || " ", ...(aligns[col]?.endsWith(":") && !aligns[col]!.startsWith(":") ? { align: "right" as const } : {}) })),
        rows,
      } as CardTable & { columns: Array<{ name: string; display_name: CardText; align?: "right" }> });
      continue;
    }
    const img = line.match(IMAGE_LINE);
    if (img) {
      if (IMAGE_URL.test(img[2]!)) { flush(); out.push({ tag: "img", src: img[2]!, alt: img[1] || "图片" }); }
      else {
        issue(ctx, "invalid_image_url", `图片地址「${img[2]}」不是 https://，按普通文字显示`);
        buf.push(line);
      }
      continue;
    }
    if (HR_LINE.test(line) && !buf.at(-1)?.trim()) { flush(); out.push({ tag: "hr" }); continue; }
    buf.push(line);
  }
  flush();
  return out;
}

function childrenOf(el: CardElement): CardElement[] {
  if (el.tag === "form" || el.tag === "collapsible_panel" || el.tag === "interactive_container") return el.elements;
  if (el.tag === "column_set") return el.columns.flatMap((c) => c.elements);
  return [];
}

type Field = Extract<CardElement, { tag: "input" | "select_static" | "multi_select_static" | "date_picker" | "picker_time" | "picker_datetime" | "checker" | "overflow" }>;
type Button = Extract<CardElement, { tag: "button" }>;

const isField = (el: CardElement): el is Field =>
  ["input", "select_static", "multi_select_static", "date_picker", "picker_time", "picker_datetime", "checker", "overflow"].includes(el.tag);

export type CardButtonAction =
  | { kind: "link"; url: string }
  | { kind: "invalid_link"; rawUrl: string }
  | { kind: "action" };

/** 按钮的统一行为判定：分类和点击共用。链接优先于 submit，无效链接保留链接意图，不当作回话动作。 */
export function cardButtonAction(button: Pick<CardButton, "behaviors" | "invalid_url">): CardButtonAction {
  if (typeof button.invalid_url === "string") {
    return { kind: "invalid_link", rawUrl: button.invalid_url };
  }
  const url = button.behaviors?.find((b) => b.type === "open_url")?.default_url;
  if (url !== undefined) {
    return HTTP_URL.test(url) ? { kind: "link", url } : { kind: "invalid_link", rawUrl: url };
  }
  return { kind: "action" };
}

const isActionButton = (button: Button): boolean =>
  cardButtonAction(button).kind === "action";

/** 递归收集字段和按钮 */
function collect(elements: CardElement[], fields: Field[], buttons: Button[]): void {
  for (const el of elements) {
    if (isField(el)) fields.push(el);
    if (el.tag === "button") buttons.push(el);
    if (el.tag === "item" && el.button) buttons.push(el.button);
    collect(childrenOf(el), fields, buttons);
  }
}

function nextAutoName(ctx: Ctx): string {
  ctx.auto += 1;
  return `f${ctx.auto}`;
}

function fieldName(ctx: Ctx, attrs: AttrMap, tag: string): string {
  const explicit = trim(attrStr(attrs, "name"));
  const name = explicit ?? nextAutoName(ctx);
  if (!explicit) issue(ctx, "missing_field_name", `<${tag}> 没写 name，已自动补为 ${name}；交回来的结果按 name 对应，写一个看得懂的名字`);
  return name;
}

function buildButton(ctx: Ctx, attrs: AttrMap, inner: string): CardElement | null {
  unknownAttrs(ctx, "button", attrs);
  const label = trim(inner) ?? trim(attrStr(attrs, "text"));
  if (!label) {
    issue(ctx, "empty_button", "<button> 没写按钮文字，已忽略");
    ctx.interactionBroken = true;
    return null;
  }
  const hasUrl = Object.prototype.hasOwnProperty.call(attrs, "url");
  const rawUrl = trim(attrStr(attrs, "url"));
  const hasSubmit = attrFlag(attrs, "submit");
  const action = trim(attrStr(attrs, "action"));
  const variant = trim(attrStr(attrs, "variant"))?.toLowerCase();
  let type: CardButton["type"] | undefined;
  if (attrFlag(attrs, "danger") || variant === "danger") type = "danger";
  else if (attrFlag(attrs, "primary") || variant === "primary") type = "primary_filled";
  else if (attrFlag(attrs, "ghost") || variant === "text" || variant === "ghost") type = "text";
  else if (variant && variant !== "secondary" && variant !== "default") issue(ctx, "invalid_variant", `<button> 的 variant="${variant}" 不认识，按次要按钮显示（可选 primary、secondary、text、danger）`);
  if (hasUrl) {
    if (hasSubmit || action) {
      const conflict = hasSubmit && action ? "submit 和 action" : hasSubmit ? "submit" : "action";
      issue(ctx, "button_url_submit_conflict", `按钮「${label}」同时写了 url 和 ${conflict}：链接只打开网址、不会提交表单或回传动作，已按链接处理`);
      ctx.interactionBroken = true;
    }
    if (rawUrl && HTTP_URL.test(rawUrl)) {
      return {
        tag: "button",
        text: label,
        ...(type ? { type } : {}),
        behaviors: [{ type: "open_url" as const, default_url: rawUrl }],
      };
    }
    issue(ctx, "invalid_url", `按钮「${label}」的 url${rawUrl ? `「${rawUrl}」` : ""}不是 http(s)://，已显示成不能点的文字，不会提交`);
    return {
      tag: "button",
      text: label,
      ...(type ? { type } : {}),
      invalid_url: rawUrl ?? "",
    };
  }
  return {
    tag: "button",
    text: label,
    ...(type ? { type } : {}),
    ...(hasSubmit ? { form_action_type: "submit" as const } : {}),
    ...(action ? { behaviors: [{ type: "callback" as const, value: { action } }] } : {}),
  };
}

const SHARE_VALUE_RE = /^([+-]?\d[\d,]*(?:\.\d+)?)\s*(%)?$/;
const SHARE_CHILD_TAGS = new Set(["part", "item", "slice", "bar"]);
/** 占比组件最多单独展示的项数：超过时前 7 项照常画，后面的合成「其他」。 */
export const SHARE_MAX_VISIBLE = 8;

/** 解析占比项的数值：支持整数、小数、千分位逗号和末尾 %；负数或非数字返回 null。 */
function parseShareNumber(raw: string | undefined): { num: number; raw: string; percent: boolean } | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const m = trimmed.match(SHARE_VALUE_RE);
  if (!m) return null;
  const num = Number(m[1]!.replace(/,/g, ""));
  if (!Number.isFinite(num)) return null;
  return { num, raw: trimmed, percent: Boolean(m[2]) };
}

/** 按最大余数法算整数百分比，保证合计 100%；原值 > 0 但四舍五入为 0 的项，显示层另标 `<1%`。 */
export function computeSharePercentages(values: number[]): number[] {
  const total = values.reduce((sum, v) => sum + (v > 0 ? v : 0), 0);
  if (total <= 0) return values.map(() => 0);
  const exact = values.map((v) => (v > 0 ? (v / total) * 100 : 0));
  const floors = exact.map((x) => Math.floor(x));
  let remainder = 100 - floors.reduce((a, b) => a + b, 0);
  const order = exact
    .map((x, idx) => ({ idx, frac: Math.round((x - floors[idx]!) * 1e9), val: values[idx]! }))
    .filter((entry) => entry.val > 0)
    .sort((a, b) => b.frac - a.frac || b.val - a.val || a.idx - b.idx);
  for (let k = 0; k < order.length && remainder > 0; k += 1) {
    floors[order[k]!.idx]! += 1;
    remainder -= 1;
  }
  return floors;
}

/** 格式化百分比文字：非零极小项显示 `<1%`，避免把真实占比画成 `0%`。 */
export function formatSharePercent(pct: number, value: number): string {
  if (value > 0 && pct === 0) return "<1%";
  return `${pct}%`;
}

/** 格式化数字（去掉浮点尾噪，按千分位排版）。 */
export function formatShareNumber(value: number): string {
  const clean = Number(value.toFixed(6));
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(clean);
}

/** 格式化占比项的数值：照模型写的原样显示，不重复拼单位。 */
export function formatShareValue(item: { value: number; raw_value?: string }, unit?: string): string {
  const base = item.raw_value?.trim() || formatShareNumber(item.value);
  const u = unit?.trim();
  if (!u) return base;
  if (base.endsWith(u)) return base;
  if (u === "%" || u === "‰" || u.startsWith("°")) return `${base}${u}`;
  return `${base} ${u}`;
}

export interface ShareDisplayItem {
  label: string;
  value: number;
  raw_value?: string;
  note?: string;
  pct: number;
  pctText: string;
  valueText: string;
  /** 是否为超过 8 项后合并出来的「其他」 */
  merged?: boolean;
  /** 合并了多少项 */
  mergedCount?: number;
}

/** 解析一个数值写法：数字可带千分位、正负号，后面可跟 % 或单位；取数字部分，原文留着照原样显示。 */
export function parseNumericToken(raw: string | undefined): { num: number; raw: string; suffix: string } | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const m = trimmed.match(/^([+-]?\d[\d,]*(?:\.\d+)?)\s*(.*)$/);
  if (!m) return null;
  const num = Number(m[1]!.replace(/,/g, ""));
  if (!Number.isFinite(num)) return null;
  return { num, raw: trimmed, suffix: (m[2] ?? "").trim() };
}

export interface TrendPointDisplay {
  label: string;
  value: number | null;
  raw_value?: string;
  valueText: string;
}

export interface TrendSeriesDisplay {
  label?: string;
  points: TrendPointDisplay[];
}

/** 把多条线的标签按原有先后合并成一条横轴，不打乱任何一条线里的顺序。 */
function mergeTrendLabels(sequences: string[][]): string[] {
  const axis: string[] = [];
  for (const seq of sequences) {
    for (let i = 0; i < seq.length; i += 1) {
      const label = seq[i]!;
      if (axis.includes(label)) continue;
      let insertAt = -1;
      for (let j = i + 1; j < seq.length; j += 1) {
        const pos = axis.indexOf(seq[j]!);
        if (pos !== -1) { insertAt = pos; break; }
      }
      if (insertAt === -1) axis.push(label);
      else axis.splice(insertAt, 0, label);
    }
  }
  return axis;
}

/** 供渲染使用：把趋势的点整理成显示文本，多条线按标签对齐（缺测保留 null），数值照模型写的原样拼上单位。 */
export function prepareTrendSeries(series: CardTrendSeries[], unit?: string): TrendSeriesDisplay[] {
  const raw: TrendSeriesDisplay[] = series.map((item) => ({
    ...(item.label ? { label: textOf(item.label) } : {}),
    points: item.points.map((point) => ({
      label: textOf(point.label),
      value: point.value === null ? null : point.value,
      ...(point.raw_value ? { raw_value: point.raw_value } : {}),
      valueText: point.value === null ? "—" : formatShareValue({ value: point.value, raw_value: point.raw_value }, unit),
    })),
  }));
  if (raw.length <= 1) return raw;
  const firstLabels = raw[0]!.points.map((p) => p.label);
  const alreadyAligned = raw.every(
    (item) => item.points.length === firstLabels.length && item.points.every((p, idx) => p.label === firstLabels[idx]),
  );
  if (alreadyAligned) return raw;
  const axis = mergeTrendLabels(raw.map((item) => item.points.map((p) => p.label)));
  return raw.map((item) => {
    const byLabel = new Map<string, TrendPointDisplay>();
    for (const pt of item.points) byLabel.set(pt.label, pt);
    return {
      ...(item.label ? { label: item.label } : {}),
      points: axis.map((label) => byLabel.get(label) ?? { label, value: null, valueText: "—" }),
    };
  });
}

/** 趋势图的纵轴范围：折线按数据的最小最大值上下留一点空；柱状模式的上下界一定包含 0（全负、混合、全零都在图里）。 */
export function trendDomain(
  series: Array<{ points: Array<{ value: number | null }> }>,
  style: CardTrendStyle = "line",
): { min: number; max: number } {
  const values = series
    .flatMap((item) => item.points.map((point) => point.value))
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  if (!values.length) return { min: 0, max: 1 };
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (style === "bar") {
    const rawMin = Math.min(0, min);
    const rawMax = Math.max(0, max);
    if (rawMin === 0 && rawMax === 0) return { min: 0, max: 1 };
    return { min: rawMin, max: rawMax };
  }
  if (min === max) {
    const pad = Math.abs(min) * 0.1 || 1;
    return { min: min - pad, max: max + pad };
  }
  const pad = (max - min) * 0.12;
  return { min: min - pad, max: max + pad };
}

/** 把刻度取成 1、2、5 乘 10 的幂这样的整数步长，上下各扩到这个步长的整数倍。 */
export function tidyTrendDomain(domain: { min: number; max: number }): { min: number; max: number } {
  const span = domain.max - domain.min;
  if (!(span > 0)) return domain;
  const rough = span / 4;
  const exp = Math.floor(Math.log10(rough));
  const base = rough / 10 ** exp;
  const step = (base <= 1 ? 1 : base <= 2 ? 2 : base <= 5 ? 5 : 10) * 10 ** exp;
  return { min: Math.floor(domain.min / step) * step || 0, max: Math.ceil(domain.max / step) * step || 0 };
}

/** 横轴标签最多显示几个：点太多时隔几个显示一个，第一个和最后一个总是显示。 */
export function trendLabelIndices(count: number, maxLabels = 6): number[] {
  if (count <= 0) return [];
  if (count <= maxLabels) return Array.from({ length: count }, (_, idx) => idx);
  const out = [0];
  const stride = Math.ceil((count - 1) / (maxLabels - 1));
  for (let idx = stride; idx < count - 1; idx += stride) out.push(idx);
  out.push(count - 1);
  return out;
}

/** 横轴标签（也是柱子）在绘图区里的横向位置，px：折线对着点，柱子对着柱子中心。 */
export function trendXPositions(count: number, plotWidth: number, style: CardTrendStyle, gap = 2): number[] {
  if (count <= 0) return [];
  if (style !== "bar") return Array.from({ length: count }, (_, index) => (count > 1 ? (index / (count - 1)) * plotWidth : plotWidth / 2));
  // 柱子是等宽槽位排的（槽位之间留 gap），每个标签对着自己那个槽位的中心
  const slot = Math.max(1, (plotWidth - (count - 1) * gap) / count);
  return Array.from({ length: count }, (_, index) => index * (slot + gap) + slot / 2);
}

export interface BarDisplayItem {
  label: string;
  value: number;
  raw_value?: string;
  note?: string;
  valueText: string;
  /** 条形从零轴到数值端占整条轨道的比例（0..1） */
  ratio: number;
  /** 条形起点在轨道上的位置（0..1）；负数的条从零轴往左 */
  start: number;
}

/**
 * 供渲染使用：横向条形的长度按绝对值最大的那一项算满格，零轴按正负两侧的比例放。
 * 负数从零轴往左画；全是 0 时 span 为 0，调用方退回条目列表。
 */
export function prepareBarItems(items: CardBarItem[], unit?: string, sort?: "asc" | "desc"): { display: BarDisplayItem[]; span: number; zeroAt: number } {
  const ordered = sort
    ? [...items].sort((a, b) => (sort === "asc" ? a.value - b.value : b.value - a.value))
    : items;
  const posMax = Math.max(0, ...ordered.map((item) => item.value));
  const negAbs = Math.max(0, ...ordered.map((item) => -item.value));
  const span = posMax + negAbs;
  // 零轴在轨道上的位置：负数占左边，正数占右边
  const zeroAt = span > 0 ? negAbs / span : 0;
  const display = ordered.map((item) => {
    const ratio = span > 0 ? Math.abs(item.value) / span : 0;
    return {
      label: textOf(item.label),
      value: item.value,
      ...(item.raw_value ? { raw_value: item.raw_value } : {}),
      ...(item.note ? { note: textOf(item.note) } : {}),
      valueText: formatShareValue(item, unit),
      ratio,
      start: item.value >= 0 ? zeroAt : zeroAt - ratio,
    };
  });
  return { display, span, zeroAt };
}

/** 供渲染使用：超过 SHARE_MAX_VISIBLE（8）项时前 7 项照常，剩余项合成「其他」，再算百分比。 */
export function prepareShareItems(
  items: CardShareItem[],
  unit: string | undefined,
  otherLabel: string,
): { display: ShareDisplayItem[]; total: number; totalText: string } {
  const u = unit?.trim();
  const total = items.reduce((sum, item) => sum + (item.value > 0 ? item.value : 0), 0);
  const allPercentRaw = items.length > 0 && items.every((item) => item.raw_value?.trim().endsWith("%"));
  // 环形中间的总数也带上单位（写了 unit 的话），和图例里的数一致，不用看图例才知道是什么单位
  const totalText = u === "%" || (!u && allPercentRaw)
    ? `${formatShareNumber(total)}%`
    : u ? `${formatShareNumber(total)} ${u}` : formatShareNumber(total);

  let grouped: Array<{ label: string; value: number; raw_value?: string; note?: string; merged?: boolean; mergedCount?: number }>;
  if (items.length > SHARE_MAX_VISIBLE) {
    const head = items.slice(0, SHARE_MAX_VISIBLE - 1).map((item) => ({
      label: textOf(item.label),
      value: item.value,
      raw_value: item.raw_value,
      note: item.note ? textOf(item.note) : undefined,
    }));
    const tail = items.slice(SHARE_MAX_VISIBLE - 1);
    const tailSum = tail.reduce((sum, item) => sum + (item.value > 0 ? item.value : 0), 0);
    grouped = [
      ...head,
      {
        label: otherLabel,
        value: tailSum,
        raw_value: allPercentRaw ? `${formatShareNumber(tailSum)}%` : formatShareNumber(tailSum),
        merged: true,
        mergedCount: tail.length,
      },
    ];
  } else {
    grouped = items.map((item) => ({
      label: textOf(item.label),
      value: item.value,
      raw_value: item.raw_value,
      note: item.note ? textOf(item.note) : undefined,
    }));
  }

  const pcts = computeSharePercentages(grouped.map((g) => g.value));
  const display: ShareDisplayItem[] = grouped.map((g, idx) => ({
    ...g,
    pct: pcts[idx]!,
    pctText: formatSharePercent(pcts[idx]!, g.value),
    valueText: formatShareValue(g, u),
  }));
  return { display, total, totalText };
}

interface ParsedSharePart {
  label?: string;
  rawVal?: string;
  note?: string;
  tagName: string;
}

function parseShareChildren(inner: string, ctx: Ctx): ParsedSharePart[] {
  const parts: ParsedSharePart[] = [];
  let k = 0;
  while (k < inner.length) {
    if (inner[k] === "<") {
      const child = scanTagAt(inner, k);
      if (child && SHARE_CHILD_TAGS.has(child.name)) {
        let cInner = "";
        let next = child.end;
        if (!child.selfClosing) {
          const found = findMatchingClose(inner, child.end, child.name, ctx.streaming);
          if (found.closed && !found.body.includes(`<${child.name}`)) {
            cInner = found.body.trim();
            next = found.end;
          }
        }
        unknownAttrs(ctx, "part", child.attrs);
        const attrLabel = trim(attrStr(child.attrs, "label", "title", "name"));
        const label = attrLabel ?? trim(cInner);
        const note = trim(attrStr(child.attrs, "sub", "note", "description")) ?? (attrLabel ? trim(cInner) : undefined);
        const rawVal = trim(attrStr(child.attrs, "value"));
        parts.push({ label, rawVal, note, tagName: child.name });
        k = next;
        continue;
      }
    }
    k += 1;
  }
  return parts;
}

const TREND_STYLES: Record<string, CardTrendStyle> = {
  line: "line", lines: "line", curve: "line", smooth: "line",
  bar: "bar", bars: "bar", column: "bar", columns: "bar",
};

function trendStyle(ctx: Ctx, raw: string | undefined): CardTrendStyle {
  if (!raw) return "line";
  const mapped = TREND_STYLES[raw.trim().toLowerCase()];
  if (!mapped) {
    issue(ctx, "invalid_style", `<trend> 的 style="${raw}" 不认识，按折线显示（可选 line、bar）`);
    return "line";
  }
  return mapped;
}

/** 趋势/条形的列表写法：优先按 `|` 分（千分位逗号不被拆开），没有 `|` 才按逗号分；保留 `||` 之间的空位以便缺测对齐。 */
const splitTrendList = (raw: string | undefined): string[] => {
  const trimmed = raw?.trim();
  if (!trimmed) return [];
  if (/[|｜;；]/.test(trimmed)) return trimmed.split(/[|｜;；]/).map((item) => item.trim());
  // 整串就是一个带千分位的数（如 1,240）时不拆
  if (/^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(trimmed)) return [trimmed];
  return trimmed.split(/[,，]/).map((item) => item.trim());
};

interface RawTrendEntry { label?: string; token: string }
interface RawTrendSeries { label?: string; ownLabels?: string[]; entries: RawTrendEntry[] }

const TREND_POINT_TAGS = new Set(["point", "dot", "value", "data"]);
const TREND_SERIES_TAGS = new Set(["series", "line"]);
const BARS_CHILD_TAGS = new Set(["part", "item", "bar", "slice"]);
const TIMELINE_EVENT_TAGS = new Set(["event", "item", "step", "milestone"]);

/** 数值写坏了或点太少时：照条目把数据和说明列出来，不画图。 */
function trendFallback(title: string | undefined, labels: string[], series: RawTrendSeries[], unit: string | undefined): CardElement[] {
  const els: CardElement[] = [];
  if (title) els.push({ tag: "div", text: title });
  for (const raw of series) {
    raw.entries.forEach((entry, idx) => {
      const label = entry.label ?? (labels[idx] || String(idx + 1));
      els.push({
        tag: "item",
        title: raw.label ? `${textOf(raw.label)} · ${label}` : label,
        value: entry.token ? formatShareValue({ value: 0, raw_value: entry.token }, unit) : "—",
      });
    });
  }
  return els;
}

/** 解析趋势组件：`values`+`labels` 一条线，或 `<series label values>` 几条线，或 `<point label value>` 列表。 */
function trendElements(ctx: Ctx, attrs: AttrMap, inner: string, alias: string | undefined): CardElement[] {
  if (alias) issue(ctx, "tag_alias", `用 <${alias}> 写了趋势，规范写法是 <trend>，已兼容`);
  unknownAttrs(ctx, "trend", attrs);
  const title = trim(attrStr(attrs, "title", "label"));
  const unit = trim(attrStr(attrs, "unit"));
  const style = trendStyle(ctx, trim(attrStr(attrs, "style", "type")));
  const labels = splitTrendList(attrStr(attrs, "labels"));
  const series: RawTrendSeries[] = [];
  const loosePoints: Array<{ label?: string; token: string; series?: string }> = [];

  let k = 0;
  while (k < inner.length) {
    if (inner[k] === "<") {
      const child = scanTagAt(inner, k);
      if (child && TREND_SERIES_TAGS.has(child.name)) {
        let cInner = "";
        let next = child.end;
        if (!child.selfClosing) {
          const found = findMatchingClose(inner, child.end, child.name, ctx.streaming);
          cInner = found.closed ? found.body : "";
          next = found.end;
        }
        unknownAttrs(ctx, "series", child.attrs);
        const seriesLabel = trim(attrStr(child.attrs, "label", "name", "title"));
        const seriesLabels = splitTrendList(attrStr(child.attrs, "labels"));
        const values = splitTrendList(attrStr(child.attrs, "values"));
        const points = values.length ? [] : trendPointEntries(cInner, ctx);
        series.push({
          ...(seriesLabel ? { label: seriesLabel } : {}),
          ...(seriesLabels.length ? { ownLabels: seriesLabels } : {}),
          entries: values.length
            ? values.map((token, idx): RawTrendEntry => ({
                ...(seriesLabels.length && seriesLabels[idx] ? { label: seriesLabels[idx] } : {}),
                token,
              }))
            : points.map((point): RawTrendEntry => ({ ...(point.label ? { label: point.label } : {}), token: point.token })),
        });
        k = next;
        continue;
      }
      if (child && TREND_POINT_TAGS.has(child.name)) {
        let next = child.end;
        if (!child.selfClosing) {
          const found = findMatchingClose(inner, child.end, child.name, ctx.streaming);
          next = found.end;
        }
        unknownAttrs(ctx, "point", child.attrs);
        loosePoints.push({
          label: trim(attrStr(child.attrs, "label", "name")),
          token: trim(attrStr(child.attrs, "value")) ?? "",
          series: trim(attrStr(child.attrs, "series")),
        });
        k = next;
        continue;
      }
    }
    k += 1;
  }

  if (!series.length && loosePoints.length) {
    const named = loosePoints.some((point) => point.series);
    for (const point of loosePoints) {
      const seriesLabel = point.series;
      let bucket = series.find((item) => item.label === seriesLabel);
      if (!bucket) {
        bucket = { ...(seriesLabel ? { label: seriesLabel } : {}), entries: [] };
        series.push(bucket);
      }
      bucket.entries.push({ ...(point.label ? { label: point.label } : {}), token: point.token });
    }
    if (named) issue(ctx, "trend_series_points", "<trend> 里用 <point series=\"名字\"> 分了几条线，已兼容；规范写法是 <series label=\"名字\" values=\"12|15|11\" />");
  } else if (!series.length) {
    const values = splitTrendList(attrStr(attrs, "values"));
    if (values.length) series.push({ entries: values.map((token): RawTrendEntry => ({ token })) });
  }

  if (!series.length || series.every((item) => !item.entries.length || item.entries.every((entry) => !entry.token))) {
    issue(ctx, "trend_empty", '<trend> 里没有写数据；写成 <trend labels="1月|2月|3月" values="12|15|11" unit="℃" />');
    return [];
  }

  const bad: string[] = [];
  const rawBuilt: Array<{ label?: string; positional: boolean; points: CardTrendPoint[] }> = [];
  let labelsMissing = false;
  let labelsShort = false;
  let labelsLong = false;
  for (const raw of series) {
    const seriesLabels = raw.ownLabels ?? labels;
    const positional = raw.entries.some((entry) => entry.label === undefined);
    const built: CardTrendPoint[] = [];
    raw.entries.forEach((entry, idx) => {
      const label = entry.label ?? (seriesLabels[idx] || String(idx + 1));
      if (!entry.token) {
        built.push({ label, value: null });
        return;
      }
      const parsed = parseNumericToken(entry.token);
      if (!parsed) bad.push(`${label}=${entry.token}`);
      else built.push({ label, value: parsed.num, ...(parsed.raw ? { raw_value: parsed.raw } : {}) });
    });
    if (raw.ownLabels) {
      if (raw.ownLabels.length < raw.entries.length) labelsShort = true;
      else if (raw.ownLabels.length > raw.entries.length) labelsLong = true;
    } else if (positional) {
      if (!labels.length) labelsMissing = true;
      else if (labels.length < raw.entries.length) labelsShort = true;
      else if (labels.length > raw.entries.length) labelsLong = true;
    }
    rawBuilt.push({ ...(raw.label ? { label: raw.label } : {}), positional, points: built });
  }
  if (labelsMissing) {
    issue(ctx, "trend_labels_missing", '<trend> 没写 labels（横轴的时间），已用序号顶替；写成 labels="1月|2月|3月"');
  } else if (labelsShort) {
    issue(ctx, "trend_labels_short", "<trend> 的 labels 比数据点少，缺的标签用序号顶替；labels 用 | 隔开，和点一样多");
    // 标签和数值对不上，数值属于哪一期说不准：卡上的交互先只读（票 426）
    if (!ctx.streaming) ctx.interactionBroken = true;
  }
  if (labelsLong) {
    issue(ctx, "trend_labels_mismatch", '<trend> 的数据点比 labels 少，缺少的位置已留空；如果某期缺测，请写成 values="10||20|30"');
    if (!ctx.streaming) ctx.interactionBroken = true;
  }
  if (bad.length) {
    issue(ctx, "trend_invalid_values", `<trend> 里有不是数字的值（${bad.join("、")}），没法画图，已按条目列出；value 请填数字`);
    return trendFallback(title, labels, series, unit);
  }

  // 对齐横轴：多条线或与父 labels 长度不同时，统一补齐缺测位置为 null
  const parentLabels = labels.map((l, idx) => l || String(idx + 1));
  const needsLabelAlign =
    rawBuilt.some((item) => !item.positional) && (rawBuilt.length > 1 || parentLabels.length > 0);
  let points: CardTrendSeries[];
  if (needsLabelAlign) {
    const seqs: string[][] = [];
    if (parentLabels.length) seqs.push(parentLabels);
    for (const item of rawBuilt) seqs.push(item.points.map((p) => textOf(p.label)));
    const axis = mergeTrendLabels(seqs);
    points = rawBuilt.map((item) => {
      const byLabel = new Map<string, CardTrendPoint>();
      for (const pt of item.points) byLabel.set(textOf(pt.label), pt);
      return {
        ...(item.label ? { label: item.label } : {}),
        points: axis.map((label) => byLabel.get(label) ?? { label, value: null }),
      };
    });
  } else {
    const maxLen = Math.max(parentLabels.length, ...rawBuilt.map((item) => item.points.length));
    const axis = Array.from({ length: maxLen }, (_, idx) => parentLabels[idx] || String(idx + 1));
    points = rawBuilt.map((item) => ({
      ...(item.label ? { label: item.label } : {}),
      points: axis.map((label, idx) => item.points[idx] ?? { label, value: null }),
    }));
  }

  const longest = Math.max(...points.map((item) => item.points.length));
  if (longest < 3 && !ctx.streaming) return trendFallback(title, labels, series, unit);
  if (series.length > 3) issue(ctx, "trend_too_many_series", `<trend> 画了 ${series.length} 条线，超过三条会挤在一起看不清；留一到三条主线的数据`);
  return [{ tag: "trend", ...(title ? { title } : {}), ...(unit ? { unit } : {}), style, series: points }];
}

/** 解析条形组件：`<bars>` 里一组 `<part label value sub />`，可以按大小排序、可以有负数。 */
function barsElements(ctx: Ctx, attrs: AttrMap, inner: string, alias: string | undefined): CardElement[] {
  if (alias) issue(ctx, "tag_alias", `用 <${alias}> 写了条形，规范写法是 <bars>，已兼容`);
  unknownAttrs(ctx, "bars", attrs);
  const title = trim(attrStr(attrs, "title"));
  const unit = trim(attrStr(attrs, "unit"));
  const sortRaw = trim(attrStr(attrs, "sort", "order"))?.toLowerCase();
  let sort: "asc" | "desc" | undefined;
  if (sortRaw) {
    if (["asc", "ascending", "升序"].includes(sortRaw)) sort = "asc";
    else if (["desc", "descending", "降序"].includes(sortRaw)) sort = "desc";
    else issue(ctx, "invalid_sort", `<bars> 的 sort="${sortRaw}" 不认识，按填写的顺序显示（可选 desc、asc）`);
  }
  const parts = parseShareChildren(inner, ctx).filter((part) => BARS_CHILD_TAGS.has(part.tagName));
  if (!parts.length) {
    issue(ctx, "bars_empty", '<bars> 里没有写 <part label="名" value="数" />，已忽略');
    return [];
  }
  const bad: string[] = [];
  const items: CardBarItem[] = [];
  for (const part of parts) {
    const label = part.label || "—";
    const parsed = parseNumericToken(part.rawVal);
    if (!parsed) bad.push(`${label}=${part.rawVal ?? "（空）"}`);
    else items.push({ label, value: parsed.num, ...(parsed.raw ? { raw_value: parsed.raw } : {}), ...(part.note ? { note: part.note } : {}) });
  }
  const span = items.reduce((sum, item) => sum + Math.abs(item.value), 0);
  const tooFew = !ctx.streaming && items.length < 2;
  if (bad.length || span === 0 || tooFew) {
    if (bad.length) issue(ctx, "bars_invalid_values", `<bars> 里有不是数字的值（${bad.join("、")}），没法画条形图，已按条目列出；value 请填数字`);
    else if (span === 0) issue(ctx, "bars_invalid_values", `<bars> 各项都是 0，没法比大小，已按条目列出；请填有差别的数值`);
    const els: CardElement[] = [];
    if (title) els.push({ tag: "div", text: title });
    for (const part of parts) {
      els.push({
        tag: "item",
        title: part.label || "—",
        ...(part.note ? { description: part.note } : {}),
        ...(part.rawVal ? { value: formatShareValue({ value: 0, raw_value: part.rawVal }, unit) } : {}),
      });
    }
    return els;
  }
  return [{ tag: "bars", ...(title ? { title } : {}), ...(unit ? { unit } : {}), ...(sort ? { sort } : {}), items }];
}

/** 解析时间线组件：`<timeline>` 里一组 `<event time title sub tone />`，竖排按时间先后。 */
function timelineElements(ctx: Ctx, attrs: AttrMap, inner: string, alias: string | undefined): CardElement[] {
  if (alias) issue(ctx, "tag_alias", `用 <${alias}> 写了时间线，规范写法是 <timeline>，已兼容`);
  unknownAttrs(ctx, "timeline", attrs);
  const title = trim(attrStr(attrs, "title"));
  const events: CardTimelineEvent[] = [];
  let missingTime = false;
  let k = 0;
  while (k < inner.length) {
    if (inner[k] === "<") {
      const child = scanTagAt(inner, k);
      if (child && TIMELINE_EVENT_TAGS.has(child.name)) {
        let cInner = "";
        let next = child.end;
        if (!child.selfClosing) {
          const found = findMatchingClose(inner, child.end, child.name, ctx.streaming);
          cInner = found.closed && !found.body.includes(`<${child.name}`) ? found.body.trim() : "";
          next = found.end;
        }
        unknownAttrs(ctx, "event", child.attrs);
        const time = trim(attrStr(child.attrs, "time", "when", "at", "date"));
        const titleAttr = trim(attrStr(child.attrs, "title", "label"));
        const eventTitle = titleAttr ?? trim(cInner);
        const note = trim(attrStr(child.attrs, "sub", "note", "description")) ?? (titleAttr ? trim(cInner) : undefined);
        if (!time) missingTime = true;
        if (!eventTitle) issue(ctx, "event_missing_title", `<event> 没写 title，已跳过这一件；写成 <event time="10:20" title="发生了什么" />`);
        else {
          events.push({
            time: time ?? "",
            title: eventTitle,
            ...(note ? { note } : {}),
            ...(trim(attrStr(child.attrs, "tone")) ? { tone: badgeTone(ctx, attrStr(child.attrs, "tone"), "event") } : {}),
          });
        }
        k = next;
        continue;
      }
    }
    k += 1;
  }
  if (missingTime) issue(ctx, "event_missing_time", '<event> 没写 time（什么时候发生的），已留空；写成 <event time="10:20" title="…" />');
  if (!events.length) {
    issue(ctx, "timeline_empty", '<timeline> 里没有写 <event time="…" title="…" />，已忽略');
    return [];
  }
  return [{ tag: "timeline", ...(title ? { title } : {}), events }];
}

/** `<trend>` 里的点：`<point label="1月" value="12" />`，同一个系列可以用 series="名字" 分开。 */
function trendPointEntries(inner: string, ctx: Ctx): Array<{ label?: string; token: string; series?: string }> {
  const out: Array<{ label?: string; token: string; series?: string }> = [];
  let k = 0;
  while (k < inner.length) {
    if (inner[k] === "<") {
      const child = scanTagAt(inner, k);
      if (child && TREND_POINT_TAGS.has(child.name)) {
        let next = child.end;
        if (!child.selfClosing) {
          const found = findMatchingClose(inner, child.end, child.name, ctx.streaming);
          next = found.end;
        }
        unknownAttrs(ctx, "point", child.attrs);
        out.push({
          label: trim(attrStr(child.attrs, "label", "name")),
          token: trim(attrStr(child.attrs, "value")) ?? "",
          series: trim(attrStr(child.attrs, "series")),
        });
        k = next;
        continue;
      }
    }
    k += 1;
  }
  return out;
}

/** 卡片正文 → 组件；字段名去重、缺提交按钮补一个、多个主按钮留第一个。 */
function parseBody(body: string, ctx: Ctx): CardElement[] {
  const raw: CardElement[] = [];
  let prose = "";
  let i = 0;
  const len = body.length;
  const code = new CodeTracker(body);
  const flushProse = () => {
    if (prose.trim()) raw.push(...parseProse(prose, ctx));
    prose = "";
  };
  const push = (el: CardElement) => raw.push(el);

  while (i < len) {
    const line = code.line(i);
    if (line.handled) {
      if (code.fence) {
        // 围栏整段留给 Markdown
        const close = findFenceEnd(body, line.next, code.fence, code.fenceLen);
        const end = close ? close.end : len;
        prose += body.slice(i, end);
        i = end;
        code.fence = null;
        code.fenceLen = 0;
        continue;
      }
      i = line.next;
      continue;
    }
    if (code.fence) { prose += body[i]!; i += 1; continue; }
    if (body[i] === "`") { const n = code.backtick(i); prose += body.slice(i, i + n); i += n; continue; }
    if (code.ticks > 0) { code.newline(i); prose += body[i]!; i += 1; continue; }
    if (body[i] === "<") {
      // 表格行里的 `<badge>` 留给表格解析
      const lineStart = body.lastIndexOf("\n", i - 1) + 1;
      const lineEnd = body.indexOf("\n", i);
      if (TABLE_ROW.test(body.slice(lineStart, lineEnd === -1 ? len : lineEnd))) { prose += body[i]!; i += 1; continue; }
      const open = scanTagAt(body, i);
      if (!open) {
        // 流式里的半截标签：前面已经切掉了；这里是真的写错了的 `<`
        prose += body[i]!;
        i += 1;
        continue;
      }
      const close = matchCloseTagAt(body, i);
      if (close && close.name !== "br") {
        // 没有对应开标签的结束标签：忽略但说一声
        issue(ctx, "stray_close_tag", `多了一个没有配对的 </${close.name}>，已忽略`);
        i = close.end;
        continue;
      }
      if (close?.name === "br") { prose += "\n"; i = close.end; continue; }
      if (open.name === "br") { prose += "\n"; i = open.end; continue; }
      // 行内徽标（`血常规：<badge>正常</badge>` 或 `<badge text="甲"/> 和 <badge>乙</badge>`）：这一行前后有别的字（不含紧接的其它卡片组件标签）就留在这一行里跟着文字排，只有独占一行才单独成块
      if (open.name === "badge") {
        const beforeHasText = Boolean(prose.slice(prose.lastIndexOf("\n") + 1).trim());
        const found = open.selfClosing ? null : findMatchingClose(body, open.end, "badge", ctx.streaming);
        const endPos = open.selfClosing ? open.end : (found?.closed ? found.end : open.end);
        const nl = body.indexOf("\n", endPos);
        const rest = (nl === -1 ? body.slice(endPos) : body.slice(endPos, nl)).trim();
        const nextTag = rest[0] === "<" ? scanTagAt(rest, 0) : null;
        const afterHasText = Boolean(rest) && (!nextTag || nextTag.name === "badge" || nextTag.name === "br");
        if (beforeHasText || afterHasText) {
          prose += body.slice(i, endPos);
          i = endPos;
          continue;
        }
      }

      const readInner = (): { inner: string; next: number; closed: boolean } => {
        if (open.selfClosing) return { inner: "", next: open.end, closed: true };
        const found = findMatchingClose(body, open.end, open.name, ctx.streaming);
        if (!found.closed && !ctx.streaming) {
          issue(ctx, "missing_close_tag", `<${open.name}> 缺少结束标签 </${open.name}>，已自动补齐`);
          if (open.name === "button" || open.name === "form") ctx.interactionBroken = true;
        }
        return { inner: found.body, next: found.end, closed: found.closed };
      };
      // 单行控件常写成 `<stat … />` 或 `<stat …>` 不闭合：后面没有同一标签的配对就当自闭合
      const readLeaf = (): { inner: string; next: number } => {
        if (open.selfClosing) return { inner: "", next: open.end };
        const found = findMatchingClose(body, open.end, open.name, ctx.streaming);
        if (found.closed && !found.body.includes(`<${open.name}`)) return { inner: found.body.trim(), next: found.end };
        if (!found.closed && ctx.streaming && found.body.includes("\n")) return { inner: "", next: open.end };
        if (!found.closed && !ctx.streaming && found.body.includes("\n\n")) return { inner: "", next: open.end };
        return { inner: "", next: open.end };
      };

      switch (open.name) {
        case "stat": {
          flushProse();
          const { inner, next } = readLeaf();
          unknownAttrs(ctx, "stat", open.attrs);
          const label = trim(attrStr(open.attrs, "label"));
          const value = trim(attrStr(open.attrs, "value"));
          const unit = trim(attrStr(open.attrs, "unit"));
          const note = trim(attrStr(open.attrs, "note")) ?? trim(inner);
          if (!label || !value) {
            issue(ctx, "stat_missing_attr", `<stat> 缺少必填的 ${!label && !value ? "label 和 value" : !label ? "label" : "value"}，按普通文字显示`);
            prose += [label, value, note].filter(Boolean).join("：") + "\n";
          } else {
            const trend = statTrend(ctx, attrStr(open.attrs, "trend"));
            push({ tag: "stat", label, value, ...(unit ? { unit } : {}), ...(note ? { note } : {}), tone: statTone(ctx, attrStr(open.attrs, "tone")), ...(trend ? { trend } : {}) });
          }
          i = next;
          continue;
        }
        case "badge": {
          flushProse();
          const { inner, next } = readInner();
          unknownAttrs(ctx, "badge", open.attrs);
          const label = trim(inner) ?? trim(attrStr(open.attrs, "text"));
          if (!label) issue(ctx, "empty_badge", "<badge> 没写文字，已忽略");
          else push({ tag: "badge", text: label, tone: badgeTone(ctx, attrStr(open.attrs, "tone"), "badge") });
          i = next;
          continue;
        }
        case "item": {
          flushProse();
          const { inner, next } = readLeaf();
          unknownAttrs(ctx, "item", open.attrs);
          let childBadge: CardItem["badge"];
          let childButton: CardItem["button"];
          let clean = "";
          let k = 0;
          while (k < inner.length) {
            if (inner[k] === "<") {
              const child = scanTagAt(inner, k);
              if (child?.name === "badge") {
                let label = trim(attrStr(child.attrs, "text")) ?? "";
                let cNext = child.end;
                if (!child.selfClosing) {
                  const c = findMatchingClose(inner, child.end, "badge", ctx.streaming);
                  label = c.body.trim() || label;
                  cNext = c.end;
                }
                if (label) childBadge = { text: label, tone: badgeTone(ctx, attrStr(child.attrs, "tone"), "badge") };
                k = cNext;
                continue;
              }
              if (child?.name === "button") {
                let btnText = "";
                let cNext = child.end;
                if (!child.selfClosing) {
                  const c = findMatchingClose(inner, child.end, "button", ctx.streaming);
                  btnText = c.body.trim();
                  cNext = c.end;
                }
                const built = buildButton(ctx, child.attrs, btnText);
                if (built) childButton = built as CardButton;
                k = cNext;
                continue;
              }
            }
            clean += inner[k]!;
            k += 1;
          }
          const title = trim(attrStr(open.attrs, "title")) ?? trim(clean);
          const badgeText = trim(attrStr(open.attrs, "badge"));
          const value = trim(attrStr(open.attrs, "value"));
          const badge = childBadge ?? (badgeText ? { text: badgeText, tone: badgeTone(ctx, attrStr(open.attrs, "tone"), "item") } : undefined);
          const aside = [badge, value, childButton].filter((x) => x !== undefined);
          if (aside.length > 1) {
            issue(ctx, "item_aside_conflict", `<item title="${title ?? ""}"> 右侧只能放一样：badge、value 或子 <button> 三选一，现在写了 ${aside.length} 样，只显示第一样`);
            if (childButton && aside[0] !== childButton) ctx.interactionBroken = true;
          }
          if (!title) {
            issue(ctx, "item_missing_title", "<item> 没写 title，已忽略");
            if (childButton) ctx.interactionBroken = true;
          } else {
            const iconValue = icon(ctx, attrStr(open.attrs, "icon"));
            const thumb = trim(attrStr(open.attrs, "thumb"));
            if (thumb && !IMAGE_URL.test(thumb)) issue(ctx, "invalid_thumb_url", `<item title="${title}"> 的 thumb 不是 https:// 地址，已忽略`);
            push({
              tag: "item",
              title,
              ...(trim(attrStr(open.attrs, "sub", "description")) ? { description: trim(attrStr(open.attrs, "sub", "description"))! } : {}),
              ...(iconValue ? { icon: iconValue } : {}),
              ...(thumb && IMAGE_URL.test(thumb) ? { thumb } : {}),
              ...(aside[0] !== undefined ? (badge ? { badge } : value ? { value } : { button: aside[0] as CardButton }) : {}),
            });
          }
          i = next;
          continue;
        }
        case "progress": {
          flushProse();
          const { next } = readLeaf();
          unknownAttrs(ctx, "progress", open.attrs);
          const label = trim(attrStr(open.attrs, "label"));
          const steps = splitPipe(attrStr(open.attrs, "steps"));
          const value = attrNum(open.attrs, "value");
          const total = attrNum(open.attrs, "total");
          if (steps.length) {
            const rawCurrent = trim(attrStr(open.attrs, "current")) ?? "1";
            let current = Number(rawCurrent);
            if (!Number.isInteger(current)) {
              const foundIdx = steps.findIndex((s) => s === rawCurrent);
              if (foundIdx !== -1) current = foundIdx + 1;
              else {
                issue(ctx, "progress_current_unknown", `<progress> 的 current="${rawCurrent}" 在 steps 里找不到，按第 1 步显示`);
                current = 1;
              }
            }
            if (current < 1 || current > steps.length) {
              issue(ctx, "progress_current_range", `<progress> 的 current=${current} 超出步骤范围 1..${steps.length}，已调整`);
              current = Math.min(Math.max(1, current), steps.length);
            }
            push({ tag: "progress", ...(label ? { label } : {}), steps: steps.map((s, idx) => ({ label: s, status: idx + 1 < current ? "done" : idx + 1 === current ? "current" : "todo" })) });
          } else if (value !== undefined && total !== undefined && total > 0) {
            const clamped = Math.max(0, Math.min(value, total));
            if (clamped !== value) issue(ctx, "progress_value_range", `<progress> 的 value=${value} 超出 0..${total}，已调整为 ${clamped}`);
            push({ tag: "progress", ...(label ? { label } : {}), current: clamped, total });
          } else {
            issue(ctx, "progress_invalid", "<progress> 要么写 steps 和 current（走到第几步），要么写 value 和 total（几个里的几个），没有依据的百分比不画；按普通文字显示");
            if (label) prose += `${label}\n`;
          }
          i = next;
          continue;
        }
        case "series":
        case "point": {
          // 落单的 <series>/<point>（没写在 <trend> 里）：连着写的几条并成一个趋势
          let cursor = i;
          let groupRaw = "";
          while (cursor < len) {
            let k = cursor;
            while (k < len && /\s/.test(body[k]!)) k += 1;
            const tag = scanTagAt(body, k);
            if (!tag || (tag.name !== "series" && tag.name !== "point" && tag.name !== "line")) break;
            let tagInner = "";
            let tagNext = tag.end;
            if (!tag.selfClosing) {
              const found = findMatchingClose(body, tag.end, tag.name, ctx.streaming);
              tagInner = found.closed ? found.body : "";
              tagNext = found.end;
            }
            groupRaw += `${tag.raw}${tagInner}${tag.selfClosing ? "" : `</${tag.name}>`}\n`;
            cursor = tagNext;
          }
          const els = trendElements(ctx, {}, groupRaw, undefined);
          if (els.length) {
            flushProse();
            for (const el of els) push(el);
          }
          i = cursor;
          continue;
        }
        case "trend":
        case "line":
        case "trendline": {
          const { inner, next, closed } = readInner();
          const trimmedInner = ctx.streaming && !closed ? trimPartialTag(inner) : inner;
          const els = trendElements(ctx, open.attrs, trimmedInner, open.name === "trend" ? undefined : open.rawName);
          if (els.length) {
            flushProse();
            for (const el of els) push(el);
          }
          i = next;
          continue;
        }
        case "bars":
        case "bar":
        case "ranking": {
          const { inner, next, closed } = readInner();
          const trimmedInner = ctx.streaming && !closed ? trimPartialTag(inner) : inner;
          const els = barsElements(ctx, open.attrs, trimmedInner, open.name === "bars" ? undefined : open.rawName);
          if (els.length) {
            flushProse();
            for (const el of els) push(el);
          }
          i = next;
          continue;
        }
        case "event": {
          // 落单的 <event>（没写在 <timeline> 里）：连着写的几件并成一条时间线
          let cursor = i;
          let groupRaw = "";
          while (cursor < len) {
            let k = cursor;
            while (k < len && /\s/.test(body[k]!)) k += 1;
            const tag = scanTagAt(body, k);
            if (tag?.name !== "event") break;
            let tagInner = "";
            let tagNext = tag.end;
            if (!tag.selfClosing) {
              const found = findMatchingClose(body, tag.end, "event", ctx.streaming);
              tagInner = found.closed ? found.body : "";
              tagNext = found.end;
            }
            groupRaw += `${tag.raw}${tagInner}${tag.selfClosing ? "" : "</event>"}\n`;
            cursor = tagNext;
          }
          const els = timelineElements(ctx, {}, groupRaw, undefined);
          if (els.length) {
            flushProse();
            for (const el of els) push(el);
          }
          i = cursor;
          continue;
        }
        case "timeline":
        case "events": {
          const { inner, next, closed } = readInner();
          const trimmedInner = ctx.streaming && !closed ? trimPartialTag(inner) : inner;
          const els = timelineElements(ctx, open.attrs, trimmedInner, open.name === "timeline" ? undefined : open.rawName);
          if (els.length) {
            flushProse();
            for (const el of els) push(el);
          }
          i = next;
          continue;
        }
        case "share":
        case "chart":
        case "pie":
        case "donut": {
          const { inner, next, closed } = readInner();
          const trimmedInner = ctx.streaming && !closed ? trimPartialTag(inner) : inner;
          // <chart> 有两种写：带时间轴（labels/values、series、point）的算趋势，其余照旧按占比
          const timeAxis = trim(attrStr(open.attrs, "labels")) !== undefined
            || trim(attrStr(open.attrs, "values")) !== undefined
            || /<\s*(?:series|point|dot)\b/i.test(trimmedInner);
          if (open.name !== "pie" && open.name !== "donut" && open.name !== "share" && timeAxis) {
            const els = trendElements(ctx, open.attrs, trimmedInner, open.rawName);
            if (els.length) {
              flushProse();
              for (const el of els) push(el);
            }
            i = next;
            continue;
          }
          const parts = parseShareChildren(trimmedInner, ctx);
          if (!parts.length) {
            if (ctx.streaming && !closed) {
              i = next;
              continue;
            }
            if (open.name !== "share" && trimmedInner.trim()) {
              issue(ctx, "unknown_tag", `不认识的标签 <${open.rawName}>，按普通文字显示；如果要画占比，用 <share><part label="名" value="数" /></share>`);
              prose += trimmedInner.trim();
              i = next;
              continue;
            }
            flushProse();
            if (open.name !== "share") issue(ctx, "tag_alias", `用 <${open.name}> 写了占比，规范写法是 <share>，已兼容`);
            issue(ctx, "share_empty", `<share> 里没有写 <part label="名" value="数" />，已忽略`);
            i = next;
            continue;
          }
          flushProse();
          if (open.name !== "share") issue(ctx, "tag_alias", `用 <${open.name}> 写了占比，规范写法是 <share>，已兼容`);
          unknownAttrs(ctx, "share", open.attrs);
          const shareTitle = trim(attrStr(open.attrs, "title"));
          const unit = trim(attrStr(open.attrs, "unit"));
          const totalLabel = trim(attrStr(open.attrs, "total-label"));
          const rawStyle = trim(attrStr(open.attrs, "style"))?.toLowerCase();
          let style: CardShareStyle | undefined;
          if (rawStyle) {
            if (rawStyle === "ring" || rawStyle === "bar") style = rawStyle;
            else {
              issue(ctx, "invalid_style", `<share> 的 style="${rawStyle}" 不认识，按 ring 显示（可选 ring、bar）`);
              style = "ring";
            }
          } else if (open.name === "pie" || open.name === "donut") {
            style = "ring";
          }
          const badNonNumeric: string[] = [];
          const badNegative: string[] = [];
          const parsedItems: CardShareItem[] = [];
          let sum = 0;
          for (const part of parts) {
            const label = part.label || "—";
            const parsedNum = parseShareNumber(part.rawVal);
            if (!parsedNum) {
              badNonNumeric.push(`${label}=${part.rawVal ?? "（空）"}`);
            } else if (parsedNum.num < 0) {
              badNegative.push(`${label}=${part.rawVal}`);
            } else {
              sum += parsedNum.num;
              parsedItems.push({
                label,
                value: parsedNum.num,
                raw_value: parsedNum.raw,
                ...(part.note ? { note: part.note } : {}),
              });
            }
          }
          if (badNonNumeric.length || badNegative.length || sum <= 0) {
            if (badNegative.length) {
              issue(ctx, "share_invalid_values", `<share> 里有负数（${badNegative.join("、")}），占比不能是负数，已按条目列出；请填非负数字`);
            } else if (badNonNumeric.length) {
              issue(ctx, "share_invalid_values", `<share> 里有不是数字的值（${badNonNumeric.join("、")}），没法画占比图，已按条目列出；value 请填数字（或百分比）`);
            } else {
              issue(ctx, "share_invalid_values", `<share> 各项数值之和为 0，没法画占比图，已按条目列出；请填大于 0 的数值`);
            }
            if (shareTitle) push({ tag: "div", text: shareTitle });
            for (const part of parts) {
              const displayVal = part.rawVal
                ? (unit && !part.rawVal.endsWith(unit) ? (unit === "%" || unit === "‰" || unit.startsWith("°") ? `${part.rawVal}${unit}` : `${part.rawVal} ${unit}`) : part.rawVal)
                : undefined;
              push({
                tag: "item",
                title: part.label || "—",
                ...(part.note ? { description: part.note } : {}),
                ...(displayVal ? { value: displayVal } : {}),
              });
            }
          } else {
            const shareEl: CardShare = {
              tag: "share",
              ...(shareTitle ? { title: shareTitle } : {}),
              ...(unit ? { unit } : {}),
              ...(totalLabel ? { total_label: totalLabel } : {}),
              ...(style ? { style } : {}),
              items: parsedItems,
            };
            push(shareEl);
          }
          i = next;
          continue;
        }
        case "part": {
          // 落单的 <part>（不在 <share> 里）：退回为普通条目并提示
          flushProse();
          const { inner, next } = readLeaf();
          issue(ctx, "stray_part", "<part> 要写在 <share>…</share> 里面，已按条目显示");
          const attrLabel = trim(attrStr(open.attrs, "label", "title", "name"));
          const label = attrLabel ?? trim(inner);
          const note = trim(attrStr(open.attrs, "sub", "note", "description")) ?? (attrLabel ? trim(inner) : undefined);
          const val = trim(attrStr(open.attrs, "value"));
          if (label) {
            push({ tag: "item", title: label, ...(note ? { description: note } : {}), ...(val ? { value: val } : {}) });
          }
          i = next;
          continue;
        }
        case "callout": {
          flushProse();
          const { inner, next } = readInner();
          unknownAttrs(ctx, "callout", open.attrs);
          const title = trim(attrStr(open.attrs, "title"));
          const content = trim(inner);
          if (!content && !title) issue(ctx, "empty_callout", "<callout> 没有内容，已忽略");
          else push({ tag: "callout", tone: calloutTone(ctx, attrStr(open.attrs, "tone")), ...(title ? { title } : {}), content: content ?? "" });
          i = next;
          continue;
        }
        case "columns": {
          flushProse();
          const { inner, next } = readInner();
          unknownAttrs(ctx, "columns", open.attrs);
          const cols: string[] = [];
          let ci = 0;
          while (ci < inner.length) {
            if (inner[ci] === "<") {
              const c = scanTagAt(inner, ci);
              if (c?.name === "col") {
                if (c.selfClosing) { ci = c.end; continue; }
                const cc = findMatchingClose(inner, c.end, "col", ctx.streaming);
                if (!cc.closed && !ctx.streaming) issue(ctx, "missing_close_tag", "<col> 缺少结束标签 </col>，已自动补齐");
                if (cc.body.trim()) cols.push(cc.body);
                ci = cc.end;
                continue;
              }
            }
            ci += 1;
          }
          if (!cols.length) {
            // 兼容老写法：栏和栏之间用 +++ 分隔
            const parts = inner.split(/^\s*\+\+\+\s*$/m).map((p) => p.trim()).filter(Boolean);
            if (parts.length > 1) {
              issue(ctx, "columns_legacy_split", "<columns> 里用 <col>…</col> 分栏，+++ 的写法已兼容");
              cols.push(...parts);
            } else if (inner.trim()) {
              issue(ctx, "columns_no_col", "<columns> 里没有写 <col>，按一栏显示");
              cols.push(inner);
            }
          }
          if (cols.length) {
            const columns = cols.map((c) => ({ weight: 1, elements: parseBody(c, ctx) }));
            const weights = splitPipe(trim(attrStr(open.attrs, "weights"))?.replace(/[\s,]+/g, "|"));
            const nums = weights.map(Number);
            if (weights.length && (nums.length !== columns.length || nums.some((n) => !(n > 0)))) issue(ctx, "invalid_weights", `<columns> 的 weights="${attrStr(open.attrs, "weights")}" 和栏数（${columns.length}）对不上，按等宽显示`);
            else nums.forEach((n, idx) => { columns[idx]!.weight = n; });
            push({ tag: "column_set", columns });
          }
          i = next;
          continue;
        }
        case "col": {
          // 落单的 <col>（不在 columns 里）：里面的东西照常解析，容器本身丢掉
          const { inner, next } = readInner();
          flushProse();
          raw.push(...parseBody(inner, ctx));
          i = next;
          continue;
        }
        case "details": {
          flushProse();
          const found = readInner();
          unknownAttrs(ctx, "details", open.attrs);
          let title = trim(attrStr(open.attrs, "title"));
          let rest = found.inner;
          const sum = found.inner.match(/^\s*<summary>([\s\S]*?)<\/summary>\s*/i);
          if (sum) { title = sum[1]!.trim() || title; rest = found.inner.slice(sum[0].length); }
          if (!title) issue(ctx, "details_missing_summary", "<details> 里第一行写 <summary>标题</summary>；没写，用了「详情」");
          push({ tag: "collapsible_panel", header: { title: title || "详情" }, expanded: attrFlag(open.attrs, "open"), elements: parseBody(rest, ctx) });
          i = found.next;
          continue;
        }
        case "summary": {
          // 落单的 <summary>：不在 details 里，当一行文字
          const { inner, next } = readInner();
          prose += `${inner.trim()}\n`;
          i = next;
          continue;
        }
        case "button": {
          flushProse();
          const { inner, next } = readInner();
          const btn = buildButton(ctx, open.attrs, inner.trim());
          if (btn) push(btn);
          i = next;
          continue;
        }
        case "input": {
          flushProse();
          const { next } = readLeaf();
          unknownAttrs(ctx, "input", open.attrs);
          const type = trim(attrStr(open.attrs, "type"))?.toLowerCase() ?? "text";
          if (type === "password") {
            issue(ctx, "assistant_password_forbidden", `<input name="${attrStr(open.attrs, "name") ?? ""}"> 写了 type="password"：助手写的卡片里不能放密码框，密码和密钥这类值交给插件的卡片收（比如密码管理插件），这个字段已去掉`, "error");
            ctx.interactionBroken = true;
            i = next;
            continue;
          }
          const inputType: "text" | "multiline_text" | "number" = type === "multiline" || type === "multiline_text" || type === "textarea" ? "multiline_text" : type === "number" ? "number" : "text";
          if (inputType === "text" && type !== "text") issue(ctx, "invalid_input_type", `<input> 的 type="${type}" 不认识，按一行文字处理（可选 text、multiline、number）`);
          const name = fieldName(ctx, open.attrs, "input");
          const label = trim(attrStr(open.attrs, "label"));
          const placeholder = trim(attrStr(open.attrs, "placeholder"));
          const defaultRaw = attrStr(open.attrs, "default");
          const defaultNum = attrNum(open.attrs, "default");
          const min = attrNum(open.attrs, "min");
          const max = attrNum(open.attrs, "max");
          push({
            tag: "input",
            name,
            ...(label ? { label } : {}),
            ...(placeholder ? { placeholder } : {}),
            ...(defaultRaw !== undefined && defaultRaw !== "" ? { default_value: inputType === "number" && defaultNum !== undefined ? defaultNum : defaultRaw } : {}),
            ...(min !== undefined ? { min } : {}),
            ...(max !== undefined ? { max } : {}),
            ...(inputType !== "text" ? { input_type: inputType } : {}),
            ...(attrFlag(open.attrs, "required") ? { required: true } : {}),
          });
          i = next;
          continue;
        }
        case "choice":
        case "select":
        case "multiselect": {
          flushProse();
          const { inner, next } = readLeaf();
          if (open.name !== "choice") issue(ctx, "tag_alias", `用 <${open.name}> 写了选择，规范写法是 <choice${open.name === "multiselect" ? " multiple" : ""}>，已兼容`);
          unknownAttrs(ctx, "choice", open.attrs);
          const multiple = open.name === "multiselect" || attrFlag(open.attrs, "multiple");
          let options = splitPipe(attrStr(open.attrs, "options")).map((o) => ({ text: o, value: o }));
          if (!options.length) options = parseOptionChildren(inner);
          const label = trim(attrStr(open.attrs, "label"));
          if (!options.length) {
            issue(ctx, "choice_missing_options", `<choice> 没写 options（写成 options="选项1|选项2"），按普通文字显示`);
            ctx.interactionBroken = true;
            if (label) prose += `${label}\n`;
            i = next;
            continue;
          }
          const name = fieldName(ctx, open.attrs, "choice");
          const values = new Set(options.map((o) => o.value));
          const defaults = splitPipe(attrStr(open.attrs, "default")).map((d) => (values.has(d) ? d : options.find((o) => o.text === d)?.value)).filter((d): d is string => Boolean(d));
          const rawDefaults = splitPipe(attrStr(open.attrs, "default"));
          if (rawDefaults.length !== defaults.length) issue(ctx, "choice_invalid_default", `<choice> 的 default「${rawDefaults.filter((d) => !defaults.includes(d) && !options.some((o) => o.value === d)).join("|")}」不在 options 里，已忽略`);
          const display = trim(attrStr(open.attrs, "display"))?.toLowerCase();
          if (display && display !== "chips" && display !== "dropdown") issue(ctx, "invalid_display", `<choice> 的 display="${display}" 不认识（可选 chips、dropdown），已忽略`);
          const allowCustom = attrFlag(open.attrs, "allow-custom");
          const placeholder = trim(attrStr(open.attrs, "placeholder"));
          push(multiple
            ? { tag: "multi_select_static", name, ...(label ? { label } : {}), options, ...(defaults.length ? { initial_options: defaults } : {}), ...(placeholder ? { placeholder } : {}), ...(attrFlag(open.attrs, "required") ? { required: true } : {}), ...(display === "chips" || display === "dropdown" ? { display } : {}) }
            : { tag: "select_static", name, ...(label ? { label } : {}), options, ...(defaults.length ? { initial_option: defaults[0]! } : {}), ...(placeholder ? { placeholder } : {}), ...(attrFlag(open.attrs, "required") ? { required: true } : {}), ...(display === "chips" || display === "dropdown" ? { display } : {}), ...(allowCustom ? { allow_custom: true, custom_placeholder: trim(attrStr(open.attrs, "custom-placeholder")) ?? placeholder } : {}) });
          i = next;
          continue;
        }
        case "date":
        case "time":
        case "datetime": {
          flushProse();
          const { next } = readLeaf();
          unknownAttrs(ctx, open.name, open.attrs);
          const name = fieldName(ctx, open.attrs, open.name);
          const label = trim(attrStr(open.attrs, "label"));
          const defaultValue = trim(attrStr(open.attrs, "default"));
          const required = attrFlag(open.attrs, "required");
          const base = { name, ...(label ? { label } : {}), ...(required ? { required: true } : {}) };
          push(open.name === "date"
            ? { tag: "date_picker", ...base, ...(defaultValue ? { initial_date: defaultValue } : {}) }
            : open.name === "time"
              ? { tag: "picker_time", ...base, ...(defaultValue ? { initial_time: defaultValue } : {}) }
              : { tag: "picker_datetime", ...base, ...(defaultValue ? { initial_datetime: defaultValue } : {}) });
          i = next;
          continue;
        }
        case "toggle":
        case "checkbox": {
          flushProse();
          const { inner, next } = readLeaf();
          if (open.name === "checkbox") issue(ctx, "tag_alias", "用 <checkbox> 写了开关，规范写法是 <toggle>，已兼容");
          unknownAttrs(ctx, "toggle", open.attrs);
          const name = fieldName(ctx, open.attrs, "toggle");
          const label = trim(attrStr(open.attrs, "label")) ?? trim(inner) ?? name;
          push({ tag: "checker", name, text: label, ...(attrFlag(open.attrs, "checked") ? { checked: true } : {}) });
          i = next;
          continue;
        }
        case "form": {
          flushProse();
          const { inner, next } = readInner();
          unknownAttrs(ctx, "form", open.attrs);
          const formName = trim(attrStr(open.attrs, "name")) ?? `form${ctx.auto += 1}`;
          const elements = parseBody(inner, ctx);
          finalizeForm(ctx, elements);
          push({ tag: "form", name: formName, elements });
          i = next;
          continue;
        }
        default: {
          // 不认识的标签：按普通文字显示，记一条
          issue(ctx, "unknown_tag", `不认识的标签 <${open.rawName}>，按普通文字显示`);
          if (open.selfClosing) {
            const readable = [trim(attrStr(open.attrs, "title", "label")), trim(attrStr(open.attrs, "value", "text"))].filter(Boolean).join("：");
            prose += readable || open.raw;
          } else {
            const found = findMatchingClose(body, open.end, open.name, ctx.streaming);
            if (found.closed && /<(?:input|choice|select|multiselect|date|time|datetime|toggle|checkbox|button|form)(?=[\s/>]|$)/i.test(found.body)) {
              ctx.interactionBroken = true;
            }
            prose += (found.closed ? found.body.trim() : open.raw);
            if (found.closed) { i = found.end; continue; }
          }
          i = open.end;
          continue;
        }
      }
    }
    prose += body[i]!;
    i += 1;
  }
  flushProse();

  // 字段名去重（整个卡片范围内）
  const fields: Field[] = [];
  collect(raw, fields, []);
  const seen = new Set<string>();
  for (const f of fields) {
    const name = f.name;
    if (!name) continue;
    if (seen.has(name)) {
      let suffix = 2;
      while (seen.has(`${name}_${suffix}`)) suffix += 1;
      const renamed = `${name}_${suffix}`;
      issue(ctx, "duplicate_field_name", `字段 name「${name}」重复，后一个改成 ${renamed}`);
      f.name = renamed;
    }
    seen.add(f.name!);
  }
  return raw;
}

function parseOptionChildren(inner: string): Array<{ text: string; value: string }> {
  const options: Array<{ text: string; value: string }> = [];
  let i = 0;
  while (i < inner.length) {
    if (inner[i] === "<") {
      const open = scanTagAt(inner, i);
      if (open?.name === "option") {
        let label = trim(attrStr(open.attrs, "label", "text")) ?? "";
        let next = open.end;
        if (!open.selfClosing) {
          const close = findMatchingClose(inner, open.end, "option");
          label = close.body.trim() || label;
          next = close.end;
        }
        const value = trim(attrStr(open.attrs, "value")) ?? label;
        if (label || value) options.push({ text: label || value, value });
        i = next;
        continue;
      }
    }
    i += 1;
  }
  return options;
}

/** 一张卡片（或一个表单）里的收尾：有字段且有主按钮时标成提交按钮；多个主按钮留第一个。有字段但没写按钮是合法的活卡片，不再补提交按钮。 */
function finalizeForm(ctx: Ctx, elements: CardElement[], top = false): void {
  const fields: Field[] = [];
  const buttons: Button[] = [];
  collect(elements, fields, buttons);
  const actionButtons = buttons.filter(isActionButton);
  if (fields.length && actionButtons.length && !ctx.streaming && !actionButtons.some((b) => b.form_action_type === "submit")) {
    const primary = actionButtons.find((b) => b.type === "primary_filled");
    if (primary) primary.form_action_type = "submit";
  }
  if (top) {
    let primarySeen = false;
    for (const b of buttons) {
      if (b.type !== "primary_filled") continue;
      if (primarySeen) {
        b.type = "default";
        issue(ctx, "multiple_primary_buttons", `一张卡片最多一个主按钮，「${typeof b.text === "string" ? b.text : b.text.content}」改成了次要按钮`);
      } else primarySeen = true;
    }
  }
}

export type CardKind = "display" | "live" | "quick_choice" | "question";

/** 一次遍历把卡片分成四类：问题卡（有动作按钮）、快捷提问（仅一道单选无动作按钮）、活卡片（其余有字段无动作按钮）、纯展示。 */
export function classifyCard(card: Card): CardKind {
  const fields: Field[] = [];
  const buttons: Button[] = [];
  collect(card.body.elements, fields, buttons);
  if (buttons.some(isActionButton)) return "question";
  if (fields.length === 1 && fields[0]!.tag === "select_static") return "quick_choice";
  if (fields.length > 0) return "live";
  return "display";
}

/** 快捷提问：只有一道单选、没有别的字段、也没有动作按钮，选项画成按钮，点一个就是回答。 */
export const cardIsQuickChoice = (card: Card): boolean => classifyCard(card) === "quick_choice";

/** 活卡片：有字段、没有动作按钮，且不是快捷提问；永远不定格，随时存值。 */
export const cardIsLive = (card: Card): boolean => classifyCard(card) === "live";

/** 卡片里有没有动作按钮（不含纯打开链接的按钮）。 */
export const cardHasActionButtons = (card: Card): boolean => classifyCard(card) === "question";

/** 卡片是否要这一轮停下来等用户：有动作按钮（问题卡）或快捷提问。活卡片不让这一轮停下。 */
export const cardIsInteractive = (card: Card): boolean => {
  const kind = classifyCard(card);
  return kind === "question" || kind === "quick_choice";
};

/** 卡片是否需要在服务端建记录：问题卡、快捷提问、活卡片都要；纯展示卡不需要。 */
export const cardNeedsRecord = (card: Card): boolean => classifyCard(card) !== "display";

/** 这一轮的结束原因是否属于异常中断（超长、中止、出错）：异常结束时卡片交互部分一律只读。 */
export function isAbnormalStopReason(stopReason?: string): boolean {
  return stopReason === "length" || stopReason === "aborted" || stopReason === "error";
}

/** 一张已解析的卡片是否可以启用交互记录：这一轮正常结束、卡片真的闭合、且没有破坏交互语义的解析错误。 */
export function cardSegmentCanActivate(
  segment: Extract<ReplySegment, { type: "card" }>,
  stopReason?: string,
): boolean {
  return !isAbnormalStopReason(stopReason) && segment.closed && !segment.interactionBroken;
}

/** 这一轮因异常结束而把交互卡片降为只读时，给下一轮看的写法反馈。 */
export function inlineCardStopIssue(stopReason?: string): CardIssue | null {
  if (stopReason === "length") {
    return {
      severity: "warning",
      code: "turn_truncated_length",
      message: "上一条回复因输出达到长度上限而中断，里面的交互卡片已按只读显示、未启用操作；下次写精简一点并完整写出 </card>",
    };
  }
  if (stopReason === "aborted") {
    return {
      severity: "warning",
      code: "turn_aborted",
      message: "上一条回复中途被中断，里面的交互卡片已按只读显示、未启用操作",
    };
  }
  if (stopReason === "error") {
    return {
      severity: "warning",
      code: "turn_error",
      message: "上一条回复生成出错中断，里面的交互卡片已按只读显示、未启用操作",
    };
  }
  return null;
}

function parseCardBlock(block: Block, streaming: boolean): Extract<ReplySegment, { type: "card" }> {
  const ctx: Ctx = { issues: [], streaming: streaming && !block.closed, auto: 0, interactionBroken: false };
  const open = streaming && !block.closed;
  const closed = Boolean(block.closed);
  if (!closed && !open) issue(ctx, "unclosed_card", block.beforeNext ? "上一张卡片缺少 </card>，已在新卡片前补上" : "卡片缺少结束标签 </card>，已补到回复结尾");
  unknownAttrs(ctx, "card", block.attrs ?? {});
  let body = block.body ?? "";
  if (open) body = trimPartialTag(body);
  let title = trim(attrStr(block.attrs ?? {}, "title"));
  let subtitle = trim(attrStr(block.attrs ?? {}, "subtitle"));
  if (!title) {
    const lines = body.split("\n");
    let idx = 0;
    while (idx < lines.length && !lines[idx]!.trim()) idx += 1;
    const h = lines[idx]?.match(/^#\s+(.+?)\s*#*\s*$/);
    if (h) {
      title = h[1]!.trim();
      idx += 1;
      if (!subtitle && lines[idx]?.trim() && !BLOCK_START.test(lines[idx]!)) { subtitle = lines[idx]!.trim(); idx += 1; }
      body = lines.slice(idx).join("\n");
    }
  }
  const badgeText = trim(attrStr(block.attrs ?? {}, "badge"));
  const badge = badgeText ? { text: badgeText, tone: badgeTone(ctx, attrStr(block.attrs ?? {}, "tone", "badge-tone"), "card") } : undefined;
  const elements = parseBody(body, ctx);
  finalizeForm(ctx, elements, true);
  if (!elements.length && !title && !open) issue(ctx, "empty_card", "卡片是空的");
  const card: Card = {
    schema: "2.0",
    ...(title ? { header: { title, ...(subtitle ? { subtitle } : {}), ...(badge ? { badge } : {}) } } : {}),
    body: { elements },
  };
  if (!open && cardNeedsRecord(card)) {
    if (!closed) {
      const unclosed = ctx.issues.find((entry) => entry.code === "unclosed_card");
      if (unclosed) unclosed.message += "；交互部分已按只读显示、未启用操作";
    } else if (ctx.interactionBroken) {
      issue(ctx, "interaction_readonly", "卡片里有字段或按钮解析异常，交互部分已按只读显示、未启用操作");
    }
  }
  return {
    type: "card",
    card,
    issues: ctx.issues,
    streaming: open,
    closed,
    interactionBroken: ctx.interactionBroken,
    digest: inlineCardDigest(block.raw ?? ""),
  };
}

/** 解析一条回复（完整或流式中）：切成文字段和卡片段，收齐写法问题。 */
export function parseReply(source: string, options: ParseReplyOptions = {}): ParsedReply {
  const streaming = options.streaming ?? false;
  const { blocks, pending } = splitBlocks(String(source ?? ""), streaming);
  const segments: ReplySegment[] = [];
  const issues: CardIssue[] = [];
  for (const block of blocks) {
    if (block.kind === "text") {
      const t = (block.text ?? "").trim();
      if (t) segments.push({ type: "text", text: t });
    } else {
      const seg = parseCardBlock(block, streaming);
      issues.push(...seg.issues);
      segments.push(seg);
    }
  }
  return { segments, issues, pending };
}

/** 回复里有几张卡片、第几张要用户操作 */
export function replyCards(source: string): { card: Card; interactive: boolean }[] {
  return parseReply(source).segments.flatMap((s) => (s.type === "card" ? [{ card: s.card, interactive: cardIsInteractive(s.card) }] : []));
}

const MAX_CARD_ISSUES_CHARS = 2000;
const MAX_CARD_ISSUES_LINES = 10;
const MAX_CARD_ISSUES_PER_CODE = 2;

/** 把写法问题写成给模型看的一两句：下一轮随上下文送给它，不另开一轮。没有问题返回空串；条目太多时合并同类错误并限制总长。 */
export function formatCardIssues(issues: CardIssue[]): string {
  if (!issues.length) return "";
  const header = "上一条回复里的卡片已经尽量显示给用户了，有几处写法可以改对：\n";
  // 1. 先按完全相同的 (code, message) 去重计数
  const deduped: { code: string; message: string; count: number }[] = [];
  const exactIndex = new Map<string, number>();
  for (const item of issues) {
    const key = `${item.code}\0${item.message}`;
    const idx = exactIndex.get(key);
    if (idx !== undefined) {
      deduped[idx]!.count += 1;
    } else {
      exactIndex.set(key, deduped.length);
      deduped.push({ code: item.code, message: item.message, count: 1 });
    }
  }
  const formatEntry = (entry: { message: string; count: number }) =>
    entry.count > 1 ? `- ${entry.message}（共 ${entry.count} 处）` : `- ${entry.message}`;

  let lines = deduped.map(formatEntry);
  let output = `${header}${lines.join("\n")}`;

  // 2. 仍然过长或条目过多时，按 code 合并同类错误（每类保留前 2 条示例，其余汇总条数）
  if (lines.length > MAX_CARD_ISSUES_LINES || output.length > MAX_CARD_ISSUES_CHARS) {
    const byCode = new Map<string, { code: string; message: string; count: number }[]>();
    for (const entry of deduped) {
      const group = byCode.get(entry.code);
      if (group) group.push(entry);
      else byCode.set(entry.code, [entry]);
    }
    const grouped: string[] = [];
    for (const [code, entries] of byCode.entries()) {
      const kept = entries.slice(0, MAX_CARD_ISSUES_PER_CODE);
      for (const entry of kept) grouped.push(formatEntry(entry));
      const omittedCount = entries.slice(MAX_CARD_ISSUES_PER_CODE).reduce((sum, entry) => sum + entry.count, 0);
      if (omittedCount > 0) grouped.push(`- ……另有 ${omittedCount} 处同类问题（${code}）`);
    }
    lines = grouped;
    output = `${header}${lines.join("\n")}`;
  }

  // 3. 兜底硬上限，防止单条超长或种类过多把反馈撑爆
  if (output.length > MAX_CARD_ISSUES_CHARS) {
    const kept: string[] = [];
    let used = header.length;
    let remaining = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const tailReserve = 40;
      if (used + line.length + 1 + tailReserve > MAX_CARD_ISSUES_CHARS) {
        remaining = lines.length - i;
        break;
      }
      kept.push(line);
      used += line.length + 1;
    }
    if (remaining > 0) kept.push(`- ……其余 ${remaining} 条同类问题已省略`);
    output = `${header}${kept.join("\n")}`;
    if (output.length > MAX_CARD_ISSUES_CHARS) output = `${output.slice(0, MAX_CARD_ISSUES_CHARS - 1)}…`;
  }
  return output;
}

/** 卡片的文字版：复制、收藏、搜索历史和给模型看的摘要都用它。 */
const t = (v: unknown): string => (typeof v === "string" ? v : v && typeof v === "object" && "content" in v ? t((v as { content?: unknown }).content) : "");

/** 表格单元格的文字版：徽标写成 `[词]`，混写的按先后排。 */
function tableCellText(value: unknown): string {
  if (typeof value !== "object" || value === null) return String(value ?? "");
  if ((value as { tag?: unknown }).tag === "text_with_badges") {
    return ((value as { parts?: unknown[] }).parts ?? []).map((part) => (typeof part === "string" ? part : `[${t((part as { text?: unknown }).text)}]`)).join(" ");
  }
  return `[${t((value as { text?: unknown }).text)}]`;
}

export interface CardPlainTextOptions {
  /**
   * 明确指定使用哪一份内容：
   * - `"original"`（默认）：只用原始卡片定义（用于历史搜索、收藏和原始历史，不混入后来的用户答案）
   * - `"current"`：未定格卡片复制时使用当前字段值 `values`
   * - `"snapshot"`：已定格卡片复制时使用提交时的定格快照 `result`
   */
  mode?: "original" | "current" | "snapshot";
  values?: Record<string, unknown>;
  result?: CardActionResult;
  status?: CardState["status"];
}

export function cardPlainText(card: Card, options: CardPlainTextOptions = {}): string {
  const mode = options.mode ?? "original";
  const useState = mode === "current" || mode === "snapshot";
  const values = useState ? options.values : undefined;
  const hasVal = (name?: string): boolean => Boolean(useState && name && values && Object.prototype.hasOwnProperty.call(values, name));
  const valOf = (name?: string): unknown => (name && values ? values[name] : undefined);

  const title = card.header?.title ? t(card.header.title) : "";
  const subtitle = card.header?.subtitle ? t(card.header.subtitle) : "";
  const ended = mode === "snapshot" && options.result?.action?.kind === "ended";
  const badgeText = mode === "snapshot" && options.status === "done"
    ? (ended ? "已结束" : "已提交")
    : card.header?.badge ? t(card.header.badge.text) : "";
  const headerLine = title && badgeText ? `${title} [${badgeText}]` : title || (badgeText ? `[${badgeText}]` : "");
  const lines: string[] = [];
  if (headerLine) lines.push(headerLine);
  if (subtitle) lines.push(subtitle);

  const visit = (elements: CardElement[]) => {
    for (const el of elements) {
      switch (el.tag) {
        case "markdown": lines.push(t(el.content)); break;
        case "div": lines.push(t(el.text)); break;
        case "stat": lines.push(`${t(el.label)}：${t(el.value)}${el.unit ? ` ${t(el.unit)}` : ""}${el.note ? `（${t(el.note)}）` : ""}`); break;
        case "badge": lines.push(`[${t(el.text)}]`); break;
        case "item": lines.push(`- ${t(el.title)}${el.description ? `：${t(el.description)}` : ""}${el.badge ? ` [${t(el.badge.text)}]` : el.value ? ` ${t(el.value)}` : el.button ? ` ${t(el.button.text)}` : ""}`); break;
        case "progress": lines.push(`${el.label ? `${t(el.label)}：` : ""}${el.steps ? el.steps.map((s) => `${t(s.label)}${s.status === "done" ? "✓" : s.status === "current" ? "●" : "○"}`).join(" → ") : `${el.current ?? 0} / ${el.total ?? 0}`}`); break;
        case "share": {
          if (el.title) lines.push(t(el.title));
          const u = el.unit ? t(el.unit) : undefined;
          const pcts = computeSharePercentages(el.items.map((item) => item.value));
          el.items.forEach((item, idx) => {
            const valText = formatShareValue(item, u);
            const pctText = formatSharePercent(pcts[idx]!, item.value);
            lines.push(`${t(item.label)} ${valText}（${pctText}）`);
          });
          break;
        }
        case "callout": lines.push(`${el.title ? `${t(el.title)}：` : ""}${t(el.content)}`); break;
        case "trend": {
          if (el.title) lines.push(t(el.title));
          const u = el.unit ? t(el.unit) : undefined;
          for (const item of el.series) {
            const name = item.label ? `${t(item.label)}：` : "";
            lines.push(`${name}${item.points.map((point) => `${t(point.label)} ${point.value === null ? "—" : formatShareValue({ value: point.value, raw_value: point.raw_value }, u)}`).join("、")}`);
          }
          break;
        }
        case "bars": {
          if (el.title) lines.push(t(el.title));
          const u = el.unit ? t(el.unit) : undefined;
          const { display } = prepareBarItems(el.items, u, el.sort);
          for (const item of display) lines.push(`${item.label} ${item.valueText}${item.note ? `（${item.note}）` : ""}`);
          break;
        }
        case "timeline": {
          if (el.title) lines.push(t(el.title));
          for (const event of el.events) lines.push(`${t(event.time)} ${t(event.title)}${event.note ? `：${t(event.note)}` : ""}`);
          break;
        }
        case "table": lines.push(el.columns.map((c) => t(c.display_name)).join(" | ")); for (const row of el.rows) lines.push(el.columns.map((c) => tableCellText(row[c.name])).join(" | ")); break;
        case "img": lines.push(t(el.alt)); break;
        case "hr": break;
        case "form": visit(el.elements); break;
        case "column_set": for (const c of el.columns) visit(c.elements); break;
        case "collapsible_panel": lines.push(typeof el.header.title === "string" ? el.header.title : t(el.header.title.content)); visit(el.elements); break;
        case "input": {
          const v = hasVal(el.name) ? valOf(el.name) : el.default_value;
          const empty = v === undefined || v === null || String(v) === "";
          const shown = el.input_type === "password" ? (empty ? "______" : "••••••") : (empty ? "______" : String(v));
          lines.push(`${t(el.label) || el.name || ""}：${shown}`);
          break;
        }
        case "select_static":
        case "overflow": {
          const label = t(el.label) || el.name || "";
          if (useState) {
            const raw = hasVal(el.name) ? valOf(el.name) : (el.tag === "select_static" ? el.initial_option : undefined);
            if (raw === "__custom__") {
              const customText = el.name && values ? String(values[`${el.name}__custom`] ?? "").trim() : "";
              lines.push(`${label}：${customText || "（没填）"}`);
              break;
            }
            if (raw !== undefined && raw !== null && String(raw) !== "") {
              const matched = el.options.find((o) => o.value === String(raw));
              lines.push(`${label}：${matched ? t(matched.text) : String(raw)}`);
              break;
            }
          }
          lines.push(`${label}：${el.options.map((o) => t(o.text)).join(" / ")}`);
          break;
        }
        case "multi_select_static": {
          const label = t(el.label) || el.name || "";
          if (useState) {
            const raw = hasVal(el.name) ? valOf(el.name) : el.initial_options;
            if (Array.isArray(raw) && raw.length) {
              const chosen = raw.map((v) => {
                const matched = el.options.find((o) => o.value === String(v));
                return matched ? t(matched.text) : String(v);
              });
              lines.push(`${label}：${chosen.join("、")}`);
              break;
            }
            if (typeof raw === "string" && raw) {
              lines.push(`${label}：${raw}`);
              break;
            }
          }
          lines.push(`${label}：${el.options.map((o) => t(o.text)).join(" / ")}`);
          break;
        }
        case "date_picker":
        case "picker_time":
        case "picker_datetime": {
          const init = el.tag === "date_picker" ? el.initial_date : el.tag === "picker_time" ? el.initial_time : el.initial_datetime;
          const v = hasVal(el.name) ? valOf(el.name) : init;
          const shown = v !== undefined && v !== null && String(v) !== "" ? String(v) : "______";
          lines.push(`${t(el.label) || el.name || ""}：${shown}`);
          break;
        }
        case "checker": {
          const checked = hasVal(el.name) ? Boolean(valOf(el.name)) : Boolean(el.checked);
          lines.push(`${checked ? "☑" : "☐"} ${t(el.text) || t(el.label) || ""}`);
          break;
        }
        case "button": if (el.form_action_type !== "submit") lines.push(`［${t(el.text)}］`); break;
        case "interactive_container": visit(el.elements); break;
      }
    }
  };
  visit(card.body.elements);
  if (mode === "snapshot" && options.result?.buttonText) {
    const btnLine = `［${options.result.buttonText}］`;
    if (!lines.includes(btnLine)) lines.push(btnLine);
  }
  return lines.filter((l) => l.trim()).join("\n");
}

/**
 * 复制当前卡片记录的文字版：
 * - 已定格（status === "done"）：显式使用 `mode: "snapshot"`（定格时的 `record.result` 快照）；
 * - 未定格（status === "open"）：显式使用 `mode: "current"`（当前用户已改的值 `record.values`）。
 */
export function cardRecordPlainText(record: Pick<CardState, "card" | "status" | "values" | "result">): string {
  if (record.status === "done") {
    const snapshotValues = record.result?.values ?? record.result?.fields;
    return cardPlainText(record.card, {
      mode: "snapshot",
      values: snapshotValues,
      result: record.result,
      status: "done",
    });
  }
  return cardPlainText(record.card, {
    mode: "current",
    values: record.values,
    status: "open",
  });
}

/**
 * 一条回复的文字版：气泡照旧，卡片换成文字。
 * 不传 `records` 时只用原始卡片定义（历史搜索、收藏等不混入后来的答案）；
 * 传入 `records`（复制当前消息时）对有记录的卡片显式按当前值或定格快照输出。
 */
export function replyPlainText(source: string, records?: ReadonlyArray<Pick<CardState, "card" | "status" | "values" | "result"> | undefined>): string {
  let cardIdx = 0;
  return parseReply(source).segments.map((s) => {
    if (s.type === "text") return s.text;
    const record = records?.[cardIdx++];
    return record ? cardRecordPlainText(record) : cardPlainText(s.card);
  }).join("\n\n");
}

/** 给模型看的摘要：一行标题，再加卡片里最要紧的一两句（和旧卡片的历史行一样）。 */
export function cardHistorySummary(card: Card): string {
  const plain = cardPlainText(card).split("\n").map((l) => l.trim()).filter(Boolean);
  const header = card.header?.title ? t(card.header.title) : "";
  if (!plain.length) return header ? `（卡片「${header}」）` : "（一张卡片）";
  const body = header ? plain.slice(1) : plain;
  const summary = body.slice(0, 2).join("；");
  return `（卡片「${header || "未命名卡片"}」${summary ? `：${summary}` : ""}）`;
}

/** 回复给模型看的历史：卡片只留一行摘要。 */
export function replyHistoryText(source: string): string {
  return parseReply(source).segments.map((s) => (s.type === "text" ? s.text : cardHistorySummary(s.card))).join("\n\n");
}
