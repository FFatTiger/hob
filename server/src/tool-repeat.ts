import { validateToolArguments } from "@earendil-works/pi-ai";
import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";

/** 同一组合（工具名 + 清理后的参数）本轮最多执行这么多次；从第 limit+1 次起不再执行，直接把上次报错还给模型。 */
export const REPEAT_FAILURE_LIMIT = 3;

/**
 * 本轮失败记录：key = 工具名 + 清理后的参数（stripEmptyToolArgs 之后，键序无关），
 * value = 失败次数与上次报错原文。每轮开始（agent_start）时清空，从零计起。
 */
export type RepeatFailureLog = Map<string, { count: number; lastError: string }>;

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function failureKey(name: string, args: unknown): string {
  return `${name}\n${stableStringify(args)}`;
}

function resultText(result: AgentToolResult<any>): string {
  const text = (result.content ?? [])
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")
    .trim();
  return text || "（没有报错文本）";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function blockedMessage(entry: { count: number; lastError: string }): string {
  return `这个调用（同样的参数）本轮已经失败 ${entry.count} 次，报错是：${entry.lastError}。原样再试还会失败：照报错改参数、换个做法，或者把做不下去的情况告诉用户。`;
}

/**
 * 给工具包一层：同一个调用（同样的参数）本轮失败到 REPEAT_FAILURE_LIMIT 次后不再执行，
 * 直接返回上次报错，告诉模型原样再试还会失败。参数有一处不同就算另一个调用，照常执行；
 * 成功一次后该组合从零计起。
 *
 * 校验失败到不了 execute，所以在 prepareArguments 里先跑一遍引擎的同一校验：
 * 校验失败时先记进同一份失败记录再把原错抛出去（引擎照旧生成同样的报错结果），
 * 已拦下的组合在这里直接抛出拦截信息。
 */
export function repeatFailureGuard(tools: ToolDefinition<any, any>[], log: RepeatFailureLog): ToolDefinition<any, any>[] {
  return tools.map((tool) => {
    const prevPrepare = tool.prepareArguments;
    const prepareArguments = (args: unknown) => {
      const prepared = prevPrepare ? prevPrepare(args) : args;
      const key = failureKey(tool.name, prepared);
      const entry = log.get(key);
      if (entry && entry.count >= REPEAT_FAILURE_LIMIT) {
        throw new Error(blockedMessage(entry));
      }
      try {
        validateToolArguments(tool as never, {
          type: "toolCall", id: "repeat-guard", name: tool.name,
          arguments: structuredClone(prepared) as never,
        });
      } catch (error) {
        const previous = log.get(key);
        log.set(key, { count: (previous?.count ?? 0) + 1, lastError: errorMessage(error) });
        throw error;
      }
      return prepared;
    };
    return {
      ...tool,
      prepareArguments,
      execute: async (id, args, signal, onUpdate, context) => {
        const key = failureKey(tool.name, args);
        const entry = log.get(key);
        if (entry && entry.count >= REPEAT_FAILURE_LIMIT) {
          return {
            content: [{ type: "text" as const, text: blockedMessage(entry) }],
            details: undefined,
            isError: true,
          };
        }
        try {
          const result = await tool.execute(id, args, signal, onUpdate, context);
          if (result?.isError) {
            const previous = log.get(key);
            log.set(key, { count: (previous?.count ?? 0) + 1, lastError: resultText(result) });
          } else {
            log.delete(key);
          }
          return result;
        } catch (error) {
          const previous = log.get(key);
          log.set(key, { count: (previous?.count ?? 0) + 1, lastError: errorMessage(error) });
          throw error;
        }
      },
    };
  });
}