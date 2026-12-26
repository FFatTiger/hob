import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { appTools } from "../src/apps-tools.ts";
import { runCli } from "../src/cli.ts";
import { composeAskPrompt, MAX_STDIN_CHARS, readDefaultStdin, runAsk, type AskResult } from "../src/cli-ask.ts";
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

    // 5. TTY 交互模式选择并提交（仅剩 1 项可快捷确认时应先回显标题与 ID）
    const ttyOut: string[] = [];
    const prompts: string[] = [];
    expect(await runCli(["approve", "--home", hob.home, "--no-color"], {
      stdout: (s) => ttyOut.push(s),
      stderr: () => undefined,
      isTTY: true,
      stdinIsTTY: true,
      promptLine: async (q) => {
        prompts.push(q);
        return "B";
      },
      fetchImpl,
    })).toBe(0);
    expect(ttyOut.join("")).toContain("正在处理：允许写入配置文件吗？ [apr-tty]");
    expect(prompts).toEqual(["请选择 [A/B]，或输入文字答复（直接回车取消）："]);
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

  it("hob approve 精确匹配优先于前缀、歧义前缀报错、拒绝 appRelease 卡与冲突参数", async () => {
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    writeConfig(hob.home, hob.runtime.config);
    hob.faux.setResponses([text("已收到精确匹配确认。"), text("已收到唯一前缀确认。")]);

    const savePending = (id: string, title: string, extra: Record<string, unknown> = {}) => {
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

    // 故意让 apr-20 排在 apr-2 前面，验证 apr-2 精确匹配优先
    savePending("apr-20", "二十号审批");
    savePending("apr-2", "二号审批");
    savePending("apr-123", "一二三号审批");
    savePending("apr-124", "一二四号审批");
    savePending("apr-rel", "发布 demo-app v1.0.0", {
      appRelease: {
        jobId: "j-rel",
        appId: "demo-app",
        appName: "demo-app",
        version: "1.0.0",
        sourceId: "src-1",
        sourceName: "社区市场",
        files: [{ path: "index.html", size: 120 }],
        totalBytes: 120,
        excluded: [],
        warnings: [{ kind: "email", file: "index.html", line: 1, label: "疑似邮箱" }],
        exportDir: "/tmp/export",
      },
    });

    const app = createApp(hob.runtime, { home: hob.home });
    const fetchImpl = makeAppFetch(app);

    // 1. 冲突参数与缺失 ID 的 --text 直接报错
    const conflictErr: string[] = [];
    expect(await runCli(["approve", "--home", hob.home, "apr-1", "A", "--text", "补充说明"], {
      stdout: () => undefined,
      stderr: (s) => conflictErr.push(s),
      fetchImpl,
    })).toBe(1);
    expect(conflictErr.join("")).toContain("不能同时指定选项键和 --text");

    const missingIdErr: string[] = [];
    expect(await runCli(["approve", "--home", hob.home, "--text", "补充说明"], {
      stdout: () => undefined,
      stderr: (s) => missingIdErr.push(s),
      fetchImpl,
    })).toBe(1);
    expect(missingIdErr.join("")).toContain("必须指定审批 ID");

    // 2. 歧义前缀报错并列出候选 ID 与标题，不静默批准任何项；太短的前缀直接拒绝
    const ambigErr: string[] = [];
    expect(await runCli(["approve", "--home", hob.home, "apr-12", "A"], {
      stdout: () => undefined,
      stderr: (s) => ambigErr.push(s),
      fetchImpl,
    })).toBe(1);
    expect(ambigErr.join("")).toContain("匹配到多个待确认项");
    expect(ambigErr.join("")).toContain("apr-123（一二三号审批）");
    expect(ambigErr.join("")).toContain("apr-124（一二四号审批）");
    expect(hob.runtime.store.approval("apr-123")?.status).toBe("pending");
    expect(hob.runtime.store.approval("apr-124")?.status).toBe("pending");
    const shortErr: string[] = [];
    expect(await runCli(["approve", "--home", hob.home, "apr-", "A"], {
      stdout: () => undefined,
      stderr: (s) => shortErr.push(s),
      fetchImpl,
    })).toBe(1);
    expect(shortErr.join("")).toContain("太短");

    // 3. 精确匹配 apr-2 优先于排在前面的 apr-20
    expect(await runCli(["approve", "--home", hob.home, "--no-color", "apr-2", "A"], {
      stdout: () => undefined,
      stderr: () => undefined,
      fetchImpl,
    })).toBe(0);
    expect(hob.runtime.store.approval("apr-2")?.status).toBe("answered");
    expect(hob.runtime.store.approval("apr-20")?.status).toBe("pending");
    await hob.runtime.router.waitIdle("hob");

    // 4. 唯一前缀可正常匹配（apr-2 已经答过，不再算待确认）
    expect(await runCli(["approve", "--home", hob.home, "--no-color", "apr-2", "B"], {
      stdout: () => undefined,
      stderr: () => undefined,
      fetchImpl,
    })).toBe(0);
    expect(hob.runtime.store.approval("apr-20")?.chosen).toBe("B");
    await hob.runtime.router.waitIdle("hob");

    // 5. appRelease 发布确认卡在列表中标注并在 CLI 拒绝快捷确认；标题里的控制字符不原样打到终端
    savePending("apr-esc", "看起来\u001b[1A\u001b[2K正常");
    const listOut: string[] = [];
    expect(await runCli(["approve", "--home", hob.home, "--no-color"], {
      stdout: (s) => listOut.push(s),
      stderr: () => undefined,
      isTTY: false,
      stdinIsTTY: false,
      fetchImpl,
    })).toBe(0);
    expect(listOut.join("")).toContain("应用发布确认卡（demo-app v1.0.0）");
    expect(listOut.join("")).toContain("看起来[1A[2K正常");
    expect(listOut.join("")).not.toContain("\u001b");

    const relErr: string[] = [];
    expect(await runCli(["approve", "--home", hob.home, "apr-rel", "A"], {
      stdout: () => undefined,
      stderr: (s) => relErr.push(s),
      fetchImpl,
    })).toBe(1);
    expect(relErr.join("")).toContain("应用发布确认卡");
    expect(relErr.join("")).toContain("请在浏览器访问");
    expect(hob.runtime.store.approval("apr-rel")?.status).toBe("pending");
  });

  it("hob apps logs -n 与 hob ask --timeout 严格校验整数范围", async () => {
    for (const badLines of ["2abc", "2.5", "0", "-5", "10001", "9999999999999"]) {
      const err: string[] = [];
      expect(await runCli(["apps", "logs", "demo", `--lines=${badLines}`], {
        stdout: () => undefined,
        stderr: (s) => err.push(s),
      })).toBe(1);
      expect(err.join("")).toContain("无效的行数参数");
    }

    const shortFlagErr: string[] = [];
    expect(await runCli(["apps", "logs", "demo", "-n", "2abc"], {
      stdout: () => undefined,
      stderr: (s) => shortFlagErr.push(s),
    })).toBe(1);
    expect(shortFlagErr.join("")).toContain("无效的行数参数");

    for (const badTimeout of ["1", "4", "0", "-10", "10.5", "10s", "86401", "9999999999"]) {
      const err: string[] = [];
      expect(await runCli(["ask", `--timeout=${badTimeout}`, "hello"], {
        stdout: () => undefined,
        stderr: (s) => err.push(s),
        stdinIsTTY: true,
      })).toBe(1);
      expect(err.join("")).toContain("无效的超时秒数");
    }
  });

  it("composeAskPrompt 截断时保护 UTF-16 代理对，readDefaultStdin 在超大流时及时停止并销毁流", async () => {
    // 构造正好在第 MAX_STDIN_CHARS 位置切开 emoji（😀 = \uD83D\uDE00）的输入
    const boundaryInput = `${"a".repeat(MAX_STDIN_CHARS - 1)}😀tail`;
    const cut = composeAskPrompt("", boundaryInput);
    expect(cut.truncated).toBe(true);
    const bodyBeforeNotice = cut.text.split("\n…（内容已截断")[0]!;
    expect(bodyBeforeNotice.length).toBe(MAX_STDIN_CHARS - 1);
    const lastCode = bodyBeforeNotice.charCodeAt(bodyBeforeNotice.length - 1);
    expect(lastCode < 0xd800 || lastCode > 0xdbff).toBe(true);

    // 流式读取超大输入应在超过上限后立刻停止并销毁流，不继续消费剩余分片
    let pushedChunks = 0;
    const hugeStream = new Readable({
      read() {
        pushedChunks += 1;
        if (pushedChunks > 500) {
          this.push(null);
          return;
        }
        this.push(Buffer.alloc(4096, "x"));
      },
    });
    const text = await readDefaultStdin(hugeStream);
    expect(hugeStream.destroyed).toBe(true);
    expect(pushedChunks).toBeLessThan(50);
    expect(text.length).toBeGreaterThan(MAX_STDIN_CHARS);
    expect(text.length).toBeLessThanOrEqual(MAX_STDIN_CHARS + 1024);

    // 正常小流完整读取（含跨分片多字节 UTF-8 字符）
    const emojiBuf = Buffer.from("你好😀世界", "utf8");
    const splitStream = Readable.from([emojiBuf.subarray(0, 7), emojiBuf.subarray(7)]);
    expect(await readDefaultStdin(splitStream)).toBe("你好😀世界");
  });

  it("发消息没等到确认时，说可能已经送到，不说发送失败", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-ask-timeout-"));
    tempDirs.push(home);
    const ask = async (failure: Error) => {
      let err = "";
      const fetchImpl = (async (_url: string, init?: RequestInit) => {
        if (init?.method === "POST") throw failure;
        return Response.json({ assistants: [{ id: "hob", name: "Hob" }] });
      }) as unknown as typeof fetch;
      const code = await runAsk({ home, url: "http://127.0.0.1:9", message: "你好", stdinIsTTY: true, raw: true, json: false, noWait: true, timeoutSec: 1, env: { HOME: home }, stdout: () => {}, stderr: (line) => { err += line; }, fetchImpl });
      expect(code).toBe(1);
      return err;
    };
    expect(await ask(new DOMException("timed out", "TimeoutError") as unknown as Error)).toContain("可能已经送到");
    expect(await ask(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }))).toContain("发送消息失败");
  });
});
