import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { redactSensitiveText } from "../text.ts";

/** 压缩前传给记忆插件的对话摘录字符上限。 */
export const PRE_COMPACT_TRANSCRIPT_MAX_CHARS = 12_000;
/** 压缩前本地记忆单次最多提取的条目数。 */
export const PRE_COMPACT_LOCAL_MAX_ITEMS = 8;

const DURABLE_MEMORY_CUE_RE =
  /(?:(?:^|[，,\s])(?:请|帮我)?记住(?![得住])|(?:请|帮我)?记下来|以后(?:[^。！？；\n]{0,12}?(?:都|请|统一|一律|不要|别)|默认(?:用|使用|按))|从现在起|每次(?:[^。！？；\n]{0,8}?(?:都|请|一律|不要|别))|(?:^|[，,\s])(?:不要再|别再)|默认(?:都|请|统一|一律)(?:用|使用|按)|\b(?:please\s+)?remember\s+(?:that|to|:)|\bfrom now on\b|\bgoing forward\b|\b(?:please\s+)?(?:always|never)\s+(?:use|write|reply|respond|format|keep|run|include|avoid|send|output|commit|push)\b)/i;

const QUESTION_RE =
  /[?？]\s*$|(?:吗|呢)\s*[。！!]?$|^(?:请问|能不能|可不可以|是不是|要不要|有没有|是否|为什么|怎么|如何|啥|什么|哪个|哪些|哪里|在哪|谁)|(?:是什么|怎么做|怎么用|怎么写|怎么办|为什么|有没有|是不是|能不能|可不可以|帮我查(?:下|一下|查)?|查一下|确认一下|告诉我)|^(?:what|why|how|when|where|who|which|is|are|was|were|do|does|did|can|could|would|should|will)\b/i;

const REPORTED_SPEECH_RE =
  /(?:^(?:转述|引用|原话|摘录|听说|据说)[：:\s]?|(?:^|[，,])\s*(?:他|她|它|他们|她们|别人|对方|有人|同事|客户|老板|领导|朋友|产品|甲方|上游|文档|文章|帖子|评论|原文|截图|日志|群友|网友|小[A-Za-z\u4e00-\u9fa5]|老[A-Za-z\u4e00-\u9fa5])[^。！？；\n]{0,8}(?:说|提到|写(?:道|着)?|表示|要求|建议|规定|强调|提醒|讲|回复|反馈|让我|让我们)|\b(?:he|she|they|someone|somebody|a colleague|colleague|client|customer|boss|manager|author|docs?|documentation|article|post)\s+(?:said|says|told|asked|mentioned|wrote|writes|noted|suggested|recommends?|requires?|insists?)\b|\b(?:according to|quoting|quote:)\b)/i;

const GROUP_USER_LINE_RE = /^(?:用户|User)[：:]\s*/i;
const TRAILING_QUOTE_OR_FILES_RE = /(?:（引用：「[^」]*」\）|（附件：[^）]*）)+\s*$/g;

function hasRedactedSecret(redacted: string): boolean {
  return (
    redacted.includes("[REDACTED]") ||
    redacted.includes("[REDACTED_URL]") ||
    redacted.includes("whsec_••••") ||
    redacted.includes("••••••")
  );
}

function stripNowBlock(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("【现在】")) return trimmed;
  const sep = trimmed.indexOf("\n\n");
  return sep >= 0 ? trimmed.slice(sep + 2).trim() : "";
}

function extractUserAuthoredLines(raw: string, isGroup: boolean): string[] {
  const body = stripNowBlock(raw);
  if (!body) return [];
  const out: string[] = [];
  let inFence = false;
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^(?:`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (
      line.startsWith("[hob-") ||
      line.startsWith(">") ||
      line.startsWith("（引用我之前的话：") ||
      line.startsWith("附件：") ||
      line.startsWith("<") ||
      line.startsWith("以下是知识库")
    ) {
      continue;
    }
    if (isGroup) {
      if (!GROUP_USER_LINE_RE.test(line)) continue;
      const content = line.replace(GROUP_USER_LINE_RE, "").replace(TRAILING_QUOTE_OR_FILES_RE, "").trim();
      if (content) out.push(content);
    } else {
      out.push(line);
    }
  }
  return out;
}

function splitSentences(text: string): string[] {
  const parts = text.match(/[^。！？；!?\n]+(?:[。！？；!?]+|$)/g) ?? [];
  const out: string[] = [];
  for (const part of parts) {
    for (const sub of part.split(/(?<=\.)(?=\s|$)/)) {
      const trimmed = sub.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

function extractText(message: AgentMessage): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const item = block as { type?: unknown; text?: unknown };
    if (item.type === "text" && typeof item.text === "string") {
      parts.push(item.text);
    }
  }
  return parts.join("\n");
}

function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

/**
 * 把即将被压缩掉的消息整理成脱敏后的紧凑对话文本（优先保留最新的对话回合），
 * 供远程记忆服务（Kioku / Lore）在压缩前提取值得长期记住的信息。
 */
export function formatPreCompactTranscript(
  messages: readonly AgentMessage[],
  maxChars = PRE_COMPACT_TRANSCRIPT_MAX_CHARS,
  knownSecrets?: Iterable<string>,
): string {
  const secrets = knownSecrets ? [...knownSecrets] : undefined;
  const lines: string[] = [];
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const raw = extractText(message).trim();
    if (!raw) continue;
    const clean = redactSensitiveText(raw, secrets).replace(/\r\n/g, "\n").trim();
    if (!clean) continue;
    const label = message.role === "user" ? "User" : "Assistant";
    lines.push(`${label}: ${clipText(clean, 1_500)}`);
  }
  if (lines.length === 0) return "";

  const kept: string[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const cost = line.length + (kept.length > 0 ? 2 : 0);
    if (used + cost > maxChars) {
      if (kept.length === 0) {
        kept.unshift(clipText(line, maxChars));
      }
      break;
    }
    kept.unshift(line);
    used += cost;
  }
  return kept.join("\n\n");
}

export interface ExtractLocalPreCompactOptions {
  maxItems?: number;
  knownSecrets?: Iterable<string>;
  /** 会话类型：群聊时只提取「用户：…」行，忽略其他助手与系统发言。 */
  chatType?: "direct" | "group" | "subagent" | "cron";
}

/**
 * 从即将被压缩掉的用户消息里提取用户本人明确表达长期要求的那一句（不是整条消息），
 * 排除问句、转述别人的话、群里其他助手发言以及含敏感信息的句子，供本地记忆写入当日笔记。
 */
export function extractLocalPreCompactNotes(
  messages: readonly AgentMessage[],
  options: ExtractLocalPreCompactOptions = {},
): string[] {
  const maxItems = options.maxItems ?? PRE_COMPACT_LOCAL_MAX_ITEMS;
  const secrets = options.knownSecrets ? [...options.knownSecrets] : undefined;
  const isGroup = options.chatType === "group";
  const notes: string[] = [];
  const seen = new Set<string>();

  for (const message of messages) {
    if (message.role !== "user") continue;
    const raw = extractText(message).trim();
    if (!raw) continue;

    for (const line of extractUserAuthoredLines(raw, isGroup)) {
      for (const sentence of splitSentences(line)) {
        if (sentence.length < 6) continue;
        if (QUESTION_RE.test(sentence)) continue;
        if (REPORTED_SPEECH_RE.test(sentence)) continue;
        if (!DURABLE_MEMORY_CUE_RE.test(sentence)) continue;

        const redacted = redactSensitiveText(sentence, secrets);
        if (hasRedactedSecret(redacted)) continue;
        const normalized = redacted.replace(/\s+/g, " ").trim();
        if (!normalized || normalized.length < 6) continue;
        const clipped = clipText(normalized, 280);
        const key = clipped.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        notes.push(clipped);
      }
    }
  }

  return notes.slice(-maxItems);
}
