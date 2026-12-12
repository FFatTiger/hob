// 票 411：排空期间的新回合先排队，超时就打断并续跑。
// 排空开始以后，用户消息、任务做完叫醒助手、转交结果送达、群成员回复都不再开始新的一轮：
// 消息本身照常存进对话、照常显示，只是不叫模型；重启以后照原来的顺序处理（recover 续跑）。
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

/** 重启用的新 PiHost：假模型和新的回复序列。 */
function restartPi(home: string, responses: ReturnType<typeof text>[], modelId = "faux-1") {
  const faux2 = fauxProvider({
    provider: "hob-faux",
    models: [{ id: modelId, contextWindow: 200_000 }],
    tokensPerSecond: 200_000,
  });
  faux2.setResponses(responses);
  return new PiHost({
    home,
    engineDir: join(home, "system", "engine"),
    nativeProviders: [faux2.provider],
    retry: { maxRetries: 1, baseDelayMs: 5 },
  });
}

describe("排空期间开始的新活（票 411：先排队，重启后续上）", () => {
  it("排空期间来了用户消息：存进对话但不开始新的一轮，重启后这条消息得到回复", async () => {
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

    // 先起一个任务把排空挂住：对话这边空闲着，用户消息发来才有「排着不叫模型」可验
    const jobGate = deferred<void>();
    faux.setResponses([
      async () => {
        await jobGate.promise;
        return call("report", { outcome: "done", result: "报表好了" });
      },
      text("交差了"),
    ]);
    const job = await server.runtime.jobs.start("hob", { title: "耗时任务", instruction: "生成报表" });
    await waitFor(() => server.runtime.jobs.hasActiveWork());

    let exitCalled = 0;
    expect(server.requestDrain(() => { exitCalled += 1; })).toBe(true);

    // 排空期间用户发来一条：消息存进对话、照常显示，只是不叫模型
    await server.runtime.router.send("hob", { text: "排空期间补充的一条" });
    expect(JSON.stringify(server.runtime.router.sessionEntries("hob"))).toContain("排空期间补充的一条");

    // 任务做完：叫醒的事件也排着（对话空闲，排着的回合都不在这里处理）
    jobGate.resolve();
    await server.runtime.jobs.waitIdle();
    expect(server.runtime.store.job(job.id)?.status).toBe("done");

    // 对话空闲（排着的回合没开）：排空退出
    await waitFor(() => exitCalled === 1);
    expect(server.runtime.router.hasActiveWork()).toBe(false);

    await server.close();

    // 模拟重启：排着的回合按顺序续上，各自得到回复
    const pi2 = restartPi(home, [text("排空期间那条的回复"), text("交差了")]);
    const restarted = await startHob({ home, port: 0, pi: pi2 });
    cleanups.push(async () => {
      await restarted.close();
    });
    await waitFor(() => JSON.stringify(restarted.runtime.router.sessionEntries("hob")).includes("排空期间那条的回复"));
    await waitFor(() => JSON.stringify(restarted.runtime.router.sessionEntries("hob")).includes("交差了"));
  });

  it("排空期间任务做完：叫醒助手的事件排着，重启以后助手接着处理并交代结果", async () => {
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
    ]);

    const job = await server.runtime.jobs.start("hob", { title: "耗时任务", instruction: "生成报表" });
    await waitFor(() => server.runtime.jobs.hasActiveWork());

    let exitCalled = 0;
    server.requestDrain(() => { exitCalled += 1; });
    expect(server.runtime.draining).toBe(true);
    expect(exitCalled).toBe(0);

    // 排空期间任务做完：结果作为事件送给助手，但不开新的一轮
    jobGate.resolve();
    await server.runtime.jobs.waitIdle();
    expect(server.runtime.store.job(job.id)?.status).toBe("done");

    // 对话空闲（叫醒的那一轮没开）：排空退出
    await waitFor(() => exitCalled === 1);
    expect(server.runtime.router.hasActiveWork()).toBe(false);
    // 事件正文已经存进会话（只是没叫模型）
    expect(JSON.stringify(server.runtime.router.sessionEntries("hob"))).toContain("耗时任务");

    await server.close();

    // 模拟重启：助手带着上下文接着处理这个事件，向用户交代结果
    const pi2 = restartPi(home, [text("耗时任务的报表做完了，结果在任务卡里")]);
    const restarted = await startHob({ home, port: 0, pi: pi2 });
    cleanups.push(async () => {
      await restarted.close();
    });
    await waitFor(() => JSON.stringify(restarted.runtime.router.sessionEntries("hob")).includes("耗时任务的报表做完了"));
  });

  it("排空期间转交结果送达：目标助手的那一轮排着，重启以后接着处理", async () => {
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

    const now = new Date().toISOString();
    server.runtime.store.saveDelegation({
      id: "dg-relay",
      from: "hob",
      to: "hob",
      text: "帮我写一份总结",
      createdAt: now,
      status: "running",
      jobIds: [],
      approvalIds: [],
    });

    server.requestDrain(() => undefined);
    expect(server.runtime.draining).toBe(true);

    // 排空期间转交结果送达：存进会话、不叫模型
    await server.runtime.router.relay("hob", "转自「Hob」：帮我写一份总结", "dg-relay");
    expect(JSON.stringify(server.runtime.router.sessionEntries("hob"))).toContain("帮我写一份总结");

    await server.close();

    // 模拟重启：目标助手接着处理转交的内容
    const pi2 = restartPi(home, [text("总结写好了")]);
    const restarted = await startHob({ home, port: 0, pi: pi2 });
    cleanups.push(async () => {
      await restarted.close();
    });
    await waitFor(() => JSON.stringify(restarted.runtime.router.sessionEntries("hob")).includes("总结写好了"));
  });

  it("排空期间新会话来了用户消息后触发 releaseSessions：消息已落盘不丢失，重启后仍得到回复", async () => {
    const { home, pi } = makeTempHome();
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

    server.requestDrain(() => undefined);
    expect(server.runtime.draining).toBe(true);

    // 模拟启动期间默认插件异步连上后触发 releaseSessions()：排空下排着队的新会话不能被释放、已写入的用户消息不能丢
    await server.runtime.router.send("hob", { text: "插件就绪前发来的那一条" });
    await waitFor(() => !server.runtime.router.hasActiveWork());
    server.runtime.router.releaseSessions();
    expect(JSON.stringify(server.runtime.router.sessionEntries("hob"))).toContain("插件就绪前发来的那一条");

    await server.close();

    const pi2 = restartPi(home, [text("重启后照常回复这一条")]);
    const restarted = await startHob({ home, port: 0, pi: pi2 });
    cleanups.push(async () => {
      await restarted.close();
    });
    await waitFor(() => JSON.stringify(restarted.runtime.router.sessionEntries("hob")).includes("重启后照常回复这一条"));
    expect(JSON.stringify(restarted.runtime.router.sessionEntries("hob"))).toContain("插件就绪前发来的那一条");
  });
});