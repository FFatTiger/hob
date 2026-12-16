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
import { PiHost } from "../src/pi.ts";
import {
  buildFallbackCompactionResult,
  classifyCompactOutcome,
  detectInvalidModelSummary,
  extractHobCompactionMeta,
  FALLBACK_SUMMARY_BANNER,
  redactFallbackText,
  type CompactionPreparation,
} from "../src/compaction/index.ts";

function makeUsage(input = 10_000, output = 100) {
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function makeTempPiHost(options?: {
  models?: Array<{ id: string; contextWindow: number; maxTokens?: number }>;
  compaction?: ConstructorParameters<typeof PiHost>[0]["compaction"];
}) {
  const dir = mkdtempSync(join(tmpdir(), "hob-compact-fb-"));
  const faux = fauxProvider({
    provider: "hob-faux",
    models: options?.models ?? [{ id: "m-64k", contextWindow: 64_000, maxTokens: 8_192 }],
    tokensPerSecond: -1,
  });
  const host = new PiHost({
    home: dir,
    engineDir: join(dir, "engine"),
    nativeProviders: [faux.provider],
    retry: { maxRetries: 0, baseDelayMs: 1 },
    compaction: options?.compaction,
  });
  return {
    dir,
    faux,
    host,
    file: join(dir, "session.jsonl"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function makeRichPreparation(overrides: Partial<CompactionPreparation> = {}): CompactionPreparation {
  return {
    firstKeptEntryId: "entry-kept-1",
    tokensBefore: 48_000,
    isSplitTurn: false,
    turnPrefixMessages: [],
    previousSummary: "## Goal\n旧目标：排查部署脚本\n\n## Key Decisions\n- 保留向后兼容",
    fileOps: {
      read: new Set(["server/src/config.ts", "server/src/app.ts"]),
      written: new Set(["server/src/new-module.ts"]),
      edited: new Set(["server/src/app.ts"]),
    },
    settings: { enabled: true, reserveTokens: 16_000, keepRecentTokens: 10_000 },
    messagesToSummarize: [
      {
        role: "user",
        content: [{ type: "text", text: "帮我修复编译报错，顺便检查 server/src/app.ts 的路由导出。" }],
        timestamp: 1000,
      },
      {
        role: "assistant",
        content: [
          fauxToolCall("read", { path: "server/src/app.ts" }, { id: "tc-1" }),
          fauxToolCall("bash", { command: "npm run typecheck" }, { id: "tc-2" }),
        ],
        api: "openai-completions",
        provider: "hob-faux",
        model: "m-64k",
        usage: makeUsage(),
        stopReason: "toolUse",
        timestamp: 1001,
      },
      {
        role: "toolResult",
        toolCallId: "tc-1",
        toolName: "read",
        content: [{ type: "text", text: "export function createApp() {}" }],
        isError: false,
        timestamp: 1002,
      },
      {
        role: "toolResult",
        toolCallId: "tc-2",
        toolName: "bash",
        content: [
          {
            type: "text",
            text: "TS2307: Cannot find module './missing.ts' while using token ghp_1234567890abcdefghij1234567890",
          },
        ],
        isError: true,
        timestamp: 1003,
      },
      {
        role: "assistant",
        content: [fauxToolCall("edit", { path: "server/src/app.ts" }, { id: "tc-3" })],
        api: "openai-completions",
        provider: "hob-faux",
        model: "m-64k",
        usage: makeUsage(),
        stopReason: "toolUse",
        timestamp: 1004,
      },
      {
        role: "toolResult",
        toolCallId: "tc-3",
        toolName: "edit",
        content: [{ type: "text", text: `${"a".repeat(2_000)}\n{"executed": false, "reason": "ENOENT missing target"}` }],
        isError: false,
        timestamp: 1005,
      },
    ],
    ...overrides,
  };
}

describe("确定性兜底摘要（A30）", () => {
  it("从被压掉的消息抽出完整结构：开头提醒、用户要求、动作、文件、报错原文、上一份摘要与脱敏", () => {
    const prep = makeRichPreparation();
    const result = buildFallbackCompactionResult(prep, {
      reason: "truncated",
      errorMessage: "Summarization failed: generation hit the token cap",
      replacedEstimatedTokens: 20_000,
    });

    expect(result).toBeDefined();
    const summary = result!.summary;
    expect(summary.startsWith(FALLBACK_SUMMARY_BANNER)).toBe(true);
    expect(summary).toContain("简版");
    expect(summary).toContain("细节以当前文件和状态为准");

    // 结构齐全
    expect(summary).toContain("## Goal");
    expect(summary).toContain("帮我修复编译报错");
    expect(summary).toContain("## Constraints & Preferences");
    expect(summary).toContain("## Progress");
    expect(summary).toContain("### Done");
    expect(summary).toContain("bash（npm run typecheck）— 失败");
    // 完整检查工具输出末尾的 executed: false，不能因先截断而漏掉失败状态
    expect(summary).toContain("edit（server/src/app.ts）— 失败");
    expect(summary).toContain("### Blocked");
    expect(summary).toContain("TS2307: Cannot find module './missing.ts'");
    expect(summary).toContain("ENOENT missing target");
    // 密钥脱敏
    expect(summary).not.toContain("ghp_1234567890abcdefghij1234567890");
    expect(summary).toContain("[REDACTED]");

    // 涉及的文件（正文、标签与 details 一致；已修改文件不重复列在 readFiles）
    expect(summary).toContain("server/src/app.ts");
    expect(summary).toContain("server/src/config.ts");
    expect(summary).toContain("server/src/new-module.ts");
    expect(summary).toContain("<read-files>");
    expect(summary).toContain("<modified-files>");

    // 上一份摘要保留
    expect(summary).toContain("## Previous Summary");
    expect(summary).toContain("旧目标：排查部署脚本");

    // details 标记 mode=fallback 且保留文件列表
    const details = result!.details as { readFiles: string[]; modifiedFiles: string[] };
    expect(details.readFiles).toEqual(["server/src/config.ts"]);
    expect(details.modifiedFiles).toEqual(["server/src/app.ts", "server/src/new-module.ts"]);
    expect(extractHobCompactionMeta(result!.details)).toMatchObject({
      mode: "fallback",
      fallbackReason: "truncated",
    });
  });

  it("被压掉部分没有真实用户消息时，不编造用户要求（A31）", () => {
    const prep = makeRichPreparation({
      messagesToSummarize: [
        {
          role: "assistant",
          content: [{ type: "text", text: "定时巡检完成，无异常。" }],
          api: "openai-completions",
          provider: "hob-faux",
          model: "m-64k",
          usage: makeUsage(),
          stopReason: "stop",
          timestamp: 2000,
        },
      ],
      previousSummary: undefined,
    });
    const result = buildFallbackCompactionResult(prep, { reason: "empty" });
    expect(result).toBeDefined();
    expect(result!.summary).toContain("没有用户直接消息");
  });

  it("脱敏覆盖 Webhook 密钥、GitHub Token、sk- 密钥、Bearer 与 URL 凭证", () => {
    const raw = [
      "whsec_abcdef1234567890xyz",
      "ghp_1234567890abcdefghij1234567890",
      "sk-proj-abcdefghijklmnopqrstuvwxyz1234",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      "https://user:supersecretpass@example.com/repo.git",
    ].join(" | ");
    const redacted = redactFallbackText(raw);
    expect(redacted).not.toContain("abcdef1234567890");
    expect(redacted).not.toContain("ghp_1234567890");
    expect(redacted).not.toContain("sk-proj-abcdef");
    expect(redacted).not.toContain("eyJhbGciOiJIUzI1NiIs");
    expect(redacted).not.toContain("supersecretpass");
  });

  it("被替换区域极小时自动收紧，若仍无法缩小则拒绝兜底", () => {
    const prep = makeRichPreparation();
    // 极小替换区（仅 20 token = 80 字符）放不下任何有效简版摘要 -> 返回 undefined 拒绝让上下文变大
    expect(
      buildFallbackCompactionResult(prep, {
        reason: "model_error",
        replacedEstimatedTokens: 20,
      }),
    ).toBeUndefined();

    // 较紧凑的替换区（350 token = 1400 字符）自动降档缩减并严格小于替换区
    const tight = buildFallbackCompactionResult(prep, {
      reason: "model_error",
      replacedEstimatedTokens: 350,
    });
    expect(tight).toBeDefined();
    expect(Math.ceil(tight!.summary.length / 4)).toBeLessThan(350);
  });

  it("正确识别空输出与中英文拒答，不误伤结构化摘要正文", () => {
    expect(detectInvalidModelSummary("")?.kind).toBe("empty");
    expect(detectInvalidModelSummary("   \n\n<read-files>\na.ts\n</read-files>")?.kind).toBe("empty");
    expect(detectInvalidModelSummary("I'm sorry, I cannot summarize this conversation.")?.kind).toBe("refusal");
    expect(detectInvalidModelSummary("抱歉，作为人工智能模型，我无法完成此请求。")?.kind).toBe("refusal");
    expect(detectInvalidModelSummary("As an AI, I am unable to assist with that.")?.kind).toBe("refusal");

    // 合法的结构化摘要在 Blocked 里出现 "I cannot" 不应被误判成拒答
    expect(
      detectInvalidModelSummary(
        "## Goal\n排查构建失败\n\n## Progress\n### Blocked\n- User noted: I cannot access the staging server yet.",
      ),
    ).toBeUndefined();
  });

  it("失败分类规则明确：用户取消、会话已关闭、超时直接中止；报错、截断、空输出、拒答走兜底", () => {
    const alive = new AbortController();
    const aborted = new AbortController();
    aborted.abort();

    expect(classifyCompactOutcome({ abortedByCaller: true }, alive.signal)).toMatchObject({
      action: "abort",
      reason: "user_aborted",
    });
    expect(classifyCompactOutcome({}, aborted.signal)).toMatchObject({
      action: "abort",
      reason: "user_aborted",
    });
    expect(classifyCompactOutcome({}, alive.signal, () => true)).toMatchObject({
      action: "abort",
      reason: "session_closed",
    });
    expect(
      classifyCompactOutcome({ timedOut: "idle", error: new Error("Compaction timed out") }, alive.signal),
    ).toMatchObject({
      action: "abort",
      reason: "timeout",
    });

    expect(
      classifyCompactOutcome({ error: new Error("API error (500): internal error") }, alive.signal),
    ).toMatchObject({
      action: "fallback",
      reason: "model_error",
    });
    expect(
      classifyCompactOutcome(
        { error: new Error("Summarization failed: generation hit the token cap and the summary is incomplete") },
        alive.signal,
      ),
    ).toMatchObject({
      action: "fallback",
      reason: "truncated",
    });
    expect(
      classifyCompactOutcome(
        { result: { summary: "   ", firstKeptEntryId: "x", tokensBefore: 1000 } },
        alive.signal,
      ),
    ).toMatchObject({
      action: "fallback",
      reason: "empty",
    });
    expect(
      classifyCompactOutcome(
        { result: { summary: "抱歉，我无法总结这段内容。", firstKeptEntryId: "x", tokensBefore: 1000 } },
        alive.signal,
      ),
    ).toMatchObject({
      action: "fallback",
      reason: "refusal",
    });
  });

  it.each([
    {
      name: "模型报错",
      expectedReason: "model_error",
      response: () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "API error (502): bad gateway" }),
    },
    {
      name: "输出被截断",
      expectedReason: "truncated",
      response: () => fauxAssistantMessage("## Goal\n半截", { stopReason: "length" }),
    },
    {
      name: "输出为空",
      expectedReason: "empty",
      response: () => fauxAssistantMessage("   \n  "),
    },
    {
      name: "模型拒答",
      expectedReason: "refusal",
      response: () => fauxAssistantMessage("抱歉，作为人工智能模型，我无法总结这段对话。"),
    },
  ] as const)("端到端：$name 时自动落盘简版兜底摘要，对话不卡住", async ({ expectedReason, response }) => {
    const env = makeTempPiHost();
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
        env.faux.setResponses([() => fauxAssistantMessage(`历史答复 ${i}：` + "答".repeat(16_000))]);
        await opened.session.prompt(`用户交代 ${i}：检查模块 ${i} ` + "问".repeat(4_000));
      }

      env.faux.setResponses([response]);
      const compacted = await opened.session.compact();
      expect(compacted.summary.startsWith(FALLBACK_SUMMARY_BANNER)).toBe(true);
      expect(compacted.summary).toContain("用户交代 0：检查模块 0");
      expect(extractHobCompactionMeta(compacted.details)).toMatchObject({
        mode: "fallback",
        fallbackReason: expectedReason,
      });

      // 压缩后对话可以正常继续，不会卡住
      env.faux.setResponses([() => fauxAssistantMessage("已接着处理")]);
      await opened.session.prompt("继续下一步");
      const last = [...opened.session.messages].reverse().find((m) => m.role === "assistant");
      expect(last?.role).toBe("assistant");
      opened.session.dispose();
    } finally {
      env.cleanup();
    }
  });

  it("用户取消压缩时不走兜底、不修改会话", async () => {
    const env = makeTempPiHost();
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

      const origStream = opened.session.agent.streamFunction;
      opened.session.agent.streamFunction = (reqModel, context, request) => {
        if (opened.session.isCompacting) {
          // 模拟挂起流，期间用户主动调用 abortCompaction()
          return createAssistantMessageEventStream();
        }
        return origStream(reqModel, context, request);
      };

      const compactPromise = opened.session.compact();
      await new Promise((resolve) => setTimeout(resolve, 20));
      opened.session.abortCompaction();
      await expect(compactPromise).rejects.toThrow(/cancelled/i);

      expect(opened.manager.getEntries().filter((e) => e.type === "compaction")).toHaveLength(0);
      expect(opened.manager.getEntries().length).toBe(entriesBefore);
      opened.session.dispose();
    } finally {
      env.cleanup();
    }
  });

  it("会话已关闭时不走兜底、不修改会话", async () => {
    const env = makeTempPiHost();
    let closed = false;
    try {
      const opened = await env.host.open({
        file: env.file,
        cwd: env.dir,
        model: "hob-faux/m-64k",
        thinking: "off",
        systemPrompt: () => "你是一个测试助手。",
        tools: [],
        customTools: [],
        isSessionClosed: () => closed,
      });

      for (let i = 0; i < 4; i++) {
        env.faux.setResponses([() => fauxAssistantMessage(`历史 ${i}：` + "答".repeat(16_000))]);
        await opened.session.prompt(`问题 ${i}：` + "问".repeat(4_000));
      }
      const entriesBefore = opened.manager.getEntries().length;

      // 压缩途中会话标记为关闭，即使模型随后报错也不得走兜底写回
      env.faux.setResponses([
        () => {
          closed = true;
          return fauxAssistantMessage("", { stopReason: "error", errorMessage: "API error (500)" });
        },
      ]);

      await expect(opened.session.compact()).rejects.toThrow(/cancelled/i);
      expect(opened.manager.getEntries().filter((e) => e.type === "compaction")).toHaveLength(0);
      expect(opened.manager.getEntries().length).toBe(entriesBefore);
      opened.session.dispose();
    } finally {
      env.cleanup();
    }
  });
});
