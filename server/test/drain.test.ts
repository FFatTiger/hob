import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyEngineEnv } from "../src/boot.ts";
import { resolveDrainTimeoutMs } from "../src/config.ts";
import { DrainController } from "../src/drain.ts";
import { startHob, attachShutdownSignals } from "../src/main.ts";
import { PiHost } from "../src/pi.ts";
import { defaultSettings } from "../src/settings.ts";
import { call, makeHob, text, waitFor } from "./helpers.ts";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTempHome(fauxModelId = "faux-1") {
  const home = mkdtempSync(join(tmpdir(), "hob-drain-"));
  applyEngineEnv(process.env, home);
  const modelRef = `hob-faux/${fauxModelId}`;
  const defaults = defaultSettings("Asia/Shanghai");
  mkdirSync(join(home, "system"), { recursive: true });
  writeFileSync(
    join(home, "system", "settings.json"),
    JSON.stringify({
      revision: 1,
      settings: {
        general: {
          ...defaults.general,
          locale: "zh-CN",
          feed: { enabled: true, dailyLimit: 3, searchBudget: 30 },
          proactive: { enabled: true, intervalMinutes: 60, dailyLimit: 3, quietStart: "22:00", quietEnd: "08:00" },
        },
        providers: [],
        models: {
          roster: [{ ref: modelRef, note: "" }],
          conversation: { ref: modelRef, thinking: "off" },
          work: { ref: modelRef, thinking: "off" },
          suggest: null,
        },
        work: defaults.work,
      },
      memory: { provider: "off" },
    }),
  );
  const faux = fauxProvider({
    provider: "hob-faux",
    models: [{ id: fauxModelId, contextWindow: 200_000 }],
    tokensPerSecond: 200_000,
  });
  const pi = new PiHost({
    home,
    engineDir: join(home, "system", "engine"),
    nativeProviders: [faux.provider],
    retry: { maxRetries: 1, baseDelayMs: 5 },
  });
  return { home, faux, pi };
}

describe("排空后重启 (SIGUSR2 / DrainController)", () => {
  it("超时时间默认 30 分钟且支持配置项与环境变量覆盖", () => {
    expect(resolveDrainTimeoutMs({}, {})).toBe(30 * 60_000);
    expect(resolveDrainTimeoutMs({ drainTimeoutMinutes: 12 }, {})).toBe(12 * 60_000);
    expect(resolveDrainTimeoutMs({ drainTimeoutMinutes: 12 }, { HOB_DRAIN_TIMEOUT_MINUTES: "5" })).toBe(5 * 60_000);
    expect(resolveDrainTimeoutMs({ drainTimeoutMinutes: 12 }, { HOB_DRAIN_TIMEOUT_MINUTES: "5", HOB_DRAIN_TIMEOUT_MS: "1500" })).toBe(1500);
  });

  it("有对话轮次进行中时不退出，排空期间停发新后台活且用户消息排队不叫模型，轮次结束后退出、重启后续上并补跑定时", async () => {
    const { home, faux, pi } = makeTempHome();
    const prevEnvPassword = process.env.HOB_PASSWORD;
    process.env.HOB_PASSWORD = "test";
    const server = await startHob({ home, port: 0, pi });
    cleanups.push(async () => {
      await server.close();
      if (prevEnvPassword === undefined) delete process.env.HOB_PASSWORD;
      else process.env.HOB_PASSWORD = prevEnvPassword;
      rmSync(home, { recursive: true, force: true });
    });

    server.runtime.assistantLook.autoWrite = false;

    // 先起一个任务把排空挂住：对话这边空闲着，用户消息发来才是「排队」而不是插进正在跑的回合
    const jobGate = deferred<void>();
    let workerCalls = 0;
    let wakeCalls = 0;
    faux.setResponses([
      async () => {
        workerCalls += 1;
        await jobGate.promise;
        return call("report", { outcome: "done", result: "报表好了" });
      },
      async () => {
        wakeCalls += 1;
        return text("交差了");
      },
    ]);

    // 先准备一个已结束任务（测技能沉淀会被挡住）和一个定时任务（测到点会推迟到重启后补跑）
    server.runtime.store.saveJob({
      id: "job-ended",
      assistantId: "hob",
      title: "历史任务",
      instruction: "做完了",
      status: "done",
      createdAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      stats: { reads: 0, commands: 0, edits: 0 },
    });
    const routine = server.runtime.routines.create({
      assistantId: "hob",
      name: "排空期间到点的提醒",
      instruction: "检查并提醒",
      schedules: ["0 9 * * *"],
      once: true,
    });

    const job = await server.runtime.jobs.start("hob", { title: "耗时任务", instruction: "生成报表" });
    await waitFor(() => workerCalls === 1 && server.runtime.jobs.hasActiveWork());

    let exitCalled = 0;
    expect(server.requestDrain(() => { exitCalled += 1; })).toBe(true);
    expect(server.runtime.draining).toBe(true);
    // 重复请求排空被忽略
    expect(server.requestDrain(() => { exitCalled += 1; })).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(exitCalled).toBe(0);

    // 排空期间：定时任务不触发、主动联系不触发、动态巡查不触发、闲置整理不触发、技能沉淀不触发
    await server.runtime.routines.fire(routine.id);
    expect(server.runtime.store.routine(routine.id)?.active).toBe(true);
    expect(server.runtime.proactive.state().deferred.some((d) => d.routineId === routine.id)).toBe(true);

    await server.runtime.proactive.look();
    expect(server.runtime.proactive.state().lastLookAt).toBeUndefined();

    await server.runtime.feed.look();
    expect(server.runtime.feed.isBusy()).toBe(false);

    await server.runtime.router.compactIdleSessions();
    expect(() => server.runtime.jobs.startSediment("job-ended")).toThrow("服务正在准备重启");

    // 排空期间用户发来的新消息：存进对话、照常显示，只是不叫模型
    await server.runtime.router.send("hob", { text: "补充一句" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(wakeCalls).toBe(0);
    expect(JSON.stringify(server.runtime.router.sessionEntries("hob"))).toContain("补充一句");

    // 任务做完（report 不是终止工具，任务还会再叫一次模型收尾，这条回复是它的）；
    // 叫醒助手的事件排着不叫模型；对话空闲，排空才退出
    jobGate.resolve();
    await server.runtime.jobs.waitIdle();
    expect(server.runtime.store.job(job.id)?.status).toBe("done");
    await waitFor(() => exitCalled === 1);
    expect(server.runtime.router.hasActiveWork()).toBe(false);
    expect(server.runtime.jobs.hasActiveWork()).toBe(false);

    await server.close();
    // 排着的回合（用户消息和任务叫醒）都记进了关机记录，重启后续跑
    expect(existsSync(join(home, "system", "interrupted-turns.json"))).toBe(true);

    // 模拟重启：新实例启动时自动补跑排空期间被推迟的定时任务
    const faux2 = fauxProvider({
      provider: "hob-faux",
      models: [{ id: "faux-1", contextWindow: 200_000 }],
      tokensPerSecond: 200_000,
    });
    faux2.setResponses([text("补充一句在重启后得到了回复"), text("交差了"), text("重启后已补跑定时任务")]);
    const pi2 = new PiHost({
      home,
      engineDir: join(home, "system", "engine"),
      nativeProviders: [faux2.provider],
      retry: { maxRetries: 1, baseDelayMs: 5 },
    });
    const restarted = await startHob({ home, port: 0, pi: pi2 });
    cleanups.push(async () => { await restarted.close(); });

    await waitFor(() => JSON.stringify(restarted.runtime.router.sessionEntries("hob")).includes("补充一句在重启后得到了回复"));
    await waitFor(() => restarted.runtime.store.routine(routine.id)?.active === false);
    expect(restarted.runtime.store.routine(routine.id)?.stopReason).toBe("hit");
    expect(restarted.runtime.proactive.state().deferred).toEqual([]);
  });

  it("排空超时：到点打断并退出，日志写明正在忙的助手回合与任务；被打断的回合记下来，重启后续上", async () => {
    const hob = makeHob();
    cleanups.push(() => hob.close());

    const turnGate = deferred<void>();
    const jobGate = deferred<void>();
    let workerCalls = 0;
    hob.faux.setResponses([
      async () => {
        workerCalls += 1;
        await jobGate.promise;
        return call("report", { outcome: "done", result: "报表好了" });
      },
    ]);

    const routine = hob.runtime.routines.create({
      assistantId: "hob",
      name: "超时后补跑",
      instruction: "补充检查",
      schedules: ["0 10 * * *"],
      once: true,
    });

    await hob.runtime.jobs.start("hob", { title: "耗时报表", instruction: "生成报表" });
    await waitFor(() => hob.runtime.jobs.hasActiveWork() && workerCalls === 1);

    hob.faux.setResponses([
      async () => {
        await turnGate.promise;
        return text("收到");
      },
      text("汇总完毕"),
    ]);
    await hob.runtime.router.send("hob", { text: "顺便问个问题" });
    await waitFor(() => hob.runtime.router.isBusy("hob"));

    const logs: { info: string[]; warn: string[] } = { info: [], warn: [] };
    const drain = new DrainController(hob.runtime, {}, {
      info: (m) => logs.info.push(m),
      warn: (m) => logs.warn.push(m),
    });

    let exitCount = 0;
    drain.requestDrain(() => { exitCount += 1; }, { timeoutMs: 120, pollMs: 25 });
    expect(hob.runtime.draining).toBe(true);

    // 排空期间到点的定时被推迟
    await hob.runtime.routines.fire(routine.id);
    expect(hob.runtime.store.routine(routine.id)?.active).toBe(true);

    // 到点：打断并退出（回合停在步骤边界，可能要等一会儿）
    await waitFor(() => exitCount === 1, 30_000);
    expect(logs.warn.length).toBe(1);
    expect(logs.warn[0]).toContain("打断并退出");
    expect(logs.warn[0]).toContain("助手「Hob」");
    expect(logs.warn[0]).toContain("任务「耗时报表」");
    // 被打断的回合记进了关机记录
    expect(existsSync(join(hob.home, "system", "interrupted-turns.json"))).toBe(true);

    // 放行原来在跑的：这一轮已经被打断，剩下的交给重启
    jobGate.resolve();
    turnGate.resolve();
    drain.stop();

    // 模拟重启：被打断的那一轮续上，推迟的定时补跑
    const faux2 = fauxProvider({
      provider: "hob-faux",
      models: [{ id: "faux-1", contextWindow: 200_000 }],
      tokensPerSecond: 200_000,
    });
    faux2.setResponses([text("收到"), text("重启后已补跑定时任务")]);
    const pi2 = new PiHost({
      home: hob.home,
      engineDir: join(hob.home, "system", "engine"),
      nativeProviders: [faux2.provider],
      retry: { maxRetries: 1, baseDelayMs: 5 },
    });
    const restarted = await startHob({ home: hob.home, port: 0, pi: pi2 });
    cleanups.push(async () => { await restarted.close(); });

    await waitFor(() => JSON.stringify(restarted.runtime.router.sessionEntries("hob")).includes("收到"));
    await waitFor(() => restarted.runtime.store.routine(routine.id)?.active === false);
    expect(restarted.runtime.store.routine(routine.id)?.stopReason).toBe("hit");
  });

  it("立即关闭（SIGINT/SIGTERM 路径）仍记录被打断的回合，行为不变", async () => {
    const { home, faux, pi } = makeTempHome();
    const prevEnvPassword = process.env.HOB_PASSWORD;
    process.env.HOB_PASSWORD = "test";
    const server = await startHob({ home, port: 0, pi });
    cleanups.push(async () => {
      if (prevEnvPassword === undefined) delete process.env.HOB_PASSWORD;
      else process.env.HOB_PASSWORD = prevEnvPassword;
      rmSync(home, { recursive: true, force: true });
    });

    const gate = deferred<void>();
    faux.setResponses([
      async () => {
        await gate.promise;
        return text("来不及说完");
      },
    ]);

    await server.runtime.router.send("hob", { text: "正在说一半" });
    await waitFor(() => server.runtime.router.isBusy("hob"));

    await server.close();
    gate.resolve();
    expect(existsSync(join(home, "system", "interrupted-turns.json"))).toBe(true);
  });

  it("attachShutdownSignals 收到 SIGUSR2 时走排空退出流程，空闲时立即退出", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    let drainCb: (() => void) | undefined;
    const closeSpy = vi.fn().mockResolvedValue(undefined);
    const fakeServer = {
      port: 0,
      runtime: {} as never,
      close: closeSpy,
      requestDrain: (onExit?: () => void) => {
        drainCb = onExit;
        return true;
      },
    };
    const detach = attachShutdownSignals(fakeServer);
    cleanups.push(() => {
      detach();
      exitSpy.mockRestore();
    });

    process.emit("SIGUSR2");
    expect(drainCb).toBeTypeOf("function");
    expect(closeSpy).not.toHaveBeenCalled();

    drainCb!();
    await waitFor(() => exitSpy.mock.calls.length === 1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);
  });
});
