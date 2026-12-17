import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  buildSessionProjection,
  estimateTokens,
  sessionEntryToContextMessages,
  type CutPointResult,
  type FileOperations,
  type ProjectedSessionEntry,
  type SessionBeforeCompactEvent,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";

export type CompactionPreparation = SessionBeforeCompactEvent["preparation"];
import {
  computeCompactionSettings,
  DEFAULT_MIN_TAIL_USER_MESSAGES,
  type CompactionModelLimits,
  type CompactionPolicyOptions,
  type ResolvedCompactionPolicy,
} from "./policy.ts";

const MIN_TAIL_ENTRIES_FLOOR = 3;

export interface TailCutOptions {
  tailBudget: number;
  softCeiling: number;
  minTailUserMessages?: number;
}

export interface HobCompactionPreparation {
  preparation: CompactionPreparation;
  /** 压缩后保留在尾部的投影消息，用于过滤已在尾部出现的工具调用指针。 */
  keptMessages: AgentMessage[];
  /** 被本次摘要替换掉的区域估算 token（含上一次摘要 + 待摘要消息），用于反缩水比对。 */
  replacedEstimatedTokens: number;
  /** 保留区条目数与总投影条目数，用于单轮进展检查。 */
  keptEntryCount: number;
  totalProjectedEntries: number;
  resolved: ResolvedCompactionPolicy;
}

function isCutPointMessage(message: AgentMessage): boolean {
  return message.role !== "toolResult" && message.role !== "system";
}

function isTurnStartMessage(message: AgentMessage): boolean {
  return (
    message.role === "user" ||
    message.role === "bashExecution" ||
    message.role === "custom" ||
    message.role === "branchSummary"
  );
}

function isProjectedTurnStart(entry: ProjectedSessionEntry): boolean {
  if (entry.sourceEntry.type === "compaction") return false;
  return entry.messages.some(isTurnStartMessage);
}

/** 真实用户消息：排除 custom_message（hob.event、记忆召回等）和已被省略的条目。 */
export function isRealUserEntry(entry: ProjectedSessionEntry): boolean {
  return (
    entry.sourceEntry.type === "message" &&
    entry.sourceEntry.message.role === "user" &&
    entry.messages.some((message) => message.role === "user")
  );
}

function entryVisibleMessages(entry: ProjectedSessionEntry): AgentMessage[] {
  if (entry.sourceEntry.type === "compaction") return [];
  return entry.messages.filter((message) => message.role !== "system");
}

function entryTokenSize(entry: ProjectedSessionEntry): number {
  let tokens = 0;
  for (const message of entryVisibleMessages(entry)) {
    tokens += estimateTokens(message);
  }
  return tokens;
}

function extractToolCallIds(entry: ProjectedSessionEntry): string[] {
  const ids: string[] = [];
  for (const message of entry.messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block && typeof block === "object" && block.type === "toolCall" && typeof block.id === "string") {
        ids.push(block.id);
      }
    }
  }
  return ids;
}

function hasAnyToolCall(entry: ProjectedSessionEntry): boolean {
  for (const message of entry.messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    if (message.content.some((block) => block && typeof block === "object" && block.type === "toolCall")) {
      return true;
    }
  }
  return false;
}

function extractToolResultCallIds(entry: ProjectedSessionEntry): string[] {
  const ids: string[] = [];
  for (const message of entry.messages) {
    if (message.role === "toolResult" && typeof message.toolCallId === "string") {
      ids.push(message.toolCallId);
    }
  }
  return ids;
}

function hasToolResult(entry: ProjectedSessionEntry): boolean {
  return entry.messages.some((message) => message.role === "toolResult");
}

function hasAssistantMessage(entry: ProjectedSessionEntry): boolean {
  return entry.messages.some((message) => message.role === "assistant");
}

/**
 * 找出 [startIndex, endIndex) 内所有原子工具组 [assistantIdx, lastToolResultIdx]。
 * 任何落在 (start, end] 内的下标都不能作为切点，防止把工具调用和它的结果拆开。
 */
function findAtomicToolGroups(
  entries: readonly ProjectedSessionEntry[],
  startIndex: number,
  endIndex: number,
): Array<{ start: number; end: number }> {
  const callIdToAssistant = new Map<string, number>();
  const groupEndByAssistant = new Map<number, number>();
  let lastAssistantWithTools: number | undefined;

  for (let i = startIndex; i < endIndex; i++) {
    const entry = entries[i]!;
    if (hasAssistantMessage(entry)) {
      const ids = extractToolCallIds(entry);
      if (ids.length > 0 || hasAnyToolCall(entry)) {
        lastAssistantWithTools = i;
        for (const id of ids) callIdToAssistant.set(id, i);
      }
    }
    if (hasToolResult(entry)) {
      const resultIds = extractToolResultCallIds(entry);
      let owner: number | undefined;
      for (const id of resultIds) {
        const mapped = callIdToAssistant.get(id);
        if (mapped !== undefined) {
          owner = owner === undefined ? mapped : Math.min(owner, mapped);
        }
      }
      if (owner === undefined) owner = lastAssistantWithTools;
      if (owner !== undefined && owner < i) {
        const prevEnd = groupEndByAssistant.get(owner) ?? owner;
        if (i > prevEnd) groupEndByAssistant.set(owner, i);
      }
    }
  }

  return [...groupEndByAssistant.entries()].map(([start, end]) => ({ start, end }));
}

/**
 * 检查末尾是否存在「未读的工具轮」（A13）：
 * 模型刚调了工具、结果已经返回，但还没有新的助手回复读过这些结果。
 * 中间穿插的 steer 用户消息或后台事件（custom）不算模型已读。
 * 返回发起这轮未读工具调用的 assistant 条目下标；没有未读工具轮则返回 undefined。
 */
export function findPendingToolRoundStart(
  entries: readonly ProjectedSessionEntry[],
  startIndex: number,
  endIndex: number,
): number | undefined {
  let sawPendingToolResult = false;
  let earliestToolResultIdx = -1;
  const pendingCallIds = new Set<string>();
  let matchedAssistantIdx: number | undefined;

  for (let i = endIndex - 1; i >= startIndex; i--) {
    const entry = entries[i]!;
    const visible = entryVisibleMessages(entry);
    if (visible.length === 0) continue;

    if (hasToolResult(entry)) {
      sawPendingToolResult = true;
      earliestToolResultIdx = i;
      for (const id of extractToolResultCallIds(entry)) pendingCallIds.add(id);
      continue;
    }

    if (hasAssistantMessage(entry)) {
      if (!sawPendingToolResult) return undefined;
      const callIds = extractToolCallIds(entry);
      let matched = false;
      for (const id of callIds) {
        if (pendingCallIds.delete(id)) matched = true;
      }
      if (matched || (pendingCallIds.size === 0 && hasAnyToolCall(entry))) {
        matchedAssistantIdx = i;
        if (pendingCallIds.size === 0) return i;
        continue;
      }
      return matchedAssistantIdx ?? (hasAnyToolCall(entry) ? i : earliestToolResultIdx);
    }

    // user（例如 /steer）或 custom（例如 hob.event）不代表模型已经读过工具结果，继续往前找。
  }

  if (!sawPendingToolResult) return undefined;
  return matchedAssistantIdx ?? earliestToolResultIdx;
}

function largestCutPointAtOrBefore(validCutPoints: readonly number[], target: number): number | undefined {
  let best: number | undefined;
  for (const candidate of validCutPoints) {
    if (candidate <= target) best = candidate;
    else break;
  }
  return best;
}

function findProjectedTurnStartIndex(
  entries: readonly ProjectedSessionEntry[],
  entryIndex: number,
  startIndex: number,
): number {
  for (let i = entryIndex; i >= startIndex; i--) {
    if (isProjectedTurnStart(entries[i]!)) return i;
  }
  return -1;
}

/**
 * 按尾部预算、软上限、工具组原子性、未读工具轮保护和真实用户消息锚点计算切点（A04–A06、A13）。
 * 返回 undefined 表示当前没有可压缩的前置区域（结构性无操作）。
 */
export function findTailCutPoint(
  entries: readonly ProjectedSessionEntry[],
  startIndex: number,
  endIndex: number,
  options: TailCutOptions,
): CutPointResult | undefined {
  const toolGroups = findAtomicToolGroups(entries, startIndex, endIndex);
  const insideToolGroup = (idx: number): boolean =>
    toolGroups.some((group) => idx > group.start && idx <= group.end);

  const validCutPoints: number[] = [];
  for (let i = startIndex; i < endIndex; i++) {
    const entry = entries[i]!;
    if (entry.sourceEntry.type === "compaction") continue;
    if (!entry.messages.some(isCutPointMessage)) continue;
    if (insideToolGroup(i)) continue;
    validCutPoints.push(i);
  }
  if (validCutPoints.length === 0) return undefined;

  const tokensByIndex = new Map<number, number>();
  const nonEmptyFromEnd: number[] = [];
  for (let i = endIndex - 1; i >= startIndex; i--) {
    const tokens = entryTokenSize(entries[i]!);
    tokensByIndex.set(i, tokens);
    if (tokens > 0) nonEmptyFromEnd.push(tokens);
  }

  // 计数下限（至少 3 条）是机会性的：只有软上限装得下这 3 条时才启用，防止超大单条越界（A06 #2）。
  const minFloorSum = nonEmptyFromEnd
    .slice(0, MIN_TAIL_ENTRIES_FLOOR)
    .reduce((sum, value) => sum + value, 0);
  const opportunisticFloor =
    nonEmptyFromEnd.length >= MIN_TAIL_ENTRIES_FLOOR && minFloorSum <= options.softCeiling
      ? MIN_TAIL_ENTRIES_FLOOR
      : 0;

  const walk = (budget: number, minEntries: number): { cutIndex: number; exceeded: boolean } => {
    let accumulated = 0;
    let keptEntries = 0;
    for (let i = endIndex - 1; i >= startIndex; i--) {
      const tokens = tokensByIndex.get(i) ?? 0;
      if (tokens === 0) continue;
      accumulated += tokens;
      keptEntries += 1;
      if (accumulated > budget && keptEntries > minEntries) {
        // 尽量不包含导致超限的这一条（选 > i 的最小合法切点）；若尾部本身就超限则至少保留 >= i 或最后合法切点。
        const nextCut =
          (keptEntries > 1 ? validCutPoints.find((candidate) => candidate > i) : undefined) ??
          validCutPoints.find((candidate) => candidate >= i) ??
          validCutPoints[validCutPoints.length - 1]!;
        return { cutIndex: nextCut, exceeded: true };
      }
    }
    return { cutIndex: validCutPoints[0]!, exceeded: false };
  };

  let walkResult = walk(options.softCeiling, opportunisticFloor);
  if (!walkResult.exceeded) {
    // 整段都落在软上限内时，退回原始尾部预算再切一次，避免出现「始终无中段可压」的空转（A06 #4）。
    walkResult = walk(options.tailBudget, 0);
  }

  let cutIndex = walkResult.cutIndex;

  // 复刻 pi 的恢复省略后缀处理：避免把刚刚被省略的失败助手回复当成可保留尾部而跳过真正切点。
  const suffix = entries.slice(cutIndex + 1, endIndex);
  const isIntrinsicallyVisible = (entry: ProjectedSessionEntry) =>
    entry.sourceEntry.type !== "context_edit" && sessionEntryToContextMessages(entry.sourceEntry).length > 0;
  const isOmitted = (entry: ProjectedSessionEntry) =>
    isIntrinsicallyVisible(entry) && entry.messages.length === 0;
  const omittedSuffixIds = new Set(suffix.filter(isOmitted).map((entry) => entry.sourceEntry.id));
  const hasExternalReplacement = suffix.some(
    (entry) =>
      entry.sourceEntry.type === "context_edit" &&
      entry.sourceEntry.replacement !== null &&
      !omittedSuffixIds.has(entry.sourceEntry.targetId),
  );
  const isRecoveryOmissionSuffix =
    walkResult.exceeded &&
    !hasExternalReplacement &&
    suffix.some(
      (entry) =>
        entry.sourceEntry.type === "message" &&
        entry.sourceEntry.message.role === "assistant" &&
        isOmitted(entry),
    ) &&
    suffix.every(
      (entry) =>
        entry.sourceEntry.type !== "compaction" && (!isIntrinsicallyVisible(entry) || isOmitted(entry)),
    );
  if (isRecoveryOmissionSuffix && cutIndex + 1 < endIndex) {
    const advanced = validCutPoints.find((candidate) => candidate >= cutIndex + 1);
    if (advanced !== undefined) cutIndex = advanced;
  }

  // 优先对齐到完整回合起点（避免把「user -> assistant」拦腰拆成两次摘要调用并在尾部留下孤立 assistant 回复）；
  // 若后面已无新回合起点（如单回合多工具调用的 Worker 任务），则保持工具组边界做拆回合摘要。
  if (!isProjectedTurnStart(entries[cutIndex]!)) {
    const nextTurnStart = validCutPoints.find(
      (candidate) => candidate > cutIndex && isProjectedTurnStart(entries[candidate]!),
    );
    if (nextTurnStart !== undefined) {
      cutIndex = nextTurnStart;
    }
  }

  // A13：未读的工具轮必须整个留在保留区，不进摘要。
  const pendingStart = findPendingToolRoundStart(entries, startIndex, endIndex);
  if (pendingStart !== undefined) {
    const clamped = largestCutPointAtOrBefore(validCutPoints, pendingStart);
    cutIndex = Math.min(cutIndex, clamped ?? startIndex);
  }
  const cutAfterPending = cutIndex;

  // A06：至少保留最近 N 条真实用户消息，且最后一条用户消息一定在保留区里。
  const userIndices: number[] = [];
  for (let i = startIndex; i < endIndex; i++) {
    if (isRealUserEntry(entries[i]!)) userIndices.push(i);
  }
  const requiredUsers = Math.max(1, options.minTailUserMessages ?? DEFAULT_MIN_TAIL_USER_MESSAGES);
  if (userIndices.length > 0) {
    const lastUserIdx = userIndices[userIndices.length - 1]!;
    const targetUserIdx = userIndices[Math.max(0, userIndices.length - requiredUsers)]!;
    // 有界例外（A06 #11）：只有单一用户回合且带多步工具调用（典型如后台 Worker 任务），
    // 该回合本身已超出软上限时允许在工具组边界拆回合摘要，否则单回合任务永远无法压缩。
    const isSingleOversizedToolTurn =
      userIndices.length === 1 &&
      lastUserIdx === startIndex &&
      cutAfterPending > startIndex &&
      entries.slice(startIndex, cutAfterPending).some(hasAnyToolCall);
    if (!isSingleOversizedToolTurn) {
      const anchored = Math.min(cutAfterPending, targetUserIdx);
      const aligned = largestCutPointAtOrBefore(validCutPoints, anchored);
      cutIndex = aligned ?? startIndex;
    }
  }

  const firstVisibleCutIndex = cutIndex;

  // 向前吸附紧邻的不可见元数据条目（与 pi 行为一致）。
  while (cutIndex > startIndex) {
    const prev = entries[cutIndex - 1]!;
    if (prev.sourceEntry.type === "compaction" || prev.messages.length > 0) break;
    cutIndex -= 1;
  }

  if (cutIndex <= startIndex) return undefined;

  const startsTurn = isProjectedTurnStart(entries[firstVisibleCutIndex]!);
  const turnStartIndex = startsTurn ? -1 : findProjectedTurnStartIndex(entries, firstVisibleCutIndex, startIndex);
  return {
    firstKeptEntryIndex: cutIndex,
    turnStartIndex,
    isSplitTurn: !startsTurn && turnStartIndex !== -1,
  };
}

function addFileOp(toolName: string, args: Record<string, unknown> | undefined, fileOps: FileOperations): void {
  const path = typeof args?.path === "string" ? args.path : undefined;
  if (!path) return;
  if (toolName === "read") fileOps.read.add(path);
  else if (toolName === "write") fileOps.written.add(path);
  else if (toolName === "edit") fileOps.edited.add(path);
}

function extractFileOpsFromMessage(message: AgentMessage, fileOps: FileOperations): void {
  if (message.role === "toolResult") {
    const nested = (message as { nestedCalls?: { calls?: Array<{ name: string; arguments?: Record<string, unknown> }> } }).nestedCalls;
    for (const call of nested?.calls ?? []) {
      addFileOp(call.name, call.arguments, fileOps);
    }
    return;
  }
  if (message.role !== "assistant" || !Array.isArray(message.content)) return;
  for (const block of message.content) {
    if (!block || typeof block !== "object" || block.type !== "toolCall") continue;
    addFileOp(block.name, block.arguments as Record<string, unknown> | undefined, fileOps);
  }
}

function extractFileOperations(
  messages: readonly AgentMessage[],
  sourceEntries: readonly SessionEntry[],
  prevCompactionIndex: number,
): FileOperations {
  const fileOps: FileOperations = { read: new Set(), written: new Set(), edited: new Set() };
  if (prevCompactionIndex >= 0) {
    const prev = sourceEntries[prevCompactionIndex];
    if (prev?.type === "compaction" && prev.details && typeof prev.details === "object") {
      const details = prev.details as { readFiles?: unknown; modifiedFiles?: unknown };
      if (Array.isArray(details.readFiles)) {
        for (const file of details.readFiles) {
          if (typeof file === "string") fileOps.read.add(file);
        }
      }
      if (Array.isArray(details.modifiedFiles)) {
        for (const file of details.modifiedFiles) {
          if (typeof file === "string") fileOps.edited.add(file);
        }
      }
    }
  }
  for (const message of messages) extractFileOpsFromMessage(message, fileOps);
  return fileOps;
}

/** 计算一段摘要文字在 pi 估算口径下的 token 数。 */
export function estimateSummaryTokens(summary: string): number {
  return Math.ceil(summary.length / 4);
}

/**
 * 基于 Hob 的尾部缩放与未读工具保护规则构建 pi CompactionPreparation。
 * 没有可压缩区域时返回 undefined（结构性无操作）。
 */
export function prepareHobCompaction(
  pathEntries: SessionEntry[],
  limits: CompactionModelLimits,
  policyOptions?: CompactionPolicyOptions,
  tokensBeforeOverride?: number,
): HobCompactionPreparation | undefined {
  if (pathEntries.length > 0 && pathEntries[pathEntries.length - 1]!.type === "compaction") {
    return undefined;
  }

  const projection = buildSessionProjection(pathEntries);
  const projectedEntries = projection.entries;
  const sourceEntries = projectedEntries.map((entry) => entry.sourceEntry);
  const prevCompactionIndex = projectedEntries.findIndex(
    (entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
  );

  let previousSummary: string | undefined;
  let boundaryStart = 0;
  if (prevCompactionIndex >= 0) {
    const prev = projectedEntries[prevCompactionIndex]!.sourceEntry;
    if (prev.type === "compaction") previousSummary = prev.summary;
    boundaryStart = prevCompactionIndex + 1;
  }

  const boundaryEnd = projectedEntries.length;
  const resolved = computeCompactionSettings(limits, policyOptions);
  const cutPoint = findTailCutPoint(projectedEntries, boundaryStart, boundaryEnd, {
    tailBudget: resolved.tailBudget,
    softCeiling: resolved.tailSoftCeiling,
    minTailUserMessages: resolved.minTailUserMessages,
  });
  if (!cutPoint) return undefined;

  const firstKeptEntry = projectedEntries[cutPoint.firstKeptEntryIndex]?.sourceEntry;
  if (!firstKeptEntry?.id) return undefined;

  const historyEnd = cutPoint.isSplitTurn ? cutPoint.turnStartIndex : cutPoint.firstKeptEntryIndex;
  const messagesToSummarize = projectedEntries
    .slice(boundaryStart, historyEnd)
    .flatMap(entryVisibleMessages);
  const turnPrefixMessages = cutPoint.isSplitTurn
    ? projectedEntries.slice(cutPoint.turnStartIndex, cutPoint.firstKeptEntryIndex).flatMap(entryVisibleMessages)
    : [];
  const keptMessages = projectedEntries
    .slice(cutPoint.firstKeptEntryIndex, boundaryEnd)
    .flatMap(entryVisibleMessages);

  if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) {
    return undefined;
  }

  const fileOps = extractFileOperations(messagesToSummarize, sourceEntries, prevCompactionIndex);
  if (cutPoint.isSplitTurn) {
    for (const message of turnPrefixMessages) extractFileOpsFromMessage(message, fileOps);
  }

  let estimatedAll = 0;
  for (const message of projection.messages) {
    estimatedAll += estimateTokens(message);
  }
  const tokensBefore =
    typeof tokensBeforeOverride === "number" && tokensBeforeOverride > 0
      ? tokensBeforeOverride
      : estimatedAll;

  let replacedEstimatedTokens = previousSummary ? estimateSummaryTokens(previousSummary) : 0;
  for (const message of messagesToSummarize) replacedEstimatedTokens += estimateTokens(message);
  for (const message of turnPrefixMessages) replacedEstimatedTokens += estimateTokens(message);

  return {
    preparation: {
      firstKeptEntryId: firstKeptEntry.id,
      messagesToSummarize,
      turnPrefixMessages,
      isSplitTurn: cutPoint.isSplitTurn,
      tokensBefore,
      previousSummary,
      fileOps,
      settings: {
        enabled: true,
        reserveTokens: resolved.reserveTokens,
        keepRecentTokens: resolved.tailBudget,
      },
    },
    keptMessages,
    replacedEstimatedTokens,
    keptEntryCount: boundaryEnd - cutPoint.firstKeptEntryIndex,
    totalProjectedEntries: boundaryEnd - boundaryStart,
    resolved,
  };
}
