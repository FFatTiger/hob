import type { ImageContent, TextContent } from "@earendil-works/pi-ai";

export const PRUNED_TOOL_PREFIX = "[已缩略工具输出";
export const DEDUPED_TOOL_PREFIX = "[重复工具输出";
export const UNREAD_EXCERPT_PREFIX = "[未读工具输出因上下文压力截取头尾";
export const RETIRED_IMAGE_PREFIX = "[已省略旧图片：";

/** 未读工具轮因压力降级时头尾各保留的字符数（A13）。 */
export const UNREAD_STUB_EXCERPT_CHARS = 600;

const SPILL_TRAILER_RE = /（共\s*(\d+)\s*字，这里是前\s*[\d,]+\s*字；全文：([^）]+)）/;
const EXIT_CODE_RE = /(?:command exited with code|exit(?:ed)?(?:\s+with)?\s+code|退出码[：:]?)\s*(\d+)/i;
const DENIED_EXEC_RE =
  /(?:did not run|not executed|permission denied|blocked by|execution refused|"executed"\s*:\s*false|被拒绝|未执行|已拦截)/i;

export interface ToolCallMeta {
  callIndex: number;
  callId: string;
  toolName: string;
  args: Record<string, unknown>;
}

export interface PruneStubInput {
  callId: string;
  toolName: string;
  args?: Record<string, unknown>;
  text: string;
  isError: boolean;
}

/** 判断文本是否已经是瘦身/去重/摘录桩，避免二次缩略。 */
export function isAlreadyPrunedText(text: string): boolean {
  const trimmed = text.trimStart();
  return (
    trimmed.startsWith(PRUNED_TOOL_PREFIX) ||
    trimmed.startsWith(DEDUPED_TOOL_PREFIX) ||
    trimmed.startsWith(UNREAD_EXCERPT_PREFIX)
  );
}

/** 判断文本是否为已退役图片占位。 */
export function isRetiredImageText(text: string): boolean {
  return text.trimStart().startsWith(RETIRED_IMAGE_PREFIX);
}

/** 从工具结果文本中提取 Hob spillDir 落盘信息（如有）。 */
export function extractSpillInfo(text: string): { path: string; totalChars: number } | undefined {
  const match = SPILL_TRAILER_RE.exec(text);
  if (!match) return undefined;
  const totalChars = Number(match[1]);
  const path = match[2]?.trim();
  if (!path) return undefined;
  return { path, totalChars: Number.isFinite(totalChars) && totalChars > 0 ? totalChars : text.length };
}

function oneLine(value: string, max = 80): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed.length <= max) return collapsed;
  return `${collapsed.slice(0, Math.max(1, max - 1))}…`;
}

function stripSpillTrailer(text: string): string {
  return text.replace(SPILL_TRAILER_RE, "").trimEnd();
}

function nonEmptyLines(text: string): string[] {
  return stripSpillTrailer(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function countLines(text: string): number {
  const body = stripSpillTrailer(text);
  if (!body) return 0;
  return body.split(/\r?\n/).length;
}

function pickStringArg(args: Record<string, unknown> | undefined, keys: readonly string[]): string {
  if (!args) return "";
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function formatReadRange(args: Record<string, unknown> | undefined): string {
  if (!args) return "";
  const offset = typeof args.offset === "number" && Number.isFinite(args.offset) ? args.offset : undefined;
  const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : undefined;
  if (offset !== undefined && limit !== undefined) return `（第 ${offset}–${offset + limit - 1} 行）`;
  if (offset !== undefined) return `（从第 ${offset} 行起）`;
  if (limit !== undefined) return `（前 ${limit} 行）`;
  return "";
}

function extractWebTitle(text: string): string {
  const body = stripSpillTrailer(text);
  const htmlTitle = /<title[^>]*>([^<]{1,120})<\/title>/i.exec(body)?.[1];
  if (htmlTitle?.trim()) return oneLine(htmlTitle, 60);
  const heading = /^#{1,3}\s+(.+)$/m.exec(body)?.[1];
  if (heading?.trim()) return oneLine(heading, 60);
  const labeled = /^(?:title|标题)[：:]\s*(.+)$/im.exec(body)?.[1];
  if (labeled?.trim()) return oneLine(labeled, 60);
  const first = nonEmptyLines(body).find((line) => !/^https?:\/\//i.test(line));
  return first ? oneLine(first, 60) : "";
}

function summarizeShellTool(input: PruneStubInput, totalChars: number): string {
  const cmd = oneLine(pickStringArg(input.args, ["command", "cmd"]), 72);
  const lines = nonEmptyLines(input.text);
  const lineCount = countLines(input.text);
  const exitMatch = EXIT_CODE_RE.exec(input.text);
  let status: string;
  if (DENIED_EXEC_RE.test(input.text) && (input.isError || /"executed"\s*:\s*false|did not run|未执行/i.test(input.text))) {
    status = "未执行";
  } else if (exitMatch) {
    status = `退出码 ${exitMatch[1]}`;
  } else {
    status = input.isError ? "执行失败" : "执行成功";
  }
  const tailLines = lines.slice(-2).join(" | ");
  const tailPart = tailLines ? `，末行：${oneLine(tailLines, 110)}` : "";
  const cmdPart = cmd ? ` \`${cmd}\`` : "";
  return `${input.toolName}${cmdPart} — ${status}，${lineCount} 行 / ${totalChars} 字${tailPart}`;
}

function summarizeReadTool(input: PruneStubInput, totalChars: number): string {
  const path = oneLine(pickStringArg(input.args, ["path", "file", "filePath"]), 90);
  const range = formatReadRange(input.args);
  const lineCount = countLines(input.text);
  const status = input.isError ? "读取失败" : "读取成功";
  return `read ${path || "文件"}${range} — ${status}，${lineCount} 行 / ${totalChars} 字`;
}

function summarizeSearchOrListTool(input: PruneStubInput, totalChars: number): string {
  const pattern = oneLine(pickStringArg(input.args, ["pattern", "query"]), 60);
  const path = oneLine(pickStringArg(input.args, ["path", "dir"]), 60);
  const lines = nonEmptyLines(input.text);
  const status = input.isError ? "失败" : `约 ${lines.length} 条`;
  const targetParts = [pattern ? `「${pattern}」` : "", path ? `@ ${path}` : ""].filter(Boolean).join(" ");
  const firstHit = lines[0] ? `，首条：${oneLine(lines[0], 80)}` : "";
  return `${input.toolName}${targetParts ? ` ${targetParts}` : ""} — ${status}，${totalChars} 字${firstHit}`;
}

function summarizeWebTool(input: PruneStubInput, totalChars: number): string {
  const url =
    oneLine(pickStringArg(input.args, ["url", "uri"]), 90) ||
    oneLine(/https?:\/\/[^\s)>"']+/.exec(input.text)?.[0] ?? "", 90);
  const title = extractWebTitle(input.text);
  const status = input.isError ? "获取失败" : "获取成功";
  const titlePart = title ? `，标题「${title}」` : "";
  return `${input.toolName}${url ? ` ${url}` : ""} — ${status}${titlePart}，${totalChars} 字`;
}

function summarizeJobTool(input: PruneStubInput, totalChars: number): string {
  const jobId = oneLine(pickStringArg(input.args, ["jobId", "id"]), 48);
  const first = nonEmptyLines(input.text)[0];
  const status = input.isError ? "失败" : first ? oneLine(first, 80) : "成功";
  return `${input.toolName}${jobId ? ` ${jobId}` : ""} — ${status}，${totalChars} 字`;
}

function summarizeWriteTool(input: PruneStubInput, totalChars: number): string {
  const path = oneLine(pickStringArg(input.args, ["path", "file"]), 90);
  const status = input.isError ? "失败" : "成功";
  return `${input.toolName}${path ? ` ${path}` : ""} — ${status}，${totalChars} 字`;
}

function summarizeGenericTool(input: PruneStubInput, totalChars: number): string {
  const target = oneLine(
    pickStringArg(input.args, ["path", "url", "uri", "query", "command", "name", "id", "action", "title"]),
    72,
  );
  const lines = nonEmptyLines(input.text);
  const status = input.isError ? "失败" : "成功";
  const snippet = lines[0] ? `，摘要：${oneLine(lines[0], 90)}` : "";
  return `${input.toolName}${target ? ` ${target}` : ""} — ${status}，${countLines(input.text)} 行 / ${totalChars} 字${snippet}`;
}

/** 按工具类型生成结构化一行要点（A11）。 */
export function summarizeToolResultOneLine(input: PruneStubInput): string {
  const spill = extractSpillInfo(input.text);
  const totalChars = spill?.totalChars ?? input.text.length;
  switch (input.toolName) {
    case "bash":
    case "desktop_exec":
      return summarizeShellTool(input, totalChars);
    case "read":
      return summarizeReadTool(input, totalChars);
    case "grep":
    case "find":
    case "ls":
    case "web_search":
    case "search_knowledge":
    case "find_knowledge":
    case "search_history":
      return summarizeSearchOrListTool(input, totalChars);
    case "web_fetch":
    case "browser_open":
    case "browser_snapshot":
      return summarizeWebTool(input, totalChars);
    case "check_job":
      return summarizeJobTool(input, totalChars);
    case "edit":
    case "write":
      return summarizeWriteTool(input, totalChars);
    default:
      return summarizeGenericTool(input, totalChars);
  }
}

/** 生成替换旧工具结果的一行桩（A11、A14），写明找回原文的方法。 */
export function buildPrunedToolStub(input: PruneStubInput): string {
  const summary = summarizeToolResultOneLine(input);
  const spill = extractSpillInfo(input.text);
  const extraHints: string[] = [];
  if (spill?.path) {
    extraHints.push(`落盘全文：${spill.path}`);
  } else if (input.toolName === "read") {
    const path = pickStringArg(input.args, ["path", "file", "filePath"]);
    if (path) extraHints.push(`也可用 read 重读 ${oneLine(path, 80)}`);
  }
  const extra = extraHints.length > 0 ? `；${extraHints.join("；")}` : "";
  return `${PRUNED_TOOL_PREFIX} | ${summary} | 原文已保留，需细节时调用 read_tool_output(callId="${input.callId}")${extra}]`;
}

/** 生成去重替换句（A10），指向最新的同内容调用。 */
export function buildDedupedToolStub(
  newerCallIndex: number,
  newerCallId: string,
  toolName: string,
  originalChars: number,
): string {
  return `${DEDUPED_TOOL_PREFIX} — 同上，见第 ${newerCallIndex} 次调用（${toolName}, callId="${newerCallId}"）的结果，已省略 ${originalChars} 字]`;
}

/**
 * 未读工具轮在尾部压力下被迫降级时，保留头尾摘录与分页恢复指引（A13、A54），
 * 避免一行桩让模型盲答或重跑有副作用的工具。
 */
export function buildUnreadExcerptStub(
  input: PruneStubInput,
  excerptChars = UNREAD_STUB_EXCERPT_CHARS,
): string {
  const body = stripSpillTrailer(input.text);
  const spill = extractSpillInfo(input.text);
  const totalChars = spill?.totalChars ?? body.length;
  const summary = summarizeToolResultOneLine(input);
  if (body.length <= excerptChars * 2 + 120) {
    return buildPrunedToolStub(input);
  }
  const head = body.slice(0, excerptChars);
  const tail = body.slice(body.length - excerptChars);
  const omitted = body.length - excerptChars * 2;
  const extra = spill?.path ? `（落盘全文：${spill.path}）` : "";
  return [
    `${UNREAD_EXCERPT_PREFIX} | ${summary} | 共 ${totalChars} 字，调用 read_tool_output(callId="${input.callId}", offset=${excerptChars}, limit=8000) 分页查看${extra}]`,
    head,
    `\n--- [以下省略中间 ${omitted} 字；此提示非原始内容，勿复制到参数或回复中] ---\n`,
    tail,
  ].join("\n");
}

/** 估算 base64 图片的近似字节大小（KB）。 */
export function estimateImageKb(image: ImageContent): number {
  const bytes = Math.floor((image.data.length * 3) / 4);
  return Math.max(1, Math.round(bytes / 1024));
}

/** 生成退役图片的文字占位（A12）。 */
export function buildRetiredImagePlaceholder(params: {
  source: "tool" | "user";
  image: ImageContent;
  toolName?: string;
  callId?: string;
  args?: Record<string, unknown>;
  hintText?: string;
}): TextContent {
  const mime = params.image.mimeType || "image/*";
  const kb = estimateImageKb(params.image);
  if (params.source === "tool") {
    const target = oneLine(
      pickStringArg(params.args, ["path", "url", "window", "screen_id", "prompt", "title"]),
      60,
    );
    const what = `${params.toolName || "工具"}${target ? `（${target}）` : ""}`;
    const recover = params.callId
      ? `；如需原图请调用 read_tool_output(callId="${params.callId}", includeImages=true)`
      : "";
    return {
      type: "text",
      text: `${RETIRED_IMAGE_PREFIX}${what}返回的 ${mime}，约 ${kb}KB${recover}]`,
    };
  }
  const hint = params.hintText ? `（相关说明：${oneLine(params.hintText, 50)}）` : "";
  return {
    type: "text",
    text: `${RETIRED_IMAGE_PREFIX}用户发送的 ${mime}，约 ${kb}KB${hint}；原图仍保留在会话记录中]`,
  };
}
