import { existsSync, readFileSync } from "node:fs";
import { Type } from "typebox";
import type { ImageContent, TextContent, ToolResultMessage } from "@earendil-works/pi-ai";
import type { SessionEntry, SessionManager, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { extractSpillInfo } from "./prune-summary.ts";

export const READ_TOOL_OUTPUT_TOOL_NAME = "read_tool_output";

const DEFAULT_READ_LIMIT = 8_000;
const MIN_READ_LIMIT = 200;
const MAX_READ_LIMIT = 24_000;
const QUERY_CONTEXT_LINES = 2;

export interface OriginalToolOutput {
  callId: string;
  toolName: string;
  isError: boolean;
  text: string;
  images: ImageContent[];
  fromSpillFile?: string;
}

/**
 * 从会话原始分支（不受 context_edit 影响）按 callId 取回工具调用的完整原始输出。
 * 若原结果在落盘前已由 Hob spillDir 写出全文且文件仍存在，优先读取落盘全文。
 */
export function findOriginalToolResult(
  branchEntries: readonly SessionEntry[],
  callId: string,
): OriginalToolOutput | undefined {
  const target = callId.trim();
  if (!target) return undefined;

  for (let i = branchEntries.length - 1; i >= 0; i--) {
    const entry = branchEntries[i]!;
    if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
    const message = entry.message as ToolResultMessage;
    if (message.toolCallId !== target) continue;

    const textParts: string[] = [];
    const images: ImageContent[] = [];
    for (const block of message.content) {
      if (block.type === "text") textParts.push(block.text);
      else if (block.type === "image") images.push(block);
    }
    let text = textParts.join("\n");
    let fromSpillFile: string | undefined;
    const spill = extractSpillInfo(text);
    if (spill?.path && existsSync(spill.path)) {
      try {
        text = readFileSync(spill.path, "utf8");
        fromSpillFile = spill.path;
      } catch {
        // 落盘文件不可读时退回会话中保存的原始文本
      }
    }
    return {
      callId: message.toolCallId,
      toolName: message.toolName,
      isError: message.isError,
      text,
      images,
      ...(fromSpillFile ? { fromSpillFile } : {}),
    };
  }
  return undefined;
}

function listRecentCallIds(branchEntries: readonly SessionEntry[], maxCount = 5): string[] {
  const recent: string[] = [];
  const seen = new Set<string>();
  for (let i = branchEntries.length - 1; i >= 0 && recent.length < maxCount; i--) {
    const entry = branchEntries[i]!;
    if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
    const msg = entry.message as ToolResultMessage;
    if (msg.toolCallId && !seen.has(msg.toolCallId)) {
      seen.add(msg.toolCallId);
      recent.push(`${msg.toolCallId} (${msg.toolName})`);
    }
  }
  return recent;
}

function formatQueryMatches(
  fullText: string,
  query: string,
  limit: number,
  headerPrefix: string,
): string {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  const lines = fullText.split(/\r?\n/);
  const matchedLineNumbers = new Set<number>();

  for (let i = 0; i < lines.length; i++) {
    const lower = lines[i]!.toLocaleLowerCase();
    if (terms.every((term) => lower.includes(term))) {
      const start = Math.max(0, i - QUERY_CONTEXT_LINES);
      const end = Math.min(lines.length - 1, i + QUERY_CONTEXT_LINES);
      for (let j = start; j <= end; j++) matchedLineNumbers.add(j);
    }
  }

  if (matchedLineNumbers.size === 0) {
    return `${headerPrefix} 未在 ${fullText.length} 字原文中找到包含「${query.trim()}」的行。可去掉 query 并传 offset/limit 分段查看。`;
  }

  const sorted = [...matchedLineNumbers].sort((a, b) => a - b);
  const chunks: string[] = [];
  let usedChars = 0;
  let prev = -2;
  let truncated = false;

  for (const idx of sorted) {
    const sep = prev >= 0 && idx > prev + 1 ? "...\n" : "";
    const formatted = `${sep}${idx + 1}: ${lines[idx]!}`;
    if (usedChars + formatted.length > limit) {
      truncated = true;
      break;
    }
    chunks.push(formatted);
    usedChars += formatted.length + 1;
    prev = idx;
  }

  const tailNote = truncated ? `\n（匹配内容超出 ${limit} 字上限，换更具体的 query 或用 offset/limit 分段读取）` : "";
  return `${headerPrefix} 关键词「${query.trim()}」命中：\n${chunks.join("\n")}${tailNote}`;
}

/** 按 offset/limit 或 query 格式化取回的工具原文片段。 */
export function formatOriginalToolOutput(
  original: OriginalToolOutput,
  params: { offset?: number; limit?: number; query?: string; includeImages?: boolean },
): { content: (TextContent | ImageContent)[]; text: string } {
  const offset =
    typeof params.offset === "number" && Number.isFinite(params.offset) && params.offset > 0
      ? Math.floor(params.offset)
      : 0;
  const rawLimit =
    typeof params.limit === "number" && Number.isFinite(params.limit)
      ? Math.floor(params.limit)
      : DEFAULT_READ_LIMIT;
  const limit = Math.min(MAX_READ_LIMIT, Math.max(MIN_READ_LIMIT, rawLimit));
  const query = typeof params.query === "string" ? params.query.trim() : "";
  const imageNote =
    original.images.length > 0 && !params.includeImages
      ? `；另含 ${original.images.length} 张原图（传 includeImages=true 可取回）`
      : "";
  const statusNote = original.isError ? "，原调用失败" : "";
  const headerPrefix = `[工具原文 | ${original.toolName}, callId="${original.callId}"${statusNote}${imageNote}]`;

  let bodyText: string;
  if (query) {
    bodyText = formatQueryMatches(original.text, query, limit, headerPrefix);
  } else {
    const total = original.text.length;
    if (offset >= total && total > 0) {
      bodyText = `${headerPrefix} offset=${offset} 已超出原文总长（共 ${total} 字）。请传更小的 offset。`;
    } else {
      const end = Math.min(total, offset + limit);
      const slice = original.text.slice(offset, end);
      const more = end < total ? `；继续读取请传 offset=${end}` : "（已到末尾）";
      bodyText = `${headerPrefix} 字符 ${offset}–${end} / 共 ${total} 字${more}\n${slice}`;
    }
  }

  const content: (TextContent | ImageContent)[] = [{ type: "text", text: bodyText }];
  if (params.includeImages && original.images.length > 0) {
    content.push(...original.images);
  }
  return { content, text: bodyText };
}

/** 创建按调用 id 取回被缩略/退役工具原文的只读工具。 */
export function createReadToolOutputTool(sessionManager: SessionManager): ToolDefinition<any, any> {
  return {
    name: READ_TOOL_OUTPUT_TOOL_NAME,
    label: "查看工具完整输出",
    description:
      "按调用 id（callId）取回当前会话里已被缩略或省略的原始工具输出（文本或原图）。当历史里的工具结果被换成一行说明、需要核对具体数字或原文细节时调用；支持 offset/limit 分页和 query 关键词定位。",
    parameters: Type.Object({
      callId: Type.String({ description: "缩略说明里给出的工具调用 id（callId）。" }),
      offset: Type.Optional(Type.Number({ description: "从第几个字符开始读，默认 0。" })),
      limit: Type.Optional(Type.Number({ description: "本次最多返回多少字，默认 8000，上限 24000。" })),
      query: Type.Optional(Type.String({ description: "可选关键词（空格分隔），只返回命中的行及前后上下文。" })),
      includeImages: Type.Optional(Type.Boolean({ description: "填 true 一并返回该次调用原本带有的图片，默认 false。" })),
    }),
    execute: async (
      _toolCallId,
      params: { callId: string; offset?: number; limit?: number; query?: string; includeImages?: boolean },
    ) => {
      const callId = typeof params.callId === "string" ? params.callId.trim() : "";
      if (!callId) {
        return {
          content: [{ type: "text", text: "请提供要取回的工具调用 id（callId）。" }],
          details: { found: false },
          isError: true,
        };
      }
      const branch = sessionManager.getBranch();
      const original = findOriginalToolResult(branch, callId);
      if (!original) {
        const recent = listRecentCallIds(branch);
        const hint = recent.length > 0 ? ` 当前会话最近的工具调用：${recent.join("、")}。` : "";
        return {
          content: [{ type: "text", text: `当前会话里找不到 callId="${callId}" 的原始工具输出。${hint}` }],
          details: { found: false, callId },
          isError: true,
        };
      }
      const formatted = formatOriginalToolOutput(original, params);
      return {
        content: formatted.content,
        details: {
          found: true,
          callId: original.callId,
          toolName: original.toolName,
          totalChars: original.text.length,
          imageCount: original.images.length,
          ...(original.fromSpillFile ? { fromSpillFile: original.fromSpillFile } : {}),
        },
      };
    },
  };
}
