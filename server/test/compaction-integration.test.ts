import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { Type } from "@sinclair/typebox";
import { PiHost } from "../src/pi.ts";
import { CIRCUIT_BREAKER_COOLDOWN_MS } from "../src/compaction/index.ts";

function makeTempPiHost(options: {
  models?: Array<{ id: string; contextWindow: number; maxTokens?: number }>;
  compaction?: ConstructorParameters<typeof PiHost>[0]["compaction"];
}) {
  const dir = mkdtempSync(join(tmpdir(), "hob-compact-int-"));
  const faux = fauxProvider({
    provider: "hob-faux",
    models: options.models ?? [{ id: "m-128k", contextWindow: 128_000, maxTokens: 16_384 }],
    tokensPerSecond: -1,
  });
  const host = new PiHost({
    home: dir,
    engineDir: join(dir, "engine"),
    nativeProviders: [faux.provider],
    retry: { maxRetries: 0, baseDelayMs: 1 },
    compaction: options.compaction,
  });
  return {
    dir,
    faux,
    host,
    file: join(dir, "session.jsonl"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe("压缩端到端集成（假模型 + 真实 AgentSession）", () => {
  it("反缩水拒绝：摘要比被替换历史更大时不写入会话，并累计无效次数", async () => {
    const env = makeTempPiHost({
      models: [{ id: "m-8k", contextWindow: 8_192, maxTokens: 2_048 }],
    });
    try {
      const opened = await env.host.open({
        file: env.file,
        cwd: env.dir,
        model: "hob-faux/m-8k",
        thinking: "off",
        systemPrompt: () => "你是一个测试助手。",
        tools: [],
        customTools: [],
      });

      // 写入超过 8K 尾部预算（1638 token）但低于触发线的历史：4 轮，每轮约 700 token
      for (let i = 0; i < 4; i++) {
        env.faux.setResponses([() => fauxAssistantMessage(`历史答复 ${i}：` + "答".repeat(1_800))]);
        await opened.session.prompt(`历史问题 ${i}：` + "问".repeat(1_000));
      }
      const entriesBefore = opened.manager.getEntries().length;

      // 摘要模型返回一份比被替换历史还大的摘要
      env.faux.setResponses([() => fauxAssistantMessage("## Goal\n" + "冗".repeat(30_000))]);
      await expect(opened.session.compact()).rejects.toThrow(/cancelled/i);

      // 会话未写入 compaction 条目，且记了一次无效
      expect(opened.manager.getEntries().filter((e) => e.type === "compaction")).toHaveLength(0);
      expect(opened.manager.getEntries().length).toBe(entriesBefore);
      expect(opened.compactionGuard.snapshot().ineffectiveCount).toBe(1);
      opened.session.dispose();
    } finally {
      env.cleanup();
    }
  });

  it("真实输入 token 持续超阈值 -> 连续 2 次无效触发断路器暂停自动压缩，冷却到期后探测恢复", async () => {
    let clock = 100_000;
    // 64K / 8K 输出：触发阈值 47_436，尾部预算 10_000
    const modelSpec = { id: "m-64k", contextWindow: 64_000, maxTokens: 8_192 };
    const env = makeTempPiHost({
      models: [modelSpec],
      compaction: { now: () => clock },
    });
    try {
      const opened = await env.host.open({
        file: env.file,
        cwd: env.dir,
        model: "hob-faux/m-64k",
        thinking: "off",
        systemPrompt: () => "你是一个测试助手。",
        tools: [],
        customTools: [],
      });

      // 用受控的真实 provider 输入用量包装非压缩对话流，模拟服务商返回的 prompt_tokens
      let reportedInputTokens = 10_000;
      const origStream = opened.session.agent.streamFunction;
      opened.session.agent.streamFunction = (reqModel, context, request) => {
        if (opened.session.isCompacting) return origStream(reqModel, context, request);
        const wrapped = createAssistantMessageEventStream();
        void (async () => {
          const inner = await origStream(reqModel, context, request);
          const patchUsage = (msg: any) => ({
            ...msg,
            usage: {
              input: reportedInputTokens,
              output: 50,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: reportedInputTokens + 50,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
          });
          for await (const ev of inner) {
            if (ev.type === "done") {
              const patched = patchUsage(ev.message);
              wrapped.push({ ...ev, message: patched });
              wrapped.end(patched);
              return;
            }
            wrapped.push(ev);
          }
          const final = patchUsage(await inner.result());
          wrapped.end(final);
        })();
        return wrapped;
      };

      const seedTurns = async (tag: string, count: number, inputTokens: number) => {
        reportedInputTokens = inputTokens;
        for (let i = 0; i < count; i++) {
          env.faux.setResponses([() => fauxAssistantMessage(`${tag}-答-${i}：` + "答".repeat(16_000))]);
          await opened.session.prompt(`${tag}-问-${i}：` + "问".repeat(4_000));
        }
      };

      // 积累 3 轮（~15K > 10K 尾部预算），低于阈值不压
      await seedTurns("初始", 3, 15_000);
      expect(opened.manager.getEntries().filter((e) => e.type === "compaction")).toHaveLength(0);

      // 第 1 次触发阈值压缩（真实输入 50_000 > 47_436）
      reportedInputTokens = 50_000;
      env.faux.setResponses([
        () => fauxAssistantMessage("触发1回复：" + "答".repeat(16_000)),
        () => fauxAssistantMessage("## Goal\n第一次精简摘要"),
      ]);
      await opened.session.prompt("触发1问题：" + "问".repeat(4_000));
      expect(opened.manager.getEntries().filter((e) => e.type === "compaction")).toHaveLength(1);
      expect(opened.compactionGuard.snapshot().pendingVerification).toBe(true);

      // 下一次请求服务商仍返回 50_000 >= 47_436 ->
      // 1) message_end 先核验第 1 次压缩无效（计数 -> 1，尚未跳闸）；
      // 2) 本轮结束后仍超阈值且历史已超尾部预算 -> 放行第 2 次阈值压缩。
      // 隔开至少 5ms，避免 fauxProvider 亚毫秒回复和上一条 compaction 条目落在同一毫秒而被 pi 当作压缩前旧消息跳过。
      await new Promise((resolve) => setTimeout(resolve, 5));
      reportedInputTokens = 50_000;
      env.faux.setResponses([
        () => fauxAssistantMessage("核验1回复：" + "答".repeat(16_000)),
        () => fauxAssistantMessage("## Goal\n第二次精简摘要"),
      ]);
      await opened.session.prompt("核验1问题：" + "问".repeat(4_000));
      expect(opened.compactionGuard.snapshot().ineffectiveCount).toBe(1);
      expect(opened.manager.getEntries().filter((e) => e.type === "compaction")).toHaveLength(2);

      // 再下一轮服务商仍返回 50_000 >= 47_436 ->
      // 1) message_end 核验第 2 次压缩无效（计数 -> 2），断路器当场跳闸！
      // 2) 本轮结束后虽仍超阈值，但立刻被断路器拦截，不再白压第 3 次（仅消费 1 条对话响应）。
      await new Promise((resolve) => setTimeout(resolve, 5));
      reportedInputTokens = 50_000;
      env.faux.setResponses([() => fauxAssistantMessage("核验2回复：" + "答".repeat(16_000))]);
      await opened.session.prompt("核验2问题：" + "问".repeat(4_000));
      expect(opened.compactionGuard.snapshot().ineffectiveCount).toBe(2);
      expect(opened.compactionGuard.snapshot().circuitKind).toBe("ineffective");
      expect(opened.manager.getEntries().filter((e) => e.type === "compaction")).toHaveLength(2);

      // 冷却期内即使再积累大量历史并持续超阈值，断路器暂停自动压缩，不再触发第 3 次
      await seedTurns("断路期", 3, 52_000);
      expect(opened.manager.getEntries().filter((e) => e.type === "compaction")).toHaveLength(2);

      // 推进时间超过 300 秒冷却期 -> 下一轮 _prepareRun 先放行一次探测压缩（第 3 次 compaction），
      // 随后发出本轮对话请求；服务商返回真实输入 20_000 < 47_436 -> 探测证实有效，无效计数清零。
      clock += CIRCUIT_BREAKER_COOLDOWN_MS + 1;
      reportedInputTokens = 20_000;
      env.faux.setResponses([
        () => fauxAssistantMessage("## Goal\n探测期精简摘要"),
        () => fauxAssistantMessage("探测压缩后的正常回复"),
      ]);
      await opened.session.prompt("探测触发问题：" + "问".repeat(4_000));
      expect(opened.manager.getEntries().filter((e) => e.type === "compaction")).toHaveLength(3);
      expect(opened.compactionGuard.snapshot().ineffectiveCount).toBe(0);
      expect(opened.compactionGuard.snapshot().circuitOpenUntil).toBeUndefined();

      opened.session.dispose();
    } finally {
      env.cleanup();
    }
  });

  it("压缩超时时不修改会话条目，并记录超时原因", async () => {
    const env = makeTempPiHost({
      models: [{ id: "m-64k", contextWindow: 64_000, maxTokens: 8_192 }],
      compaction: { idleTimeoutMs: 40, totalTimeoutMs: 200 },
    });
    try {
      const opened = await env.host.open({
        file: env.file,
        cwd: env.dir,
        model: "hob-faux/m-64k",
        thinking: "off",
        systemPrompt: () => "你是一个测试助手。",
        tools: [],
        customTools: [],
      });

      for (let i = 0; i < 4; i++) {
        env.faux.setResponses([() => fauxAssistantMessage(`历史 ${i}：` + "答".repeat(16_000))]);
        await opened.session.prompt(`问题 ${i}：` + "问".repeat(4_000));
      }
      const entriesBefore = opened.manager.getEntries().length;

      // 让压缩请求挂死（无任何流事件）
      const origStream = opened.session.agent.streamFunction;
      opened.session.agent.streamFunction = (reqModel, context, request) => {
        if (opened.session.isCompacting) {
          return createAssistantMessageEventStream();
        }
        return origStream(reqModel, context, request);
      };

      const start = Date.now();
      await expect(opened.session.compact()).rejects.toThrow(/cancelled/i);
      expect(Date.now() - start).toBeLessThan(500);

      // 会话没有被改写，且 guard 记录了超时原因
      expect(opened.manager.getEntries().filter((e) => e.type === "compaction")).toHaveLength(0);
      expect(opened.manager.getEntries().length).toBe(entriesBefore);
      const failure = opened.compactionGuard.consumeFailure("manual");
      expect(failure?.message).toMatch(/timed out/i);

      opened.session.dispose();
    } finally {
      env.cleanup();
    }
  });

  it("工具刚返回结果尚未被模型读取时触发压缩，未读工具结果不进摘要、完整留在上下文尾部", async () => {
    const modelSpec = { id: "m-64k", contextWindow: 64_000, maxTokens: 8_192 };
    const env = makeTempPiHost({ models: [modelSpec] });
    try {
      const unreadSecret = "UNREAD_TOOL_PAYLOAD_MARKER_9981";
      const opened = await env.host.open({
        file: env.file,
        cwd: env.dir,
        model: "hob-faux/m-64k",
        thinking: "off",
        systemPrompt: () => "你是一个测试助手。",
        tools: ["fetch_logs"],
        customTools: [
          {
            name: "fetch_logs",
            label: "fetch_logs",
            description: "读取大段日志",
            parameters: Type.Object({}),
            execute: async () => ({
              // ~35K token 工具结果 + 前面 20K 历史 -> 总估算约 55K > 64K 触发线（47_436）
              content: [{ type: "text", text: `${unreadSecret}\n` + "日".repeat(140_000) }],
              details: {},
            }),
          },
        ],
      });

      // 积累足够长的早期历史（4 轮 ~20K token，大于 10K 尾部预算且低于 47_436 触发线）
      for (let i = 0; i < 4; i++) {
        env.faux.setResponses([() => fauxAssistantMessage(`旧对话 ${i}：` + "旧".repeat(16_000))]);
        await opened.session.prompt(`旧问题 ${i}：` + "老".repeat(4_000));
      }
      expect(opened.manager.getEntries().filter((e) => e.type === "compaction")).toHaveLength(0);

      // 模型调 fetch_logs 返回 35K 大结果 -> 总量超过 47_436 触发线
      // -> pi 在模型读结果前触发 _compactBeforeNextAssistantResponse
      let summaryPromptSeen = "";
      let nextTurnSawUnread = false;
      env.faux.setResponses([
        // 1. 发起工具调用
        () => fauxAssistantMessage([fauxToolCall("fetch_logs", {})], { stopReason: "toolUse" }),
        // 2. 自动压缩摘要请求（检查摘要输入不包含未读工具结果）
        (ctx) => {
          summaryPromptSeen = JSON.stringify(ctx.messages);
          return fauxAssistantMessage("## Goal\n早期历史已压缩");
        },
        // 3. 压缩完成后模型读取工具结果并回复（检查上下文里仍完整保留未读工具结果）
        (ctx) => {
          nextTurnSawUnread = JSON.stringify(ctx.messages).includes(unreadSecret);
          return fauxAssistantMessage("我看到了完整的未读日志！");
        },
      ]);

      await opened.session.prompt("查一下最新日志");

      expect(opened.manager.getEntries().filter((e) => e.type === "compaction")).toHaveLength(1);
      expect(summaryPromptSeen).not.toContain(unreadSecret);
      expect(nextTurnSawUnread).toBe(true);

      opened.session.dispose();
    } finally {
      env.cleanup();
    }
  });
});
