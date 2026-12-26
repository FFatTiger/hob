import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodingAgentAccess } from "../../shared/computers.ts";
import type { HobEvent, JobStep } from "../../shared/types.ts";
import { answerApproval, answerCard } from "../src/actions.ts";
import { diffText } from "../src/agent-session.ts";
import { CODING_AGENTS } from "../src/computers/coding-agents.ts";
import type { ComputerInfo, ComputerLink, ComputerSpawnOptions } from "../src/computers/hub.ts";
import { nowBlock } from "../src/now.ts";
import { buildSystemPrompt } from "../src/prompt.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import type { SandboxChild } from "../src/sandbox/index.ts";
import { readSettingsArea } from "../src/settings-areas.ts";
import { visibleSkills } from "../src/skills.ts";
import { makeHob, text, waitFor } from "./helpers.ts";
import { fileOf, readFileSync as readStoredFile } from "./stored-files.ts";

const FAKE_AGENT_PATH = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeStaticChild(reply: { code?: number; stdout?: string; stderr?: string }): SandboxChild {
  const child = new EventEmitter() as unknown as SandboxChild & EventEmitter;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  Object.assign(child, { pid: 9999, stdin: null, stdout, stderr, exitCode: null, signalCode: null, kill: () => true });
  queueMicrotask(() => {
    if (reply.stdout) stdout.write(reply.stdout);
    if (reply.stderr) stderr.write(reply.stderr);
    stdout.end();
    stderr.end();
    const code = reply.code ?? 0;
    (child as { exitCode: number | null }).exitCode = code;
    child.emit("exit", code, null);
    child.emit("close", code, null);
  });
  return child;
}

interface FakeComputerHarness {
  id: string;
  projectDir: string;
  dataDir: string;
  stateFile: string;
  link: ComputerLink;
  writtenFiles: Map<string, Buffer>;
  spawnedChildren: SandboxChild[];
  setMode: (mode: string) => void;
  setNoFullAccess: (noFull: boolean) => void;
  readAgentEvents: () => Record<string, unknown>[];
  disconnectActiveChild: () => void;
}

function attachFakeComputer(
  hob: ReturnType<typeof makeHob>,
  options: { name?: string; mode?: string; enableClaude?: boolean; online?: boolean; noFullAccess?: boolean } = {},
): FakeComputerHarness {
  const root = mkdtempSync(join(tmpdir(), "hob-fake-computer-"));
  tempDirs.push(root);
  const projectDir = join(root, "project");
  const dataDir = join(root, "data");
  const stateFile = join(root, "agent-state.json");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  let mode = options.mode ?? "basic";
  let noFullAccess = Boolean(options.noFullAccess);
  const writtenFiles = new Map<string, Buffer>();
  const spawnedChildren: SandboxChild[] = [];
  let activeAgentChild: SandboxChild | undefined;

  const info: ComputerInfo = {
    hostname: options.name ?? "studio",
    platform: "linux",
    shell: "bash",
    user: "tester",
    home: root,
    version: "2.0.0",
    data: dataDir,
  };

  const link: ComputerLink = {
    info,
    spawn(file: string, args: readonly string[], spawnOpts: ComputerSpawnOptions): SandboxChild {
      if (file === "sh" && args[1] === "command -v claude") return makeStaticChild({ stdout: "/usr/local/bin/claude\n" });
      if (file === "sh" && args[1] === "command -v codex") return makeStaticChild({ stdout: "/usr/local/bin/codex\n" });
      if (file === "/usr/local/bin/claude" && args[0] === "--version") return makeStaticChild({ stdout: "2.1.354 (Claude Code)\n" });
      if (file === "/usr/local/bin/claude" && args[0] === "auth") return makeStaticChild({ stdout: JSON.stringify({ loggedIn: true }) });
      if (file === "/usr/local/bin/codex" && args[0] === "--version") return makeStaticChild({ stdout: "codex-cli 0.166.0\n" });
      if (file === "/usr/local/bin/codex" && args[0] === "login") return makeStaticChild({ code: 0, stdout: "Logged in\n" });
      if (file === "node" && args[0] === "-e") {
        return makeStaticChild({ stdout: JSON.stringify({ nodeVersion: "22.14.0", major: 22, entry: FAKE_AGENT_PATH }) });
      }
      if (file === "node" && args[0] === FAKE_AGENT_PATH) {
        const real = spawn(process.execPath, [FAKE_AGENT_PATH], {
          cwd: spawnOpts.cwd || projectDir,
          env: {
            ...process.env,
            ...spawnOpts.env,
            FAKE_AGENT_MODE: mode,
            FAKE_AGENT_STATE: stateFile,
            ...(noFullAccess ? { FAKE_AGENT_NO_FULL: "1" } : {}),
          },
          stdio: ["pipe", "pipe", "pipe"],
        }) as unknown as SandboxChild;
        spawnedChildren.push(real);
        activeAgentChild = real;
        return real;
      }
      return makeStaticChild({ code: 1, stderr: `unexpected command: ${file} ${args.join(" ")}` });
    },
    tool: async () => ({}),
    stat: async (path: string) => {
      if (path === projectDir || existsSync(path)) return { kind: "dir", real: path };
      return { kind: "none" };
    },
    readFile: async () => Buffer.alloc(0),
    writeFile: async (path: string, data: Buffer | Readable) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.concat(await Array.fromAsync(data as AsyncIterable<Buffer>));
      writtenFiles.set(path, buf);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, buf);
    },
    connect: async () => { throw new Error("unused"); },
    expose: async () => 0,
    freePort: async () => 0,
  };

  const pairing = hob.runtime.computers.startPairing("http://127.0.0.1:30148");
  const paired = hob.runtime.computers.pair({ code: pairing.code, hostname: options.name ?? "studio", platform: "linux" })!;
  const isOnline = options.online !== false;
  vi.spyOn(hob.runtime.computers.hub, "link").mockImplementation((id) => (id === paired.id && isOnline ? link : undefined));

  if (options.enableClaude !== false) {
    // 直接通过 patch 开启 claude（fake link 已标记安装好）
    void hob.runtime.computers.patch(paired.id, { name: options.name ?? "书房", agents: { claude: "full" } });
  }

  return {
    id: paired.id,
    projectDir,
    dataDir,
    stateFile,
    link,
    writtenFiles,
    spawnedChildren,
    setMode: (next) => { mode = next; },
    setNoFullAccess: (next) => { noFullAccess = next; },
    readAgentEvents: () => {
      const file = `${stateFile}.events.jsonl`;
      if (!existsSync(file)) return [];
      return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    },
    disconnectActiveChild: () => {
      if (!activeAgentChild) return;
      activeAgentChild.lost = true;
      activeAgentChild.kill("SIGKILL");
    },
  };
}

function routerEvents(hob: ReturnType<typeof makeHob>, assistantId: string): string[] {
  const raw = readStoredFile(fileOf(hob.runtime.store.routerLog(assistantId)), "utf8");
  return raw
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      const entry = JSON.parse(line) as { type?: string; customType?: string; content?: unknown };
      if (entry.type !== "custom_message" || entry.customType !== "hob.event" || typeof entry.content !== "string") return [];
      const at = entry.content.indexOf("[hob-event] ");
      return at < 0 ? [] : [entry.content.slice(at + "[hob-event] ".length)];
    });
}

describe("外部编程助手任务（ACP）", () => {
  it("批准卡上的改动：没变的行只当上下文，太长只给开头", () => {
    expect(diffText([{ oldText: "a\nb\nc\n", newText: "a\nB\nc\n" }])).toBe("```diff\n  a\n- b\n+ B\n  c\n```");
    expect(diffText([{ oldText: null, newText: "x\n```\n" }])).toBe("````diff\n+ x\n+ ```\n````");
    expect(diffText([{ newText: "x\n".repeat(70) }])).toContain("… (+10)");
    expect(diffText([])).toBe("");
  });

  it("端到端执行：两句话、读改写跑命令、步骤与日志推导一致、结果事件与附件、禁用回顾", async () => {
    const hob = makeHob();
    try {
      const comp = attachFakeComputer(hob, { name: "书房", mode: "basic" });
      await hob.runtime.computers.patch(comp.id, { name: "书房", agents: { claude: "full" } });

      // 准备一个 Hob 侧附件
      const localAttach = join(hob.home, "assistants", "hob", "work", "spec.txt");
      mkdirSync(dirname(localAttach), { recursive: true });
      writeFileSync(localAttach, "参考规格说明");

      hob.faux.setResponses([text("收到了，我来转告你。")]);

      const liveSteps = new Map<string, JobStep>();
      const partials: string[] = [];
      const off = hob.runtime.bus.subscribe((ev: HobEvent) => {
        if (ev.type !== "job_step") return;
        liveSteps.set(ev.step.id, ev.step);
        if (ev.step.running && ev.step.output) partials.push(ev.step.output);
      });

      const job = await hob.runtime.jobs.start("hob", {
        title: "修改应用代码",
        instruction: "把 src/app.ts 里的 n 改成 2 并跑测试。",
        cwd: `${comp.id}:${comp.projectDir}`,
        files: [localAttach],
        agent: `claude@${comp.id}`,
      });

      expect(job.agent).toEqual({ id: "claude", name: "Claude Code", computer: "书房" });
      expect(job.model).toBeUndefined();
      expect(job.thinking).toBeUndefined();

      await hob.runtime.jobs.waitIdle();
      await hob.runtime.router.waitIdle("hob");
      off();

      const ended = hob.runtime.store.job(job.id)!;
      expect(ended.status).toBe("done");
      expect(ended.summary).toBe("已经把 src/app.ts 改好，新建了 note.txt，测试全部通过。");
      expect(ended.agent?.session).toBe("sess-1");
      expect(ended.contextPercent).toBe(20);
      // 外部账号用量不计入 Hob
      expect(ended.usage).toBeUndefined();

      // 附带文件已送到远端电脑并写进发给它的第一句话
      const expectedRemote = `${comp.dataDir}/agents/files/${job.id}/spec.txt`;
      expect(comp.writtenFiles.get(expectedRemote)?.toString("utf8")).toBe("参考规格说明");
      const promptEvent = comp.readAgentEvents().find((e) => e.type === "session/prompt");
      expect(String(promptEvent?.text)).toContain(expectedRemote);
      expect(String(promptEvent?.text)).toContain("你在后台做这件事，用户不在旁边，看不到你的过程");

      // 握手参数不声明 fs / terminal / elicitation，env 带 CLAUDE_CODE_EXECUTABLE
      const initEv = comp.readAgentEvents().find((e) => e.type === "initialize");
      expect(initEv?.clientInfo).toMatchObject({ name: "hob", title: "Hob" });
      const caps = initEv?.clientCapabilities as { fs?: { readTextFile?: boolean; writeTextFile?: boolean }; terminal?: boolean; elicitation?: unknown };
      expect(Boolean(caps?.fs?.readTextFile)).toBe(false);
      expect(Boolean(caps?.fs?.writeTextFile)).toBe(false);
      expect(Boolean(caps?.terminal)).toBe(false);
      expect(caps?.elicitation).toBeUndefined();
      const newEv = comp.readAgentEvents().find((e) => e.type === "session/new");
      expect(newEv?.envExec).toBe("/usr/local/bin/claude");

      // 重新从日志推导出的步骤与实时步骤一致（名字、参数、电脑归属）
      const derived = hob.runtime.jobs.transcript(job.id);
      const simplify = (steps: JobStep[]) =>
        steps.map((s) => ({
          kind: s.kind,
          from: s.from,
          name: s.name,
          args: s.args,
          text: s.text,
          output: s.output,
          computer: s.computer,
          isError: Boolean(s.isError),
        }));

      const liveArr = [...liveSteps.values()];
      expect(simplify(derived)).toEqual(simplify(liveArr));

      const tools = derived.filter((s) => s.kind === "tool");
      expect(tools.map((s) => s.name)).toEqual(["read", "edit", "write", "bash"]);
      expect(tools[0]!.args).toEqual({ path: "src/app.ts" });
      expect(tools[1]!.args).toEqual({ path: "src/app.ts", edits: [{ oldText: "export const n = 1;", newText: "export const n = 2;" }] });
      expect(tools[2]!.args).toEqual({ path: "note.txt", contentLength: 5 });
      expect(tools[3]!.args).toEqual({ command: "npm test" });
      expect(tools[0]!.output).toBe("export const n = 1;");
      expect(tools[3]!.output).toBe("all tests passed");
      // 命令跑着的时候就能看到输出，这一步仍显示为进行中；命令的说明文字不当成输出
      expect(partials).toEqual(["all tests ", "all tests passed"]);
      for (const step of tools) {
        expect(step.computer).toEqual({ id: comp.id, name: "书房" });
      }

      // 助手收到结果事件，开头是「「助手名」交给 Claude Code 的任务「标题」」
      const evs = routerEvents(hob, "hob");
      expect(evs.some((e) => e.startsWith(`「Hob」交给 Claude Code 的任务「修改应用代码」（${job.id}）已完成`))).toBe(true);
      expect(evs.some((e) => e.includes("review_job"))).toBe(false);

      // 回顾不对编程助手开放
      expect(() => hob.runtime.jobs.startSediment(job.id)).toThrow("不支持回顾沉淀");
    } finally {
      hob.close();
    }
  });

  it("批准卡直接给用户不叫助手；用户选不允许回传正确 optionId；等待中用户说话排队在轮末发送", async () => {
    const hob = makeHob();
    try {
      const comp = attachFakeComputer(hob, { name: "书房", mode: "permission" });
      await hob.runtime.computers.patch(comp.id, { name: "书房", agents: { claude: "ask" } });
      hob.faux.setResponses([text("已收到最终结果。")]);

      const routerEventSpy = vi.spyOn(hob.runtime.router, "event");
      const pushed = vi.spyOn(hob.runtime.push, "send").mockResolvedValue(undefined as never);

      const job = await hob.runtime.jobs.start("hob", {
        title: "跑测试",
        instruction: "请跑测试",
        cwd: `${comp.id}:${comp.projectDir}`,
        agent: `claude@${comp.id}`,
      });

      // 等批准卡出现
      await waitFor(() => hob.runtime.store.pendingApprovals().some((a) => a.jobId === job.id));
      const approval = hob.runtime.store.pendingApprovals().find((a) => a.jobId === job.id)!;
      expect(approval.agentAsk).toBe(true);
      expect(approval.title).toBe("允许 Claude Code 运行这条命令？");
      // 直接问用户的卡：重开页面还在，算进「等你处理」，并且发通知
      expect(hob.runtime.router.bootstrap().approvals.some((a) => a.id === approval.id)).toBe(true);
      expect(pushed).toHaveBeenCalled();
      expect(approval.detail).toContain("npm test");
      expect(approval.detail).toContain("书房");
      expect(approval.options).toEqual([
        { key: "A", label: "允许一次" },
        { key: "B", label: "允许，同类操作不再询问" },
        { key: "C", label: "不允许" },
      ]);
      expect(hob.runtime.store.job(job.id)?.status).toBe("waiting");
      // 助手没有被叫起来
      expect(routerEventSpy).not.toHaveBeenCalled();

      // 等待批准期间用户给任务发一句话：不算批准，排着在第一轮结束后交给它
      await hob.runtime.jobs.reply(job.id, "顺便看看 README", "user");
      expect(hob.runtime.store.approval(approval.id)?.status).toBe("pending");

      // 用户点击「不允许」（C）
      const answered = await answerApproval(hob.runtime, approval.id, { key: "C" });
      expect(answered.status).toBe(200);

      await hob.runtime.jobs.waitIdle();
      await hob.runtime.router.waitIdle("hob");

      const events = comp.readAgentEvents();
      const permEv = events.find((e) => e.type === "permission_result");
      expect(permEv?.outcome).toEqual({ outcome: "selected", optionId: "opt-reject-once" });

      // 排队的那句话在第一轮结束后作为第二轮发给了它
      const prompts = events.filter((e) => e.type === "session/prompt");
      expect(prompts).toHaveLength(2);
      expect(prompts[1]!.text).toBe("顺便看看 README");

      const ended = hob.runtime.store.job(job.id)!;
      expect(ended.status).toBe("done");
      expect(ended.summary).toBe("收到补充：顺便看看 README");
    } finally {
      hob.close();
    }
  });

  it("停止任务：对方收到 session/cancel、进程结束、待答批准卡过期", async () => {
    const hob = makeHob();
    try {
      const comp = attachFakeComputer(hob, { name: "书房", mode: "cancel_wait" });
      await hob.runtime.computers.patch(comp.id, { name: "书房", agents: { claude: "ask" } });
      hob.faux.setResponses([text("已停止。")]);

      const job = await hob.runtime.jobs.start("hob", {
        title: "部署",
        instruction: "跑部署脚本",
        cwd: `${comp.id}:${comp.projectDir}`,
        agent: `claude@${comp.id}`,
      });

      await waitFor(() => hob.runtime.store.pendingApprovals().some((a) => a.jobId === job.id));
      const approval = hob.runtime.store.pendingApprovals().find((a) => a.jobId === job.id)!;
      const child = comp.spawnedChildren[0]!;

      await hob.runtime.jobs.stop(job.id, "用户停止了");
      await hob.runtime.jobs.waitIdle();

      expect(hob.runtime.store.job(job.id)?.status).toBe("stopped");
      expect(hob.runtime.store.approval(approval.id)?.status).toBe("expired");
      const events = comp.readAgentEvents();
      expect(events.some((e) => e.type === "session/cancel")).toBe(true);
      await waitFor(() => child.exitCode !== null || child.signalCode !== null);
    } finally {
      hob.close();
    }
  });

  it("做完再补一句：新进程 session/resume；找不到会话时开新会话并补带原说明与上一轮结果", async () => {
    const hob = makeHob();
    try {
      const comp = attachFakeComputer(hob, { name: "书房", mode: "resume_ok" });
      await hob.runtime.computers.patch(comp.id, { name: "书房", agents: { claude: "full" } });
      hob.faux.setResponses([text("第一轮好了。"), text("第二轮好了。"), text("第三轮好了。")]);

      const job = await hob.runtime.jobs.start("hob", {
        title: "续做测试",
        instruction: "原始任务说明内容",
        cwd: `${comp.id}:${comp.projectDir}`,
        agent: `claude@${comp.id}`,
      });
      await hob.runtime.jobs.waitIdle();
      const firstSessionId = hob.runtime.store.job(job.id)!.agent!.session!;
      expect(firstSessionId).toBe("sess-1");

      // 第二轮：新进程通过 session/resume 恢复
      await hob.runtime.jobs.reply(job.id, "接着补个测试", "user");
      await hob.runtime.jobs.waitIdle();
      expect(comp.spawnedChildren).toHaveLength(2);
      const afterResume = comp.readAgentEvents();
      expect(afterResume.some((e) => e.type === "session/resume" && e.sessionId === firstSessionId)).toBe(true);
      const secondJob = hob.runtime.store.job(job.id)!;
      expect(secondJob.status).toBe("done");
      expect(secondJob.summary).toContain("回声(sess-1):");
      expect(secondJob.summary).toContain("接着补个测试");

      // 第三轮：对方说找不到会话，开新会话并带上原说明、上一轮结果和这句话
      comp.setMode("resume_missing");
      await hob.runtime.jobs.reply(job.id, "再改一下文档", "user");
      await hob.runtime.jobs.waitIdle();
      expect(comp.spawnedChildren).toHaveLength(3);
      const thirdJob = hob.runtime.store.job(job.id)!;
      expect(thirdJob.status).toBe("done");
      expect(thirdJob.agent?.session).toBe("sess-2");
      expect(thirdJob.summary).toContain("原始任务说明内容");
      expect(thirdJob.summary).toContain("接着补个测试");
      expect(thirdJob.summary).toContain("再改一下文档");

      // 用户在设置里关掉以后，旧任务也不能接着用它
      await hob.runtime.computers.patch(comp.id, { name: "书房", agents: {} });
      hob.faux.setResponses([text("知道了。")]);
      await hob.runtime.jobs.reply(job.id, "再来一次", "user");
      await hob.runtime.jobs.waitIdle();
      expect(comp.spawnedChildren).toHaveLength(3);
      expect(hob.runtime.store.job(job.id)).toMatchObject({ status: "failed", statusReason: expect.stringContaining("已经关闭") });
    } finally {
      hob.close();
    }
  });

  it("异常场景：没登录、程序中途退出（stderr 脱敏）、电脑断线、一个字没说", async () => {
    const hob = makeHob();
    try {
      const comp = attachFakeComputer(hob, { name: "书房", mode: "auth_required" });
      await hob.runtime.computers.patch(comp.id, { name: "书房", agents: { claude: "full" } });
      hob.faux.setResponses([text("知道了"), text("知道了"), text("知道了"), text("知道了")]);

      // 1. 没登录
      const jAuth = await hob.runtime.jobs.start("hob", {
        title: "认证失败",
        instruction: "做点事",
        cwd: `${comp.id}:${comp.projectDir}`,
        agent: `claude@${comp.id}`,
      });
      await hob.runtime.jobs.waitIdle();
      expect(hob.runtime.store.job(jAuth.id)).toMatchObject({
        status: "failed",
        statusReason: "Claude Code 在电脑「书房」上没有登录，请在那台电脑上登录后重试",
      });

      // 2. 程序中途退出（stderr 经 redact 放进原因）
      comp.setMode("crash");
      const jCrash = await hob.runtime.jobs.start("hob", {
        title: "崩溃测试",
        instruction: "做点事",
        cwd: `${comp.id}:${comp.projectDir}`,
        agent: `claude@${comp.id}`,
      });
      await hob.runtime.jobs.waitIdle();
      const crashed = hob.runtime.store.job(jCrash.id)!;
      expect(crashed.status).toBe("failed");
      expect(crashed.statusReason).toContain("意外退出（2）");
      expect(crashed.statusReason).toContain("crashed badly");
      expect(crashed.statusReason).not.toContain("sk-secret-1234567890abcdef");

      // 3. 一个字没说 → stuck
      comp.setMode("silent");
      const jSilent = await hob.runtime.jobs.start("hob", {
        title: "静默结束",
        instruction: "做点事",
        cwd: `${comp.id}:${comp.projectDir}`,
        agent: `claude@${comp.id}`,
      });
      await hob.runtime.jobs.waitIdle();
      expect(hob.runtime.store.job(jSilent.id)?.status).toBe("stuck");

      // 4. 电脑断线 → 失败原因「电脑「书房」断开了连接」
      comp.setMode("cancel_wait");
      const jLost = await hob.runtime.jobs.start("hob", {
        title: "断线测试",
        instruction: "做点事",
        cwd: `${comp.id}:${comp.projectDir}`,
        agent: `claude@${comp.id}`,
      });
      await waitFor(() => hob.runtime.store.pendingApprovals().find((a) => a.jobId === jLost.id));
      comp.disconnectActiveChild();
      await hob.runtime.jobs.waitIdle();
      expect(hob.runtime.store.job(jLost.id)).toMatchObject({
        status: "failed",
        statusReason: "电脑「书房」断开了连接",
      });
    } finally {
      hob.close();
    }
  });

  it("点名没开启的编程助手：能用就发卡请用户开启，点了才开；用不了说原因，不发卡", async () => {
    const hob = makeHob();
    try {
      const told: string[] = [];
      vi.spyOn(hob.runtime.router, "deliverCardAnswer").mockImplementation(async (id) => { told.push(hob.runtime.store.card(id)!.pendingDelivery!.text); });
      const comp = attachFakeComputer(hob, { name: "书房" });
      await hob.runtime.computers.patch(comp.id, { name: "书房", agents: { claude: "ask" } });
      const call = async () => {
        const result = await buildRouterTools(hob.runtime, "hob").find((t) => t.name === "start_job")!
          .execute("c", { title: "整理测试", note: "跑一遍", cwd: `${comp.id}:${comp.projectDir}`, agent: `codex@${comp.id}` }, undefined, undefined, undefined as never) as { content: { text: string }[]; terminate?: boolean; isError?: boolean };
        return { text: result.content[0]!.text, end: result.terminate === true, failed: result.isError === true };
      };
      const open = () => hob.runtime.store.cards().filter(({ status }) => status === "open");

      expect(await call()).toMatchObject({ end: true, failed: false, text: expect.stringContaining("已发卡片请他本人开启") });
      expect(JSON.stringify(open()[0]!.card)).toContain("整理测试");
      expect(hob.runtime.store.jobs()).toEqual([]);
      // 点之前没有开；同一件事不发第二张
      expect(hob.runtime.computers.agentAccess(comp.id, "codex")).toBeUndefined();
      expect((await call()).text).toContain("已经有一张");
      await answerCard(hob.runtime, open()[0]!.id, { action: { kind: "cancel" } } as never);
      expect(told.at(-1)).toContain("没有同意");
      expect(hob.runtime.computers.agentAccess(comp.id, "codex")).toBeUndefined();

      // 开启后按他选的权限，别的编程助手的设置不动；卡片先收起，装好了再告诉助手
      await call();
      const answered = await answerCard(hob.runtime, open()[0]!.id, { action: { kind: "confirm", access: "ask" } } as never);
      expect(answered).toMatchObject({ status: 200, body: { card: { status: "done" } } });
      await vi.waitFor(() => expect(told.at(-1)).toContain(`agent 填 codex@${comp.id}`));
      expect(told.at(-1)).toContain("需要批准");
      expect(hob.runtime.computers.allowedAgents(comp.id)).toEqual({ claude: "ask", codex: "ask" });

      // 装不上：没有开启，原因交给助手
      await hob.runtime.computers.patch(comp.id, { agents: { claude: "ask" } });
      await call();
      const spawn = comp.link.spawn.bind(comp.link);
      comp.link.spawn = (file, args, options) => (file === "node" ? makeStaticChild({ code: 1, stderr: "磁盘已满" }) : spawn(file, args, options));
      await answerCard(hob.runtime, open()[0]!.id, { action: { kind: "confirm" } } as never);
      await vi.waitFor(() => expect(told.at(-1)).toMatch(/没有做成：.*磁盘已满/));
      expect(hob.runtime.computers.agentAccess(comp.id, "codex")).toBeUndefined();

      // 版本太旧、没有安装、电脑离线：直接说原因
      const cases: [(file: string, args: readonly string[]) => ReturnType<typeof makeStaticChild> | undefined, string][] = [
        [(file, args) => (file.endsWith("/codex") && args[0] === "--version" ? makeStaticChild({ stdout: "codex-cli 0.100.0" }) : undefined), "版本过旧，请更新到 0.166.0"],
        [(file, args) => (file === "sh" && String(args[1]).includes("codex") ? makeStaticChild({ code: 1 }) : undefined), "没有找到它"],
      ];
      for (const [fake, reason] of cases) {
        comp.link.spawn = (file, args, options) => fake(file, args) ?? spawn(file, args, options);
        expect(await call()).toMatchObject({ end: false, failed: true, text: expect.stringContaining(reason) });
      }
      hob.runtime.computers.hub.link = () => undefined;
      expect((await call()).text).toContain("离线");
      expect(open()).toEqual([]);

      // 不是用户当面提的（Webhook 触发）：不发卡
      vi.spyOn(hob.runtime.router, "turnOrigin").mockReturnValueOnce({ externalDriven: true } as never);
      expect((await call()).text).toContain("由用户明确要求");
    } finally {
      hob.close();
    }
  });

  it("start_job 参数暴露与校验：没开启的也列出来，填了说清原因；开启后校验 cwd、互斥项、主动做与 Webhook", async () => {
    const hob = makeHob();
    try {
      const comp = attachFakeComputer(hob, { name: "书房", enableClaude: false });

      // 没有能用的电脑：没有 agent 参数
      await hob.runtime.computers.patch(comp.id, { assistants: ["other"] });
      const startOf = (id = "hob") => buildRouterTools(hob.runtime, id).find((t) => t.name === "start_job")!;
      const properties = () => (startOf().parameters as { properties: Record<string, { description?: string }> }).properties;
      expect(properties()).not.toHaveProperty("agent");
      await hob.runtime.computers.patch(comp.id, { assistants: null });

      // 参数说明只写怎么填，长短和电脑多少无关；开着哪几个写在系统提示词里
      expect(properties().agent?.description).toContain("claude@电脑 id（Claude Code）");
      const promptOf = () => buildSystemPrompt(hob.runtime.store, "hob", { timezone: "Asia/Shanghai", locale: "zh", aboutYou: { name: "", language: "", other: "" }, memory: "local", codingAgents: hob.runtime.computers.codingAgents("hob") } as never);
      expect(promptOf()).toContain("现在一个都没有开启。");
      expect(visibleSkills(hob.runtime, "hob").map(({ name }) => name)).toContain("hob-coding-agents");

      // 离线了还列着，每轮带的状态里写明离线
      expect(nowBlock(hob.runtime, "hob")).not.toContain("离线的电脑");
      const { hub } = hob.runtime.computers, link = hub.link;
      hub.link = () => undefined;
      expect(nowBlock(hob.runtime, "hob")).toContain(`离线的电脑：${comp.id}`);
      expect(properties()).toHaveProperty("agent");
      hub.link = link;

      // 开启后提示词里写明是哪个、什么权限；填错了名字，报错里也写
      await hob.runtime.computers.patch(comp.id, { name: "书房", agents: { claude: "full" } });
      const startAfter = startOf();
      const on = `现在开启的：claude@${comp.id}（电脑「书房」上的 Claude Code，完全访问）。`;
      expect(promptOf()).toContain(on);
      const wrong = await startAfter.execute("call-00", { title: "改代码", note: "改一下", cwd: `${comp.id}:${comp.projectDir}`, agent: `${comp.id}:claude` }, undefined, undefined, undefined as never);
      expect((wrong.content[0] as { text: string }).text).toContain(`${on}没有开启的：codex@${comp.id}、agy@${comp.id}、pi@${comp.id}。`);

      // cwd 不在那台电脑上 → 报错并说明怎么填
      const wrongCwd = await startAfter.execute("call-1", {
        title: "改代码",
        note: "改一下",
        agent: `claude@${comp.id}`,
      }, undefined, undefined, undefined as never);
      expect((wrongCwd as { isError?: boolean }).isError).toBe(true);
      expect((wrongCwd.content[0] as { text: string }).text).toContain(`${comp.id}:/绝对路径`);

      // 主动做时不许用
      vi.spyOn(hob.runtime.proactive as unknown as { isQuiet(): boolean }, "isQuiet").mockReturnValue(false);
      vi.spyOn(hob.runtime.router, "turnOrigin").mockReturnValueOnce({ proactive: true, externalDriven: false });
      const proactiveRes = await startAfter.execute("call-3", {
        title: "改代码",
        note: "改一下",
        cwd: `${comp.id}:${comp.projectDir}`,
        agent: `claude@${comp.id}`,
      }, undefined, undefined, undefined as never);
      expect((proactiveRes as { isError?: boolean }).isError).toBe(true);
      expect((proactiveRes.content[0] as { text: string }).text).toContain("由用户明确要求");

      // Webhook / externalDriven 时不许用
      vi.spyOn(hob.runtime.router, "turnOrigin").mockReturnValueOnce({ proactive: false, externalDriven: true });
      const webhookRes = await startAfter.execute("call-4", {
        title: "改代码",
        note: "改一下",
        cwd: `${comp.id}:${comp.projectDir}`,
        agent: `claude@${comp.id}`,
      }, undefined, undefined, undefined as never);
      expect((webhookRes as { isError?: boolean }).isError).toBe(true);
      expect((webhookRes.content[0] as { text: string }).text).toContain("由用户明确要求");

      // 正常调用：返回里写「由电脑「书房」上的 Claude Code 来做」
      hob.faux.setResponses([text("好了")]);
      // 漏写了电脑也认：agent 里已经说了是哪台
      const okRes = await startAfter.execute("call-5", {
        title: "改代码",
        note: "改一下",
        cwd: comp.projectDir,
        agent: `claude@${comp.id}`,
      }, undefined, undefined, undefined as never);
      expect((okRes as { isError?: boolean }).isError).not.toBe(true);
      expect((okRes.content[0] as { text: string }).text).toContain("由电脑「书房」上的 Claude Code 来做");
      expect((okRes.content[0] as { text: string }).text).not.toContain("需要批准");
      await hob.runtime.jobs.waitIdle();
      await hob.runtime.router.waitIdle("hob");

      // 群里派给别人：按接活那位能用的电脑算
      hob.runtime.store.saveAssistant({ ...hob.runtime.store.assistant("hob")!, id: "dev", name: "开发", primary: false });
      const group = hob.runtime.groups.create({ name: "研发群", purpose: "开发", ownerId: "hob", members: ["hob", "dev"] });
      // 只允许 hob 用这台电脑，dev 不能用
      await hob.runtime.computers.patch(comp.id, { assistants: ["hob"] });
      const groupTools = buildRouterTools(hob.runtime, "hob", { groupId: group.id });
      const groupStart = groupTools.find((t) => t.name === "start_job")!;
      const deniedForDev = await groupStart.execute("call-6", {
        title: "改代码",
        note: "改一下",
        assistantId: "dev",
        cwd: `${comp.id}:${comp.projectDir}`,
        agent: `claude@${comp.id}`,
      }, undefined, undefined, undefined as never);
      expect((deniedForDev as { isError?: boolean }).isError).toBe(true);
      expect((deniedForDev.content[0] as { text: string }).text).toContain("并允许这个助手使用");
    } finally {
      hob.close();
    }
  });

  it("用户指定模型和思考强度：对得上才派、每一轮都设，对不上当场告诉助手能选哪些；权限也走会话选项", async () => {
    const hob = makeHob();
    try {
      const comp = attachFakeComputer(hob, { name: "书房", mode: "options", enableClaude: false });
      await hob.runtime.computers.patch(comp.id, { name: "书房", agents: { claude: "full" } });
      const start = buildRouterTools(hob.runtime, "hob").find((t) => t.name === "start_job")!;
      const call = async (more: Record<string, string>) => {
        const result = await start.execute("call", { title: "改代码", note: "改一下", cwd: comp.projectDir, agent: `claude@${comp.id}`, ...more }, undefined, undefined, undefined as never);
        return (result.content[0] as { text: string }).text;
      };
      const options = () => comp.readAgentEvents().filter((e) => e.type === "session/set_config_option").map((e) => `${e.configId}=${e.value}`);

      expect(await call({ model: "medium" })).toBe("Claude Code 的模型里没有「medium」。能选的：default、big-5、small-5、small-4。");
      expect(await call({ model: "small" })).toBe("Claude Code 的模型里，「small」对得上的不止一个。能选的：small-5、small-4。");
      expect(await call({ model: "small 5", thinking: "max" })).toBe("Claude Code 的思考强度里没有「max」。能选的：low、medium、high。");
      expect(hob.runtime.store.jobs()).toHaveLength(0);

      hob.faux.setResponses([text("知道了。"), text("知道了。")]);
      let before = options().length;
      expect(await call({ model: "Big", thinking: "high" })).toContain("由电脑「书房」上的 Claude Code 来做，模型 Big 5，思考强度 high。");
      await hob.runtime.jobs.waitIdle();
      const [job] = hob.runtime.store.jobs();
      expect(job).toMatchObject({ status: "done", agent: { id: "claude", model: "big-5", modelName: "Big 5", thinking: "high" } });
      expect(job).not.toHaveProperty("model");
      const once = ["mode=bypassPermissions", "model=big-5", "effort=high"];
      expect(options().slice(before)).toEqual([...once, ...once]);
      expect(comp.readAgentEvents().some((e) => e.type === "session/set_mode")).toBe(false);

      before = options().length;
      await hob.runtime.jobs.reply(job!.id, "再看一眼", "user");
      await hob.runtime.jobs.waitIdle();
      expect(options().slice(before)).toEqual(once);
    } finally { hob.close(); }
  });

  it("权限模式：Claude Code 和 Codex 两档（full / ask）在 session/new 与 session/resume 后都设对模式", async () => {
    const hob = makeHob();
    try {
      const comp = attachFakeComputer(hob, { name: "书房", mode: "resume_ok", enableClaude: false });
      const cases: { agentId: "claude" | "codex"; access: CodingAgentAccess; expectedMode: string }[] = [
        { agentId: "claude", access: "full", expectedMode: "bypassPermissions" },
        { agentId: "claude", access: "ask", expectedMode: "default" },
        { agentId: "codex", access: "full", expectedMode: "agent-full-access" },
        { agentId: "codex", access: "ask", expectedMode: "read-only" },
      ];
      hob.faux.setResponses(Array.from({ length: cases.length * 2 }, () => text("知道了。")));

      let seen = 0;
      for (const { agentId, access, expectedMode } of cases) {
        await hob.runtime.computers.patch(comp.id, { name: "书房", agents: { [agentId]: access } });

        const job = await hob.runtime.jobs.start("hob", {
          title: `${agentId}-${access}`,
          instruction: "检查一下项目",
          cwd: `${comp.id}:${comp.projectDir}`,
          agent: `${agentId}@${comp.id}`,
        });
        await hob.runtime.jobs.waitIdle();

        // 续做一轮，验证 session/resume 后也设一次模式
        await hob.runtime.jobs.reply(job.id, "再看一眼", "user");
        await hob.runtime.jobs.waitIdle();

        const setModes = comp.readAgentEvents().slice(seen).filter((e) => e.type === "session/set_mode");
        seen = comp.readAgentEvents().length;
        expect(setModes).toHaveLength(2);
        expect(setModes[0]).toMatchObject({ agentKind: agentId, modeId: expectedMode });
        expect(setModes[1]).toMatchObject({ agentKind: agentId, modeId: expectedMode });
      }
    } finally {
      hob.close();
    }
  });

  it("availableModes 没有完全访问时：不报错、不自动同意、降级并出批准卡、过程里留一行说明（Claude Code 与 Codex）", async () => {
    const hob = makeHob();
    try {
      const comp = attachFakeComputer(hob, { name: "书房", mode: "permission", enableClaude: false, noFullAccess: true });
      await hob.runtime.computers.patch(comp.id, { name: "书房", agents: { claude: "full", codex: "full" } });
      hob.faux.setResponses([text("知道了。"), text("知道了。")]);

      for (const { agentId, agentName, fallbackMode } of [
        { agentId: "claude" as const, agentName: "Claude Code", fallbackMode: "default" },
        { agentId: "codex" as const, agentName: "Codex", fallbackMode: "read-only" },
      ]) {
        const beforeCount = comp.readAgentEvents().length;
        const liveSteps: JobStep[] = [];
        const off = hob.runtime.bus.subscribe((ev: HobEvent) => {
          if (ev.type === "job_step") liveSteps.push(ev.step);
        });

        const job = await hob.runtime.jobs.start("hob", {
          title: `${agentId}-降级`,
          instruction: "跑测试",
          cwd: `${comp.id}:${comp.projectDir}`,
          agent: `${agentId}@${comp.id}`,
        });

        // 不自动同意，照旧出批准卡
        await waitFor(() => hob.runtime.store.pendingApprovals().some((a) => a.jobId === job.id));
        const approval = hob.runtime.store.pendingApprovals().find((a) => a.jobId === job.id)!;
        expect(approval.agentAsk).toBe(true);
        expect(approval.title).toBe(`允许 ${agentName} 运行这条命令？`);

        // 用户批准一次
        const answered = await answerApproval(hob.runtime, approval.id, { key: "A" });
        expect(answered.status).toBe(200);

        await hob.runtime.jobs.waitIdle();
        await hob.runtime.router.waitIdle("hob");
        off();

        expect(hob.runtime.store.job(job.id)?.status).toBe("done");

        // 降级调用了 default / read-only
        const newEvents = comp.readAgentEvents().slice(beforeCount);
        const setModes = newEvents.filter((e) => e.type === "session/set_mode");
        expect(setModes).toEqual([
          expect.objectContaining({ agentKind: agentId, modeId: fallbackMode }),
        ]);

        // 任务过程（实时事件 + 落盘推导）都留了那一行说明
        const expectedNote = `这台电脑上的 ${agentName} 不允许完全访问，需要批准的步骤会询问你。`;
        expect(liveSteps.some((s) => s.kind === "text" && s.from === "hob" && s.text === expectedNote)).toBe(true);
        const derived = hob.runtime.jobs.transcript(job.id);
        expect(derived.some((s) => s.kind === "text" && s.from === "hob" && s.text === expectedNote)).toBe(true);
      }

      // full 模式下万一来批准请求，照旧出卡给用户、不自动同意
      comp.setNoFullAccess(false);
      hob.faux.setResponses([text("知道了。")]);
      const unexpectedPermJob = await hob.runtime.jobs.start("hob", {
        title: "full-意外批准",
        instruction: "跑测试",
        cwd: `${comp.id}:${comp.projectDir}`,
        agent: `claude@${comp.id}`,
      });
      await waitFor(() => hob.runtime.store.pendingApprovals().some((a) => a.jobId === unexpectedPermJob.id));
      const unexpectedApproval = hob.runtime.store.pendingApprovals().find((a) => a.jobId === unexpectedPermJob.id)!;
      expect(unexpectedApproval.agentAsk).toBe(true);
      await answerApproval(hob.runtime, unexpectedApproval.id, { key: "A" });
      await hob.runtime.jobs.waitIdle();
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.store.job(unexpectedPermJob.id)?.status).toBe("done");
      expect(hob.runtime.jobs.transcript(unexpectedPermJob.id).some((s) => s.from === "hob")).toBe(false);

      // 选了「需要批准」却切不过去：不开始，不能按那台电脑自己的设置跑
      comp.setMode("no_modes");
      await hob.runtime.computers.patch(comp.id, { name: "书房", agents: { claude: "ask" } });
      hob.faux.setResponses([text("知道了。")]);
      const seen = comp.readAgentEvents().length;
      const refused = await hob.runtime.jobs.start("hob", {
        title: "ask-切不过去",
        instruction: "跑测试",
        cwd: `${comp.id}:${comp.projectDir}`,
        agent: `claude@${comp.id}`,
      });
      await hob.runtime.jobs.waitIdle();
      expect(hob.runtime.store.job(refused.id)).toMatchObject({ status: "failed", statusReason: expect.stringContaining("无法切换到需要批准的模式") });
      expect(comp.readAgentEvents().slice(seen).some((e) => e.type === "session/prompt")).toBe(false);
    } finally {
      hob.close();
    }
  });

  it("运行 Hob 的本机（hob）：派 claude@hob 到本机临时目录跑完，写别的电脑目录报本机提示", async () => {
    const hob = makeHob();
    try {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "hob-here-agent-")));
      tempDirs.push(root);
      const projectDir = join(root, "project");
      const fakeBinDir = join(root, "bin");
      const stateFile = join(root, "agent-state.json");
      mkdirSync(projectDir, { recursive: true });
      mkdirSync(fakeBinDir, { recursive: true });

      // 假 claude 脚本放在临时目录，不碰机器上真实的 Claude Code
      const fakeClaude = join(fakeBinDir, "claude");
      writeFileSync(
        fakeClaude,
        `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "2.1.354 (Claude Code)"
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  echo '{"loggedIn":true}'
  exit 0
fi
exit 1
`,
      );
      chmodSync(fakeClaude, 0o755);

      // 在 cache/here/data/coding-agents 下放好假适配器，避免安装流程联网
      const claudeAdapter = CODING_AGENTS.find((item) => item.id === "claude")!.adapter!;
      const adapterDir = join(hob.home, "cache", "here", "data", "coding-agents", "node_modules", ...claudeAdapter.pkg.split("/"));
      mkdirSync(adapterDir, { recursive: true });
      writeFileSync(
        join(adapterDir, "package.json"),
        JSON.stringify({ name: claudeAdapter.pkg, version: claudeAdapter.version, bin: "index.mjs" }),
      );
      writeFileSync(
        join(adapterDir, "index.mjs"),
        `import ${JSON.stringify(pathToFileURL(FAKE_AGENT_PATH).href)};\n`,
      );

      hob.runtime.computers.here = true;
      const hereView = hob.runtime.computers.hereView()!;
      const hereLink = await hob.runtime.computers.openHere();
      hereLink.env.PATH = `${fakeBinDir}:${hereLink.env.PATH ?? ""}`;
      hereLink.env.FAKE_AGENT_MODE = "basic";
      hereLink.env.FAKE_AGENT_STATE = stateFile;

      // 未开启时点名 claude@hob：走 askCodingAgent 检测并发卡，用户点同意后开启
      const told: string[] = [];
      vi.spyOn(hob.runtime.router, "deliverCardAnswer").mockImplementation(async (id) => {
        told.push(hob.runtime.store.card(id)!.pendingDelivery!.text);
      });
      vi.spyOn(hereLink, "refreshEnv").mockResolvedValueOnce(undefined);
      const startBefore = buildRouterTools(hob.runtime, "hob").find((item) => item.name === "start_job")!;
      const asked = await startBefore.execute("c0", {
        title: "先开开关",
        note: "改代码",
        cwd: projectDir,
        agent: "claude@hob",
      }, undefined, undefined, undefined as never) as { content: { text: string }[]; terminate?: boolean };
      expect(asked.terminate).toBe(true);
      expect(asked.content[0]!.text).toContain("已发卡片请他本人开启");
      const openCard = hob.runtime.store.cards().find((card) => card.status === "open")!;
      expect(openCard.confirm).toEqual({ action: "computers.agent", args: { computer: "hob", agent: "claude" } });
      await answerCard(hob.runtime, openCard.id, { action: { kind: "confirm" } } as never);
      await vi.waitFor(() => expect(told.at(-1)).toContain("agent 填 claude@hob"));
      expect(hob.runtime.computers.agentAccess("hob", "claude")).toBe("full");

      // show_settings("computers") 包含 hobMachine
      const shown = await readSettingsArea({ runtime: hob.runtime, assistantId: "hob" }, "computers");
      expect(shown).toContain('"hobMachine"');
      expect(shown).toContain(`"name": ${JSON.stringify(hereView.name)}`);
      expect(shown).toContain('"Claude Code": "完全访问"');

      // 接一台别的电脑用来验证 cwd 写错电脑时的报错
      const comp = attachFakeComputer(hob, { name: "书房", enableClaude: false });
      const startJob = buildRouterTools(hob.runtime, "hob").find((item) => item.name === "start_job")!;
      const expectedCwdErr = `交给这台机器（${hereView.name}）上的 Claude Code 时，cwd 写 Hob 这边的项目目录，绝对路径（例如 ${hereView.home}/project）。`;

      const wrongComputer = await startJob.execute("c1", {
        title: "错目录",
        note: "改代码",
        cwd: `${comp.id}:${comp.projectDir}`,
        agent: "claude@hob",
      }, undefined, undefined, undefined as never);
      expect((wrongComputer as { isError?: boolean }).isError).toBe(true);
      expect((wrongComputer.content[0] as { text: string }).text).toBe(expectedCwdErr);

      const missingCwd = await startJob.execute("c2", {
        title: "没目录",
        note: "改代码",
        agent: "claude@hob",
      }, undefined, undefined, undefined as never);
      expect((missingCwd as { isError?: boolean }).isError).toBe(true);
      expect((missingCwd.content[0] as { text: string }).text).toBe(expectedCwdErr);

      // 写成 hob:/路径 也能去掉前缀，交给本机上的 claude@hob 跑完
      hob.faux.setResponses([text("已收到本机编程助手的结果。")]);
      const started = await startJob.execute("c3", {
        title: "本机改代码",
        note: "把 src/app.ts 改好并跑测试",
        cwd: `hob:${projectDir}`,
        agent: "claude@hob",
      }, undefined, undefined, undefined as never);
      expect((started as { isError?: boolean }).isError).not.toBe(true);

      await hob.runtime.jobs.waitIdle();
      await hob.runtime.router.waitIdle("hob");

      const job = hob.runtime.store.jobs().find((item) => item.title === "本机改代码")!;
      expect(job).toBeTruthy();
      expect(job.cwd).toBe(projectDir);
      expect(job.status).toBe("done");
      expect(job.summary).toBe("已经把 src/app.ts 改好，新建了 note.txt，测试全部通过。");
      expect(job.agent).toEqual({ id: "claude", name: "Claude Code", computer: hereView.name, session: "sess-1" });

      const events = readFileSync(`${stateFile}.events.jsonl`, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      const newEv = events.find((item) => item.type === "session/new");
      expect(newEv).toMatchObject({ cwd: projectDir, envExec: fakeClaude });
    } finally {
      hob.close();
    }
  }, 30_000);
});
