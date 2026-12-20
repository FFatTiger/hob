import { describe, expect, it } from "vitest";
import {
  SessionManager,
  SettingsManager,
  shouldCompact,
} from "@earendil-works/pi-coding-agent";
import {
  applyCompactionPolicyToSettings,
  computeCompactionSettings,
  computeCompactionThreshold,
  computeEffectiveInputWindow,
  computeTailBudget,
  computeTailSoftCeiling,
  shouldTriggerCompaction,
} from "../src/compaction/policy.ts";
import {
  findPendingToolRoundStart,
  prepareHobCompaction,
} from "../src/compaction/tail.ts";

const zeroUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function userMsg(text: string, timestamp: number) {
  return { role: "user" as const, content: [{ type: "text" as const, text }], timestamp };
}

function assistantText(text: string, timestamp: number) {
  return {
    role: "assistant" as const,
    content: [{ type: "text" as const, text }],
    api: "openai-completions" as const,
    provider: "hob-faux",
    model: "faux-1",
    usage: zeroUsage,
    stopReason: "stop" as const,
    timestamp,
  };
}

function assistantToolCalls(calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>, timestamp: number) {
  return {
    role: "assistant" as const,
    content: calls.map((call) => ({ type: "toolCall" as const, ...call })),
    api: "openai-completions" as const,
    provider: "hob-faux",
    model: "faux-1",
    usage: zeroUsage,
    stopReason: "toolUse" as const,
    timestamp,
  };
}

function toolResultMsg(toolCallId: string, toolName: string, text: string, timestamp: number) {
  return {
    role: "toolResult" as const,
    toolCallId,
    toolName,
    content: [{ type: "text" as const, text }],
    isError: false,
    timestamp,
  };
}

describe("压缩策略：按比例触发与尾部预算缩放（A01、A02、A04、A05）", () => {
  it("在不同上下文窗口（8K、64K、128K、200K、1M）下算出合理的触发点和尾部大小", () => {
    const cases = [
      // 8K（2K 输出）：有效窗口 6144，64K 下限触发后封顶在有效窗口 85% = 5222；尾部封顶在窗口 20% = 1638
      {
        name: "8K",
        limits: { contextWindow: 8_192, maxTokens: 2_048 },
        effectiveWindow: 6_144,
        threshold: 5_222,
        tailBudget: 1_638,
        tailSoftCeiling: 1_638,
      },
      // 64K（8K 输出）：有效窗口 55808，64K 下限触发后封顶在有效窗口 85% = 47436；尾部 10K，软上限封顶在 20% = 12800
      {
        name: "64K",
        limits: { contextWindow: 64_000, maxTokens: 8_192 },
        effectiveWindow: 55_808,
        threshold: 47_436,
        tailBudget: 10_000,
        tailSoftCeiling: 12_800,
      },
      // 128K（16K 输出）：有效窗口 111616，小窗口 0.75 = 83712；尾部 10K，软上限 15K
      {
        name: "128K",
        limits: { contextWindow: 128_000, maxTokens: 16_384 },
        effectiveWindow: 111_616,
        threshold: 83_712,
        tailBudget: 10_000,
        tailSoftCeiling: 15_000,
      },
      // 200K（64K 输出，典型 Claude）：有效窗口 136000，0.75 = 102000；尾部 10K，软上限 15K
      {
        name: "200K-64K",
        limits: { contextWindow: 200_000, maxTokens: 64_000 },
        effectiveWindow: 136_000,
        threshold: 102_000,
        tailBudget: 10_000,
        tailSoftCeiling: 15_000,
      },
      // 200K（16K 输出）：有效窗口 183616，0.75 = 137712；尾部 10K，软上限 15K
      {
        name: "200K-16K",
        limits: { contextWindow: 200_000, maxTokens: 16_384 },
        effectiveWindow: 183_616,
        threshold: 137_712,
        tailBudget: 10_000,
        tailSoftCeiling: 15_000,
      },
      // 1M（64K 输出）：>= 512K 回到 0.50，有效窗口 934464 -> 467232；尾部 2.5% = 25K，软上限 37.5K
      {
        name: "1M",
        limits: { contextWindow: 1_000_000, maxTokens: 65_536 },
        effectiveWindow: 934_464,
        threshold: 467_232,
        tailBudget: 25_000,
        tailSoftCeiling: 37_500,
      },
    ];

    for (const item of cases) {
      const resolved = computeCompactionSettings(item.limits);
      expect(resolved.effectiveWindow, `${item.name} effectiveWindow`).toBe(item.effectiveWindow);
      expect(resolved.thresholdTokens, `${item.name} thresholdTokens`).toBe(item.threshold);
      expect(resolved.tailBudget, `${item.name} tailBudget`).toBe(item.tailBudget);
      expect(resolved.tailSoftCeiling, `${item.name} tailSoftCeiling`).toBe(item.tailSoftCeiling);
      expect(resolved.tailBudget, `${item.name} tail <= 20% window`).toBeLessThanOrEqual(
        Math.floor(item.limits.contextWindow * 0.2),
      );
      expect(resolved.tailBudget, `${item.name} tail <= 50% threshold`).toBeLessThanOrEqual(
        Math.floor(resolved.thresholdTokens * 0.5),
      );
      expect(resolved.reserveTokens, `${item.name} reserveTokens`).toBe(
        item.limits.contextWindow - item.threshold,
      );
    }
  });

  it("支持可选绝对 token 上限（A02），且上限超过有效窗口 85% 时自动夹紧", () => {
    const limits = { contextWindow: 1_000_000, maxTokens: 65_536 };
    expect(computeCompactionThreshold(limits, { thresholdTokensCap: 200_000 })).toBe(200_000);
    expect(computeCompactionThreshold(limits, { thresholdTokensCap: 999_999 })).toBe(467_232);
    // 绝对上限比窗口小时，尾部预算也受「不超过触发线 50%」约束
    expect(computeTailBudget(1_000_000, 12_000)).toBe(6_000);
    expect(computeTailSoftCeiling(6_000, 1_000_000)).toBe(9_000);
  });

  it("maxTokens 缺失或大于等于窗口时回退整窗口，shouldTriggerCompaction 与 pi shouldCompact 一致", () => {
    expect(computeEffectiveInputWindow({ contextWindow: 128_000 })).toBe(128_000);
    expect(computeEffectiveInputWindow({ contextWindow: 8_192, maxTokens: 8_192 })).toBe(8_192);

    const settings = SettingsManager.inMemory({ compaction: { enabled: true } });
    applyCompactionPolicyToSettings(settings);
    const model128k = { provider: "p", id: "m128", contextWindow: 128_000, maxTokens: 16_384 };
    const model1m = { provider: "p", id: "m1m", contextWindow: 1_000_000, maxTokens: 65_536 };

    const s128 = settings.getCompactionSettings(model128k as never);
    expect(shouldCompact(83_712, 128_000, s128)).toBe(false);
    expect(shouldCompact(83_713, 128_000, s128)).toBe(true);
    expect(shouldTriggerCompaction(83_712, model128k)).toBe(false);
    expect(shouldTriggerCompaction(83_713, model128k)).toBe(true);

    // 换到大窗口模型后立即重算，不被旧小窗口的 0.75 污染
    const s1m = settings.getCompactionSettings(model1m as never);
    expect(shouldCompact(467_232, 1_000_000, s1m)).toBe(false);
    expect(shouldCompact(467_233, 1_000_000, s1m)).toBe(true);
    expect(s1m.keepRecentTokens).toBe(25_000);
  });
});

describe("尾部切点算法（A06、A13）", () => {
  it("8K 小窗口上能正常切出可压缩区域，尾部不超 20% 窗口", () => {
    const manager = SessionManager.inMemory();
    let t = 1_000;
    for (let i = 0; i < 6; i++) {
      manager.appendMessage(userMsg(`用户问题 ${i}：` + "文".repeat(1_200), t++));
      manager.appendMessage(assistantText(`助手回复 ${i}：` + "答".repeat(1_600), t++));
    }
    const prepared = prepareHobCompaction(manager.getBranch(), { contextWindow: 8_192, maxTokens: 2_048 });
    expect(prepared).toBeDefined();
    expect(prepared!.preparation.messagesToSummarize.length).toBeGreaterThanOrEqual(6);
    // 最后一条真实用户消息必须在保留区里
    const branch = manager.getBranch();
    const firstKeptIdx = branch.findIndex((entry) => entry.id === prepared!.preparation.firstKeptEntryId);
    const keptUsers = branch
      .slice(firstKeptIdx)
      .filter((entry) => entry.type === "message" && entry.message.role === "user");
    expect(keptUsers.length).toBeGreaterThanOrEqual(1);
    const lastUser = [...branch].reverse().find((entry) => entry.type === "message" && entry.message.role === "user")!;
    expect(keptUsers.at(-1)!.id).toBe(lastUser.id);
  });

  it("工具调用和工具结果绝不拆开（即使结果本身很大）", () => {
    const manager = SessionManager.inMemory();
    let t = 1_000;
    // 前两轮历史
    for (let i = 0; i < 3; i++) {
      manager.appendMessage(userMsg(`历史 ${i}：` + "问".repeat(4_000), t++));
      manager.appendMessage(assistantText(`答复 ${i}：` + "回".repeat(8_000), t++));
    }
    // 最新一轮包含一组工具调用 + 两个大结果 + 助手收口回复
    const lastUserId = manager.appendMessage(userMsg("请帮我检查文件", t++));
    const callId = manager.appendMessage(
      assistantToolCalls(
        [
          { id: "tc-1", name: "read", arguments: { path: "a.ts" } },
          { id: "tc-2", name: "read", arguments: { path: "b.ts" } },
        ],
        t++,
      ),
    );
    const res1Id = manager.appendMessage(toolResultMsg("tc-1", "read", "甲".repeat(20_000), t++));
    const res2Id = manager.appendMessage(toolResultMsg("tc-2", "read", "乙".repeat(20_000), t++));
    manager.appendMessage(assistantText("检查完了。", t++));

    const prepared = prepareHobCompaction(manager.getBranch(), { contextWindow: 128_000, maxTokens: 16_384 });
    expect(prepared).toBeDefined();
    const branch = manager.getBranch();
    const cutIdx = branch.findIndex((entry) => entry.id === prepared!.preparation.firstKeptEntryId);
    const keptIds = new Set(branch.slice(cutIdx).map((entry) => entry.id));

    // 最后一条用户消息以及整个工具组都在保留区，没有把 call 和 result 拆到两边
    expect(keptIds.has(lastUserId)).toBe(true);
    expect(keptIds.has(callId)).toBe(true);
    expect(keptIds.has(res1Id)).toBe(true);
    expect(keptIds.has(res2Id)).toBe(true);
  });

  it("多组工具调用在单回合内切分时也绝不把任何一组 toolCall 和 toolResult 拆开", () => {
    const manager = SessionManager.inMemory();
    let t = 1_000;
    // 单回合（模拟后台 Worker 任务）：1 条指令 + 4 组工具调用，每组都很长
    manager.appendMessage(userMsg("执行复杂任务", t++));
    const groups: Array<{ callId: string; resId: string }> = [];
    for (let i = 0; i < 4; i++) {
      const cId = manager.appendMessage(
        assistantToolCalls([{ id: `c-${i}`, name: "bash", arguments: { command: `step ${i}` } }], t++),
      );
      const rId = manager.appendMessage(toolResultMsg(`c-${i}`, "bash", "出".repeat(24_000), t++));
      groups.push({ callId: cId, resId: rId });
    }
    manager.appendMessage(assistantText("四步完成。", t++));

    const prepared = prepareHobCompaction(manager.getBranch(), { contextWindow: 128_000, maxTokens: 16_384 });
    expect(prepared).toBeDefined();
    expect(prepared!.preparation.isSplitTurn).toBe(true);
    const branch = manager.getBranch();
    const cutIdx = branch.findIndex((entry) => entry.id === prepared!.preparation.firstKeptEntryId);
    const keptIds = new Set(branch.slice(cutIdx).map((entry) => entry.id));

    // 对每一组工具调用：call 和 result 要么都在保留区，要么都在被压缩区
    for (const group of groups) {
      expect(keptIds.has(group.callId)).toBe(keptIds.has(group.resId));
    }
  });

  it("至少保留最近 N 条真实用户消息，且不把合成 custom_message 算成真实用户消息", () => {
    const manager = SessionManager.inMemory();
    let t = 1_000;
    const realUserIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      realUserIds.push(manager.appendMessage(userMsg(`真实用户 ${i}：` + "问".repeat(8_000), t++)));
      manager.appendCustomMessageEntry("hob.event", `后台事件 ${i}：` + "事".repeat(4_000), false);
      manager.appendMessage(assistantText(`回复 ${i}：` + "答".repeat(16_000), t++));
    }

    const prepared = prepareHobCompaction(
      manager.getBranch(),
      { contextWindow: 128_000, maxTokens: 16_384 },
      { minTailUserMessages: 2 },
    );
    expect(prepared).toBeDefined();
    const branch = manager.getBranch();
    const cutIdx = branch.findIndex((entry) => entry.id === prepared!.preparation.firstKeptEntryId);
    const keptIds = new Set(branch.slice(cutIdx).map((entry) => entry.id));

    // 最近 2 条真实用户消息（索引 3、4）都保留；更早的历史被压缩
    expect(keptIds.has(realUserIds[3]!)).toBe(true);
    expect(keptIds.has(realUserIds[4]!)).toBe(true);
    expect(keptIds.has(realUserIds[0]!)).toBe(false);
  });

  it("未读的工具结果不进摘要（A13），即使后面跟着 steer 用户消息或后台事件", () => {
    const manager = SessionManager.inMemory();
    let t = 1_000;
    // 早期历史（足够大，应当被压）
    for (let i = 0; i < 3; i++) {
      manager.appendMessage(userMsg(`早期 ${i}：` + "老".repeat(12_000), t++));
      manager.appendMessage(assistantText(`早期答 ${i}：` + "旧".repeat(20_000), t++));
    }
    // 当前轮：助手调了工具，结果刚回来，模型还没读；后面还插了一条 steer 和一条事件
    manager.appendMessage(userMsg("请查日志", t++));
    const pendingCallId = manager.appendMessage(
      assistantToolCalls([{ id: "pending-1", name: "bash", arguments: { command: "tail log" } }], t++),
    );
    const pendingResId = manager.appendMessage(
      toolResultMsg("pending-1", "bash", "关键未读日志：" + "志".repeat(48_000), t++),
    );
    manager.appendCustomMessageEntry("hob.event", "定时提醒到达", false);
    manager.appendMessage(userMsg("顺便看一下报错行号", t++));

    const branch = manager.getBranch();
    const prepared = prepareHobCompaction(branch, { contextWindow: 128_000, maxTokens: 16_384 });
    expect(prepared).toBeDefined();
    const cutIdx = branch.findIndex((entry) => entry.id === prepared!.preparation.firstKeptEntryId);
    const keptIds = new Set(branch.slice(cutIdx).map((entry) => entry.id));

    // 未读工具调用及其超大结果都不在摘要里，完整留在保留区
    expect(keptIds.has(pendingCallId)).toBe(true);
    expect(keptIds.has(pendingResId)).toBe(true);
    const summarizedText = JSON.stringify([
      ...prepared!.preparation.messagesToSummarize,
      ...prepared!.preparation.turnPrefixMessages,
    ]);
    expect(summarizedText).not.toContain("关键未读日志");
  });

  it("如果会话里只有未读工具轮、前面没有历史可压，返回 undefined（不压未读结果）", () => {
    const manager = SessionManager.inMemory();
    let t = 1_000;
    manager.appendMessage(
      assistantToolCalls([{ id: "only-pending", name: "read", arguments: { path: "big.txt" } }], t++),
    );
    manager.appendMessage(toolResultMsg("only-pending", "read", "大".repeat(60_000), t++));
    manager.appendMessage(userMsg("快看", t++));

    const branch = manager.getBranch();
    const prepared = prepareHobCompaction(branch, { contextWindow: 128_000, maxTokens: 16_384 });
    expect(prepared).toBeUndefined();
  });

  it("模型已经回复之后，上一组工具结果不再视为未读，允许被正常压缩", () => {
    const manager = SessionManager.inMemory();
    let t = 1_000;
    manager.appendMessage(userMsg("第一轮", t++));
    manager.appendMessage(
      assistantToolCalls([{ id: "read-1", name: "read", arguments: { path: "old.txt" } }], t++),
    );
    manager.appendMessage(toolResultMsg("read-1", "read", "旧工具输出：" + "旧".repeat(48_000), t++));
    manager.appendMessage(assistantText("我已经读完旧输出了。", t++));
    manager.appendMessage(userMsg("第二轮新问题", t++));
    manager.appendMessage(assistantText("第二轮回复", t++));

    const branch = manager.getBranch();
    const prepared = prepareHobCompaction(branch, { contextWindow: 128_000, maxTokens: 16_384 });
    expect(prepared).toBeDefined();
    expect(findPendingToolRoundStart([], 0, 0)).toBeUndefined();
    const summarizedText = JSON.stringify([
      ...prepared!.preparation.messagesToSummarize,
      ...prepared!.preparation.turnPrefixMessages,
    ]);
    expect(summarizedText).toContain("旧工具输出");
  });
});
