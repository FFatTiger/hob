import { createHash } from "node:crypto";
import {
  getPromptCacheTtlMs,
  type AssistantMessage,
  type ImageContent,
  type Model,
  type TextContent,
  type ToolResultMessage,
  type UserMessage,
} from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  estimateTokens,
  type ContextEditEntryDraft,
  type ProjectedSessionEntry,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  computeCompactionSettings,
  type CompactionModelLimits,
  type CompactionPolicyOptions,
} from "./policy.ts";
import { findPendingToolRoundStart, findTailCutPoint } from "./tail.ts";
import {
  buildDedupedToolStub,
  buildPrunedToolStub,
  buildRetiredImagePlaceholder,
  buildUnreadExcerptStub,
  isAlreadyPrunedText,
  type ToolCallMeta,
} from "./prune-summary.ts";

/** 去重最低字符数（A10）。 */
export const PRUNE_DEDUPE_MIN_CHARS = 200;
/** 旧工具结果缩略的最低字符数下限（A08）。 */
export const PRUNE_MIN_RESULT_CHARS_FLOOR = 200;
/** 默认旧工具结果缩略门槛（字符）。覆盖 Router 4K 落盘前后的中大型工具结果与 Worker 大输出。 */
export const DEFAULT_PRUNE_MIN_RESULT_CHARS = 1_500;
/** 压缩后尾部过旧工具结果降级门槛（字符，A14）。 */
export const DEFAULT_STALE_TAIL_MIN_CHARS = 1_500;
/** 压缩后尾部原样保留的最近工具轮数（A14）。 */
export const DEFAULT_TAIL_KEEP_TOOL_ROUNDS = 6;
/** 最多保留的最近工具图片张数（A12）。 */
export const DEFAULT_MAX_KEEP_TOOL_IMAGES = 3;
/** 尾部之外最多额外保留的最近用户上传图片张数（A12）。 */
export const DEFAULT_MAX_KEEP_USER_IMAGES = 1;
/** 压力降级时优先保留的末尾可见消息条数（A09）。 */
export const PRESSURE_KEEP_RECENT_MESSAGES = 3;
/** 未读工具轮豁免上限：占有效输入窗口的比例（A13）。 */
export const PENDING_SPARE_MAX_WINDOW_FRACTION = 0.2;
/** 暖缓存主动瘦身的默认最小回收 token（A08）。 */
export const DEFAULT_WARM_MIN_RECLAIM_TOKENS = 4_096;
/** 冷缓存主动瘦身的默认最小回收 token（A08）。 */
export const DEFAULT_COLD_MIN_RECLAIM_TOKENS = 16_000;
/** 接近压缩阈值（即将触发调模型压缩）时的最小回收 token，允许提前拦下压缩。 */
export const DEFAULT_EMERGENCY_MIN_RECLAIM_TOKENS = 1_024;
/** 暖缓存默认在达到压缩阈值的该比例后开始检查主动瘦身。 */
export const DEFAULT_PROACTIVE_PRUNE_THRESHOLD_RATIO = 0.6;
/** 未声明 promptCache TTL 的模型保守冷缓存兜底闲置时长（1 小时）。 */
export const DEFAULT_COLD_CACHE_FALLBACK_MS = 3_600_000;

export interface ContextPruneOptions extends CompactionPolicyOptions {
  /** 是否启用无 LLM 瘦身（默认 true）。 */
  enabled?: boolean;
  /** 当前会话的落盘目录（用于校验落盘全文路径与存在性）。 */
  spillDir?: string;
  /** 暖缓存主动瘦身的显式 token 触发线；未设时按压缩阈值的 60% 推导。 */
  proactivePruneTokens?: number;
  /** 旧工具结果进入缩略的最小字符数（默认 1,500，下限 200）。 */
  minResultChars?: number;
  /** 暖缓存提交所需的最小回收 token（默认 4,096）。 */
  warmMinReclaimTokens?: number;
  /** 冷缓存提交所需的最小回收 token（默认 16,000）。 */
  coldMinReclaimTokens?: number;
  /** 即将触发压缩时尝试瘦身拦截的最小回收 token（默认 1,024）。 */
  emergencyMinReclaimTokens?: number;
  /** 最多保留的最新工具图片张数（默认 3）。 */
  maxKeepToolImages?: number;
  /** 尾部之外最多保留的最新用户图片张数（默认 1）。 */
  maxKeepUserImages?: number;
  /** 压缩后尾部原样保留的最近工具轮数（默认 6）。 */
  tailKeepToolRounds?: number;
  /** 压缩后尾部旧工具结果的最小降级字符数（默认 1,500）。 */
  staleTailMinChars?: number;
  /** 模型未声明 promptCache TTL 时的保守冷缓存闲置时长（毫秒；默认 1 小时，<= 0 表示永不视为冷）。 */
  coldCacheFallbackMs?: number;
  /** 可注入时钟，便于单测确定性推进时间。 */
  now?: () => number;
}

export interface PrunePlanOptions extends ContextPruneOptions {
  /** 是否同时对保留尾部中超过 tailKeepToolRounds 的旧大结果做降级（A14，用于压缩后）。 */
  demoteStaleTailRounds?: boolean;
}

export interface PrunePlanStats {
  deduped: number;
  summarized: number;
  imagesRetired: number;
  pressureDemoted: number;
  staleTailDemoted: number;
}

export interface PrunePlanResult {
  edits: ContextEditEntryDraft[];
  beforeTokens: number;
  afterTokens: number;
  reclaimedTokens: number;
  stats: PrunePlanStats;
}

export interface PruneDecision {
  shouldCommit: boolean;
  mode: "cold" | "warm" | "emergency" | "compaction_tail" | "skip";
  skipReason?:
    | "disabled"
    | "below_trigger"
    | "rearm_waiting"
    | "below_min_reclaim"
    | "no_changes";
  plan: PrunePlanResult;
  currentTokens: number;
}

export interface PruneControllerSnapshot {
  modelKey?: string;
  lastAssistantAtMs?: number;
  lastPruneOrCompactAtMs?: number;
  rearmTokens: number;
  coldReclaimCredit: number;
}

type EditableMessage = UserMessage | ToolResultMessage;

interface WorkingEntry {
  index: number;
  entryId: string;
  projected: ProjectedSessionEntry;
  message?: EditableMessage;
  content?: UserMessage["content"] | ToolResultMessage["content"];
  originalTokens: number;
  currentTokens: number;
  dirty: boolean;
  prunedByPass: Set<"dedupe" | "old" | "image" | "pressure" | "stale_tail">;
}

function getBoundaryStart(entries: readonly ProjectedSessionEntry[]): number {
  const prevCompactionIdx = entries.findIndex(
    (entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
  );
  return prevCompactionIdx >= 0 ? prevCompactionIdx + 1 : 0;
}

function entryVisibleMessages(entry: ProjectedSessionEntry): AgentMessage[] {
  if (entry.sourceEntry.type === "compaction") return [];
  return entry.messages.filter((message) => message.role !== "system");
}

function extractTextFromBlocks(content: string | readonly (TextContent | ImageContent)[]): string {
  if (typeof content === "string") return content;
  return content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function hasImages(content: string | readonly (TextContent | ImageContent)[]): boolean {
  if (typeof content === "string") return false;
  return content.some((block) => block.type === "image");
}

function cloneContent<T extends UserMessage["content"] | ToolResultMessage["content"]>(content: T): T {
  if (typeof content === "string") return content;
  return content.map((block) => ({ ...block })) as T;
}

function replaceTextKeepImages(
  content: readonly (TextContent | ImageContent)[],
  replacementText: string,
): (TextContent | ImageContent)[] {
  const images = content.filter((block): block is ImageContent => block.type === "image");
  return [{ type: "text", text: replacementText }, ...images];
}

function estimateEditableTokens(message: EditableMessage, content: EditableMessage["content"]): number {
  return estimateTokens({ ...message, content } as AgentMessage);
}

function collectToolCallMetadata(
  entries: readonly ProjectedSessionEntry[],
  startIndex: number,
  endIndex: number,
): Map<string, ToolCallMeta> {
  const map = new Map<string, ToolCallMeta>();
  for (let i = startIndex; i < endIndex; i++) {
    const entry = entries[i]!;
    for (const message of entry.messages) {
      if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (!block || typeof block !== "object" || block.type !== "toolCall") continue;
        if (typeof block.id !== "string") continue;
        const args =
          block.arguments && typeof block.arguments === "object" && !Array.isArray(block.arguments)
            ? (block.arguments as Record<string, unknown>)
            : {};
        map.set(block.id, {
          callId: block.id,
          toolName: typeof block.name === "string" ? block.name : "tool",
          args,
        });
      }
    }
  }
  return map;
}

function usageContextTokens(message: AgentMessage): number {
  if (message.role !== "assistant") return 0;
  if (message.stopReason === "aborted" || message.stopReason === "error") return 0;
  const u = message.usage;
  if (!u) return 0;
  const sum = (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
  return sum > 0 ? sum : (u.totalTokens ?? 0);
}

/** 估算投影后的上下文 token（与 pi 的 estimateProjectedContextTokens 同口径：不信任早于最新 context_edit/compaction 的 usage）。 */
export function estimateProjectedTokens(
  projectedEntries: readonly ProjectedSessionEntry[],
  branchEntries: readonly SessionEntry[],
): number {
  let latestInvalidatingIndex = -1;
  for (let i = branchEntries.length - 1; i >= 0; i--) {
    const entry = branchEntries[i]!;
    if (entry.type === "context_edit" || entry.type === "compaction") {
      latestInvalidatingIndex = i;
      break;
    }
  }

  let lastUsageProjectedIdx = -1;
  let lastUsageTokens = 0;
  for (let i = projectedEntries.length - 1; i >= 0; i--) {
    const entry = projectedEntries[i]!;
    for (let m = entry.messages.length - 1; m >= 0; m--) {
      const tokens = usageContextTokens(entry.messages[m]!);
      if (tokens > 0) {
        lastUsageProjectedIdx = i;
        lastUsageTokens = tokens;
        break;
      }
    }
    if (lastUsageProjectedIdx >= 0) break;
  }

  if (lastUsageProjectedIdx >= 0) {
    const usageEntryId = projectedEntries[lastUsageProjectedIdx]!.sourceEntry.id;
    const usageBranchIdx = branchEntries.findIndex((entry) => entry.id === usageEntryId);
    if (usageBranchIdx > latestInvalidatingIndex) {
      let trailing = 0;
      for (let i = lastUsageProjectedIdx + 1; i < projectedEntries.length; i++) {
        for (const msg of projectedEntries[i]!.messages) {
          if (msg.role !== "system") trailing += estimateTokens(msg);
        }
      }
      return lastUsageTokens + trailing;
    }
  }

  let tokens = 0;
  let lastSystem: AgentMessage | undefined;
  for (const entry of projectedEntries) {
    for (const message of entry.messages) {
      if (message.role === "system") lastSystem = message;
      else tokens += estimateTokens(message);
    }
  }
  if (lastSystem) tokens += estimateTokens(lastSystem);
  return tokens;
}

function contentHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/**
 * 纯函数：对当前会话投影规划四趟无 LLM 瘦身（A09–A14），输出 `context_edit` 草案与回收统计。
 * 不改动输入对象，严格保证每条输出的 `context_edit` 都能减小估算 token。
 */
export function planContextPrune(
  projectedEntries: readonly ProjectedSessionEntry[],
  limits: CompactionModelLimits,
  options: PrunePlanOptions = {},
): PrunePlanResult {
  const emptyStats: PrunePlanStats = {
    deduped: 0,
    summarized: 0,
    imagesRetired: 0,
    pressureDemoted: 0,
    staleTailDemoted: 0,
  };
  const boundaryStart = getBoundaryStart(projectedEntries);
  const boundaryEnd = projectedEntries.length;
  if (boundaryStart >= boundaryEnd) {
    return { edits: [], beforeTokens: 0, afterTokens: 0, reclaimedTokens: 0, stats: emptyStats };
  }

  const resolved = computeCompactionSettings(limits, options);
  const minResultChars = Math.max(
    PRUNE_MIN_RESULT_CHARS_FLOOR,
    Math.floor(options.minResultChars ?? DEFAULT_PRUNE_MIN_RESULT_CHARS),
  );
  const maxKeepToolImages = Math.max(0, Math.floor(options.maxKeepToolImages ?? DEFAULT_MAX_KEEP_TOOL_IMAGES));
  const maxKeepUserImages = Math.max(0, Math.floor(options.maxKeepUserImages ?? DEFAULT_MAX_KEEP_USER_IMAGES));
  const tailKeepToolRounds = Math.max(1, Math.floor(options.tailKeepToolRounds ?? DEFAULT_TAIL_KEEP_TOOL_ROUNDS));
  const staleTailMinChars = Math.max(
    PRUNE_MIN_RESULT_CHARS_FLOOR,
    Math.floor(options.staleTailMinChars ?? DEFAULT_STALE_TAIL_MIN_CHARS),
  );

  // 计算整体初始估算 token（不含系统消息，用于精确衡量本次瘦身前后变化）。
  let totalBeforeTokens = 0;
  const working: WorkingEntry[] = [];
  for (let i = 0; i < boundaryEnd; i++) {
    const projected = projectedEntries[i]!;
    const visible = entryVisibleMessages(projected);
    let tokens = 0;
    for (const message of visible) tokens += estimateTokens(message);
    if (i >= boundaryStart) totalBeforeTokens += tokens;

    const single =
      i >= boundaryStart &&
      projected.sourceEntry.type === "message" &&
      visible.length === 1 &&
      (visible[0]!.role === "toolResult" || visible[0]!.role === "user")
        ? (visible[0]! as EditableMessage)
        : undefined;

    working.push({
      index: i,
      entryId: projected.sourceEntry.id,
      projected,
      message: single,
      content: single ? cloneContent(single.content) : undefined,
      originalTokens: tokens,
      currentTokens: tokens,
      dirty: false,
      prunedByPass: new Set(),
    });
  }

  // 找未读工具轮（A13）及文本豁免资格（不超过有效窗口的 20%）；未读轮里的图片始终保留。
  const pendingStart = findPendingToolRoundStart(projectedEntries, boundaryStart, boundaryEnd);
  let pendingTokens = 0;
  if (pendingStart !== undefined) {
    for (let i = pendingStart; i < boundaryEnd; i++) {
      pendingTokens += working[i]!.originalTokens;
    }
  }
  const pendingBudgetCap = Math.floor(resolved.effectiveWindow * PENDING_SPARE_MAX_WINDOW_FRACTION);
  const isPendingSpared = pendingStart !== undefined && pendingTokens <= pendingBudgetCap;
  const inPendingRound = (idx: number): boolean => pendingStart !== undefined && idx >= pendingStart;
  const inSparedPending = (idx: number): boolean => isPendingSpared && inPendingRound(idx);

  // 复用 478 的尾部切点，决定保留尾部边界。
  const cutPoint = findTailCutPoint(projectedEntries, boundaryStart, boundaryEnd, {
    tailBudget: resolved.tailBudget,
    softCeiling: resolved.tailSoftCeiling,
    minTailUserMessages: resolved.minTailUserMessages,
  });
  const protectedTailStart = cutPoint ? cutPoint.firstKeptEntryIndex : boundaryStart;

  const callMetaById = collectToolCallMetadata(projectedEntries, boundaryStart, boundaryEnd);
  const metaForToolResult = (msg: ToolResultMessage): ToolCallMeta => {
    const existing = callMetaById.get(msg.toolCallId);
    if (existing) return existing;
    const created: ToolCallMeta = {
      callId: msg.toolCallId,
      toolName: msg.toolName,
      args: {},
    };
    callMetaById.set(msg.toolCallId, created);
    return created;
  };

  const applyToolTextReplacement = (
    item: WorkingEntry,
    newText: string,
    pass: "dedupe" | "old" | "pressure" | "stale_tail",
  ): boolean => {
    if (!item.message || item.message.role !== "toolResult" || !Array.isArray(item.content)) return false;
    const currentText = extractTextFromBlocks(item.content);
    if (newText.length >= currentText.length) return false;
    const nextContent = replaceTextKeepImages(item.content, newText);
    const nextTokens = estimateEditableTokens(item.message, nextContent);
    if (nextTokens >= item.currentTokens) return false;
    item.content = nextContent;
    item.currentTokens = nextTokens;
    item.dirty = true;
    item.prunedByPass.add(pass);
    return true;
  };

  const stats: PrunePlanStats = { ...emptyStats };

  // =========================================================================
  // Pass 1：去重（A10）—— 全范围无损去重，保留最新一份（isError 不同的不算重复）
  // =========================================================================
  const hashBuckets = new Map<string, WorkingEntry[]>();
  for (let i = boundaryStart; i < boundaryEnd; i++) {
    const item = working[i]!;
    if (!item.message || item.message.role !== "toolResult" || !Array.isArray(item.content)) continue;
    if (hasImages(item.content)) continue;
    const text = extractTextFromBlocks(item.content);
    if (text.length < PRUNE_DEDUPE_MIN_CHARS || isAlreadyPrunedText(text)) continue;
    const key = `${item.message.isError ? "1" : "0"}:${contentHash(text)}`;
    const bucket = hashBuckets.get(key);
    if (bucket) bucket.push(item);
    else hashBuckets.set(key, [item]);
  }
  for (const bucket of hashBuckets.values()) {
    if (bucket.length < 2) continue;
    const newest = bucket[bucket.length - 1]!;
    const newestMsg = newest.message as ToolResultMessage;
    const newestMeta = metaForToolResult(newestMsg);
    for (let k = 0; k < bucket.length - 1; k++) {
      const older = bucket[k]!;
      const olderText = extractTextFromBlocks(older.content as ToolResultMessage["content"]);
      const stub = buildDedupedToolStub(
        newestMeta.callId,
        newestMeta.toolName,
        olderText.length,
      );
      if (applyToolTextReplacement(older, stub, "dedupe")) {
        stats.deduped += 1;
      }
    }
  }

  // =========================================================================
  // Pass 2：保留尾部之外的旧工具结果换成按工具类型的一行说明（A11）
  // =========================================================================
  for (let i = boundaryStart; i < protectedTailStart; i++) {
    const item = working[i]!;
    if (!item.message || item.message.role !== "toolResult" || !Array.isArray(item.content)) continue;
    if (item.prunedByPass.has("dedupe") || inSparedPending(i)) continue;
    const text = extractTextFromBlocks(item.content);
    if (text.length < minResultChars || isAlreadyPrunedText(text)) continue;
    const meta = metaForToolResult(item.message);
    const stub = buildPrunedToolStub({
      callId: item.message.toolCallId,
      toolName: item.message.toolName,
      args: meta.args,
      text,
      isError: item.message.isError,
      spillDir: options.spillDir,
    });
    if (applyToolTextReplacement(item, stub, "old")) {
      stats.summarized += 1;
    }
  }

  // =========================================================================
  // Pass 3：图片退役（A12）—— 保留未读轮、最新 N 张工具图、尾部内及最新用户图
  // =========================================================================
  const toolImageRefs: Array<{ item: WorkingEntry; blockIndex: number; inPending: boolean }> = [];
  const userImageRefs: Array<{ item: WorkingEntry; blockIndex: number; inTail: boolean }> = [];

  for (let i = boundaryStart; i < boundaryEnd; i++) {
    const item = working[i]!;
    if (!item.message || !Array.isArray(item.content)) continue;
    for (let b = 0; b < item.content.length; b++) {
      const block = item.content[b]!;
      if (block.type !== "image") continue;
      if (item.message.role === "toolResult") {
        toolImageRefs.push({ item, blockIndex: b, inPending: inPendingRound(i) });
      } else if (item.message.role === "user") {
        userImageRefs.push({ item, blockIndex: b, inTail: i >= protectedTailStart });
      }
    }
  }

  const retireImageBlock = (item: WorkingEntry, blockIndex: number): boolean => {
    if (!item.message || !Array.isArray(item.content)) return false;
    const block = item.content[blockIndex];
    if (!block || block.type !== "image") return false;
    let placeholder: TextContent;
    if (item.message.role === "toolResult") {
      const meta = metaForToolResult(item.message);
      placeholder = buildRetiredImagePlaceholder({
        source: "tool",
        image: block,
        toolName: item.message.toolName,
        callId: item.message.toolCallId,
        args: meta.args,
      });
    } else {
      const hintText = extractTextFromBlocks(item.content);
      placeholder = buildRetiredImagePlaceholder({
        source: "user",
        image: block,
        hintText: hintText || undefined,
      });
    }
    const nextContent = item.content.slice();
    nextContent[blockIndex] = placeholder;
    const nextTokens = estimateEditableTokens(item.message, nextContent);
    if (nextTokens >= item.currentTokens) return false;
    item.content = nextContent;
    item.currentTokens = nextTokens;
    item.dirty = true;
    item.prunedByPass.add("image");
    stats.imagesRetired += 1;
    return true;
  };

  // 工具图片：未读轮全部保留；其余保留最新的 maxKeepToolImages 张，更早的退役。
  const nonPendingToolImages = toolImageRefs.filter((ref) => !ref.inPending);
  const toolRetireCount = Math.max(0, nonPendingToolImages.length - maxKeepToolImages);
  for (let k = 0; k < toolRetireCount; k++) {
    const ref = nonPendingToolImages[k]!;
    retireImageBlock(ref.item, ref.blockIndex);
  }

  // 用户图片：尾部内保留；尾部之外仍保留最新的 maxKeepUserImages 张用户图，其余退役。
  const keptUserImageRefs = new Set(
    userImageRefs.slice(Math.max(0, userImageRefs.length - maxKeepUserImages)),
  );
  for (const ref of userImageRefs) {
    if (ref.inTail || keptUserImageRefs.has(ref)) continue;
    retireImageBlock(ref.item, ref.blockIndex);
  }

  // =========================================================================
  // Pass 4：尾部压力降级（A09）与压缩尾部旧工具结果降级（A14）
  // =========================================================================
  const computeTailTokens = (): number => {
    let sum = 0;
    for (let i = protectedTailStart; i < boundaryEnd; i++) {
      sum += working[i]!.currentTokens;
    }
    return sum;
  };

  let tailTokens = computeTailTokens();
  if (tailTokens > resolved.tailSoftCeiling && resolved.tailSoftCeiling > 0) {
    // 找出尾部中最后 PRESSURE_KEEP_RECENT_MESSAGES 条可见消息的起点。
    const visibleTailIndices: number[] = [];
    for (let i = protectedTailStart; i < boundaryEnd; i++) {
      if (working[i]!.currentTokens > 0) visibleTailIndices.push(i);
    }
    const recentFloorIdx =
      visibleTailIndices.length > 0
        ? visibleTailIndices[Math.max(0, visibleTailIndices.length - PRESSURE_KEEP_RECENT_MESSAGES)]!
        : boundaryEnd;
    const newestVisibleIdx = visibleTailIndices[visibleTailIndices.length - 1] ?? -1;

    const demoteOne = (item: WorkingEntry): boolean => {
      if (!item.message || item.message.role !== "toolResult" || !Array.isArray(item.content)) return false;
      const text = extractTextFromBlocks(item.content);
      if (text.length < PRUNE_MIN_RESULT_CHARS_FLOOR || isAlreadyPrunedText(text)) return false;
      const meta = metaForToolResult(item.message);
      const stubInput = {
        callId: item.message.toolCallId,
        toolName: item.message.toolName,
        args: meta.args,
        text,
        isError: item.message.isError,
        spillDir: options.spillDir,
      };
      // A13：未读工具结果被迫降级时必须保留头尾摘录，避免模型盲答或重跑副作用工具。
      const isUnread = pendingStart !== undefined && item.index >= pendingStart;
      const stub = isUnread ? buildUnreadExcerptStub(stubInput) : buildPrunedToolStub(stubInput);
      const before = item.currentTokens;
      if (applyToolTextReplacement(item, stub, "pressure")) {
        tailTokens -= before - item.currentTokens;
        stats.pressureDemoted += 1;
        return true;
      }
      return false;
    };

    // Wave 1：降级尾部中较旧的工具结果（避开最近 3 条和未读轮）。
    for (let i = protectedTailStart; i < boundaryEnd && tailTokens > resolved.tailSoftCeiling; i++) {
      if (i >= recentFloorIdx || (pendingStart !== undefined && i >= pendingStart)) continue;
      demoteOne(working[i]!);
    }

    // Wave 2：仍超限时放宽到最近 3 条，但避开最新一条和未读轮。
    for (let i = protectedTailStart; i < boundaryEnd && tailTokens > resolved.tailSoftCeiling; i++) {
      if (i === newestVisibleIdx || (pendingStart !== undefined && i >= pendingStart)) continue;
      demoteOne(working[i]!);
    }

    // Wave 3：仍超限时退役尾部里的较旧图片（未读轮图片全保留，其余至少留最新 1 张）。
    if (tailTokens > resolved.tailSoftCeiling) {
      const remainingTailToolImages: Array<{ item: WorkingEntry; blockIndex: number }> = [];
      for (let i = protectedTailStart; i < boundaryEnd; i++) {
        const item = working[i]!;
        if (!item.message || item.message.role !== "toolResult" || !Array.isArray(item.content)) continue;
        if (inPendingRound(i)) continue;
        for (let b = 0; b < item.content.length; b++) {
          if (item.content[b]!.type === "image") remainingTailToolImages.push({ item, blockIndex: b });
        }
      }
      for (let k = 0; k < remainingTailToolImages.length - 1 && tailTokens > resolved.tailSoftCeiling; k++) {
        const ref = remainingTailToolImages[k]!;
        const before = ref.item.currentTokens;
        if (retireImageBlock(ref.item, ref.blockIndex)) {
          tailTokens -= before - ref.item.currentTokens;
        }
      }
    }

    // Wave 4：最后才动最新一条或超限未读轮（受豁免的未读轮仍保留；超限未读轮走头尾摘录，A09/A13）。
    for (let i = protectedTailStart; i < boundaryEnd && tailTokens > resolved.tailSoftCeiling; i++) {
      if (inSparedPending(i)) continue;
      demoteOne(working[i]!);
    }
  }

  // Pass 4b：压缩后对保留尾部中早于最近 N 个工具轮的旧大结果做一次降级（A14）。
  if (options.demoteStaleTailRounds) {
    const toolRoundStarts: number[] = [];
    for (let i = protectedTailStart; i < boundaryEnd; i++) {
      const msgs = working[i]!.projected.messages;
      const hasCalls = msgs.some(
        (m) => m.role === "assistant" && Array.isArray(m.content) && m.content.some((b) => b.type === "toolCall"),
      );
      if (hasCalls) toolRoundStarts.push(i);
    }
    if (toolRoundStarts.length > tailKeepToolRounds) {
      const keepRoundFloor = toolRoundStarts[toolRoundStarts.length - tailKeepToolRounds]!;
      for (let i = protectedTailStart; i < keepRoundFloor; i++) {
        const item = working[i]!;
        if (!item.message || item.message.role !== "toolResult" || !Array.isArray(item.content)) continue;
        if (inSparedPending(i)) continue;
        const text = extractTextFromBlocks(item.content);
        if (text.length < staleTailMinChars || isAlreadyPrunedText(text)) continue;
        const meta = metaForToolResult(item.message);
        const stub = buildPrunedToolStub({
          callId: item.message.toolCallId,
          toolName: item.message.toolName,
          args: meta.args,
          text,
          isError: item.message.isError,
          spillDir: options.spillDir,
        });
        if (applyToolTextReplacement(item, stub, "stale_tail")) {
          stats.staleTailDemoted += 1;
        }
      }
    }
  }

  // 汇总净收益，严格只输出真正缩小的 context_edit。
  const edits: ContextEditEntryDraft[] = [];
  let reclaimedTokens = 0;
  for (let i = boundaryStart; i < boundaryEnd; i++) {
    const item = working[i]!;
    if (!item.dirty || item.content === undefined) continue;
    const saved = item.originalTokens - item.currentTokens;
    if (saved <= 0) continue;
    reclaimedTokens += saved;
    edits.push({
      type: "context_edit",
      targetId: item.entryId,
      replacement: { content: item.content },
    });
  }

  return {
    edits,
    beforeTokens: totalBeforeTokens,
    afterTokens: Math.max(0, totalBeforeTokens - reclaimedTokens),
    reclaimedTokens,
    stats,
  };
}

/**
 * 单个会话的提示缓存感知瘦身控制器（A08）：
 * 管理冷/暖缓存判断、最小回收门槛（min_reclaim）、防抖动水位（rearm）与冷回收抵扣（credit）。
 */
export class ContextPruneController {
  readonly enabled: boolean;
  readonly options: ContextPruneOptions;
  readonly warmMinReclaimTokens: number;
  readonly coldMinReclaimTokens: number;
  readonly emergencyMinReclaimTokens: number;
  readonly coldCacheFallbackMs: number;
  private readonly now: () => number;

  private modelKey?: string;
  private lastAssistantAtMs?: number;
  private lastPruneOrCompactAtMs?: number;
  private cacheColdAfterCompaction = false;
  private rearmTokens = 0;
  private coldReclaimCredit = 0;

  constructor(options: ContextPruneOptions = {}) {
    this.options = options;
    this.enabled = options.enabled !== false;
    this.warmMinReclaimTokens = Math.max(
      1,
      Math.floor(options.warmMinReclaimTokens ?? DEFAULT_WARM_MIN_RECLAIM_TOKENS),
    );
    this.coldMinReclaimTokens = Math.max(
      1,
      Math.floor(options.coldMinReclaimTokens ?? DEFAULT_COLD_MIN_RECLAIM_TOKENS),
    );
    this.emergencyMinReclaimTokens = Math.max(
      1,
      Math.floor(options.emergencyMinReclaimTokens ?? DEFAULT_EMERGENCY_MIN_RECLAIM_TOKENS),
    );
    this.coldCacheFallbackMs =
      options.coldCacheFallbackMs !== undefined
        ? Math.max(0, Math.floor(options.coldCacheFallbackMs))
        : DEFAULT_COLD_CACHE_FALLBACK_MS;
    this.now = options.now ?? (() => Date.now());
  }

  snapshot(): PruneControllerSnapshot {
    return {
      modelKey: this.modelKey,
      lastAssistantAtMs: this.lastAssistantAtMs,
      lastPruneOrCompactAtMs: this.lastPruneOrCompactAtMs,
      rearmTokens: this.rearmTokens,
      coldReclaimCredit: this.coldReclaimCredit,
    };
  }

  /** 启动/恢复会话时只扫描当前分支条目恢复冷热状态，忽略其他分支的历史。 */
  restoreFromEntries(branchEntries: readonly SessionEntry[], currentModelKey?: string): void {
    this.modelKey = currentModelKey;
    this.rearmTokens = 0;
    this.coldReclaimCredit = 0;
    this.lastAssistantAtMs = undefined;
    this.lastPruneOrCompactAtMs = undefined;
    this.cacheColdAfterCompaction = false;

    for (const entry of branchEntries) {
      const ts = Date.parse(entry.timestamp);
      if (entry.type === "message" && entry.message.role === "assistant") {
        const msgTs =
          typeof entry.message.timestamp === "number" && Number.isFinite(entry.message.timestamp)
            ? entry.message.timestamp
            : ts;
        if (Number.isFinite(msgTs)) this.lastAssistantAtMs = msgTs;
        this.cacheColdAfterCompaction = false;
      } else if (entry.type === "compaction") {
        // 模型压缩刚改写过前缀，之后的第一次瘦身视为缓存已冷（免费）。
        this.cacheColdAfterCompaction = true;
      } else if (entry.type === "context_edit") {
        if (Number.isFinite(ts)) this.lastPruneOrCompactAtMs = ts;
        this.cacheColdAfterCompaction = false;
      }
    }
  }

  onModelChange(modelKey: string): void {
    if (!modelKey || modelKey === this.modelKey) return;
    this.modelKey = modelKey;
    this.rearmTokens = 0;
    this.coldReclaimCredit = 0;
    this.cacheColdAfterCompaction = false;
  }

  observeAssistantMessage(_message?: AssistantMessage): void {
    this.lastAssistantAtMs = this.now();
    this.cacheColdAfterCompaction = false;
  }

  onCompactionCommitted(): void {
    this.rearmTokens = 0;
    this.coldReclaimCredit = 0;
    this.cacheColdAfterCompaction = true;
  }

  /** 压缩后若已顺带写入尾部降级 context_edit，记一次已瘦身以免紧接着再触发免费冷瘦身。 */
  notePostCompactionPruned(): void {
    this.lastPruneOrCompactAtMs = this.now();
    this.cacheColdAfterCompaction = false;
  }

  /**
   * 判断服务商的提示缓存是否已明确冷却（A08）：
   * - 模型压缩刚改写过前缀后的第一次瘦身直接视为冷（免费）。
   * - 无历史助手回复，或上次操作已是瘦身而非模型请求：视为暖（未知不轻易改前缀）。
   * - 模型声明了 promptCache TTL（如 Claude short 5m / long 1h）：超过 TTL 即为冷。
   * - 模型未声明 promptCache TTL：仅在超过保守兜底闲置时长（默认 1 小时）时视为冷。
   */
  isPromptCacheCold(model: Model<any> | undefined): boolean {
    if (!model) return false;
    if (this.cacheColdAfterCompaction) return true;
    if (this.lastAssistantAtMs === undefined) return false;
    if (
      this.lastPruneOrCompactAtMs !== undefined &&
      this.lastPruneOrCompactAtMs >= this.lastAssistantAtMs
    ) {
      return false;
    }
    const elapsedMs = this.now() - this.lastAssistantAtMs;
    if (elapsedMs <= 0) return false;
    const ttlMs = getPromptCacheTtlMs(model, undefined);
    if (ttlMs !== undefined) {
      return elapsedMs >= ttlMs;
    }
    return this.coldCacheFallbackMs > 0 && elapsedMs >= this.coldCacheFallbackMs;
  }

  private resolveWarmTriggerTokens(thresholdTokens: number): number {
    if (
      typeof this.options.proactivePruneTokens === "number" &&
      Number.isFinite(this.options.proactivePruneTokens) &&
      this.options.proactivePruneTokens > 0
    ) {
      return Math.floor(this.options.proactivePruneTokens);
    }
    return Math.max(1, Math.floor(thresholdTokens * DEFAULT_PROACTIVE_PRUNE_THRESHOLD_RATIO));
  }

  /**
   * 评估当前投影是否应该提交一次无 LLM 瘦身。
   * 仅负责决策与计算方案；真正落盘后需调用 `recordCommitted(decision)` 推进水位。
   */
  decide(params: {
    projectedEntries: readonly ProjectedSessionEntry[];
    branchEntries: readonly SessionEntry[];
    model: Model<any>;
    /** 仅允许冷缓存路径（用于 before_agent_start，不打破仍在有效期内的暖缓存）。 */
    coldOnly?: boolean;
  }): PruneDecision {
    const { projectedEntries, branchEntries, model, coldOnly } = params;
    const emptyPlan: PrunePlanResult = {
      edits: [],
      beforeTokens: 0,
      afterTokens: 0,
      reclaimedTokens: 0,
      stats: { deduped: 0, summarized: 0, imagesRetired: 0, pressureDemoted: 0, staleTailDemoted: 0 },
    };

    if (!this.enabled || !(model.contextWindow > 0)) {
      return { shouldCommit: false, mode: "skip", skipReason: "disabled", plan: emptyPlan, currentTokens: 0 };
    }

    const resolved = computeCompactionSettings(
      { contextWindow: model.contextWindow, maxTokens: model.maxTokens },
      this.options,
    );
    const currentTokens = estimateProjectedTokens(projectedEntries, branchEntries);
    const cold = this.isPromptCacheCold(model);

    if (coldOnly && !cold) {
      return { shouldCommit: false, mode: "skip", skipReason: "below_trigger", plan: emptyPlan, currentTokens };
    }

    const isEmergency = !coldOnly && currentTokens > resolved.thresholdTokens;
    const warmTrigger = this.resolveWarmTriggerTokens(resolved.thresholdTokens);

    if (!cold) {
      if (!isEmergency && currentTokens < warmTrigger) {
        return { shouldCommit: false, mode: "skip", skipReason: "below_trigger", plan: emptyPlan, currentTokens };
      }
      // 紧急路径同样遵守 rearm 水位，避免处于阈值以上时每一轮反复改写历史打破缓存。
      const effectiveRearm = Math.max(0, this.rearmTokens - this.coldReclaimCredit);
      if (effectiveRearm > 0 && currentTokens < effectiveRearm) {
        return { shouldCommit: false, mode: "skip", skipReason: "rearm_waiting", plan: emptyPlan, currentTokens };
      }
    }

    const plan = planContextPrune(
      projectedEntries,
      { contextWindow: model.contextWindow, maxTokens: model.maxTokens },
      this.options,
    );
    if (plan.edits.length === 0 || plan.reclaimedTokens <= 0) {
      return { shouldCommit: false, mode: "skip", skipReason: "no_changes", plan, currentTokens };
    }

    if (cold) {
      const coldMin = currentTokens >= warmTrigger
        ? Math.min(this.coldMinReclaimTokens, this.warmMinReclaimTokens)
        : this.coldMinReclaimTokens;
      if (plan.reclaimedTokens < coldMin) {
        return { shouldCommit: false, mode: "skip", skipReason: "below_min_reclaim", plan, currentTokens };
      }
      return { shouldCommit: true, mode: "cold", plan, currentTokens };
    }

    if (isEmergency) {
      const dropsBelowThreshold = currentTokens - plan.reclaimedTokens <= resolved.thresholdTokens;
      if (!dropsBelowThreshold && plan.reclaimedTokens < this.emergencyMinReclaimTokens) {
        return { shouldCommit: false, mode: "skip", skipReason: "below_min_reclaim", plan, currentTokens };
      }
      return { shouldCommit: true, mode: "emergency", plan, currentTokens };
    }

    if (plan.reclaimedTokens < this.warmMinReclaimTokens) {
      return { shouldCommit: false, mode: "skip", skipReason: "below_min_reclaim", plan, currentTokens };
    }
    return { shouldCommit: true, mode: "warm", plan, currentTokens };
  }

  /** 在瘦身 `context_edit` 真正落盘后推进 rearm / credit 水位（A08）。 */
  recordCommitted(decision: PruneDecision): void {
    if (!decision.shouldCommit || decision.plan.reclaimedTokens <= 0) return;
    const afterTokens = Math.max(0, decision.currentTokens - decision.plan.reclaimedTokens);
    this.lastPruneOrCompactAtMs = this.now();
    this.cacheColdAfterCompaction = false;

    if (decision.mode === "cold") {
      this.coldReclaimCredit += decision.plan.reclaimedTokens;
      return;
    }

    // 暖缓存或紧急拦截提交后，推进 rearm 水位，避免接下来每一轮反复打破缓存前缀。
    this.rearmTokens = afterTokens + Math.max(decision.plan.reclaimedTokens, this.warmMinReclaimTokens);
    this.coldReclaimCredit = 0;
  }
}
