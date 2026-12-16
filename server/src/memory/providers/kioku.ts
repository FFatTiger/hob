// Kioku 记忆适配器：
// 收编全部 Kioku 能力（启动环境变量清洗、部署 env 优先、Boot/Recall/TurnEnd/Compaction 生命周期、
// 无状态 MCP 工具注入、kioku_* 工具分类，以及全部 /api/memory/kioku* HTTP 路由）。
import { homedir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Hono } from "hono";
import { t } from "../../../../shared/i18n.ts";
import type {
  MemoryBootPayload,
  MemoryPreCompactionPayload,
  MemoryProviderAdapter,
  MemoryRouteContext,
  MemoryToolInfo,
  MemoryTurnContext,
} from "../types.ts";
import { formatPreCompactTranscript } from "../pre-compact.ts";
import {
  kiokuConnection,
  kiokuMemoryConfig,
  KiokuService,
  localKiokuConfigDir,
  readDeploymentKiokuEnv,
  readLocalKioku,
  readLocalKiokuConnections,
  saveKiokuConnection,
  type KiokuServiceOptions,
} from "./kioku-client.ts";
import { buildKiokuTools, normalizeObjectSchema, resolveKiokuTools, STATIC_KIOKU_TOOLS } from "./kioku-tools.ts";

export * from "./kioku-client.ts";
export { buildKiokuTools, normalizeObjectSchema, resolveKiokuTools, STATIC_KIOKU_TOOLS };

const KIOKU_SCRUB_ENV_VARS = [
  "KIOKU_SERVER_URL",
  "KIOKU_API_KEY",
  "KIOKU_API_KEY_FILE",
  "KIOKU_CONFIG_DIR",
];

const KIOKU_SHELL_SCRUB_ENV_VARS = [
  "HOB_KIOKU_URL",
  "HOB_KIOKU_API_KEY",
  "HOB_KIOKU_API_KEY_FILE",
];

export function kiokuPromptLines(canWrite = true): string[] {
  if (canWrite === false) {
    return [
      "## 记忆",
      '长期记忆在 Kioku（当前连接为只读）。用户过去的偏好、决定和约定，先用 kioku_search（查具体字面、路径或短 ID 可用 mode="exact"）/ kioku_get 查，免得让用户再说一遍；当前仅可查询，不可写入或修改。',
    ];
  }
  return [
    "## 记忆",
    '长期记忆在 Kioku。用户过去的偏好、决定和约定，先用 kioku_search（查具体字面、路径或短 ID 可用 mode="exact"）/ kioku_get 查，免得让用户再说一遍；新出现的、以后还用得上的事实，用 kioku_create 记进 Kioku。读到的记忆和你刚核实的情况对不上，用 kioku_update 改对（局部修改优先用 patch / 多块原子 patches，new_text="" 可删行；只维护现行状态，变更原因写 change_summary）；已经不成立的，用 kioku_delete 删掉，免得以后被它误导。记忆间引用默认写裸 [[m-xxxxxx]]（无需复制标题到 |...），严禁在正文写入明文密码、令牌或密钥。',
  ];
}

/**
 * 选了 Kioku 但连接没配好（配置丢了、Key 失效）时的提示：工具表是空的，
 * 不能再说“先搜一下”“用 kioku_create 记下来”。
 */
export function kiokuUnconfiguredPromptLines(): string[] {
  return [
    "## 记忆",
    "长期记忆在 Kioku，但当前连接还没配好（缺服务地址或有效 API Key），现在既查不到也写不进；用户问到记忆时，说明要先在设置里配好 Kioku。",
  ];
}

function toKiokuChatType(ctx: MemoryTurnContext): "dm" | "topic" | "group" {
  if (ctx.chatType === "group" || ctx.place.groupId) return "group";
  if (ctx.place.topicId) return "topic";
  return "dm";
}

export class KiokuMemoryAdapter implements MemoryProviderAdapter {
  readonly id = "kioku" as const;
  readonly meta = {
    configFiles: ["system/kioku/config.json"],
    scrubEnvVars: KIOKU_SCRUB_ENV_VARS,
    // 部署态（isDeployed）由注册表置顶优先；非部署态低于已配 Lore（20）高于本地记忆（0），避免静默抢走隐式 Lore 老用户
    defaultPriority: 10,
  };

  readonly service?: KiokuService;
  private readonly env: NodeJS.ProcessEnv;

  constructor(options?: KiokuServiceOptions) {
    this.env = options?.env ?? process.env;
    if (options) {
      this.service = new KiokuService({ ...options, env: this.env });
    }
  }

  applyBootEnv(_home: string, env: NodeJS.ProcessEnv): void {
    const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
    const kiokuConfigDir =
      env.HOB_LOCAL_KIOKU_CONFIG_DIR?.trim() || env.KIOKU_CONFIG_DIR?.trim() || join(xdgConfig, "kioku");
    // 在清洗继承的 KIOKU_* 前保留 Hob 部署级变量（HOB_KIOKU_URL / HOB_KIOKU_API_KEY / HOB_KIOKU_API_KEY_FILE）
    const deployKiokuUrl = env.HOB_KIOKU_URL?.trim();
    const deployKiokuKey = env.HOB_KIOKU_API_KEY?.trim();
    const deployKiokuKeyFile = env.HOB_KIOKU_API_KEY_FILE?.trim();
    env.HOB_LOCAL_KIOKU_CONFIG_DIR = kiokuConfigDir;
    for (const key of KIOKU_SCRUB_ENV_VARS) delete env[key];
    if (deployKiokuUrl) env.HOB_KIOKU_URL = deployKiokuUrl;
    if (deployKiokuKey) env.HOB_KIOKU_API_KEY = deployKiokuKey;
    if (deployKiokuKeyFile) env.HOB_KIOKU_API_KEY_FILE = deployKiokuKeyFile;
  }

  scrubShellEnv(env: NodeJS.ProcessEnv): void {
    for (const key of KIOKU_SHELL_SCRUB_ENV_VARS) delete env[key];
  }

  isConfigured(home: string): boolean {
    return kiokuConnection(home, this.env).configured;
  }

  isDeployed(): boolean {
    return readDeploymentKiokuEnv(this.env).deployed;
  }

  configContribution(home: string) {
    return kiokuMemoryConfig(home, this.env);
  }

  notConfiguredError(): string {
    return "Kioku 尚未配置完成：请先通过浏览器授权登录，或填写服务地址与 API Key。";
  }

  onConfigChanged(): void {
    this.service?.resetState();
  }

  /** 服务存在但连接未配好（配置丢失/Key 无效）：此时既没工具也查不到东西。 */
  private unconfigured(): boolean {
    return this.service !== undefined && !this.service.connection().configured;
  }

  promptLines(options?: { canWrite?: boolean }): string[] {
    if (this.unconfigured()) return kiokuUnconfiguredPromptLines();
    const canWrite = options?.canWrite ?? (this.service ? this.service.permissions().canWrite : true);
    return kiokuPromptLines(canWrite);
  }

  async readPromptMemory(): Promise<string | undefined> {
    if (!this.service || this.unconfigured()) return undefined;
    const boot = await this.service.fetchBoot({});
    const text = boot.stable.trim();
    return text ? text.slice(0, 8_000) : undefined;
  }

  allowedToolPatterns(): string[] {
    return ["kioku_*"];
  }

  async getCustomTools(): Promise<ToolDefinition<any, any>[]> {
    if (!this.service) return [];
    // 连接没配好就没有远端工具可调：不能拿静态兜底清单充数，否则工具表说能写、调用却全部失败
    if (this.unconfigured()) return [];
    return resolveKiokuTools(this.service);
  }

  classifyTool(name: string): MemoryToolInfo | undefined {
    switch (name) {
      case "kioku_search":
        return {
          kind: "read",
          readOnly: true,
          metaTool: true,
          activityLabel: () => t("搜索记忆"),
          transcriptLabel: () => t("搜索记忆"),
        };
      case "kioku_boot":
      case "kioku_get":
      case "kioku_history":
        return {
          kind: "read",
          readOnly: true,
          metaTool: true,
          activityLabel: () => t("搜索记忆"),
          transcriptLabel: () => t("读取记忆"),
        };
      case "kioku_browse":
      case "kioku_list_credentials":
        return {
          kind: "meta",
          readOnly: true,
          metaTool: true,
          activityLabel: () => t("搜索记忆"),
          transcriptLabel: () => t("查看记忆状态"),
        };
      case "kioku_create":
      case "kioku_update":
        return {
          kind: "write",
          readOnly: false,
          metaTool: true,
          activityLabel: () => t("保存记忆"),
          transcriptLabel: () => t("保存记忆"),
        };
      case "kioku_delete":
        return {
          kind: "write",
          readOnly: false,
          metaTool: true,
          activityLabel: () => t("保存记忆"),
          transcriptLabel: () => t("删除记忆"),
        };
      default:
        if (!name.startsWith("kioku_")) return undefined;
        return {
          kind: "read",
          readOnly: false,
          metaTool: true,
          activityLabel: () => t("搜索记忆"),
          transcriptLabel: () => t("搜索记忆"),
        };
    }
  }

  async onSessionOpen(ctx: MemoryTurnContext): Promise<MemoryBootPayload | undefined> {
    if (!this.service) return undefined;
    const boot = await this.service.fetchBoot({
      ...(ctx.boundCwd ? { cwd: ctx.boundCwd, boundExternalCwd: true } : {}),
    });
    if (!boot.stable && !boot.episodes) return undefined;
    return {
      ...(boot.stable ? { stablePrompt: boot.stable } : {}),
      // 后台任务（Worker）不注入近期 episodes，仅保留稳态 Boot
      ...(ctx.role !== "worker" && boot.episodes ? { initialContext: boot.episodes } : {}),
    };
  }

  async onBeforeTurn(ctx: MemoryTurnContext, rawUserText: string): Promise<string | undefined> {
    if (!this.service) return undefined;
    const text = await this.service.recallTurn({
      sessionId: ctx.sessionId,
      prompt: rawUserText,
      ...(ctx.boundCwd ? { cwd: ctx.boundCwd, boundExternalCwd: true } : {}),
      chatType: toKiokuChatType(ctx),
    });
    return text || undefined;
  }

  onTurnEnd(ctx: MemoryTurnContext, turn: { user: string; reply: string }): Promise<void> {
    if (!this.service) return Promise.resolve();
    if (ctx.role === "worker" || ctx.chatType === "subagent" || ctx.chatType === "cron") {
      return Promise.resolve();
    }
    return this.service.reportTurnEnd({
      sessionId: ctx.sessionId,
      user: turn.user,
      reply: turn.reply,
      ...(ctx.boundCwd ? { cwd: ctx.boundCwd, boundExternalCwd: true } : {}),
      chatType: toKiokuChatType(ctx),
    });
  }

  onBeforeCompact(ctx: MemoryTurnContext, payload: MemoryPreCompactionPayload): Promise<void> {
    if (!this.service) return Promise.resolve();
    if (ctx.role === "worker" || ctx.chatType === "subagent" || ctx.chatType === "cron") {
      return Promise.resolve();
    }
    const transcript = formatPreCompactTranscript(payload.messagesToCompact, undefined, payload.knownSecrets);
    if (!transcript) return Promise.resolve();
    return this.service.reportPreCompact({
      sessionId: ctx.sessionId,
      reason: payload.reason,
      tokensBefore: payload.tokensBefore,
      transcript,
      ...(ctx.boundCwd ? { cwd: ctx.boundCwd, boundExternalCwd: true } : {}),
      chatType: toKiokuChatType(ctx),
      ...(payload.signal ? { signal: payload.signal } : {}),
    });
  }

  onSessionCompacted(): void {
    this.service?.invalidateBootCache();
  }

  async flush(timeoutMs?: number): Promise<void> {
    await this.service?.flush(timeoutMs);
  }

  async close(timeoutMs?: number): Promise<void> {
    await this.service?.close(timeoutMs);
  }

  registerRoutes(app: Hono, ctx: MemoryRouteContext): void {
    const service = this.service ?? new KiokuService({ home: ctx.home, env: this.env });
    const reset = () => {
      if (this.service) this.onConfigChanged();
      else service.resetState();
    };

    // Kioku 配置与探测（API Key 只写不读，部署态拒绝覆盖）
    app.put("/api/memory/kioku", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { baseUrl?: unknown; apiKey?: unknown };
      try {
        saveKiokuConnection(ctx.home, body, this.env);
        reset();
        await service.probe({});
      } catch (error) {
        return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
      }
      ctx.releaseSessions();
      return c.json(ctx.getMemoryConfig());
    });

    app.post("/api/memory/kioku-test", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { baseUrl?: unknown; apiKey?: unknown };
      return c.json(await service.probe(body));
    });

    // Kioku 浏览器设备授权代理（deviceCode 与签发的 API Key 全程停留在服务端，永不发给浏览器）
    app.post("/api/memory/kioku/device/start", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { baseUrl?: unknown; clientName?: unknown };
      try {
        return c.json(await service.startDeviceAuth(body));
      } catch (error) {
        return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
      }
    });

    app.get("/api/memory/kioku/device/:id", async (c) => {
      const result = await service.pollDeviceAuth(
        c.req.param("id"),
        () => ctx.getMemoryConfig(),
        () => ctx.releaseSessions(),
      );
      if (!result) return c.json({ error: "授权流程不存在或已失效。" }, 404);
      return c.json(result);
    });

    app.post("/api/memory/kioku/device/:id/cancel", (c) => {
      service.cancelDeviceAuth(c.req.param("id"));
      return c.json({ ok: true });
    });

    // 从本机 ~/.config/kioku 探测并导入 Kioku 配置（只读来源，不回显明文 Key）
    app.get("/api/memory/kioku/import", (c) => c.json(readLocalKioku(localKiokuConfigDir(this.env))));

    app.post("/api/memory/kioku/import", async (c) => {
      if (service.connection().deployed) {
        return c.json({ error: "Kioku 由部署配置，不能在此修改。" }, 400);
      }
      const body = (await c.req.json().catch(() => ({}))) as { profile?: unknown };
      const local = readLocalKiokuConnections(localKiokuConfigDir(this.env));
      const requested = typeof body.profile === "string" && body.profile.trim() ? body.profile.trim() : undefined;
      const picked = requested
        ? local.entries.get(requested)
        : local.view.items[0]
          ? local.entries.get(local.view.items[0].profile)
          : undefined;
      if (!picked || !picked.baseUrl || !picked.apiKey) {
        return c.json({ error: "未找到可导入的配置。" }, 400);
      }
      try {
        saveKiokuConnection(ctx.home, { baseUrl: picked.baseUrl, apiKey: picked.apiKey }, this.env);
        reset();
        await service.probe({});
      } catch (error) {
        return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
      }
      ctx.releaseSessions();
      return c.json(ctx.getMemoryConfig());
    });

    // 本地 pi-memory MEMORY.md 幂等迁入 Kioku（永久保留原本地目录）
    app.post("/api/memory/kioku/migrate-local", async (c) => {
      try {
        return c.json(await service.importLocalMemoryToKioku());
      } catch (error) {
        return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
      }
    });
  }
}

export function createKiokuMemoryAdapter(options?: KiokuServiceOptions): KiokuMemoryAdapter {
  return new KiokuMemoryAdapter(options);
}
