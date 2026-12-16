import { t } from "../../../shared/i18n.ts";
import { briefModelError } from "../text.ts";
import type { CompactionFailureInfo, CompactionReason } from "./guard.ts";

/** 状态行显示的整理中提示（不写入对话时间线，A51）。 */
export function compactionStartActivityLabel(): string {
  return t("正在整理对话…");
}

/** 把压缩内部失败原因翻成用户能看懂的简短中文/英文说明。 */
export function briefCompactionError(raw: string | undefined): string {
  const text = (raw ?? "").trim();
  if (!text) return t("未知原因");
  if (/nothing compressible/i.test(text)) {
    return t("当前内容无法再压缩");
  }
  if (/auto-compaction paused|circuit_breaker/i.test(text)) {
    return t("自动整理已暂停");
  }
  if (/timed out|total timeout/i.test(text)) {
    return t("整理超时");
  }
  if (/not smaller|shrink context|anti_growth/i.test(text)) {
    return t("整理后未能缩减内容");
  }
  return briefModelError(text);
}

export type CompactionNoticeInput =
  | {
      outcome: "success";
      mode: "model" | "fallback";
      reason?: CompactionReason;
      /** 是否为后台闲置自动整理。 */
      isIdle?: boolean;
      /** 当前回合是否为定时任务（routine）触发。 */
      isRoutineTurn?: boolean;
    }
  | {
      outcome: "failure";
      reason?: CompactionReason;
      /** 扩展侧记录的结构化失败信息（如有）。 */
      failure?: CompactionFailureInfo;
      /** 未被扩展消费的原始错误文本（如外部报错）。 */
      rawError?: string;
      /** 本轮是否为定时任务触发。 */
      isRoutineTurn?: boolean;
      /** 是否为主动取消（用户点停止 / 会话关闭）。 */
      abortedByUser?: boolean;
      /** 同一断路器冷却窗口是否已经提示过。 */
      breakerAlreadyNotified?: boolean;
    };

/**
 * 判断一次压缩结束时是否应在对话时间线留一行提示，并返回对应文案（A51）：
 * - routine（常规阈值整理、闲置整理、定时任务回合）的模型摘要成功不刷屏，返回 undefined；
 * - 兜底摘要（fallback）一律留一行说明，提醒以当前文件和状态为准；
 * - 非主动取消的失败（超时、反缩水、兜底失败、断路器首次告警）一律留一行说明；
 * - overflow 失败由 reportTurnFailure（#78 统一提示）承接，此处返回 undefined 避免重复刷两条。
 */
export function decideCompactionNotice(input: CompactionNoticeInput): string | undefined {
  if (input.outcome === "success") {
    if (input.mode === "fallback") {
      return t("摘要生成未成功，已改用简版摘要整理较早的对话，细节请以当前文件和实际状态为准。");
    }
    // routine 的成功压缩不刷屏：仅在状态行显示「正在整理对话…」
    const isRoutine =
      Boolean(input.isIdle) ||
      Boolean(input.isRoutineTurn) ||
      input.reason === "threshold" ||
      input.reason === undefined;
    if (isRoutine) return undefined;

    if (input.reason === "overflow") {
      return t("对话已达到上下文上限，已自动整理较早内容并继续。");
    }
    return t("已整理较早的对话内容。");
  }

  // 失败分支
  if (input.abortedByUser) return undefined;
  // overflow 失败由 router.reportTurnFailure 统一给出上下文上限提示，避免重复
  if (input.reason === "overflow") return undefined;

  const kind = input.failure?.kind;
  const blockReason = input.failure?.blockReason;

  // 静默门禁与结构性无操作不打扰用户
  if (kind === "user_aborted" || kind === "session_closed" || kind === "structural_no_op") {
    return undefined;
  }
  if (kind === "gate_blocked") {
    if (blockReason === "circuit_breaker" && !input.breakerAlreadyNotified) {
      return t("对话内容仍然较长，自动整理已暂时暂停，原对话内容已保留。可更换上下文更大的模型，或创建新话题继续。");
    }
    return undefined;
  }

  const raw = input.failure?.message ?? input.rawError;
  if (!raw) return undefined;

  return t("自动整理对话未能完成（{error}），原对话内容已保留。可更换上下文更大的模型，或创建新话题继续。", {
    error: briefCompactionError(raw),
  });
}
