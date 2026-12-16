// Lore 记忆适配器：
// 收编 vendor/lore-pi-extension、lore-entry.ts、LORE_* 清洗、system/lore/config.json、
// saveLoreConnection/testLoreConnection、/api/memory/lore* 路由、lore_* 工具分类及远程技能发现能力。
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Hono } from "hono";
import { t } from "../../../../shared/i18n.ts";
import type { LoreConnectionInfo, LoreImportView, LoreTestResult } from "../../../../shared/types.ts";
import { loreDir } from "../../config.ts";
import type { PiHost } from "../../pi.ts";
import {
  isPlainHttpAllowedHost,
  isRecord,
  isRedirect,
  jsonOrNull,
  nonEmpty,
  normalizeBase,
  validateRemoteBaseUrl,
  writeSecureJsonAtomic,
} from "../http-utils.ts";
import { bundledPluginEntry } from "../plugin-entry.ts";
import { formatPreCompactTranscript } from "../pre-compact.ts";
import type {
  MemoryExtensionSpec,
  MemoryPreCompactionPayload,
  MemoryProviderAdapter,
  MemoryRouteContext,
  MemorySkillsCapability,
  MemoryToolInfo,
  MemoryTurnContext,
} from "../types.ts";

const LORE_CONFIG_MAX_BYTES = 64 * 1024;
const LORE_IMPORT_MAX_BYTES = 256 * 1024;
const LORE_TEST_TIMEOUT_MS = 10_000;

/** 本机原有的 Lore 目录（启动时记下的原值，没启动过就用 ~/.lore）。 */
export function localLoreHome(env: NodeJS.ProcessEnv = process.env): string {
  return (typeof env.HOB_LOCAL_LORE_HOME === "string" ? env.HOB_LOCAL_LORE_HOME.trim() : "") || join(homedir(), ".lore");
}

function readLocalJson(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const raw = readFileSync(path, "utf8");
    if (Buffer.byteLength(raw, "utf8") > LORE_IMPORT_MAX_BYTES) return undefined;
    const parsed = jsonOrNull(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** 读本机的 Lore 连接（只读）。token 只在导入时用，不返回给页面。 */
export function readLocalLoreConnection(loreHome: string): { view: LoreImportView; token?: string } {
  const document = readLocalJson(join(loreHome, "config.json")) ?? {};
  const baseUrl = (typeof document.base_url === "string" ? document.base_url.trim() : "").replace(/\/+$/, "");
  const token = typeof document.api_token === "string" ? document.api_token.trim() : "";
  return {
    view: {
      source: loreHome,
      found: baseUrl !== "",
      ...(baseUrl ? { baseUrl } : {}),
      tokenPresent: token !== "",
    },
    ...(token ? { token } : {}),
  };
}

/** 本机 Lore 连接的页面视图（不带 Token）。 */
export function readLocalLore(loreHome: string): LoreImportView {
  return readLocalLoreConnection(loreHome).view;
}

const LORE_SCRUB_ENV_VARS = [
  "LORE_BASE_URL",
  "LORE_API_TOKEN",
  "API_TOKEN",
  "LORE_CLIENT_TYPE",
  "LORE_SKILLS_ENABLED",
];

/** Hob 自带的 Lore 插件版本：vendor 里放的是 Lore 正式版，换版本用 `npm run update-lore -- <版本号>`。 */
export const LORE_PLUGIN_VERSION: string = JSON.parse(
  readFileSync(new URL("../../../../vendor/lore-pi-extension/package.json", import.meta.url), "utf8"),
).version;

function loreConfigPath(home: string): string {
  return join(loreDir(home), "config.json");
}

interface LoreConfig {
  baseUrl?: string;
  apiToken?: string;
  raw: Record<string, unknown>;
}

function readLoreConfig(home: string): LoreConfig {
  let text: string;
  try {
    text = readFileSync(loreConfigPath(home), "utf8");
  } catch {
    return { raw: {} };
  }
  if (Buffer.byteLength(text, "utf8") > LORE_CONFIG_MAX_BYTES) return { raw: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { raw: {} };
  }
  if (!isRecord(parsed)) return { raw: {} };
  const baseUrl = nonEmpty(parsed.base_url);
  const apiToken = nonEmpty(parsed.api_token);
  return {
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(apiToken === undefined ? {} : { apiToken }),
    raw: parsed,
  };
}

/** 生效的 Lore 连接信息（不带 Token）：只来自 `HOB_HOME/system/lore/config.json`。 */
export function loreConnection(home: string): LoreConnectionInfo {
  const config = readLoreConfig(home);
  const baseUrl = config.baseUrl ?? null;
  const tokenConfigured = config.apiToken !== undefined;
  return {
    configured: baseUrl !== null && tokenConfigured,
    baseUrl,
    source: config.baseUrl !== undefined ? "config" : "none",
    tokenConfigured,
  };
}

/**
 * 写 `HOB_HOME/system/lore/config.json`（0600、原子写、保留不认识的兄弟键）。
 * Token 规则和官方 CLI 一致：给了就替换；没给且地址没变就保留；换了地址就清掉旧 Token。
 */
export function saveLoreConnection(
  home: string,
  input: { baseUrl?: unknown; token?: unknown },
): LoreConnectionInfo {
  const raw = typeof input.baseUrl === "string" ? input.baseUrl.trim() : "";
  const checked = validateRemoteBaseUrl(raw, { label: "Lore", strict: false });
  if (!checked.ok) throw new Error(checked.message);
  const baseUrl = checked.baseUrl;

  const config = readLoreConfig(home);
  const previousBase = config.baseUrl ? normalizeBase(config.baseUrl) : undefined;
  let apiToken: string | undefined;
  if (typeof input.token === "string" && input.token.length > 0) apiToken = input.token;
  else if (previousBase === baseUrl) apiToken = config.apiToken;

  const document: Record<string, unknown> = { ...config.raw, base_url: baseUrl };
  if (apiToken === undefined) delete document.api_token;
  else document.api_token = apiToken;

  writeSecureJsonAtomic(loreDir(home), "config.json", document, "Lore");
  return loreConnection(home);
}

type FetchLike = typeof fetch;

/**
 * 连一下 Lore（`GET <base>/api/health` + Bearer，和捆绑扩展启动时那次健康检查一样）。
 * 失败是正常的返回值，不抛错；返回值里没有 Token。
 */
export async function testLoreConnection(
  home: string,
  input: { baseUrl?: unknown; token?: unknown },
  options: { fetchImpl?: FetchLike } = {},
): Promise<LoreTestResult> {
  const config = readLoreConfig(home);
  const inputBase = typeof input.baseUrl === "string" && input.baseUrl.trim() !== "" ? input.baseUrl : undefined;
  const rawBase = normalizeBase(inputBase ?? config.baseUrl ?? "");
  if (rawBase === "") return { ok: false, reason: "invalid_url" };
  let url: URL;
  try {
    url = new URL(rawBase);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, reason: "invalid_url" };
  if (url.protocol === "http:" && !isPlainHttpAllowedHost(url.hostname)) return { ok: false, reason: "insecure_http" };

  const explicitToken = typeof input.token === "string" && input.token.length > 0 ? input.token : undefined;
  // 保存的 Token 只发给当前生效的地址：测试别的地址必须自带 Token，否则会把旧密钥送给别的服务。
  const effectiveBase = normalizeBase(config.baseUrl ?? "");
  const apiToken =
    inputBase !== undefined && rawBase !== effectiveBase ? explicitToken : (explicitToken ?? config.apiToken);
  if (apiToken === undefined) return { ok: false, reason: "missing_token" };

  const health = new URL(`${rawBase}/api/health`);
  health.searchParams.set("client_type", "pi");
  const doFetch = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await doFetch(health.toString(), {
      method: "GET",
      headers: { authorization: `Bearer ${apiToken}` },
      signal: AbortSignal.timeout(LORE_TEST_TIMEOUT_MS),
      // 跟随重定向会把 Bearer 送到另一个源；直接当失败处理。
      redirect: "manual",
    });
  } catch {
    return { ok: false, reason: "unreachable" };
  }
  if (isRedirect(response.status)) return { ok: false, reason: "unreachable" };
  if (response.status === 401 || response.status === 403) return { ok: false, reason: "unauthorized" };
  if (!response.ok) return { ok: false, reason: "unreachable" };
  const healthData = await response.json().catch(() => undefined) as unknown;
  const current = readLoreConfig(home);
  if (isRecord(healthData) && isRecord(healthData.capabilities) && current.baseUrl === rawBase && current.apiToken === apiToken) {
    const document = { ...current.raw, server_profile: { base_url: rawBase, capabilities: healthData.capabilities } };
    writeSecureJsonAtomic(loreDir(home), "config.json", document, "Lore");
  }
  return { ok: true, baseUrl: rawBase };
}

async function discoverLoreSkillPathsImpl(pi: PiHost): Promise<string[]> {
  const pluginDir = dirname(bundledPluginEntry("@local/lore-pi-extension"));
  const api = await import(pathToFileURL(join(pluginDir, "api.ts")).href);
  const skills = await import(pathToFileURL(join(pluginDir, "skills.ts")).href);
  const config = api.pickPluginConfig({});
  if (!config.skillsEnabled) {
    pi.clearExternalSkillPaths("lore");
    return [];
  }
  let discover: (() => Promise<{ skillPaths?: string[] } | undefined>) | undefined;
  skills.registerSkillResourceDiscovery(
    {
      on: (event: string, handler: typeof discover) => {
        if (event === "resources_discover") discover = handler;
      },
    },
    config,
  );
  const result = await discover?.();
  if (!result?.skillPaths?.length) throw new Error("无法从 Lore 获取技能目录，请检查连接和服务端技能能力。");
  pi.setExternalSkillPaths("lore", result.skillPaths);
  return result.skillPaths;
}

const LORE_PROMPT_LINES = [
  "## 记忆",
  "长期记忆在 Lore。用户过去的偏好、决定和约定，先去 Lore 查，免得让用户再说一遍；新出现的、以后还用得上的事实，记进 Lore。读到的记忆和你刚核实的情况对不上，当场改对；已经不成立的，删掉，免得以后被它误导。",
];

// 只放记忆工具；lore_skill_* 管的是用户全局的 Lore 技能库，Hob 的技能只经 save_skill 写进助手自己的目录
const LORE_ALLOWED_TOOL_PATTERNS = [
  "lore_status",
  "lore_boot",
  "lore_get_node",
  "lore_search",
  "lore_list_domains",
  "lore_create_node",
  "lore_update_node",
  "lore_delete_node",
  "lore_move_node",
];

export interface LoreMemoryAdapterOptions {
  home?: string;
  fetchImpl?: FetchLike;
  env?: NodeJS.ProcessEnv;
}

export class LoreMemoryAdapter implements MemoryProviderAdapter {
  readonly id = "lore" as const;
  readonly meta = {
    configFiles: ["system/lore/config.json"],
    scrubEnvVars: LORE_SCRUB_ENV_VARS,
    // 未显式选择且非部署态时，已配 Lore 的老用户保持稳居 Lore，避免配置/授权 Kioku 时静默切走
    defaultPriority: 20,
  };

  readonly skillsCapability: MemorySkillsCapability = {
    discoverPaths: async (pi: PiHost) => discoverLoreSkillPathsImpl(pi),
    getCachedPaths: (pi: PiHost) => pi.getExternalSkillPaths("lore"),
    clearCachedPaths: (pi: PiHost) => pi.clearExternalSkillPaths("lore"),
    consoleUrl: (home: string) => loreConnection(home).baseUrl,
    sourceTag: "lore",
  };

  private readonly home?: string;
  private readonly fetchImpl?: FetchLike;
  private readonly env: NodeJS.ProcessEnv;

  constructor(options: LoreMemoryAdapterOptions = {}) {
    this.home = options.home;
    this.fetchImpl = options.fetchImpl;
    this.env = options.env ?? process.env;
  }

  applyBootEnv(home: string, env: NodeJS.ProcessEnv): void {
    const loreHome = env.HOB_LOCAL_LORE_HOME?.trim() || env.LORE_HOME?.trim() || join(homedir(), ".lore");
    env.HOB_LOCAL_LORE_HOME = loreHome;
    env.LORE_HOME = loreDir(home);
    for (const key of LORE_SCRUB_ENV_VARS) delete env[key];
  }

  isConfigured(home: string): boolean {
    return loreConnection(home).configured;
  }

  configContribution(home: string) {
    return {
      lore: loreConnection(home),
      lorePlugin: LORE_PLUGIN_VERSION,
    };
  }

  notConfiguredError(): string {
    return "Lore 尚未配置完成：请填写服务地址与 Token，并通过连接测试。";
  }

  promptLines(): string[] {
    return [...LORE_PROMPT_LINES];
  }

  async readPromptMemory(home: string): Promise<string | undefined> {
    const cfg = readLoreConfig(home);
    if (!cfg.baseUrl || !cfg.apiToken) return undefined;
    const fetchFn = (this.fetchImpl ?? fetch) as typeof fetch;
    const headers = { authorization: `Bearer ${cfg.apiToken}`, "content-type": "application/json" };
    try {
      const res = await fetchFn(`${cfg.baseUrl}/api/lifecycle/event?client_type=pi`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          protocol_version: "lore.lifecycle.v1",
          runtime: { runtime_id: "pi", runtime_family: "pi", plugin_version: LORE_PLUGIN_VERSION },
          event: { name: "session.start", native_name: "session_start" },
          normalized: { session_id: "hob-feed" },
          project: { dir_name: "feed", repo_name: null },
        }),
        signal: AbortSignal.timeout(LORE_TEST_TIMEOUT_MS),
      });
      if (res.ok) {
        const data = jsonOrNull(await res.text().catch(() => ""));
        if (isRecord(data) && isRecord(data.host_output) && data.host_output.mode === "return_value" && isRecord(data.host_output.value)) {
          const append = typeof data.host_output.value.systemPromptAppend === "string" ? data.host_output.value.systemPromptAppend.trim() : "";
          if (append) return append.slice(0, 8_000);
        }
      }
      const bootRes = await fetchFn(`${cfg.baseUrl}/api/browse/boot?client_type=pi`, {
        method: "GET",
        headers: { authorization: `Bearer ${cfg.apiToken}` },
        signal: AbortSignal.timeout(LORE_TEST_TIMEOUT_MS),
      });
      if (!bootRes.ok) return undefined;
      const boot = jsonOrNull(await bootRes.text().catch(() => ""));
      if (!isRecord(boot)) return undefined;
      const core = Array.isArray(boot.core_memories) ? boot.core_memories : [];
      const recent = Array.isArray(boot.recent_memories) ? boot.recent_memories : [];
      const lines: string[] = [];
      for (const item of [...core, ...recent]) {
        if (!isRecord(item)) continue;
        const uri = typeof item.uri === "string" ? item.uri : "";
        const content = typeof item.content === "string" ? item.content.trim() : "";
        if (!content) continue;
        lines.push(uri ? `### ${uri}\n${content}` : content);
      }
      const text = lines.join("\n\n").trim();
      return text ? text.slice(0, 8_000) : undefined;
    } catch {
      return undefined;
    }
  }

  allowedToolPatterns(): string[] {
    return [...LORE_ALLOWED_TOOL_PATTERNS];
  }

  getExtensionSpec(): MemoryExtensionSpec {
    return {
      path: fileURLToPath(new URL("../../lore-entry.ts", import.meta.url)),
      bindExtensions: true,
    };
  }

  classifyTool(name: string): MemoryToolInfo | undefined {
    switch (name) {
      case "lore_search":
        return {
          kind: "read",
          readOnly: true,
          metaTool: true,
          activityLabel: () => t("搜索记忆"),
          transcriptLabel: () => t("搜索记忆"),
        };
      case "lore_boot":
      case "lore_get_node":
        return {
          kind: "read",
          readOnly: true,
          metaTool: true,
          activityLabel: () => t("搜索记忆"),
          transcriptLabel: () => t("读取记忆"),
        };
      case "lore_list_domains":
      case "lore_status":
        return {
          kind: "meta",
          readOnly: true,
          metaTool: true,
          activityLabel: () => t("搜索记忆"),
          transcriptLabel: () => t("查看记忆状态"),
        };
      case "lore_create_node":
      case "lore_update_node":
        return {
          kind: "write",
          readOnly: false,
          metaTool: true,
          activityLabel: () => t("保存记忆"),
          transcriptLabel: () => t("保存记忆"),
        };
      case "lore_delete_node":
        return {
          kind: "write",
          readOnly: false,
          metaTool: true,
          activityLabel: () => t("保存记忆"),
          transcriptLabel: () => t("删除记忆"),
        };
      case "lore_move_node":
        return {
          kind: "write",
          readOnly: false,
          metaTool: true,
          activityLabel: () => t("保存记忆"),
          transcriptLabel: () => t("整理记忆"),
        };
      default:
        if (!name.startsWith("lore_")) return undefined;
        return {
          kind: "read",
          readOnly: false,
          metaTool: true,
          activityLabel: () => t("搜索记忆"),
          transcriptLabel: () => t("搜索记忆"),
        };
    }
  }

  async onBeforeCompact(ctx: MemoryTurnContext, payload: MemoryPreCompactionPayload): Promise<void> {
    if (!this.home) return;
    if (ctx.role === "worker" || ctx.chatType === "subagent" || ctx.chatType === "cron") return;
    if (payload.signal?.aborted) return;

    const cfg = readLoreConfig(this.home);
    if (!cfg.baseUrl || !cfg.apiToken) return;
    const transcript = formatPreCompactTranscript(payload.messagesToCompact, undefined, payload.knownSecrets);
    if (!transcript) return;

    const timeoutSignal = AbortSignal.timeout(2_000);
    const signal = payload.signal ? AbortSignal.any([timeoutSignal, payload.signal]) : timeoutSignal;
    try {
      await (this.fetchImpl ?? fetch)(`${cfg.baseUrl}/api/lifecycle/event?client_type=pi`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${cfg.apiToken}`,
        },
        body: JSON.stringify({
          protocol_version: "lore.lifecycle.v1",
          runtime: { runtime_id: "pi", runtime_family: "pi", plugin_version: LORE_PLUGIN_VERSION },
          event: { name: "session.pre_compact", native_name: "session_before_compact" },
          normalized: {
            session_id: ctx.sessionId,
            reason: payload.reason,
            tokens_before: payload.tokensBefore,
            transcript,
          },
        }),
        redirect: "manual",
        signal,
      });
    } catch {
      // Lore 不支持或网络异常时静默跳过，绝不阻塞压缩
    }
  }

  registerRoutes(app: Hono, ctx: MemoryRouteContext): void {
    const testOpts = this.fetchImpl ? { fetchImpl: this.fetchImpl } : {};

    app.put("/api/memory/lore", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { baseUrl?: unknown; token?: unknown };
      try {
        saveLoreConnection(ctx.home, body);
        await testLoreConnection(ctx.home, {}, testOpts);
        this.skillsCapability.clearCachedPaths(ctx.pi);
      } catch (error) {
        return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
      }
      ctx.releaseSessions();
      return c.json(ctx.getMemoryConfig());
    });

    app.post("/api/memory/lore-test", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { baseUrl?: unknown; token?: unknown };
      return c.json(await testLoreConnection(ctx.home, body, testOpts));
    });

    // 从本机已有的 Lore 配置导入（只读来源文件，Token 不回显）
    app.get("/api/memory/lore/import", (c) => c.json(readLocalLore(localLoreHome(this.env))));

    app.post("/api/memory/lore/import", async (c) => {
      const local = readLocalLoreConnection(localLoreHome(this.env));
      if (!local.view.found || !local.view.baseUrl) return c.json({ error: "未找到可导入的配置。" }, 400);
      try {
        saveLoreConnection(ctx.home, {
          baseUrl: local.view.baseUrl,
          ...(local.token ? { token: local.token } : {}),
        });
        await testLoreConnection(ctx.home, {}, testOpts);
        this.skillsCapability.clearCachedPaths(ctx.pi);
      } catch (error) {
        return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
      }
      ctx.releaseSessions();
      return c.json(ctx.getMemoryConfig());
    });
  }
}

export function createLoreMemoryAdapter(options: LoreMemoryAdapterOptions = {}): LoreMemoryAdapter {
  return new LoreMemoryAdapter(options);
}
