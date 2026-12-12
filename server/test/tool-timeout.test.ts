import { Type } from "typebox";
import { createBashTool } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { DESKTOP_EXEC_TIMEOUT_OVERHEAD_MS, limitToolCalls, pauseToolTimeoutForUser } from "../src/tool-timeout.ts";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

const fixture = (name: string, execute: ToolDefinition<any, any>["execute"]): ToolDefinition<any, any> => ({
  name, label: name, description: "fixture", parameters: Type.Object({ timeout: Type.Optional(Type.Number()) }), execute,
});

describe("工具调用时限", () => {
  it("停止无响应的单次调用并保留已经输出的内容", async () => {
    let aborted = false;
    const tool = fixture("search", async (_id, _args, signal, update) => {
      update?.({ content: [{ type: "text", text: "已找到一项" }], details: undefined });
      signal?.addEventListener("abort", () => { aborted = true; });
      return new Promise(() => {});
    });
    const result = await limitToolCalls([tool], () => 60)[0].execute("id", {}, undefined, undefined, {} as never);
    expect(aborted).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "已找到一项" }, { type: "text", text: "「search」0.001 分钟没有结束，Hob 停掉了这次调用。到停下时的输出在上面。" }]);
  });

  it("普通调用结果原样返回", async () => {
    const expected = { content: [{ type: "text" as const, text: "正常" }], details: { value: 42 } };
    const result = await limitToolCalls([fixture("search", async () => expected)], () => 1000)[0].execute("id", {}, undefined, undefined, {} as never);
    expect(result).toEqual(expected);
  });

  it("真实命令到时中止并交回已经输出的内容", async () => {
    const tool = limitToolCalls([createBashTool(process.cwd())], () => 120)[0];
    const result = await tool.execute("id", { command: "printf before; sleep 2" }, undefined, undefined, undefined as never);
    expect(result.content).toEqual([
      { type: "text", text: "before" },
      { type: "text", text: "「bash」0.002 分钟没有结束，Hob 停掉了这次调用。到停下时的输出在上面。要跑得更久，调用时把 timeout 设成需要的秒数；不用等结果的，放到后台跑，把输出写进文件，之后再读。" },
    ]);
  }, 5000);

  it("任意工具等待用户时暂停计时，答复后只用剩余时间", async () => {
    vi.useFakeTimers();
    try {
      let answerFirst!: () => void;
      let answerSecond!: () => void;
      const first = new Promise<void>(resolve => { answerFirst = resolve; });
      const second = new Promise<void>(resolve => { answerSecond = resolve; });
      const tool = fixture("custom_wait", async (_id, _args, signal) => {
        await new Promise(resolve => setTimeout(resolve, 40));
        const resumeFirst = pauseToolTimeoutForUser(signal);
        const resumeSecond = pauseToolTimeoutForUser(signal);
        await first;
        resumeFirst();
        resumeFirst();
        await second;
        resumeSecond();
        await new Promise(resolve => setTimeout(resolve, 70));
        return { content: [{ type: "text", text: "完成" }], details: undefined };
      });
      let settled = false;
      const pending = limitToolCalls([tool], () => 100)[0].execute("id", {}, undefined, undefined, {} as never);
      void pending.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(40);
      await vi.advanceTimersByTimeAsync(500);
      answerFirst();
      await vi.advanceTimersByTimeAsync(500);
      expect(settled).toBe(false);
      answerSecond();
      await vi.advanceTimersByTimeAsync(59);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect((await pending).content).toEqual([{ type: "text", text: "「custom_wait」0.0016666666666666668 分钟没有结束，Hob 停掉了这次调用。" }]);
    } finally { vi.useRealTimers(); }
  });

  it("等待用户期间仍可由调用方中止", async () => {
    const controller = new AbortController();
    let release!: () => void;
    const tool = fixture("custom_wait", async (_id, _args, signal) => {
      release = pauseToolTimeoutForUser(signal);
      return new Promise(() => {});
    });
    const pending = limitToolCalls([tool], () => 100)[0].execute("id", {}, controller.signal, undefined, {} as never);
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toThrow("aborted");
    release();
  });

  it("命令参数说明随当前时限更新", () => {
    let ms = 60_000;
    const tool = limitToolCalls([createBashTool(process.cwd())], () => ms)[0];
    expect(tool.parameters.properties.timeout.description).toBe("命令最多跑多少秒。不填是 1 分钟。构建、下载这类久的命令，填够时间。");
    ms = 120_000;
    expect(tool.parameters.properties.timeout.description).toBe("命令最多跑多少秒。不填是 2 分钟。构建、下载这类久的命令，填够时间。");
  });

  it("显式命令时限交给命令工具处理", async () => {
    let receivedSignal: AbortSignal | undefined;
    const tool = fixture("bash", async (_id, _args, signal) => {
      receivedSignal = signal;
      await new Promise(resolve => setTimeout(resolve, 80));
      return { content: [{ type: "text", text: "完成" }], details: undefined };
    });
    const signal = new AbortController().signal;
    const result = await limitToolCalls([tool], () => 20)[0].execute("id", { timeout: 1 }, signal, undefined, {} as never);
    expect(receivedSignal).toBe(signal);
    expect(result.content).toEqual([{ type: "text", text: "完成" }]);
  });

  it("内置 desktop_exec 显式 1..600 整数秒使用自身超时及收尾预算，不被默认 6 分钟提早切断", async () => {
    vi.useFakeTimers();
    try {
      let aborted = false;
      const tool = fixture("desktop_exec", async (_id, _args, signal) => {
        signal?.addEventListener("abort", () => { aborted = true; });
        await new Promise(resolve => setTimeout(resolve, 610_000));
        return { content: [{ type: "text", text: "长时间命令完成" }], details: undefined };
      });
      let settled = false;
      const pending = limitToolCalls([tool], () => 6 * 60_000)[0].execute("id", { command: "make", timeout: 600 }, undefined, undefined, {} as never);
      void pending.then(() => { settled = true; });

      await vi.advanceTimersByTimeAsync(6 * 60_000);
      expect(aborted).toBe(false);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(240_000); // 共 600s，仍在收尾预算内
      expect(aborted).toBe(false);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(10_000); // 610s 正常结束
      const result = await pending;
      expect(aborted).toBe(false);
      expect(result.isError).not.toBe(true);
      expect(result.content).toEqual([{ type: "text", text: "长时间命令完成" }]);
    } finally { vi.useRealTimers(); }
  });

  it("内置 desktop_exec 显式 1..600 整数秒超过自身超时加收尾预算后仍会被中止（含 1 秒与 600 秒边界）", async () => {
    vi.useFakeTimers();
    try {
      for (const timeoutSec of [1, 600]) {
        let aborted = false;
        const tool = fixture("desktop_exec", async (_id, _args, signal) => {
          signal?.addEventListener("abort", () => { aborted = true; });
          return new Promise(() => {});
        });
        let settled = false;
        const pending = limitToolCalls([tool], () => 6 * 60_000)[0].execute("id", { command: "hang", timeout: timeoutSec }, undefined, undefined, {} as never);
        void pending.then(() => { settled = true; });

        const expectedLimitMs = timeoutSec * 1000 + DESKTOP_EXEC_TIMEOUT_OVERHEAD_MS;
        await vi.advanceTimersByTimeAsync(expectedLimitMs - 1);
        expect(aborted).toBe(false);
        expect(settled).toBe(false);

        await vi.advanceTimersByTimeAsync(1);
        const result = await pending;
        expect(aborted).toBe(true);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain(`「desktop_exec」超过显式超时（${timeoutSec} 秒）及收尾预算仍未结束`);
      }
    } finally { vi.useRealTimers(); }
  });

  it("内置 desktop_exec 显式超时期间，用户取消仍立即传递并中止调用", async () => {
    vi.useFakeTimers();
    try {
      let innerSignal: AbortSignal | undefined;
      let aborted = false;
      const tool = fixture("desktop_exec", async (_id, _args, signal) => {
        innerSignal = signal;
        signal?.addEventListener("abort", () => { aborted = true; });
        return new Promise(() => {});
      });
      const controller = new AbortController();
      const pending = limitToolCalls([tool], () => 6 * 60_000)[0].execute("id", { command: "sleep 600", timeout: 600 }, controller.signal, undefined, {} as never);
      await Promise.resolve();
      expect(innerSignal?.aborted).toBe(false);

      controller.abort();
      expect(aborted).toBe(true);
      expect(innerSignal?.aborted).toBe(true);
      await expect(pending).rejects.toThrow("aborted");

      // 调用前已中止的 signal 也立即生效
      const alreadyAborted = new AbortController();
      alreadyAborted.abort();
      let preAbortedSeen = false;
      const tool2 = fixture("desktop_exec", async (_id, _args, signal) => {
        preAbortedSeen = Boolean(signal?.aborted);
        return new Promise(() => {});
      });
      await expect(
        limitToolCalls([tool2], () => 6 * 60_000)[0].execute("id2", { command: "sleep 600", timeout: 600 }, alreadyAborted.signal, undefined, {} as never),
      ).rejects.toThrow("aborted");
      expect(preAbortedSeen).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it("desktop_exec 未指定 timeout、非法 timeout、其他工具与插件同名工具均保持默认时限不变", async () => {
    vi.useFakeTimers();
    try {
      const protoArgs = Object.assign(Object.create({ timeout: 600 }), { command: "echo proto" });
      const cases: Array<{ label: string; tool: ToolDefinition<any, any>; args: unknown }> = [
        { label: "未指定 timeout", tool: fixture("desktop_exec", () => new Promise(() => {})), args: { command: "sleep 10" } },
        { label: "timeout=undefined", tool: fixture("desktop_exec", () => new Promise(() => {})), args: { command: "sleep 10", timeout: undefined } },
        { label: "timeout=0", tool: fixture("desktop_exec", () => new Promise(() => {})), args: { command: "sleep 10", timeout: 0 } },
        { label: "timeout=-5", tool: fixture("desktop_exec", () => new Promise(() => {})), args: { command: "sleep 10", timeout: -5 } },
        { label: "timeout=601", tool: fixture("desktop_exec", () => new Promise(() => {})), args: { command: "sleep 10", timeout: 601 } },
        { label: "timeout=1.5", tool: fixture("desktop_exec", () => new Promise(() => {})), args: { command: "sleep 10", timeout: 1.5 } },
        { label: "timeout=NaN", tool: fixture("desktop_exec", () => new Promise(() => {})), args: { command: "sleep 10", timeout: Number.NaN } },
        { label: "timeout=Infinity", tool: fixture("desktop_exec", () => new Promise(() => {})), args: { command: "sleep 10", timeout: Number.POSITIVE_INFINITY } },
        { label: "timeout 为字符串", tool: fixture("desktop_exec", () => new Promise(() => {})), args: { command: "sleep 10", timeout: "600" } },
        { label: "timeout=null", tool: fixture("desktop_exec", () => new Promise(() => {})), args: { command: "sleep 10", timeout: null } },
        { label: "原型链继承的 timeout", tool: fixture("desktop_exec", () => new Promise(() => {})), args: protoArgs },
        { label: "其他工具传 timeout", tool: fixture("search", () => new Promise(() => {})), args: { timeout: 600 } },
        {
          label: "带 namespace 的插件 desktop_exec",
          tool: { ...fixture("desktop_exec", () => new Promise(() => {})), namespace: { name: "desktop" } },
          args: { command: "sleep 10", timeout: 600 },
        },
        {
          label: "已包装去 namespace 但带插件 label 的 desktop_exec",
          tool: { ...fixture("desktop_exec", () => new Promise(() => {})), label: "desktop · exec" },
          args: { command: "sleep 10", timeout: 600 },
        },
      ];

      for (const item of cases) {
        let aborted = false;
        const wrapped = limitToolCalls([{
          ...item.tool,
          execute: async (_id, _args, signal) => {
            signal?.addEventListener("abort", () => { aborted = true; });
            return new Promise(() => {});
          },
        }], () => 120)[0];
        const pending = wrapped.execute("id", item.args as never, undefined, undefined, {} as never);
        await vi.advanceTimersByTimeAsync(119);
        expect(aborted, item.label).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        const result = await pending;
        expect(aborted, item.label).toBe(true);
        expect(result.isError, item.label).toBe(true);
        expect(result.content[0].text, item.label).toContain("0.002 分钟没有结束，Hob 停掉了这次调用。");
      }
    } finally { vi.useRealTimers(); }
  });
});
