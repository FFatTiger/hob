import { readFileSync } from "node:fs";
import { Type } from "typebox";
import type { ImageContent, TextContent, ToolResultMessage } from "@earendil-works/pi-ai";
import type { SessionEntry, SessionManager, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { extractSpillInfo, summarizeToolResultOneLine } from "./prune-summary.ts";

export const READ_TOOL_OUTPUT_TOOL_NAME = "read_tool_output";

const DEFAULT_READ_LIMIT = 8_000;
const MIN_READ_LIMIT = 200;
const MAX_READ_LIMIT = 24_000;
const MAX_LIST_CALLS = 20;
const QUERY_CONTEXT_LINES = 2;

export interface OriginalToolOutput {
  callId: string;
  toolName: string;
  isError: boolean;
  text: string;
  images: ImageContent[];
  fromSpillFile?: string;
  /** 落盘 trailer 合法但磁盘上的落盘全文已不存在，text 仅为会话中保留的前 N 字。 */
  spillMissing?: boolean;
  spillTotalChars?: number;
}

/**
 * 从会话原始分支（不受 context_edit 影响）按 callId 取回工具调用的完整原始输出。
 * 仅当提供了当前会话的 spillDir 且末尾 trailer 路径经校验位于 spillDir 内时，才读取落盘全文；
 * 若落盘文件已不在，标记 spillMissing 并如实告知只剩前 N 字。
 */
export function findOriginalToolResult(
  branchEntries: readonly SessionEntry[],
  callId: string,
  spillDir?: string,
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
    let spillMissing = false;
    let spillTotalChars: number | undefined;
    const spill = extractSpillInfo(text, { spillDir, callId: message.toolCallId });
    if (spill) {
      if (spill.exists) {
        try {
          text = readFileSync(spill.path, "utf8");
          fromSpillFile = spill.path;
        } catch {
          text = text.slice(0, spill.previewChars);
          spillMissing = true;
          spillTotalChars = spill.totalChars;
        }
      } else {
        text = text.slice(0, spill.previewChars);
        spillMissing = true;
        spillTotalChars = spill.totalChars;
      }
    }
    return {
      callId: message.toolCallId,
      toolName: message.toolName,
      isError: message.isError,
      text,
      images,
      ...(fromSpillFile ? { fromSpillFile } : {}),
      ...(spillMissing ? { spillMissing: true, spillTotalChars } : {}),
    };
  }
  return undefined;
}

interface ListedToolCall {
  callId: string;
  toolName: string;
  summary: string;
}

function collectBranchToolCallArgs(branchEntries: readonly SessionEntry[]): Map<string, Record<string, unknown>> {
  const argsByCallId = new Map<string, Record<string, unknown>>();
  for (const entry of branchEntries) {
    if (entry.type !== "message" || entry.message.role !== "assistant" || !Array.isArray(entry.message.content)) {
      continue;
    }
    for (const block of entry.message.content) {
      if (!block || typeof block !== "object" || block.type !== "toolCall") continue;
      if (typeof block.id !== "string") continue;
      if (block.arguments && typeof block.arguments === "object" && !Array.isArray(block.arguments)) {
        argsByCallId.set(block.id, block.arguments as Record<string, unknown>);
      }
    }
  }
  return argsByCallId;
}

/**
 * 列出当前分支上被缩略（context_edit）或已被压缩移出当前上下文（早于最新 compaction 的 firstKeptEntryId）
 * 的工具调用清单（callId、工具名、一行说明），最近的在前，限条数。
 */
export function listPrunedToolCalls(
  branchEntries: readonly SessionEntry[],
  options?: { spillDir?: string; maxCount?: number },
): { items: ListedToolCall[]; total: number } {
  const maxCount = Math.max(1, options?.maxCount ?? MAX_LIST_CALLS);
  const editedIds = new Set<string>();
  let latestCompactionIdx = -1;
  let latestFirstKeptId: string | undefined;

  for (let i = 0; i < branchEntries.length; i++) {
    const entry = branchEntries[i]!;
    if (entry.type === "context_edit") {
      editedIds.add(entry.targetId);
    } else if (entry.type === "compaction") {
      latestCompactionIdx = i;
      latestFirstKeptId = entry.firstKeptEntryId;
    }
  }

  let compactedBeforeIdx = -1;
  if (latestCompactionIdx >= 0) {
    const keptIdx = latestFirstKeptId
      ? branchEntries.findIndex((entry) => entry.id === latestFirstKeptId)
      : -1;
    compactedBeforeIdx = keptIdx >= 0 ? keptIdx : latestCompactionIdx;
  }

  const argsByCallId = collectBranchToolCallArgs(branchEntries);
  const items: ListedToolCall[] = [];
  const seen = new Set<string>();
  let total = 0;

  for (let i = branchEntries.length - 1; i >= 0; i--) {
    const entry = branchEntries[i]!;
    if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
    const msg = entry.message as ToolResultMessage;
    if (!msg.toolCallId || msg.toolName === READ_TOOL_OUTPUT_TOOL_NAME || seen.has(msg.toolCallId)) {
      continue;
    }
    const isPrunedOrCompacted = editedIds.has(entry.id) || (compactedBeforeIdx > 0 && i < compactedBeforeIdx);
    if (!isPrunedOrCompacted) continue;

    seen.add(msg.toolCallId);
    total += 1;
    if (items.length >= maxCount) continue;

    const rawText = msg.content
      .filter((block): block is TextContent => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    const summary = summarizeToolResultOneLine({
      callId: msg.toolCallId,
      toolName: msg.toolName,
      args: argsByCallId.get(msg.toolCallId),
      text: rawText,
      isError: msg.isError,
      spillDir: options?.spillDir,
    });
    items.push({ callId: msg.toolCallId, toolName: msg.toolName, summary });
  }

  return { items, total };
}

function formatPrunedToolCallList(listed: { items: ListedToolCall[]; total: number }): string {
  if (listed.items.length === 0) {
    return "当前分支上没有被缩略或压缩过的工具调用。";
  }
  const capNote = listed.total > listed.items.length ? `，以下列出最近 ${listed.items.length} 条` : "";
  const header = `当前分支上被缩略或压缩过的工具调用（最近在前，共 ${listed.total} 条${capNote}）：`;
  const lines = listed.items.map((item) => `- callId="${item.callId}" (${item.toolName})：${item.summary}`);
  return `${header}\n${lines.join("\n")}`;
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
  const missingNote = original.spillMissing
    ? `；全文已不在（原共 ${original.spillTotalChars ?? original.text.length} 字），这里只有前 ${original.text.length} 字`
    : "";
  const headerPrefix = `[工具原文 | ${original.toolName}, callId="${original.callId}"${statusNote}${imageNote}${missingNote}]`;

  let bodyText: string;
  if (query) {
    bodyText = formatQueryMatches(original.text, query, limit, headerPrefix);
  } else {
    const total = original.text.length;
    if (offset >= total && total > 0) {
      const limitLabel = original.spillMissing ? `仅存前 ${total} 字` : `共 ${total} 字`;
      bodyText = `${headerPrefix} offset=${offset} 已超出可用长度（${limitLabel}）。请传更小的 offset。`;
    } else {
      const end = Math.min(total, offset + limit);
      const slice = original.text.slice(offset, end);
      const more = end < total ? `；继续读取请传 offset=${end}` : "（已到末尾）";
      const totalLabel = original.spillMissing ? `仅存前 ${total} 字` : `共 ${total} 字`;
      bodyText = `${headerPrefix} 字符 ${offset}–${end} / ${totalLabel}${more}\n${slice}`;
    }
  }

  const content: (TextContent | ImageContent)[] = [{ type: "text", text: bodyText }];
  if (params.includeImages && original.images.length > 0) {
    content.push(...original.images);
  }
  return { content, text: bodyText };
}

/** 创建按调用 id 取回被缩略/退役工具原文的只读工具。 */
export function createReadToolOutputTool(
  sessionManager: SessionManager,
  options?: { spillDir?: string },
): ToolDefinition<any, any> {
  const spillDir = options?.spillDir;
  return {
    name: READ_TOOL_OUTPUT_TOOL_NAME,
    label: "查看工具完整输出",
    description:
      "按调用 id（callId）取回当前会话里已被缩略、省略或压缩的原始工具输出（文本或原图）。当历史里的工具结果被换成一行说明或经摘要压缩后需要核对原文细节时调用；不传 callId 时列出当前分支上可取回的工具调用清单（含 callId、工具名和一行说明）；支持 offset/limit 分页。",
    parameters: Type.Object({
      callId: Type.Optional(
        Type.String({ description: "要取回的工具调用 id（callId）。不传时返回当前分支上被缩略或压缩过的调用清单。" }),
      ),
      offset: Type.Optional(Type.Number({ description: "从第几个字符开始读，默认 0。" })),
      limit: Type.Optional(Type.Number({ description: "本次最多返回多少字，默认 8000，上限 24000。" })),
      query: Type.Optional(Type.String({ description: "可选关键词（空格分隔），只返回命中的行及前后上下文。" })),
      includeImages: Type.Optional(Type.Boolean({ description: "填 true 一并返回该次调用原本带有的图片，默认 false。" })),
    }),
    execute: async (
      _toolCallId,
      params: { callId?: string; offset?: number; limit?: number; query?: string; includeImages?: boolean },
    ) => {
      const branch = sessionManager.getBranch();
      const callId = typeof params.callId === "string" ? params.callId.trim() : "";
      if (!callId) {
        const listed = listPrunedToolCalls(branch, { spillDir });
        return {
          content: [{ type: "text", text: formatPrunedToolCallList(listed) }],
          details: { listed: listed.items.length, total: listed.total },
        };
      }
      const original = findOriginalToolResult(branch, callId, spillDir);
      if (!original) {
        const listed = listPrunedToolCalls(branch, { spillDir });
        return {
          content: [
            {
              type: "text",
              text: `当前会话里找不到 callId="${callId}" 的原始工具输出。\n${formatPrunedToolCallList(listed)}`,
            },
          ],
          details: { found: false, callId, listed: listed.items.length, total: listed.total },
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
          ...(original.spillMissing ? { spillMissing: true } : {}),
        },
      };
    },
  };
}
