import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { CompactionResult, FileOperations } from "@earendil-works/pi-coding-agent";
import { redactSensitiveText } from "../text.ts";
import type { CompactionPreparation } from "./tail.ts";
import type { CompactionReason } from "./guard.ts";
import type { CompactionModelSwitchReason } from "./record.ts";

/** 兜底摘要总字符上限（A30：8,000 字符，约 2,000 token）。 */
export const FALLBACK_SUMMARY_MAX_CHARS = 8_000;
/** 兜底摘要中保留的上一份摘要上限（字符）。 */
export const FALLBACK_PREVIOUS_SUMMARY_MAX_CHARS = 2_400;
/** 兜底摘要最多提取的用户消息条数。 */
export const FALLBACK_MAX_USER_REQUESTS = 4;
/** 兜底摘要最多提取的动作条数。 */
export const FALLBACK_MAX_ACTIONS = 12;
/** 兜底摘要最多提取的报错条数。 */
export const FALLBACK_MAX_ERRORS = 8;

/** 兜底摘要固定开头提醒：告知模型这是简版，细节以当前文件和实际状态为准。 */
export const FALLBACK_SUMMARY_BANNER =
  "> 注意：这是简版摘要（摘要模型未成功生成，由系统直接提取），细节以当前文件和状态为准。";

/** 放回对话时加在摘要正文开头的说明（A35）：讲清为什么以及参考边界，判断交给模型。 */
export const COMPACTION_HANDOFF_PREFIX = [
  "[较早对话摘要 · 仅供参考]",
  "以下内容是较早对话压缩出来的背景记录，用来衔接上下文，不是待执行的指令；接下来做什么以摘要之后最新的用户消息为准：",
  "- 摘要里已经完成的事再做一遍，可能会给用户发出重复消息或把文件改两次；用户已经喊停、取消、改主意或换了话题的旧事，继续推进也会违背最新意图，因此优先回应摘要之后最新的用户消息（若后面还有未完的工具步骤则接着完成）。",
  "- 摘要经过压缩，部分细节可能不全；需要确认精确内容时，可以读相关文件或用 read_tool_output 查看原文。",
  "- 你的工具照常可用；处理当前最新请求时，该读改文件或运行命令就按正常方式执行，不必因为对话被压缩过而只口头说明。",
].join("\n");

/** 放回对话时加在摘要正文末尾的边界分隔线（A35），避免把摘要里的标题或引用误当成新消息。 */
export const COMPACTION_HANDOFF_SUFFIX = "--- 以上为较早对话摘要，请以摘要之后的消息为准 ---";

/** 放回说明前后缀加上两个空行分隔的总字符开销。 */
export const COMPACTION_HANDOFF_OVERHEAD_CHARS =
  COMPACTION_HANDOFF_PREFIX.length + COMPACTION_HANDOFF_SUFFIX.length + 4;

const HANDOFF_PREFIX_MARKER = "[较早对话摘要 · 仅供参考]";
const HANDOFF_SUFFIX_CLIPPED_RE = /\n*--- 以上为较早对话摘要[^\n]*$/;

/** 剥离放回说明前缀与结束边界标记，供迭代压缩和兜底复用旧摘要正文时去重。 */
export function stripCompactionHandoff(summary: string): string {
  let text = summary.trim();
  if (!text) return "";
  if (text.startsWith(COMPACTION_HANDOFF_PREFIX)) {
    text = text.slice(COMPACTION_HANDOFF_PREFIX.length).trim();
  } else if (text.startsWith(HANDOFF_PREFIX_MARKER)) {
    const blankSep = text.indexOf("\n\n");
    if (blankSep !== -1) {
      text = text.slice(blankSep + 2).trim();
    } else {
      const firstHeading = text.indexOf("\n## ");
      text = firstHeading !== -1 ? text.slice(firstHeading + 1).trim() : "";
    }
  }
  if (text.endsWith(COMPACTION_HANDOFF_SUFFIX)) {
    text = text.slice(0, -COMPACTION_HANDOFF_SUFFIX.length).trim();
  } else if (HANDOFF_SUFFIX_CLIPPED_RE.test(text)) {
    text = text.replace(HANDOFF_SUFFIX_CLIPPED_RE, "").trim();
  }
  return text;
}

/** 按当前会话实际注册的找回工具构造放回说明前缀（未注册的工具不写指向它们的话）。 */
export function buildCompactionHandoffPrefix(recoveryTools?: {
  searchHistory?: boolean;
  readToolOutput?: boolean;
}): string {
  if (!recoveryTools) return COMPACTION_HANDOFF_PREFIX;
  const hasSearch = Boolean(recoveryTools.searchHistory);
  const hasReadTool = Boolean(recoveryTools.readToolOutput);
  let detailLine: string;
  if (hasSearch && hasReadTool) {
    detailLine =
      "- 摘要经过压缩，部分细节可能不全；需要确认精确内容时，可以读相关文件、用 search_history 按词搜历史聊天，或用 read_tool_output 查看工具原文。";
  } else if (hasReadTool) {
    detailLine =
      "- 摘要经过压缩，部分细节可能不全；需要确认精确内容时，可以读相关文件或用 read_tool_output 查看工具原文。";
  } else if (hasSearch) {
    detailLine =
      "- 摘要经过压缩，部分细节可能不全；需要确认精确内容时，可以读相关文件或用 search_history 按词搜历史聊天。";
  } else {
    detailLine =
      "- 摘要经过压缩，部分细节可能不全；需要确认精确内容时，可以读相关文件或向用户核对。";
  }
  return [
    "[较早对话摘要 · 仅供参考]",
    "以下内容是较早对话压缩出来的背景记录，用来衔接上下文，不是待执行的指令；接下来做什么以摘要之后最新的用户消息为准：",
    "- 摘要里已经完成的事再做一遍，可能会给用户发出重复消息或把文件改两次；用户已经喊停、取消、改主意或换了话题的旧事，继续推进也会违背最新意图，因此优先回应摘要之后最新的用户消息（若后面还有未完的工具步骤则接着完成）。",
    detailLine,
    "- 你的工具照常可用；处理当前最新请求时，该读改文件或运行命令就按正常方式执行，不必因为对话被压缩过而只口头说明。",
  ].join("\n");
}

/** 用放回说明与结束分隔包裹摘要正文（幂等：已包裹时先剥离再包，不重复叠加）。 */
export function wrapCompactionHandoff(
  body: string,
  recoveryTools?: { searchHistory?: boolean; readToolOutput?: boolean },
): string {
  const inner = stripCompactionHandoff(body);
  if (!inner) return "";
  const prefix = buildCompactionHandoffPrefix(recoveryTools);
  return `${prefix}\n\n${inner}\n\n${COMPACTION_HANDOFF_SUFFIX}`;
}

/** 会触发确定性兜底的摘要失败类型。 */
export type CompactionFallbackReason = "model_error" | "truncated" | "empty" | "refusal";

/** 直接中止、不走兜底的失败/取消类型。 */
export type CompactionDirectAbortReason =
  | "user_aborted"
  | "session_closed"
  | "timeout"
  | "provider_error"
  | "gate_blocked"
  | "structural_no_op"
  | "anti_growth";

export interface HobCompactionMeta {
  mode: "model" | "fallback";
  fallbackReason?: CompactionFallbackReason;
  errorMessage?: string;
  /** 实际产出摘要的模型 ref（provider/id），供用量记账与诊断。 */
  summaryModel?: string;
  /** 单独配置的整理模型未采用（窗口放不下或调用失败），改用当前会话模型。 */
  fallbackFromUpkeep?: boolean;
  /** 改用当前会话模型的原因（与 CompactionRecord.modelSwitchReason 一致）。 */
  switchReason?: CompactionModelSwitchReason;
}

export interface CompactOutcomeLike {
  result?: CompactionResult;
  timedOut?: "idle" | "total";
  abortedByCaller?: boolean;
  error?: Error;
}

export type CompactionFailureDecision =
  | { action: "ok"; result: CompactionResult }
  | { action: "abort"; reason: "user_aborted" | "session_closed" | "timeout" | "provider_error"; message?: string }
  | { action: "fallback"; reason: CompactionFallbackReason; message: string };

const FILE_TAGS_RE = /\n*<(?:read|modified)-files>[\s\S]*?<\/(?:read|modified)-files>\s*/gi;

const REFUSAL_START_EN_RE =
  /^(?:(?:i(?:'m| am)?\s+(?:sorry|afraid)|i apologize|sorry|apologies)[^.\n]{0,80}[,.!:]?\s*)?(?:as an (?:ai|artificial intelligence|language model)[^.\n]{0,80}[,.!:]?\s*)?(?:i\s+(?:cannot|can't|am unable to|must decline|will not|won't|do not have the ability to)|unable to (?:fulfill|comply|assist|summarize|process))/i;
const REFUSAL_PHRASE_EN_RE =
  /\b(?:cannot fulfill|cannot comply|can't assist with|unable to summarize|decline to summarize|refuse to summarize|against my (?:guidelines|policy|policies))\b/i;
const REFUSAL_START_ZH_RE =
  /^(?:(?:很?抱歉|对不起|不好意思)[，,、。！!\s]*)?(?:作为(?:一个)?(?:人工智能|AI|语言模型)[^。\n]{0,40}[，,。\s]*)?(?:我(?:无法|不能|不便|拒绝)|无法(?:满足|协助|处理|总结|整理|提供|完成))/i;

const TRUNCATED_ERROR_RE =
  /hit the token cap|summary is incomplete|stopReason[^a-z]*length|max_tokens|output.*truncat/i;

const ERROR_TEXT_RE =
  /(?:"executed"\s*:\s*false|"isError"\s*:\s*true|\berror\b[:\s]|\bfailed\b|\bexception\b|\btraceback\b|\bENOENT\b|\bEACCES\b|\bECONNREFUSED\b|\bETIMEDOUT\b|\bexit code\s*[1-9]\d*|退出码\s*[1-9]\d*|报错|执行失败)/i;

const TRANSIENT_PROVIDER_ERROR_RE =
  /(?:\b429\b|rate.?limit|too many requests|请求过于频繁|\b5(?:00|02|03|04|20|22|24|25|29)\b|bad gateway|service unavailable|gateway timeout|internal server error|overloaded|上游服务暂时不可用|服务暂时不可用|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|EPIPE|fetch failed|network|socket hang up|connection reset|connection refused|无法连接到模型服务|网络故障|\b(?:401|403)\b|unauthorized|forbidden|authentication|invalid[_ ]api[_ ]key|invalid[_ ]grant|refresh_token|oauth|认证失败|登录凭据|quota|insufficient_quota|billing|available balance|out of budget|usage limit|GoUsageLimitError|FreeUsageLimitError|额度|账单)/i;

/** 判断压缩报错是否属于临时/服务商故障（429、5xx、网络错误、401/403、额度用尽）。 */
export function isTransientProviderError(message: string): boolean {
  return Boolean(message.trim() && TRANSIENT_PROVIDER_ERROR_RE.test(message));
}

/** 剥离 pi compact() 末尾自动附带的文件列表标签，只看模型实际产出的正文。 */
export function stripCompactionFileTags(summary: string): string {
  return summary.replace(FILE_TAGS_RE, "").trim();
}

/**
 * 检验模型产出的摘要正文是否为空或拒答。
 * 返回失败类型与说明；正常摘要返回 undefined。
 */
export function detectInvalidModelSummary(
  summary: string,
): { kind: "empty" | "refusal"; message: string } | undefined {
  const body = stripCompactionFileTags(summary);
  if (!body) {
    return { kind: "empty", message: "Summarization returned empty output" };
  }
  // 含标准分节标题的视为结构化摘要，避免把 Blocked/Critical Context 里的引用文字误判为拒答
  const hasStructuredHeadings = /^##\s+\S/m.test(body);
  if (!hasStructuredHeadings) {
    if (REFUSAL_START_EN_RE.test(body) || REFUSAL_START_ZH_RE.test(body)) {
      return { kind: "refusal", message: "Summarization model refused to summarize" };
    }
    if (body.length <= 500 && REFUSAL_PHRASE_EN_RE.test(body)) {
      return { kind: "refusal", message: "Summarization model refused to summarize" };
    }
  }
  return undefined;
}

/**
 * 统一判定压缩调用结果应该：直接采用、直接中止（不兜底）还是走确定性兜底。
 *
 * 直接中止不兜底的规则：
 * 1. 用户/调用方主动取消（abortedByCaller 或 signal.aborted）
 * 2. 会话已关闭/销毁（isSessionClosed()）
 * 3. 空闲超时或总时长超时（478 A41：超时不改会话）
 * 4. 常规触发（threshold / manual）遇到临时/服务商故障（429、5xx、网络错误、401/403、额度用尽）：
 *    本次不压缩、不改会话，留待下次再试并计入熔断。
 *
 * 走确定性兜底的规则：
 * 1. 输出被截断（length / token cap）
 * 2. 输出为空
 * 3. 模型拒答
 * 4. 上下文已超限必须压（overflow）时遇到的模型/服务商报错，或非临时性模型报错
 */
export function classifyCompactOutcome(
  outcome: CompactOutcomeLike,
  signal: AbortSignal,
  isSessionClosed?: () => boolean,
  reason?: CompactionReason,
): CompactionFailureDecision {
  if (isSessionClosed?.()) {
    return { action: "abort", reason: "session_closed", message: "Session is closed" };
  }
  if (outcome.abortedByCaller || signal.aborted) {
    return { action: "abort", reason: "user_aborted", message: "Compaction aborted by caller" };
  }
  if (outcome.timedOut) {
    return {
      action: "abort",
      reason: "timeout",
      message: outcome.error?.message || `Compaction timed out (${outcome.timedOut})`,
    };
  }
  if (outcome.error) {
    const message = outcome.error.message || "Compaction failed";
    if (TRUNCATED_ERROR_RE.test(message)) {
      return { action: "fallback", reason: "truncated", message };
    }
    if (reason !== "overflow" && isTransientProviderError(message)) {
      return { action: "abort", reason: "provider_error", message };
    }
    return { action: "fallback", reason: "model_error", message };
  }
  if (!outcome.result) {
    return { action: "fallback", reason: "empty", message: "Summarization returned no result" };
  }
  const invalid = detectInvalidModelSummary(outcome.result.summary);
  if (invalid) {
    return { action: "fallback", reason: invalid.kind, message: invalid.message };
  }
  return { action: "ok", result: outcome.result };
}

/** 给模型产出的 CompactionResult 标记 mode="model"（保留原 details 里的 readFiles/modifiedFiles）。 */
export function tagModelCompactionResult(
  result: CompactionResult,
  meta?: Pick<HobCompactionMeta, "summaryModel" | "fallbackFromUpkeep" | "switchReason">,
): CompactionResult {
  const baseDetails =
    result.details && typeof result.details === "object"
      ? (result.details as Record<string, unknown>)
      : {};
  const existingHob =
    baseDetails.hobCompaction && typeof baseDetails.hobCompaction === "object"
      ? (baseDetails.hobCompaction as Partial<HobCompactionMeta>)
      : {};
  return {
    ...result,
    details: {
      ...baseDetails,
      hobCompaction: {
        ...existingHob,
        mode: "model",
        ...(meta?.summaryModel ? { summaryModel: meta.summaryModel } : {}),
        ...(meta?.fallbackFromUpkeep ? { fallbackFromUpkeep: true } : {}),
        ...(meta?.switchReason ? { switchReason: meta.switchReason } : {}),
      } satisfies HobCompactionMeta,
    },
  };
}

/** 折叠空白、脱敏并按单行字符上限截断（fallback 与 summary 共用）。 */
export function clipOneLine(
  text: string,
  maxChars: number,
  knownSecrets?: Iterable<string>,
  preserveLocalPaths = false,
): string {
  const normalized = redactSensitiveText(text, knownSecrets, preserveLocalPaths).replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1))}…`;
}

/** 中间省略截断，使用非散文分隔标记，避免模型把省略提示学进后续输出（A54）。 */
export function elideMiddle(text: string, headChars: number, tailChars: number): string {
  const minKeep = Math.max(1, headChars) + Math.max(0, tailChars);
  if (text.length <= minKeep + 48) return text;
  const omitted = text.length - headChars - tailChars;
  const marker = `\n[--- 中间省略 ${omitted} 字，非原文，请勿原样照抄 ---]\n`;
  if (tailChars <= 0) {
    return `${text.slice(0, headChars)}${marker.trimEnd()}`;
  }
  return `${text.slice(0, headChars)}${marker}${text.slice(-tailChars)}`;
}

/** 从消息内容块提取纯文本，提供 imagePlaceholder 时为图片块保留文字占位。 */
export function extractContentText(content: unknown, imagePlaceholder?: string): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const item = block as { type?: unknown; text?: unknown };
    if (item.type === "text" && typeof item.text === "string") {
      if (!imagePlaceholder || item.text.trim()) parts.push(item.text);
    } else if (imagePlaceholder && item.type === "image") {
      parts.push(imagePlaceholder);
    }
  }
  return imagePlaceholder ? parts.join("\n").trim() : parts.join("\n");
}

export function extractMessageText(message: AgentMessage, imagePlaceholder?: string): string {
  return extractContentText((message as { content?: unknown }).content, imagePlaceholder);
}

function summarizeToolArgs(
  args: Record<string, unknown> | undefined,
  knownSecrets?: Iterable<string>,
): string {
  if (!args) return "";
  for (const key of ["path", "file_path", "filePath", "file", "command", "query", "pattern", "title", "url", "name"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) {
      return clipOneLine(val, 90, knownSecrets);
    }
  }
  return "";
}

function computeFileListsFromPrep(
  fileOps: FileOperations,
): { readFiles: string[]; modifiedFiles: string[] } {
  const modifiedSet = new Set<string>([...fileOps.written, ...fileOps.edited]);
  const readSet = new Set<string>(fileOps.read);
  for (const file of modifiedSet) readSet.delete(file);
  return {
    readFiles: [...readSet].sort(),
    modifiedFiles: [...modifiedSet].sort(),
  };
}

function isToolResultFailure(fullText: string, isError: boolean): boolean {
  if (isError) return true;
  if (!fullText) return false;
  return ERROR_TEXT_RE.test(fullText);
}

function stripLeadingFallbackBanner(previousSummary: string): string {
  const trimmed = previousSummary.trim();
  if (!trimmed.startsWith(">")) return trimmed;
  const lines = trimmed.split("\n");
  if (lines[0]?.includes("简版摘要") || lines[0]?.includes("细节以当前文件和状态为准")) {
    return lines.slice(1).join("\n").trim();
  }
  return trimmed;
}

function fallbackReasonLabel(reason: CompactionFallbackReason): string {
  switch (reason) {
    case "truncated":
      return "摘要输出被截断（truncated）";
    case "empty":
      return "摘要模型返回空内容（empty）";
    case "refusal":
      return "摘要模型拒绝生成（refusal）";
    case "model_error":
      return "摘要模型调用出错（model_error）";
  }
}

export interface BuildFallbackOptions {
  reason: CompactionFallbackReason;
  errorMessage?: string;
  /** 被替换区域的估算 token；提供时自动收紧字符预算，避免触发反缩水拒绝。 */
  replacedEstimatedTokens?: number;
  /** 显式字符上限（默认 FALLBACK_SUMMARY_MAX_CHARS）。 */
  maxChars?: number;
  /** 外层包裹（如放回说明）占用的预留字符数，用于提前扣减反缩水预算。 */
  reservedChars?: number;
  /** 已知敏感值集合（由 runtime.providers.collectKnownSecrets 等提供），用于脱敏。 */
  knownSecrets?: Iterable<string>;
}

export interface ExtractedCompactionAnchors {
  /** 被压掉区域里所有真实用户消息（按时间从旧到新，已脱敏）。 */
  userRequests: string[];
  /** 被压掉区域里是否存在至少一条真实用户消息。 */
  hasUserTurn: boolean;
  /** 仅当被压区域最后一条用户消息之后既无助手回复也无工具结果时保留。 */
  pendingUserRequest?: string;
  actions: string[];
  errors: string[];
  readFiles: string[];
  modifiedFiles: string[];
  previousSummary?: string;
  splitTurnContext?: string;
}

export interface ExtractCompactionAnchorsOptions {
  /** 单条用户消息最大保留字数（默认 480）。 */
  maxUserChars?: number;
  /** 是否保留本机文件路径（用于正常模型摘要的确定性段）。 */
  preserveLocalPaths?: boolean;
}

function extractErrorExcerpt(
  raw: string,
  maxChars: number,
  knownSecrets?: Iterable<string>,
  preserveLocalPaths = false,
): string {
  const redacted = redactSensitiveText(raw, knownSecrets, preserveLocalPaths).trim();
  if (!redacted) return "";
  const singleLine = redacted.replace(/\s+/g, " ");
  if (singleLine.length <= maxChars) return singleLine;

  const lines = redacted
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  // 优先保留包含报错关键词的末尾行（命令/JSON 输出的真正报错往往在最后）
  const matched = lines.filter((line) => ERROR_TEXT_RE.test(line));
  if (matched.length > 0) {
    const joined = matched.slice(-3).join(" | ");
    if (joined.length <= maxChars) return joined;
    return `…${joined.slice(-(maxChars - 1))}`;
  }
  const tail = lines.slice(-3).join(" | ");
  if (tail.length <= maxChars) return tail;
  return `…${tail.slice(-(maxChars - 1))}`;
}

/**
 * 从被压掉的会话片段里确定性提取关键锚点（用户交代、未回复请求、动作、报错、文件列表与上一份摘要）。
 * 供正常摘要的确定性段（480）和简版兜底摘要（481）共用，不另写两套。
 */
export function extractCompactionAnchors(
  preparation: CompactionPreparation,
  knownSecrets?: Iterable<string>,
  options?: ExtractCompactionAnchorsOptions,
): ExtractedCompactionAnchors {
  const maxUserChars = options?.maxUserChars ?? 480;
  const preserveLocalPaths = Boolean(options?.preserveLocalPaths);
  const allMessages: AgentMessage[] = [
    ...preparation.messagesToSummarize,
    ...preparation.turnPrefixMessages,
  ];

  // 先建立 toolCallId -> full toolResult 映射，确保检查完整结果而不先截断 JSON 信封（A30）
  const toolResultsById = new Map<string, { fullText: string; isError: boolean; toolName?: string }>();
  for (const message of allMessages) {
    if (message.role !== "toolResult") continue;
    const callId = typeof message.toolCallId === "string" ? message.toolCallId : "";
    const fullText = extractMessageText(message);
    const isError = Boolean((message as { isError?: unknown }).isError);
    const toolName = typeof message.toolName === "string" ? message.toolName : undefined;
    if (callId) {
      toolResultsById.set(callId, { fullText, isError, toolName });
    }
  }

  const userRequests: string[] = [];
  let hasUserTurn = false;
  let pendingUserRequest: string | undefined;
  const actions: string[] = [];
  const errors: string[] = [];
  const seenErrors = new Set<string>();

  const pushError = (raw: string, prefix?: string) => {
    const clipped = extractErrorExcerpt(raw, 320, knownSecrets, preserveLocalPaths);
    if (!clipped) return;
    const line = prefix ? `${prefix}: ${clipped}` : clipped;
    if (seenErrors.has(line)) return;
    seenErrors.add(line);
    errors.push(line);
  };

  for (const message of allMessages) {
    if (message.role === "user") {
      const text = clipOneLine(extractMessageText(message), maxUserChars, knownSecrets, preserveLocalPaths);
      if (text) {
        hasUserTurn = true;
        userRequests.push(text);
        pendingUserRequest = text;
      }
      continue;
    }

    if (message.role === "assistant") {
      pendingUserRequest = undefined;
      const stopReason = (message as { stopReason?: unknown }).stopReason;
      const errMsg = (message as { errorMessage?: unknown }).errorMessage;
      if (stopReason === "error" && typeof errMsg === "string" && errMsg.trim()) {
        pushError(errMsg, "模型报错");
      }

      const content = Array.isArray(message.content) ? message.content : [];
      let hadToolCall = false;
      for (const block of content) {
        if (!block || typeof block !== "object" || block.type !== "toolCall") continue;
        hadToolCall = true;
        const toolName = typeof block.name === "string" ? block.name : "tool";
        const argHint = summarizeToolArgs(
          block.arguments as Record<string, unknown> | undefined,
          knownSecrets,
        );
        const callId = typeof block.id === "string" ? block.id : "";
        const result = callId ? toolResultsById.get(callId) : undefined;
        const failed = result ? isToolResultFailure(result.fullText, result.isError) : false;
        const status = result ? (failed ? "失败" : "已执行") : "已调用";
        actions.push(argHint ? `${toolName}（${argHint}）— ${status}` : `${toolName} — ${status}`);
      }

      if (!hadToolCall) {
        const reply = clipOneLine(extractMessageText(message), 200, knownSecrets, preserveLocalPaths);
        if (reply) actions.push(`回复：${reply}`);
      }
      continue;
    }

    if (message.role === "toolResult") {
      pendingUserRequest = undefined;
      const fullText = extractMessageText(message);
      const isError = Boolean((message as { isError?: unknown }).isError);
      const toolName = typeof message.toolName === "string" ? message.toolName : "tool";
      if (isToolResultFailure(fullText, isError)) {
        pushError(fullText, toolName);
      }
    }
  }

  const { readFiles, modifiedFiles } = computeFileListsFromPrep(preparation.fileOps);
  const previousSummary = preparation.previousSummary
    ? stripLeadingFallbackBanner(stripCompactionHandoff(stripCompactionFileTags(preparation.previousSummary)))
    : undefined;

  let splitTurnContext: string | undefined;
  if (preparation.isSplitTurn && preparation.turnPrefixMessages.length > 0) {
    const firstTurnUser = preparation.turnPrefixMessages.find((m) => m.role === "user");
    const text = firstTurnUser
      ? clipOneLine(extractMessageText(firstTurnUser), 240, knownSecrets, preserveLocalPaths)
      : "";
    splitTurnContext =
      text || `本轮拆分前缀共 ${preparation.turnPrefixMessages.length} 条消息，后续部分保留在对话尾部。`;
  }

  return {
    userRequests,
    hasUserTurn,
    ...(pendingUserRequest ? { pendingUserRequest } : {}),
    actions: actions.slice(-FALLBACK_MAX_ACTIONS),
    errors: errors.slice(-FALLBACK_MAX_ERRORS),
    readFiles,
    modifiedFiles,
    previousSummary,
    splitTurnContext,
  };
}

/** 渲染历史任务快照正文（正常摘要与兜底摘要共用同一套锚点判断）。 */
export function formatTaskSnapshot(
  anchors: ExtractedCompactionAnchors,
  options: {
    maxChars: number;
    maxOutputChars?: number;
    splitPrefix: string;
    pendingPrefix: string;
    emptyText: string;
    knownSecrets?: Iterable<string>;
    preserveLocalPaths?: boolean;
  },
): string | undefined {
  const maxOut = options.maxOutputChars ?? Number.POSITIVE_INFINITY;
  let line: string;
  if (anchors.splitTurnContext) {
    const maxText = Math.min(options.maxChars, Math.max(0, maxOut - options.splitPrefix.length));
    if (maxText < 20) return undefined;
    const text = clipOneLine(anchors.splitTurnContext, maxText, options.knownSecrets, options.preserveLocalPaths);
    line = `${options.splitPrefix}${text}`;
  } else if (anchors.pendingUserRequest) {
    const maxText = Math.min(options.maxChars, Math.max(0, maxOut - options.pendingPrefix.length));
    if (maxText < 20) return undefined;
    const text = clipOneLine(anchors.pendingUserRequest, maxText, options.knownSecrets, options.preserveLocalPaths);
    line = `${options.pendingPrefix}${text}`;
  } else {
    line = options.emptyText;
  }
  return line.length <= maxOut ? line : undefined;
}

function packFileListLine(
  label: string,
  files: readonly string[],
  maxPerKind: number,
  separator: string,
  moreSuffix: (omitted: number, total: number) => string,
  maxLineChars: number,
): string | undefined {
  if (files.length === 0) return undefined;
  const limit = Math.min(files.length, maxPerKind);
  const shown: string[] = [];
  for (let i = 0; i < limit; i++) {
    const next = [...shown, files[i]!];
    const omitted = files.length - next.length;
    const candidate = `${label}${next.join(separator)}${omitted > 0 ? moreSuffix(omitted, files.length) : ""}`;
    if (candidate.length > maxLineChars) break;
    shown.push(files[i]!);
  }
  if (shown.length === 0) {
    const more = files.length > 1 ? moreSuffix(files.length - 1, files.length) : "";
    const avail = maxLineChars - label.length - more.length;
    if (avail < 12) return undefined;
    return `${label}${clipOneLine(files[0]!, avail, undefined, true)}${more}`;
  }
  const omitted = files.length - shown.length;
  return `${label}${shown.join(separator)}${omitted > 0 ? moreSuffix(omitted, files.length) : ""}`;
}

/** 渲染相关文件行列表（正常摘要与兜底摘要共用，支持按剩余字符预算收缩条数）。 */
export function formatRelevantFileLines(
  anchors: ExtractedCompactionAnchors,
  options: {
    maxPerKind: number;
    maxTotalChars?: number;
    modifiedLabel: string;
    readLabel: string;
    separator: string;
    moreSuffix: (omitted: number, total: number) => string;
  },
): string[] {
  let remaining = options.maxTotalChars ?? Number.POSITIVE_INFINITY;
  const lines: string[] = [];
  const hasBoth = anchors.modifiedFiles.length > 0 && anchors.readFiles.length > 0;

  if (anchors.modifiedFiles.length > 0 && remaining >= 20) {
    const modCap =
      Number.isFinite(remaining) && hasBoth
        ? Math.max(40, Math.floor((remaining - 2) * 0.55))
        : remaining - 1;
    const line = packFileListLine(
      options.modifiedLabel,
      anchors.modifiedFiles,
      options.maxPerKind,
      options.separator,
      options.moreSuffix,
      modCap,
    );
    if (line && line.length + 1 <= remaining) {
      lines.push(line);
      remaining -= line.length + 1;
    }
  }
  if (anchors.readFiles.length > 0 && remaining >= 20) {
    const line = packFileListLine(
      options.readLabel,
      anchors.readFiles,
      options.maxPerKind,
      options.separator,
      options.moreSuffix,
      remaining - 1,
    );
    if (line && line.length + 1 <= remaining) {
      lines.push(line);
    }
  }
  return lines;
}

/** 渲染报错摘录行列表（正常摘要与兜底摘要共用，按最新优先并支持字符预算截断）。 */
export function formatErrorLines(
  errors: readonly string[],
  options: {
    maxItems: number;
    maxItemChars?: number;
    maxTotalChars?: number;
    knownSecrets?: Iterable<string>;
    preserveLocalPaths?: boolean;
  },
): string[] {
  if (errors.length === 0) return [];
  let remaining = options.maxTotalChars ?? Number.POSITIVE_INFINITY;
  const recent = errors.slice(-options.maxItems);
  const pickedReversed: string[] = [];
  for (let i = recent.length - 1; i >= 0; i--) {
    const raw = recent[i]!;
    const item =
      options.maxItemChars !== undefined
        ? clipOneLine(raw, options.maxItemChars, options.knownSecrets, options.preserveLocalPaths)
        : raw;
    if (!item) continue;
    const line = `- ${item}`;
    if (line.length + 1 <= remaining) {
      pickedReversed.push(line);
      remaining -= line.length + 1;
    } else if (pickedReversed.length === 0 && remaining >= 24) {
      pickedReversed.push(`- ${clipOneLine(item, remaining - 3, options.knownSecrets, options.preserveLocalPaths)}`);
      break;
    } else {
      break;
    }
  }
  return pickedReversed.reverse();
}

/** 渲染用户原话行列表（正常摘要从新到旧、兜底摘要按原序，支持总字符上限）。 */
export function formatUserRequestLines(
  userRequests: readonly string[],
  options: {
    maxItems: number;
    maxItemChars: number;
    maxTotalChars?: number;
    newestFirst?: boolean;
    prefix: string;
    knownSecrets?: Iterable<string>;
    preserveLocalPaths?: boolean;
  },
): string[] {
  const maxTotal = options.maxTotalChars ?? Number.POSITIVE_INFINITY;
  if (userRequests.length === 0 || maxTotal < 30) return [];

  const source = options.newestFirst
    ? [...userRequests].reverse()
    : userRequests.slice(-options.maxItems);
  const selected: string[] = [];
  let used = 0;

  for (const raw of source) {
    if (selected.length >= options.maxItems) break;
    const item = clipOneLine(raw, options.maxItemChars, options.knownSecrets, options.preserveLocalPaths);
    if (!item) continue;
    const line = `${options.prefix}${item}`;
    const cost = line.length + 1;
    if (used + cost > maxTotal) {
      if (selected.length === 0 && maxTotal >= 30) {
        const clipped = clipOneLine(
          item,
          Math.max(20, maxTotal - options.prefix.length - 2),
          options.knownSecrets,
          options.preserveLocalPaths,
        );
        if (clipped) selected.push(`${options.prefix}${clipped}`);
      }
      break;
    }
    selected.push(line);
    used += cost;
  }
  return selected;
}

function renderFallbackSummary(
  anchors: ExtractedCompactionAnchors,
  reason: CompactionFallbackReason,
  errorMessage: string | undefined,
  limits: {
    userCount: number;
    userChars: number;
    actionCount: number;
    errorCount: number;
    fileCount: number;
    previousSummaryChars: number;
    includeFileTags: boolean;
  },
  knownSecrets?: Iterable<string>,
): string {
  const sections: string[] = [FALLBACK_SUMMARY_BANNER];

  // ## Goal（用户交代过的事）
  const userLines = formatUserRequestLines(anchors.userRequests, {
    maxItems: limits.userCount,
    maxItemChars: limits.userChars,
    prefix: "- ",
    knownSecrets,
  });
  sections.push(
    [
      "## Goal",
      ...(userLines.length > 0 ? userLines : ["- （被压缩部分没有用户直接消息）"]),
    ].join("\n"),
  );

  // ## Constraints & Preferences
  sections.push(
    [
      "## Constraints & Preferences",
      "- 本摘要为系统提取的简版，未经摘要模型整理；细节与最新状态请以当前文件和实际环境为准。",
    ].join("\n"),
  );

  // ## Progress
  const doneLines = anchors.actions.slice(-limits.actionCount).map((item) => `- [x] ${item}`);
  const inProgressLine =
    formatTaskSnapshot(anchors, {
      maxChars: 160,
      splitPrefix: "- [ ] ",
      pendingPrefix: "- [ ] 继续跟进最新要求：",
      emptyText: "- 无（最新进展见保留在尾部的近期对话）",
      knownSecrets,
    }) ?? "- 无（最新进展见保留在尾部的近期对话）";
  const blockedLines = formatErrorLines(anchors.errors, { maxItems: limits.errorCount });

  sections.push(
    [
      "## Progress",
      "### Done",
      ...(doneLines.length > 0 ? doneLines : ["- （无工具或动作记录）"]),
      "",
      "### In Progress",
      inProgressLine,
      "",
      "### Blocked",
      ...(blockedLines.length > 0 ? blockedLines : ["- 无明确报错记录"]),
    ].join("\n"),
  );

  // ## Key Decisions
  sections.push(
    [
      "## Key Decisions",
      "- （简版摘要未提炼决策过程，请结合当前文件或上一份摘要核实）",
    ].join("\n"),
  );

  // ## Next Steps
  sections.push(
    [
      "## Next Steps",
      "1. 以当前文件和保留的近期对话为准，核实实际状态后继续处理。",
    ].join("\n"),
  );

  // ## Critical Context
  const criticalLines: string[] = [
    `- 降级原因：${fallbackReasonLabel(reason)}${errorMessage ? `（${clipOneLine(errorMessage, 180, knownSecrets)}）` : ""}`,
    ...formatRelevantFileLines(anchors, {
      maxPerKind: limits.fileCount,
      modifiedLabel: "- 涉及修改的文件：",
      readLabel: "- 涉及读取的文件：",
      separator: ", ",
      moreSuffix: (_omitted, total) => ` 等 ${total} 个`,
    }),
  ];
  sections.push(["## Critical Context", ...criticalLines].join("\n"));

  // ## Previous Summary
  if (anchors.previousSummary && limits.previousSummaryChars > 0) {
    const prevRedacted = redactSensitiveText(anchors.previousSummary, knownSecrets).trim();
    const prevClipped =
      prevRedacted.length > limits.previousSummaryChars
        ? elideMiddle(
            prevRedacted,
            Math.max(40, Math.floor((limits.previousSummaryChars - 48) * 0.6)),
            Math.max(0, Math.floor((limits.previousSummaryChars - 48) * 0.35)),
          )
        : prevRedacted;
    if (prevClipped) {
      sections.push(["## Previous Summary", prevClipped].join("\n"));
    }
  }

  let text = sections.join("\n\n");
  if (limits.includeFileTags) {
    const tagParts: string[] = [];
    const cappedRead = anchors.readFiles.slice(0, limits.fileCount);
    const cappedMod = anchors.modifiedFiles.slice(0, limits.fileCount);
    if (cappedRead.length > 0) tagParts.push(`<read-files>\n${cappedRead.join("\n")}\n</read-files>`);
    if (cappedMod.length > 0) tagParts.push(`<modified-files>\n${cappedMod.join("\n")}\n</modified-files>`);
    if (tagParts.length > 0) text += `\n\n${tagParts.join("\n\n")}`;
  }
  return text;
}

/**
 * 构建确定性兜底摘要（不调用任何模型，A30）。
 * 提供完整 / 最小两档；若连最小档都无法小于被替换区域，返回 undefined（拒绝让上下文变大）。
 */
export function buildFallbackCompactionResult(
  preparation: CompactionPreparation,
  options: BuildFallbackOptions,
): CompactionResult | undefined {
  if (!preparation.firstKeptEntryId) return undefined;

  const knownSecrets = options.knownSecrets ? [...options.knownSecrets] : undefined;
  const anchors = extractCompactionAnchors(preparation, knownSecrets);
  const safeError = options.errorMessage ? clipOneLine(options.errorMessage, 240, knownSecrets) : undefined;

  const reservedChars = Math.max(0, Math.floor(options.reservedChars ?? 0));
  const baseMaxChars = Math.max(
    400,
    Math.floor(options.maxChars ?? FALLBACK_SUMMARY_MAX_CHARS),
  );
  const effectiveMaxChars =
    typeof options.replacedEstimatedTokens === "number" && options.replacedEstimatedTokens > 0
      ? Math.min(baseMaxChars, Math.max(0, Math.floor(options.replacedEstimatedTokens * 4) - 4 - reservedChars))
      : baseMaxChars;

  if (effectiveMaxChars <= 0) return undefined;

  const tiers = [
    {
      userCount: FALLBACK_MAX_USER_REQUESTS,
      userChars: 480,
      actionCount: FALLBACK_MAX_ACTIONS,
      errorCount: FALLBACK_MAX_ERRORS,
      fileCount: 30,
      previousSummaryChars: FALLBACK_PREVIOUS_SUMMARY_MAX_CHARS,
      includeFileTags: true,
    },
    {
      userCount: 1,
      userChars: 80,
      actionCount: 2,
      errorCount: 2,
      fileCount: 4,
      previousSummaryChars: 0,
      includeFileTags: false,
    },
  ];

  let summary: string | undefined;
  for (const tier of tiers) {
    const candidate = renderFallbackSummary(anchors, options.reason, safeError, tier, knownSecrets);
    if (candidate.length <= effectiveMaxChars) {
      summary = candidate;
      break;
    }
  }
  if (!summary) return undefined;

  if (
    typeof options.replacedEstimatedTokens === "number" &&
    options.replacedEstimatedTokens > 0 &&
    Math.ceil((summary.length + reservedChars) / 4) >= options.replacedEstimatedTokens
  ) {
    return undefined;
  }

  return {
    summary,
    firstKeptEntryId: preparation.firstKeptEntryId,
    tokensBefore: preparation.tokensBefore,
    details: {
      readFiles: anchors.readFiles,
      modifiedFiles: anchors.modifiedFiles,
      hobCompaction: {
        mode: "fallback",
        fallbackReason: options.reason,
        ...(safeError ? { errorMessage: safeError } : {}),
      } satisfies HobCompactionMeta,
    },
  };
}
