// hob acp 端到端集成测试：真实 HTTP/WS Hob 服务 + 假模型 + hob acp 子进程 + @agentclientprotocol/sdk 客户端。
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
  ClientApp,
  ndJsonStream,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type InitializeResponse,
  type NewSessionResponse,
  type PromptResponse,
  type SessionNotification,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCliClient, readSavedLogin, signLocalCookie, writeSavedLogin } from "../src/cli-client.ts";
import { runCli } from "../src/cli.ts";
import { buildJobStepContent, formatNonTextItemMarkdown, mapToolKind } from "../src/cli-acp-format.ts";
import { createEventsUpgrade } from "../src/events-ws.ts";
import { createApp } from "../src/http.ts";
import { makeHob, text, waitFor, type TestHob } from "./helpers.ts";

const HOB_BIN = fileURLToPath(new URL("../../bin/hob.mjs", import.meta.url));
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface SpawnedAcpClient {
  child: ChildProcessWithoutNullStreams;
  conn: ReturnType<ClientApp["connect"]>;
  updates: SessionNotification[];
  rawStdoutLines: string[];
  stderrText: () => string;
  closeAndWaitExit: () => Promise<number | null>;
}

function spawnAcpClient(options: {
  args: string[];
  homeDir: string;
  hobHome: string;
  onElicitation?: (params: CreateElicitationRequest) => Promise<CreateElicitationResponse> | CreateElicitationResponse;
  onCancelRequest?: (params: { requestId: string | number }) => void;
}): SpawnedAcpClient {
  const child = spawn(process.execPath, [HOB_BIN, "acp", ...options.args], {
    env: {
      ...process.env,
      HOME: options.homeDir,
      HOB_HOME: options.hobHome,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const rawStdoutLines: string[] = [];
  let stderrBuf = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderrBuf += chunk.toString("utf8");
  });

  // 逐行截获 stdout，验证每一行都是合法的 JSON-RPC 2.0，同时原样喂给 SDK 的 ndJsonStream
  let lineBuf = "";
  const tappedReadable = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      child.stdout.on("data", (chunk: Buffer) => {
        lineBuf += chunk.toString("utf8");
        for (;;) {
          const nl = lineBuf.indexOf("\n");
          if (nl < 0) break;
          const line = lineBuf.slice(0, nl);
          lineBuf = lineBuf.slice(nl + 1);
          if (line.trim()) {
            rawStdoutLines.push(line);
            try {
              const parsed = JSON.parse(line) as { method?: unknown; params?: { requestId?: string | number } };
              if (parsed.method === "$/cancel_request" && parsed.params?.requestId !== undefined) {
                options.onCancelRequest?.({ requestId: parsed.params.requestId });
              }
            } catch { /* asserted in closeAndWaitExit */ }
          }
        }
        if (!closed) {
          try { controller.enqueue(new Uint8Array(chunk)); } catch { closed = true; }
        }
      });
      child.stdout.on("end", () => {
        if (lineBuf.trim()) rawStdoutLines.push(lineBuf);
        if (!closed) {
          closed = true;
          try { controller.close(); } catch { /* stream already cancelled */ }
        }
      });
      child.stdout.on("error", (err) => {
        if (!closed) {
          closed = true;
          try { controller.error(err); } catch { /* ignore */ }
        }
      });
    },
  });
  const writable = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>;

  const updates: SessionNotification[] = [];
  const app = new ClientApp()
    .onNotification("session/update", ({ params }) => {
      updates.push(params);
    });

  if (options.onElicitation) {
    app.onRequest("elicitation/create", async ({ params }) => await options.onElicitation!(params));
  }

  const conn = app.connect(ndJsonStream(writable, tappedReadable));

  const exitPromise = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => resolve(code));
  });

  const closeAndWaitExit = async (): Promise<number | null> => {
    conn.close();
    try { child.stdin.end(); } catch { /* ignore */ }
    const code = await Promise.race([
      exitPromise,
      new Promise<number | null>((resolve) => setTimeout(() => {
        child.kill("SIGKILL");
        resolve(null);
      }, 5_000)),
    ]);
    // 断言 stdout 每一行都能解析成 JSON-RPC 2.0
    for (const line of rawStdoutLines) {
      const parsed = JSON.parse(line) as { jsonrpc?: unknown };
      expect(parsed.jsonrpc).toBe("2.0");
    }
    return code;
  };

  return {
    child,
    conn,
    updates,
    rawStdoutLines,
    stderrText: () => stderrBuf,
    closeAndWaitExit,
  };
}

function collectAgentText(updates: readonly SessionNotification[], sessionId?: string): string {
  return updates
    .filter((n) => (!sessionId || n.sessionId === sessionId) && n.update.sessionUpdate === "agent_message_chunk")
    .map((n) => {
      const u = n.update as Extract<SessionUpdate, { sessionUpdate: "agent_message_chunk" }>;
      return u.content.type === "text" ? u.content.text : "";
    })
    .join("");
}

function isWorkerContext(ctx: { messages?: Array<{ role?: string; content?: unknown; sections?: unknown }> }): boolean {
  const first = ctx.messages?.[0];
  return JSON.stringify(first ?? "").includes("派出的后台任务");
}

function lastMessageInfo(ctx: { messages?: Array<{ role?: string; content?: unknown }> }): { role: string; text: string } {
  const last = ctx.messages?.[ctx.messages.length - 1];
  const role = last?.role ?? "";
  const textVal = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
  return { role, text: textVal };
}

describe("hob acp 端到端集成测试", () => {
  let hob: TestHob;
  let server: ReturnType<typeof serve>;
  let eventsWs: ReturnType<typeof createEventsUpgrade>;
  let baseUrl: string;
  let bearerToken: string;
  let clientHome: string;
  let clientHobHome: string;

  beforeAll(async () => {
    hob = makeHob(
      {
        settings: {
          general: {
            background: {
              followUp: false,
              homeSuggestions: false,
              ideas: false,
              sedimentHint: false,
              topicName: false,
              lookEmblem: false,
            },
          },
        },
      },
      { memory: "off", tokensPerSecond: 1000 },
    );
    // 添加一个多话题助手
    const now = new Date().toISOString();
    hob.runtime.store.saveAssistant({
      id: "dev",
      name: "研发助手",
      duty: "排查代码与写测试",
      sprite: "flame:blue",
      primary: false,
      pinned: false,
      hidden: false,
      notify: true,
      topics: { enabledAt: now },
      createdAt: now,
    });

    const app = createApp(hob.runtime, { home: hob.home });
    eventsWs = createEventsUpgrade(hob.runtime);
    server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    server.on("upgrade", (req, socket, head) => {
      if (req.url?.startsWith("/api/events/ws")) eventsWs.handle(req, socket, head);
    });
    await new Promise<void>((done) => (server.listening ? done() : server.once("listening", done)));
    const port = (server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;

    // 用密码登录获取真实 CLI Bearer 令牌
    const loginRes = await fetch(`${baseUrl}/api/auth/app/password`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "test", device: { name: "test-editor", appVersion: "2.0.0" } }),
    });
    expect(loginRes.status).toBe(200);
    const loginBody = await loginRes.json() as { token: string };
    bearerToken = loginBody.token;

    clientHome = makeTempDir("hob-acp-home-");
    clientHobHome = makeTempDir("hob-acp-hobhome-");
    writeSavedLogin({ url: baseUrl, token: bearerToken }, { HOME: clientHome });
  });

  afterAll(async () => {
    eventsWs?.close();
    server?.close();
    hob?.close();
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("没登录时回 auth_required (-32000)，且报错里含 hob login 命令", async () => {
    const emptyHome = makeTempDir("hob-acp-unauth-home-");
    const emptyHobHome = makeTempDir("hob-acp-unauth-hobhome-");
    const acp = spawnAcpClient({
      args: ["--url", baseUrl],
      homeDir: emptyHome,
      hobHome: emptyHobHome,
    });
    try {
      const init = await acp.conn.agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { auth: { terminal: true } },
        clientInfo: { name: "zed", title: "Zed", version: "1.0.0" },
      }) as InitializeResponse;
      expect(init.protocolVersion).toBe(1);
      expect(init.agentInfo?.name).toBe("hob");
      expect(init.agentCapabilities?.loadSession).toBe(true);
      expect(init.agentCapabilities?.sessionCapabilities?.resume).toEqual({});
      expect(init.agentCapabilities?.promptCapabilities?.image).toBe(true);
      expect(init.agentCapabilities?.promptCapabilities?.embeddedContext).toBe(true);
      expect(init.authMethods).toEqual([
        expect.objectContaining({ type: "terminal", args: ["--login"] }),
      ]);

      await expect(
        acp.conn.agent.request("session/new", { cwd: "/tmp/proj", mcpServers: [] }),
      ).rejects.toMatchObject({
        code: -32000,
        message: expect.stringContaining(`hob login ${baseUrl}`),
      });
    } finally {
      const code = await acp.closeAndWaitExit();
      expect(code).toBe(0);
    }
  });

  it("单会话助手、多话题助手、mcpServers、client 上下文与配置切换锁定，以及 session/load 跨进程恢复与非法会话编号拦截", async () => {
    const seenPrompts: string[] = [];
    const replyWith = (body: string) => (ctx: { messages: Array<{ content?: unknown }> }) => {
      const last = ctx.messages[ctx.messages.length - 1];
      seenPrompts.push(typeof last?.content === "string" ? last.content : JSON.stringify(last?.content));
      return text(body);
    };
    hob.faux.setResponses([
      replyWith("单聊第一段回复，内容完整不重复。"),
      replyWith("话题里的第一条回复。"),
      replyWith("加载后继续聊的回复。"),
    ]);

    const acp1 = spawnAcpClient({
      args: ["--url", baseUrl],
      homeDir: clientHome,
      hobHome: clientHobHome,
    });
    let topicSessionId = "";
    let singleSessionId = "";

    try {
      await acp1.conn.agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "t3", title: "T3 Code", version: "0.5.0" },
      });

      // 1. 单会话助手 + 带 mcpServers 开会话不报错
      const s1 = await acp1.conn.agent.request("session/new", {
        cwd: "/workspace/alpha",
        mcpServers: [{ name: "editor-mcp", command: "/bin/true", args: [], env: [] }],
      }) as NewSessionResponse;
      singleSessionId = s1.sessionId;
      expect(s1.configOptions?.[0]).toMatchObject({
        id: "assistant",
        category: "model",
        type: "select",
        currentValue: "hob",
      });

      const p1 = await acp1.conn.agent.request("session/prompt", {
        sessionId: singleSessionId,
        prompt: [
          { type: "text", text: "你好主助手" },
          { type: "resource_link", uri: "file:///workspace/alpha/README.md", name: "README.md" },
        ],
      }) as PromptResponse;
      expect(p1.stopReason).toBe("end_turn");
      expect(collectAgentText(acp1.updates, singleSessionId)).toBe("单聊第一段回复，内容完整不重复。");
      expect(seenPrompts[0]).toContain("用户在 T3 Code 里发来这条");
      expect(seenPrompts[0]).toContain("/workspace/alpha");
      expect(seenPrompts[0]).toContain("[README.md](file:///workspace/alpha/README.md)");

      // 发过消息后不能更换助手
      await expect(
        acp1.conn.agent.request("session/set_config_option", {
          sessionId: singleSessionId,
          configId: "assistant",
          value: "dev",
        }),
      ).rejects.toMatchObject({ code: -32602 });

      // 2. 多话题助手：开会话时先不建话题，换到 dev，首条消息自动建话题
      const topicsBefore = hob.runtime.store.assistantTopics("dev").length;
      const s2 = await acp1.conn.agent.request("session/new", {
        cwd: "/workspace/beta",
        mcpServers: [],
      }) as NewSessionResponse;
      topicSessionId = s2.sessionId;
      expect(hob.runtime.store.assistantTopics("dev").length).toBe(topicsBefore);

      const switched = await acp1.conn.agent.request("session/set_config_option", {
        sessionId: topicSessionId,
        configId: "assistant",
        value: "dev",
      });
      expect(switched.configOptions[0]?.currentValue).toBe("dev");

      const p2 = await acp1.conn.agent.request("session/prompt", {
        sessionId: topicSessionId,
        prompt: [
          { type: "text", text: "帮我看看这段代码" },
          {
            type: "resource",
            resource: { uri: "file:///workspace/beta/app.ts", text: "export const answer = 42;" },
          },
        ],
      }) as PromptResponse;
      expect(p2.stopReason).toBe("end_turn");
      expect(collectAgentText(acp1.updates, topicSessionId)).toBe("话题里的第一条回复。");
      expect(seenPrompts[1]).toContain("用户在 T3 Code 里发来这条");
      expect(seenPrompts[1]).toContain("export const answer = 42;");

      const topicsAfter = hob.runtime.store.assistantTopics("dev");
      expect(topicsAfter.length).toBe(topicsBefore + 1);
      const createdTopic = topicsAfter[topicsAfter.length - 1]!;
      expect(hob.runtime.store.assistantTopicState("dev", createdTopic.id).client).toEqual({
        name: "T3 Code",
        cwd: "/workspace/beta",
      });

      // 检查 ~/.hob-acp/<sessionId>.json 权限
      const sessionFile = join(clientHome, ".hob-acp", `${topicSessionId}.json`);
      expect(existsSync(sessionFile)).toBe(true);
      if (process.platform !== "win32") {
        expect(statSync(join(clientHome, ".hob-acp")).mode & 0o777).toBe(0o700);
        expect(statSync(sessionFile).mode & 0o777).toBe(0o600);
      }

      // 不支持的内容块类型回 -32602
      await expect(
        acp1.conn.agent.request("session/prompt", {
          sessionId: topicSessionId,
          prompt: [{ type: "audio", mimeType: "audio/wav", data: "AAAA" }],
        }),
      ).rejects.toMatchObject({ code: -32602 });
    } finally {
      const code = await acp1.closeAndWaitExit();
      expect(code).toBe(0);
    }

    // 3. 新进程里用 session/load 接上话题并重放历史；非法会话编号 ../x 被拒绝
    const acp2 = spawnAcpClient({
      args: ["--url", baseUrl],
      homeDir: clientHome,
      hobHome: clientHobHome,
    });
    try {
      await acp2.conn.agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "zed", title: "Zed", version: "1.0.0" },
      });

      await expect(
        acp2.conn.agent.request("session/load", {
          sessionId: "../x",
          cwd: "/workspace/beta",
          mcpServers: [],
        }),
      ).rejects.toMatchObject({ code: -32602 });

      await acp2.conn.agent.request("session/load", {
        sessionId: topicSessionId,
        cwd: "/workspace/beta",
        mcpServers: [],
      });

      const replayedUser = acp2.updates.filter((u) => u.update.sessionUpdate === "user_message_chunk");
      const replayedAgent = acp2.updates.filter((u) => u.update.sessionUpdate === "agent_message_chunk");
      expect(replayedUser.length).toBeGreaterThanOrEqual(1);
      expect(replayedAgent.map((u) => (u.update as { content: { text?: string } }).content.text).join("")).toContain("话题里的第一条回复。");

      // 加载后继续发消息
      const p3 = await acp2.conn.agent.request("session/prompt", {
        sessionId: topicSessionId,
        prompt: [{ type: "text", text: "接着聊" }],
      }) as PromptResponse;
      expect(p3.stopReason).toBe("end_turn");
      expect(collectAgentText(acp2.updates, topicSessionId)).toContain("加载后继续聊的回复。");
    } finally {
      const code = await acp2.closeAndWaitExit();
      expect(code).toBe(0);
    }
  }, 30_000);

  it("后台任务：步骤上报、任务完成后等助手汇报才 end_turn；中途取消停掉任务；别处用户消息不转述", async () => {
    // 场景 A：开任务 -> worker 执行 bash -> worker report -> 助手汇报 -> end_turn
    // 同时在任务跑着时从别处（网页）发一条用户消息，确认那轮回复不转述给 ACP
    let releaseWorker!: () => void;
    const workerBlocked = new Promise<void>((resolve) => { releaseWorker = resolve; });
    let workerStarted!: () => void;
    const waitWorkerStarted = new Promise<void>((resolve) => { workerStarted = resolve; });

    let workerCalls = 0;
    const dispatcher = async (ctx: any) => {
      const last = lastMessageInfo(ctx);
      if (isWorkerContext(ctx)) {
        if (last.role === "toolResult" && last.text.includes("结果已记录")) return text("任务汇报完毕");
        workerCalls += 1;
        if (workerCalls === 1) {
          return fauxAssistantMessage([fauxToolCall("bash", { command: "echo acp-step-ok" })], { stopReason: "toolUse" });
        }
        workerStarted();
        await workerBlocked;
        return fauxAssistantMessage([fauxToolCall("report", { outcome: "done", result: "目录检查完成，一切正常" })], { stopReason: "toolUse" });
      }
      if (last.role === "toolResult") return text("任务已派出，完成后汇报。");
      if (last.text.includes("手机发来的旁路消息")) {
        return text("这是发给手机网页的私聊回复，绝不能出现在编辑器里。");
      }
      if (last.text.includes("[hob-event]")) {
        return text("任务全部完成：目录检查一切正常。");
      }
      return fauxAssistantMessage([
        fauxText("我开个任务检查一下。"),
        fauxToolCall("start_job", { title: "检查目录", note: "执行一次回显命令并汇报" }),
      ], { stopReason: "toolUse" });
    };
    hob.faux.setResponses(Array.from({ length: 16 }, () => dispatcher));

    const acp = spawnAcpClient({
      args: ["--url", baseUrl],
      homeDir: clientHome,
      hobHome: clientHobHome,
    });
    try {
      await acp.conn.agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "zed", title: "Zed", version: "1.0.0" },
      });
      const sess = await acp.conn.agent.request("session/new", { cwd: "/tmp/work", mcpServers: [] }) as NewSessionResponse;

      const promptPromise = acp.conn.agent.request("session/prompt", {
        sessionId: sess.sessionId,
        prompt: [{ type: "text", text: "请派任务检查目录" }],
      }) as Promise<PromptResponse>;

      // 等 worker 跑完 bash 并停在 gate
      await waitWorkerStarted;

      // 在任务运行期间，从网页给同一单聊助手发一条旁路消息
      const cookie = `hob=${signLocalCookie(hob.runtime.config.cookieSecret)}`;
      const webRes = await fetch(`${baseUrl}/api/assistants/hob/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ text: "手机发来的旁路消息" }),
      });
      expect(webRes.status).toBe(202);
      // 等旁路回合说完
      await waitFor(() => {
        const items = hob.runtime.router.allItems("hob");
        return items.some((i) => i.kind === "assistant" && i.text.includes("绝不能出现在编辑器里"));
      }, 10_000);
      await hob.runtime.router.waitIdle("hob");

      // 放行 worker -> report -> 助手汇报
      releaseWorker();
      const result = await promptPromise;
      expect(result.stopReason).toBe("end_turn");

      const textOut = collectAgentText(acp.updates, sess.sessionId);
      expect(textOut).toContain("我开个任务检查一下。");
      expect(textOut).toContain("任务全部完成：目录检查一切正常。");
      expect(textOut).not.toContain("绝不能出现在编辑器里");

      // 验证任务的 tool_call 和 bash 步骤的 tool_call（kind: execute）都发出来了
      const toolCalls = acp.updates
        .filter((u) => u.sessionId === sess.sessionId && u.update.sessionUpdate === "tool_call")
        .map((u) => u.update as Extract<SessionUpdate, { sessionUpdate: "tool_call" }>);
      expect(toolCalls.some((tc) => tc.kind === "execute" && tc.toolCallId.includes(":"))).toBe(true);
      expect(toolCalls.some((tc) => tc.title === "检查目录")).toBe(true);

      // 场景 B：中途 session/cancel，任务停了且回 cancelled
      let cancelWorkerStarted!: () => void;
      const waitCancelWorker = new Promise<void>((resolve) => { cancelWorkerStarted = resolve; });
      const cancelDispatcher = async (ctx: any) => {
        if (isWorkerContext(ctx)) {
          cancelWorkerStarted();
          return fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 30" })], { stopReason: "toolUse" });
        }
        const last = lastMessageInfo(ctx);
        if (last.role === "toolResult") return text("已开始长耗时扫描。");
        return fauxAssistantMessage([
          fauxText("开始长耗时任务。"),
          fauxToolCall("start_job", { title: "长耗时扫描", note: "运行一个长命令" }),
        ], { stopReason: "toolUse" });
      };
      hob.faux.setResponses(Array.from({ length: 8 }, () => cancelDispatcher));

      const cancelPrompt = acp.conn.agent.request("session/prompt", {
        sessionId: sess.sessionId,
        prompt: [{ type: "text", text: "跑一个长扫描" }],
      }) as Promise<PromptResponse>;

      await waitCancelWorker;
      await waitFor(() => hob.runtime.store.jobs().some((j) => j.title === "长耗时扫描" && j.status === "running"), 5_000);
      await acp.conn.agent.notify("session/cancel", { sessionId: sess.sessionId });
      const cancelRes = await cancelPrompt;
      expect(cancelRes.stopReason).toBe("cancelled");

      await waitFor(() => {
        const job = hob.runtime.store.jobs().find((j) => j.title === "长耗时扫描");
        return job?.status === "stopped";
      }, 5_000);
      await hob.runtime.jobs.waitIdle();
      await hob.runtime.router.waitIdle("hob");
    } finally {
      const code = await acp.closeAndWaitExit();
      expect(code).toBe(0);
    }
  }, 30_000);

  it("任务提问：支持表单、不支持表单、别处先答、含附带内容只给链接，以及关 stdin 不停任务", async () => {
    const makeJobAskDispatcher = (questionTitle: string, finalNote: string) => {
      let workerStep = 0;
      return async (ctx: any) => {
        const last = lastMessageInfo(ctx);
        if (isWorkerContext(ctx)) {
          if (last.role === "toolResult" && last.text.includes("结果已记录")) return text("任务完成");
          workerStep += 1;
          if (workerStep === 1) {
            return fauxAssistantMessage([
              fauxToolCall("ask_user", {
                title: questionTitle,
                detail: "请选择处理方案",
                options: [
                  { label: "保留旧版本" },
                  { label: "清理旧版本" },
                ],
              }),
            ], { stopReason: "toolUse" });
          }
          return fauxAssistantMessage([fauxToolCall("report", { outcome: "done", result: `${finalNote}（收到：${last.text.slice(0, 80)}）` })], { stopReason: "toolUse" });
        }
        if (last.role === "toolResult") return text("已派出。");
        if (last.text.includes("在等你回复")) {
          // 等用户答完任务的提问卡后再回 NO_REPLY，避免 finishUnansweredQuestions 提前让提问卡过期
          await waitFor(() => !hob.runtime.store.pendingApprovals().some((a) => a.title === questionTitle && a.status === "pending"), 15_000);
          return text("NO_REPLY");
        }
        if (last.text.includes("[hob-event]")) {
          return text(`汇报：${finalNote}`);
        }
        return fauxAssistantMessage([
          fauxText("我派任务去处理。"),
          fauxToolCall("start_job", { title: `任务-${questionTitle}`, note: "先询问用户再执行" }),
        ], { stopReason: "toolUse" });
      };
    };

    // 1. 支持 elicitation.form：弹出表单并提交答案 -> 任务继续 -> 汇报结束
    const formRequests: CreateElicitationRequest[] = [];
    const disp1 = makeJobAskDispatcher("要清理缓存吗", "表单流程完成");
    hob.faux.setResponses(Array.from({ length: 10 }, () => disp1));

    const acpForm = spawnAcpClient({
      args: ["--url", baseUrl],
      homeDir: clientHome,
      hobHome: clientHobHome,
      onElicitation: async (params) => {
        formRequests.push(params);
        return { action: "accept", content: { choice: "B" } };
      },
    });
    try {
      await acpForm.conn.agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { elicitation: { form: {} } },
        clientInfo: { name: "zed", title: "Zed", version: "1.0.0" },
      });
      const sess = await acpForm.conn.agent.request("session/new", { cwd: "/tmp/p1", mcpServers: [] }) as NewSessionResponse;
      const res = await acpForm.conn.agent.request("session/prompt", {
        sessionId: sess.sessionId,
        prompt: [{ type: "text", text: "检查缓存" }],
      }) as PromptResponse;
      expect(res.stopReason).toBe("end_turn");
      expect(formRequests).toHaveLength(1);
      expect(formRequests[0]?.mode).toBe("form");
      expect(collectAgentText(acpForm.updates, sess.sessionId)).toContain("汇报：表单流程完成");
    } finally {
      expect(await acpForm.closeAndWaitExit()).toBe(0);
    }

    // 2. 不支持 elicitation.form：把题目和选项写成文字并 end_turn；下一句按选项答并继续等任务完成
    const disp2 = makeJobAskDispatcher("要切换分支吗", "纯文字流程完成");
    hob.faux.setResponses(Array.from({ length: 10 }, () => disp2));

    const acpText = spawnAcpClient({
      args: ["--url", baseUrl],
      homeDir: clientHome,
      hobHome: clientHobHome,
    });
    try {
      await acpText.conn.agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "plain", title: "PlainEditor", version: "1.0.0" },
      });
      const sess = await acpText.conn.agent.request("session/new", { cwd: "/tmp/p2", mcpServers: [] }) as NewSessionResponse;
      const turn1 = await acpText.conn.agent.request("session/prompt", {
        sessionId: sess.sessionId,
        prompt: [{ type: "text", text: "准备切换" }],
      }) as PromptResponse;
      expect(turn1.stopReason).toBe("end_turn");
      const firstText = collectAgentText(acpText.updates, sess.sessionId);
      expect(firstText).toContain("要切换分支吗");
      expect(firstText).toContain("保留旧版本");
      expect(firstText).toContain("清理旧版本");

      // 下一句直接回答选项 label
      const turn2 = await acpText.conn.agent.request("session/prompt", {
        sessionId: sess.sessionId,
        prompt: [{ type: "text", text: "保留旧版本" }],
      }) as PromptResponse;
      expect(turn2.stopReason).toBe("end_turn");
      expect(collectAgentText(acpText.updates, sess.sessionId)).toContain("汇报：纯文字流程完成");
    } finally {
      expect(await acpText.closeAndWaitExit()).toBe(0);
    }

    // 3. 另一头先答了：客户端收到 $/cancel_request，晚到的表单回答被忽略，任务正常走完
    const cancelledReqIds: Array<string | number> = [];
    let formOpened!: () => void;
    const waitFormOpened = new Promise<void>((resolve) => { formOpened = resolve; });
    const disp3 = makeJobAskDispatcher("要同步配置吗", "别处先答完成");
    hob.faux.setResponses(Array.from({ length: 10 }, () => disp3));

    const acpRace = spawnAcpClient({
      args: ["--url", baseUrl],
      homeDir: clientHome,
      hobHome: clientHobHome,
      onCancelRequest: (p) => cancelledReqIds.push(p.requestId),
      onElicitation: async () => {
        formOpened();
        // 模拟用户一直没点表单，等别处先答完后很久才返回一个晚到的回答
        await new Promise((r) => setTimeout(r, 1500));
        return { action: "accept", content: { choice: "A" } };
      },
    });
    try {
      await acpRace.conn.agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { elicitation: { form: {} } },
        clientInfo: { name: "zed", title: "Zed", version: "1.0.0" },
      });
      const sess = await acpRace.conn.agent.request("session/new", { cwd: "/tmp/p3", mcpServers: [] }) as NewSessionResponse;
      const pRace = acpRace.conn.agent.request("session/prompt", {
        sessionId: sess.sessionId,
        prompt: [{ type: "text", text: "同步一下" }],
      }) as Promise<PromptResponse>;

      await waitFormOpened;
      // 另一头通过 HTTP 直接答掉这个审批
      const pendingApr = hob.runtime.store.pendingApprovals().find((a) => a.title === "要同步配置吗");
      expect(pendingApr).toBeDefined();
      const cookie = `hob=${signLocalCookie(hob.runtime.config.cookieSecret)}`;
      const ansRes = await fetch(`${baseUrl}/api/approvals/${pendingApr!.id}`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ key: "B" }),
      });
      expect(ansRes.status).toBe(200);

      const raceResult = await pRace;
      expect(raceResult.stopReason).toBe("end_turn");
      expect(cancelledReqIds.length).toBeGreaterThanOrEqual(1);
      expect(collectAgentText(acpRace.updates, sess.sessionId)).toContain("汇报：别处先答完成");
    } finally {
      expect(await acpRace.closeAndWaitExit()).toBe(0);
    }

    // 4. 带附带内容（如 appRelease / login）的审批：不弹表单，写一行「需要在 Hob 里处理：{标题}」加链接，继续等
    let specialJobStarted!: () => void;
    const waitSpecialJob = new Promise<void>((resolve) => { specialJobStarted = resolve; });
    let releaseSpecialJob!: () => void;
    const specialJobGate = new Promise<void>((resolve) => { releaseSpecialJob = resolve; });
    let specialWorkerCalls = 0;
    const disp4 = async (ctx: any) => {
      const last = lastMessageInfo(ctx);
      if (isWorkerContext(ctx)) {
        if (last.role === "toolResult" && last.text.includes("结果已记录")) return text("任务完成");
        specialWorkerCalls += 1;
        specialJobStarted();
        await specialJobGate;
        return fauxAssistantMessage([fauxToolCall("report", { outcome: "done", result: "特殊审批已处理完毕" })], { stopReason: "toolUse" });
      }
      if (last.role === "toolResult") return text("等待确认中。");
      if (last.text.includes("[hob-event]")) return text("汇报：特殊审批流程完成");
      return fauxAssistantMessage([
        fauxText("需要你在 Hob 确认一下。"),
        fauxToolCall("start_job", { title: "敏感发布任务", note: "等待确认" }),
      ], { stopReason: "toolUse" });
    };
    hob.faux.setResponses(Array.from({ length: 10 }, () => disp4));
    let specialElicitationCount = 0;
    const acpSpecial = spawnAcpClient({
      args: ["--url", baseUrl],
      homeDir: clientHome,
      hobHome: clientHobHome,
      onElicitation: async () => {
        specialElicitationCount += 1;
        return { action: "decline" };
      },
    });
    try {
      await acpSpecial.conn.agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { elicitation: { form: {} } },
        clientInfo: { name: "zed", title: "Zed", version: "1.0.0" },
      });
      const sess = await acpSpecial.conn.agent.request("session/new", { cwd: "/tmp/p4", mcpServers: [] }) as NewSessionResponse;
      const pSpecial = acpSpecial.conn.agent.request("session/prompt", {
        sessionId: sess.sessionId,
        prompt: [{ type: "text", text: "执行发布" }],
      }) as Promise<PromptResponse>;

      await waitSpecialJob;
      const job = hob.runtime.store.jobs().find((j) => j.title === "敏感发布任务")!;
      expect(job).toBeDefined();
      // 模拟发出带 login 附带内容的审批事件
      const loginApproval = {
        id: "apr-login-test",
        assistantId: "hob",
        title: "登录演示站点",
        options: [{ key: "A" as const, label: "完成" }],
        status: "pending" as const,
        source: "job" as const,
        jobId: job.id,
        login: { site: "example.com", reason: "需要登录" },
        createdAt: new Date().toISOString(),
      };
      hob.runtime.bus.emit({ type: "approval", approval: loginApproval });
      await waitFor(() => collectAgentText(acpSpecial.updates, sess.sessionId).includes("需要在 Hob 里处理：登录演示站点"), 5_000);
      expect(specialElicitationCount).toBe(0);
      expect(collectAgentText(acpSpecial.updates, sess.sessionId)).toContain(`${baseUrl}/#/chat/hob`);

      releaseSpecialJob();
      const spRes = await pSpecial;
      expect(spRes.stopReason).toBe("end_turn");
      expect(collectAgentText(acpSpecial.updates, sess.sessionId)).toContain("汇报：特殊审批流程完成");
    } finally {
      expect(await acpSpecial.closeAndWaitExit()).toBe(0);
    }

    // 5. stdin 关了：进程退出，Hob 里正在跑的任务仍在运行（不被停掉）
    let orphanJobStarted!: () => void;
    const waitOrphanJob = new Promise<void>((resolve) => { orphanJobStarted = resolve; });
    let releaseOrphan!: () => void;
    const orphanGate = new Promise<void>((resolve) => { releaseOrphan = resolve; });
    const disp5 = async (ctx: any) => {
      const last = lastMessageInfo(ctx);
      if (isWorkerContext(ctx)) {
        if (last.role === "toolResult" && last.text.includes("结果已记录")) return text("任务完成");
        orphanJobStarted();
        await orphanGate;
        return fauxAssistantMessage([fauxToolCall("report", { outcome: "done", result: "孤儿任务照常完成" })], { stopReason: "toolUse" });
      }
      if (last.role === "toolResult") return text("任务已派出。");
      if (last.text.includes("[hob-event]")) return text("孤儿任务完成了。");
      return fauxAssistantMessage([
        fauxText("后台继续跑。"),
        fauxToolCall("start_job", { title: "持久化任务", note: "关闭编辑器后也要继续跑" }),
      ], { stopReason: "toolUse" });
    };
    hob.faux.setResponses(Array.from({ length: 10 }, () => disp5));

    const acpOrphan = spawnAcpClient({
      args: ["--url", baseUrl],
      homeDir: clientHome,
      hobHome: clientHobHome,
    });
    try {
      await acpOrphan.conn.agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "zed", title: "Zed", version: "1.0.0" },
      });
      const sess = await acpOrphan.conn.agent.request("session/new", { cwd: "/tmp/p5", mcpServers: [] }) as NewSessionResponse;
      // 发起 prompt（不等待它结束）
      const pendingPrompt = acpOrphan.conn.agent.request("session/prompt", {
        sessionId: sess.sessionId,
        prompt: [{ type: "text", text: "开个持久任务" }],
      }).catch(() => undefined);

      await waitOrphanJob;
      const orphanJob = hob.runtime.store.jobs().find((j) => j.title === "持久化任务")!;
      expect(orphanJob).toBeDefined();
      expect(orphanJob.status).toBe("running");

      // 直接关掉 stdin -> 进程退出码为 0
      const exitCode = await acpOrphan.closeAndWaitExit();
      await pendingPrompt;
      expect(exitCode).toBe(0);

      // 任务仍在运行，没有被停掉
      const stillRunning = hob.runtime.store.job(orphanJob.id);
      expect(stillRunning?.status).toBe("running");

      // 放行任务并等它正常完成
      releaseOrphan();
      await waitFor(() => hob.runtime.store.job(orphanJob.id)?.status === "done", 10_000);
      await hob.runtime.router.waitIdle("hob");
    } finally {
      releaseOrphan();
    }
  }, 45_000);

  it("图片上传、session/resume、~/.hob-connect 电脑编号、--login、未知方法与工具/条目映射", async () => {
    // 1. 单元测试工具映射、edit diff 与非文字条目链接
    expect(mapToolKind("bash")).toBe("execute");
    expect(mapToolKind("read")).toBe("read");
    expect(mapToolKind("ls")).toBe("read");
    expect(mapToolKind("grep")).toBe("search");
    expect(mapToolKind("find")).toBe("search");
    expect(mapToolKind("edit")).toBe("edit");
    expect(mapToolKind("write")).toBe("edit");
    expect(mapToolKind("web_search")).toBe("fetch");
    expect(mapToolKind("web_fetch")).toBe("fetch");
    expect(mapToolKind("custom_tool")).toBe("other");

    const diffContent = buildJobStepContent({
      id: "s1",
      kind: "tool",
      at: new Date().toISOString(),
      name: "edit",
      args: { path: "/repo/a.ts", edits: [{ oldText: "const a = 1;", newText: "const a = 2;" }] },
      output: "已修改",
    });
    expect(diffContent).toEqual([
      { type: "diff", path: "/repo/a.ts", oldText: "const a = 1;", newText: "const a = 2;" },
      { type: "content", content: { type: "text", text: "已修改" } },
    ]);

    const fileMd = formatNonTextItemMarkdown(
      { kind: "file", id: "f1", at: "", path: "/tmp/report.md", name: "report.md", meta: "120 字" },
      { baseUrl: "https://hob.example.com", assistantId: "hob" },
    );
    expect(fileMd).toContain("[report.md](https://hob.example.com/#/chat/hob/file/");

    // 2. hob acp --login 走一遍登录流程并退出码 0
    const loginHome = makeTempDir("hob-acp-login-home-");
    const loginOut: string[] = [];
    const loginErr: string[] = [];
    const loginCode = await runCli(["acp", "--login", "--url", baseUrl], {
      env: { ...process.env, HOME: loginHome },
      stdinIsTTY: false,
      stdinText: "test\n",
      stdout: (s) => loginOut.push(s),
      stderr: (s) => loginErr.push(s),
    });
    expect(loginCode).toBe(0);
    expect(readSavedLogin({ HOME: loginHome })?.url).toBe(baseUrl);

    // 3. ~/.hob-connect 电脑编号透传、图片上传、未知方法 -32601、未知通知忽略、session/resume 不重放
    const connectDir = join(loginHome, ".hob-connect");
    mkdirSync(connectDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(connectDir, "demo.json"),
      JSON.stringify({ url: baseUrl, id: "workstation-1", token: "hobc_workstation-1_secret_token_never_log" }),
      { mode: 0o600 },
    );

    hob.faux.setResponses([text("已收到图片"), text("恢复后继续回复")]);

    const acp = spawnAcpClient({
      args: ["--url", baseUrl],
      homeDir: loginHome,
      hobHome: clientHobHome,
    });
    let sessionId = "";
    try {
      await acp.conn.agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "zed", title: "Zed", version: "1.0.0" },
      });

      // 未知方法返回 -32601，未知通知静默忽略
      await expect(acp.conn.agent.request("hob/unknown_method", {})).rejects.toMatchObject({ code: -32601 });
      await acp.conn.agent.notify("hob/unknown_notification", { ignored: true });

      const created = await acp.conn.agent.request("session/new", {
        cwd: "/work/img-test",
        mcpServers: [],
      }) as NewSessionResponse;
      sessionId = created.sessionId;

      // 1x1 透明 PNG
      const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
      const imgRes = await acp.conn.agent.request("session/prompt", {
        sessionId,
        prompt: [
          { type: "text", text: "看看这张图" },
          { type: "image", mimeType: "image/png", data: png1x1 },
        ],
      }) as PromptResponse;
      expect(imgRes.stopReason).toBe("end_turn");
      expect(collectAgentText(acp.updates, sessionId)).toContain("已收到图片");
      expect(hob.runtime.store.state("hob").client).toEqual({
        name: "Zed",
        cwd: "/work/img-test",
        computer: "workstation-1",
      });
      const lastUser = hob.runtime.router.allItems("hob").findLast((i) => i.kind === "user");
      expect(lastUser?.kind === "user" && lastUser.files?.length).toBe(1);
      // 确认令牌未泄露进 stderr 或 stdout
      expect(acp.stderrText()).not.toContain("secret_token_never_log");
      expect(acp.rawStdoutLines.join("\n")).not.toContain("secret_token_never_log");
    } finally {
      expect(await acp.closeAndWaitExit()).toBe(0);
    }

    // 新进程里 session/resume 不重放历史
    const acpResume = spawnAcpClient({
      args: ["--url", baseUrl],
      homeDir: loginHome,
      hobHome: clientHobHome,
    });
    try {
      await acpResume.conn.agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "zed", title: "Zed", version: "1.0.0" },
      });
      await acpResume.conn.agent.request("session/resume", {
        sessionId,
        cwd: "/work/img-test",
        mcpServers: [],
      });
      expect(acpResume.updates.filter((u) => u.update.sessionUpdate === "user_message_chunk")).toHaveLength(0);
      expect(acpResume.updates.filter((u) => u.update.sessionUpdate === "agent_message_chunk")).toHaveLength(0);

      const resumed = await acpResume.conn.agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "继续" }],
      }) as PromptResponse;
      expect(resumed.stopReason).toBe("end_turn");
      expect(collectAgentText(acpResume.updates, sessionId)).toContain("恢复后继续回复");
    } finally {
      expect(await acpResume.closeAndWaitExit()).toBe(0);
    }
  }, 30_000);

  it("正在回手机时编辑器发一句：两边都有回复，编辑器只收到自己的那段且 session/prompt 返回", async () => {
    let phoneEntered!: () => void;
    const waitPhoneEntered = new Promise<void>((resolve) => { phoneEntered = resolve; });
    let releasePhone!: () => void;
    const phoneGate = new Promise<void>((resolve) => { releasePhone = resolve; });

    hob.faux.setResponses([
      async () => {
        phoneEntered();
        await phoneGate;
        return text("这是回给手机网页的内容。");
      },
      text("这是回给编辑器的内容。"),
    ]);

    const acp = spawnAcpClient({
      args: ["--url", baseUrl],
      homeDir: clientHome,
      hobHome: clientHobHome,
    });
    try {
      await acp.conn.agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "zed", title: "Zed", version: "1.0.0" },
      });
      const sess = await acp.conn.agent.request("session/new", { cwd: "/tmp/steer", mcpServers: [] }) as NewSessionResponse;

      // 1. 手机端先发一条，助手进入回复中并卡在 phoneGate
      const cookie = `hob=${signLocalCookie(hob.runtime.config.cookieSecret)}`;
      const phoneRes = await fetch(`${baseUrl}/api/assistants/hob/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ text: "手机先发的一句" }),
      });
      expect(phoneRes.status).toBe(202);
      await waitPhoneEntered;

      // 2. 助手正在回手机时，编辑器发一句（会通过 steer 插进同一段）
      const editorPrompt = acp.conn.agent.request("session/prompt", {
        sessionId: sess.sessionId,
        prompt: [{ type: "text", text: "编辑器中途发来的一句" }],
      }) as Promise<PromptResponse>;

      // 等编辑器的用户消息写进会话后再放行手机那段
      await waitFor(() => hob.runtime.router.allItems("hob").some((i) => i.kind === "user" && i.text === "编辑器中途发来的一句"), 5_000);
      await new Promise((r) => setTimeout(r, 30));
      releasePhone();

      const promptRes = await editorPrompt;
      expect(promptRes.stopReason).toBe("end_turn");
      await hob.runtime.router.waitIdle("hob");

      // 两边都有回复
      const allText = hob.runtime.router.allItems("hob")
        .filter((i) => i.kind === "assistant")
        .map((i) => i.text);
      expect(allText.some((s) => s.includes("这是回给手机网页的内容。"))).toBe(true);
      expect(allText.some((s) => s.includes("这是回给编辑器的内容。"))).toBe(true);

      // 编辑器只收到回给自己的那段
      const editorOut = collectAgentText(acp.updates, sess.sessionId);
      expect(editorOut).toContain("这是回给编辑器的内容。");
      expect(editorOut).not.toContain("这是回给手机网页的内容。");
    } finally {
      releasePhone();
      expect(await acp.closeAndWaitExit()).toBe(0);
    }
  }, 20_000);

  it("登录失效后重新登录：旧事件连接关闭并换新令牌重连，后续对话正常", async () => {
    const reloginHome = makeTempDir("hob-acp-relogin-home-");
    const login = async () => {
      const res = await fetch(`${baseUrl}/api/auth/app/password`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "test", device: { name: "relogin-editor", appVersion: "2.0.0" } }),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { token: string }).token;
    };

    const token1 = await login();
    writeSavedLogin({ url: baseUrl, token: token1 }, { HOME: reloginHome });
    hob.faux.setResponses([text("第一次正常回复。"), text("重登后正常回复。")]);

    const acp = spawnAcpClient({
      args: ["--url", baseUrl],
      homeDir: reloginHome,
      hobHome: clientHobHome,
    });
    try {
      await acp.conn.agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "zed", title: "Zed", version: "1.0.0" },
      });
      const sess = await acp.conn.agent.request("session/new", { cwd: "/tmp/relogin", mcpServers: [] }) as NewSessionResponse;
      const r1 = await acp.conn.agent.request("session/prompt", {
        sessionId: sess.sessionId,
        prompt: [{ type: "text", text: "第一句" }],
      }) as PromptResponse;
      expect(r1.stopReason).toBe("end_turn");
      expect(collectAgentText(acp.updates, sess.sessionId)).toContain("第一次正常回复。");

      // 模拟保存的令牌已失效
      writeSavedLogin({ url: baseUrl, token: "invalid_expired_token" }, { HOME: reloginHome });
      await expect(
        acp.conn.agent.request("session/prompt", {
          sessionId: sess.sessionId,
          prompt: [{ type: "text", text: "失效后发一句" }],
        }),
      ).rejects.toMatchObject({ code: -32000 });

      // 重新登录写入新令牌
      const token2 = await login();
      writeSavedLogin({ url: baseUrl, token: token2 }, { HOME: reloginHome });

      const r2 = await acp.conn.agent.request("session/prompt", {
        sessionId: sess.sessionId,
        prompt: [{ type: "text", text: "重登后再发一句" }],
      }) as PromptResponse;
      expect(r2.stopReason).toBe("end_turn");
      expect(collectAgentText(acp.updates, sess.sessionId)).toContain("重登后正常回复。");
    } finally {
      expect(await acp.closeAndWaitExit()).toBe(0);
    }
  }, 20_000);
});
