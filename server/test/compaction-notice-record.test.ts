import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai";
import { setLocale } from "../../shared/i18n.ts";
import "../src/i18n/en/index.ts";
import { PiHost } from "../src/pi.ts";
import {
  briefCompactionError,
  compactionLogPath,
  compactionStartActivityLabel,
  decideCompactionNotice,
  readCompactionRecords,
} from "../src/compaction/index.ts";
import { IDLE_COMPACTION_IDLE_MS } from "../src/router.ts";
import { makeHob, text, waitFor } from "./helpers.ts";

afterEach(() => setLocale("zh-CN"));

describe("压缩用户提示规则（A51）", () => {
  it("状态行文案与中英文翻译正确", () => {
    setLocale("zh-CN");
    expect(compactionStartActivityLabel()).toBe("正在整理对话…");
    expect(briefCompactionError("Compaction timed out after 120000ms")).toBe("整理超时");
    expect(briefCompactionError("Nothing compressible in current context")).toBe("当前内容无法再压缩");

    setLocale("en");
    expect(compactionStartActivityLabel()).toBe("Organizing the conversation…");
    expect(briefCompactionError("Compaction timed out after 120000ms")).toBe("Organization timed out");
    expect(briefCompactionError("Nothing compressible in current context")).toBe(
      "Current content cannot be compressed further",
    );
  });

  it("routine 的模型摘要成功不刷屏，非 routine 成功留一行，兜底一律留一行", () => {
    // routine：常规 threshold / 后台闲置 / 定时任务回合 -> 不在对话留行
    expect(decideCompactionNotice({ outcome: "success", mode: "model", reason: "threshold" })).toBeUndefined();
    expect(decideCompactionNotice({ outcome: "success", mode: "model", reason: "manual", isIdle: true })).toBeUndefined();
    expect(
      decideCompactionNotice({ outcome: "success", mode: "model", reason: "overflow", isRoutineTurn: true }),
    ).toBeUndefined();
    expect(decideCompactionNotice({ outcome: "success", mode: "model" })).toBeUndefined();

    // 非 routine 成功 -> 留一行
    expect(decideCompactionNotice({ outcome: "success", mode: "model", reason: "overflow" })).toContain(
      "已自动整理较早内容",
    );
    expect(decideCompactionNotice({ outcome: "success", mode: "model", reason: "manual", isIdle: false })).toContain(
      "已整理较早的对话内容",
    );

    // 兜底（含 routine / 闲置 / 定时任务）-> 一律留一行
    for (const ctx of [
      { reason: "threshold" as const },
      { reason: "manual" as const, isIdle: true },
      { reason: "overflow" as const, isRoutineTurn: true },
    ]) {
      const line = decideCompactionNotice({ outcome: "success", mode: "fallback", ...ctx });
      expect(line).toContain("简版摘要");
      expect(line).toContain("细节请以当前文件和实际状态为准");
    }
  });

  it("失败提示规则：超时/反缩水/兜底失败/断路器首次告警留一行；用户取消、无操作、overflow 不重复刷屏", () => {
    expect(
      decideCompactionNotice({
        outcome: "failure",
        reason: "threshold",
        failure: { reason: "threshold", kind: "timeout", message: "Compaction timed out after 120000ms" },
      }),
    ).toContain("整理超时");

    expect(
      decideCompactionNotice({
        outcome: "failure",
        reason: "threshold",
        failure: { reason: "threshold", kind: "anti_growth", message: "not smaller" },
      }),
    ).toContain("整理后未能缩减内容");

    // 断路器首次告警留一行，同一窗口内不再重复
    const firstBreaker = decideCompactionNotice({
      outcome: "failure",
      reason: "threshold",
      failure: {
        reason: "threshold",
        kind: "gate_blocked",
        blockReason: "circuit_breaker",
        message: "Auto-compaction paused (circuit_breaker)",
      },
      breakerAlreadyNotified: false,
    });
    expect(firstBreaker).toContain("自动整理已暂时暂停");
    expect(
      decideCompactionNotice({
        outcome: "failure",
        reason: "threshold",
        failure: {
          reason: "threshold",
          kind: "gate_blocked",
          blockReason: "circuit_breaker",
          message: "Auto-compaction paused (circuit_breaker)",
        },
        breakerAlreadyNotified: true,
      }),
    ).toBeUndefined();

    // 用户取消、结构性无操作、overflow（交由 #78 统一处理）不在此处重复写提示
    expect(
      decideCompactionNotice({ outcome: "failure", reason: "manual", abortedByUser: true, rawError: "aborted" }),
    ).toBeUndefined();
    expect(
      decideCompactionNotice({
        outcome: "failure",
        reason: "threshold",
        failure: { reason: "threshold", kind: "structural_no_op", message: "Nothing compressible" },
      }),
    ).toBeUndefined();
    expect(
      decideCompactionNotice({ outcome: "failure", reason: "overflow", rawError: "Compaction failed" }),
    ).toBeUndefined();
  });
});

describe("压缩结构化记录（A52）", () => {
  it("记录文件紧邻会话文件（非 .jsonl），覆盖模型摘要、兜底摘要、失败与后续有效性核验，且不进模型上下文", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hob-compact-rec-"));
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
      compaction: { idleTimeoutMs: 40, totalTimeoutMs: 120 },
    });
    const sessionFile = join(dir, "router.jsonl");

    try {
      const opened = await host.open({
        file: sessionFile,
        cwd: dir,
        model: "hob-faux/m-64k",
        thinking: "off",
        systemPrompt: () => "你是一个测试助手。",
        tools: [],
        customTools: [],
      });

      // 拦截普通对话回复以注入受控真实 provider 输入 token
      let reportedInputTokens = 10_000;
      const origStream = opened.session.agent.streamFunction;
      let forceTimeout = false;
      opened.session.agent.streamFunction = (reqModel, context, request) => {
        if (opened.session.isCompacting && forceTimeout) {
          return createAssistantMessageEventStream();
        }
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
          wrapped.end(patchUsage(await inner.result()));
        })();
        return wrapped;
      };

      for (let i = 0; i < 4; i++) {
        faux.setResponses([() => fauxAssistantMessage(`答复 ${i}：` + "答".repeat(16_000))]);
        await opened.session.prompt(`问题 ${i}：` + "问".repeat(4_000));
      }

      // 1. 正常模型摘要压缩 -> 记录 summaryKind="model", outcome="committed", effective="pending"
      faux.setResponses([() => fauxAssistantMessage("## Goal\n正常精简摘要")]);
      await opened.session.compact();

      const logFile = compactionLogPath(sessionFile);
      expect(logFile.endsWith(".compaction.ndjson")).toBe(true);
      expect(existsSync(logFile)).toBe(true);

      let records = readCompactionRecords(sessionFile);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        reason: "manual",
        model: "hob-faux/m-64k",
        summaryKind: "model",
        outcome: "committed",
        effective: "pending",
      });
      expect(records[0]!.tokensBefore).toBeGreaterThan(0);
      expect(records[0]!.tokensAfter).toBeGreaterThan(0);
      expect(records[0]!.tokensAfter!).toBeLessThan(records[0]!.tokensBefore);
      expect(records[0]!.durationMs).toBeGreaterThanOrEqual(0);

      // 下一次助手回复返回真实输入 20_000 < 阈值 47_436 -> 回填 effective="effective"
      reportedInputTokens = 20_000;
      for (let i = 0; i < 4; i++) {
        faux.setResponses([() => fauxAssistantMessage(`后续答复 ${i}：` + "新".repeat(16_000))]);
        await opened.session.prompt(`后续问题 ${i}：` + "问".repeat(4_000));
      }
      records = readCompactionRecords(sessionFile);
      expect(records[0]).toMatchObject({
        effective: "effective",
        realInputTokensAfter: 20_000,
      });

      // 2. 摘要报错走确定性兜底 -> 记录 summaryKind="fallback", outcome="fallback", failureKind="model_error"
      faux.setResponses([() => fauxAssistantMessage("", { stopReason: "error", errorMessage: "API 503" })]);
      await opened.session.compact();
      records = readCompactionRecords(sessionFile);
      expect(records).toHaveLength(2);
      expect(records[1]).toMatchObject({
        reason: "manual",
        summaryKind: "fallback",
        outcome: "fallback",
        failureKind: "model_error",
        effective: "pending",
      });

      // 3. 超时失败 -> 记录 outcome="failed", failureKind="timeout", effective="not_applicable"，且不改 session.jsonl
      for (let i = 0; i < 4; i++) {
        faux.setResponses([() => fauxAssistantMessage(`再攒历史 ${i}：` + "攒".repeat(16_000))]);
        await opened.session.prompt(`再攒问题 ${i}：` + "问".repeat(4_000));
      }
      const entriesBeforeTimeout = opened.manager.getEntries().length;
      forceTimeout = true;
      await expect(opened.session.compact()).rejects.toThrow(/cancelled/i);
      forceTimeout = false;

      expect(opened.manager.getEntries().length).toBe(entriesBeforeTimeout);
      records = readCompactionRecords(sessionFile);
      expect(records).toHaveLength(3);
      expect(records[2]).toMatchObject({
        reason: "manual",
        summaryKind: "none",
        outcome: "failed",
        failureKind: "timeout",
        effective: "not_applicable",
      });

      // 确认记录文件不包含对话正文，且会话投影中没有任何记录条目
      const rawLog = readFileSync(logFile, "utf8");
      expect(rawLog).not.toContain("后续问题");
      expect(opened.manager.getEntries().some((e) => e.type === "custom" && e.customType === "hob.compaction.record")).toBe(
        false,
      );

      opened.session.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Router 端到端：兜底与失败在对话留一行提示，常规闲置成功不刷屏且状态行显示「正在整理对话…」", async () => {
    const hob = makeHob(
      {},
      { memory: "off", tokensPerSecond: -1, compaction: { idleTimeoutMs: 40, totalTimeoutMs: 120 } },
    );
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const activities: Array<string | null> = [];
      hob.runtime.bus.subscribe((event) => {
        if (event.type === "router-activity" && event.assistantId === "hob") {
          activities.push(event.activity?.label ?? null);
        }
      });

      for (let i = 0; i < 4; i++) {
        hob.faux.setResponses([text(`历史答复 ${i}：` + "答".repeat(32_000))]);
        await hob.runtime.router.send("hob", { text: `历史问题 ${i}：` + "问".repeat(4_000) });
        await hob.runtime.router.waitIdle("hob");
      }

      const state = await hob.runtime.router.ensure("hob");
      const model = hob.faux.models[0]!;
      vi.spyOn(state.session!, "getContextUsage").mockReturnValue({
        tokens: 180_000,
        contextWindow: model.contextWindow,
        percent: 90,
      });

      // 1) 闲置整理模型正常摘要：状态行显示「正在整理对话…」，对话不刷屏
      const notesBefore = hob.runtime.router.items("hob").items.filter((i) => i.kind === "note").length;
      hob.faux.setResponses([() => fauxAssistantMessage("## Goal\n正常精简摘要")]);
      await hob.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS);
      expect(activities).toContain("正在整理对话…");
      expect(hob.runtime.router.items("hob").items.filter((i) => i.kind === "note")).toHaveLength(notesBefore);

      // 2) 再攒几轮，闲置整理摘要被截断走兜底 -> 对话留一行简版摘要提示
      for (let i = 0; i < 4; i++) {
        hob.faux.setResponses([text(`新历史 ${i}：` + "新".repeat(32_000))]);
        await hob.runtime.router.send("hob", { text: `新问题 ${i}：` + "问".repeat(4_000) });
        await hob.runtime.router.waitIdle("hob");
      }
      hob.faux.setResponses([() => fauxAssistantMessage("半截", { stopReason: "length" })]);
      await hob.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS * 2);
      await waitFor(() =>
        hob.runtime.router
          .items("hob")
          .items.some((i) => i.kind === "note" && i.text.includes("改用简版摘要整理较早的对话")),
      );

      // 3) 再攒几轮，压缩超时失败 -> 对话留一行失败提示
      for (let i = 0; i < 4; i++) {
        hob.faux.setResponses([text(`三轮历史 ${i}：` + "三".repeat(32_000))]);
        await hob.runtime.router.send("hob", { text: `三轮问题 ${i}：` + "问".repeat(4_000) });
        await hob.runtime.router.waitIdle("hob");
      }
      const origStream = state.session!.agent.streamFunction;
      state.session!.agent.streamFunction = (reqModel, context, request) => {
        if (state.session!.isCompacting) return createAssistantMessageEventStream();
        return origStream(reqModel, context, request);
      };
      await hob.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS * 3);
      await waitFor(() =>
        hob.runtime.router
          .items("hob")
          .items.some((i) => i.kind === "note" && i.text.includes("自动整理对话未能完成（整理超时）")),
      );

      // 检查会话旁的记录文件存在且包含这 3 次记录
      const records = readCompactionRecords(hob.runtime.store.routerFile("hob"));
      expect(records.length).toBeGreaterThanOrEqual(3);
      expect(records.map((r) => r.outcome)).toEqual(expect.arrayContaining(["committed", "fallback", "failed"]));
    } finally {
      errSpy.mockRestore();
      hob.close();
    }
  });
});
