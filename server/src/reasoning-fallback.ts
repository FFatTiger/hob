import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Context,
  type Model,
  type ProviderResponse,
} from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

type StreamSimpleFn = ModelRuntime["streamSimple"];
type StreamSimpleOptions = Parameters<StreamSimpleFn>[2];

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const CONTEXT_OVERFLOW_RE = /\b(?:context_length_exceeded|context[\s_-]*length|maximum\s+context|too\s+many\s+tokens|input\s+is\s+too\s+long)\b/i;

const REASONING_PARAM_RE =
  /"param"\s*:\s*"(?:reasoning(?:\.effort)?|reasoning_effort|thinking(?:\.(?:type|budget_tokens))?|thinking_?budget|thinking_?level|enable_thinking)"/i;

const REASONING_EFFORT_RE = /\breasoning[\s._-]*effort\b/i;
const REJECTION_PHRASE_RE =
  /\b(?:does\s+not\s+support|doesn'?t\s+support|not\s+support(?:ed)?|unsupported|invalid(?!_request_error)|unrecognized|unknown\s+param(?:eter)?|not\s+allowed|must\s+be|allowed\s+values|supported\s+values|expected\s+one\s+of|bad\s+value|illegal\s+value)\b/i;

const UNKNOWN_REASONING_PARAM_RE =
  /(?:unknown|unrecognized|unsupported|invalid(?!_request_error))\s+(?:parameter|field|argument|option|value)[^.\n]{0,40}\b(?:reasoning(?:\.effort)?|reasoning_effort|thinking(?:\.type)?|thinking_?budget|thinking_?level|enable_thinking)\b/i;

const REASONING_REJECTED_PREDICATE_RE =
  /\b(?:reasoning(?:\.effort)?|reasoning_effort|thinking(?:\.type)?|thinking_?budget|thinking_?level|enable_thinking)\b[^.\n]{0,60}\b(?:is\s+not\s+support(?:ed)?|not\s+support(?:ed)?|unsupported|cannot\s+be\s+disabled|can'?t\s+be\s+disabled|is\s+invalid|not\s+allowed|must\s+be\s+(?:greater|positive|enabled|at\s+least|one\s+of))\b/i;

const DOES_NOT_SUPPORT_REASONING_RE =
  /\b(?:does\s+not\s+support|doesn'?t\s+support)\b[^.\n]{0,60}\b(?:reasoning(?:\.effort)?|reasoning_effort|thinking(?:\s+disabled|\s+mode\s+disabled|[\s._-]*budget|[\s._-]*level)?|disabling\s+thinking|turning\s+off\s+(?:thinking|reasoning))\b/i;

const TOP_LEVEL_REASONING_KEYS = [
  "reasoning",
  "reasoning_effort",
  "thinking",
  "enable_thinking",
  "thinking_budget",
  "thinking_token_budget",
] as const;

/** 判断模型报错是不是「400 且拒绝了 reasoning effort / 关闭思考参数」。 */
export function isReasoningEffortRejectedError(errorMessage: string | undefined, status?: number): boolean {
  if (!errorMessage) return false;
  if (status !== undefined && status !== 200 && status !== 400) return false;
  if (status !== 400 && !/\b400\b/.test(errorMessage)) return false;
  if (CONTEXT_OVERFLOW_RE.test(errorMessage)) return false;
  if (REASONING_PARAM_RE.test(errorMessage)) return true;
  if (REASONING_EFFORT_RE.test(errorMessage) && REJECTION_PHRASE_RE.test(errorMessage)) return true;
  if (UNKNOWN_REASONING_PARAM_RE.test(errorMessage)) return true;
  if (REASONING_REJECTED_PREDICATE_RE.test(errorMessage)) return true;
  if (DOES_NOT_SUPPORT_REASONING_RE.test(errorMessage)) return true;
  return false;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 兜底剥掉请求体里的 reasoning / thinking 字段，覆盖 thinkingLevelMap.off = null 未覆盖的协议分支。 */
function stripPayloadReasoning(payload: unknown): unknown {
  if (!isPlainObject(payload)) return payload;
  let changed = false;
  const copy: Record<string, unknown> = { ...payload };
  for (const key of TOP_LEVEL_REASONING_KEYS) {
    if (key in copy) {
      delete copy[key];
      changed = true;
    }
  }
  if (isPlainObject(copy.config) && "thinkingConfig" in copy.config) {
    const nextConfig = { ...copy.config };
    delete nextConfig.thinkingConfig;
    copy.config = nextConfig;
    changed = true;
  }
  if (isPlainObject(copy.chat_template_kwargs) && "enable_thinking" in copy.chat_template_kwargs) {
    const nextKwargs = { ...copy.chat_template_kwargs };
    delete nextKwargs.enable_thinking;
    copy.chat_template_kwargs = nextKwargs;
    changed = true;
  }
  return changed ? copy : payload;
}

function isOffThinkingRequest(options: StreamSimpleOptions): boolean {
  const reasoning = (options as { reasoning?: string } | undefined)?.reasoning;
  return !reasoning || reasoning === "off";
}

function offRejectionKey(model: Model<Api>): string {
  const off = model.thinkingLevelMap?.off;
  return `${model.provider}/${model.id}\0${model.api}\0${model.baseUrl ?? ""}\0${off === undefined ? "" : String(off)}`;
}

/** 生成不带 reasoning 参数的模型与请求选项：同时设 off: null 与 reasoning: undefined，避免 clampThinkingLevel 升档。 */
function withoutReasoningEffort(
  model: Model<Api>,
  options: StreamSimpleOptions,
): { model: Model<Api>; options: StreamSimpleOptions } {
  const nextModel: Model<Api> = {
    ...model,
    thinkingLevelMap: { ...(model.thinkingLevelMap ?? {}), off: null },
  };
  const origOnPayload = options?.onPayload;
  const nextOptions: StreamSimpleOptions = {
    ...(options ?? {}),
    reasoning: undefined,
    onPayload: async (payload, payloadModel) => {
      const transformed = await origOnPayload?.(payload, payloadModel);
      return stripPayloadReasoning(transformed === undefined ? payload : transformed);
    },
  };
  return { model: nextModel, options: nextOptions };
}

function fallbackErrorMessage(model: Model<Api>, reason: "error" | "aborted", errorMessage: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { ...ZERO_USAGE, cost: { ...ZERO_USAGE.cost } },
    stopReason: reason,
    errorMessage,
    timestamp: Date.now(),
  };
}

/**
 * 包住 ModelRuntime.streamSimple：
 * 推理模型返回 400 且拒绝 reasoning effort / 关闭思考参数时，去掉 reasoning 重试一次；
 * 若原请求是关闭思考档，则在进程内记住该模型，之后关闭思考时直接省略 reasoning 参数。
 */
export function wrapReasoningFallback(baseStreamSimple: StreamSimpleFn): StreamSimpleFn {
  const rejectedOffModels = new Set<string>();

  return (model: Model<Api>, context: Context, options?: StreamSimpleOptions): AssistantMessageEventStream => {
    if (!model.reasoning || (model.api as string) === "virtual") {
      return baseStreamSimple(model, context, options);
    }

    const isOff = isOffThinkingRequest(options);
    const key = offRejectionKey(model);
    if (isOff && rejectedOffModels.has(key)) {
      const stripped = withoutReasoningEffort(model, options);
      return baseStreamSimple(stripped.model, context, stripped.options);
    }

    const output = createAssistantMessageEventStream();
    void (async () => {
      let responseStatus: number | undefined;
      let deferredResponse: [ProviderResponse, Model<Api>] | undefined;
      let responseForwarded = false;
      const flushResponse = async () => {
        if (responseForwarded || !deferredResponse) return;
        responseForwarded = true;
        await options?.onResponse?.(deferredResponse[0], deferredResponse[1]);
      };

      const attempt1Options: StreamSimpleOptions = {
        ...(options ?? {}),
        onResponse: async (res, resModel) => {
          responseStatus = res.status;
          deferredResponse = [res, resModel];
        },
      };

      let shouldRetry = false;
      let emitted = false;
      const buffered: AssistantMessageEvent[] = [];

      const flushBuffered = async () => {
        await flushResponse();
        if (!emitted) {
          emitted = true;
          for (const item of buffered) output.push(item);
          buffered.length = 0;
        }
      };

      try {
        const firstStream = baseStreamSimple(model, context, attempt1Options);
        for await (const event of firstStream) {
          if (event.type === "start" && !emitted) {
            buffered.push(event);
            continue;
          }
          if (event.type === "error") {
            if (
              !emitted &&
              event.reason === "error" &&
              !options?.signal?.aborted &&
              isReasoningEffortRejectedError(event.error.errorMessage, responseStatus)
            ) {
              shouldRetry = true;
              break;
            }
            const result = await firstStream.result();
            await flushBuffered();
            output.push(event);
            output.end(result);
            return;
          }
          if (event.type === "done") {
            const result = await firstStream.result();
            await flushBuffered();
            output.push(event);
            output.end(result);
            return;
          }
          await flushBuffered();
          output.push(event);
        }

        if (!shouldRetry) {
          const result = await firstStream.result();
          if (
            !emitted &&
            result.stopReason === "error" &&
            !options?.signal?.aborted &&
            isReasoningEffortRejectedError(result.errorMessage, responseStatus)
          ) {
            shouldRetry = true;
          } else {
            await flushBuffered();
            output.end(result);
            return;
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!emitted && !options?.signal?.aborted && isReasoningEffortRejectedError(message, responseStatus)) {
          shouldRetry = true;
        } else {
          await flushBuffered();
          const failed = fallbackErrorMessage(model, options?.signal?.aborted ? "aborted" : "error", message);
          output.push({ type: "error", reason: failed.stopReason as "error" | "aborted", error: failed });
          output.end(failed);
          return;
        }
      }

      if (shouldRetry) {
        if (isOff) rejectedOffModels.add(key);
        const stripped = withoutReasoningEffort(model, options);
        try {
          const retryStream = baseStreamSimple(stripped.model, context, stripped.options);
          for await (const event of retryStream) {
            output.push(event);
          }
          const result = await retryStream.result();
          output.end(result);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const failed = fallbackErrorMessage(model, options?.signal?.aborted ? "aborted" : "error", message);
          output.push({ type: "error", reason: failed.stopReason as "error" | "aborted", error: failed });
          output.end(failed);
        }
      }
    })();
    return output;
  };
}
