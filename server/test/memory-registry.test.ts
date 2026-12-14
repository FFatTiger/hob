// 记忆系统适配器架构测试：
// 验证通过 MemoryRegistry / MemoryManager 注册自定义的第 5 个记忆提供者（FakeMemoryAdapter）时，
// 核心引擎零修改即可跑通环境清洗、配置校验、工具分类、JobStep.toolCategory、提示词、扩展过滤、
// 自定义路由注册以及完整会话生命周期（onSessionOpen / getCustomTools / onBeforeTurn / onTurnEnd / onSessionCompacted / close）。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingsManager, type LoadExtensionsResult, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Hono } from "hono";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { setLocale } from "../../shared/i18n.ts";
import type { MemoryConfig, MemoryProvider } from "../../shared/types.ts";
import { browserShellEnv, scrubSubprocessEnv } from "../src/desktop-tools.ts";
import { createApp } from "../src/http.ts";
import { memoryRegistry, MemoryRegistry } from "../src/memory/registry.ts";
import { PiHost } from "../src/pi.ts";
import type {
  MemoryBootPayload,
  MemoryProviderAdapter,
  MemoryRouteContext,
  MemoryToolInfo,
  MemoryTurnContext,
} from "../src/memory/types.ts";
import { activityLabel } from "../src/router-activity.ts";
import { toolStep, toolTitle } from "../src/transcript.ts";
import { call, makeHob, text, waitFor } from "./helpers.ts";

interface FakeTrace {
  bootEnvHomes: string[];
  opened: MemoryTurnContext[];
  recalled: Array<{ ctx: MemoryTurnContext; rawUserText: string }>;
  ended: Array<{ ctx: MemoryTurnContext; user: string; reply: string }>;
  compacted: MemoryTurnContext[];
  toolCalls: Array<{ name: string; args: Record<string, unknown> }>;
  closed: number;
}

function createFakeAdapter(options: {
  id?: string;
  configured?: boolean;
  deployed?: boolean;
  priority?: number;
  withExtension?: boolean;
} = {}): { adapter: MemoryProviderAdapter; trace: FakeTrace } {
  const id = (options.id ?? "fake-mem0") as MemoryProvider;
  const trace: FakeTrace = {
    bootEnvHomes: [],
    opened: [],
    recalled: [],
    ended: [],
    compacted: [],
    toolCalls: [],
    closed: 0,
  };

  const adapter: MemoryProviderAdapter = {
    id,
    meta: {
      configFiles: [`system/${id}/config.json`],
      scrubEnvVars: ["FAKE_MEM0_KEY"],
      ...(options.priority !== undefined ? { defaultPriority: options.priority } : {}),
    },
    applyBootEnv(home, env) {
      trace.bootEnvHomes.push(home);
      env.FAKE_MEM0_HOME = `${home}/system/${id}`;
      delete env.FAKE_MEM0_KEY;
    },
    scrubShellEnv(env) {
      delete env.HOB_FAKE_MEM0_SECRET;
    },
    isConfigured() {
      return options.configured ?? true;
    },
    isDeployed() {
      return options.deployed ?? false;
    },
    promptLines() {
      return ["## 记忆", "长期记忆由 FakeMem0 提供，优先调用 mem0_search 与 mem0_store。"];
    },
    allowedToolPatterns() {
      return ["mem0_*"];
    },
    ...(options.withExtension
      ? {
          getExtensionSpec: () => ({
            path: "/fake/mem0/index.ts",
            filterTool: (name) => name !== "mem0_deprecated",
            stabilizePrompt: (prompt) => prompt.replace(/\[ts=\d+\]/g, "[ts=STABLE]"),
          }),
        }
      : {}),
    async getCustomTools(): Promise<ToolDefinition<any, any>[]> {
      return [
        {
          name: "mem0_search",
          label: "搜索记忆",
          description: "从 FakeMem0 搜索记忆",
          parameters: Type.Object({ query: Type.String() }) as any,
          execute: async (_id, params) => {
            trace.toolCalls.push({ name: "mem0_search", args: params as Record<string, unknown> });
            // 故意返回错误，验证只读记忆工具失败不会在聊天流产生「执行失败」提示行
            return {
              content: [{ type: "text" as const, text: "临时查询超时" }],
              details: undefined,
              isError: true,
            };
          },
        },
        {
          name: "mem0_store",
          label: "保存记忆",
          description: "向 FakeMem0 写入记忆",
          parameters: Type.Object({ content: Type.String() }) as any,
          execute: async (_id, params) => {
            trace.toolCalls.push({ name: "mem0_store", args: params as Record<string, unknown> });
            return {
              content: [{ type: "text" as const, text: "已存入 FakeMem0" }],
              details: undefined,
            };
          },
        },
      ];
    },
    classifyTool(name: string): MemoryToolInfo | undefined {
      if (name === "mem0_search") {
        return {
          kind: "read",
          readOnly: true,
          metaTool: true,
          activityLabel: () => "搜索 FakeMem0",
          transcriptLabel: () => "检索 FakeMem0",
        };
      }
      if (name === "mem0_store") {
        return {
          kind: "write",
          readOnly: false,
          metaTool: true,
          activityLabel: () => "写入 FakeMem0",
          transcriptLabel: () => "保存 FakeMem0",
        };
      }
      if (name.startsWith("mem0_")) {
        return {
          kind: "meta",
          readOnly: true,
          metaTool: true,
          activityLabel: () => "查看 FakeMem0",
          transcriptLabel: () => "查看 FakeMem0",
        };
      }
      return undefined;
    },
    async onSessionOpen(ctx): Promise<MemoryBootPayload> {
      trace.opened.push(ctx);
      return {
        stablePrompt: `<fake-mem0-boot>常驻偏好：测试用稳定提示块 (open#${trace.opened.length})</fake-mem0-boot>`,
        initialContext: `<fake-mem0-episodes>近期片段：上次讨论了架构解耦 (open#${trace.opened.length})</fake-mem0-episodes>`,
      };
    },
    async onBeforeTurn(ctx, rawUserText): Promise<string> {
      trace.recalled.push({ ctx, rawUserText });
      return `<fake-mem0-recall>命中：${rawUserText}</fake-mem0-recall>`;
    },
    onTurnEnd(ctx, turn): void {
      trace.ended.push({ ctx, user: turn.user, reply: turn.reply });
    },
    onSessionCompacted(ctx): void {
      trace.compacted.push(ctx);
    },
    async close(): Promise<void> {
      trace.closed += 1;
    },
    registerRoutes(app: Hono, ctx: MemoryRouteContext): void {
      app.get(`/api/memory/${id}/ping`, (c) =>
        c.json({ ok: true, id, home: ctx.home, provider: ctx.getMemoryConfig().provider }),
      );
    },
  };

  return { adapter, trace };
}

describe("MemoryRegistry 与可扩展适配器架构", () => {
  it("独立注册表支持自定义第 5 提供者的选型、环境清洗、工具分类、扩展过滤与自注册路由", async () => {
    const { adapter, trace } = createFakeAdapter({
      id: "fake-mem0",
      configured: true,
      priority: 30,
      withExtension: true,
    });
    const registry = new MemoryRegistry([...memoryRegistry.list(), adapter]);

    // 1. 提供者识别与优先级自动选型（priority 30 > kioku 20 > lore 10 > local 0）
    expect(registry.isProvider("fake-mem0")).toBe(true);
    expect(registry.isProvider("unknown-provider")).toBe(false);
    expect(registry.resolveProvider(undefined, "/tmp/hob-home")).toBe("fake-mem0");
    expect(registry.resolveProvider("local", "/tmp/hob-home")).toBe("local");

    // 2. 配置文件聚合与环境清洗
    expect(registry.allConfigFiles()).toContain("system/fake-mem0/config.json");
    const bootEnv: NodeJS.ProcessEnv = { FAKE_MEM0_KEY: "secret", KEEP_ME: "1" };
    registry.applyBootEnv("/tmp/hob-home", bootEnv);
    expect(bootEnv.FAKE_MEM0_KEY).toBeUndefined();
    expect(bootEnv.FAKE_MEM0_HOME).toBe("/tmp/hob-home/system/fake-mem0");
    expect(bootEnv.KEEP_ME).toBe("1");
    expect(trace.bootEnvHomes).toEqual(["/tmp/hob-home"]);

    const shellEnv: NodeJS.ProcessEnv = { HOB_FAKE_MEM0_SECRET: "top-secret", PATH: "/usr/bin" };
    registry.scrubShellEnv(shellEnv);
    expect(shellEnv.HOB_FAKE_MEM0_SECRET).toBeUndefined();
    expect(shellEnv.PATH).toBe("/usr/bin");

    // 3. 工具分类、只读判定、元工具判定与提示词
    expect(registry.classifyTool("mem0_search")?.kind).toBe("read");
    expect(registry.isReadOnlyTool("mem0_search")).toBe(true);
    expect(registry.isReadOnlyTool("mem0_store")).toBe(false);
    expect(registry.isTurnMetaTool("mem0_search")).toBe(true);
    expect(registry.isTurnMetaTool("mem0_store")).toBe(true);
    expect(registry.isMemoryTool("mem0_store")).toBe(true);
    expect(registry.isMemoryTool("bash")).toBe(false);
    expect(registry.allowedToolPatterns("fake-mem0" as MemoryProvider)).toEqual(["mem0_*"]);
    expect(registry.promptLines("fake-mem0" as MemoryProvider)[1]).toContain("FakeMem0");

    // 4. 扩展过滤（filterTool + stabilizePrompt + 跨提供者互斥）
    const extResult = {
      extensions: [
        {
          path: "/fake/mem0/index.ts",
          tools: new Map([
            ["mem0_search", {}],
            ["mem0_deprecated", {}],
          ]),
          handlers: new Map([
            [
              "before_agent_start",
              [async (event: { systemPrompt: string }) => ({ systemPrompt: `${event.systemPrompt} [ts=123456]` })],
            ],
          ]),
        },
      ],
      errors: [],
      runtime: {},
    } as unknown as LoadExtensionsResult;
    const filtered = registry.filterExtensions(extResult, "fake-mem0" as MemoryProvider);
    expect(filtered.extensions[0]!.tools.has("mem0_search")).toBe(true);
    expect(filtered.extensions[0]!.tools.has("mem0_deprecated")).toBe(false);
    const handler = filtered.extensions[0]!.handlers.get("before_agent_start")![0]!;
    const out = (await handler({ systemPrompt: "sys" }, {} as never)) as { systemPrompt: string };
    expect(out.systemPrompt).toBe("sys [ts=STABLE]");

    // 跨提供者加载不匹配报错
    expect(() => registry.filterExtensions(extResult, "local")).toThrow(/不一致/);

    // 5. 自注册 HTTP 路由
    const app = new Hono();
    registry.registerRoutes(app, {
      home: "/tmp/hob-home",
      pi: {} as never,
      getMemoryConfig: () => ({ provider: "fake-mem0" as MemoryProvider } as MemoryConfig),
      releaseSessions: () => undefined,
    });
    const ping = await app.request("/api/memory/fake-mem0/ping");
    expect(ping.status).toBe(200);
    expect(await ping.json()).toEqual({ ok: true, id: "fake-mem0", home: "/tmp/hob-home", provider: "fake-mem0" });
  });

  it("transcript.toolStep 与 activityLabel 自动识别内置及动态注册的记忆工具并标记 toolCategory", () => {
    // 内置三家记忆工具全部标为 toolCategory: "memory"，普通工具、scratchpad 与 MCP 工具不标
    for (const name of [
      "memory_search",
      "memory_list",
      "memory_get",
      "memory_history",
      "memory_write",
      "memory_log",
      "memory_update",
      "memory_forget",
      "memory_store",
    ]) {
      expect(toolStep({ id: `s-${name}`, name, args: {} }).toolCategory, name).toBe("memory");
    }
    expect(toolStep({ id: "s-scratch", name: "scratchpad", args: {} }).toolCategory).toBeUndefined();
    expect(toolStep({ id: "s2", name: "lore_search", args: { query: "规则" } }).toolCategory).toBe("memory");
    expect(toolStep({ id: "s3", name: "kioku_get", args: { id: "abc" } }).toolCategory).toBe("memory");
    expect(toolStep({ id: "s4", name: "bash", args: { command: "ls" } }).toolCategory).toBeUndefined();
    expect(toolStep({ id: "s5", name: "mcp__srv__kioku_get", args: {} }).toolCategory).toBeUndefined();

    // 动态注册第 5 家后，activityLabel / toolTitle / toolStep / browserShellEnv 零修改立即生效
    const { adapter } = createFakeAdapter({ id: "fake-mem0" });
    memoryRegistry.register(adapter);
    try {
      expect(activityLabel("mem0_search")).toBe("搜索 FakeMem0");
      expect(activityLabel("mem0_store")).toBe("写入 FakeMem0");
      expect(toolTitle("mem0_search", { query: "配色偏好" })).toBe("检索 FakeMem0 `配色偏好`");
      const step = toolStep({ id: "s6", name: "mem0_store", args: { title: "新偏好" } });
      expect(step.toolCategory).toBe("memory");
      expect(step.title).toBe("保存 FakeMem0 `新偏好`");
      expect(browserShellEnv({ HOB_FAKE_MEM0_SECRET: "x", PATH: "/bin" }).HOB_FAKE_MEM0_SECRET).toBeUndefined();
    } finally {
      memoryRegistry.unregister(adapter.id);
    }
  });

  it("核心引擎零修改即可仅在 runtime.memory 注册自定义 FakeMemoryAdapter（不污染全局单例、不 monkey-patch settings）跑通全套对话生命周期", async () => {
    const { adapter, trace } = createFakeAdapter({ id: "fake-mem0", configured: true });
    const hob = makeHob();
    try {
      // 仅注册在实例级 runtime.memory，全局 memoryRegistry 保持干净，验证无双轨分裂
      hob.runtime.memory.register(adapter);
      expect(memoryRegistry.isProvider(adapter.id)).toBe(false);

      // 动态错误提示来自 runtime.memory.providerIds()（中英文均包含新注册的提供者）
      const rev = hob.runtime.settings.get().revision;
      expect(() => hob.runtime.settings.setMemoryProvider(rev, "not-a-provider")).toThrow(/fake-mem0/);

      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "test" }),
      });
      const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
      setLocale("en");
      try {
        const badRes = await app.request("/api/memory", {
          method: "PUT",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ revision: rev, provider: "not-a-provider" }),
        });
        expect(badRes.status).toBe(400);
        const badJson = (await badRes.json()) as { error: string };
        expect(badJson.error).toContain("Invalid memory source.");
        expect(badJson.error).toContain("fake-mem0");
      } finally {
        setLocale("zh-CN");
      }

      // 直接经 SettingsStore 切换到 fake-mem0（不再 monkey-patch settings.memory）
      const switched = hob.runtime.settings.setMemoryProvider(rev, adapter.id);
      expect(switched).toMatchObject({ provider: adapter.id, providerExplicit: true });
      expect(scrubSubprocessEnv({ HOB_FAKE_MEM0_SECRET: "x", PATH: "/bin" }, hob.runtime.memory).HOB_FAKE_MEM0_SECRET).toBeUndefined();
      expect(activityLabel("mem0_search", {}, undefined, hob.runtime.memory)).toBe("搜索 FakeMem0");
      expect(toolStep({ id: "s-inst", name: "mem0_store", args: { title: "条目" }, memory: hob.runtime.memory }).toolCategory).toBe("memory");

      // 第一轮：触发 onSessionOpen（稳态 boot + 首轮 initialContext）、getCustomTools、onBeforeTurn、工具执行、onTurnEnd
      hob.faux.setResponses([
        call("mem0_search", { query: "发布规范" }),
        call("mem0_store", { content: "发布前必须先跑单测" }),
        text("已经查过并记下这条发布规范了。"),
      ]);
      await hob.runtime.router.send("hob", { text: "帮我记住发布前必须先跑单测" });
      await hob.runtime.router.waitIdle("hob");

      expect(trace.opened).toHaveLength(1);
      expect(trace.opened[0]!.role).toBe("router");
      expect(trace.opened[0]!.chatType).toBe("direct");
      expect(trace.opened[0]!.sessionId).toBe("hob:dm:hob:e0");
      expect(trace.recalled).toHaveLength(1);
      expect(trace.recalled[0]!.rawUserText).toBe("帮我记住发布前必须先跑单测");
      expect(trace.toolCalls.map((c) => c.name)).toEqual(["mem0_search", "mem0_store"]);
      expect(trace.ended).toHaveLength(1);
      expect(trace.ended[0]).toMatchObject({
        user: "帮我记住发布前必须先跑单测",
        reply: "已经查过并记下这条发布规范了。",
      });

      // 只读工具 mem0_search 失败不写「执行失败」note
      const failureNotes = hob.runtime.router
        .items("hob")
        .items.filter((item) => item.kind === "note" && item.text.includes("执行失败"));
      expect(failureNotes).toEqual([]);

      // 检查实际发给模型的 systemPrompt 与首轮用户消息：稳态 boot 在 system，initialContext 与 recall 在首轮消息
      const routers = hob.runtime.router as unknown as {
        routers: Map<
          string,
          {
            session: { systemPrompt: string };
            compactEpoch: number;
            memoryBoot?: { initialInjected: boolean };
          }
        >;
        onSessionEvent: (state: unknown, assistantId: string, event: unknown) => void;
      };
      const state = routers.routers.get("hob")!;
      expect(state.session.systemPrompt).toContain("<fake-mem0-boot>");
      expect(state.session.systemPrompt).toContain("FakeMem0");
      expect(state.session.systemPrompt).not.toContain("<fake-mem0-episodes>");
      expect(state.memoryBoot?.initialInjected).toBe(true);

      // 第二轮：不重复触发 onSessionOpen，仍触发 onBeforeTurn & onTurnEnd
      hob.faux.setResponses([text("好的，按规范执行。")]);
      await hob.runtime.router.send("hob", { text: "接下来怎么安排发布？" });
      await hob.runtime.router.waitIdle("hob");
      expect(trace.opened).toHaveLength(1);
      expect(trace.recalled).toHaveLength(2);
      expect(trace.ended).toHaveLength(2);

      // 会话压缩：触发 onSessionCompacted + 重拉 onSessionOpen，并递增 compactEpoch
      routers.onSessionEvent(state, "hob", { type: "compaction_end", aborted: false });
      await waitFor(() => trace.compacted.length === 1 && trace.opened.length === 2, 5_000);
      expect(state.compactEpoch).toBe(1);
      expect(state.memoryBoot?.initialInjected).toBe(false);

      // 关机清理调用 close()
      await hob.runtime.memory.close();
      expect(trace.closed).toBe(1);
    } finally {
      hob.close();
    }
  });

  it("PiHost 显式传入 home 与自定义 memory 注册表时，getExtensionSpec 收到真实 home 而非 dirname(dirname(engineDir))", async () => {
    const root = mkdtempSync(join(tmpdir(), "hob-pihost-home-"));
    const explicitHome = join(root, "custom-hob-home");
    const customEngineDir = join(root, "elsewhere", "deep", "engine-dir");
    const seenHomes: string[] = [];
    const customAdapter: MemoryProviderAdapter = {
      id: "custom-ext" as MemoryProvider,
      meta: {},
      isConfigured: () => true,
      promptLines: () => [],
      allowedToolPatterns: () => [],
      getExtensionSpec(home) {
        seenHomes.push(home);
        return undefined;
      },
      classifyTool: () => undefined,
    };
    const registry = new MemoryRegistry([customAdapter]);
    const pi = new PiHost({
      home: explicitHome,
      engineDir: customEngineDir,
      memory: registry,
      modelsPath: null,
    });
    try {
      expect(pi.home).toBe(explicitHome);
      // 触发 resourceLoader 调用 getExtensionSpec(this.home)
      const loader = await (pi as unknown as {
        resourceLoader: (opts: unknown, sm: unknown) => Promise<unknown>;
      }).resourceLoader(
        { cwd: root, systemPrompt: () => "sys", memory: "custom-ext" as MemoryProvider },
        SettingsManager.inMemory(),
      );
      expect(loader).toBeDefined();
      expect(seenHomes).toEqual([explicitHome, explicitHome]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
