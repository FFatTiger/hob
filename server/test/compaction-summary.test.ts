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
  buildFallbackCompactionResult,
  FALLBACK_SUMMARY_BANNER,
} from "../src/compaction/fallback.ts";
import { PRUNED_TOOL_PREFIX } from "../src/compaction/prune-summary.ts";
import {
  assembleHobSummary,
  buildSummarySystemPrompt,
  buildSummaryUserInstruction,
  buildTypedSummaryMessages,
  COMPACTION_HANDOFF_PREFIX,
  COMPACTION_HANDOFF_SUFFIX,
  computeSummaryBudget,
  computeSummaryInputMaxChars,
  formatRecordTimestamp,
  generateHobCompactionResult,
  HISTORICAL_TASK_HEADING,
  MAX_SUMMARY_BUDGET_TOKENS,
  MIN_SUMMARY_BUDGET_TOKENS,
  NO_ACTIVE_TASK_TEXT,
  RAW_ERRORS_HEADING,
  RELEVANT_FILES_HEADING,
  sampleSummaryRecords,
  serializeMessageToSummaryRecord,
  stripCompactionHandoff,
  stripDeterministicSummarySections,
  SUMMARY_INPUT_MAX_CHARS,
  VERBATIM_USER_HEADING,
  wrapCompactionHandoff,
  type SummaryInputRecord,
} from "../src/compaction/summary.ts";
import {
  estimateSummaryTokens,
  type CompactionPreparation,
} from "../src/compaction/tail.ts";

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
  it("模板系统提示词包含所有必需段落、按记录时间锚定、认知立场与焦点，迭代提示词要求改写而非追加", () => {
    const sys = buildSummarySystemPrompt({
      budgetTokens: 1_200,
      hasUserTurn: true,
      focusTopic: "发布脚本预算口径",
      isManualFocus: true,
    });
    for (const heading of [
      "## 当前状态与已取消事项",
      "## 已完成动作与已答问题",
      "## 用户纠正、关键决定与未落盘细节",
      "## 报错与解决",
      "## 未证实判断",
    ]) {
      expect(sys).toContain(heading);
    }
    expect(sys).toContain("按记录里的时间");
    expect(sys).toContain("不写日期");
    expect(sys).toContain("未证实：");
    expect(sys).toContain("1200");
    expect(sys).toContain("发布脚本预算口径");
    expect(sys).not.toContain("严格控制篇幅");
    expect(sys).not.toContain("库存样例");
    expect(sys).not.toContain("脱敏：");
    expect(COMPACTION_HANDOFF_PREFIX).toContain("read_tool_output");
    expect(COMPACTION_HANDOFF_PREFIX).toContain("重复消息");

    const iterUser = buildSummaryUserInstruction({
      budgetTokens: 1_200,
      previousBody: "## 当前状态与已取消事项\n旧目标",
      latestUserSample: "按新口径整理发布脚本",
      hasUserTurn: true,
    });
    expect(iterUser).toContain("<previous-summary>");
    expect(iterUser).toContain("改写成一份新的、更紧凑的完整摘要");
    expect(iterUser).not.toContain("In Progress");
    expect(iterUser).toContain("按新口径整理发布脚本");
  });

  it("摘要预算按被压内容比例计算并受上下文窗口与上下限约束，小会话同步收紧（A16、A45）", () => {
    expect(computeSummaryBudget(1_000, 128_000)).toBe(MIN_SUMMARY_BUDGET_TOKENS);
    expect(computeSummaryBudget(400, 128_000)).toBeLessThan(MIN_SUMMARY_BUDGET_TOKENS);
    expect(computeSummaryBudget(250, 128_000)).toBeLessThan(150);
    expect(computeSummaryBudget(10_000, 128_000)).toBe(800);
    expect(computeSummaryBudget(100_000, 1_000_000)).toBe(MAX_SUMMARY_BUDGET_TOKENS);
    // 小窗口（32K）上限按 2% 约 640 token，不超过窗口比例
    expect(computeSummaryBudget(30_000, 32_000)).toBe(640);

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

  it("每条带有效 timestamp 的记录按会话时区带上时间，无有效时间戳时不编造日期", () => {
    const pastTs = Date.UTC(2026, 11, 10, 6, 30); // 2026-12-10 14:30 Asia/Shanghai
    expect(formatRecordTimestamp(pastTs, "Asia/Shanghai")).toBe("2026-12-10 14:30");
    expect(formatRecordTimestamp(pastTs, "UTC")).toBe("2026-12-10 06:30");
    expect(formatRecordTimestamp(1_000, "Asia/Shanghai")).toBeUndefined();
    expect(formatRecordTimestamp(undefined, "Asia/Shanghai")).toBeUndefined();

    const userRec = serializeMessageToSummaryRecord(
      {
        role: "user",
        content: [{ type: "text", text: "三天前我已经把通知发出去了。" }],
        timestamp: pastTs,
      },
      undefined,
      "Asia/Shanghai",
    );
    expect(userRec?.text).toBe("[2026-12-10 14:30] 三天前我已经把通知发出去了。");

    const noTsRec = serializeMessageToSummaryRecord(
      {
        role: "user",
        content: [{ type: "text", text: "没有时间戳的消息" }],
        timestamp: 0,
      },
      undefined,
      "Asia/Shanghai",
    );
    expect(noTsRec?.text).toBe("没有时间戳的消息");
  });

  it("兜底摘要里嵌套的 ## Previous Summary 在迭代剥离时被解包，剥去旧放回说明与旧确定性段且保留旧正文", () => {
    const round1ModelSummary = assembleHobSummary({
      modelBody: "## 当前状态与已取消事项\n第一轮正在迁移部署脚本\n\n## 已完成动作与已答问题\n- 2026-12-10 · 核对配置 · config.yaml · 已通过",
      anchors: {
        userRequests: ["第一轮用户原话"],
        hasUserTurn: true,
        actions: [],
        errors: ["bash: round1 error"],
        readFiles: ["round1-old.md"],
        modifiedFiles: ["round1-mod.ts"],
      },
      replacedEstimatedTokens: 10_000,
    });
    const round2Prep = makePreparation({
      previousSummary: round1ModelSummary,
      fileOps: {
        read: new Set(["round2-read.md"]),
        written: new Set(["round2-write.ts"]),
        edited: new Set(),
      },
    });
    const round2Fallback = buildFallbackCompactionResult(round2Prep, {
      reason: "truncated",
      replacedEstimatedTokens: 12_000,
    });
    expect(round2Fallback).toBeDefined();
    const wrappedFallback = wrapCompactionHandoff(round2Fallback!.summary);

    const stripped = stripDeterministicSummarySections(wrappedFallback);
    // 外层和内层放回说明、兜底横幅、## Previous Summary、旧确定性段全部剥离
    expect(stripped).not.toContain(COMPACTION_HANDOFF_PREFIX);
    expect(stripped).not.toContain(COMPACTION_HANDOFF_SUFFIX);
    expect(stripped).not.toContain(FALLBACK_SUMMARY_BANNER);
    expect(stripped).not.toContain("## Previous Summary");
    expect(stripped).not.toContain(HISTORICAL_TASK_HEADING);
    expect(stripped).not.toContain(RELEVANT_FILES_HEADING);
    expect(stripped).not.toContain(RAW_ERRORS_HEADING);
    expect(stripped).not.toContain(VERBATIM_USER_HEADING);
    expect(stripped).not.toContain("round1-old.md");
    expect(stripped).not.toContain("第一轮用户原话");
    // 第一轮模型正文与第二轮兜底活动记录都保留
    expect(stripped).toContain("第一轮正在迁移部署脚本");
    expect(stripped).toContain("2026-12-10 · 核对配置 · config.yaml · 已通过");
    expect(stripped).toContain("## Progress");
  });

  it("小会话下确定性段随剩余预算自适应收缩，整份摘要严格小于被替换区域", () => {
    const smallReplacedTokens = 320;
    const summary = assembleHobSummary({
      modelBody: "## 当前状态与已取消事项\n已核对接口参数。",
      anchors: {
        userRequests: [
          "第一条很长的用户交代：" + "说".repeat(200),
          "第二条很长的用户交代：" + "讲".repeat(200),
          "第三条很长的用户交代：" + "问".repeat(200),
        ],
        hasUserTurn: true,
        pendingUserRequest: "还在等待处理的很长请求：" + "等".repeat(300),
        actions: [],
        errors: Array.from({ length: 5 }, (_, i) => `bash: error ${i} ` + "e".repeat(140)),
        readFiles: Array.from({ length: 20 }, (_, i) => `server/src/module-${i}/index.ts`),
        modifiedFiles: Array.from({ length: 15 }, (_, i) => `server/src/edited-${i}/handler.ts`),
      },
      replacedEstimatedTokens: smallReplacedTokens,
    });

    expect(summary.startsWith(COMPACTION_HANDOFF_PREFIX)).toBe(true);
    expect(summary.endsWith(COMPACTION_HANDOFF_SUFFIX)).toBe(true);
    expect(summary).toContain("已核对接口参数");
    expect(estimateSummaryTokens(summary)).toBeLessThan(smallReplacedTokens);
  });

  it("generateHobCompactionResult 不传 maxTokens，输入输出两端脱敏，带消息时间，length 截断报错交上游兜底", async () => {
    const model = makeModel();
    const pastTs = Date.UTC(2026, 11, 10, 6, 30);
    const prep = makePreparation({
      messagesToSummarize: makePreparation().messagesToSummarize.map((m, i) => ({
        ...m,
        timestamp: pastTs + i * 60_000,
      })),
      previousSummary: `${HISTORICAL_TASK_HEADING}\n${NO_ACTIVE_TASK_TEXT}\n\n## 目标与当前状态\n旧阶段已完成（含旧口令 DB_PASSWORD=prev-secret-111）\n\n${RELEVANT_FILES_HEADING}\n- 读取：old.md`,
    });

    let capturedContext: Context | undefined;
    let capturedOptions: Record<string, unknown> | undefined;
    let nextReply: AssistantMessage = fauxAssistantMessage(
      "## 目标与当前状态\n更新后状态（模型回显了 sk-out-leak-888888 与 known-tok-xyz）\n\n## 已完成动作\n- 2026-12-10 已更新 · server/src/app.ts · 完成",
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
    });

    // 不设 maxTokens，关闭 cacheRetention
    expect(capturedOptions?.maxTokens).toBeUndefined();
    expect(capturedOptions?.cacheRetention).toBe("none");
    expect(capturedOptions?.reasoning).toBeUndefined();

    // 输入已脱敏、带会话时区时间戳，且旧确定性段已被剥离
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
    expect(sentAll).toContain("[2026-12-10 14:30]");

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

      // 3) 整理模型和会话模型都截断 -> 走确定性兜底摘要，同样带放回说明（只包一次）
      seenCompactModels.length = 0;
      faux.setResponses([
        () => fauxAssistantMessage("半截1", { stopReason: "length" }),
        () => fauxAssistantMessage("半截2", { stopReason: "length" }),
      ]);
      const third = await opened.session.compact();
      expect(seenCompactModels).toEqual(["hob-faux/upkeep-32k", "hob-faux/session-128k"]);
      expect(third.summary.startsWith(COMPACTION_HANDOFF_PREFIX)).toBe(true);
      expect(third.summary).toContain(FALLBACK_SUMMARY_BANNER);
      expect(third.summary.endsWith(COMPACTION_HANDOFF_SUFFIX)).toBe(true);
      expect(third.summary.split(COMPACTION_HANDOFF_PREFIX).length - 1).toBe(1);
      expect((third.details as any)?.hobCompaction).toMatchObject({
        mode: "fallback",
        fallbackReason: "truncated",
      });

      opened.session.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("端到端：整理模型与会话模型相同时失败不重试；resolveSummaryModel 耗时计入总超时预算", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hob-compact-same-"));
    try {
      const faux = fauxProvider({
        provider: "hob-faux",
        models: [{ id: "session-64k", contextWindow: 64_000, maxTokens: 8_192 }],
        tokensPerSecond: -1,
      });
      const host = new PiHost({
        home: dir,
        engineDir: join(dir, "engine"),
        nativeProviders: [faux.provider],
        retry: { maxRetries: 0, baseDelayMs: 1 },
        compaction: { idleTimeoutMs: 120, totalTimeoutMs: 120 },
      });

      let resolveDelayMs = 0;
      const opened = await host.open({
        file: join(dir, "session.jsonl"),
        cwd: dir,
        model: "hob-faux/session-64k",
        thinking: "off",
        systemPrompt: () => "你是测试助手。",
        tools: [],
        customTools: [],
        resolveSummaryModel: async (sessionModel) => {
          if (resolveDelayMs > 0) {
            await new Promise((r) => setTimeout(r, resolveDelayMs));
          }
          return sessionModel;
        },
      });

      let compactCallCount = 0;
      const origStream = opened.session.agent.streamFunction;
      opened.session.agent.streamFunction = (reqModel, ctx, req) => {
        if (opened.session.isCompacting) compactCallCount++;
        return origStream(reqModel, ctx, req);
      };

      for (let i = 0; i < 4; i++) {
        faux.setResponses([() => fauxAssistantMessage(`答复 ${i}：` + "答".repeat(16_000))]);
        await opened.session.prompt(`问题 ${i}：` + "问".repeat(4_000));
      }

      // 1) 同模型遇到临时错误（502）：只调用一次，不重试，直接中止且不改会话
      compactCallCount = 0;
      faux.setResponses([
        () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "API error (502): bad gateway" }),
      ]);
      await expect(opened.session.compact()).rejects.toThrow(/cancelled/i);
      expect(compactCallCount).toBe(1);
      expect(opened.manager.getEntries().filter((e) => e.type === "compaction")).toHaveLength(0);

      // 2) resolveSummaryModel 耗时超过 totalTimeoutMs：直接判超时中止，不再调摘要模型
      compactCallCount = 0;
      resolveDelayMs = 200;
      await expect(opened.session.compact()).rejects.toThrow(/cancelled/i);
      expect(compactCallCount).toBe(0);
      expect(opened.compactionGuard.snapshot().circuitKind).toBe("failure");

      opened.session.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("端到端：自动压缩路径（threshold）走 Hob 摘要与整理模型，且超时/临时错误/反缩水行为正确", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hob-compact-auto-"));
    try {
      const faux = fauxProvider({
        provider: "hob-faux",
        models: [
          { id: "session-64k", contextWindow: 64_000, maxTokens: 8_192 },
          { id: "upkeep-32k", contextWindow: 32_000, maxTokens: 4_096 },
        ],
        tokensPerSecond: -1,
      });
      const host = new PiHost({
        home: dir,
        engineDir: join(dir, "engine"),
        nativeProviders: [faux.provider],
        retry: { maxRetries: 0, baseDelayMs: 1 },
        compaction: { idleTimeoutMs: 120, totalTimeoutMs: 250 },
      });
      const upkeepModel = await host.model("hob-faux/upkeep-32k");
      const opened = await host.open({
        file: join(dir, "session.jsonl"),
        cwd: dir,
        model: "hob-faux/session-64k",
        thinking: "off",
        systemPrompt: () => "你是测试助手。",
        tools: [],
        customTools: [],
        resolveSummaryModel: () => upkeepModel,
      });

      let reportedInputTokens = 10_000;
      let hangCompaction = false;
      const seenCompactModels: string[] = [];
      const origStream = opened.session.agent.streamFunction;
      opened.session.agent.streamFunction = (reqModel, ctx, req) => {
        if (opened.session.isCompacting) {
          seenCompactModels.push(`${reqModel.provider}/${reqModel.id}`);
          if (hangCompaction) return createAssistantMessageEventStream();
          return origStream(reqModel, ctx, req);
        }
        const wrapped = createAssistantMessageEventStream();
        void (async () => {
          const inner = await origStream(reqModel, ctx, req);
          const patch = (msg: any) => ({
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
              const patched = patch(ev.message);
              wrapped.push({ ...ev, message: patched });
              wrapped.end(patched);
              return;
            }
            wrapped.push(ev);
          }
        })();
        return wrapped;
      };

      // 写入历史对话，使尾部切点可压缩
      for (let i = 0; i < 4; i++) {
        faux.setResponses([() => fauxAssistantMessage(`历史答复 ${i}：` + "答".repeat(16_000))]);
        await opened.session.prompt(`历史问题 ${i}：` + "问".repeat(4_000));
      }

      // 1) 真实输入 token 超过 64K 触发线（47_436）-> 自动触发 threshold 压缩（非手动 compact）
      reportedInputTokens = 50_000;
      faux.setResponses([
        () => fauxAssistantMessage("这一轮先回答，随后触发自动压缩。"),
        () => fauxAssistantMessage("## 当前状态与已取消事项\n自动压缩由整理模型完成。"),
      ]);
      await opened.session.prompt("继续处理任务");

      const compactions = opened.manager.getEntries().filter((e) => e.type === "compaction");
      expect(compactions).toHaveLength(1);
      expect(seenCompactModels).toEqual(["hob-faux/upkeep-32k"]);
      const autoSummary = (compactions[0] as any).summary as string;
      expect(autoSummary.startsWith(COMPACTION_HANDOFF_PREFIX)).toBe(true);
      expect(autoSummary.endsWith(COMPACTION_HANDOFF_SUFFIX)).toBe(true);
      expect(autoSummary).toContain("自动压缩由整理模型完成");

      // 2) 空闲超时：挂起流触发超时中止，不走兜底、不新增 compaction 条目
      reportedInputTokens = 10_000;
      for (let i = 4; i < 8; i++) {
        faux.setResponses([() => fauxAssistantMessage(`历史答复 ${i}：` + "答".repeat(16_000))]);
        await opened.session.prompt(`历史问题 ${i}：` + "问".repeat(4_000));
      }
      hangCompaction = true;
      await expect(opened.session.compact()).rejects.toThrow(/cancelled/i);
      expect(opened.manager.getEntries().filter((e) => e.type === "compaction")).toHaveLength(1);
      hangCompaction = false;

      opened.session.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("端到端：小会话压缩不触发反缩水，模型输出明显膨胀时仍触发反缩水拒绝", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hob-compact-small-"));
    try {
      const faux = fauxProvider({
        provider: "hob-faux",
        models: [{ id: "m-8k", contextWindow: 8_192, maxTokens: 2_048 }],
        tokensPerSecond: -1,
      });
      const host = new PiHost({
        home: dir,
        engineDir: join(dir, "engine"),
        nativeProviders: [faux.provider],
        retry: { maxRetries: 0, baseDelayMs: 1 },
      });
      const opened = await host.open({
        file: join(dir, "session.jsonl"),
        cwd: dir,
        model: "hob-faux/m-8k",
        thinking: "off",
        systemPrompt: () => "你是测试助手。",
        tools: [],
        customTools: [],
      });

      // 构造极小可压缩历史（仅略超 8K 尾部预算 1638 token，被压区约 300-600 token）
      for (let i = 0; i < 4; i++) {
        faux.setResponses([() => fauxAssistantMessage(`简短答复 ${i}：` + "答".repeat(1_200))]);
        await opened.session.prompt(`简短问题 ${i}：` + "问".repeat(800));
      }

      // 1) 模型正常写出紧凑摘要：确定性段自动收缩，整体小于被替换区，成功落盘且 ineffectiveCount=0
      faux.setResponses([() => fauxAssistantMessage("## 当前状态与已取消事项\n小会话整理完成。")]);
      const ok = await opened.session.compact();
      expect(ok.summary.startsWith(COMPACTION_HANDOFF_PREFIX)).toBe(true);
      expect(ok.summary).toContain("小会话整理完成");
      expect(opened.compactionGuard.snapshot().ineffectiveCount).toBe(0);

      // 2) 再补几轮后模型吐出超大摘要 -> 反缩水依然拦截并记 1 次无效
      for (let i = 4; i < 8; i++) {
        faux.setResponses([() => fauxAssistantMessage(`简短答复 ${i}：` + "答".repeat(1_200))]);
        await opened.session.prompt(`简短问题 ${i}：` + "问".repeat(800));
      }
      faux.setResponses([() => fauxAssistantMessage("## 当前状态与已取消事项\n" + "冗".repeat(20_000))]);
      await expect(opened.session.compact()).rejects.toThrow(/cancelled/i);
      expect(opened.compactionGuard.snapshot().ineffectiveCount).toBe(1);

      opened.session.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("端到端：模型摘要 → 兜底 → 模型摘要三次迭代，不重复放回说明/确定性段、不膨胀", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hob-compact-iter-fb-"));
    try {
      const faux = fauxProvider({
        provider: "hob-faux",
        models: [{ id: "m-64k", contextWindow: 64_000, maxTokens: 8_192 }],
        tokensPerSecond: -1,
      });
      const host = new PiHost({
        home: dir,
        engineDir: join(dir, "engine"),
        nativeProviders: [faux.provider],
        retry: { maxRetries: 0, baseDelayMs: 1 },
      });
      const opened = await host.open({
        file: join(dir, "session.jsonl"),
        cwd: dir,
        model: "hob-faux/m-64k",
        thinking: "off",
        systemPrompt: () => "你是测试助手。",
        tools: [],
        customTools: [],
      });

      const capturedCompactInputs: string[] = [];
      const origStream = opened.session.agent.streamFunction;
      opened.session.agent.streamFunction = (reqModel, ctx, req) => {
        if (opened.session.isCompacting) {
          capturedCompactInputs.push(JSON.stringify(ctx.messages));
        }
        return origStream(reqModel, ctx, req);
      };

      const addTurns = async (from: number, to: number) => {
        for (let i = from; i < to; i++) {
          faux.setResponses([() => fauxAssistantMessage(`第 ${i} 轮回复：` + "答".repeat(16_000))]);
          await opened.session.prompt(`第 ${i} 轮用户要求：` + "问".repeat(4_000));
        }
      };

      // 第 1 次：正常模型摘要
      await addTurns(0, 4);
      faux.setResponses([
        () => fauxAssistantMessage("## 当前状态与已取消事项\n阶段一已完成初始化\n\n## 已完成动作与已答问题\n- 已完成配置核对"),
      ]);
      const pass1 = await opened.session.compact();
      expect((pass1.details as any)?.hobCompaction?.mode).toBe("model");
      expect(pass1.summary.split(COMPACTION_HANDOFF_PREFIX).length - 1).toBe(1);

      // 第 2 次：模型截断触发兜底摘要（兜底里会带 ## Previous Summary 与放回说明）
      await addTurns(4, 8);
      faux.setResponses([() => fauxAssistantMessage("半截输出", { stopReason: "length" })]);
      const pass2 = await opened.session.compact();
      expect((pass2.details as any)?.hobCompaction?.mode).toBe("fallback");
      expect(pass2.summary.startsWith(COMPACTION_HANDOFF_PREFIX)).toBe(true);
      expect(pass2.summary).toContain(FALLBACK_SUMMARY_BANNER);
      expect(pass2.summary).toContain("## Previous Summary");
      expect(pass2.summary.split(COMPACTION_HANDOFF_PREFIX).length - 1).toBe(1);

      // 第 3 次：再次模型摘要（应解包第 2 次兜底里的 ## Previous Summary，剥离所有旧放回说明和旧确定性段）
      await addTurns(8, 12);
      faux.setResponses([
        () => fauxAssistantMessage("## 当前状态与已取消事项\n阶段三收尾中（已合并前两阶段）\n\n## 已完成动作与已答问题\n- 阶段一与阶段二均已收口"),
      ]);
      const pass3 = await opened.session.compact();
      expect((pass3.details as any)?.hobCompaction?.mode).toBe("model");

      // 检查喂给第 3 次模型的 <previous-summary> 输入：没有残留放回说明、兜底横幅、## Previous Summary、旧快照或旧原话段
      const pass3Input = capturedCompactInputs[capturedCompactInputs.length - 1] ?? "";
      expect(pass3Input).toContain("阶段一已完成初始化");
      expect(pass3Input).not.toContain("[较早对话摘要 · 仅供参考]");
      expect(pass3Input).not.toContain(FALLBACK_SUMMARY_BANNER);
      expect(pass3Input).not.toContain("## Previous Summary");
      expect(pass3Input).not.toContain(HISTORICAL_TASK_HEADING);
      expect(pass3Input).not.toContain(VERBATIM_USER_HEADING);

      // 检查第 3 次最终摘要：放回说明、任务快照、最近用户原话各只出现一次，且字数收敛不膨胀
      expect(pass3.summary.split(COMPACTION_HANDOFF_PREFIX).length - 1).toBe(1);
      expect(pass3.summary.split(COMPACTION_HANDOFF_SUFFIX).length - 1).toBe(1);
      expect(pass3.summary.split(HISTORICAL_TASK_HEADING).length - 1).toBe(1);
      expect(pass3.summary.split(VERBATIM_USER_HEADING).length - 1).toBe(1);
      expect(pass3.summary.length).toBeLessThan(pass1.summary.length + 600);

      opened.session.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
