import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { REPEAT_FAILURE_LIMIT, repeatFailureGuard, type RepeatFailureLog } from "../src/tool-repeat.ts";

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("\n");
}

const runExecute = (tool: any, id: string, args: Record<string, unknown>) =>
  tool.execute(id, args, undefined, undefined, undefined as never);

describe("repeatFailureGuard", () => {
  it("blocks the next identical call after 3 failures without executing, carrying the last error text", async () => {
    let executions = 0;
    const tool = {
      name: "demo", label: "demo", description: "",
      parameters: Type.Object({ a: Type.Number() }),
      execute: async () => {
        executions++;
        return { content: [{ type: "text", text: "参数不对" }], details: undefined, isError: true };
      },
    };
    const log: RepeatFailureLog = new Map();
    const [guarded] = repeatFailureGuard([tool as never], log);

    for (let i = 0; i < REPEAT_FAILURE_LIMIT; i++) {
      const result = await runExecute(guarded, `id${i}`, { a: 1 });
      expect(result.isError).toBe(true);
    }
    expect(executions).toBe(REPEAT_FAILURE_LIMIT);

    const blocked = await runExecute(guarded, "id-blocked", { a: 1 });
    expect(executions).toBe(REPEAT_FAILURE_LIMIT); // 工具函数没被调用
    expect(blocked.isError).toBe(true);
    expect(textOf(blocked)).toContain(`本轮已经失败 ${REPEAT_FAILURE_LIMIT} 次`);
    expect(textOf(blocked)).toContain("参数不对");
    expect(textOf(blocked)).toContain("照报错改参数");
  });

  it("counts calls with any different args separately, and ignores argument key order", async () => {
    let executions = 0;
    const tool = {
      name: "demo", label: "demo", description: "",
      parameters: Type.Object({ a: Type.Number(), b: Type.Number() }),
      execute: async () => {
        executions++;
        return { content: [{ type: "text", text: "失败" }], details: undefined, isError: true };
      },
    };
    const log: RepeatFailureLog = new Map();
    const [guarded] = repeatFailureGuard([tool as never], log);

    // 失败一次 {a:1,b:2}，换参数 {a:1} 失败一次：各算各的，都照常执行
    await runExecute(guarded, "1", { a: 1, b: 2 });
    await runExecute(guarded, "2", { a: 1 });
    expect(executions).toBe(2);

    // 键序不同也算同一个调用：再失败两次凑满 3 次，第 4 次（换回键序）被拦
    await runExecute(guarded, "3", { b: 2, a: 1 });
    await runExecute(guarded, "4", { a: 1, b: 2 });
    expect(executions).toBe(4);
    const blocked = await runExecute(guarded, "5", { a: 1, b: 2 });
    expect(executions).toBe(4);
    expect(textOf(blocked)).toContain("本轮已经失败 3 次");
    // {a:1} 只失败过 1 次，不受影响
    const other = await runExecute(guarded, "6", { a: 1 });
    expect(executions).toBe(5);
    expect(other.isError).toBe(true);
    expect(textOf(other)).toContain("失败");
  });

  it("a call that failed once and later succeeded is unaffected: success resets the count", async () => {
    let shouldFail = true;
    let executions = 0;
    const tool = {
      name: "demo", label: "demo", description: "",
      parameters: Type.Object({ a: Type.Number() }),
      execute: async () => {
        executions++;
        return shouldFail
          ? { content: [{ type: "text", text: "失败" }], details: undefined, isError: true }
          : { content: [{ type: "text", text: "好了" }], details: undefined };
      },
    };
    const log: RepeatFailureLog = new Map();
    const [guarded] = repeatFailureGuard([tool as never], log);

    await runExecute(guarded, "1", { a: 1 }); // 失败 1 次
    shouldFail = false;
    await runExecute(guarded, "2", { a: 1 }); // 成功，清零
    shouldFail = true;
    const again = await runExecute(guarded, "3", { a: 1 }); // 又失败，照常执行
    expect(executions).toBe(3);
    expect(again.isError).toBe(true);
    expect(textOf(again)).toContain("失败");
  });

  it("a new round starts from zero after the failure log is cleared", async () => {
    let executions = 0;
    const tool = {
      name: "demo", label: "demo", description: "",
      parameters: Type.Object({ a: Type.Number() }),
      execute: async () => {
        executions++;
        return { content: [{ type: "text", text: "失败" }], details: undefined, isError: true };
      },
    };
    const log: RepeatFailureLog = new Map();
    const [guarded] = repeatFailureGuard([tool as never], log);

    for (let i = 0; i < REPEAT_FAILURE_LIMIT; i++) await runExecute(guarded, `id${i}`, { a: 1 });
    const blocked = await runExecute(guarded, "blocked", { a: 1 });
    expect(executions).toBe(REPEAT_FAILURE_LIMIT);

    log.clear(); // 新一轮
    const fresh = await runExecute(guarded, "fresh", { a: 1 });
    expect(executions).toBe(REPEAT_FAILURE_LIMIT + 1);
    expect(textOf(fresh)).toContain("失败");
    expect(textOf(fresh)).not.toContain("本轮已经失败");
    expect(blocked.isError).toBe(true);
  });

  it("validation failures are recorded too: repeated invalid args get blocked before execution", async () => {
    let executions = 0;
    const tool = {
      name: "demo", label: "demo", description: "",
      parameters: Type.Object({ a: Type.Number() }),
      execute: async () => {
        executions++;
        return { content: [{ type: "text", text: "好了" }], details: undefined };
      },
    };
    const log: RepeatFailureLog = new Map();
    const [guarded] = repeatFailureGuard([tool as never], log);

    // 校验失败到不了 execute：prepareArguments 里先记一笔再把原错抛出去
    for (let i = 0; i < REPEAT_FAILURE_LIMIT; i++) {
      expect(() => guarded.prepareArguments!({ a: "不是数字" })).toThrow(/Validation failed/);
    }
    expect(executions).toBe(0);

    let blockedMessage = "";
    try {
      guarded.prepareArguments!({ a: "不是数字" });
    } catch (error) {
      blockedMessage = error instanceof Error ? error.message : String(error);
    }
    expect(executions).toBe(0);
    expect(blockedMessage).toContain(`本轮已经失败 ${REPEAT_FAILURE_LIMIT} 次`);
    expect(blockedMessage).toContain("Validation failed");
  });
});