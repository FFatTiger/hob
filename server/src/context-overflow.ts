import { normalizeContext } from "@earendil-works/pi-ai";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import type { Api, AssistantMessage, Context, Model } from "@earendil-works/pi-ai";

/** 与 pi.ts 脱敏边界保留的标准上下文溢出文案一致，可被 pi-ai 的 isContextOverflow() 识别。 */
export const CONTEXT_OVERFLOW_ERROR = "Your input exceeds the context window of this model.";

/**
 * 这次请求是否会被 pi-ai 的 clampMaxTokensToContext() 静默压成只留 1 个输出 token。
 * 模型配置的上下文窗口小于实际会话时，压到 1 会让模型只回一个空 token 且 stopReason=length，
 * 这里提前识别，改成明确的上下文溢出错误，交给上层触发 overflow 压缩。
 */
export function wouldClampToTinyOutput(
  model: Model<Api>,
  context: Context,
  maxTokens?: number,
): boolean {
  if (!(model.contextWindow > 0)) return false;
  const requested = maxTokens ?? model.maxTokens;
  // 明确只要 1 个 token 的调用（如缓存预热）不算溢出。
  if (!(requested > 1)) return false;
  return clampMaxTokensToContext(model, normalizeContext(context), requested) <= 1;
}

/**
 * 供应商返回 length 但只产出 0~1 个 token，且输入已几乎占满上下文窗口：
 * 这是被超窗截断的溢出，而不是正常回复（pi-ai 目前只认 output === 0）。
 */
export function isTinyLengthOverflow(
  message: Pick<AssistantMessage, "stopReason" | "usage">,
  contextWindow: number,
): boolean {
  if (!(contextWindow > 0) || message.stopReason !== "length") return false;
  const output = message.usage?.output ?? 0;
  if (output > 1) return false;
  const inputTokens = (message.usage?.input ?? 0) + (message.usage?.cacheRead ?? 0);
  return inputTokens >= contextWindow * 0.99;
}
