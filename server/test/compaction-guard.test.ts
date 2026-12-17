import { describe, expect, it } from "vitest";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  type Api,
  type Model,
} from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  CIRCUIT_BREAKER_COOLDOWN_MS,
  CompactionGuard,
  MAX_INEFFECTIVE_COMPACTIONS,
  prepareHobCompaction,
  runCompactWithTimeout,
  STRUCTURAL_NO_OP_BACKOFF_MS,
} from "../src/compaction/index.ts";

function makeModel(id = "m-128k", contextWindow = 128_000, maxTokens = 16_384): Model<Api> {
  return {
    id,
    name: id,
    api: "openai-completions",
    provider: "hob-faux",
    baseUrl: "http://127.0.0.1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens,
  } as Model<Api>;
}

function makeUsage(input: number, output = 100, cacheRead = 0, cacheWrite = 0) {
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function buildLongBranch(turns = 6) {
  const manager = SessionManager.inMemory();
  let t = 1_000;
  for (let i = 0; i < turns; i++) {
    manager.appendMessage({
      role: "user",
      content: [{ type: "text", text: `历史问题 ${i}：` + "问".repeat(4_000) }],
      timestamp: t++,
    });
    manager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: `历史回答 ${i}：` + "答".repeat(12_000) }],
      api: "openai-completions",
      provider: "hob-faux",
      model: "m-128k",
      usage: makeUsage(10_000, 100),
      stopReason: "stop",
      timestamp: t++,
    });
  }
  return manager;
}

describe("压缩防反复与断路器（A36、A37、A38、A39、A40）", () => {
  it("用下一次真实输入 token 判定无效压缩，连续 2 次触发断路器，到期后放行 1 次探测", () => {
    let clock = 10_000;
    const model = makeModel("m-128k", 128_000, 16_384); // 触发阈值 83_712
    const manager = SessionManager.inMemory();
    const guard = new CompactionGuard({ now: () => clock });

    // 第 1 次压缩提交后，下一次真实输入仍 >= 阈值 -> 无效计数 1（尚未跳闸）
    guard.recordCompactionCommitted("hob-faux/m-128k", 83_712);
    expect(
      guard.observeAssistantMessage(
        { stopReason: "stop", usage: makeUsage(70_000, 500, 20_000) }, // 真实输入 90_000 >= 83_712
        model,
        manager,
      ),
    ).toBe("ineffective");
    expect(guard.snapshot().ineffectiveCount).toBe(1);
    expect(guard.checkGate("threshold", "hob-faux/m-128k", 10).allowed).toBe(true);

    // 第 2 次压缩后真实输入仍 >= 阈值 -> 无效计数 2 -> 断路器跳闸（threshold 与 overflow 均暂停）
    guard.recordCompactionCommitted("hob-faux/m-128k", 83_712);
    expect(
      guard.observeAssistantMessage(
        { stopReason: "stop", usage: makeUsage(85_000, 200) },
        model,
        manager,
      ),
    ).toBe("ineffective");
    expect(guard.snapshot().ineffectiveCount).toBe(MAX_INEFFECTIVE_COMPACTIONS);
    expect(guard.checkGate("threshold", "hob-faux/m-128k", 10)).toEqual({
      allowed: false,
      blockReason: "circuit_breaker",
    });
    expect(guard.checkGate("overflow", "hob-faux/m-128k", 10)).toEqual({
      allowed: false,
      blockReason: "circuit_breaker",
    });
    // 手动压缩不受自动断路器拦截
    expect(guard.checkGate("manual", "hob-faux/m-128k", 10).allowed).toBe(true);

    // 重建 guard 从会话条目恢复后，冷却窗口仍生效
    const restored = new CompactionGuard({ now: () => clock });
    restored.restoreFromEntries(manager.getEntries(), "hob-faux/m-128k");
    expect(restored.checkGate("threshold", "hob-faux/m-128k", 10)).toEqual({
      allowed: false,
      blockReason: "circuit_breaker",
    });

    // 300 秒冷却到期后放行一次探测，计数降至 1
    clock += CIRCUIT_BREAKER_COOLDOWN_MS;
    const probe = guard.checkGate("threshold", "hob-faux/m-128k", 10);
    expect(probe).toEqual({ allowed: true, isProbe: true });
    expect(guard.snapshot().ineffectiveCount).toBe(1);

    // 探测依然无效 -> 1 次无效就立刻再次跳闸
    guard.recordCompactionCommitted("hob-faux/m-128k", 83_712);
    expect(
      guard.observeAssistantMessage({ stopReason: "stop", usage: makeUsage(90_000, 100) }, model, manager),
    ).toBe("ineffective");
    expect(guard.checkGate("threshold", "hob-faux/m-128k", 10).allowed).toBe(false);

    // 再过 300 秒放行探测，这次真实输入降到阈值以下 -> 计数清零
    clock += CIRCUIT_BREAKER_COOLDOWN_MS;
    expect(guard.checkGate("threshold", "hob-faux/m-128k", 10).allowed).toBe(true);
    guard.recordCompactionCommitted("hob-faux/m-128k", 83_712);
    expect(
      guard.observeAssistantMessage({ stopReason: "stop", usage: makeUsage(40_000, 500) }, model, manager),
    ).toBe("effective");
    expect(guard.snapshot().ineffectiveCount).toBe(0);
  });

  it("切换模型重置断路器；阈值压缩失败只暂停 threshold，overflow 可绕过失败冷却（A40）", () => {
    let clock = 50_000;
    const guard = new CompactionGuard({ now: () => clock });

    guard.recordFailure("threshold", "hob-faux/small", "Summarization hit length limit");
    expect(guard.checkGate("threshold", "hob-faux/small", 10)).toEqual({
      allowed: false,
      blockReason: "failure_cooldown",
    });
    // overflow 可以绕过失败冷却（A40 bypass_cooldown）
    expect(guard.checkGate("overflow", "hob-faux/small", 10).allowed).toBe(true);

    // 换模型立即恢复
    expect(guard.checkGate("threshold", "hob-faux/large", 10).allowed).toBe(true);
    expect(guard.snapshot().ineffectiveCount).toBe(0);
  });

  it("结构性无操作只设退避、不计无效；转录增长或退避到期后自动解除（A37）", () => {
    let clock = 1_000;
    const guard = new CompactionGuard({ now: () => clock });

    guard.recordStructuralNoOp(4);
    expect(guard.snapshot().ineffectiveCount).toBe(0);
    expect(guard.checkGate("threshold", "hob-faux/m-128k", 4)).toEqual({
      allowed: false,
      blockReason: "structural_backoff",
    });
    // 转录变长（条目数增加）后立即解除退避
    expect(guard.checkGate("threshold", "hob-faux/m-128k", 5).allowed).toBe(true);

    // 不增长则等退避时间到期后解除
    guard.recordStructuralNoOp(5);
    expect(guard.checkGate("threshold", "hob-faux/m-128k", 5).allowed).toBe(false);
    clock += STRUCTURAL_NO_OP_BACKOFF_MS;
    expect(guard.checkGate("threshold", "hob-faux/m-128k", 5).allowed).toBe(true);
  });

  it("一轮里最多尝试 N 次，且上一轮次没有进展时不再继续试（A39）", () => {
    const guard = new CompactionGuard({ maxAttemptsPerTurn: 3 });

    // 尝试 1：有效进展（条目减少且 token 下降 > 5%）
    expect(guard.checkGate("threshold", "hob-faux/m", 20, 100_000).allowed).toBe(true);
    guard.recordAttemptStart("threshold", 20, 100_000);
    guard.recordCompactionCommitted("hob-faux/m", 83_712, 10, 60_000);

    // 尝试 2：允许，但假设这一次既没减条目也没降够 5% token
    expect(guard.checkGate("threshold", "hob-faux/m", 10, 60_000).allowed).toBe(true);
    guard.recordAttemptStart("threshold", 10, 60_000);
    guard.recordCompactionCommitted("hob-faux/m", 83_712, 10, 58_500); // 只降了 2.5%

    // 尝试 3：因前一次无进展被挡住
    expect(guard.checkGate("threshold", "hob-faux/m", 10, 58_500)).toEqual({
      allowed: false,
      blockReason: "no_turn_progress",
    });

    // 本轮落定后，下一轮重新计数，最多 3 次
    guard.onTurnSettled();
    for (let i = 0; i < 3; i++) {
      expect(guard.checkGate("threshold", "hob-faux/m", 20 - i * 4, 100_000 - i * 20_000).allowed).toBe(true);
      guard.recordAttemptStart("threshold", 20 - i * 4, 100_000 - i * 20_000);
      guard.recordCompactionCommitted("hob-faux/m", 83_712, 16 - i * 4, 80_000 - i * 20_000);
    }
    expect(guard.checkGate("threshold", "hob-faux/m", 8, 40_000)).toEqual({
      allowed: false,
      blockReason: "turn_attempt_cap",
    });
  });

  it("反缩水校验：摘要大于等于被替换区域时判定违规（A36）", () => {
    const guard = new CompactionGuard();
    // 4000 字符约 1000 token
    expect(guard.isAntiGrowthViolation("摘".repeat(4_000), 1_000)).toBe(true);
    expect(guard.isAntiGrowthViolation("摘".repeat(4_400), 1_000)).toBe(true);
    expect(guard.isAntiGrowthViolation("摘".repeat(800), 1_000)).toBe(false);
  });
});

describe("压缩超时控制（A41）", () => {
  it("无流式进展时触发空闲超时，即使底层流忽略 AbortSignal 也能立刻中止且不改会话", async () => {
    const manager = buildLongBranch(6);
    const entriesBefore = manager.getEntries().length;
    const model = makeModel();
    const hobPrep = prepareHobCompaction(manager.getBranch(), model)!;
    expect(hobPrep).toBeDefined();

    // 永远卡住且忽略 signal 的假流
    const hungStream: StreamFn = () => {
      const stream = createAssistantMessageEventStream();
      return stream;
    };

    const controller = new AbortController();
    const start = Date.now();
    const outcome = await runCompactWithTimeout({
      preparation: hobPrep.preparation,
      model,
      signal: controller.signal,
      streamFn: hungStream,
      idleTimeoutMs: 40,
    });

    expect(outcome.timedOut).toBe("idle");
    expect(outcome.result).toBeUndefined();
    expect(Date.now() - start).toBeLessThan(400);
    expect(manager.getEntries().length).toBe(entriesBefore);
  });

  it("持续慢速滴流不断刷新空闲超时，写得再久也不中止，写完正常返回摘要", async () => {
    const manager = buildLongBranch(6);
    const model = makeModel();
    const hobPrep = prepareHobCompaction(manager.getBranch(), model)!;

    // 每 25ms 滴一段（永远小于 idleTimeoutMs = 80ms），总共滴 16 次（约 400ms，是空闲超时的 5 倍）后写完
    const timers: Array<ReturnType<typeof setInterval>> = [];
    const trickleStream: StreamFn = (reqModel, _ctx, options) => {
      const stream = createAssistantMessageEventStream();
      const partial = fauxAssistantMessage("", { stopReason: "stop" });
      partial.model = reqModel.id;
      partial.provider = reqModel.provider;
      stream.push({ type: "start", partial });
      stream.push({ type: "text_start", contentIndex: 0, partial });
      let ticks = 0;
      const timer = setInterval(() => {
        if (options?.signal?.aborted) {
          clearInterval(timer);
          return;
        }
        if (++ticks < 16) {
          stream.push({ type: "text_delta", contentIndex: 0, delta: "进展", partial });
          return;
        }
        clearInterval(timer);
        const msg = fauxAssistantMessage("## 当前状态与已取消事项\n慢模型写完的摘要");
        msg.model = reqModel.id;
        msg.provider = reqModel.provider;
        stream.push({ type: "done", reason: "stop", message: msg });
        stream.end(msg);
      }, 25);
      timer.unref?.();
      timers.push(timer);
      return stream;
    };

    try {
      const start = Date.now();
      const outcome = await runCompactWithTimeout({
        preparation: hobPrep.preparation,
        model,
        signal: new AbortController().signal,
        streamFn: trickleStream,
        idleTimeoutMs: 80,
      });

      expect(outcome.timedOut).toBeUndefined();
      expect(outcome.error).toBeUndefined();
      expect(outcome.result?.summary).toContain("慢模型写完的摘要");
      expect(Date.now() - start).toBeGreaterThan(300);
    } finally {
      for (const timer of timers) clearInterval(timer);
    }
  });
});
