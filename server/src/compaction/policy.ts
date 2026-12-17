import type { SettingsManager } from "@earendil-works/pi-coding-agent";
import type { CompactionMode } from "../../../shared/types.ts";

/**
 * 触发与尾部预算常数。
 *
 * 面向 Hob 用户的模型分布：
 * - 小窗口模型（8K–64K，本地模型或老接口）：提高有效窗口比例至 0.75，并用 64K 下限 + 85% 封顶避免几轮就触发，同时留出 15% 安全余量。
 * - 主流中窗口模型（128K–400K，GPT-4o / DeepSeek / Claude 200K / GPT-5）：同样采用有效输入窗口的 0.75，
 *   先扣掉模型最大输出上限（如 200K/64K 的有效输入窗口为 136K，触发线约 102K；128K/16K 触发线约 83.7K）。
 * - 大窗口模型（>= 512K，如 Gemini 1M / Claude 1M / Qwen 1M）：采用有效输入窗口的 0.50（1M/64K 触发线约 467K），
 *   避免拖到接近 1M 才压导致长上下文召回退化、每轮费用线性膨胀与突发大输出直接超窗。
 * - 尾部保留（lean）：按窗口 2.5% 缩放并夹在 [10K, 25K]，再受「不超过窗口 20%」和「不超过触发线 50%」约束，
 *   避免小窗口上保留区比窗口还大、大窗口上留得过少；软上限允许放宽到 1.5 倍（仍不超窗口 20%）以保留整条消息。
 */
export const DEFAULT_THRESHOLD_RATIO = 0.5;
export const SMALL_WINDOW_BOUNDARY = 512_000;
export const SMALL_WINDOW_MIN_RATIO = 0.75;
export const MIN_CONTEXT_FLOOR = 64_000;
export const MAX_TRIGGER_RATIO = 0.85;

export const TAIL_WINDOW_RATIO = 0.025;
export const TAIL_MIN_TOKENS = 10_000;
export const TAIL_MAX_TOKENS = 25_000;
export const TAIL_MAX_CONTEXT_FRACTION = 0.2;
export const TAIL_MAX_THRESHOLD_FRACTION = 0.5;
export const TAIL_SOFT_CEILING_MULTIPLIER = 1.5;
export const DEFAULT_MIN_TAIL_USER_MESSAGES = 1;

/**
 * 压缩期间无流式进展时的空闲超时（毫秒）。不设总时长上限：慢模型只要还在出字就让它写完
 * （输出长度有请求自身的上限兜底），长时间没有任何输出时由这条空闲超时取消。
 */
export const DEFAULT_COMPACTION_IDLE_TIMEOUT_MS = 120_000;

const MIN_SUMMARY_TOKENS = 2_000;

export interface CompactionModelLimits {
  contextWindow: number;
  maxTokens?: number;
}

export interface CompactionPolicyOptions {
  /** 大窗口（>= 512K）下默认触发比例（默认 0.50）；小窗口（< 512K）不低于 0.75。 */
  thresholdRatio?: number;
  /** 可选的绝对 token 触发上限（A02），生效值取 min(比例阈值, 上限)。 */
  thresholdTokensCap?: number;
  /** 尾部至少保留的真实用户消息条数（默认 1）。 */
  minTailUserMessages?: number;
}

export interface ResolvedCompactionPolicy {
  effectiveWindow: number;
  thresholdTokens: number;
  reserveTokens: number;
  tailBudget: number;
  tailSoftCeiling: number;
  minTailUserMessages: number;
}

/** 有效输入窗口 = 上下文窗口 − 这次请求的输出上限（maxTokens 不合法或 >= 窗口时按整窗口算）。 */
export function computeEffectiveInputWindow(limits: CompactionModelLimits): number {
  const { contextWindow, maxTokens } = limits;
  if (!(contextWindow > 0) || !Number.isFinite(contextWindow)) return 0;
  if (typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0 && maxTokens < contextWindow) {
    return Math.floor(contextWindow - maxTokens);
  }
  return Math.floor(contextWindow);
}

/** 计算自动压缩触发阈值（A01 + A02）。 */
export function computeCompactionThreshold(
  limits: CompactionModelLimits,
  options?: CompactionPolicyOptions,
): number {
  const effectiveWindow = computeEffectiveInputWindow(limits);
  if (effectiveWindow <= 0) return 0;

  const configuredRatio =
    typeof options?.thresholdRatio === "number" && Number.isFinite(options.thresholdRatio) && options.thresholdRatio > 0
      ? options.thresholdRatio
      : DEFAULT_THRESHOLD_RATIO;
  const effectiveRatio =
    limits.contextWindow < SMALL_WINDOW_BOUNDARY
      ? Math.max(configuredRatio, SMALL_WINDOW_MIN_RATIO)
      : configuredRatio;

  const pctValue = Math.floor(effectiveWindow * effectiveRatio);
  const triggerCap = Math.max(1, Math.floor(effectiveWindow * MAX_TRIGGER_RATIO));

  let threshold = Math.max(pctValue, MIN_CONTEXT_FLOOR);
  if (threshold > pctValue && threshold > triggerCap) {
    threshold = triggerCap;
  }
  if (threshold >= effectiveWindow) {
    threshold = triggerCap;
  }

  if (
    typeof options?.thresholdTokensCap === "number" &&
    Number.isFinite(options.thresholdTokensCap) &&
    options.thresholdTokensCap > 0
  ) {
    const clampedCap = Math.min(Math.floor(options.thresholdTokensCap), triggerCap);
    threshold = Math.min(threshold, clampedCap);
  }

  return Math.max(1, threshold);
}

/** 计算压缩后原样保留的尾部 token 预算（A04 lean 模式）。 */
export function computeTailBudget(contextWindow: number, thresholdTokens: number): number {
  if (!(contextWindow > 0) || !Number.isFinite(contextWindow)) return 0;
  let windowTerm = Math.min(TAIL_MAX_TOKENS, Math.floor(contextWindow * TAIL_WINDOW_RATIO));
  let floor = TAIL_MIN_TOKENS;
  if (thresholdTokens > 0) {
    const share = Math.floor(thresholdTokens * TAIL_MAX_THRESHOLD_FRACTION);
    floor = Math.min(floor, share);
    if (thresholdTokens > MIN_SUMMARY_TOKENS) {
      windowTerm = Math.min(windowTerm, share);
    }
  }
  const raw = Math.max(floor, windowTerm);
  const maxByContext = Math.floor(contextWindow * TAIL_MAX_CONTEXT_FRACTION);
  return Math.max(1, Math.min(raw, maxByContext));
}

/** 计算尾部软上限（A05）：允许超出预算 1.5 倍以保留整条消息，但不超过窗口 20%。 */
export function computeTailSoftCeiling(tailBudget: number, contextWindow: number): number {
  if (tailBudget <= 0 || !(contextWindow > 0)) return Math.max(0, tailBudget);
  const maxByContext = Math.floor(contextWindow * TAIL_MAX_CONTEXT_FRACTION);
  const expanded = Math.floor(tailBudget * TAIL_SOFT_CEILING_MULTIPLIER);
  return Math.max(tailBudget, Math.min(expanded, maxByContext));
}

/** 一次算出模型对应的触发点、pi 的 reserveTokens、尾部预算与软上限。 */
export function computeCompactionSettings(
  limits: CompactionModelLimits,
  options?: CompactionPolicyOptions,
): ResolvedCompactionPolicy {
  const effectiveWindow = computeEffectiveInputWindow(limits);
  const thresholdTokens = computeCompactionThreshold(limits, options);
  const reserveTokens = Math.max(0, Math.floor(limits.contextWindow) - thresholdTokens);
  const tailBudget = computeTailBudget(limits.contextWindow, thresholdTokens);
  const tailSoftCeiling = computeTailSoftCeiling(tailBudget, limits.contextWindow);
  const minTailUserMessages =
    typeof options?.minTailUserMessages === "number" && Number.isFinite(options.minTailUserMessages) && options.minTailUserMessages >= 1
      ? Math.floor(options.minTailUserMessages)
      : DEFAULT_MIN_TAIL_USER_MESSAGES;
  return {
    effectiveWindow,
    thresholdTokens,
    reserveTokens,
    tailBudget,
    tailSoftCeiling,
    minTailUserMessages,
  };
}

/** 统一判断上下文 token 是否达到触发压缩的门槛（供实时对话与空闲整理共用）。 */
export function shouldTriggerCompaction(
  contextTokens: number,
  limits: CompactionModelLimits,
  options?: CompactionPolicyOptions,
): boolean {
  const threshold = computeCompactionThreshold(limits, options);
  return threshold > 0 && contextTokens > threshold;
}

/**
 * 把 Hob 的按比例触发与尾部缩放策略接入 pi 的内存 SettingsManager。
 * 每次 pi 按当前模型询问 `getCompactionSettings(model)` 时实时计算，切换模型自动重新推导。
 * getMode 每次询问时现读当前压缩方式：基础压缩时原样返回 pi 自己的默认设置（窗口 − 16K 触发、
 * 保留尾部 2 万 token），不套 Hob 的策略，切换对已打开的会话立即生效。
 */
export function applyCompactionPolicyToSettings(
  settingsManager: SettingsManager,
  options?: CompactionPolicyOptions,
  getMode?: () => CompactionMode,
): void {
  const baseGetCompactionSettings = settingsManager.getCompactionSettings.bind(settingsManager);
  settingsManager.getCompactionSettings = (model) => {
    const base = baseGetCompactionSettings(model);
    if (!base.enabled) return base;
    if (getMode?.() === "basic") return base;
    const limits = model as Partial<CompactionModelLimits> | undefined;
    if (!limits || typeof limits.contextWindow !== "number" || !(limits.contextWindow > 0)) {
      return base;
    }
    const resolved = computeCompactionSettings(
      { contextWindow: limits.contextWindow, maxTokens: limits.maxTokens },
      options,
    );
    return {
      enabled: base.enabled,
      reserveTokens: resolved.reserveTokens,
      keepRecentTokens: resolved.tailBudget,
    };
  };
}
