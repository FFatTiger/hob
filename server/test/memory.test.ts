import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/http.ts";
import {
  PiHost,
  bundledPluginEntry,
} from "../src/pi.ts";
import { isPlainHttpAllowedHost } from "../src/memory/http-utils.ts";
import {
  loreConnection,
  saveLoreConnection,
  testLoreConnection,
} from "../src/memory/providers/lore.ts";
import { memoryRegistry, MemoryRegistry } from "../src/memory/registry.ts";
import { buildSystemPrompt } from "../src/prompt.ts";
import type { MemoryProvider } from "../../shared/types.ts";
import { call, makeHob, text } from "./helpers.ts";

function resolveMemoryProvider(
  explicit: MemoryProvider | undefined,
  loreConfigured: boolean,
  kiokuConfigured = false,
  kiokuDeployed = false,
): MemoryProvider {
  const registry = new MemoryRegistry(
    memoryRegistry.list().map((adapter) => ({
      ...adapter,
      isConfigured: () =>
        adapter.id === "lore"
          ? loreConfigured
          : adapter.id === "kioku"
            ? kiokuConfigured
            : adapter.isConfigured(""),
      isDeployed: () => (adapter.id === "kioku" ? kiokuDeployed : false),
    })),
  );
  return registry.resolveProvider(explicit, "");
}

function tempHome(): string {
  return mkdtempSync(join(tmpdir(), "hob-lore-test-"));
}

function loreConfigFile(home: string): string {
  return join(home, "system", "lore", "config.json");
}

describe("记忆提供者的缺省解析", () => {
  it("没配 Kioku/Lore 就是本地记忆；部署态 Kioku 优先，隐式 Lore 老用户配非部署 Kioku 不静默抢走 Lore，显式选过的优先", () => {
    expect(resolveMemoryProvider(undefined, false)).toBe("local");
    expect(resolveMemoryProvider(undefined, true)).toBe("lore");
    expect(resolveMemoryProvider(undefined, false, true)).toBe("kioku");
    // 隐式 Lore 老用户（providerExplicit=false 且已配 Lore）保存非部署 Kioku 时不静默抢走 Lore
    expect(resolveMemoryProvider(undefined, true, true, false)).toBe("lore");
    // 部署环境变量 HOB_KIOKU_* 始终优先于非部署配置
    expect(resolveMemoryProvider(undefined, true, true, true)).toBe("kioku");
    expect(resolveMemoryProvider(undefined, false, false, true)).toBe("kioku");
    expect(resolveMemoryProvider("off", true, true)).toBe("off");
    expect(resolveMemoryProvider("local", true, true)).toBe("local");
    expect(resolveMemoryProvider("lore", true, true)).toBe("lore");
    expect(resolveMemoryProvider("kioku", true, true)).toBe("kioku");
  });

  it("Lore 连接只认 Hob 自己的目录，环境变量不再生效", () => {
    const home = tempHome();
    process.env.LORE_BASE_URL = "https://api.loremem.com";
    process.env.LORE_API_TOKEN = "lm_x";
    try {
      expect(loreConnection(home)).toMatchObject({ configured: false, source: "none" });
    } finally {
      delete process.env.LORE_BASE_URL;
      delete process.env.LORE_API_TOKEN;
    }

    saveLoreConnection(home, { baseUrl: "http://127.0.0.1:18901", token: "lm_y" });
    expect(loreConnection(home)).toMatchObject({
      configured: true,
      baseUrl: "http://127.0.0.1:18901",
      source: "config",
    });
  });

  it("设置里存过的提供者才算显式；没存过时按 Lore 是否配好推", () => {
    const hob = makeHob();
    try {
      const first = hob.runtime.settings.memory();
      expect(first.provider).toBe("local");
      expect(first.providerExplicit).toBe(false);
      // 自带的 Lore 插件版本就是 vendor 里正式版的版本号
      expect(first.lorePlugin).toMatch(/^\d+\.\d+\.\d+$/);
      const next = hob.runtime.settings.setMemoryProvider(first.revision, "off");
      expect(next).toMatchObject({ provider: "off", providerExplicit: true });
      // 再读一次仍然是显式的（写进了 settings.json）
      expect(hob.runtime.settings.memory()).toMatchObject({ provider: "off", providerExplicit: true });
    } finally {
      hob.close();
    }
  });

  it("providerExplicit=false 时，配好 Lore 的机器缺省是 Lore", () => {
    const hob = makeHob();
    try {
      saveLoreConnection(hob.home, { baseUrl: "http://127.0.0.1:18901", token: "lm_z" });
      // 测试里 settings.json 没写 memory 键
      expect(hob.runtime.settings.memory()).toMatchObject({ provider: "lore", providerExplicit: false });
    } finally {
      hob.close();
    }
  });

  it("选 Lore / Kioku 但没配好连接 → 报错，不回退", () => {
    const hob = makeHob();
    try {
      const revision = hob.runtime.settings.get().revision;
      expect(() => hob.runtime.settings.setMemoryProvider(revision, "lore")).toThrow(/Lore 尚未配置完成/);
      expect(() => hob.runtime.settings.setMemoryProvider(revision, "kioku")).toThrow(/Kioku 尚未配置完成/);
      expect(hob.runtime.settings.memory().provider).toBe("local");
    } finally {
      hob.close();
    }
  });
});

describe("插件加载", () => {
  it("本地记忆只加载 @tea-agent/pi-agent-memory，注册完整 9 个记忆工具并设置迁移/关闭自动沉淀环境", async () => {
    const hob = makeHob();
    try {
      const opened = await hob.runtime.pi.open({
        file: join(hob.home, "probe.jsonl"),
        cwd: hob.home,
        model: "hob-faux/faux-1",
        thinking: "off",
        systemPrompt: () => "x",
        tools: [],
        customTools: [],
        memory: "local",
      });
      const active = opened.session.getActiveToolNames();
      for (const tool of [
        "memory_write",
        "memory_log",
        "memory_search",
        "memory_list",
        "memory_forget",
        "memory_update",
        "memory_get",
        "memory_history",
        "memory_store",
      ]) {
        expect(active, tool).toContain(tool);
      }
      expect(active).not.toContain("memory_read");
      expect(active).not.toContain("memory_restore");
      expect(active).not.toContain("memory_status");
      expect(active).not.toContain("scratchpad");
      expect(active.some((name) => name.startsWith("lore_"))).toBe(false);
      // 首次加载启用旧数据幂等迁入，并关闭后台自动沉淀
      expect(process.env.PI_MEMORY_IMPORT_LEGACY).toBe("1");
      expect(process.env.PI_MEMORY_AUTO_CAPTURE).toBe("0");
    } finally {
      hob.close();
    }
  });

  it("Lore 只加载 lore 插件，本地记忆的工具一个都没有", async () => {
    const hob = makeHob();
    try {
      const opened = await hob.runtime.pi.open({
        file: join(hob.home, "probe-lore.jsonl"),
        cwd: hob.home,
        model: "hob-faux/faux-1",
        thinking: "off",
        systemPrompt: () => "x",
        tools: [],
        customTools: [],
        memory: "lore",
      });
      const active = opened.session.getActiveToolNames();
      expect(active).toContain("lore_search");
      expect(active).toContain("lore_create_node");
      expect(active.some((name) => name.startsWith("memory_") || name === "scratchpad")).toBe(false);
    } finally {
      hob.close();
    }
  });

  it("Kioku 不加载任何捆绑记忆插件，出现任何捆绑插件直接断言报错", async () => {
    const hob = makeHob();
    try {
      const opened = await hob.runtime.pi.open({
        file: join(hob.home, "probe-kioku.jsonl"),
        cwd: hob.home,
        model: "hob-faux/faux-1",
        thinking: "off",
        systemPrompt: () => "x",
        tools: [],
        customTools: [],
        memory: "kioku",
      });
      expect(opened.session.getActiveToolNames()).toEqual([]);
      const withBundled = {
        extensions: [{ path: "/x/pi-memory", tools: new Map([["memory_write", {}]]) }],
        errors: [],
        runtime: {},
      } as unknown as Parameters<typeof memoryRegistry.filterExtensions>[0];
      expect(() => memoryRegistry.filterExtensions(withBundled, "kioku")).toThrow(/不一致/);
    } finally {
      hob.close();
    }
  });

  it("关闭时两个插件都不加载", async () => {
    const hob = makeHob();
    try {
      const opened = await hob.runtime.pi.open({
        file: join(hob.home, "probe-off.jsonl"),
        cwd: hob.home,
        model: "hob-faux/faux-1",
        thinking: "off",
        systemPrompt: () => "x",
        tools: [],
        customTools: [],
        memory: "off",
      });
      const active = opened.session.getActiveToolNames();
      expect(active).toEqual([]);
    } finally {
      hob.close();
    }
  });

  it("两个插件同时出现就直接报错（互斥断言）", () => {
    const result = {
      extensions: [
        { path: "/x/pi-memory", tools: new Map([["memory_write", {}]]) },
        { path: "/x/lore", tools: new Map([["lore_search", {}]]) },
      ],
      errors: [],
      runtime: {},
    } as unknown as Parameters<typeof memoryRegistry.filterExtensions>[0];
    expect(() => memoryRegistry.filterExtensions(result, "local")).toThrow(/互斥/);
    // 加载到的插件和当前提供者不一致也报错
    const single = {
      extensions: [{ path: "/x/lore", tools: new Map([["lore_search", {}]]) }],
      errors: [],
      runtime: {},
    } as unknown as Parameters<typeof memoryRegistry.filterExtensions>[0];
    expect(() => memoryRegistry.filterExtensions(single, "local")).toThrow(/不一致/);
  });

  it("捆绑插件的入口来自包 manifest", () => {
    expect(bundledPluginEntry("@tea-agent/pi-agent-memory")).toMatch(
      /(?:@tea-agent\/pi-agent-memory|pi-agent-extensions\/memory)\/index\.ts$/,
    );
    expect(existsSync(bundledPluginEntry("@tea-agent/pi-agent-memory"))).toBe(true);
    expect(bundledPluginEntry("@local/lore-pi-extension")).toMatch(/lore-pi-extension\/index\.ts$/);
  });

  it("本地记忆工具分类覆盖全部 9 个新工具、保留 memory_* 兜底并移除旧工具与 scratchpad", () => {
    for (const name of ["memory_search", "memory_list", "memory_get", "memory_history"]) {
      expect(memoryRegistry.classifyTool(name), name).toMatchObject({
        kind: "read",
        readOnly: true,
        metaTool: true,
      });
    }
    for (const name of ["memory_write", "memory_log", "memory_update", "memory_forget", "memory_store"]) {
      expect(memoryRegistry.classifyTool(name), name).toMatchObject({
        kind: "write",
        readOnly: false,
        metaTool: true,
      });
    }
    expect(memoryRegistry.classifyTool("scratchpad")).toBeUndefined();
    expect(memoryRegistry.allowedToolPatterns("local")).toEqual(["memory_*"]);
    // 未知 memory_* 走兜底分支
    expect(memoryRegistry.classifyTool("memory_future_tool")).toMatchObject({
      kind: "read",
      readOnly: false,
      metaTool: true,
    });
  });

  it("真实会话调用 memory_write 后下一轮系统提示词自动反映新记忆，记忆未变化时系统提示词字节稳定", async () => {
    const hob = makeHob({}, { memory: "local" });
    try {
      mkdirSync(join(hob.home, "system", "memory"), { recursive: true });
      writeFileSync(
        join(hob.home, "system", "memory", "MEMORY.md"),
        "# Memory\n\n## Preferences\n- 初始记忆：喜欢早起跑步。\n",
      );

      const seenPrompts: string[] = [];
      const state = await hob.runtime.router.ensure("hob");
      state.session!.agent.subscribe((ev) => {
        if (ev.type === "turn_start") seenPrompts.push(state.session!.systemPrompt);
      });

      hob.faux.setResponses([
        call("memory_write", { section: "Preferences", content: "新增记忆：喜欢喝乌龙茶。", mode: "append" }),
        text("已经记下来了。"),
        text("好的，没问题。"),
        text("收到。"),
      ]);
      await hob.runtime.router.send("hob", { text: "记住我喜欢喝乌龙茶" });
      await hob.runtime.router.waitIdle("hob");
      const countAfterTurn1 = seenPrompts.length;

      await hob.runtime.router.send("hob", { text: "下一轮再说句话" });
      await hob.runtime.router.waitIdle("hob");
      const promptTurn2 = seenPrompts[countAfterTurn1]!;

      await hob.runtime.router.send("hob", { text: "再说一句不改记忆的话" });
      await hob.runtime.router.waitIdle("hob");
      const promptTurn3 = seenPrompts.at(-1)!;

      // Turn 1 首轮含初始记忆，Turn 2 随写入自动更新并包含新记忆，Turn 3 记忆未变时无时间戳抖动
      expect(seenPrompts[0]).toContain("初始记忆：喜欢早起跑步。");
      expect(promptTurn2).toContain("初始记忆：喜欢早起跑步。");
      expect(promptTurn2).toContain("新增记忆：喜欢喝乌龙茶。");
      expect(promptTurn3).toBe(promptTurn2);
    } finally {
      hob.close();
    }
  });

  it("旧 pi-memory 目录在首次加载 local 扩展时自动幂等迁移：转新格式、保留原备份、合并 daily、二次加载不重复导入", async () => {
    const hob = makeHob({}, { memory: "local" });
    try {
      const memDir = join(hob.home, "system", "memory");
      const legacyDailyDir = join(memDir, "daily");
      mkdirSync(legacyDailyDir, { recursive: true });

      const originalMemory = [
        "<!-- 2026-11-24 06:00:00 [00000001] -->",
        "用户偏好极简中文回复。",
        "",
        "<!-- 2026-11-25 09:30:00 [00000002] -->",
        "部署前必须运行全量单测。",
        "",
      ].join("\n");
      const originalDaily = "<!-- 2026-11-24 10:00:00 [00000001] -->\n完成了本地记忆引擎调研。\n";
      const originalScratchpad = "下周核对 Node 22.5 运行时口径。\n";

      writeFileSync(join(memDir, "MEMORY.md"), originalMemory);
      writeFileSync(join(legacyDailyDir, "2026-11-24.md"), originalDaily);
      writeFileSync(join(memDir, "SCRATCHPAD.md"), originalScratchpad);

      // 首次以 local provider 真实加载插件，触发 PI_MEMORY_IMPORT_LEGACY=1 内置迁移
      const firstOpen = await hob.runtime.pi.open({
        file: join(hob.home, "migrate-1.jsonl"),
        cwd: hob.home,
        model: "hob-faux/faux-1",
        thinking: "off",
        systemPrompt: () => "x",
        tools: [],
        customTools: [],
        memory: "local",
      });
      firstOpen.session.dispose();

      const backupPath = join(memDir, "MEMORY.pi-memory.bak");
      const markerPath = join(memDir, ".legacy-import.json");
      const mergedDailyPath = join(memDir, "2026-11-24.md");

      expect(existsSync(backupPath)).toBe(true);
      expect(readFileSync(backupPath, "utf8")).toBe(originalMemory);

      const migratedMemory = readFileSync(join(memDir, "MEMORY.md"), "utf8");
      expect(migratedMemory).not.toContain("<!-- 2026-11-24 06:00:00 [00000001] -->");
      expect(migratedMemory).toContain("## Imported Insights");
      expect(migratedMemory).toContain("用户偏好极简中文回复。");
      expect(migratedMemory).toContain("部署前必须运行全量单测。");
      expect(migratedMemory).toContain("## Scratchpad");
      expect(migratedMemory).toContain("下周核对 Node 22.5 运行时口径。");

      expect(existsSync(mergedDailyPath)).toBe(true);
      const mergedDaily = readFileSync(mergedDailyPath, "utf8");
      expect(mergedDaily).toContain("完成了本地记忆引擎调研。");

      expect(existsSync(markerPath)).toBe(true);
      const markerRaw = readFileSync(markerPath, "utf8");
      expect(JSON.parse(markerRaw)).toMatchObject({
        version: 1,
        sourceFormat: "stamp",
        backupFile: "MEMORY.pi-memory.bak",
        dailyFilesMerged: ["2026-11-24.md"],
        scratchpadImported: true,
      });

      // 二次初始化：幂等跳过，不重复写入条目、不重复合并 daily、不生成第二份备份
      const secondOpen = await hob.runtime.pi.open({
        file: join(hob.home, "migrate-2.jsonl"),
        cwd: hob.home,
        model: "hob-faux/faux-1",
        thinking: "off",
        systemPrompt: () => "x",
        tools: [],
        customTools: [],
        memory: "local",
      });
      secondOpen.session.dispose();

      expect(readFileSync(join(memDir, "MEMORY.md"), "utf8")).toBe(migratedMemory);
      expect(readFileSync(mergedDailyPath, "utf8")).toBe(mergedDaily);
      expect(readFileSync(markerPath, "utf8")).toBe(markerRaw);
      expect(existsSync(join(memDir, "MEMORY.pi-memory.bak.1"))).toBe(false);
    } finally {
      hob.close();
    }
  });
});

describe("Lore 连接配置", () => {
  it("0600 原子写，返回里没有明文 Token，换地址清掉旧 Token", () => {
    const home = tempHome();
    const saved = saveLoreConnection(home, { baseUrl: "http://192.168.1.10:18901/", token: "lm_secret" });
    expect(saved).toMatchObject({ configured: true, baseUrl: "http://192.168.1.10:18901", tokenConfigured: true });
    expect(JSON.stringify(saved)).not.toContain("lm_secret");
    expect(statSync(loreConfigFile(home)).mode & 0o777).toBe(0o600);

    // 同地址不填 Token：保留旧的
    saveLoreConnection(home, { baseUrl: "http://192.168.1.10:18901" });
    expect(JSON.parse(readFileSync(loreConfigFile(home), "utf8"))).toMatchObject({ api_token: "lm_secret" });

    // 换地址不填 Token：旧 Token 清掉
    saveLoreConnection(home, { baseUrl: "https://api.loremem.com" });
    const document = JSON.parse(readFileSync(loreConfigFile(home), "utf8")) as Record<string, unknown>;
    expect(document.base_url).toBe("https://api.loremem.com");
    expect(document.api_token).toBeUndefined();
    expect(loreConnection(home)).toMatchObject({ configured: false, tokenConfigured: false });
  });

  it("保留文件里不认识的兄弟键", () => {
    const home = tempHome();
    mkdirSync(join(home, "system", "lore"), { recursive: true });
    writeFileSync(loreConfigFile(home), JSON.stringify({ installed_version: "1.0.0", base_url: "http://127.0.0.1:18901" }));
    saveLoreConnection(home, { baseUrl: "http://127.0.0.1:18901", token: "lm_k" });
    expect(JSON.parse(readFileSync(loreConfigFile(home), "utf8"))).toMatchObject({ installed_version: "1.0.0" });
  });

  it("地址不合法、公网用了 http → 拒绝保存", () => {
    const home = tempHome();
    expect(() => saveLoreConnection(home, { baseUrl: "不是地址", token: "t" })).toThrow(/不是合法的 URL/);
    expect(() => saveLoreConnection(home, { baseUrl: "http://loremem.com", token: "t" })).toThrow(/https/);
    expect(() => saveLoreConnection(home, { baseUrl: "ftp://x", token: "t" })).toThrow(/http\(s\)/);
  });

  it("http/https 判断：本机、局域网、Tailscale、.local 可以明文，公网必须 https", () => {
    for (const host of [
      "localhost",
      "127.0.0.1",
      "[::1]",
      "10.1.2.3",
      "172.20.0.1",
      "192.168.1.10",
      "169.254.1.1",
      "100.101.102.103",
      "[fd7a:115c:a1e0::1]",
      "[fe80::1]",
      "nas.local",
      "box.tail.ts.net",
    ]) {
      expect(isPlainHttpAllowedHost(host), host).toBe(true);
    }
    for (const host of ["api.loremem.com", "8.8.8.8", "[2001:db8::1]", "evil.example"]) {
      expect(isPlainHttpAllowedHost(host), host).toBe(false);
    }
  });
});

describe("测试连接", () => {
  const home = () => tempHome();

  it("原因分类照参考产品：地址无效 / 公网 http / 缺 Token / Token 被拒 / 连不上", async () => {
    const dir = home();
    expect(await testLoreConnection(dir, {})).toEqual({ ok: false, reason: "invalid_url" });
    expect(await testLoreConnection(dir, { baseUrl: "http://api.loremem.com", token: "t" })).toEqual({
      ok: false,
      reason: "insecure_http",
    });
    expect(await testLoreConnection(dir, { baseUrl: "https://api.loremem.com" })).toEqual({
      ok: false,
      reason: "missing_token",
    });

    const unauthorized = async () => new Response("nope", { status: 401 });
    expect(
      await testLoreConnection(
        dir,
        { baseUrl: "https://api.loremem.com", token: "lm_bad" },
        { fetchImpl: unauthorized as unknown as typeof fetch },
      ),
    ).toEqual({ ok: false, reason: "unauthorized" });

    const down = async () => {
      throw new Error("ECONNREFUSED");
    };
    expect(
      await testLoreConnection(
        dir,
        { baseUrl: "http://127.0.0.1:18901", token: "lm_x" },
        { fetchImpl: down as unknown as typeof fetch },
      ),
    ).toEqual({ ok: false, reason: "unreachable" });
  });

  it("成功时带 Bearer 打 /api/health?client_type=pi", async () => {
    let called: { url: string; auth?: string } | undefined;
    const ok = async (url: string, init?: RequestInit) => {
      called = { url, auth: (init?.headers as Record<string, string> | undefined)?.authorization };
      return new Response("{}", { status: 200 });
    };
    const result = await testLoreConnection(
      home(),
      { baseUrl: "http://127.0.0.1:18901", token: "lm_x" },
      { fetchImpl: ok as unknown as typeof fetch },
    );
    expect(result).toEqual({ ok: true, baseUrl: "http://127.0.0.1:18901" });
    expect(called?.url).toBe("http://127.0.0.1:18901/api/health?client_type=pi");
    expect(called?.auth).toBe("Bearer lm_x");
  });

  it("保存的 Token 只发给当前地址：测别的地址必须自带 Token", async () => {
    const dir = home();
    saveLoreConnection(dir, { baseUrl: "http://127.0.0.1:18901", token: "lm_saved" });
    let auth: string | undefined;
    const probe = async (_url: string, init?: RequestInit) => {
      auth = (init?.headers as Record<string, string> | undefined)?.authorization;
      return new Response("{}", { status: 200 });
    };
    expect(
      await testLoreConnection(dir, { baseUrl: "https://other.example" }, { fetchImpl: probe as unknown as typeof fetch }),
    ).toEqual({ ok: false, reason: "missing_token" });
    expect(auth).toBeUndefined();
  });
});

describe("提示词的「记忆」一节", () => {
  it("本地 / Kioku / Lore / 关闭四种提供者", () => {
    expect(memoryRegistry.promptLines("local")).toEqual([
      "## 记忆",
      "你和用户是长期合作。用户过去的偏好、决定和约定，先用 memory_search / memory_list 查，免得让用户再说一遍；新出现的、以后还用得上的事实，用 memory_write 记下来。记忆写短一些，过时的及时改掉或删掉。",
    ]);
    const kiokuWritable = memoryRegistry.promptLines("kioku");
    expect(kiokuWritable[0]).toBe("## 记忆");
    expect(kiokuWritable[1]).toContain("kioku_search");
    expect(kiokuWritable[1]).toContain("kioku_create");
    expect(kiokuWritable[1]).not.toContain("kioku run");

    const kiokuReadOnly = memoryRegistry.promptLines("kioku", { canWrite: false });
    expect(kiokuReadOnly[1]).toContain("只读");
    expect(kiokuReadOnly[1]).not.toContain("kioku_create");
    expect(kiokuReadOnly[1]).not.toContain("kioku run");

    expect(memoryRegistry.promptLines("lore")[1]).toContain("用户过去的偏好、决定和约定，先去 Lore 查");
    expect(memoryRegistry.promptLines("off")).toEqual([]);
  });

  it("关闭时提示词里不出记忆和补充说明小节", () => {
    const hob = makeHob();
    try {
      const { timezone, aboutYou } = hob.runtime.settings.settings.general;
      const promptOf = (memory: MemoryProvider) =>
        buildSystemPrompt(hob.runtime.store, "hob", { timezone, aboutYou, memory });
      expect(promptOf("local")).toContain("## 记忆");
      expect(promptOf("off")).not.toContain("## 记忆");
      expect(promptOf("off")).not.toContain("## 补充说明");
    } finally {
      hob.close();
    }
  });
});

describe("补充说明迁移", () => {
  it("启动时保留助手和草稿说明，旧群说明仍写进档案", async () => {
    const { createRuntime } = await import("../src/runtime.ts");
    const home = mkdtempSync(join(tmpdir(), "hob-migrate-"));
    const assistantDir = join(home, "assistants", "hob");
    const emptyAssistantDir = join(home, "assistants", "ops");
    const groupDir = join(home, "groups", "g-test");
    mkdirSync(assistantDir, { recursive: true });
    mkdirSync(emptyAssistantDir, { recursive: true });
    mkdirSync(groupDir, { recursive: true });
    const profile = (id: string, instructions: string) => ({ id, name: id === "hob" ? "Hob" : "运维", duty: "主助手", sprite: id === "hob" ? "hob" : "server", primary: id === "hob", pinned: id === "hob", hidden: false, notify: true, instructions, createdAt: new Date().toISOString() });
    writeFileSync(join(assistantDir, "profile.json"), JSON.stringify(profile("hob", "标题不超过 20 字\n少用感叹号")));
    writeFileSync(join(emptyAssistantDir, "profile.json"), JSON.stringify(profile("ops", "   ")));
    writeFileSync(join(groupDir, "group.json"), JSON.stringify({ id: "g-test", name: "测试群", purpose: "测试", ownerId: "hob", members: ["hob"], instructions: "群里的约定", createdAt: new Date().toISOString() }));
    writeFileSync(join(assistantDir, "drafts.json"), JSON.stringify([{ id: "d-1", name: "写作", instructions: ["旧草稿说明"], askFirst: [], carry: { conversations: 3 } }]));
    const pi = new PiHost({ engineDir: join(home, "system", "engine"), modelsPath: null, nativeProviders: [] });
    const runtime = createRuntime({
      home,
      config: { passwordHash: "x", cookieSecret: "y", host: "127.0.0.1", port: 0 },
      pi,
    });
    try {
      expect(runtime.store.assistant("hob")?.instructions).toBe("标题不超过 20 字\n少用感叹号");
      expect(runtime.store.assistant("ops")?.instructions).toBe("   ");
      expect(() => statSync(join(assistantDir, "instructions.archived.md"))).toThrow();
      expect(() => statSync(join(emptyAssistantDir, "instructions.archived.md"))).toThrow();
      expect(runtime.store.group("g-test")).not.toHaveProperty("instructions");
      expect(readFileSync(join(groupDir, "instructions.archived.md"), "utf8")).toBe("群里的约定");
      const draft = runtime.store.draft("d-1") as unknown as Record<string, unknown>;
      expect(draft).not.toHaveProperty("instructions");
    } finally {
      runtime.router.disposeAll();
    }
  });
});

describe("切换提供者", () => {
  it("空闲的 Router 立刻释放，下一轮按新提供者打开", async () => {
    const hob = makeHob();
    try {
      hob.faux.setResponses([text("在。")]);
      await hob.runtime.router.send("hob", { text: "在吗" });
      await hob.runtime.router.waitIdle("hob");
      const routers = (hob.runtime.router as unknown as { routers: Map<string, { session?: unknown }> }).routers;
      expect(routers.get("hob")?.session).toBeDefined();

      hob.runtime.settings.setMemoryProvider(hob.runtime.settings.get().revision, "off");
      hob.runtime.router.releaseSessions();
      expect(routers.get("hob")?.session).toBeUndefined();

      hob.faux.setResponses([text("还在。")]);
      await hob.runtime.router.send("hob", { text: "还在吗" });
      await hob.runtime.router.waitIdle("hob");
      expect(routers.get("hob")?.session).toBeDefined();
    } finally {
      hob.close();
    }
  });

  it("正在回复的等这一轮跑完再释放", async () => {
    const hob = makeHob();
    try {
      const slow = async () => {
        await new Promise((resolve) => setTimeout(resolve, 120));
        return text("慢回复");
      };
      hob.faux.setResponses([slow]);
      await hob.runtime.router.send("hob", { text: "说句话" });
      const routers = (hob.runtime.router as unknown as { routers: Map<string, { session?: unknown }> }).routers;
      hob.runtime.settings.setMemoryProvider(hob.runtime.settings.get().revision, "off");
      hob.runtime.router.releaseSessions();
      expect(routers.get("hob")?.session).toBeDefined();
      await hob.runtime.router.waitIdle("hob", 20_000);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect((routers.get("hob") as { session?: unknown } | undefined)?.session).toBeUndefined();
    } finally {
      hob.close();
    }
  });
});

describe("HTTP 接口", () => {
  async function signedIn(hob: ReturnType<typeof makeHob>) {
    const app = createApp(hob.runtime, { home: hob.home });
    const response = await app.request("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "test" }),
    });
    const cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
    return { app, cookie };
  }

  it("GET /api/memory 给提供者、是否显式、Lore 连接（不带 Token）", async () => {
    const hob = makeHob();
    try {
      const { app, cookie } = await signedIn(hob);
      const got = (await (await app.request("/api/memory", { headers: { cookie } })).json()) as Record<string, unknown>;
      expect(got).toMatchObject({ provider: "local", providerExplicit: false });
      expect(got.lore).toMatchObject({ configured: false, baseUrl: null, source: "none" });
    } finally {
      hob.close();
    }
  });

  it("PUT /api/memory：选 Lore 但没配好 → 400；revision 不对 → 409；正常切换 → 200", async () => {
    const hob = makeHob();
    try {
      const { app, cookie } = await signedIn(hob);
      const put = (body: unknown) =>
        app.request("/api/memory", {
          method: "PUT",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify(body),
        });
      const revision = hob.runtime.settings.get().revision;
      const failClosed = await put({ revision, provider: "lore" });
      expect(failClosed.status).toBe(400);
      expect(((await failClosed.json()) as { error: string }).error).toContain("Lore 尚未配置完成");

      const ok = await put({ revision, provider: "off" });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ provider: "off", providerExplicit: true });

      const stale = await put({ revision, provider: "local" });
      expect(stale.status).toBe(409);
    } finally {
      hob.close();
    }
  });

  it("PUT /api/memory/lore 写 0600 的文件，返回里不回显 Token", async () => {
    const hob = makeHob();
    try {
      const { app, cookie } = await signedIn(hob);
      const saved = await app.request("/api/memory/lore", {
        method: "PUT",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ baseUrl: "http://127.0.0.1:18901", token: "lm_top" }),
      });
      expect(saved.status).toBe(200);
      const body = (await saved.json()) as { lore: { configured: boolean } };
      expect(body.lore.configured).toBe(true);
      expect(JSON.stringify(body)).not.toContain("lm_top");
      expect(JSON.parse(readFileSync(loreConfigFile(hob.home), "utf8"))).toMatchObject({ api_token: "lm_top" });
    } finally {
      hob.close();
    }
  });

  it("POST /api/memory/lore-test 失败也是 200，带原因", async () => {
    const hob = makeHob();
    try {
      const { app, cookie } = await signedIn(hob);
      const response = await app.request("/api/memory/lore-test", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ baseUrl: "http://api.loremem.com", token: "lm_x" }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: false, reason: "insecure_http" });
    } finally {
      hob.close();
    }
  });
});
