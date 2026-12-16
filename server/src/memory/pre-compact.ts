import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { redactSensitiveText } from "../text.ts";

/** 压缩前传给记忆插件的对话摘录字符上限。 */
export const PRE_COMPACT_TRANSCRIPT_MAX_CHARS = 12_000;
/** 压缩前本地记忆单次最多提取的条目数。 */
export const PRE_COMPACT_LOCAL_MAX_ITEMS = 8;

const DURABLE_MEMORY_CUE_RE =
  /(?:记住|请记住|记下来|以后(?:都|请|统一|默认|不要|别)|从现在起|偏好|习惯|规则|约定|决定(?:用|采用|改成|保留)|统一(?:用|使用|改成)|默认(?:用|使用)|不要再|别再|\b(?:remember|prefer|preference|always use|never use|our rule|rule:|decided to|decision:|from now on|convention|constraint)\b)/i;

function hasRedactedSecret(redacted: string): boolean {
  return (
    redacted.includes("[REDACTED]") ||
    redacted.includes("[REDACTED_URL]") ||
    redacted.includes("whsec_••••") ||
    redacted.includes("••••••")
  );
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

/**
 * 从即将被压缩掉的用户消息里提取明确的偏好、规则与决定（不调模型，过滤密钥与短闲聊），
 * 供纯本地记忆插件写入当日笔记。
 */
export function extractLocalPreCompactNotes(
  messages: readonly AgentMessage[],
  maxItems = PRE_COMPACT_LOCAL_MAX_ITEMS,
  knownSecrets?: Iterable<string>,
): string[] {
  const secrets = knownSecrets ? [...knownSecrets] : undefined;
  const notes: string[] = [];
  const seen = new Set<string>();

  for (const message of messages) {
    if (message.role !== "user") continue;
    const raw = extractText(message).trim();
    if (!raw || raw.length < 6) continue;
    if (!DURABLE_MEMORY_CUE_RE.test(raw)) continue;

    const redacted = redactSensitiveText(raw, secrets);
    if (hasRedactedSecret(redacted)) continue;
    const normalized = redacted.replace(/\s+/g, " ").trim();
    if (!normalized || normalized.length < 6) continue;
    const clipped = clipText(normalized, 280);
    const key = clipped.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    notes.push(clipped);
  }

  return notes.slice(-maxItems);
}
