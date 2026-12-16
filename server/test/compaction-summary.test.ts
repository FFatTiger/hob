import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
} from "@earendil-works/pi-ai";
import { PiHost } from "../src/pi.ts";
import { resolveUpkeepSummaryModelRef } from "../src/models.ts";
import {
  assembleHobSummary,
  buildSummarySystemPrompt,
  buildSummaryUserInstruction,
  buildTypedSummaryMessages,
  COMPACTION_HANDOFF_PREFIX,
  COMPACTION_HANDOFF_SUFFIX,
  computeSummaryBudget,
  computeSummaryInputMaxChars,
  FALLBACK_SUMMARY_BANNER,
  generateHobCompactionResult,
  HISTORICAL_TASK_HEADING,
  MAX_SUMMARY_BUDGET_TOKENS,
  MIN_SUMMARY_BUDGET_TOKENS,
  NO_ACTIVE_TASK_TEXT,
  PRUNED_TOOL_PREFIX,
  RAW_ERRORS_HEADING,
  RELEVANT_FILES_HEADING,
  sampleSummaryRecords,
  serializeMessageToSummaryRecord,
  stripCompactionHandoff,
  stripDeterministicSummarySections,
  SUMMARY_INPUT_MAX_CHARS,
  VERBATIM_USER_HEADING,
  wrapCompactionHandoff,
  type CompactionPreparation,
  type SummaryInputRecord,
} from "../src/compaction/index.ts";

function makeModel(id = "m-128k", contextWindow = 128_000, maxTokens = 16_384, provider = "hob-faux"): Model<Api> {
  return {
    id,
    name: id,
    api: "openai-completions",
    provider,
    baseUrl: "http://127.0.0.1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens,
  } as Model<Api>;
}

function makeUsage(input = 10_000, output = 200) {
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function makePreparation(overrides: Partial<CompactionPreparation> = {}): CompactionPreparation {
  return {
    firstKeptEntryId: "entry-kept-1",
    tokensBefore: 42_000,
    isSplitTurn: false,
    turnPrefixMessages: [],
    previousSummary: undefined,
    fileOps: {
      read: new Set(["docs/spec.md", "server/src/app.ts"]),
      written: new Set(["server/src/new-feature.ts"]),
      edited: new Set(["server/src/app.ts"]),
    },
    settings: { enabled: true, reserveTokens: 16_000, keepRecentTokens: 10_000 },
    messagesToSummarize: [
      {
        role: "user",
        content: [{ type: "text", text: "帮我查一下 /Users/demo/proj/server/src/app.ts 的路由导出，密钥 sk-secret-input-123456 不要写进摘要。" }],
        timestamp: 1_000,
      },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "内部思考草稿：绝对不应该进入摘要输入" } as any,
          { type: "text", text: "<think>隐藏草稿内容</think>我先读取文件并跑一次检查。" },
          fauxToolCall("read", { path: "server/src/app.ts", token: "ghp_toolargsecret987654321" }, { id: "tc-1" }),
        ],
        api: "openai-completions",
        provider: "hob-faux",
        model: "m-128k",
        usage: makeUsage(),
        stopReason: "toolUse",
        timestamp: 1_001,
      },
      {
        role: "toolResult",
        toolCallId: "tc-1",
        toolName: "read",
        content: [{ type: "text", text: "export function createApp() {} // " + "x".repeat(4_000) }],
        isError: false,
        timestamp: 1_002,
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "已经检查完毕，并修改了 server/src/app.ts。" }],
        api: "openai-completions",
        provider: "hob-faux",
        model: "m-128k",
        usage: makeUsage(),
        stopReason: "stop",
        timestamp: 1_003,
      },
      {
        role: "user",
        content: [{ type: "text", text: "顺便把发布脚本改成走 700 元预算，不要再用旧的 550 元方案。" }],
        timestamp: 1_004,
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "明白，已按 700 元口径更新。" }],
        api: "openai-completions",
        provider: "hob-faux",
        model: "m-128k",
        usage: makeUsage(),
        stopReason: "stop",
        timestamp: 1_005,
      },
    ],
    ...overrides,
  };
}

describe("Hob 压缩摘要模板、预算、采样与确定性段落（480）", () => {
  it("模板系统提示词包含所有必需段落、时间锚定、认知立场、脱敏与焦点，迭代提示词要求改写而非追加", () => {
    const sys = buildSummarySystemPrompt({
      budgetTokens: 1_200,
      today: "2026-12-17",
      hasUserTurn: true,
      focusTopic: "发布脚本预算口径",
      isManualFocus: true,
    });
    for (const heading of [
      "## 目标与当前状态",
      "## 已完成动作",
      "## 关键决定与用户纠正",
      "## 已回答的问题",
      "## 报错与解决",
      "## 未证实判断",
      "## 关键细节",
    ]) {
      expect(sys).toContain(heading);
    }
    expect(sys).toContain("2026-12-17");
    expect(sys).toContain("未证实：");
    expect(sys).toContain("[REDACTED]");
    expect(sys).toContain("1200");
    expect(sys).toContain("发布脚本预算口径");

    const iterUser = buildSummaryUserInstruction({
      budgetTokens: 1_200,
      previousBody: "## 目标与当前状态\n旧目标",
      latestUserSample: "按新口径整理发布脚本",
      hasUserTurn: true,
    });
    expect(iterUser).toContain("<previous-summary>");
    expect(iterUser).toContain("改写成一份新的、更新后的完整摘要");
    expect(iterUser).not.toContain("In Progress");
    expect(iterUser).toContain("按新口径整理发布脚本");
  });

  it("摘要预算按被压内容比例计算并受上下文窗口与上下限约束（A16、A45）", () => {
    expect(computeSummaryBudget(1_000, 128_000)).toBe(MIN_SUMMARY_BUDGET_TOKENS);
    expect(computeSummaryBudget(10_000, 128_000)).toBe(1_400);
    expect(computeSummaryBudget(100_000, 1_000_000)).toBe(MAX_SUMMARY_BUDGET_TOKENS);
    // 小窗口（32K）上限按 3% 约 960 token，不超过窗口比例
    expect(computeSummaryBudget(30_000, 32_000)).toBe(960);

    // 摘要模型窗口较小时，输入字符上限自动收紧到窗口能放下
    const smallCap = computeSummaryInputMaxChars({ contextWindow: 16_000, maxTokens: 4_000 }, 2_000);
    const largeCap = computeSummaryInputMaxChars({ contextWindow: 1_000_000, maxTokens: 64_000 }, 2_000);
    expect(smallCap).toBeLessThan(largeCap);
    expect(smallCap).toBeLessThan(30_000);
    expect(largeCap).toBe(SUMMARY_INPUT_MAX_CHARS);
  });

  it("输入序列化剥离思考块、截短工具结果、保留 479 已缩略桩，并在超限时按 8 段采样", () => {
    const prep = makePreparation();
    const records = prep.messagesToSummarize
      .map((m) => serializeMessageToSummaryRecord(m, ["opaque-secret-value"]))
      .filter((r): r is SummaryInputRecord => Boolean(r));

    const joined = records.map((r) => r.text).join("\n");
    expect(joined).not.toContain("内部思考草稿");
    expect(joined).not.toContain("隐藏草稿内容");
    expect(joined).not.toContain("sk-secret-input-123456");
    expect(joined).not.toContain("ghp_toolargsecret987654321");
    expect(joined).toContain("[REDACTED]");
    // 保留本机工作区路径
    expect(joined).toContain("/Users/demo/proj/server/src/app.ts");
    // 长工具结果被中间省略截短
    expect(joined).toContain("中间省略");

    // 479 已缩略的工具结果保持原样，不重复截断
    const prunedStub = `${PRUNED_TOOL_PREFIX} · read] 已读取 500 行（id=tc-old）`;
    const prunedRec = serializeMessageToSummaryRecord({
      role: "toolResult",
      toolCallId: "tc-old",
      toolName: "read",
      content: [{ type: "text", text: prunedStub }],
      isError: false,
      timestamp: 2_000,
    });
    expect(prunedRec?.role).toBe("assistant");
    expect(prunedRec?.text).toContain(prunedStub);

    // 8 段采样：超限时保留开头、中间与结尾，且插入省略标记
    const many: SummaryInputRecord[] = Array.from({ length: 40 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      isRealUser: i % 2 === 0,
      text: `第 ${i} 条记录：` + "内容".repeat(400),
    }));
    const sampled = sampleSummaryRecords(many, 5_000);
    expect(sampled.sampled).toBe(true);
    expect(sampled.omittedCount).toBeGreaterThan(0);
    expect(sampled.sampledChars).toBeLessThanOrEqual(5_600);
    expect(sampled.records[0]?.text).toContain("第 0 条记录");
    expect(sampled.records[sampled.records.length - 1]?.text).toContain("第 39 条记录");
    expect(sampled.records.some((r) => r.text.includes("已按段采样"))).toBe(true);
  });

  it("真实 user/assistant 角色严格交替，工具输出与系统消息绝不冒充 user（A19）", () => {
    const model = makeModel();
    const records: SummaryInputRecord[] = [
      { role: "assistant", isRealUser: false, text: "[系统消息] 启动提醒" },
      { role: "user", isRealUser: true, text: "用户第一句" },
      { role: "user", isRealUser: true, text: "用户补充第二句" },
      { role: "assistant", isRealUser: false, text: "[工具结果 bash]\n输出" },
      { role: "user", isRealUser: true, text: "用户最后一句" },
    ];
    const msgs = buildTypedSummaryMessages(records, model, "请整理以上对话");
    expect(msgs[0]?.role).toBe("user");
    expect(msgs[msgs.length - 1]?.role).toBe("user");
    for (let i = 1; i < msgs.length; i++) {
      expect(msgs[i]?.role).not.toBe(msgs[i - 1]?.role);
    }
    const assistantTexts = msgs
      .filter((m) => m.role === "assistant")
      .map((m) => (Array.isArray(m.content) ? m.content.map((b: any) => b.text).join("") : ""))
      .join("\n");
    expect(assistantTexts).toContain("[工具结果 bash]");
    expect(assistantTexts).toContain("[系统消息]");
  });

  it("代码确定性生成历史任务快照、相关文件、最近用户原话（从新到旧）与按需原始报错，迭代时剥离旧脚手架", () => {
    // 1. 最后一轮已回复 -> 写「没有进行中的事」
    const prepReplied = makePreparation();
    const assembledReplied = assembleHobSummary({
      modelBody: [
        "## 历史任务快照",
        "模型自己乱写的任务（应该被覆盖掉）",
        "",
        "## 目标与当前状态",
        "已完成预算更新，密钥 leak=sk-output-secret-999999 不应留存。",
        "",
        "## 已完成动作",
        "- 2026-12-17 已更新 · server/src/app.ts · 修复路由",
      ].join("\n"),
      anchors: {
        userRequests: ["第一条用户原话", "第二条较新用户原话"],
        hasUserTurn: true,
        actions: [],
        errors: [],
        readFiles: ["docs/spec.md"],
        modifiedFiles: ["server/src/app.ts", "server/src/new-feature.ts"],
      },
      knownSecrets: ["custom-secret-abc"],
      replacedEstimatedTokens: 10_000,
    });

    expect(assembledReplied.startsWith(COMPACTION_HANDOFF_PREFIX)).toBe(true);
    expect(assembledReplied.endsWith(COMPACTION_HANDOFF_SUFFIX)).toBe(true);
    expect(assembledReplied).toContain(`${HISTORICAL_TASK_HEADING}\n${NO_ACTIVE_TASK_TEXT}`);
    expect(assembledReplied).not.toContain("模型自己乱写的任务");
    expect(assembledReplied).not.toContain("sk-output-secret-999999");
    expect(assembledReplied).toContain("[REDACTED]");
    expect(assembledReplied).not.toContain(RAW_ERRORS_HEADING);
    expect(assembledReplied).toContain(RELEVANT_FILES_HEADING);
    expect(assembledReplied).toContain("server/src/app.ts");
    expect(assembledReplied).toContain("docs/spec.md");
    expect(assembledReplied).toContain(VERBATIM_USER_HEADING);
    // 原话从新到旧排列
    const idxNew = assembledReplied.indexOf("> 第二条较新用户原话");
    const idxOld = assembledReplied.indexOf("> 第一条用户原话");
    expect(idxNew).toBeGreaterThan(-1);
    expect(idxOld).toBeGreaterThan(idxNew);

    // 2. 迭代前剥离放回说明与确定性段，只留下模型精炼正文；再次包裹不重复叠加
    const stripped = stripDeterministicSummarySections(assembledReplied);
    expect(stripped).not.toContain(COMPACTION_HANDOFF_PREFIX);
    expect(stripped).not.toContain(COMPACTION_HANDOFF_SUFFIX);
    expect(stripped).not.toContain(HISTORICAL_TASK_HEADING);
    expect(stripped).not.toContain(RELEVANT_FILES_HEADING);
    expect(stripped).not.toContain(VERBATIM_USER_HEADING);
    expect(stripped).toContain("## 目标与当前状态");
    expect(stripped).toContain("## 已完成动作");

    const rewrapped = wrapCompactionHandoff(assembledReplied);
    expect(rewrapped.split("[较早对话摘要 · 仅供参考]").length - 1).toBe(1);
    expect(stripCompactionHandoff(rewrapped)).not.toContain("[较早对话摘要 · 仅供参考]");

    // 3. 存在未回复的用户交代且有报错 -> 历史任务快照写入该交代 + 原始报错摘录出现
    const assembledPending = assembleHobSummary({
      modelBody: "## 目标与当前状态\n待继续",
      anchors: {
        userRequests: ["旧请求", "请把第三章补齐并导出 PDF"],
        hasUserTurn: true,
        pendingUserRequest: "请把第三章补齐并导出 PDF",
        actions: [],
        errors: ["bash: ENOENT no such file"],
        readFiles: [],
        modifiedFiles: [],
      },
      replacedEstimatedTokens: 10_000,
    });
    expect(assembledPending).toContain("请把第三章补齐并导出 PDF");
    expect(assembledPending).not.toContain(NO_ACTIVE_TASK_TEXT);
    expect(assembledPending).toContain(RAW_ERRORS_HEADING);
    expect(assembledPending).toContain("ENOENT no such file");
    expect(prepReplied.firstKeptEntryId).toBe("entry-kept-1");
  });

  it("generateHobCompactionResult 不传 maxTokens，输入输出两端脱敏，length 截断报错交上游兜底", async () => {
    const model = makeModel();
    const prep = makePreparation({
      previousSummary: `${HISTORICAL_TASK_HEADING}\n${NO_ACTIVE_TASK_TEXT}\n\n## 目标与当前状态\n旧阶段已完成（含旧口令 DB_PASSWORD=prev-secret-111）\n\n${RELEVANT_FILES_HEADING}\n- 读取：old.md`,
    });

    let capturedContext: Context | undefined;
    let capturedOptions: Record<string, unknown> | undefined;
    let nextReply: AssistantMessage = fauxAssistantMessage(
      "## 目标与当前状态\n更新后状态（模型回显了 sk-out-leak-888888 与 known-tok-xyz）\n\n## 已完成动作\n- 2026-12-17 已更新 · server/src/app.ts · 完成",
    );
    const fakeStreamFn = (_m: Model<any>, ctx: Context, opts?: Record<string, unknown>) => {
      capturedContext = ctx;
      capturedOptions = opts;
      const stream = createAssistantMessageEventStream();
      const msg = nextReply;
      queueMicrotask(() => {
        stream.push({ type: "done", reason: msg.stopReason === "length" ? "length" : "stop", message: msg });
        stream.end(msg);
      });
      return stream;
    };

    const res = await generateHobCompactionResult({
      preparation: prep,
      model,
      customInstructions: "重点保留预算 700 元与 DB_PASSWORD=focus-secret-222",
      signal: new AbortController().signal,
      streamFn: fakeStreamFn,
      knownSecrets: ["known-tok-xyz"],
      timezone: "Asia/Shanghai",
      now: new Date("2026-12-17T08:00:00Z"),
    });

    // 不设 maxTokens，关闭 cacheRetention
    expect(capturedOptions?.maxTokens).toBeUndefined();
    expect(capturedOptions?.cacheRetention).toBe("none");
    expect(capturedOptions?.reasoning).toBeUndefined();

    // 输入已脱敏且旧确定性段已被剥离
    const sentAll =
      (capturedContext?.systemPrompt ?? "") +
      "\n" +
      JSON.stringify(capturedContext?.messages ?? []);
    expect(sentAll).not.toContain("sk-secret-input-123456");
    expect(sentAll).not.toContain("ghp_toolargsecret987654321");
    expect(sentAll).not.toContain("prev-secret-111");
    expect(sentAll).not.toContain("focus-secret-222");
    expect(sentAll).not.toContain("内部思考草稿");
    expect(sentAll).not.toContain("old.md");
    expect(sentAll).toContain("旧阶段已完成");
    expect(sentAll).toContain("2026-12-17");

    // 输出已脱敏且包含确定性段
    expect(res.summary).not.toContain("sk-out-leak-888888");
    expect(res.summary).not.toContain("known-tok-xyz");
    expect(res.summary).toContain(HISTORICAL_TASK_HEADING);
    expect(res.summary).toContain(RELEVANT_FILES_HEADING);
    expect(res.summary).toContain(VERBATIM_USER_HEADING);

    // length 截断抛错
    nextReply = fauxAssistantMessage("截断内容", { stopReason: "length" });
    await expect(
      generateHobCompactionResult({
        preparation: prep,
        model,
        signal: new AbortController().signal,
        streamFn: fakeStreamFn,
      }),
    ).rejects.toThrow(/token cap|incomplete/i);
  });
});

describe("整理摘要模型选择与失败回退当前会话模型（A21、A45）", () => {
  it("resolveUpkeepSummaryModelRef 优先用 upkeep 配置，未配或不可用时退回 undefined（当前会话模型）", () => {
    const catalog = {
      find: (ref: string) =>
        ref === "p/upkeep" || ref === "p/main"
          ? ({ ref, provider: "p", id: ref.slice(2), name: ref, reasoning: false, thinkingLevels: ["off"], input: ["text"], contextWindow: 64_000, maxTokens: 8_192, cost: { input: 0, output: 0 } })
          : undefined,
      all: () => [],
    };
    const base = {
      roster: [{ ref: "p/main", note: "" }, { ref: "p/upkeep", note: "" }],
      conversation: { ref: "p/main", thinking: "off" as const },
      work: { ref: "p/main", thinking: "off" as const },
    };

    expect(resolveUpkeepSummaryModelRef(base, catalog)).toBeUndefined();
    expect(
      resolveUpkeepSummaryModelRef({ ...base, background: { upkeep: { ref: "p/upkeep", thinking: "off" } } }, catalog),
    ).toBe("p/upkeep");

    const warn = vi.fn();
    expect(
      resolveUpkeepSummaryModelRef(
        { ...base, background: { upkeep: { ref: "p/missing", thinking: "off" } } },
        catalog,
        { warn },
      ),
    ).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("整理"));
  });

  it("端到端：单独指定整理模型时优先使用它，整理模型失败时退回会话模型重试一次", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hob-compact-upkeep-"));
    try {
      const faux = fauxProvider({
        provider: "hob-faux",
        models: [
          { id: "session-128k", contextWindow: 128_000, maxTokens: 16_384 },
          { id: "upkeep-32k", contextWindow: 32_000, maxTokens: 4_096 },
        ],
        tokensPerSecond: -1,
      });
      const host = new PiHost({
        home: dir,
        engineDir: join(dir, "engine"),
        nativeProviders: [faux.provider],
        retry: { maxRetries: 0, baseDelayMs: 1 },
      });

      const upkeepModel = await host.model("hob-faux/upkeep-32k");
      const opened = await host.open({
        file: join(dir, "session.jsonl"),
        cwd: dir,
        model: "hob-faux/session-128k",
        thinking: "off",
        systemPrompt: () => "你是测试助手。",
        tools: [],
        customTools: [],
        resolveSummaryModel: () => upkeepModel,
        getTimezone: () => "Asia/Shanghai",
      });

      const seenCompactModels: string[] = [];
      const origStream = opened.session.agent.streamFunction;
      opened.session.agent.streamFunction = (reqModel, ctx, req) => {
        if (opened.session.isCompacting) {
          seenCompactModels.push(`${reqModel.provider}/${reqModel.id}`);
        }
        return origStream(reqModel, ctx, req);
      };

      // 先制造超过尾部预算的对话
      for (let i = 0; i < 4; i++) {
        faux.setResponses([() => fauxAssistantMessage(`答复 ${i}：` + "答".repeat(16_000))]);
        await opened.session.prompt(`问题 ${i}：` + "问".repeat(4_000));
      }

      // 1) 整理模型正常成功，且摘要以放回说明开头、边界分隔结尾
      faux.setResponses([() => fauxAssistantMessage("## 目标与当前状态\n由整理模型完成摘要")]);
      const first = await opened.session.compact();
      expect(seenCompactModels).toEqual(["hob-faux/upkeep-32k"]);
      expect(first.summary.startsWith(COMPACTION_HANDOFF_PREFIX)).toBe(true);
      expect(first.summary.endsWith(COMPACTION_HANDOFF_SUFFIX)).toBe(true);
      expect((first.details as any)?.hobCompaction).toMatchObject({
        mode: "model",
        summaryModel: "hob-faux/upkeep-32k",
      });

      // 再加几轮对话触发第二次压缩
      for (let i = 4; i < 8; i++) {
        faux.setResponses([() => fauxAssistantMessage(`答复 ${i}：` + "答".repeat(16_000))]);
        await opened.session.prompt(`问题 ${i}：` + "问".repeat(4_000));
      }

      // 2) 整理模型失败（例如 500/截断）-> 自动退回当前会话模型重试一次并成功
      seenCompactModels.length = 0;
      faux.setResponses([
        () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "API error (400): upkeep failed" }),
        () => fauxAssistantMessage("## 目标与当前状态\n退回会话模型完成摘要"),
      ]);
      const second = await opened.session.compact();
      expect(seenCompactModels).toEqual(["hob-faux/upkeep-32k", "hob-faux/session-128k"]);
      expect(second.summary).toContain("退回会话模型完成摘要");
      expect((second.details as any)?.hobCompaction).toMatchObject({
        mode: "model",
        summaryModel: "hob-faux/session-128k",
        fallbackFromUpkeep: true,
      });

      // 再加几轮对话触发第三次压缩
      for (let i = 8; i < 12; i++) {
        faux.setResponses([() => fauxAssistantMessage(`答复 ${i}：` + "答".repeat(16_000))]);
        await opened.session.prompt(`问题 ${i}：` + "问".repeat(4_000));
      }

      // 3) 整理模型和会话模型都截断 -> 走确定性兜底摘要
      seenCompactModels.length = 0;
      faux.setResponses([
        () => fauxAssistantMessage("半截1", { stopReason: "length" }),
        () => fauxAssistantMessage("半截2", { stopReason: "length" }),
      ]);
      const third = await opened.session.compact();
      expect(seenCompactModels).toEqual(["hob-faux/upkeep-32k", "hob-faux/session-128k"]);
      expect(third.summary.startsWith(FALLBACK_SUMMARY_BANNER)).toBe(true);
      expect((third.details as any)?.hobCompaction).toMatchObject({
        mode: "fallback",
        fallbackReason: "truncated",
      });

      opened.session.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
