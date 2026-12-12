import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../../shared/i18n.ts";
import type { DesktopScreen } from "../../shared/types.ts";
import { MULTI_SCREEN_CAPABILITIES } from "../src/desktop-screens.ts";
import {
  DesktopToolSession,
  UPGRADE_DESKTOP_EXEC_ERROR,
  desktopExecHeadersTimeoutMs,
  desktopScreenUsers,
  rememberFilledSecret,
} from "../src/desktop-tools.ts";
import { activityLabel } from "../src/router-activity.ts";
import { writeSecret } from "../src/secrets.ts";
import { toolArgs, toolTitle } from "../src/transcript.ts";
import { call, makeHob, text, waitFor, type TestHob } from "./helpers.ts";

afterEach(() => setLocale("zh-CN"));

interface ExecHandlerContext {
  screenId: string;
  body: Record<string, unknown> | null;
  req: IncomingMessage;
  res: ServerResponse;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (!chunks.length) return null;
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>; } catch { return null; }
}

async function startFakeExecDesktopd(options: {
  token?: string;
  capabilities?: string[];
  onExec?: (ctx: ExecHandlerContext) => Promise<void> | void;
} = {}) {
  const token = options.token ?? "super-secret-desktop-token";
  const capabilities = options.capabilities ?? [...MULTI_SCREEN_CAPABILITIES, "exec"];
  const screens = new Map<string, DesktopScreen>();
  const requests: Array<{ method: string; pathname: string; body: Record<string, unknown> | null }> = [];
  let onExec = options.onExec;

  const sendJson = (res: ServerResponse, status: number, value: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };

  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      return sendJson(res, 401, { error: { code: "unauthorized", message: "unauthorized" } });
    }
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const body = req.method === "POST" ? await readJson(req) : null;
    requests.push({ method: req.method ?? "GET", pathname, body });

    if (req.method === "GET" && pathname === "/api/health") {
      return sendJson(res, 200, {
        version: "2.0.0-test",
        display: { width: 1280, height: 800 },
        maxScreens: 6,
        capabilities,
        screens: [...screens.values()],
      });
    }

    const startMatch = /^\/api\/screens\/([a-z0-9-]{1,64})\/start$/.exec(pathname);
    if (startMatch && req.method === "POST") {
      const id = startMatch[1]!;
      screens.set(id, {
        id,
        running: true,
        browserRunning: false,
        viewers: 0,
        lastActiveAt: new Date().toISOString(),
        isolated: Boolean(body?.isolated),
        ephemeral: Boolean(body?.ephemeral),
      });
      return sendJson(res, 200, {});
    }

    const execMatch = /^\/api\/screens\/([a-z0-9-]{1,64})\/exec$/.exec(pathname);
    if (execMatch && req.method === "POST") {
      const screenId = execMatch[1]!;
      if (onExec) {
        await onExec({ screenId, body, req, res });
        return;
      }
      return sendJson(res, 200, {
        execId: "ex-a1b2c3d4",
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: `ran:${screenId}:${String(body?.command ?? "")}\n`,
        stderr: "",
        truncated: false,
        durationMs: 12,
      });
    }

    const shotMatch = /^\/api\/screens\/([a-z0-9-]{1,64})\/screenshot$/.exec(pathname);
    if (shotMatch && req.method === "GET") {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(Buffer.from("png"));
      return;
    }

    return sendJson(res, 404, { error: { code: "not_found", message: `not found: ${pathname}` } });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    requests,
    setOnExec(fn: typeof onExec) { onExec = fn; },
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

function enableDesktop(hob: TestHob, url: string, token = "super-secret-desktop-token") {
  hob.runtime.settings.setDesktop(hob.runtime.settings.get().revision, { url, enabled: true });
  writeSecret(hob.home, "desktop:token", token);
}

describe("desktop_exec 工具与权限边界", () => {
  it("受云桌面开关与 abilities.exec 约束：exec=false 不暴露，exec=true 时 Router（含群聊）与 Worker 均暴露", async () => {
    const fake = await startFakeExecDesktopd();
    const hob = makeHob({}, { memory: "off" });
    try {
      vi.spyOn(hob.runtime.router, "event").mockResolvedValue();
      const group = hob.runtime.groups.create({ name: "协作", purpose: "测试", ownerId: "hob", members: ["hob"] });

      // 1. 未开启云桌面：Router 单聊、群聊与 Worker 都不暴露 desktop_exec
      const routerOff = await hob.runtime.router.ensure("hob");
      const groupOff = await hob.runtime.router.ensure("hob", { groupId: group.id });
      expect(routerOff.session!.getActiveToolNames()).not.toContain("desktop_exec");
      expect(groupOff.session!.getActiveToolNames()).not.toContain("desktop_exec");
      await hob.runtime.router.releaseSessions();

      // 2. 开启云桌面，但 abilities.exec === false：Router（单聊/群聊）与 Worker 均不暴露 desktop_exec
      enableDesktop(hob, fake.url, fake.token);
      const assistant = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...assistant, abilities: { exec: false, write: true, image: true } });

      const openedTools: Record<string, string[]> = {};
      const origOpen = hob.runtime.pi.open.bind(hob.runtime.pi);
      vi.spyOn(hob.runtime.pi, "open").mockImplementation(async (options) => {
        const result = await origOpen(options);
        const key = options.file.endsWith("worker.jsonl") ? "worker" : (options.file.includes(group.id) ? "group" : "router");
        openedTools[key] = result.session.getActiveToolNames();
        return result;
      });

      await hob.runtime.router.ensure("hob");
      await hob.runtime.router.ensure("hob", { groupId: group.id });
      hob.faux.setResponses([call("report", { outcome: "done", result: "ok" }), text("ok")]);
      await hob.runtime.jobs.start("hob", { title: "无执行权任务", instruction: "测试" });
      await hob.runtime.jobs.waitIdle();

      expect(openedTools.router).not.toContain("desktop_exec");
      expect(openedTools.group).not.toContain("desktop_exec");
      expect(openedTools.worker).not.toContain("desktop_exec");
      expect(openedTools.router).not.toContain("desktop_screenshot");
      expect(openedTools.worker).not.toContain("desktop_screenshot");
      await hob.runtime.router.releaseSessions();

      // 3. 开启云桌面且 abilities.exec === true：Router 单聊、群聊（GROUP_TOOL_NAMES）与 Worker 全部暴露 desktop_exec 及 P2B-4 窗口工具
      hob.runtime.store.saveAssistant({ ...assistant, abilities: { exec: true, write: true, image: true } });
      await hob.runtime.router.ensure("hob");
      await hob.runtime.router.ensure("hob", { groupId: group.id });
      hob.faux.setResponses([call("report", { outcome: "done", result: "ok" }), text("ok")]);
      await hob.runtime.jobs.start("hob", { title: "有执行权任务", instruction: "测试" });
      await hob.runtime.jobs.waitIdle();

      expect(openedTools.router).toContain("desktop_exec");
      expect(openedTools.group).toContain("desktop_exec");
      expect(openedTools.worker).toContain("desktop_exec");
      expect(openedTools.router).toContain("desktop_screenshot");
      expect(openedTools.router).toContain("desktop_window");
      expect(openedTools.worker).toContain("desktop_screenshot");
      expect(openedTools.worker).toContain("desktop_window");
    } finally {
      hob.close();
      await fake.close();
    }
  });

  it("接管锁 taken 拦截、他任务占用拦截、旧镜像无 exec 能力诚实报错", async () => {
    const oldFake = await startFakeExecDesktopd({ capabilities: [...MULTI_SCREEN_CAPABILITIES] });
    const hob = makeHob({}, { memory: "off" });
    try {
      enableDesktop(hob, oldFake.url, oldFake.token);
      const session = new DesktopToolSession(hob.runtime, "hob", false, "任务A", false, undefined, { jobId: "t-a" }, { ownerJobId: "t-a" });
      const execTool = session.execTool();

      // 1. 旧镜像无 "exec" 能力 → 诚实报错提示升级且不发 /exec 请求
      const noCap = await execTool.execute("c1", { command: "echo hi" });
      expect(noCap.isError).toBe(true);
      expect(noCap.content[0].text).toBe(UPGRADE_DESKTOP_EXEC_ERROR);
      expect(oldFake.requests.some((r) => r.pathname.endsWith("/exec"))).toBe(false);

      // 2. 切到具备 "exec" 能力的新镜像，先测 taken 接管锁拦截
      const newFake = await startFakeExecDesktopd();
      try {
        enableDesktop(hob, newFake.url, newFake.token);
        hob.runtime.desktopScreens.resetHealth();
        const clientId = "11111111-1111-4111-8111-111111111111";
        hob.runtime.desktopControl.connected(clientId, "hob");
        hob.runtime.desktopControl.take(clientId, "hob");
        const takenRes = await execTool.execute("c2", { command: "echo hi" });
        expect(takenRes.isError).toBe(true);
        expect(takenRes.content[0].text).toContain("用户正在操作云桌面");
        expect(newFake.requests.some((r) => r.pathname.endsWith("/exec"))).toBe(false);
        hob.runtime.desktopControl.release(clientId, "hob");
        hob.runtime.desktopControl.disconnected(clientId, "hob");

        // 3. 他任务占用拦截：任务 A 正在跑命令期间，任务 B 被拦；任务 A 结束后任务 B 恢复正常
        let releaseGate!: () => void;
        const entered = new Promise<void>((resolve) => {
          newFake.setOnExec(async ({ res }) => {
            resolve();
            await new Promise<void>((r) => { releaseGate = r; });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
              execId: "ex-11111111",
              exitCode: 0,
              signal: null,
              timedOut: false,
              stdout: "done-a\n",
              stderr: "",
              truncated: false,
              durationMs: 20,
            }));
          });
        });

        const runningA = execTool.execute("c3", { command: "sleep 10" });
        await entered;

        const sessionB = new DesktopToolSession(hob.runtime, "hob", false, "任务B", false, undefined, { jobId: "t-b" }, { ownerJobId: "t-b" });
        try {
          const blockedB = await sessionB.execTool().execute("c4", { command: "echo b" });
          expect(blockedB.isError).toBe(true);
          expect(blockedB.content[0].text).toContain("任务「任务A」正在用浏览器");

          releaseGate();
          const resA = await runningA;
          expect(resA.isError).not.toBe(true);
          expect(resA.content[0].text).toBe("done-a\n");

          // 任务 A 释放后任务 B 可以正常执行
          newFake.setOnExec(undefined);
          const okB = await sessionB.execTool().execute("c5", { command: "echo b" });
          expect(okB.isError).not.toBe(true);
          expect(okB.content[0].text).toContain("ran:hob:echo b");
        } finally {
          await sessionB.dispose();
        }
      } finally {
        await session.dispose();
        await newFake.close();
      }
    } finally {
      hob.close();
      await oldFake.close();
    }
  });

  it("切屏 A → B 后 desktop_exec 动态落到 B 屏并透传 cwd 与 timeoutMs", async () => {
    const fake = await startFakeExecDesktopd();
    const hob = makeHob({}, { memory: "off" });
    try {
      enableDesktop(hob, fake.url, fake.token);
      const screenB = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "named",
        name: "编译屏",
      });
      const session = new DesktopToolSession(hob.runtime, "hob", false, "切屏任务", false, undefined, { jobId: "t-sw" }, { ownerJobId: "t-sw" });
      try {
        const execTool = session.execTool();
        const resA = await execTool.execute("a", { command: "echo on-a" });
        expect(resA.isError).not.toBe(true);
        expect(resA.content[0].text).toBe("ran:hob:echo on-a\n");

        await session.switchScreen(screenB.id);
        expect(session.screenId).toBe(screenB.id);

        const resB = await execTool.execute("b", { command: "echo on-b", cwd: "/data/home/work", timeout: 120 });
        expect(resB.isError).not.toBe(true);
        expect(resB.content[0].text).toBe(`ran:${screenB.id}:echo on-b\n`);

        const execReqB = fake.requests.find((r) => r.pathname === `/api/screens/${screenB.id}/exec`);
        expect(execReqB?.body).toEqual({ command: "echo on-b", cwd: "/data/home/work", timeoutMs: 120_000 });
      } finally {
        await session.dispose();
      }
    } finally {
      hob.close();
      await fake.close();
    }
  });

  it("输出与错误信息均经 filledSecrets 与桌面令牌脱敏，并正确格式化退出码/截断/超时", async () => {
    const fake = await startFakeExecDesktopd();
    const hob = makeHob({}, { memory: "off" });
    try {
      enableDesktop(hob, fake.url, fake.token);
      rememberFilledSecret(hob.runtime, "hob", "MySecretPass!88", "482913");

      const session = new DesktopToolSession(hob.runtime, "hob", false, "脱敏任务");
      try {
        const execTool = session.execTool();

        // 1. 正常输出脱敏 + 非零退出码 + 截断提示
        fake.setOnExec(({ res }) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            execId: "ex-redacted",
            exitCode: 7,
            signal: null,
            timedOut: false,
            stdout: `pass=MySecretPass!88 code=482913 long=9948291300 tok=${fake.token}`,
            stderr: `err MySecretPass!88 ${fake.token}`,
            truncated: true,
            durationMs: 30,
          }));
        });
        const r1 = await execTool.execute("r1", { command: "print-secrets" });
        expect(r1.isError).toBe(true);
        const out1 = r1.content[0].text;
        expect(out1).not.toContain("MySecretPass!88");
        expect(out1).not.toContain(fake.token);
        expect(out1).toContain("code=••••");
        expect(out1).toContain("long=9948291300");
        expect(out1).toContain("[已隐藏]");
        expect(out1).toContain("[输出已截断");
        expect(out1).toContain("[退出码：7]");

        // 2. 超时格式化
        fake.setOnExec(({ res }) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            execId: "ex-timeout",
            exitCode: null,
            signal: "SIGTERM",
            timedOut: true,
            stdout: "partial",
            stderr: "",
            truncated: false,
            durationMs: 2000,
          }));
        });
        const r2 = await execTool.execute("r2", { command: "sleep 10", timeout: 2 });
        expect(r2.isError).toBe(true);
        expect(r2.content[0].text).toContain("partial");
        expect(r2.content[0].text).toContain("命令超时（2 秒）");

        // 3. 服务端错误包含密码时也脱敏
        fake.setOnExec(({ res }) => {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: "bad_cwd", message: `bad dir MySecretPass!88 ${fake.token}` } }));
        });
        const r3 = await execTool.execute("r3", { command: "pwd", cwd: "/bad" });
        expect(r3.isError).toBe(true);
        expect(r3.content[0].text).not.toContain("MySecretPass!88");
        expect(r3.content[0].text).not.toContain(fake.token);
      } finally {
        await session.dispose();
      }
    } finally {
      hob.close();
      await fake.close();
    }
  });

  it("AbortSignal 取消立即断开 HTTP 请求并释放 claim 锁", async () => {
    let serverSawDisconnect = false;
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });

    const fake = await startFakeExecDesktopd({
      onExec: ({ res }) => {
        res.on("close", () => {
          if (!res.writableEnded) serverSawDisconnect = true;
        });
        enteredResolve();
        // 故意挂起响应，等待客户端 AbortSignal 中止
      },
    });

    const hob = makeHob({}, { memory: "off" });
    try {
      enableDesktop(hob, fake.url, fake.token);
      const session = new DesktopToolSession(hob.runtime, "hob", false, "可中止任务", false, undefined, { jobId: "t-abort" }, { ownerJobId: "t-abort" });
      try {
        const controller = new AbortController();
        const pending = session.execTool().execute("abort-1", { command: "sleep 60" }, controller.signal);
        await entered;

        // 执行期间屏幕应处于占用状态（claim 生效）
        expect(desktopScreenUsers(hob.runtime).hob?.length).toBe(1);

        // 触发中止
        controller.abort();
        const result = await pending;
        expect(result.isError).toBe(true);

        // claim 锁已立即释放，且 fake desktopd 收到断连信号
        expect(desktopScreenUsers(hob.runtime).hob).toBeUndefined();
        await waitFor(() => serverSawDisconnect, 3000);
        expect(serverSawDisconnect).toBe(true);
      } finally {
        await session.dispose();
      }
    } finally {
      hob.close();
      await fake.close();
    }
  });

  it("Worker 调用 desktop_exec 记录命令活动与统计，Router 大输出自动走 spill 落盘", async () => {
    const fake = await startFakeExecDesktopd({
      onExec: ({ screenId, body, res }) => {
        const cmd = String(body?.command ?? "");
        const stdout = cmd.includes("big-output") ? "X".repeat(5500) : `ok:${screenId}`;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          execId: "ex-e2e12345",
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout,
          stderr: "",
          truncated: false,
          durationMs: 15,
        }));
      },
    });
    const hob = makeHob({}, { memory: "off" });
    try {
      enableDesktop(hob, fake.url, fake.token);

      // 1. Worker 调用 desktop_exec → 计入 stats.commands 与 activity
      vi.spyOn(hob.runtime.router, "event").mockResolvedValue();
      hob.faux.setResponses([
        call("desktop_exec", { command: "echo worker-run" }),
        call("report", { outcome: "done", result: "已执行" }),
        text("完成"),
      ]);
      const job = await hob.runtime.jobs.start("hob", { title: "桌面执行测试", instruction: "在云桌面跑命令" });
      await hob.runtime.jobs.waitIdle();
      const finished = hob.runtime.store.job(job.id)!;
      expect(finished.status).toBe("done");
      expect(finished.stats.commands).toBe(1);
      expect(finished.activity.some((line) => line.verb === "跑" && line.text.includes("云桌面运行：echo worker-run"))).toBe(true);

      // 2. Router 调用 desktop_exec 返回 >4000 字 → 自动走 spill 机制截断并落盘
      hob.faux.setResponses([
        call("desktop_exec", { command: "echo big-output" }),
        text("收到大输出"),
      ]);
      await hob.runtime.router.send("hob", { text: "在云桌面打印大输出" });
      await hob.runtime.router.waitIdle("hob");
      expect(fake.requests.some((r) => r.pathname === "/api/screens/hob/exec" && r.body?.command === "echo big-output")).toBe(true);
      const session = (await hob.runtime.router.ensure("hob")).session!;
      const toolResultMsg = session.messages.find((m) => m.role === "toolResult" && m.toolName === "desktop_exec");
      expect(toolResultMsg).toBeDefined();
      const resultText = toolResultMsg!.content
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text)
        .join("");
      expect(resultText).toContain("共 5500 字，这里是前 4,000 字；全文：");
    } finally {
      hob.close();
      await fake.close();
    }
  });

  it("Router 对话层：desktop_exec 显式 timeout 不被 routerStall 提早切断，未指定仍受限，停止对话立即断连", async () => {
    let hangEntered!: () => void;
    let hangDisconnected = false;
    let defaultDisconnected = false;
    const fake = await startFakeExecDesktopd({
      onExec: ({ body, res }) => {
        const cmd = String(body?.command ?? "");
        if (cmd.includes("slow-explicit")) {
          const t = setTimeout(() => {
            if (res.destroyed || res.writableEnded) return;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
              execId: "ex-slowexp1",
              exitCode: 0,
              signal: null,
              timedOut: false,
              stdout: "explicit-ok\n",
              stderr: "",
              truncated: false,
              durationMs: 160,
            }));
          }, 160);
          res.on("close", () => clearTimeout(t));
          return;
        }
        if (cmd.includes("slow-default")) {
          res.on("close", () => {
            if (!res.writableEnded) defaultDisconnected = true;
          });
          return;
        }
        if (cmd.includes("cancel-explicit")) {
          res.on("close", () => {
            if (!res.writableEnded) hangDisconnected = true;
          });
          hangEntered();
          return;
        }
      },
    });
    const hob = makeHob({}, { memory: "off" });
    try {
      enableDesktop(hob, fake.url, fake.token);
      // 模拟短对话层默认时限（80ms）：显式 timeout=10 的命令耗时 160ms 仍应正常完成
      hob.runtime.router.stallOverrideMs = 80;

      // 1. 显式合法 timeout (10s) 耗时 160ms > 80ms → 不被对话层默认时限切断
      hob.faux.setResponses([
        call("desktop_exec", { command: "echo slow-explicit", timeout: 10 }),
        text("已完成长命令"),
      ]);
      await hob.runtime.router.send("hob", { text: "执行显式超时命令" });
      await hob.runtime.router.waitIdle("hob");
      const session = (await hob.runtime.router.ensure("hob")).session!;
      const explicitResult = session.messages.find((m) => m.role === "toolResult" && m.toolName === "desktop_exec");
      expect(explicitResult).toBeDefined();
      expect(explicitResult!.isError).toBe(false);
      const explicitText = explicitResult!.content
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text)
        .join("");
      expect(explicitText).toContain("explicit-ok");

      // 2. 未指定 timeout 耗时超过 80ms → 仍按对话层默认时限切断并释放锁
      hob.faux.setResponses([
        call("desktop_exec", { command: "echo slow-default" }),
        text("超时后继续"),
      ]);
      await hob.runtime.router.send("hob", { text: "执行未指定超时命令" });
      await hob.runtime.router.waitIdle("hob");
      const toolResults = session.messages.filter((m) => m.role === "toolResult" && m.toolName === "desktop_exec");
      expect(toolResults.length).toBe(2);
      expect(toolResults[1]!.isError).toBe(true);
      const defaultText = toolResults[1]!.content
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text)
        .join("");
      expect(defaultText).toContain("没有结束，Hob 停掉了这次调用");
      await waitFor(() => defaultDisconnected, 3000);
      expect(desktopScreenUsers(hob.runtime).hob).toBeUndefined();

      // 3. 显式合法 timeout=600 执行中用户停止对话 → 立即断开 HTTP 并释放 claim 锁
      const entered = new Promise<void>((resolve) => { hangEntered = resolve; });
      hob.faux.setResponses([
        call("desktop_exec", { command: "echo cancel-explicit", timeout: 600 }),
        text("不会到达"),
      ]);
      await hob.runtime.router.send("hob", { text: "执行可取消的长命令" });
      await entered;
      expect(desktopScreenUsers(hob.runtime).hob?.length).toBe(1);
      await hob.runtime.router.stop("hob");
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hangDisconnected, 3000);
      expect(hangDisconnected).toBe(true);
      await waitFor(() => desktopScreenUsers(hob.runtime).hob === undefined, 3000);
    } finally {
      hob.close();
      await fake.close();
    }
  });

  it("长命令按请求扩展 headersTimeout，短命令与其他工具不变，且能穿过全局 headersTimeout 限制", async () => {
    expect(desktopExecHeadersTimeoutMs(60)).toBeUndefined();
    expect(desktopExecHeadersTimeoutMs(280)).toBeUndefined();
    expect(desktopExecHeadersTimeoutMs(281)).toBe(301_000);
    expect(desktopExecHeadersTimeoutMs(300)).toBe(320_000);
    expect(desktopExecHeadersTimeoutMs(600)).toBe(620_000);

    let hangEntered!: () => void;
    let hangDisconnected = false;
    const fake = await startFakeExecDesktopd({
      onExec: ({ body, res }) => {
        const cmd = String(body?.command ?? "");
        if (cmd.includes("hang-cancel")) {
          res.on("close", () => { if (!res.writableEnded) hangDisconnected = true; });
          hangEntered();
          return;
        }
        const timer = setTimeout(() => {
          if (res.destroyed || res.writableEnded) return;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            execId: "ex-longrun1",
            exitCode: 0,
            signal: null,
            timedOut: false,
            stdout: `ok:${cmd}\n`,
            stderr: "",
            truncated: false,
            durationMs: 1500,
          }));
        }, 1_500);
        res.on("close", () => clearTimeout(timer));
      },
    });
    const hob = makeHob({}, { memory: "off" });
    const prevDispatcher = getGlobalDispatcher();
    const shortGlobal = new Agent({ headersTimeout: 500 });
    setGlobalDispatcher(shortGlobal);
    try {
      enableDesktop(hob, fake.url, fake.token);
      const reqSpy = vi.spyOn(hob.runtime.desktop, "request");
      const session = new DesktopToolSession(hob.runtime, "hob", false, "长命令测试", false, undefined, { jobId: "t-long" }, { ownerJobId: "t-long" });
      try {
        const execTool = session.execTool();

        // 1. 默认 60s 短命令不传 headersTimeoutMs，仍受全局 500ms headersTimeout 限制
        const shortRes = await execTool.execute("short-1", { command: "echo short" });
        expect(shortRes.isError).toBe(true);
        const shortExecCall = reqSpy.mock.calls.find(([p]) => p.endsWith("/exec"));
        expect(shortExecCall?.[1]?.headersTimeoutMs).toBeUndefined();

        // 2. 长命令 timeout=600 传 headersTimeoutMs=620000，穿过全局 500ms 限制成功完成
        reqSpy.mockClear();
        const longRes = await execTool.execute("long-1", { command: "echo long-600", timeout: 600 });
        expect(longRes.isError).not.toBe(true);
        expect(longRes.content[0].text).toBe("ok:echo long-600\n");
        for (const [p, init] of reqSpy.mock.calls) {
          if (p.endsWith("/exec")) expect(init?.headersTimeoutMs).toBe(620_000);
          else expect(init?.headersTimeoutMs).toBeUndefined();
        }

        // 3. 其他工具（如 desktop_screenshot）不传 headersTimeoutMs
        reqSpy.mockClear();
        const shotTool = session.tools().find((tool) => tool.name === "desktop_screenshot")!;
        const shotRes = await shotTool.execute("shot-1", {});
        expect(shotRes.isError).not.toBe(true);
        for (const [, init] of reqSpy.mock.calls) {
          expect(init?.headersTimeoutMs).toBeUndefined();
        }

        // 4. 长命令（timeout=600 走按请求 dispatcher）执行中被用户中止仍立即断开并释放锁
        const entered = new Promise<void>((resolve) => { hangEntered = resolve; });
        const controller = new AbortController();
        const pending = execTool.execute("long-abort", { command: "echo hang-cancel", timeout: 600 }, controller.signal);
        await entered;
        expect(desktopScreenUsers(hob.runtime).hob?.length).toBe(1);
        controller.abort();
        const abortedRes = await pending;
        expect(abortedRes.isError).toBe(true);
        expect(desktopScreenUsers(hob.runtime).hob).toBeUndefined();
        await waitFor(() => hangDisconnected, 3_000);
        expect(hangDisconnected).toBe(true);
      } finally {
        await session.dispose();
      }
    } finally {
      setGlobalDispatcher(prevDispatcher);
      await shortGlobal.close();
      hob.close();
      await fake.close();
    }
  }, 15_000);

  it("router-activity 与 transcript 为 desktop_exec 生成正确的中英文文案", () => {
    expect(activityLabel("desktop_exec", { command: "cd /tmp && ls -la\necho next" })).toBe("云桌面运行：ls -la");
    expect(activityLabel("desktop_exec", {})).toBe("云桌面运行");
    expect(toolTitle("desktop_exec", { command: "cd /data/home && python3 app.py" })).toBe("桌面 · 运行 `python3 app.py`");
    expect(toolArgs("desktop_exec", { command: "echo hi", cwd: "/data/home", timeout: 30 })).toEqual({
      command: "echo hi",
      cwd: "/data/home",
      timeout: 30,
    });

    setLocale("en");
    expect(activityLabel("desktop_exec", { command: "ls -la" })).toBe("Desktop run: ls -la");
    expect(activityLabel("desktop_exec", {})).toBe("Desktop run");
    expect(toolTitle("desktop_exec", { command: "python3 app.py" })).toBe("Desktop · Run `python3 app.py`");
  });
});
