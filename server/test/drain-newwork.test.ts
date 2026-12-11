// 票 410 调查：排空期间还会开始哪些新活。
// 定时、巡查、备份这类后台活被 draining 挡住（见 drain.ts isRuntimeIdle 与各服务自己的判断），
// 但用户消息、任务做完叫醒助手这类「新一轮对话」不查 draining：排空会一直等它们做完。
// 正在说话时发来的消息不会打断，而是排进这一轮里继续说（router.deliver 的 steer 路径）。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { applyEngineEnv } from "../src/boot.ts";
import { startHob } from "../src/main.ts";
import { PiHost } from "../src/pi.ts";
import { defaultSettings } from "../src/settings.ts";
import { call, text, waitFor } from "./helpers.ts";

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
  const home = mkdtempSync(join(tmpdir(), "hob-drain-newwork-"));
  applyEngineEnv(process.env, home);
  const modelRef = `hob-faux/${fauxModelId}`;
  const defaults = defaultSettings("Asia/Shanghai");
  mkdirSync(join(home, "system"), { recursive: true });
  writeFileSync(
    join(home, "system", "settings.json"),
    JSON.stringify({
      revision: 1,
      settings: {
        general: { ...defaults.general, locale: "zh-CN" },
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

describe("排空期间开始的新活（票 410 问题 1）", () => {
  it("排空开始后的新消息开新一轮对话，排空等它和任务都结束才退出", async () => {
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

    const gateA = deferred<void>();
    const gateB = deferred<void>();
    const gateJob = deferred<void>();
    let workerCalls = 0;
    faux.setResponses([
      async () => {
        workerCalls += 1;
        await gateJob.promise;
        return call("report", { outcome: "done", result: "报表好了" });
      },
      async () => {
        await gateA.promise;
        return text("第一轮说完了");
      },
      async () => {
        await gateB.promise;
        return text("第二轮说完了");
      },
      text("收到任务结果"),
    ]);

    // 先起任务：它的第一次模型调用一定排在最前面，把队头（任务的那条）占住
    const job = await server.runtime.jobs.start("hob", { title: "耗时任务", instruction: "生成报表" });
    await waitFor(() => workerCalls === 1 && server.runtime.jobs.hasActiveWork());
    await server.runtime.router.send("hob", { text: "第一件" });
    await waitFor(() => server.runtime.router.isBusy("hob"));

    let exitCalled = 0;
    expect(server.requestDrain(() => { exitCalled += 1; })).toBe(true);

    // 第一轮说完：对话空闲了，但任务还挂着，排空继续等
    gateA.resolve();
    await waitFor(() => !server.runtime.router.isBusy("hob"));
    expect(exitCalled).toBe(0);

    // 排空期间用户又发来一条：开新一轮对话，排空要等它说完
    await server.runtime.router.send("hob", { text: "排空期间补充的一条" });
    await waitFor(() => server.runtime.router.isBusy("hob"));
    expect(exitCalled).toBe(0);

    gateB.resolve();
    await waitFor(() => !server.runtime.router.isBusy("hob"));
    // 对话都空闲了，任务还没做完：排空仍然不退出
    expect(exitCalled).toBe(0);

    gateJob.resolve();
    await server.runtime.jobs.waitIdle();
    expect(server.runtime.store.job(job.id)?.status).toBe("done");
    // 任务结果叫醒助手的那一轮也跑完，排空才退出
    await waitFor(() => exitCalled === 1);
    expect(server.runtime.router.hasActiveWork()).toBe(false);
    expect(server.runtime.jobs.hasActiveWork()).toBe(false);
  });

  it("排空期间跑着的任务做完：结果叫醒助手开新的一轮，排空等这一轮结束才退出", async () => {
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

    const jobGate = deferred<void>();
    faux.setResponses([
      async () => {
        await jobGate.promise;
        return call("report", { outcome: "done", result: "报表好了" });
      },
      text("交差了"),
      text("收到任务结果"),
    ]);

    const job = await server.runtime.jobs.start("hob", { title: "耗时任务", instruction: "生成报表" });
    await waitFor(() => server.runtime.jobs.hasActiveWork());

    let exitCalled = 0;
    server.requestDrain(() => { exitCalled += 1; });
    expect(server.runtime.draining).toBe(true);
    expect(exitCalled).toBe(0);

    // 排空期间任务做完：结果作为事件送给助手，开新的一轮对话
    jobGate.resolve();
    await server.runtime.jobs.waitIdle();
    expect(server.runtime.store.job(job.id)?.status).toBe("done");

    // 这一轮跑完之前排空不能退出；跑完之后才退出
    await waitFor(() => exitCalled === 1);
    expect(server.runtime.router.hasActiveWork()).toBe(false);
    const raw = JSON.stringify(server.runtime.router.sessionEntries("hob"));
    expect(raw).toContain("耗时任务");
  });
});