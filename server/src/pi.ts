import {
  createAgentSession,
  createBashTool,
  createExtensionRuntime,
  createToolSearchExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type LoadExtensionsResult,
  type ResourceLoader,
} from "@earendil-works/pi-coding-agent";
import {
  createAssistantMessageEventStream,
  ModelsError,
  type Api,
  type AuthOperationOptions,
  type Context,
  type Credential,
  type CredentialInfo,
  type CredentialStore,
  type Model,
  type OAuthCredential,
  type Provider,
} from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionFactory, Skill, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ClaudeCodeSettings, MemoryProvider } from "../../shared/types.ts";
import { claudeStatus } from "./claude-status.ts";
import type { ThinkingLevel } from "./config.ts";
import { bundledPluginEntry } from "./memory/plugin-entry.ts";
import { memoryRegistry, type MemoryRegistry } from "./memory/registry.ts";
import { stripEmptyToolArgs } from "./tool-args.ts";
import { limitToolCalls } from "./tool-timeout.ts";
import { repeatFailureGuard, type RepeatFailureLog } from "./tool-repeat.ts";
import { retryStalledModel } from "./model-stall.ts";
import { wrapReasoningFallback } from "./reasoning-fallback.ts";
import { isOAuthRefreshError, oauthReloginHint } from "./text.ts";
import {
  SharedPiAuthReader,
  type SharedPiAuthReadOptions,
  type SharedPiAuthSnapshot,
} from "./shared-pi-auth.ts";
import {
  assertNotSymlink,
  assertRegularFileOrMissing,
  checkOAuthAdmission,
  isCommandConfigString,
  readRegularFileBounded,
} from "./oauth-policy.ts";
import { protectedFileTools } from "./write-protection.ts";

export { bundledPluginEntry };

export interface PiHostOptions {
  /** Hob 数据根目录（HOB_HOME）；缺省时按 engineDir 向上两级回退兼容旧测试 */
  home?: string;
  /** Hob 自己的引擎目录（凭据、资源、记忆），通常在 HOB_HOME/system/engine */
  engineDir: string;
  /** 运行时记忆注册表/管理器（默认回退全局只读 memoryRegistry，createRuntime 会注入 runtime.memory） */
  memory?: MemoryRegistry;
  /** 引擎的模型配置（内置服务商的思考档写成 modelOverrides）；缺省 HOB_HOME/engine/models.json */
  modelsPath?: string | null;
  /** 测试注入的假 provider */
  nativeProviders?: Provider[];
  /** 服务商套进引擎（设 Key、注册兼容接口），引擎建好、拿到之前调一次 */
  configure?: (runtime: ModelRuntime) => Promise<void>;
  /** 引擎的重试预算：不给就是三次、间隔 2 秒起；测试把间隔调小，失败用例不用干等 */
  retry?: { maxRetries?: number; baseDelayMs?: number };
  /** 显式开放白名单内的订阅 OAuth 服务商（默认关闭；google-ai-ultra 与 anthropic 永远阻断） */
  allowedSubscriptionOAuth?: ReadonlySet<string>;
}

export interface OpenSessionOptions {
  file: string;
  /** 已经打开的 SessionManager；传入时不再重复读盘打开同一份会话文件。 */
  sessionManager?: SessionManager;
  cwd: string;
  model: string;
  thinking: ThinkingLevel;
  systemPrompt: () => string;
  tools: string[];
  customTools: ToolDefinition<any, any>[];
  writeGuard?: { home: string; roots: () => string[] };
  /** 每次执行 bash 前注入会话级环境（云桌面 CLI 连接信息）。 */
  bashSpawnHook?: (context: { command: string; cwd: string; env: NodeJS.ProcessEnv }) => { command: string; cwd: string; env: NodeJS.ProcessEnv };
  /** 这一轮用哪个记忆提供者：决定加载哪个捆绑插件（off = 两个都不加载） */
  memory?: MemoryProvider;
  /** 只加载工具搜索；插件连接由 Hob 共享。 */
  toolSearch?: boolean;
  /** 任务使用的技能；对话会话不加载。 */
  skills?: Skill[];
  disabledSkills?: string[];
  /** 会话打开时快照好的项目指令文件（通常仅绑定工作目录根的 AGENTS.md） */
  agentsFiles?: Array<{ path: string; content: string }>;
  /** Router 大结果落盘目录；任务不传。 */
  spillDir?: string;
  /** Router 单轮连续做事超过阈值时在工具返回末尾附客观事实；任务不传。 */
  turnProgressFact?: {
    minElapsedMs?: number;
    minCalls?: number;
    repeatMs?: number;
    repeatCalls?: number;
    now?: () => number;
  };
  /** 工具和模型各自的无响应时限；每次调用时读取当前设置。 */
  stall?: { milliseconds: () => number; onRetry: () => void };
}

export interface OpenedSession {
  session: AgentSession;
  manager: SessionManager;
}

/**
 * 兼容接口（GPT、DeepSeek、GLM 走的都是这条）不传「这次调用出错了」，只有 Anthropic 的接口带 is_error，
 * 所以失败要写在文字里，模型才看得出来这回事没办成。
 */
const FAILED_PREFIX = "调用失败：";

/** 读文件的工具：出错就是「文件不存在」这类，模型看得懂，不用再加开头。 */
const PLAIN_FAILURE_TOOLS = new Set(["read", "edit", "write", "save_skill", "review_job"]);

/** 不认识的参数原样报错：静默丢掉会让模型以为做到了（比如把检查脚本写在 create_routine 顶层，建出没有检查的定时任务）。 */
function strictSchema(schema: any): any {
  if (Array.isArray(schema)) return schema.map(strictSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out: any = {};
  for (const [key, value] of Object.entries(schema)) out[key] = key === "properties" ? Object.fromEntries(Object.entries(value as object).map(([k, v]) => [k, strictSchema(v)])) : (value && typeof value === "object" ? strictSchema(value) : value);
  if (out.type === "object" && out.properties && out.additionalProperties === undefined) out.additionalProperties = false;
  return out;
}

/** Hob 自己定义的工具参数一律严格；插件工具（带 namespace）用服务给的 schema，不动。 */
export function strictTools(tools: ToolDefinition<any, any>[]): ToolDefinition<any, any>[] {
  return tools.map((tool) => tool.namespace ? tool : { ...tool, parameters: strictSchema(tool.parameters) });
}

/**
 * 给会话装自定义工具时统一包一层：返回 isError 的，或者直接抛异常的，发给模型的文字前面加「调用失败：」。
 * 抛出去的话引擎自己把异常文字做成错误结果，不经过这里，模型就看不到这回事没办成。
 * 引擎自带工具的报错不动，各工具只写自己的原因。
 */
export function toolFailureText(tools: ToolDefinition<any, any>[]): ToolDefinition<any, any>[] {
  return tools.map((tool) => {
    if (PLAIN_FAILURE_TOOLS.has(tool.name)) return tool;
    return {
      ...tool,
      execute: async (...args: Parameters<typeof tool.execute>) => {
        let result: Awaited<ReturnType<typeof tool.execute>>;
        try {
          result = await tool.execute(...args);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return { content: [{ type: "text" as const, text: `${FAILED_PREFIX}${message}` }], details: undefined, isError: true };
        }
        if (!result.isError) return result;
        let marked = false;
        const content = result.content.map((block) => {
          if (marked || block.type !== "text") return block;
          marked = true;
          return { ...block, text: `${FAILED_PREFIX}${block.text}` };
        });
        return { ...result, content };
      },
    };
  });
}

/**
 * pi 的 AgentSession 在构建时就把系统提示词算进缓存，之后 ResourceLoader 现读 store 也用不上，
 * 所以要每轮开始前调一次：重设一遍当前工具集会让它按 loader 重算提示词，下一轮生效。
 */
export function refreshSystemPrompt(session: AgentSession, tools = session.getActiveToolNames()): void {
  session.setActiveToolsByName(tools);
}

const requireFromHere = createRequire(import.meta.url);

function emptyLoader(systemPrompt: () => string, agentsFiles: Array<{ path: string; content: string }> = []): ResourceLoader {
  const frozenAgents = agentsFiles.map((file) => ({ ...file }));
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: frozenAgents }),
    // 每轮现读 store：换了规矩/记忆下一轮就生效
    getSystemPrompt: () => systemPrompt(),
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
}

const DEFAULT_TURN_FACT_MIN_ELAPSED_MS = 90_000;
const DEFAULT_TURN_FACT_MIN_CALLS = 4;
const DEFAULT_TURN_FACT_REPEAT_MS = 90_000;
const DEFAULT_TURN_FACT_REPEAT_CALLS = 4;

const TURN_DISPATCH_TOOLS = new Set([
  "start_job", "reply_job", "message_assistant", "message_group", "open_topic", "hand_back", "report_back",
]);
const TURN_META_TOOLS = new Set([
  ...TURN_DISPATCH_TOOLS,
  "stop_job", "check_job", "ask_user", "send_file", "show_page", "react", "login",
  "fill_new_password", "close_topic", "update_todos", "set_rule", "remove_rule", "create_routine",
  "update_routine", "delete_routine", "show_webhook", "create_webhook", "update_webhook", "delete_webhook", "save_skill", "delete_skill", "review_job", "show_assistant",
  "show_group", "create_assistant", "update_assistant", "create_group", "update_group", "manage_topic",
  "set_avatar", "overview", "search_plugins", "tool_search", "show_settings", "update_settings", "request_secret",
]);

function formatTurnElapsed(ms: number): string {
  const totalSec = Math.max(1, Math.round(ms / 1000));
  if (totalSec >= 180) return `${Math.floor(totalSec / 60)} 分钟`;
  if (totalSec >= 60) {
    const minutes = Math.floor(totalSec / 60);
    const seconds = totalSec % 60;
    return seconds > 0 ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分钟`;
  }
  return `${totalSec} 秒`;
}

function isTurnMetaTool(name: string, memory: MemoryRegistry = memoryRegistry): boolean {
  return TURN_META_TOOLS.has(name) || memory.isTurnMetaTool(name);
}

function turnProgressFactExtension(
  config: NonNullable<OpenSessionOptions["turnProgressFact"]>,
  memory: MemoryRegistry = memoryRegistry,
): ExtensionFactory {
  const minElapsedMs = config.minElapsedMs ?? DEFAULT_TURN_FACT_MIN_ELAPSED_MS;
  const minCalls = config.minCalls ?? DEFAULT_TURN_FACT_MIN_CALLS;
  const repeatMs = config.repeatMs ?? DEFAULT_TURN_FACT_REPEAT_MS;
  const repeatCalls = config.repeatCalls ?? DEFAULT_TURN_FACT_REPEAT_CALLS;
  const now = config.now ?? Date.now;
  return (pi) => {
    let turnStart = 0;
    let workCalls = 0;
    let factShown = false;
    let lastFactCalls = 0;
    let lastFactElapsedMs = 0;
    const reset = () => {
      turnStart = now();
      workCalls = 0;
      factShown = false;
      lastFactCalls = 0;
      lastFactElapsedMs = 0;
    };
    pi.on("agent_start", async () => {
      reset();
    });
    pi.on("tool_result", async (event) => {
      if (TURN_DISPATCH_TOOLS.has(event.toolName) && !event.isError) {
        reset();
        return;
      }
      if (isTurnMetaTool(event.toolName, memory)) return;
      const current = now();
      if (!turnStart) turnStart = current;
      workCalls += 1;
      const elapsedMs = Math.max(0, current - turnStart);
      if (elapsedMs < minElapsedMs && workCalls < minCalls) return;
      const shouldRepeat = !factShown
        || (workCalls - lastFactCalls >= repeatCalls)
        || (elapsedMs - lastFactElapsedMs >= repeatMs);
      if (!shouldRepeat) return;
      factShown = true;
      lastFactCalls = workCalls;
      lastFactElapsedMs = elapsedMs;
      const fact = `（这一轮你已经自己连续执行了 ${workCalls} 次操作、耗时 ${formatTurnElapsed(elapsedMs)}，用户这段时间还没收到你的回复。）`;
      const content = [...event.content];
      let appended = false;
      for (let i = content.length - 1; i >= 0; i--) {
        const block = content[i];
        if (block.type === "text") {
          content[i] = { ...block, text: `${block.text.trimEnd()}\n\n${fact}` };
          appended = true;
          break;
        }
      }
      if (!appended) content.push({ type: "text" as const, text: fact });
      return { content };
    });
  };
}

const MAX_AUTH_BYTES = 256 * 1024;

/**
 * Hob 引擎凭据存储：
 * - 共享引用模式（authSource: "local-pi"）：只读透传用户本机 HOB_LOCAL_PI_DIR/auth.json 同 id 条目，
 *   绝不复制到 Hob 数据目录、绝不写回本机文件、绝不主动刷新（刷新由本机 pi 统一完成并自动感知）；
 * - 复制模式（受 oauth-policy 准入约束）：使用 Hob 独立 auth.json（0700 私有目录 + 0600 独占随机临时文件原子写 +
 *   符号链接/非普通文件/损坏防护 + 进程内串行互斥），支持准入 OAuth 自动 refresh 写回。
 */
export class EngineAuthStore implements CredentialStore {
  private chain: Promise<void> = Promise.resolve();
  private closing = false;
  private readonly sharedProviders = new Set<string>();
  readonly sharedReader: SharedPiAuthReader;

  constructor(
    readonly authPath: string,
    private readonly isOAuthAllowed: (providerId: string) => boolean = (providerId) =>
      checkOAuthAdmission(providerId, { mode: "copy" }).allowed,
    sharedReader?: SharedPiAuthReader,
  ) {
    this.sharedReader = sharedReader ?? new SharedPiAuthReader({ forbiddenDir: dirname(authPath) });
  }

  setSharedProviders(providerIds: Iterable<string>): void {
    this.sharedProviders.clear();
    for (const id of providerIds) this.sharedProviders.add(id);
  }

  isSharedProvider(providerId: string): boolean {
    return this.sharedProviders.has(providerId);
  }

  private ensurePrivateDir(): string {
    const dir = dirname(this.authPath);
    assertNotSymlink(dir, "引擎目录");
    try {
      const st = lstatSync(dir);
      if (!st.isDirectory()) {
        throw new Error("引擎目录不是文件夹，已拒绝写入凭据。");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      } else {
        throw error;
      }
    }
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Windows 等不支持 POSIX 权限的平台忽略
    }
    return dir;
  }

  private readAllSync(): Record<string, Credential> {
    assertNotSymlink(dirname(this.authPath), "引擎目录");
    const result = readRegularFileBounded(this.authPath, MAX_AUTH_BYTES);
    if (result.status === "missing") return {};
    if (result.status === "error") {
      throw new Error("凭据存储文件（auth.json）不可安全读取，已中止操作。");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.content.replace(/^\uFEFF/, ""));
    } catch {
      throw new Error("凭据存储文件（auth.json）已损坏，已中止操作以防止覆盖现有凭据。");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("凭据存储文件（auth.json）格式无效，已中止操作以防止覆盖现有凭据。");
    }
    return parsed as Record<string, Credential>;
  }

  private writeAllSync(data: Record<string, Credential>): void {
    const dir = this.ensurePrivateDir();
    assertRegularFileOrMissing(this.authPath, "引擎凭据文件（auth.json）");
    const tmp = join(dir, `.auth.${randomBytes(16).toString("hex")}.tmp`);
    const payload = Buffer.from(`${JSON.stringify(data, null, 2)}\n`, "utf8");
    const flags =
      constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
    let fd: number | undefined;
    try {
      fd = openSync(tmp, flags, 0o600);
      let written = 0;
      while (written < payload.length) {
        written += writeSync(fd, payload, written, payload.length - written);
      }
      try {
        fchmodSync(fd, 0o600);
      } catch {
        // ignore on non-POSIX filesystems
      }
      try {
        fsyncSync(fd);
      } catch {
        // ignore fsync failure on virtual fs
      }
      closeSync(fd);
      fd = undefined;
      renameSync(tmp, this.authPath);
      try {
        chmodSync(this.authPath, 0o600);
      } catch {
        // ignore on non-POSIX filesystems
      }
    } catch (error) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
      try {
        unlinkSync(tmp);
      } catch {
        // 清理临时文件失败可忽略
      }
      throw error;
    }
  }

  private enqueue<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.closing) {
      return Promise.reject(new Error("服务正在关闭，已停止写入凭据。"));
    }
    signal?.throwIfAborted();
    const prev = this.chain;
    const op = (async () => {
      await prev.catch(() => {});
      if (this.closing) throw new Error("服务正在关闭，已停止写入凭据。");
      signal?.throwIfAborted();
      return fn();
    })();
    this.chain = op.then(() => undefined, () => undefined);
    return op;
  }

  private isCredentialUsable(providerId: string, cred: Credential | undefined): cred is Credential {
    if (!cred || typeof cred !== "object") return false;
    if (cred.type === "oauth") return this.isOAuthAllowed(providerId);
    if (cred.type === "api_key") {
      return typeof cred.key === "string" && cred.key.trim() !== "" && !isCommandConfigString(cred.key);
    }
    return false;
  }

  /** 校验 auth.json 当前是否可读且未损坏（批量导入预检使用）。 */
  async verifyReadable(): Promise<void> {
    await this.chain.catch(() => {});
    this.readAllSync();
  }

  /** 停止接收新写入并等待所有进行中的持久化写盘完成。 */
  async beginShutdownAndDrain(): Promise<void> {
    this.closing = true;
    await this.chain.catch(() => {});
  }

  /** 等待当前已入队的写入完成（不关闭后续写入）。 */
  async drain(): Promise<void> {
    await this.chain.catch(() => {});
  }

  /** 原始读取（不做准入过滤，仅供受控回滚快照使用）。 */
  async readRaw(providerId: string): Promise<Credential | undefined> {
    await this.chain.catch(() => {});
    const cred = this.readAllSync()[providerId];
    return cred ? structuredClone(cred) : undefined;
  }

  /** 仅在当前存储仍等于预期写入值时回滚到 previous，避免覆盖并发轮换出的新 OAuth 令牌。 */
  async restoreIfUnchanged(
    providerId: string,
    expectedCurrent: Credential | undefined,
    previous: Credential | undefined,
  ): Promise<boolean> {
    return this.enqueue(async () => {
      const all = this.readAllSync();
      const actual = all[providerId];
      if (JSON.stringify(actual) !== JSON.stringify(expectedCurrent)) {
        return false;
      }
      if (previous === undefined) {
        if (!(providerId in all)) return true;
        delete all[providerId];
      } else {
        all[providerId] = structuredClone(previous);
      }
      this.writeAllSync(all);
      return true;
    });
  }

  async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    if (this.sharedProviders.has(providerId)) {
      return this.sharedReader.readOAuthCredential(providerId, { signal: options?.signal });
    }
    await this.chain.catch(() => {});
    options?.signal?.throwIfAborted();
    const cred = this.readAllSync()[providerId];
    if (!this.isCredentialUsable(providerId, cred)) return undefined;
    return structuredClone(cred);
  }

  async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    options?.signal?.throwIfAborted();
    await this.chain.catch(() => {});
    options?.signal?.throwIfAborted();
    const entries = new Map<string, CredentialInfo>();
    for (const [providerId, cred] of Object.entries(this.readAllSync())) {
      if (this.sharedProviders.has(providerId)) continue;
      if (this.isCredentialUsable(providerId, cred)) {
        entries.set(providerId, { providerId, type: cred.type });
      }
    }
    if (this.sharedProviders.size > 0) {
      const snapshot = await this.sharedReader.readAll({ signal: options?.signal });
      for (const providerId of this.sharedProviders) {
        if (snapshot.credentials[providerId]) {
          entries.set(providerId, { providerId, type: "oauth" });
        }
      }
    }
    return [...entries.values()];
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    if (this.sharedProviders.has(providerId)) {
      options?.signal?.throwIfAborted();
      // 共享引用模式：绝不主动调用 refresh 消耗一次性 refresh_token，也绝不写回本机 pi auth.json。
      // 严格重读本机 auth.json：若本机 pi 已刷新或仍在有效期内（含 5 分钟预刷新窗口）则直接复用；
      // 若确实已过期则给出明确的共享模式过期错误，交由本机 pi 统一刷新。
      const fresh = await this.sharedReader.readOAuthCredential(providerId, {
        signal: options?.signal,
        strict: true,
      });
      if (!fresh) return undefined;
      if (fresh.expires > Date.now()) {
        return structuredClone(fresh);
      }
      throw new ModelsError("oauth", `OAuth refresh failed for ${providerId}: shared local pi credential is expired`);
    }
    return this.enqueue(async () => {
      const all = this.readAllSync();
      const rawCurrent = all[providerId];
      const current = this.isCredentialUsable(providerId, rawCurrent) ? structuredClone(rawCurrent) : undefined;
      const next = await fn(current);
      if (next === undefined) return current;
      if (next.type === "oauth" && !this.isOAuthAllowed(providerId)) {
        throw new Error(`服务商「${providerId}」的 OAuth 凭据未在允许名单内，已拒绝写入。`);
      }
      if (next.type === "api_key" && isCommandConfigString(next.key)) {
        throw new Error("不支持命令型 API Key 配置。");
      }
      const cloned = structuredClone(next);
      all[providerId] = cloned;
      this.writeAllSync(all);
      return structuredClone(cloned);
    }, options?.signal);
  }

  async delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    await this.enqueue(async () => {
      const result = readRegularFileBounded(this.authPath, MAX_AUTH_BYTES);
      if (result.status === "missing") return;
      const all = this.readAllSync();
      if (!(providerId in all)) return;
      delete all[providerId];
      this.writeAllSync(all);
    }, options?.signal);
  }
}

/**
 * pi SDK 的宿主：模型运行时 + 会话工厂。不发现用户扩展、技能、AGENTS.md；
 * 扩展只有按记忆提供者挑出来的那一个捆绑插件。
 */
export class PiHost {
  /** Hob 数据根目录（HOB_HOME） */
  home: string;
  /** Hob 自己的引擎目录：凭据和资源都在 HOB_HOME 里，不碰任何别的工具。 */
  readonly engineDir: string;
  /** 运行时记忆注册表/管理器（与 runtime.memory 共用同一实例） */
  memory: MemoryRegistry;
  /** 引擎的模型配置：只读 Hob 自己写的那份（内置服务商的思考档），不读别的工具的 models.json。 */
  readonly modelsPath: string;
  /** 引擎的凭据文件（0600）：保存导入的 OAuth 凭据，与本机 pi 隔离。 */
  readonly authPath: string;
  /** 服务商套进引擎（设 Key、注册兼容接口）；引擎建好、返回之前调一次。 */
  configure?: (runtime: ModelRuntime) => Promise<void>;
  /** OAuth 刷新失败时的回调（通知 ProviderService 记录状态以便界面提示重新登录）。 */
  onOAuthRefreshFailure?: (providerId: string, message: string) => void;
  /** OAuth 调用成功时的回调（清除此前记录的刷新失败状态）。 */
  onOAuthRefreshSuccess?: (providerId: string) => void;
  private readonly authStore: EngineAuthStore;
  private runtimePromise?: Promise<ModelRuntime>;
  private claudeFactory?: ExtensionFactory;
  /** 外部记忆插件在 resources_discover 中注册的技能目录（按能力源标签分组）。 */
  private readonly externalSkills = new Map<string, string[]>();

  getExternalSkillPaths(tag: string): string[] {
    return this.externalSkills.get(tag) ?? [];
  }

  setExternalSkillPaths(tag: string, paths: string[]): void {
    this.externalSkills.set(tag, paths);
  }

  clearExternalSkillPaths(tag: string): void {
    this.externalSkills.delete(tag);
  }

  /** 兼容历史访问：读写外部技能目录。 */
  get loreSkillPaths(): string[] {
    return this.getExternalSkillPaths("lore");
  }

  set loreSkillPaths(paths: string[]) {
    this.setExternalSkillPaths("lore", paths);
  }

  constructor(private readonly options: PiHostOptions) {
    this.engineDir = options.engineDir;
    this.home = options.home ?? dirname(dirname(options.engineDir));
    this.memory = options.memory ?? memoryRegistry;
    this.modelsPath = options.modelsPath ?? join(this.engineDir, "models.json");
    this.authPath = join(this.engineDir, "auth.json");
    this.authStore = new EngineAuthStore(
      this.authPath,
      (providerId) =>
        checkOAuthAdmission(providerId, { mode: "copy", allowedSubscriptionOAuth: options.allowedSubscriptionOAuth }).allowed,
      new SharedPiAuthReader({ forbiddenDir: this.engineDir }),
    );
    this.configure = options.configure;
  }

  get allowedSubscriptionOAuth(): ReadonlySet<string> | undefined {
    return this.options.allowedSubscriptionOAuth;
  }

  /** 同步使用共享引用本机 pi auth.json 的服务商 id 列表。 */
  setSharedAuthProviders(providerIds: Iterable<string>): void {
    this.authStore.setSharedProviders(providerIds);
  }

  /** 判断某个服务商当前是否登记为共享引用本机 pi auth.json。 */
  isSharedAuthProvider(providerId: string): boolean {
    return this.authStore.isSharedProvider(providerId);
  }

  /** 当前指向的本机 pi auth.json 路径（HOB_LOCAL_PI_DIR/auth.json）。 */
  sharedAuthPath(): string {
    return this.authStore.sharedReader.authPath();
  }

  /** 本机 pi auth.json 的轻量变更指纹（模型目录缓存失效用）。 */
  sharedAuthFingerprint(): string {
    return this.authStore.sharedReader.fingerprint();
  }

  /** 原子读取本机 pi auth.json 快照（含缺失/不可读/安全校验状态；只读不落盘）。 */
  async readSharedAuthSnapshot(options?: SharedPiAuthReadOptions): Promise<SharedPiAuthSnapshot> {
    return this.authStore.sharedReader.readAll(options);
  }

  /** 直接原子读取本机 pi auth.json 中某个服务商的 OAuth 凭据（只读，不落盘）。 */
  async readSharedCredential(providerId: string, options?: SharedPiAuthReadOptions): Promise<OAuthCredential | undefined> {
    return this.authStore.sharedReader.readOAuthCredential(providerId, options);
  }

  /** 校验引擎 auth.json 可安全读取（用于导入预检）。 */
  async verifyAuthStoreReadable(): Promise<void> {
    await this.authStore.verifyReadable();
  }

  /** 读取 Hob 引擎 auth.json 中保存的凭据（不存在时不主动建文件；未准入 OAuth 不返回）。 */
  async readStoredCredential(providerId: string): Promise<Credential | undefined> {
    return this.authStore.read(providerId);
  }

  /** 读取 Hob 引擎 auth.json 中的原始条目（仅供事务回滚快照使用）。 */
  async readRawStoredCredential(providerId: string): Promise<Credential | undefined> {
    return this.authStore.readRaw(providerId);
  }

  /** 仅在未被并发轮换覆盖时恢复某个服务商的 auth.json 条目。 */
  async restoreStoredCredentialIfUnchanged(
    providerId: string,
    expectedCurrent: Credential | undefined,
    previous: Credential | undefined,
  ): Promise<boolean> {
    return this.authStore.restoreIfUnchanged(providerId, expectedCurrent, previous);
  }

  /** 将 OAuth 凭据原样写入 Hob 引擎 auth.json（原子写入并强制 0600 权限）。 */
  async writeOAuthCredential(providerId: string, credential: OAuthCredential): Promise<void> {
    await this.authStore.modify(providerId, async () => structuredClone(credential));
  }

  /** 删除 Hob 引擎 auth.json 中某个服务商的凭据。 */
  async deleteStoredCredential(providerId: string): Promise<void> {
    await this.authStore.delete(providerId);
  }

  /** 停止接收新凭据写入并等待所有进行中的 OAuth 刷新与持久化写盘完成，避免退出时丢失轮换后的 refresh token。 */
  async settleCredentialWrites(): Promise<void> {
    const runtime = this.runtimePromise ? await this.runtimePromise.catch(() => undefined) : undefined;
    await runtime?.settleCredentialWrites();
    await this.authStore.beginShutdownAndDrain();
  }

  private wrapOAuthRefreshObserver(
    runtime: ModelRuntime,
    nextStreamSimple: ModelRuntime["streamSimple"],
  ): ModelRuntime["streamSimple"] {
    return (model: Model<Api>, context: Context, options?: Parameters<ModelRuntime["streamSimple"]>[2]) => {
      const isShared = this.isSharedAuthProvider(model.provider);
      if (!runtime.isUsingOAuth(model.provider) && !isShared) {
        return nextStreamSimple(model, context, options);
      }
      const mode = isShared ? "shared" : "copy";
      const inner = nextStreamSimple(model, context, options);
      const output = createAssistantMessageEventStream();
      void (async () => {
        try {
          for await (const event of inner) {
            if (event.type === "error" && event.reason === "error" && isOAuthRefreshError(event.error.errorMessage)) {
              const hint = oauthReloginHint(model.provider, mode);
              this.onOAuthRefreshFailure?.(model.provider, hint);
              const patched = { ...event.error, errorMessage: hint };
              output.push({ ...event, error: patched });
              output.end(patched);
              return;
            }
            if (event.type === "done") {
              this.onOAuthRefreshSuccess?.(model.provider);
            }
            output.push(event);
          }
          const result = await inner.result();
          if (result.stopReason === "error" && isOAuthRefreshError(result.errorMessage)) {
            const hint = oauthReloginHint(model.provider, mode);
            this.onOAuthRefreshFailure?.(model.provider, hint);
            output.end({ ...result, errorMessage: hint });
            return;
          }
          if (result.stopReason !== "error" && result.stopReason !== "aborted") {
            this.onOAuthRefreshSuccess?.(model.provider);
          }
          output.end(result);
        } catch (error) {
          const raw = error instanceof Error ? error.message : String(error);
          const isOAuthErr = isOAuthRefreshError(raw);
          const message = isOAuthErr ? oauthReloginHint(model.provider, mode) : raw;
          if (isOAuthErr) this.onOAuthRefreshFailure?.(model.provider, message);
          const failed = {
            role: "assistant" as const,
            content: [],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: (options?.signal?.aborted ? "aborted" : "error") as "error" | "aborted",
            errorMessage: message,
            timestamp: Date.now(),
          };
          output.push({ type: "error", reason: failed.stopReason as "error" | "aborted", error: failed });
          output.end(failed);
        }
      })();
      return output;
    };
  }

  runtime(): Promise<ModelRuntime> {
    this.runtimePromise ??= (async () => {
      assertNotSymlink(this.engineDir, "引擎目录");
      mkdirSync(this.engineDir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(this.engineDir, 0o700);
      } catch {
        // ignore on non-POSIX filesystems
      }
      const runtime = await ModelRuntime.create({
        credentials: this.authStore,
        modelsPath: this.modelsPath,
        allowModelNetwork: false,
      });
      // 串行化所有 runtime.refresh()（含 registerProvider/unregisterProvider 内部触发的后台刷新），
      // 防止并发重读 models.json / rebuildProviders 造成 modelOverrides 短暂回滚，并默认显式禁用后台目录联网。
      let refreshChain: Promise<void> = Promise.resolve();
      const baseRefresh = runtime.refresh.bind(runtime);
      runtime.refresh = ((refreshOptions = {}) => {
        const safeOptions = {
          ...refreshOptions,
          allowNetwork: refreshOptions.allowNetwork ?? false,
        };
        const prev = refreshChain;
        const run = prev.catch(() => undefined).then(() => baseRefresh(safeOptions));
        refreshChain = run.then(() => undefined, () => undefined);
        return run;
      }) as ModelRuntime["refresh"];
      for (const provider of this.options.nativeProviders ?? []) runtime.registerNativeProvider(provider);
      await this.configure?.(runtime);
      const baseStreamSimple = runtime.streamSimple.bind(runtime);
      runtime.streamSimple = this.wrapOAuthRefreshObserver(runtime, wrapReasoningFallback(baseStreamSimple));
      return runtime;
    })();
    return this.runtimePromise;
  }

  /** 会话尚未打开时先注册桥的模型目录，之后会话复用同一扩展模块。 */
  async configureClaude(runtime: ModelRuntime, home: string, config: ClaudeCodeSettings | undefined): Promise<void> {
    const status = config?.enabled ? await claudeStatus(home, config.executable || undefined) : undefined;
    if (!config?.enabled || !status?.found || !status.loggedIn || !status.executable) {
      this.claudeFactory = undefined;
      if (runtime.getRegisteredProviderConfig("claude-bridge") || runtime.getRegisteredNativeProvider("claude-bridge")) {
        runtime.unregisterProvider("claude-bridge");
      }
      return;
    }
    mkdirSync(this.engineDir, { recursive: true });
    writeFileSync(join(this.engineDir, "claude-bridge.json"), JSON.stringify({
      provider: { plan: config.plan, strictMcpConfig: true, autoMemoryEnabled: false, pathToClaudeCodeExecutable: status.executable },
      askClaude: { enabled: false },
    }, null, 2) + "\n", { mode: 0o600 });
    const path = new URL("../../vendor/claude-bridge/src/index.ts", import.meta.url).href;
    const factory = (await import(path)).default as ExtensionFactory;
    const loader = new DefaultResourceLoader({
      cwd: home, agentDir: this.engineDir, settingsManager: SettingsManager.inMemory(),
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [factory],
    });
    await loader.reload();
    const loaded = loader.getExtensions();
    if (loaded.errors.length) throw new Error(`Claude Code 扩展加载失败：${loaded.errors[0].error}`);
    const registration = loaded.runtime.pendingProviderRegistrations.find((entry) => entry.name === "claude-bridge");
    if (!registration) throw new Error("Claude Code 扩展未注册模型。");
    runtime.registerProvider(registration.name, registration.config);
    this.claudeFactory = factory;
  }

  /** 通用外部技能发现入口：委托给具备 skillsCapability 的记忆提供者。 */
  async discoverExternalSkills(provider: MemoryProvider): Promise<string[]> {
    const capability = this.memory.activeSkillsCapability(provider);
    if (!capability) return [];
    return capability.discoverPaths(this);
  }

  /** 兼容既有测试与调用方：委托记忆提供者发现外部技能目录。 */
  async discoverLoreSkills(): Promise<void> {
    await this.discoverExternalSkills("lore");
  }

  async model(ref: string): Promise<Model<any>> {
    const runtime = await this.runtime();
    const slash = ref.indexOf("/");
    const provider = slash === -1 ? "" : ref.slice(0, slash);
    const id = slash === -1 ? ref : ref.slice(slash + 1);
    const model = provider ? runtime.getModel(provider, id) : undefined;
    if (!model) throw new Error(`无法使用模型 ${ref}：该模型的服务商已删除或未配置 Key。`);
    return model;
  }

  /**
   * 同一模型在常规对话触发阈值自动压缩失败后，不再每轮重复白试；换模型或压缩成功后再恢复。
   */
  private compactionThresholdGuardExtension(): ExtensionFactory {
    let failedThresholdModel: string | undefined;
    const modelKey = (model: Model<any> | undefined) => (model ? `${model.provider}/${model.id}` : "");
    return (pi) => {
      pi.on("session_before_compact", async (event, ctx) => {
        if (event.reason === "threshold" && failedThresholdModel && failedThresholdModel === modelKey(ctx.model)) {
          return { cancel: true };
        }
      });
      pi.on("session_compact_failed", async (event, ctx) => {
        if (event.reason === "threshold" && !event.aborted) {
          failedThresholdModel = modelKey(ctx.model);
        }
      });
      pi.on("session_compact", async () => {
        failedThresholdModel = undefined;
      });
    };
  }

  /**
   * 会话用的资源：只加载当前记忆提供者的那个捆绑插件。
   * 别的工具装的扩展、技能、提示词、主题一份都不加载（`noExtensions` 只放我们给的路径）。
   */
  private async resourceLoader(
    options: OpenSessionOptions,
    settingsManager: SettingsManager,
  ): Promise<ResourceLoader> {
    const provider = options.memory ?? "off";
    const adapter = this.memory.get(provider);
    const home = this.home;
    const extSpec = adapter?.getExtensionSpec?.(home);
    const skillsCap = adapter?.skillsCapability;
    if (extSpec?.env) {
      for (const [key, value] of Object.entries(extSpec.env)) process.env[key] = value;
    }
    const base = new DefaultResourceLoader({
      cwd: options.cwd,
      agentDir: this.engineDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalExtensionPaths: extSpec ? [extSpec.path] : [],
      // 按需工具通过 tool_search 加载，连接由 Hob 的插件宿主管理。
      extensionFactories: [
        ...(this.claudeFactory ? [this.claudeFactory] : []),
        ...(options.toolSearch ? [createToolSearchExtension()] : []),
        ...(options.spillDir ? [((pi) => {
          const SPILL_EXEMPT_TOOLS = new Set(["read", "show_assistant", "show_webhook", "create_webhook", "update_webhook"]);
          pi.on("tool_result", async (event) => {
            if (SPILL_EXEMPT_TOOLS.has(event.toolName)) return;
            const full = event.content.filter((block) => block.type === "text").map((block) => block.text).join("");
            if (full.length <= 4000) return;
            const dir = resolve(options.spillDir!);
            const file = join(dir, `${event.toolCallId.replace(/[^a-zA-Z0-9_-]/g, "") || "tool"}.txt`);
            try {
              mkdirSync(dir, { recursive: true });
              writeFileSync(file, full);
            } catch (error) {
              console.error(`工具结果落盘失败：${file}`, error);
              return;
            }
            let first = true;
            const content = event.content.flatMap<(typeof event.content)[number]>((block) => {
              if (block.type !== "text") return [block];
              if (!first) return [];
              first = false;
              return [{ type: "text" as const, text: `${full.slice(0, 4000)}\n\n（共 ${full.length} 字，这里是前 4,000 字；全文：${file}）` }];
            });
            return { content };
          });
        }) satisfies ExtensionFactory] : []),
        ...(options.turnProgressFact ? [turnProgressFactExtension(options.turnProgressFact, this.memory)] : []),
        this.compactionThresholdGuardExtension(),
      ],
      extensionsOverride: (result) => this.memory.filterExtensions(result, provider, home),
    });
    await base.reload();
    // 系统提示词仍由我们每轮现读（DefaultResourceLoader 的提示词只在 reload 时算一次）
    return {
      ...emptyLoader(options.systemPrompt, options.agentsFiles),
      getExtensions: () => base.getExtensions(),
      getSkills: () => {
        if (!options.skills) return { skills: [], diagnostics: [] };
        const discovered = base.getSkills();
        const assistant = options.skills.filter((skill) => skill.sourceInfo.source === "assistant");
        const own = options.skills.filter((skill) => skill.sourceInfo.source === "hob");
        const common = options.skills.filter((skill) => skill.sourceInfo.source !== "assistant" && skill.sourceInfo.source !== "hob");
        const seen = new Set<string>();
        const skills = [...assistant, ...own, ...discovered.skills, ...common].filter((skill) => {
          if (skillsCap && discovered.skills.includes(skill) && options.disabledSkills?.includes(`${skillsCap.sourceTag}:${skill.name}`)) return false;
          if (seen.has(skill.name)) return false;
          seen.add(skill.name);
          return true;
        });
        return { skills, diagnostics: discovered.diagnostics };
      },
      extendResources: (paths) => {
        if (!skillsCap) return;
        this.setExternalSkillPaths(skillsCap.sourceTag, (paths.skillPaths ?? []).map((entry) => entry.path));
        base.extendResources({ skillPaths: paths.skillPaths });
      },
    };
  }

  async open(options: OpenSessionOptions): Promise<OpenedSession> {
    mkdirSync(dirname(options.file), { recursive: true });
    const model = await this.model(options.model);
    const manager = options.sessionManager ?? SessionManager.open(options.file, dirname(options.file), options.cwd);
    const settingsManager = SettingsManager.inMemory({ cacheWarming: "streaming", compaction: { enabled: true }, retry: { enabled: true, ...(this.options.retry ?? {}) } });
    const resourceLoader = await this.resourceLoader(options, settingsManager);
    const provider = options.memory ?? "off";
    const adapter = this.memory.get(provider);
    const extSpec = adapter?.getExtensionSpec?.(this.home);
    const memoryTools = this.memory.allowedToolPatterns(provider);
    const customTools = [
      ...(options.bashSpawnHook ? [createBashTool(options.cwd, { spawnHook: options.bashSpawnHook })] : []),
      ...(options.writeGuard ? protectedFileTools(options.cwd, options.writeGuard.home, options.writeGuard.roots) : []),
      ...strictTools(options.customTools ?? []),
    ];
    // 本轮里每个失败调用的记录（工具名 + 清理后的参数）；新的一轮从零计
    const repeatFailures: RepeatFailureLog = new Map();
    const { session } = await createAgentSession({
      cwd: options.cwd,
      agentDir: this.engineDir,
      model,
      thinkingLevel: options.thinking,
      modelRuntime: await this.runtime(),
      resourceLoader,
      sessionManager: manager,
      settingsManager,
      tools: [...options.tools, ...memoryTools],
      customTools: toolFailureText(customTools),
    });
    session.subscribe((event) => {
      if (event.type === "agent_start") repeatFailures.clear();
    });
    const stall = options.stall;
    const agentState = session.agent.state;
    const descriptor = Object.getOwnPropertyDescriptor(agentState, "tools")!;
    Object.defineProperty(agentState, "tools", {
      ...descriptor,
      set(tools) {
        const cleaned = stripEmptyToolArgs(tools);
        const limited = stall ? limitToolCalls(cleaned, stall.milliseconds) : cleaned;
        descriptor.set!.call(agentState, repeatFailureGuard(limited, repeatFailures));
      },
    });
    agentState.tools = agentState.tools;
    const originalStream = session.agent.streamFunction;
    const retryStream = options.stall ? retryStalledModel(originalStream, options.stall.milliseconds, options.stall.onRetry) : originalStream;
    session.agent.streamFunction = (reqModel, context, request) => {
      if (request?.sessionId === session.agent.sessionId) {
        return retryStream(reqModel, context, request);
      }
      // 压缩与分支摘要不沿用会话的思考档，避免思考占用模型输出上限导致摘要写不完。
      const cleanRequest = session.isCompacting && request?.reasoning !== undefined
        ? { ...request, reasoning: undefined }
        : request;
      return originalStream(reqModel, context, cleanRequest);
    };
    // 保留 SDK 对运行时鉴权的标记：压缩摘要不应预解析凭据再传回同一运行时。
    // 1.5.2–1.10.0 的公开入口仍未导出这个标记函数，只能使用固定版本的内部文件。
    const sdkPackage = requireFromHere.resolve.paths("@earendil-works/pi-coding-agent")?.map(path => join(path, "@earendil-works/pi-coding-agent/package.json")).find(existsSync);
    if (!sdkPackage) throw new Error("找不到引擎包。");
    const { markRuntimeStreamFunction } = await import(pathToFileURL(join(dirname(sdkPackage), "dist/core/agent-session.js")).href);
    markRuntimeStreamFunction(session.agent.streamFunction, await this.runtime());
    // resources_discover 由 bindExtensions 触发；需要扩展绑定的记忆插件与按需工具走统一入口
    if (extSpec?.bindExtensions) {
      adapter?.skillsCapability?.clearCachedPaths(this);
      await session.bindExtensions({ mode: "print" });
    } else if (options.toolSearch || this.claudeFactory) {
      await session.bindExtensions({ mode: "print" });
    }
    // SDK 的 tools 同时决定注册白名单和初始激活集；deferred 工具要留在注册表里，
    // 但不能随白名单直接声明。搜索后 pi 仍允许按原名激活这些普通工具。
    const deferred = new Set((options.customTools ?? []).filter(tool => tool.exposure === "deferred").map(tool => tool.name));
    if (deferred.size) session.setActiveToolsByName(session.getActiveToolNames().filter(name => !deferred.has(name)));
    return { session, manager };
  }
}
