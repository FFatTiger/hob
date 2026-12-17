import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Model,
  type RetryPolicy,
  type Usage,
} from "@earendil-works/pi-ai";
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import {
  compact,
  type CompactionResult,
  type ExtensionFactory,
  type SessionBeforeCompactEvent,
  type SessionEntry,
  type SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
  computeCompactionThreshold,
  DEFAULT_COMPACTION_IDLE_TIMEOUT_MS,
  DEFAULT_COMPACTION_TOTAL_TIMEOUT_MS,
  type CompactionModelLimits,
  type CompactionPolicyOptions,
} from "./policy.ts";
import {
  estimateSummaryTokens,
  prepareHobCompaction,
  type CompactionPreparation,
  type HobCompactionPreparation,
} from "./tail.ts";
import { ContextPruneController, planContextPrune } from "./prune.ts";
import {
  buildFallbackCompactionResult,
  classifyCompactOutcome,
  COMPACTION_HANDOFF_OVERHEAD_CHARS,
  tagModelCompactionResult,
  wrapCompactionHandoff,
  type CompactionDirectAbortReason,
} from "./fallback.ts";
import {
  appendCompactionRecord,
  appendCompactionVerification,
  createCompactionRecordId,
  type CompactionModelSwitchReason,
  type CompactionRecord,
} from "./record.ts";
import {
  checkSummaryInputFitsModel,
  generateHobCompactionResult,
  prepareSummaryInput,
  type PreparedSummaryInput,
} from "./summary.ts";
import type { CompactionRecoveryTools } from "./anchors.ts";
import { READ_TOOL_OUTPUT_TOOL_NAME } from "./tool-output.ts";

/** 连续无效压缩达到此次数后，断路器跳闸暂停自动压缩（A38）。 */
export const MAX_INEFFECTIVE_COMPACTIONS = 2;
/** 断路器暂停自动压缩的时长（毫秒），到期后放行一次探测（A38）。 */
export const CIRCUIT_BREAKER_COOLDOWN_MS = 300_000;
/** 结构性无操作退避时长（毫秒），转录增长或压缩成功时立即解除（A37）。 */
export const STRUCTURAL_NO_OP_BACKOFF_MS = 300_000;
/** 单轮自动压缩最大尝试次数（A39）。 */
export const DEFAULT_MAX_ATTEMPTS_PER_TURN = 3;
/** 单轮内再次压缩前，前一次必须至少带来 5% 的 token 下降或条目减少才算有进展（A39）。 */
export const MIN_PROGRESS_REDUCTION_RATIO = 0.05;
/** 持久化断路器截止时间的自定义会话条目类型（不进上下文、不显示在界面）。 */
export const COMPACTION_BREAKER_ENTRY_TYPE = "hob.compaction.breaker";
/** 压缩前钩子（通知记忆插件）最长等待时间（毫秒），计入压缩总时限，超时跳过不阻塞压缩。 */
export const DEFAULT_PRE_COMPACT_HOOK_TIMEOUT_MS = 2_000;

export type CompactionReason = SessionBeforeCompactEvent["reason"];

export interface CompactionGuardOptions extends CompactionPolicyOptions {
  /** 单轮自动压缩最多尝试几次（默认 3，范围 1..10）。 */
  maxAttemptsPerTurn?: number;
  /** 压缩无流式进展时的空闲超时毫秒数（默认 120_000）。 */
  idleTimeoutMs?: number;
  /** 压缩总时长上限毫秒数（默认 600_000，且不低于 idleTimeoutMs）。 */
  totalTimeoutMs?: number;
  /** 压缩前钩子（记忆通知）超时上限毫秒数（默认 2_000，计入总时限，超时跳过）。 */
  preCompactTimeoutMs?: number;
  /** 断路器冷却时长毫秒数（默认 300_000）。 */
  circuitCooldownMs?: number;
  /** 结构性无操作退避时长毫秒数（默认 300_000）。 */
  structuralBackoffMs?: number;
  /** 可注入时钟，便于单测确定性推进时间。 */
  now?: () => number;
}

export interface CompactionGateDecision {
  allowed: boolean;
  blockReason?:
    | "circuit_breaker"
    | "failure_cooldown"
    | "structural_backoff"
    | "turn_attempt_cap"
    | "no_turn_progress";
  /** 断路器到期后放行的探测尝试。 */
  isProbe?: boolean;
}

export interface CompactionFailureInfo {
  reason: CompactionReason;
  message: string;
  kind?: CompactionDirectAbortReason | "fallback_failed";
  blockReason?: CompactionGateDecision["blockReason"];
}

export interface CompactionGuardSnapshot {
  modelKey?: string;
  ineffectiveCount: number;
  circuitOpenUntil?: number;
  circuitKind?: "ineffective" | "failure";
  pendingVerification: boolean;
  structuralBackoffUntil?: number;
  turnAttempts: number;
}

interface PersistedBreakerData {
  modelKey: string;
  ineffectiveCount: number;
  circuitOpenUntil: number;
  circuitKind: "ineffective" | "failure";
}

/** 提取服务商返回的真实输入 token（不含输出；兼容只填了 totalTokens 的最小桩数据）。 */
export function getRealInputTokens(usage: Usage | undefined): number {
  if (!usage) return 0;
  const inputSum = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  if (inputSum > 0) return inputSum;
  if (usage.totalTokens > 0) return Math.max(0, usage.totalTokens - (usage.output ?? 0));
  return 0;
}

export function modelKeyOf(model: Pick<Model<any>, "provider" | "id"> | undefined): string {
  return model ? `${model.provider}/${model.id}` : "";
}

/**
 * 单个会话的压缩防反复状态机（A36、A37、A38、A39、A40），同时承接原同模型阈值失败保护。
 */
export class CompactionGuard {
  readonly policyOptions: CompactionPolicyOptions;
  readonly maxAttemptsPerTurn: number;
  readonly idleTimeoutMs: number;
  readonly totalTimeoutMs: number;
  readonly preCompactTimeoutMs: number;
  readonly circuitCooldownMs: number;
  readonly structuralBackoffMs: number;
  private readonly now: () => number;

  private modelKey?: string;
  private ineffectiveCount = 0;
  private circuitOpenUntil?: number;
  private circuitKind?: "ineffective" | "failure";
  private pendingVerification?: { modelKey: string; thresholdTokens: number; recordId?: string };
  private structuralBackoff?: { until: number; entryCount: number };
  private turnAttempts = 0;
  private lastTurnAttempt?: { entryCount: number; estimatedTokens: number; postEstimatedTokens?: number; postEntryCount?: number };
  private pendingFailure?: CompactionFailureInfo;

  constructor(options: CompactionGuardOptions = {}) {
    this.policyOptions = {
      ...(options.thresholdRatio !== undefined ? { thresholdRatio: options.thresholdRatio } : {}),
      ...(options.thresholdTokensCap !== undefined ? { thresholdTokensCap: options.thresholdTokensCap } : {}),
      ...(options.minTailUserMessages !== undefined ? { minTailUserMessages: options.minTailUserMessages } : {}),
    };
    const rawMaxAttempts = options.maxAttemptsPerTurn ?? DEFAULT_MAX_ATTEMPTS_PER_TURN;
    this.maxAttemptsPerTurn = Math.max(1, Math.min(10, Math.floor(rawMaxAttempts)));
    this.idleTimeoutMs = Math.max(1, Math.floor(options.idleTimeoutMs ?? DEFAULT_COMPACTION_IDLE_TIMEOUT_MS));
    this.totalTimeoutMs = Math.max(
      this.idleTimeoutMs,
      Math.floor(options.totalTimeoutMs ?? DEFAULT_COMPACTION_TOTAL_TIMEOUT_MS),
    );
    this.preCompactTimeoutMs = Math.max(
      1,
      Math.floor(options.preCompactTimeoutMs ?? DEFAULT_PRE_COMPACT_HOOK_TIMEOUT_MS),
    );
    this.circuitCooldownMs = Math.max(1, Math.floor(options.circuitCooldownMs ?? CIRCUIT_BREAKER_COOLDOWN_MS));
    this.structuralBackoffMs = Math.max(1, Math.floor(options.structuralBackoffMs ?? STRUCTURAL_NO_OP_BACKOFF_MS));
    this.now = options.now ?? (() => Date.now());
  }

  snapshot(): CompactionGuardSnapshot {
    return {
      modelKey: this.modelKey,
      ineffectiveCount: this.ineffectiveCount,
      circuitOpenUntil: this.circuitOpenUntil,
      circuitKind: this.circuitKind,
      pendingVerification: this.pendingVerification !== undefined,
      structuralBackoffUntil: this.structuralBackoff?.until,
      turnAttempts: this.turnAttempts,
    };
  }

  /** 从已持久化的会话条目恢复未过期的断路器冷却窗口（重建会话也不丢失窗口）。 */
  restoreFromEntries(entries: readonly SessionEntry[], currentModelKey?: string): void {
    const entry = entries.findLast(
      (item) => item.type === "custom" && item.customType === COMPACTION_BREAKER_ENTRY_TYPE,
    );
    if (!entry || entry.type !== "custom" || !entry.data || typeof entry.data !== "object") return;
    const data = entry.data as Partial<PersistedBreakerData>;
    if (
      typeof data.modelKey !== "string" ||
      typeof data.circuitOpenUntil !== "number" ||
      !Number.isFinite(data.circuitOpenUntil) ||
      (data.circuitKind !== "ineffective" && data.circuitKind !== "failure")
    ) {
      return;
    }
    if (currentModelKey && data.modelKey !== currentModelKey) return;
    if (this.now() >= data.circuitOpenUntil) {
      // 已过期：若是无效跳闸则保留计数 1，让下一次成为探测
      if (data.circuitKind === "ineffective") {
        this.modelKey = data.modelKey;
        this.ineffectiveCount = MAX_INEFFECTIVE_COMPACTIONS - 1;
      }
      return;
    }
    this.modelKey = data.modelKey;
    this.ineffectiveCount =
      typeof data.ineffectiveCount === "number" && Number.isFinite(data.ineffectiveCount)
        ? Math.max(0, Math.floor(data.ineffectiveCount))
        : MAX_INEFFECTIVE_COMPACTIONS;
    this.circuitOpenUntil = data.circuitOpenUntil;
    this.circuitKind = data.circuitKind;
  }

  private persistBreaker(sessionManager?: SessionManager): void {
    if (!sessionManager || !this.modelKey || !this.circuitOpenUntil || !this.circuitKind) return;
    try {
      const data: PersistedBreakerData = {
        modelKey: this.modelKey,
        ineffectiveCount: this.ineffectiveCount,
        circuitOpenUntil: this.circuitOpenUntil,
        circuitKind: this.circuitKind,
      };
      sessionManager.appendCustomEntry(COMPACTION_BREAKER_ENTRY_TYPE, data);
    } catch {
      // 持久化失败不影响内存状态机
    }
  }

  /** 切换模型时清空旧模型的无效计数、断路器与待核验状态。 */
  onModelChange(nextModelKey: string): void {
    if (!nextModelKey || nextModelKey === this.modelKey) return;
    this.modelKey = nextModelKey;
    this.ineffectiveCount = 0;
    this.circuitOpenUntil = undefined;
    this.circuitKind = undefined;
    this.pendingVerification = undefined;
    this.structuralBackoff = undefined;
  }

  /** 一轮对话完全落定后重置本轮尝试计数与进展基线。 */
  onTurnSettled(): void {
    this.turnAttempts = 0;
    this.lastTurnAttempt = undefined;
  }

  /** 开始一次新的压缩尝试前清掉上一次尚未消费的失败说明。 */
  clearPendingFailure(): void {
    this.pendingFailure = undefined;
  }

  setPendingFailure(
    reason: CompactionReason,
    message: string,
    kind?: CompactionFailureInfo["kind"],
    blockReason?: CompactionGateDecision["blockReason"],
  ): void {
    this.pendingFailure = {
      reason,
      message,
      ...(kind ? { kind } : {}),
      ...(blockReason ? { blockReason } : {}),
    };
  }

  /** 读取但不消费最近一次扩展侧失败信息（供 compaction_end 在不与 compactIfIdle 争抢的情况下提示用户）。 */
  peekFailure(expectedReason?: CompactionReason): CompactionFailureInfo | undefined {
    if (!this.pendingFailure) return undefined;
    if (expectedReason && this.pendingFailure.reason !== expectedReason) return undefined;
    return this.pendingFailure;
  }

  /** 读取并消费最近一次因扩展侧取消（超时、报错、溢出被断路器阻断）记录的真实失败原因。 */
  consumeFailure(expectedReason?: CompactionReason): CompactionFailureInfo | undefined {
    if (!this.pendingFailure) return undefined;
    if (expectedReason && this.pendingFailure.reason !== expectedReason) return undefined;
    const failure = this.pendingFailure;
    this.pendingFailure = undefined;
    return failure;
  }

  /**
   * 入口门禁：判断是否允许本次压缩继续执行（A37、A38、A39、A40）。
   * 手动压缩（manual）跳过自动门禁；换模型先重置旧状态。
   */
  checkGate(
    reason: CompactionReason,
    modelKey: string,
    currentEntryCount: number,
    currentEstimatedTokens?: number,
  ): CompactionGateDecision {
    if (modelKey && this.modelKey && modelKey !== this.modelKey) {
      this.onModelChange(modelKey);
    } else if (modelKey && !this.modelKey) {
      this.modelKey = modelKey;
    }

    if (reason === "manual") {
      return { allowed: true };
    }

    const now = this.now();

    // 1. 断路器检查（A38 & A40）：
    // - 连续无效跳闸（ineffective）：暂停 threshold 与 overflow，冷却结束后降计数到 1 放行一次探测。
    // - 阈值压缩失败（failure）：暂停 threshold，冷却结束后允许再试；overflow 可越过失败冷却（A40 bypass_cooldown）。
    if (this.circuitOpenUntil !== undefined && this.circuitKind !== undefined) {
      const applies = this.circuitKind === "ineffective" || reason === "threshold";
      if (applies) {
        if (now < this.circuitOpenUntil) {
          return {
            allowed: false,
            blockReason: this.circuitKind === "ineffective" ? "circuit_breaker" : "failure_cooldown",
          };
        }
        // 冷却到期：放行一次探测
        const wasIneffective = this.circuitKind === "ineffective";
        this.circuitOpenUntil = undefined;
        this.circuitKind = undefined;
        if (wasIneffective) {
          this.ineffectiveCount = Math.max(0, MAX_INEFFECTIVE_COMPACTIONS - 1);
          return { allowed: true, isProbe: true };
        }
      }
    }

    // 2. 结构性无操作退避（A37）：转录增长或冷却到期自动解除；overflow 可越过。
    if (this.structuralBackoff && reason === "threshold") {
      if (currentEntryCount > this.structuralBackoff.entryCount || now >= this.structuralBackoff.until) {
        this.structuralBackoff = undefined;
      } else {
        return { allowed: false, blockReason: "structural_backoff" };
      }
    }

    // 3. 单轮尝试次数上限与无进展保护（A39）。
    if (this.turnAttempts >= this.maxAttemptsPerTurn) {
      return { allowed: false, blockReason: "turn_attempt_cap" };
    }
    if (this.lastTurnAttempt && this.turnAttempts > 0) {
      const prev = this.lastTurnAttempt;
      if (prev.postEstimatedTokens !== undefined && prev.postEntryCount !== undefined) {
        const entriesReduced = prev.postEntryCount < prev.entryCount;
        const tokensReducedEnough =
          prev.estimatedTokens > 0 &&
          prev.postEstimatedTokens < prev.estimatedTokens * (1 - MIN_PROGRESS_REDUCTION_RATIO);
        if (!entriesReduced && !tokensReducedEnough) {
          return { allowed: false, blockReason: "no_turn_progress" };
        }
      } else if (
        currentEstimatedTokens !== undefined &&
        currentEntryCount >= prev.entryCount &&
        prev.estimatedTokens > 0 &&
        currentEstimatedTokens >= prev.estimatedTokens * (1 - MIN_PROGRESS_REDUCTION_RATIO)
      ) {
        return { allowed: false, blockReason: "no_turn_progress" };
      }
    }

    return { allowed: true };
  }

  /** 记录一次自动压缩开始尝试（A39）。 */
  recordAttemptStart(reason: CompactionReason, entryCount: number, estimatedTokens: number): void {
    if (reason === "manual") return;
    this.turnAttempts += 1;
    this.lastTurnAttempt = { entryCount, estimatedTokens };
  }

  /** 记录结构性无操作（A37）：不增加无效计数，只设退避。 */
  recordStructuralNoOp(entryCount: number): void {
    this.structuralBackoff = {
      until: this.now() + this.structuralBackoffMs,
      entryCount,
    };
  }

  /** 记录一次无效压缩（真实 usage 仍 >= 阈值，或反缩水拒绝）：累计满 2 次触发断路器（A36、A38）。 */
  recordIneffective(modelKey: string, sessionManager?: SessionManager): void {
    if (modelKey) this.modelKey = modelKey;
    this.ineffectiveCount += 1;
    if (this.ineffectiveCount >= MAX_INEFFECTIVE_COMPACTIONS) {
      this.circuitOpenUntil = this.now() + this.circuitCooldownMs;
      this.circuitKind = "ineffective";
      this.persistBreaker(sessionManager);
    }
  }

  /** 记录一次非主动中止的压缩失败（超输出上限、接口报错、超时）：同模型阈值压缩进入冷却（并入断路器）。 */
  recordFailure(
    reason: CompactionReason,
    modelKey: string,
    message: string,
    sessionManager?: SessionManager,
    kind?: CompactionFailureInfo["kind"],
  ): void {
    this.setPendingFailure(reason, message, kind);
    if (reason === "threshold" || reason === "manual") {
      if (modelKey) this.modelKey = modelKey;
      this.circuitOpenUntil = this.now() + this.circuitCooldownMs;
      this.circuitKind = this.ineffectiveCount >= MAX_INEFFECTIVE_COMPACTIONS ? "ineffective" : "failure";
      if (reason === "threshold") {
        this.persistBreaker(sessionManager);
      }
    }
  }

  /**
   * 压缩摘要已生成并通过反缩水校验准备写回：
   * - 解除结构性退避与失败冷却；
   * - 记录待核验标记，等下一次服务商返回真实输入 token 时判定这次压缩有没有把上下文压到阈值以下（A36）。
   */
  recordCompactionCommitted(
    modelKey: string,
    thresholdTokens: number,
    postEntryCount?: number,
    postEstimatedTokens?: number,
    recordId?: string,
  ): void {
    if (modelKey) this.modelKey = modelKey;
    this.structuralBackoff = undefined;
    if (this.circuitKind === "failure") {
      this.circuitOpenUntil = undefined;
      this.circuitKind = undefined;
    }
    if (this.lastTurnAttempt && postEntryCount !== undefined && postEstimatedTokens !== undefined) {
      this.lastTurnAttempt.postEntryCount = postEntryCount;
      this.lastTurnAttempt.postEstimatedTokens = postEstimatedTokens;
    }
    if (thresholdTokens > 0) {
      this.pendingVerification = { modelKey, thresholdTokens, ...(recordId ? { recordId } : {}) };
    }
  }

  /**
   * 收到压缩后下一次助手回复时，用服务商返回的真实输入 token 判定上次压缩是否有效（A36、A38）。
   * 返回 "effective" | "ineffective" | "skipped"。
   */
  observeAssistantMessage(
    message: Pick<AssistantMessage, "stopReason" | "usage">,
    model: (CompactionModelLimits & Pick<Model<any>, "provider" | "id">) | undefined,
    sessionManager?: SessionManager,
  ): "effective" | "ineffective" | "skipped" {
    if (!this.pendingVerification) return "skipped";
    if (message.stopReason === "aborted" || message.stopReason === "error") return "skipped";
    const realInputTokens = getRealInputTokens(message.usage);
    if (realInputTokens <= 0) return "skipped";

    const currentKey = modelKeyOf(model);
    if (currentKey && this.pendingVerification.modelKey && currentKey !== this.pendingVerification.modelKey) {
      this.onModelChange(currentKey);
      return "skipped";
    }

    const threshold =
      model && model.contextWindow > 0
        ? computeCompactionThreshold(model, this.policyOptions)
        : this.pendingVerification.thresholdTokens;
    const verifiedRecordId = this.pendingVerification.recordId;
    this.pendingVerification = undefined;

    const effective = realInputTokens < threshold;
    if (verifiedRecordId) {
      const verdict = effective ? "effective" : "ineffective";
      appendCompactionVerification(sessionManager?.getSessionFile(), {
        recordId: verifiedRecordId,
        at: new Date(this.now()).toISOString(),
        effective: verdict,
        realInputTokensAfter: realInputTokens,
      });
    }

    if (effective) {
      this.ineffectiveCount = 0;
      this.circuitOpenUntil = undefined;
      this.circuitKind = undefined;
      return "effective";
    }

    this.recordIneffective(currentKey || this.modelKey || "", sessionManager);
    return "ineffective";
  }

  /** 反缩水校验（A36）：摘要估算 token 大于等于被替换掉的区域估算 token 则拒绝采用。 */
  isAntiGrowthViolation(summary: string, replacedEstimatedTokens: number): boolean {
    if (replacedEstimatedTokens <= 0) return false;
    return estimateSummaryTokens(summary) >= replacedEstimatedTokens;
  }
}

const ABORTED = Symbol("aborted");

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | typeof ABORTED> {
  if (signal.aborted) return Promise.resolve(ABORTED);
  return new Promise<T | typeof ABORTED>((resolve, reject) => {
    const onAbort = () => resolve(ABORTED);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function abortedAssistantMessage(model: Model<any>, message: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "aborted",
    errorMessage: message,
    timestamp: Date.now(),
  };
}

/**
 * 包装压缩用的流函数：每次收到流事件刷新空闲超时，并在超时或父信号中止时立刻结束流，
 * 即使底层流忽略 AbortSignal 也不会挂死（A41）。
 */
function createProgressMonitoredStreamFn(
  baseStreamFn: StreamFn,
  signal: AbortSignal,
  onProgress: () => void,
): StreamFn {
  return (model, context, options) => {
    const output = createAssistantMessageEventStream();
    onProgress();
    void (async () => {
      const finishAborted = () => {
        const error = abortedAssistantMessage(model, "Compaction aborted");
        output.push({ type: "error", reason: "aborted", error });
        output.end(error);
      };
      try {
        const innerOrAborted = await raceAbort(
          Promise.resolve().then(() => baseStreamFn(model, context, { ...options, signal })),
          signal,
        );
        if (innerOrAborted === ABORTED) {
          finishAborted();
          return;
        }
        const inner = innerOrAborted;
        const iterator = inner[Symbol.asyncIterator]();
        while (true) {
          const next = await raceAbort(iterator.next(), signal);
          if (next === ABORTED) {
            finishAborted();
            return;
          }
          if (next.done) {
            const finalResult = await raceAbort(inner.result(), signal);
            if (finalResult === ABORTED) {
              finishAborted();
              return;
            }
            output.end(finalResult);
            return;
          }
          onProgress();
          const event: AssistantMessageEvent = next.value;
          if (event.type === "done" || event.type === "error") {
            const finalResult = await raceAbort(inner.result(), signal);
            if (finalResult === ABORTED) {
              finishAborted();
              return;
            }
            output.push(event);
            output.end(finalResult);
            return;
          }
          output.push(event);
        }
      } catch (error) {
        const reason = signal.aborted ? "aborted" : "error";
        const message = error instanceof Error ? error.message : String(error);
        const failed: AssistantMessage = {
          ...abortedAssistantMessage(model, message),
          stopReason: reason,
        };
        output.push({ type: "error", reason, error: failed });
        output.end(failed);
      }
    })();
    return output;
  };
}

export interface RunCompactWithTimeoutParams {
  preparation: CompactionPreparation;
  model: Model<any>;
  customInstructions?: string;
  signal: AbortSignal;
  streamFn?: StreamFn;
  apiKey?: string;
  headers?: Record<string, string>;
  retry?: RetryPolicy;
  idleTimeoutMs: number;
  totalTimeoutMs: number;
  /** 被替换区域的估算 token，用于摘要篇幅预算与小会话自适应上限。 */
  replacedEstimatedTokens?: number;
  /** 已知敏感值集合，用于摘要输入与输出两端脱敏。 */
  knownSecrets?: Iterable<string>;
  /** 用户时区，用于时间锚定日期。 */
  timezone?: string;
  /** 会话原始分支条目，用于摘要回读被瘦身工具输出原文与生成找回指针。 */
  branchEntries?: readonly SessionEntry[];
  /** 当前会话落盘目录，与 read_tool_output 共用同一套路径校验。 */
  spillDir?: string;
  /** 保留尾部消息，用于过滤已在尾部出现的工具调用 callId。 */
  keptMessages?: readonly AgentMessage[];
  /** 当前会话实际注册的找回工具（未注册的工具不写指向它们的话）。 */
  recoveryTools?: CompactionRecoveryTools;
  /** 可选：预先准备好的未采样摘要输入。 */
  preparedInput?: PreparedSummaryInput;
  /** 测试用：替换底层 compact 执行器。 */
  compactFn?: typeof compact;
}

export interface RunCompactWithTimeoutOutcome {
  result?: CompactionResult;
  timedOut?: "idle" | "total";
  abortedByCaller?: boolean;
  error?: Error;
}

/**
 * 带空闲超时与总时长上限执行压缩摘要（A41）：
 * 任一超时触发立即中止底层请求并返回超时结果，确保不会把半截或过期结果写入会话。
 */
export async function runCompactWithTimeout(
  params: RunCompactWithTimeoutParams,
): Promise<RunCompactWithTimeoutOutcome> {
  const {
    preparation,
    model,
    customInstructions,
    signal: parentSignal,
    streamFn,
    apiKey,
    headers,
    retry,
    idleTimeoutMs,
    totalTimeoutMs,
    replacedEstimatedTokens,
    knownSecrets,
    timezone,
    branchEntries,
    spillDir,
    keptMessages,
    recoveryTools,
    preparedInput,
    compactFn,
  } = params;

  if (parentSignal.aborted) return { abortedByCaller: true };

  const controller = new AbortController();
  let timedOut: "idle" | "total" | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let totalTimer: ReturnType<typeof setTimeout> | undefined;

  const onParentAbort = () => controller.abort(parentSignal.reason);
  parentSignal.addEventListener("abort", onParentAbort, { once: true });

  const clearTimers = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (totalTimer) clearTimeout(totalTimer);
    idleTimer = undefined;
    totalTimer = undefined;
  };

  const resetIdleTimer = () => {
    if (controller.signal.aborted) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (controller.signal.aborted) return;
      timedOut = "idle";
      controller.abort(new Error(`Compaction timed out after ${idleTimeoutMs}ms without progress`));
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };

  totalTimer = setTimeout(() => {
    if (controller.signal.aborted) return;
    timedOut = "total";
    controller.abort(new Error(`Compaction exceeded total timeout of ${totalTimeoutMs}ms`));
  }, totalTimeoutMs);
  totalTimer.unref?.();
  resetIdleTimer();

  const monitoredStreamFn = streamFn
    ? createProgressMonitoredStreamFn(streamFn, controller.signal, resetIdleTimer)
    : undefined;

  try {
    const runPromise = compactFn
      ? compactFn(
          preparation,
          model,
          apiKey,
          headers,
          customInstructions,
          controller.signal,
          undefined,
          monitoredStreamFn,
          undefined,
          retry,
          undefined,
          undefined,
        )
      : generateHobCompactionResult({
          preparation,
          model,
          customInstructions,
          signal: controller.signal,
          streamFn: monitoredStreamFn,
          retry,
          replacedEstimatedTokens,
          knownSecrets,
          timezone,
          branchEntries,
          spillDir,
          keptMessages,
          recoveryTools,
          preparedInput,
        });
    const settled = await raceAbort(runPromise, controller.signal);
    if (settled === ABORTED || controller.signal.aborted) {
      // 防止底层 promise 在被 race 放弃后变成未捕获 rejection
      void runPromise.catch(() => undefined);
      if (parentSignal.aborted) return { abortedByCaller: true };
      if (timedOut) {
        return {
          timedOut,
          error: new Error(
            timedOut === "idle"
              ? `Compaction timed out after ${idleTimeoutMs}ms without progress`
              : `Compaction exceeded total timeout of ${totalTimeoutMs}ms`,
          ),
        };
      }
      return { abortedByCaller: true };
    }
    return { result: settled };
  } catch (error) {
    if (parentSignal.aborted) return { abortedByCaller: true };
    if (timedOut) {
      return {
        timedOut,
        error: new Error(
          timedOut === "idle"
            ? `Compaction timed out after ${idleTimeoutMs}ms without progress`
            : `Compaction exceeded total timeout of ${totalTimeoutMs}ms`,
        ),
      };
    }
    return { error: error instanceof Error ? error : new Error(String(error)) };
  } finally {
    clearTimers();
    parentSignal.removeEventListener("abort", onParentAbort);
  }
}

export interface CompactionPreHookPayload {
  reason: CompactionReason;
  messagesToCompact: readonly AgentMessage[];
  previousSummary?: string;
  tokensBefore: number;
  signal: AbortSignal;
  knownSecrets?: readonly string[];
}

export interface CompactionExtensionDeps {
  guard: CompactionGuard;
  pruneController?: ContextPruneController;
  getStreamFn: () => StreamFn | undefined;
  getRetrySettings?: () => RetryPolicy | undefined;
  /** 收集当前服务商的已知敏感值，供摘要输入/输出脱敏、兜底摘要与压缩前记忆脱敏使用。 */
  getKnownSecrets?: (providerId: string) => Iterable<string>;
  /** 解析本次压缩使用的摘要模型（A21：「整理」upkeep 分类；未单独选则返回当前会话模型）。 */
  resolveSummaryModel?: (sessionModel: Model<any>) => Model<any> | undefined | Promise<Model<any> | undefined>;
  /** 读取用户时区（用于摘要时间锚定日期，A26）。 */
  getTimezone?: () => string | undefined;
  /** 当前会话落盘目录（用于摘要回读被瘦身/落盘的工具输出原文）。 */
  spillDir?: string;
  /** 返回当前会话已注册的工具名集合（用于按实际可用性决定是否写 search_history / read_tool_output 指引）。 */
  getAvailableTools?: () => ReadonlySet<string>;
  sessionManager?: SessionManager;
  refreshContext?: () => void;
  compactFn?: typeof compact;
  /** 返回 true 表示会话已关闭/销毁：压缩直接中止，不走兜底。 */
  isSessionClosed?: () => boolean;
  /** 压缩前回调（通知记忆插件把将被压掉的内容里值得记住的东西存下来）；报错不阻塞压缩。 */
  onBeforeCompact?: (payload: CompactionPreHookPayload) => void | Promise<void>;
}

/**
 * Hob 统一的压缩与瘦身扩展钩子：
 * 取代旧的 compactionThresholdGuardExtension，集中处理无 LLM 瘦身（turn_end / before_agent_start / session_compact）、
 * 门禁/断路器、尾部切点与未读工具轮、Hob 自建摘要（含整理模型回退）、超时控制、摘要失败确定性兜底、反缩水拒绝以及下一次真实输入 token 核验。
 */
export function createCompactionExtension(deps: CompactionExtensionDeps): ExtensionFactory {
  const {
    guard,
    pruneController,
    getStreamFn,
    getRetrySettings,
    getKnownSecrets,
    resolveSummaryModel,
    getTimezone,
    spillDir,
    getAvailableTools,
    sessionManager,
    refreshContext,
    compactFn,
    isSessionClosed,
    onBeforeCompact,
  } = deps;

  return (pi) => {
    pi.on("model_select", async (event) => {
      const key = modelKeyOf(event.model);
      guard.onModelChange(key);
      pruneController?.onModelChange(key);
    });

    pi.on("agent_settled", async () => {
      guard.onTurnSettled();
    });

    pi.on("message_end", async (event, ctx) => {
      if (event.message.role !== "assistant") return;
      guard.observeAssistantMessage(event.message, ctx.model, sessionManager);
      pruneController?.observeAssistantMessage(event.message);
    });

    // A08 冷缓存路径：会话闲置超过提示缓存 TTL 后再发消息时，在请求发给模型之前先持久化瘦身。
    pi.on("before_agent_start", async (_event, ctx) => {
      if (!pruneController || !sessionManager || !ctx.model) return;
      const projection = sessionManager.buildSessionProjection();
      const decision = pruneController.decide({
        projectedEntries: projection.entries,
        branchEntries: sessionManager.getBranch(),
        model: ctx.model,
        coldOnly: true,
      });
      if (!decision.shouldCommit || decision.plan.edits.length === 0) return;
      let applied = 0;
      for (const edit of decision.plan.edits) {
        try {
          sessionManager.appendContextEdit(edit.targetId, edit.replacement);
          applied += 1;
        } catch {
          // 目标条目不在当前分支时跳过
        }
      }
      if (applied > 0) {
        refreshContext?.();
        pruneController.recordCommitted(decision);
      }
    });

    // A08–A13 主动瘦身：每轮完成后、进入下轮多工具循环或 _checkCompaction 前落盘 context_edit，
    // 瘦身后若已降到阈值以下，pi 会直接跳过调模型的压缩。
    pi.on("turn_end", async (event, ctx) => {
      if (!pruneController || !sessionManager || !ctx.model) return;
      if (event.outcome !== "completed") return;
      const decision = pruneController.decide({
        projectedEntries: event.context.contextEntries,
        branchEntries: sessionManager.getBranch(),
        model: ctx.model,
      });
      if (!decision.shouldCommit || decision.plan.edits.length === 0) return;
      pruneController.recordCommitted(decision);
      return {
        entries: [...event.entries, ...decision.plan.edits],
      };
    });

    pi.on("session_compact", async (_event, ctx) => {
      if (!pruneController) return;
      pruneController.onCompactionCommitted();
      if (!sessionManager || !ctx.model || !pruneController.enabled) return;
      // A14：压缩提交后，对保留尾部中早于最近 N 个工具轮的旧大结果做一次降级，避免尾部臃肿。
      const projection = sessionManager.buildSessionProjection();
      const tailPlan = planContextPrune(
        projection.entries,
        { contextWindow: ctx.model.contextWindow, maxTokens: ctx.model.maxTokens },
        { ...pruneController.options, demoteStaleTailRounds: true },
      );
      if (tailPlan.edits.length === 0) return;
      let applied = 0;
      for (const edit of tailPlan.edits) {
        try {
          sessionManager.appendContextEdit(edit.targetId, edit.replacement);
          applied += 1;
        } catch {
          // 忽略不可编辑目标
        }
      }
      if (applied > 0) {
        refreshContext?.();
        pruneController.notePostCompactionPruned();
      }
    });

    pi.on("session_before_compact", async (event, ctx) => {
      guard.clearPendingFailure();
      if (isSessionClosed?.() || event.signal.aborted) {
        return { cancel: true };
      }
      const model = ctx.model;
      if (!model) return { cancel: true };

      const key = modelKeyOf(model);
      const gate = guard.checkGate(
        event.reason,
        key,
        event.branchEntries.length,
        event.preparation.tokensBefore,
      );
      if (!gate.allowed) {
        if (event.reason === "overflow" || gate.blockReason === "circuit_breaker") {
          guard.setPendingFailure(
            event.reason,
            `Auto-compaction paused (${gate.blockReason})`,
            "gate_blocked",
            gate.blockReason,
          );
        }
        return { cancel: true };
      }

      const hobPrep: HobCompactionPreparation | undefined = prepareHobCompaction(
        event.branchEntries,
        { contextWindow: model.contextWindow, maxTokens: model.maxTokens },
        guard.policyOptions,
        event.preparation.tokensBefore,
      );
      if (!hobPrep) {
        if (event.reason !== "manual") {
          guard.recordStructuralNoOp(event.branchEntries.length);
        }
        if (event.reason === "overflow") {
          guard.setPendingFailure("overflow", "Nothing compressible in current context", "structural_no_op");
        }
        return { cancel: true };
      }

      guard.recordAttemptStart(
        event.reason,
        hobPrep.totalProjectedEntries,
        hobPrep.preparation.tokensBefore,
      );

      const attemptStartedAt = Date.now();
      const recordId = createCompactionRecordId();
      const writeRecord = (
        partial: Omit<CompactionRecord, "id" | "at" | "reason" | "durationMs">,
      ) => {
        appendCompactionRecord(sessionManager?.getSessionFile(), {
          id: recordId,
          at: new Date().toISOString(),
          reason: event.reason,
          durationMs: Math.max(0, Date.now() - attemptStartedAt),
          ...partial,
        });
      };
      const knownSecrets = getKnownSecrets ? [...getKnownSecrets(model.provider)] : undefined;

      // 压缩前通知记忆插件：计入压缩总时限，单次上限约 2 秒；超时或报错都跳过，不阻塞压缩
      if (onBeforeCompact) {
        const remainingForHook = Math.max(0, guard.totalTimeoutMs - (Date.now() - attemptStartedAt));
        const hookBudgetMs = Math.min(guard.preCompactTimeoutMs, remainingForHook);
        if (hookBudgetMs > 0) {
          const messagesToCompact: AgentMessage[] = [
            ...hobPrep.preparation.messagesToSummarize,
            ...hobPrep.preparation.turnPrefixMessages,
          ];
          const hookController = new AbortController();
          const onParentAbort = () => hookController.abort();
          event.signal.addEventListener("abort", onParentAbort, { once: true });
          let hookTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              Promise.resolve()
                .then(() =>
                  onBeforeCompact({
                    reason: event.reason,
                    messagesToCompact,
                    ...(hobPrep.preparation.previousSummary
                      ? { previousSummary: hobPrep.preparation.previousSummary }
                      : {}),
                    tokensBefore: hobPrep.preparation.tokensBefore,
                    signal: hookController.signal,
                    ...(knownSecrets?.length ? { knownSecrets } : {}),
                  }),
                )
                .catch(() => undefined),
              new Promise<void>((resolve) => {
                hookTimer = setTimeout(() => {
                  hookController.abort();
                  resolve();
                }, hookBudgetMs);
                hookTimer.unref?.();
              }),
              new Promise<void>((resolve) => {
                if (event.signal.aborted) {
                  resolve();
                  return;
                }
                event.signal.addEventListener("abort", () => resolve(), { once: true });
              }),
            ]);
          } catch {
            // 忽略插件错误，继续执行压缩
          } finally {
            if (hookTimer) clearTimeout(hookTimer);
            event.signal.removeEventListener("abort", onParentAbort);
          }
        }
        if (isSessionClosed?.() || event.signal.aborted) {
          writeRecord({
            model: key || undefined,
            tokensBefore: hobPrep.preparation.tokensBefore,
            replacedTokens: hobPrep.replacedEstimatedTokens,
            summaryKind: "none",
            outcome: "aborted",
            failureKind: isSessionClosed?.() ? "session_closed" : "user_aborted",
            effective: "not_applicable",
          });
          return { cancel: true };
        }
      }

      // 先解析整理模型，再扣减总预算（resolveSummaryModel 的耗时同样计入总时限，不超出 totalTimeoutMs）
      let summaryModel = model;
      let resolveTimedOut = false;
      if (resolveSummaryModel) {
        const remainingForResolve = guard.totalTimeoutMs - (Date.now() - attemptStartedAt);
        if (remainingForResolve > 0) {
          let resolveTimer: ReturnType<typeof setTimeout> | undefined;
          let resolveAbortHandler: (() => void) | undefined;
          try {
            const picked = await Promise.race<Model<any> | undefined>([
              Promise.resolve()
                .then(() => resolveSummaryModel(model))
                .catch(() => undefined),
              new Promise<undefined>((resolve) => {
                resolveTimer = setTimeout(() => {
                  resolveTimedOut = true;
                  resolve(undefined);
                }, remainingForResolve);
                resolveTimer.unref?.();
              }),
              new Promise<undefined>((resolve) => {
                if (event.signal.aborted) {
                  resolve(undefined);
                  return;
                }
                resolveAbortHandler = () => resolve(undefined);
                event.signal.addEventListener("abort", resolveAbortHandler, { once: true });
              }),
            ]);
            if (picked) summaryModel = picked;
          } catch {
            summaryModel = model;
          } finally {
            if (resolveTimer) clearTimeout(resolveTimer);
            if (resolveAbortHandler) event.signal.removeEventListener("abort", resolveAbortHandler);
          }
        } else {
          resolveTimedOut = true;
        }
        if (isSessionClosed?.() || event.signal.aborted) {
          writeRecord({
            model: key || undefined,
            tokensBefore: hobPrep.preparation.tokensBefore,
            replacedTokens: hobPrep.replacedEstimatedTokens,
            summaryKind: "none",
            outcome: "aborted",
            failureKind: isSessionClosed?.() ? "session_closed" : "user_aborted",
            effective: "not_applicable",
          });
          return { cancel: true };
        }
      }

      const remainingTotalTimeoutMs = guard.totalTimeoutMs - (Date.now() - attemptStartedAt);
      if (resolveTimedOut || remainingTotalTimeoutMs <= 0) {
        guard.recordFailure(
          event.reason,
          key,
          `Compaction exceeded total timeout of ${guard.totalTimeoutMs}ms`,
          sessionManager,
          "timeout",
        );
        writeRecord({
          model: key || undefined,
          tokensBefore: hobPrep.preparation.tokensBefore,
          replacedTokens: hobPrep.replacedEstimatedTokens,
          summaryKind: "none",
          outcome: "failed",
          failureKind: "timeout",
          effective: "not_applicable",
        });
        return { cancel: true };
      }

      const secretSet = new Set<string>(knownSecrets ?? []);
      if (getKnownSecrets && summaryModel.provider !== model.provider) {
        for (const s of getKnownSecrets(summaryModel.provider)) {
          if (s) secretSet.add(s);
        }
      }
      const allKnownSecrets = secretSet.size > 0 ? [...secretSet] : undefined;
      const timezone = getTimezone?.();
      const streamFn = getStreamFn();
      const effectiveSpillDir = spillDir ?? pruneController?.options.spillDir;
      const availableTools = getAvailableTools?.();
      const recoveryTools: CompactionRecoveryTools | undefined = availableTools
        ? {
            searchHistory: availableTools.has("search_history"),
            readToolOutput: availableTools.has(READ_TOOL_OUTPUT_TOOL_NAME),
          }
        : undefined;
      const preparedInput = prepareSummaryInput({
        preparation: hobPrep.preparation,
        branchEntries: event.branchEntries,
        spillDir: effectiveSpillDir,
        knownSecrets: allKnownSecrets,
        timezone,
      });

      const runWithModel = (targetModel: Model<any>, remainingMs: number) =>
        runCompactWithTimeout({
          preparation: hobPrep.preparation,
          model: targetModel,
          customInstructions: event.customInstructions,
          signal: event.signal,
          streamFn,
          retry: getRetrySettings?.(),
          idleTimeoutMs: Math.min(guard.idleTimeoutMs, remainingMs),
          totalTimeoutMs: remainingMs,
          replacedEstimatedTokens: hobPrep.replacedEstimatedTokens,
          ...(allKnownSecrets ? { knownSecrets: allKnownSecrets } : {}),
          ...(timezone ? { timezone } : {}),
          branchEntries: event.branchEntries,
          spillDir: effectiveSpillDir,
          keptMessages: hobPrep.keptMessages,
          ...(recoveryTools ? { recoveryTools } : {}),
          preparedInput,
          compactFn,
        });

      const upkeepModelKey = modelKeyOf(summaryModel);
      const isDistinctUpkeep = upkeepModelKey !== key;

      let usedModel = summaryModel;
      let fallbackFromUpkeep = false;
      let modelSwitchReason: CompactionModelSwitchReason | undefined;

      // 整理模型有效窗口放不下未采样的本次摘要输入时，这一次直接改用当前会话模型，不靠采样丢内容
      if (isDistinctUpkeep) {
        const upkeepFit = checkSummaryInputFitsModel(
          summaryModel,
          preparedInput.unsampledInputTokens,
          preparedInput.previousSummaryTokens,
        );
        if (!upkeepFit.fits) {
          const sessionFit = checkSummaryInputFitsModel(
            model,
            preparedInput.unsampledInputTokens,
            preparedInput.previousSummaryTokens,
          );
          if (sessionFit.fits || sessionFit.availableTokens >= upkeepFit.availableTokens) {
            usedModel = model;
            fallbackFromUpkeep = true;
            modelSwitchReason = "upkeep_window_too_small";
          }
        }
      }

      let outcome = await runWithModel(usedModel, remainingTotalTimeoutMs);
      let decision = classifyCompactOutcome(outcome, event.signal, isSessionClosed, event.reason);

      // A21：单独选了整理模型且实际调用失败（非用户主动中止/会话关闭）时，退回当前会话模型重试一次
      const shouldRetryOnSessionModel =
        isDistinctUpkeep &&
        !fallbackFromUpkeep &&
        decision.action !== "ok" &&
        !(decision.action === "abort" && (decision.reason === "user_aborted" || decision.reason === "session_closed"));
      if (shouldRetryOnSessionModel && !event.signal.aborted && !isSessionClosed?.()) {
        const retryRemainingMs = guard.totalTimeoutMs - (Date.now() - attemptStartedAt);
        if (retryRemainingMs > 0) {
          usedModel = model;
          fallbackFromUpkeep = true;
          modelSwitchReason = "upkeep_failed";
          outcome = await runWithModel(model, retryRemainingMs);
          decision = classifyCompactOutcome(outcome, event.signal, isSessionClosed, event.reason);
        }
      }

      const usedModelKey = modelKeyOf(usedModel) || key;
      const switchRecordFields = modelSwitchReason
        ? {
            ...(upkeepModelKey ? { configuredModel: upkeepModelKey } : {}),
            modelSwitchReason,
          }
        : {};

      if (decision.action === "abort") {
        if (decision.reason === "timeout" || decision.reason === "provider_error") {
          guard.recordFailure(
            event.reason,
            key,
            decision.message || (decision.reason === "timeout" ? "Compaction timed out" : "Compaction failed"),
            sessionManager,
            decision.reason,
          );
          writeRecord({
            model: usedModelKey || undefined,
            ...switchRecordFields,
            tokensBefore: hobPrep.preparation.tokensBefore,
            replacedTokens: hobPrep.replacedEstimatedTokens,
            summaryKind: "none",
            outcome: "failed",
            failureKind: decision.reason,
            effective: "not_applicable",
          });
        } else {
          writeRecord({
            model: usedModelKey || undefined,
            ...switchRecordFields,
            tokensBefore: hobPrep.preparation.tokensBefore,
            replacedTokens: hobPrep.replacedEstimatedTokens,
            summaryKind: "none",
            outcome: "aborted",
            failureKind: decision.reason,
            effective: "not_applicable",
          });
        }
        return { cancel: true };
      }

      let finalResult: CompactionResult;
      let summaryKind: "model" | "fallback";
      let fallbackReason: CompactionRecord["failureKind"];
      if (decision.action === "fallback") {
        const fallback = buildFallbackCompactionResult(hobPrep.preparation, {
          reason: decision.reason,
          errorMessage: decision.message,
          replacedEstimatedTokens: hobPrep.replacedEstimatedTokens,
          reservedChars: COMPACTION_HANDOFF_OVERHEAD_CHARS,
          ...(allKnownSecrets ? { knownSecrets: allKnownSecrets } : {}),
        });
        const wrappedFallback = fallback ? wrapCompactionHandoff(fallback.summary, recoveryTools) : "";
        if (!fallback || !wrappedFallback || guard.isAntiGrowthViolation(wrappedFallback, hobPrep.replacedEstimatedTokens)) {
          guard.recordFailure(
            event.reason,
            key,
            "Fallback summary could not shrink context",
            sessionManager,
            "fallback_failed",
          );
          writeRecord({
            model: usedModelKey || undefined,
            ...switchRecordFields,
            tokensBefore: hobPrep.preparation.tokensBefore,
            replacedTokens: hobPrep.replacedEstimatedTokens,
            summaryKind: "fallback",
            outcome: "failed",
            failureKind: "fallback_failed",
            effective: "not_applicable",
          });
          return { cancel: true };
        }
        finalResult = { ...fallback, summary: wrappedFallback };
        summaryKind = "fallback";
        fallbackReason = decision.reason;
      } else {
        const wrappedModelSummary = wrapCompactionHandoff(decision.result.summary, recoveryTools);
        if (!wrappedModelSummary || guard.isAntiGrowthViolation(wrappedModelSummary, hobPrep.replacedEstimatedTokens)) {
          guard.recordIneffective(key, sessionManager);
          guard.setPendingFailure(
            event.reason,
            "Compaction summary was not smaller than replaced context",
            "anti_growth",
          );
          writeRecord({
            model: usedModelKey || undefined,
            ...switchRecordFields,
            tokensBefore: hobPrep.preparation.tokensBefore,
            replacedTokens: hobPrep.replacedEstimatedTokens,
            summaryTokens: estimateSummaryTokens(wrappedModelSummary || decision.result.summary),
            summaryKind: "model",
            outcome: "failed",
            failureKind: "anti_growth",
            effective: "ineffective",
          });
          return { cancel: true };
        }
        finalResult = tagModelCompactionResult(
          { ...decision.result, summary: wrappedModelSummary },
          {
            ...(usedModelKey ? { summaryModel: usedModelKey } : {}),
            ...(fallbackFromUpkeep ? { fallbackFromUpkeep: true } : {}),
            ...(modelSwitchReason ? { switchReason: modelSwitchReason } : {}),
          },
        );
        summaryKind = "model";
      }

      const postSummaryTokens = estimateSummaryTokens(finalResult.summary);
      const keptEstimatedTokens = Math.max(
        0,
        hobPrep.preparation.tokensBefore - hobPrep.replacedEstimatedTokens,
      );
      const tokensAfter = keptEstimatedTokens + postSummaryTokens;
      guard.recordCompactionCommitted(
        key,
        hobPrep.resolved.thresholdTokens,
        hobPrep.keptEntryCount + 1,
        tokensAfter,
        recordId,
      );
      writeRecord({
        model: usedModelKey || undefined,
        ...switchRecordFields,
        tokensBefore: hobPrep.preparation.tokensBefore,
        tokensAfter,
        replacedTokens: hobPrep.replacedEstimatedTokens,
        summaryTokens: postSummaryTokens,
        summaryKind,
        outcome: summaryKind === "fallback" ? "fallback" : "committed",
        ...(fallbackReason ? { failureKind: fallbackReason } : {}),
        effective: "pending",
      });

      return { compaction: finalResult };
    });

    // 若外部扩展或其他路径发出了失败事件，同样并入同一套断路器
    pi.on("session_compact_failed", async (event, ctx) => {
      if (event.aborted) return;
      if (event.reason === "threshold") {
        guard.recordFailure(
          event.reason,
          modelKeyOf(ctx.model),
          event.errorMessage ?? "Compaction failed",
          sessionManager,
        );
      }
    });
  };
}
