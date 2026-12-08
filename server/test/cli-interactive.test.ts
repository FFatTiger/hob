import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appTools } from "../src/apps-tools.ts";
import { runCli } from "../src/cli.ts";
import { composeAskPrompt, MAX_STDIN_CHARS, type AskResult } from "../src/cli-ask.ts";
import { formatAppLogs } from "../src/cli-apps.ts";
import { createCliClient, type CliClient } from "../src/cli-client.ts";
import { writeConfig } from "../src/config.ts";
import { createApp } from "../src/http.ts";
import { makeHob, text } from "./helpers.ts";

const hobs: ReturnType<typeof makeHob>[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const hob of hobs.splice(0)) {
    await hob.runtime.apps.close();
    hob.close();
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeAppFetch(app: ReturnType<typeof createApp>): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    return await app.request(`${url.pathname}${url.search}`, init);
  }) as typeof fetch;
}

function makeBusClientFactory(hob: ReturnType<typeof makeHob>) {
  return (opts: { url: string; cookie?: string; fetchImpl?: typeof fetch }): CliClient => {
    const real = createCliClient(opts);
    return {
      ...real,
      subscribeEvents: (handlers) => {
        handlers.onOpen?.();
        return hob.runtime.bus.subscribe((event) => handlers.onEvent(event));
      },
    };
  };
}

describe("hob CLI 二期互动命令（ask、approve、apps）", () => {
  it("支持 ask、approve、apps 子命令帮助与参数校验", async () => {
    for (const cmd of ["ask", "approve", "apps"]) {
      const out: string[] = [];
      expect(await runCli([cmd, "--help"], { stdout: (s) => out.push(s), stderr: () => undefined })).toBe(0);
      expect(out.join("")).toContain(`hob ${cmd}`);
    }

    const err: string[] = [];
    expect(await runCli(["ask", "--timeout", "abc", "hello"], { stdout: () => undefined, stderr: (s) => err.push(s) })).toBe(1);
    expect(err.join("")).toContain("无效的超时秒数");

    err.length = 0;
    expect(await runCli(["apps", "bogus"], { stdout: () => undefined, stderr: (s) => err.push(s) })).toBe(1);
    expect(err.join("")).toContain("未知的 apps 子操作");
  });

  it("composeAskPrompt 正确合并管道输入并截断超长文本", () => {
    expect(composeAskPrompt("你好")).toEqual({ text: "你好", truncated: false });
    expect(composeAskPrompt("", "  line1\r\nline2  ")).toEqual({ text: "line1\nline2", truncated: false });
    expect(composeAskPrompt("帮我审查", "diff --git a/x b/x")).toEqual({
      text: "帮我审查\n\n```\ndiff --git a/x b/x\n```",
      truncated: false,
    });
    const huge = "x".repeat(MAX_STDIN_CHARS + 50);
    const cut = composeAskPrompt("分析", huge);
    expect(cut.truncated).toBe(true);
    expect(cut.text).toContain("内容已截断");
  });

  it("hob ask 支持管道输入、流式输出与 --raw / --json / --no-wait", async () => {
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    writeConfig(hob.home, hob.runtime.config);
    const app = createApp(hob.runtime, { home: hob.home });
    const fetchImpl = makeAppFetch(app);
    const clientFactory = makeBusClientFactory(hob);

    // 1. 管道输入 + --raw 纯净流式输出
    hob.faux.setResponses([text("已审查，无明显问题。")]);
    const rawOut: string[] = [];
    const codeRaw = await runCli(["ask", "--home", hob.home, "--raw", "审查这段变更"], {
      stdout: (s) => rawOut.push(s),
      stderr: () => undefined,
      stdinIsTTY: false,
      stdinText: "+ const ok = true;",
      fetchImpl,
      clientFactory,
    });
    expect(codeRaw).toBe(0);
    expect(rawOut.join("").trim()).toBe("已审查，无明显问题。");
    const items = hob.runtime.router.items("hob").items;
    const sentUser = items.find((item) => item.kind === "user");
    expect(sentUser && sentUser.kind === "user" ? sentUser.text : "").toContain("+ const ok = true;");

    // 2. --json 返回结构化 AskResult
    hob.faux.setResponses([text("状态正常")]);
    const jsonOut: string[] = [];
    const codeJson = await runCli(["ask", "--home", hob.home, "--json", "现在怎么样"], {
      stdout: (s) => jsonOut.push(s),
      stderr: () => undefined,
      stdinIsTTY: true,
      fetchImpl,
      clientFactory,
    });
    expect(codeJson).toBe(0);
    const parsed = JSON.parse(jsonOut.join("")) as AskResult;
    expect(parsed.assistantId).toBe("hob");
    expect(parsed.reply).toBe("状态正常");
    expect(parsed.waited).toBe(true);

    // 3. --no-wait 发送后立即返回
    hob.faux.setResponses([text("后台已收到")]);
    const noWaitOut: string[] = [];
    const codeNoWait = await runCli(["ask", "--home", hob.home, "--no-wait", "--json", "记一下"], {
      stdout: (s) => noWaitOut.push(s),
      stderr: () => undefined,
      stdinIsTTY: true,
      fetchImpl,
      clientFactory,
    });
    expect(codeNoWait).toBe(0);
    expect((JSON.parse(noWaitOut.join("")) as AskResult).waited).toBe(false);
    await hob.runtime.router.waitIdle("hob");
  });

  it("hob approve 支持列出待确认审批、一键快捷确认、文字答复、交互选择与登录卡保护", async () => {
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    writeConfig(hob.home, hob.runtime.config);
    hob.faux.setResponses([text("好的，继续处理。"), text("已按新时间安排。"), text("收到确认。")]);

    const mkApproval = (id: string, title: string, extra: Record<string, unknown> = {}) => {
      hob.runtime.store.saveApproval({
        id,
        assistantId: "hob",
        title,
        options: [
          { key: "A", label: "允许" },
          { key: "B", label: "拒绝" },
        ],
        recommended: "A",
        status: "pending",
        source: "router",
        createdAt: new Date().toISOString(),
        ...extra,
      });
    };

    mkApproval("apr-quick", "允许执行迁移脚本吗？");
    mkApproval("apr-text", "选择发布窗口");
    mkApproval("apr-tty", "允许写入配置文件吗？");
    mkApproval("apr-login", "需要登录：example.com", {
      options: [],
      login: { site: "example.com", reason: "需要查看控制台" },
    });

    const app = createApp(hob.runtime, { home: hob.home });
    const fetchImpl = makeAppFetch(app);

    // 1. 非交互模式列出全部待确认审批
    const listOut: string[] = [];
    expect(await runCli(["approve", "--home", hob.home, "--no-color"], {
      stdout: (s) => listOut.push(s),
      stderr: () => undefined,
      isTTY: false,
      stdinIsTTY: false,
      fetchImpl,
    })).toBe(0);
    expect(listOut.join("")).toContain("允许执行迁移脚本吗？");
    expect(listOut.join("")).toContain("登录确认卡（example.com）");

    // 2. 快捷选择 A
    const quickOut: string[] = [];
    expect(await runCli(["approve", "--home", hob.home, "--no-color", "apr-quick", "a"], {
      stdout: (s) => quickOut.push(s),
      stderr: () => undefined,
      fetchImpl,
    })).toBe(0);
    expect(quickOut.join("")).toContain("已提交确认");
    expect(hob.runtime.store.approval("apr-quick")?.status).toBe("answered");
    expect(hob.runtime.store.approval("apr-quick")?.chosen).toBe("A");
    await hob.runtime.router.waitIdle("hob");

    // 3. 文字答复 --text
    expect(await runCli(["approve", "--home", hob.home, "--no-color", "apr-text", "--text", "明天上午十点"], {
      stdout: () => undefined,
      stderr: () => undefined,
      fetchImpl,
    })).toBe(0);
    expect(hob.runtime.store.approval("apr-text")?.answerText).toBe("明天上午十点");
    await hob.runtime.router.waitIdle("hob");

    // 4. 登录卡拒绝在终端盲目提交
    const loginErr: string[] = [];
    expect(await runCli(["approve", "--home", hob.home, "apr-login", "A"], {
      stdout: () => undefined,
      stderr: (s) => loginErr.push(s),
      fetchImpl,
    })).toBe(1);
    expect(loginErr.join("")).toContain("请在浏览器访问");

    // 5. TTY 交互模式选择并提交
    const ttyOut: string[] = [];
    expect(await runCli(["approve", "--home", hob.home, "--no-color"], {
      stdout: (s) => ttyOut.push(s),
      stderr: () => undefined,
      isTTY: true,
      stdinIsTTY: true,
      promptLine: async () => "B",
      fetchImpl,
    })).toBe(0);
    expect(hob.runtime.store.approval("apr-tty")?.chosen).toBe("B");
    await hob.runtime.router.waitIdle("hob");
  });

  it("hob apps 支持列出、停止、启动、重启与读取日志", async () => {
    const hob = makeHob();
    hobs.push(hob);
    writeConfig(hob.home, hob.runtime.config);
    const work = mkdtempSync(join(tmpdir(), "hob-cli-apps-"));
    tempDirs.push(work);
    const dir = join(work, "demo-board");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.html"), "<h1>Demo</h1>");

    const startTool = appTools(hob.runtime, "hob", undefined, work).find((item) => item.name === "start_app")!;
    await startTool.execute("t", { name: "demo-board", summary: "演示看板", dir, web: true } as never, undefined as never, undefined as never, undefined as never);

    const app = createApp(hob.runtime, { home: hob.home });
    const fetchImpl = makeAppFetch(app);

    // 列出应用
    const listOut: string[] = [];
    expect(await runCli(["apps", "--home", hob.home, "--no-color"], {
      stdout: (s) => listOut.push(s),
      stderr: () => undefined,
      fetchImpl,
    })).toBe(0);
    expect(listOut.join("")).toContain("demo-board");
    expect(listOut.join("")).toContain("演示看板");

    // 停止应用
    const stopOut: string[] = [];
    expect(await runCli(["apps", "stop", "demo-board", "--home", hob.home, "--no-color"], {
      stdout: (s) => stopOut.push(s),
      stderr: () => undefined,
      fetchImpl,
    })).toBe(0);
    expect(stopOut.join("")).toContain("已停止");
    expect(hob.runtime.apps.get("demo-board")?.running).toBe(false);

    // 启动并重启应用
    expect(await runCli(["apps", "start", "demo-board", "--home", hob.home, "--json"], {
      stdout: () => undefined,
      stderr: () => undefined,
      fetchImpl,
    })).toBe(0);
    expect(hob.runtime.apps.get("demo-board")?.running).toBe(true);

    expect(await runCli(["apps", "restart", "demo-board", "--home", hob.home, "--json"], {
      stdout: () => undefined,
      stderr: () => undefined,
      fetchImpl,
    })).toBe(0);

    // 读取日志（静态站点暂无进程输出）
    const logOut: string[] = [];
    expect(await runCli(["apps", "logs", "demo-board", "--home", hob.home, "--no-color"], {
      stdout: (s) => logOut.push(s),
      stderr: () => undefined,
      fetchImpl,
    })).toBe(0);
    expect(logOut.join("")).toContain("暂无输出日志");

    // 校验日志格式化与行数截断
    const formatted = formatAppLogs("demo-board", [
      { at: "2026-12-08T09:00:01.000Z", text: "boot" },
      { at: "2026-12-08T09:00:02.000Z", text: "ready" },
      { at: "2026-12-08T09:00:03.000Z", text: "warn", err: true },
    ], 2, false);
    expect(formatted).not.toContain("boot");
    expect(formatted).toContain("09:00:02 ready");
    expect(formatted).toContain("09:00:03 warn");
  });

  it("ask、approve、apps 校验 --url 协议并防止向外部地址外发本地 Cookie", async () => {
    const hob = makeHob();
    hobs.push(hob);
    writeConfig(hob.home, hob.runtime.config);

    // 非法协议直接被参数校验拒绝
    for (const argv of [
      ["ask", "--home", hob.home, "--url", "ftp://example.test", "hi"],
      ["approve", "--home", hob.home, "--url", "ftp://example.test"],
      ["apps", "--home", hob.home, "--url", "ftp://example.test"],
    ]) {
      const err: string[] = [];
      expect(await runCli(argv, { stdout: () => undefined, stderr: (s) => err.push(s), stdinIsTTY: true })).toBe(1);
      expect(err.join("")).toContain("http:// 或 https://");
    }

    // --url 指向外部域名时绝不携带本地 cookieSecret 签发的 Cookie
    const seenCookies: Array<string | undefined> = [];
    const spyFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seenCookies.push(headers.get("cookie") ?? undefined);
      return new Response(JSON.stringify({ error: "未登录" }), { status: 401, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    await runCli(["ask", "--home", hob.home, "--url", "https://external.example", "--no-wait", "hi"], {
      stdout: () => undefined,
      stderr: () => undefined,
      stdinIsTTY: true,
      fetchImpl: spyFetch,
    });
    await runCli(["approve", "--home", hob.home, "--url", "https://external.example"], {
      stdout: () => undefined,
      stderr: () => undefined,
      fetchImpl: spyFetch,
    });
    await runCli(["apps", "--home", hob.home, "--url", "https://external.example"], {
      stdout: () => undefined,
      stderr: () => undefined,
      fetchImpl: spyFetch,
    });
    expect(seenCookies).toEqual([undefined, undefined, undefined]);
  });

  it("hob ask 在事件流 onOpen 就绪后才发送 POST /messages，避免丢失早期流式分片", async () => {
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    writeConfig(hob.home, hob.runtime.config);
    hob.faux.setResponses([text("完整首句不丢失。")]);
    const app = createApp(hob.runtime, { home: hob.home });

    const order: string[] = [];
    const wrappedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      if (init?.method === "POST" && url.pathname.endsWith("/messages")) order.push("post-messages");
      return await app.request(`${url.pathname}${url.search}`, init);
    }) as typeof fetch;

    const delayedClientFactory = (opts: { url: string; cookie?: string; fetchImpl?: typeof fetch }): CliClient => {
      const real = createCliClient(opts);
      return {
        ...real,
        subscribeEvents: (handlers) => {
          const unsub = hob.runtime.bus.subscribe((event) => handlers.onEvent(event));
          setTimeout(() => {
            order.push("ws-open");
            handlers.onOpen?.();
          }, 25);
          return unsub;
        },
      };
    };

    const out: string[] = [];
    const code = await runCli(["ask", "--home", hob.home, "--raw", "测试顺序"], {
      stdout: (s) => out.push(s),
      stderr: () => undefined,
      stdinIsTTY: true,
      fetchImpl: wrappedFetch,
      clientFactory: delayedClientFactory,
    });
    expect(code).toBe(0);
    expect(order).toEqual(["ws-open", "post-messages"]);
    expect(out.join("").trim()).toBe("完整首句不丢失。");
  });
});
