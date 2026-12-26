import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { SessionManager, type AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import type { CodingAgentAccess } from "../../shared/computers.ts";
import type { AgentPermissionCardInput } from "../src/agent-session.ts";
import { codingAgentSpec, type CodingAgentCommand } from "../src/computers/coding-agents.ts";
import type { ComputerInfo, ComputerLink, ComputerSpawnOptions } from "../src/computers/hub.ts";
import { openPiAgentSession } from "../src/pi-session.ts";
import type { SandboxChild } from "../src/sandbox/index.ts";
import { deriveStepsFromEntries, textOfContent } from "../src/transcript.ts";
import { waitFor } from "./helpers.ts";

const FAKE_PI_PATH = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));
const PI_PKG_PATH = fileURLToPath(new URL("../../node_modules/@earendil-works/pi-coding-agent/package.json", import.meta.url));
const PI_BIN_PATH = join(
  dirname(PI_PKG_PATH),
  (JSON.parse(readFileSync(PI_PKG_PATH, "utf8")) as { bin: { pi: string } }).bin.pi,
);
const PI_SPEC = codingAgentSpec("pi")!;

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface FakePiHarness {
  root: string;
  projectDir: string;
  dataDir: string;
  stateFile: string;
  link: ComputerLink;
  command: CodingAgentCommand;
  writtenFiles: Map<string, Buffer>;
  spawnedChildren: SandboxChild[];
  setMode: (mode: string) => void;
  setEnvExtra: (env: Record<string, string>) => void;
  readEvents: () => Record<string, unknown>[];
  disconnectActiveChild: () => void;
}

function makeFakePiHarness(options: { mode?: string; env?: Record<string, string>; realPi?: boolean } = {}): FakePiHarness {
  const root = makeTempDir("hob-fake-pi-");
  const projectDir = join(root, "project");
  const dataDir = join(root, "data");
  const stateFile = join(root, "pi-state.json");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  let mode = options.mode ?? "basic";
  let envExtra: Record<string, string> = { ...(options.env ?? {}) };
  const writtenFiles = new Map<string, Buffer>();
  const spawnedChildren: SandboxChild[] = [];
  let activeChild: SandboxChild | undefined;

  const info: ComputerInfo = {
    hostname: "studio",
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
      const env: Record<string, string | undefined> = options.realPi
        ? {
            PATH: process.env.PATH,
            ...spawnOpts.env,
            ...envExtra,
          }
        : {
            ...process.env,
            ...spawnOpts.env,
            FAKE_PI_MODE: mode,
            FAKE_PI_STATE: stateFile,
            ...envExtra,
          };
      const real = spawn(file, [...args], {
        cwd: spawnOpts.cwd || projectDir,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      }) as unknown as SandboxChild;
      spawnedChildren.push(real);
      activeChild = real;
      return real;
    },
    tool: async () => ({}),
    stat: async (path: string) => (existsSync(path) ? { kind: "dir", real: path } : { kind: "none" }),
    readFile: async (path: string) => readFileSync(path),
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

  const command: CodingAgentCommand = {
    agent: PI_SPEC,
    file: process.execPath,
    args: options.realPi ? [PI_BIN_PATH, "--mode", "rpc"] : [FAKE_PI_PATH, "--mode", "rpc"],
    env: {},
    path: options.realPi ? PI_BIN_PATH : FAKE_PI_PATH,
    version: "1.10.0",
  };

  return {
    root,
    projectDir,
    dataDir,
    stateFile,
    link,
    command,
    writtenFiles,
    spawnedChildren,
    setMode: (next) => { mode = next; },
    setEnvExtra: (next) => { envExtra = next; },
    readEvents: () => {
      const file = `${stateFile}.events.jsonl`;
      if (!existsSync(file)) return [];
      return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    },
    disconnectActiveChild: () => {
      if (!activeChild) return;
      activeChild.lost = true;
      activeChild.kill("SIGKILL");
    },
  };
}

function openSessionManager(root: string): SessionManager {
  const dir = join(root, "hob-log");
  mkdirSync(dir, { recursive: true });
  return SessionManager.create(dir, dir);
}

describe("pi 会话（pi --mode rpc）", () => {
  it("正常一轮：说话、跑命令、改文件，日志无 usage、provider/model 为 pi、过滤自定义消息、保留 U+2028、剥离远端链接并更新上下文用量", async () => {
    const h = makeFakePiHarness({ mode: "basic" });
    const manager = openSessionManager(h.root);
    const sessionIds: string[] = [];

    const session = await openPiAgentSession({
      link: h.link,
      command: h.command,
      access: "full",
      cwd: h.projectDir,
      computer: { id: "studio", name: "工作站" },
      manager,
      onSessionId: (id) => sessionIds.push(id),
      onPermission: async () => "",
    });

    try {
      expect(sessionIds).toEqual(["/tmp/fake-pi/pi-sess-1.jsonl"]);
      expect(session.isStreaming).toBe(false);

      const events: AgentSessionEvent[] = [];
      let streamingDuringStart = false;
      let streamingDuringSettled = true;
      session.subscribe((ev) => {
        events.push(ev);
        if (ev.type === "agent_start") streamingDuringStart = session.isStreaming;
        if (ev.type === "agent_settled") streamingDuringSettled = session.isStreaming;
      });

      await session.prompt("跑个命令并改下 src/app.ts");

      expect(streamingDuringStart).toBe(true);
      expect(streamingDuringSettled).toBe(false);
      expect(session.isStreaming).toBe(false);

      // agent_start 和 agent_settled 一轮各一次；message_update 不转出；custom 消息不转出
      expect(events.filter((e) => e.type === "agent_start")).toHaveLength(1);
      expect(events.filter((e) => e.type === "agent_settled")).toHaveLength(1);
      expect(events.some((e) => e.type === "message_update")).toBe(false);
      expect(events.some((e) => (e.type === "message_start" || e.type === "message_end") && (e.message as { role?: string }).role === "custom")).toBe(false);

      // 中间重试失败的那次 message_end 照转
      const assistantEnds = events.filter((e) => e.type === "message_end" && e.message.role === "assistant");
      expect(assistantEnds.some((e) => e.type === "message_end" && e.message.role === "assistant" && e.message.stopReason === "error")).toBe(true);

      // tool_execution_update / tool_execution_end 的 details 换成 computer
      const toolUpdate = events.find((e) => e.type === "tool_execution_update");
      expect(toolUpdate?.type === "tool_execution_update" && toolUpdate.partialResult?.details).toEqual({
        computer: { id: "studio", name: "工作站" },
      });
      const toolEnds = events.filter((e) => e.type === "tool_execution_end");
      expect(toolEnds).toHaveLength(2);
      for (const ev of toolEnds) {
        expect(ev.type === "tool_execution_end" && ev.result?.details).toEqual({
          computer: { id: "studio", name: "工作站" },
        });
      }

      // 上下文用量来自 turn_end 后的 get_session_stats
      expect(session.getContextUsage()).toEqual({ tokens: 12000, contextWindow: 100000, percent: 12 });

      // 会话日志核对：无 usage、assistant 的 provider/model 为 pi、toolResult details 为 computer、U+2028 完整保留、文件链接只留文件名、无 custom 消息
      const entries = manager.getEntries();
      const msgEntries = entries.filter((e) => e.type === "message");
      expect(msgEntries.length).toBeGreaterThan(0);
      for (const entry of msgEntries) {
        const msg = entry.message as unknown as Record<string, unknown>;
        expect(["user", "assistant", "toolResult"]).toContain(msg.role);
        expect(msg.usage).toBeUndefined();
        if (msg.role === "assistant") {
          expect(msg.provider).toBe("pi");
          expect(msg.model).toBe("pi");
        }
        if (msg.role === "toolResult") {
          expect(msg.details).toEqual({ computer: { id: "studio", name: "工作站" } });
        }
      }

      const lastAssistant = msgEntries.findLast((e) => e.message.role === "assistant")!;
      const finalText = textOfContent(lastAssistant.message.content);
      expect(finalText).toContain("\u2028");
      expect(finalText).toContain("已改好 src/app.ts：");
      expect(finalText).not.toContain("file:///tmp/proj/src/app.ts");

      // transcript 推导工具步骤正确带上电脑归属
      const steps = deriveStepsFromEntries(entries, { cwd: `studio:${h.projectDir}` });
      const tools = steps.filter((s) => s.kind === "tool");
      expect(tools.map((s) => s.name)).toEqual(["bash", "edit"]);
      expect(tools.every((s) => s.computer?.id === "studio" && s.computer?.name === "工作站")).toBe(true);
    } finally {
      session.dispose();
    }
  });

  it("启动时未回应就退出会加 --no-approve 重试；disposition=handled 会补发一次 agent_settled；steer 中途插入", async () => {
    // 1. --no-approve 重试
    const hRetry = makeFakePiHarness({ mode: "trust_retry" });
    const sRetry = await openPiAgentSession({
      link: hRetry.link,
      command: hRetry.command,
      access: "full",
      cwd: hRetry.projectDir,
      computer: { id: "studio", name: "工作站" },
      manager: openSessionManager(hRetry.root),
      onSessionId: () => {},
      onPermission: async () => "",
    });
    try {
      const spawns = hRetry.readEvents().filter((e) => e.type === "spawn");
      expect(spawns).toHaveLength(2);
      expect(spawns[0]!.argv).not.toContain("--no-approve");
      expect(spawns[1]!.argv).toContain("--no-approve");
    } finally {
      sRetry.dispose();
    }

    // 2. disposition: "handled"
    const hHandled = makeFakePiHarness({ mode: "handled" });
    const sHandled = await openPiAgentSession({
      link: hHandled.link,
      command: hHandled.command,
      access: "full",
      cwd: hHandled.projectDir,
      computer: { id: "studio", name: "工作站" },
      manager: openSessionManager(hHandled.root),
      onSessionId: () => {},
      onPermission: async () => "",
    });
    try {
      const evs: string[] = [];
      sHandled.subscribe((e) => evs.push(e.type));
      await sHandled.prompt("/some-command");
      expect(evs).toEqual(["agent_start", "agent_settled"]);
    } finally {
      sHandled.dispose();
    }

    // 3. steer：跑着时发 steer 命令，用户话由 pi 的 message_start 转出，不重复写
    const hSteer = makeFakePiHarness({ mode: "steer" });
    const mgrSteer = openSessionManager(hSteer.root);
    const sSteer = await openPiAgentSession({
      link: hSteer.link,
      command: hSteer.command,
      access: "full",
      cwd: hSteer.projectDir,
      computer: { id: "studio", name: "工作站" },
      manager: mgrSteer,
      onSessionId: () => {},
      onPermission: async () => "",
    });
    try {
      const userStarts: string[] = [];
      sSteer.subscribe((e) => {
        if (e.type === "message_start" && e.message.role === "user") {
          userStarts.push(textOfContent(e.message.content));
        }
      });
      const turn = sSteer.prompt("第一句");
      await waitFor(() => userStarts.includes("第一句"));
      expect(sSteer.isStreaming).toBe(true);
      await sSteer.steer("中途补充");
      await turn;
      expect(userStarts).toEqual(["第一句", "中途补充"]);
      expect(hSteer.readEvents().some((e) => e.type === "steer" && e.message === "中途补充")).toBe(true);
      const loggedUsers = mgrSteer.getEntries().filter((e) => e.type === "message" && e.message.role === "user");
      expect(loggedUsers).toHaveLength(2);
    } finally {
      sSteer.dispose();
    }
  });

  it("指定模型与思考强度：对得上、对不上和没有配好模型", async () => {
    // 1. 对得上（包含模型 id 里带斜杠的供应商，如 openrouter/org/coder-mini）
    const hOk = makeFakePiHarness({ mode: "basic" });
    const sOk = await openPiAgentSession({
      link: hOk.link,
      command: hOk.command,
      access: "full",
      cwd: hOk.projectDir,
      computer: { id: "studio", name: "工作站" },
      manager: openSessionManager(hOk.root),
      model: "coder-pro",
      thinking: "high",
      onSessionId: () => {},
      onPermission: async () => "",
    });
    try {
      expect(sOk.picked).toEqual({
        model: { value: "acme/coder-pro", name: "Coder Pro" },
        thinking: { value: "high", name: "high" },
      });
      const evs = hOk.readEvents();
      const modelIdx = evs.findIndex((e) => e.type === "set_model");
      const thinkIdx = evs.findIndex((e) => e.type === "set_thinking_level");
      expect(modelIdx).toBeGreaterThanOrEqual(0);
      expect(thinkIdx).toBeGreaterThan(modelIdx);
      expect(evs[modelIdx]).toMatchObject({ provider: "acme", modelId: "coder-pro" });
      expect(evs[thinkIdx]).toMatchObject({ level: "high" });
    } finally {
      sOk.dispose();
    }

    // 1b. modelId 带斜杠时 provider 和 modelId 正确分开
    const hSlash = makeFakePiHarness({ mode: "basic" });
    const sSlash = await openPiAgentSession({
      link: hSlash.link,
      command: hSlash.command,
      access: "full",
      cwd: hSlash.projectDir,
      computer: { id: "studio", name: "工作站" },
      manager: openSessionManager(hSlash.root),
      model: "Coder Mini",
      onSessionId: () => {},
      onPermission: async () => "",
    });
    try {
      expect(sSlash.picked?.model).toEqual({ value: "openrouter/org/coder-mini", name: "Coder Mini" });
      expect(hSlash.readEvents().find((e) => e.type === "set_model")).toMatchObject({
        provider: "openrouter",
        modelId: "org/coder-mini",
      });
    } finally {
      sSlash.dispose();
    }

    // 2. 对不上：报错并结束进程
    const hBad = makeFakePiHarness({ mode: "basic" });
    await expect(
      openPiAgentSession({
        link: hBad.link,
        command: hBad.command,
        access: "full",
        cwd: hBad.projectDir,
        computer: { id: "studio", name: "工作站" },
        manager: openSessionManager(hBad.root),
        model: "nonexistent-model",
        onSessionId: () => {},
        onPermission: async () => "",
      }),
    ).rejects.toThrow("pi 的模型里没有「nonexistent-model」");
    await waitFor(() => hBad.spawnedChildren[0]!.exitCode !== null || hBad.spawnedChildren[0]!.signalCode !== null);

    // 3. 没有可用模型
    const hEmpty = makeFakePiHarness({ mode: "basic", env: { FAKE_PI_NO_MODELS: "1" } });
    await expect(
      openPiAgentSession({
        link: hEmpty.link,
        command: hEmpty.command,
        access: "full",
        cwd: hEmpty.projectDir,
        computer: { id: "studio", name: "工作站" },
        manager: openSessionManager(hEmpty.root),
        onSessionId: () => {},
        onPermission: async () => "",
      }),
    ).rejects.toThrow("pi 在电脑「工作站」上没有可用的模型，请在那台电脑上配置后重试");
  });

  it("续做：换得成（保留会话并照样设模型和思考强度）和换不成（开新会话并第一句带 fallbackContext）", async () => {
    const h = makeFakePiHarness({ mode: "basic" });
    const manager = openSessionManager(h.root);
    let savedSessionId = "";

    // 第一轮
    const s1 = await openPiAgentSession({
      link: h.link,
      command: h.command,
      access: "full",
      cwd: h.projectDir,
      computer: { id: "studio", name: "工作站" },
      manager,
      onSessionId: (id) => { savedSessionId = id; },
      onPermission: async () => "",
    });
    await s1.prompt("初始任务");
    s1.dispose();
    expect(savedSessionId).toBe("/tmp/fake-pi/pi-sess-1.jsonl");

    // 续做成功：switch_session 换回去，且按 4 设模型和思考强度
    let resumedId = "";
    const s2 = await openPiAgentSession({
      link: h.link,
      command: h.command,
      access: "full",
      cwd: h.projectDir,
      computer: { id: "studio", name: "工作站" },
      manager,
      model: "coder-pro",
      thinking: "low",
      resumeSessionId: savedSessionId,
      fallbackContext: { instruction: "原始说明", previousSummary: "第一轮结果" },
      onSessionId: (id) => { resumedId = id; },
      onPermission: async () => "",
    });
    try {
      expect(resumedId).toBe(savedSessionId);
      expect(s2.picked).toEqual({
        model: { value: "acme/coder-pro", name: "Coder Pro" },
        thinking: { value: "low", name: "low" },
      });
      await s2.prompt("再补个测试");
      const prompts = h.readEvents().filter((e) => e.type === "prompt");
      expect(prompts.at(-1)?.message).toBe("再补个测试");
      expect(prompts.at(-1)?.sessionFile).toBe(savedSessionId);
    } finally {
      s2.dispose();
    }

    // 续做失败（失败或 cancelled）：在新会话做，发给 pi 的第一句带 fallbackContext，日志里用户消息保持原补充文字
    for (const failMode of ["resume_fail", "resume_cancel"]) {
      h.setMode(failMode);
      let newSessionId = "";
      const s3 = await openPiAgentSession({
        link: h.link,
        command: h.command,
        access: "full",
        cwd: h.projectDir,
        computer: { id: "studio", name: "工作站" },
        manager,
        resumeSessionId: savedSessionId,
        fallbackContext: { instruction: "原始任务说明内容", previousSummary: "上一轮总结内容" },
        onSessionId: (id) => { newSessionId = id; },
        onPermission: async () => "",
      });
      try {
        expect(newSessionId).not.toBe(savedSessionId);
        await s3.prompt("继续改文档");
        const sentPrompt = String(h.readEvents().filter((e) => e.type === "prompt").at(-1)?.message ?? "");
        expect(sentPrompt).toContain("原始任务说明内容");
        expect(sentPrompt).toContain("上一轮总结内容");
        expect(sentPrompt).toContain("继续改文档");
        expect(sentPrompt).toContain("你在后台做这件事，用户不在旁边");
        // 日志里记的是用户原话
        const lastUser = manager.getEntries().findLast((e) => e.type === "message" && e.message.role === "user")!;
        expect(textOfContent(lastUser.message.content)).toBe("继续改文档");
      } finally {
        s3.dispose();
      }
    }
  });

  it("需要批准：写入扩展、允许一次、同类不再询问、不允许，以及其他扩展的 confirm/select/input/editor", async () => {
    const h = makeFakePiHarness({ mode: "approve" });
    const cards: AgentPermissionCardInput[] = [];
    const answers = ["A", "B", "C", "A", "C"];

    const session = await openPiAgentSession({
      link: h.link,
      command: h.command,
      access: "ask",
      cwd: h.projectDir,
      computer: { id: "studio", name: "工作站" },
      manager: openSessionManager(h.root),
      onSessionId: () => {},
      onPermission: async (card) => {
        cards.push(card);
        return answers.shift() ?? "";
      },
    });

    try {
      // 扩展已写入数据目录 coding-agents/hob-approve.ts，且启动带了 --extension
      const expectedExt = join(h.dataDir, "coding-agents", "hob-approve.ts");
      expect(h.writtenFiles.has(expectedExt)).toBe(true);
      const spawnEv = h.readEvents().find((e) => e.type === "spawn");
      expect(spawnEv?.argv).toContain("--extension");
      expect(spawnEv?.argv).toContain(expectedExt);

      await session.prompt("执行一系列需要批准的操作");

      // 一共出了 5 张卡（第 3 次 edit 同类不再询问被直接放行，input/editor/notify/setStatus 不出卡）
      expect(cards).toHaveLength(5);

      // 1. bash
      expect(cards[0]!.title).toBe("允许 pi 运行这条命令？");
      expect(cards[0]!.detail).toContain("npm test");
      expect(cards[0]!.detail).toContain("工作站");
      expect(cards[0]!.options).toEqual([
        { key: "A", label: "允许一次" },
        { key: "B", label: "允许，同类操作不再询问" },
        { key: "C", label: "不允许" },
      ]);

      // 2. edit（带 diff）
      expect(cards[1]!.title).toBe("允许 pi 修改这个文件？");
      expect(cards[1]!.detail).toContain("/proj/src/a.ts");
      expect(cards[1]!.detail).toContain("- const a = 1;");
      expect(cards[1]!.detail).toContain("+ const a = 2;");

      // 3. write（带 diff，选不允许）
      expect(cards[2]!.title).toBe("允许 pi 修改这个文件？");
      expect(cards[2]!.detail).toContain("/proj/note.txt");
      expect(cards[2]!.detail).toContain("+ hello");

      // 4. 别的扩展的 confirm（只有允许一次和不允许）
      expect(cards[3]!.title).toBe("Clear cache?");
      expect(cards[3]!.detail).toBe("Will remove temp files.");
      expect(cards[3]!.options).toEqual([
        { key: "A", label: "允许一次" },
        { key: "B", label: "不允许" },
      ]);

      // 5. 别的扩展的 select（最多 4 个选项）
      expect(cards[4]!.title).toBe("Pick target");
      expect(cards[4]!.options).toEqual([
        { key: "A", label: "dev" },
        { key: "B", label: "staging" },
        { key: "C", label: "prod" },
        { key: "D", label: "canary" },
      ]);

      const uiResponses = h.readEvents().filter((e) => e.type === "ui_res");
      expect(uiResponses).toEqual([
        { type: "ui_res", id: "ui-1", res: { type: "extension_ui_response", id: "ui-1", confirmed: true } },
        { type: "ui_res", id: "ui-2", res: { type: "extension_ui_response", id: "ui-2", confirmed: true } },
        { type: "ui_res", id: "ui-3", res: { type: "extension_ui_response", id: "ui-3", confirmed: true } },
        { type: "ui_res", id: "ui-4", res: { type: "extension_ui_response", id: "ui-4", confirmed: false } },
        { type: "ui_res", id: "ui-5", res: { type: "extension_ui_response", id: "ui-5", confirmed: true } },
        { type: "ui_res", id: "ui-6", res: { type: "extension_ui_response", id: "ui-6", value: "prod" } },
        { type: "ui_res", id: "ui-7", res: { type: "extension_ui_response", id: "ui-7", cancelled: true } },
        { type: "ui_res", id: "ui-8", res: { type: "extension_ui_response", id: "ui-8", cancelled: true } },
      ]);
    } finally {
      session.dispose();
    }
  });

  it("扩展没加载时不开始，结束进程并报 ACP 同款错误", async () => {
    const h = makeFakePiHarness({ mode: "basic", env: { FAKE_PI_NO_EXT: "1" } });
    await expect(
      openPiAgentSession({
        link: h.link,
        command: h.command,
        access: "ask",
        cwd: h.projectDir,
        computer: { id: "studio", name: "工作站" },
        manager: openSessionManager(h.root),
        onSessionId: () => {},
        onPermission: async () => "",
      }),
    ).rejects.toThrow("pi 无法切换到需要批准的模式，任务没有开始。可以在「设置 → 电脑」将它的权限改为完全访问。");
    await waitFor(() => h.spawnedChildren[0]!.exitCode !== null || h.spawnedChildren[0]!.signalCode !== null);
  });

  it("停止：发 abort、取消待答批准卡、停止后不再发事件、关闭进程", async () => {
    const h = makeFakePiHarness({ mode: "abort_wait" });
    let permSignal: AbortSignal | undefined;
    let cardShown = false;

    const session = await openPiAgentSession({
      link: h.link,
      command: h.command,
      access: "ask",
      cwd: h.projectDir,
      computer: { id: "studio", name: "工作站" },
      manager: openSessionManager(h.root),
      onSessionId: () => {},
      onPermission: (_card, signal) => {
        cardShown = true;
        permSignal = signal;
        return new Promise<string>((resolve) => {
          signal.addEventListener("abort", () => resolve(""), { once: true });
        });
      },
    });

    const afterAbortEvents: AgentSessionEvent[] = [];
    let aborted = false;
    session.subscribe((ev) => {
      if (aborted) afterAbortEvents.push(ev);
    });

    const turn = session.prompt("跑部署");
    await waitFor(() => cardShown);

    aborted = true;
    await session.abort();
    await turn;

    expect(permSignal?.aborted).toBe(true);
    expect(afterAbortEvents).toEqual([]);
    expect(h.readEvents().some((e) => e.type === "abort")).toBe(true);
    await waitFor(() => h.spawnedChildren[0]!.exitCode !== null || h.spawnedChildren[0]!.signalCode !== null);
  });

  it("进程中途退出与电脑断线：补完未结束工具、记录脱敏后的错误并触发 agent_settled", async () => {
    // 1. 进程崩溃退出
    const hCrash = makeFakePiHarness({ mode: "crash" });
    const mgrCrash = openSessionManager(hCrash.root);
    const sCrash = await openPiAgentSession({
      link: hCrash.link,
      command: hCrash.command,
      access: "full",
      cwd: hCrash.projectDir,
      computer: { id: "studio", name: "工作站" },
      manager: mgrCrash,
      onSessionId: () => {},
      onPermission: async () => "",
    });
    try {
      const events: AgentSessionEvent[] = [];
      sCrash.subscribe((e) => events.push(e));
      await sCrash.prompt("触发崩溃");

      const toolEnd = events.find((e) => e.type === "tool_execution_end");
      expect(toolEnd?.type === "tool_execution_end" && toolEnd.isError).toBe(true);

      const errEnd = events.findLast((e) => e.type === "message_end" && e.message.role === "assistant");
      expect(errEnd?.type === "message_end" && errEnd.message.role === "assistant" && errEnd.message.stopReason).toBe("error");
      const reason = errEnd?.type === "message_end" && errEnd.message.role === "assistant" ? errEnd.message.errorMessage ?? "" : "";
      expect(reason).toContain("pi 意外退出（2）");
      expect(reason).toContain("crashed badly");
      expect(reason).not.toContain("sk-secret-1234567890abcdef");
      expect(events.filter((e) => e.type === "agent_settled")).toHaveLength(1);
    } finally {
      sCrash.dispose();
    }

    // 2. 电脑断线
    const hLost = makeFakePiHarness({ mode: "abort_wait" });
    let waiting = false;
    const sLost = await openPiAgentSession({
      link: hLost.link,
      command: hLost.command,
      access: "ask",
      cwd: hLost.projectDir,
      computer: { id: "studio", name: "工作站" },
      manager: openSessionManager(hLost.root),
      onSessionId: () => {},
      onPermission: (_card, signal) => {
        waiting = true;
        return new Promise<string>((resolve) => {
          signal.addEventListener("abort", () => resolve(""), { once: true });
        });
      },
    });
    try {
      const events: AgentSessionEvent[] = [];
      sLost.subscribe((e) => events.push(e));
      const turn = sLost.prompt("断线测试");
      await waitFor(() => waiting);
      hLost.disconnectActiveChild();
      await turn;
      const errEnd = events.findLast((e) => e.type === "message_end" && e.message.role === "assistant");
      const reason = errEnd?.type === "message_end" && errEnd.message.role === "assistant" ? errEnd.message.errorMessage ?? "" : "";
      expect(reason).toBe("电脑「工作站」断开了连接");
    } finally {
      sLost.dispose();
    }
  });

  it("真实 pi：用本地假 OpenAI SSE 服务器走完一轮（bash echo hi → 回复）与需要批准拒绝", async () => {
    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        messages?: Array<{ role?: string; content?: unknown }>;
      };
      const toolMsg = [...(body.messages ?? [])].reverse().find((m) => m.role === "tool");

      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const sse = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

      if (!toolMsg) {
        sse({
          id: "cmpl-1",
          object: "chat.completion.chunk",
          created: 1,
          model: "fake-model",
          choices: [{
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [{ index: 0, id: "call_bash_1", type: "function", function: { name: "bash", arguments: "" } }],
            },
            finish_reason: null,
          }],
        });
        sse({
          id: "cmpl-1",
          object: "chat.completion.chunk",
          created: 1,
          model: "fake-model",
          choices: [{
            index: 0,
            delta: {
              tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ command: "echo hi" }) } }],
            },
            finish_reason: null,
          }],
        });
        sse({
          id: "cmpl-1",
          object: "chat.completion.chunk",
          created: 1,
          model: "fake-model",
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          usage: { prompt_tokens: 15, completion_tokens: 10, total_tokens: 25 },
        });
      } else {
        const toolText = typeof toolMsg.content === "string"
          ? toolMsg.content
          : Array.isArray(toolMsg.content)
            ? toolMsg.content.map((b: { text?: string }) => b.text ?? "").join("")
            : "";
        const reply = toolText.includes("用户不允许") ? "收到：命令已被用户拒绝。" : `完成：输出是 ${toolText.trim()}`;
        sse({
          id: "cmpl-2",
          object: "chat.completion.chunk",
          created: 1,
          model: "fake-model",
          choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }],
        });
        sse({
          id: "cmpl-2",
          object: "chat.completion.chunk",
          created: 1,
          model: "fake-model",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 30, completion_tokens: 12, total_tokens: 42 },
        });
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    const runReal = async (access: CodingAgentAccess, decision: string) => {
      const piHome = makeTempDir("hob-real-pi-home-");
      const agentDir = join(piHome, ".pi", "agent");
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(
        join(agentDir, "models.json"),
        JSON.stringify({
          providers: {
            fake: {
              baseUrl: `http://127.0.0.1:${port}/v1`,
              api: "openai-completions",
              apiKey: "fake-key",
              models: [{ id: "fake-model", name: "Fake Model" }],
            },
          },
        }),
      );

      const h = makeFakePiHarness({
        realPi: true,
        env: {
          HOME: piHome,
          PI_CODING_AGENT_DIR: agentDir,
          PI_OFFLINE: "1",
        },
      });
      const manager = openSessionManager(h.root);
      const cards: AgentPermissionCardInput[] = [];
      const sessionIds: string[] = [];

      const session = await openPiAgentSession({
        link: h.link,
        command: h.command,
        access,
        cwd: h.projectDir,
        computer: { id: "studio", name: "工作站" },
        manager,
        model: "fake/fake-model",
        onSessionId: (id) => sessionIds.push(id),
        onPermission: async (card) => {
          cards.push(card);
          return decision;
        },
      });

      const events: AgentSessionEvent[] = [];
      session.subscribe((ev) => events.push(ev));
      try {
        await session.prompt("请执行 echo hi 并告诉我结果");
        return { session, manager, events, cards, sessionIds };
      } finally {
        session.dispose();
      }
    };

    try {
      // 1. 完整一轮（full 模式）
      const fullRun = await runReal("full", "");
      expect(fullRun.sessionIds).toHaveLength(1);
      expect(fullRun.session.picked?.model).toEqual({ value: "fake/fake-model", name: "Fake Model" });
      expect(fullRun.cards).toEqual([]);
      const fullToolEnd = fullRun.events.find((e) => e.type === "tool_execution_end");
      expect(fullToolEnd?.type === "tool_execution_end" && fullToolEnd.isError).toBe(false);
      expect(fullToolEnd?.type === "tool_execution_end" && textOfContent(fullToolEnd.result?.content).trim()).toBe("hi");
      expect(fullToolEnd?.type === "tool_execution_end" && fullToolEnd.result?.details).toEqual({
        computer: { id: "studio", name: "工作站" },
      });
      const fullAssistantEnd = fullRun.events.findLast((e) => e.type === "message_end" && e.message.role === "assistant");
      expect(fullAssistantEnd?.type === "message_end" && textOfContent(fullAssistantEnd.message.content)).toContain("输出是 hi");
      for (const entry of fullRun.manager.getEntries().filter((e) => e.type === "message")) {
        expect((entry.message as unknown as Record<string, unknown>).usage).toBeUndefined();
      }

      // 2. 需要批准 → 不允许（ask 模式，真实加载 hob-approve.ts 扩展并拦截 bash）
      const askRun = await runReal("ask", "C");
      expect(askRun.cards).toHaveLength(1);
      expect(askRun.cards[0]!.title).toBe("允许 pi 运行这条命令？");
      expect(askRun.cards[0]!.detail).toContain("echo hi");
      const askToolEnd = askRun.events.find((e) => e.type === "tool_execution_end");
      expect(askToolEnd?.type === "tool_execution_end" && askToolEnd.isError).toBe(true);
      expect(askToolEnd?.type === "tool_execution_end" && textOfContent(askToolEnd.result?.content)).toContain("用户不允许这一步。");
      const askAssistantEnd = askRun.events.findLast((e) => e.type === "message_end" && e.message.role === "assistant");
      expect(askAssistantEnd?.type === "message_end" && textOfContent(askAssistantEnd.message.content)).toContain("命令已被用户拒绝");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30_000);
});
