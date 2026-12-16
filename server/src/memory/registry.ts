// 记忆注册表（MemoryRegistry）与运行时管理器（MemoryManager）：
// 统一管理所有 MemoryProviderAdapter（off / local / kioku / lore 及未来扩展），
// 作为环境清洗、配置校验、插件互斥、工具分类、提示词、路由注册与会话生命周期的唯一入口。
import type { LoadExtensionsResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Hono } from "hono";
import type { Locale } from "../../../shared/i18n.ts";
import type { MemoryConfig, MemoryProvider } from "../../../shared/types.ts";
import { createKiokuMemoryAdapter } from "./providers/kioku.ts";
import { createLocalMemoryAdapter } from "./providers/local.ts";
import { createLoreMemoryAdapter, LORE_PLUGIN_VERSION } from "./providers/lore.ts";
import { createOffMemoryAdapter } from "./providers/off.ts";
import type {
  MemoryBootPayload,
  MemoryPreCompactionPayload,
  MemoryProviderAdapter,
  MemoryRouteContext,
  MemorySkillsCapability,
  MemoryToolInfo,
  MemoryTurnContext,
} from "./types.ts";

function matchesPattern(name: string, pattern: string): boolean {
  return pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern;
}

export class MemoryRegistry {
  protected readonly adapters = new Map<MemoryProvider, MemoryProviderAdapter>();

  constructor(adapters: readonly MemoryProviderAdapter[] = []) {
    for (const adapter of adapters) this.register(adapter);
  }

  register(adapter: MemoryProviderAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  unregister(id: MemoryProvider): boolean {
    return this.adapters.delete(id);
  }

  list(): MemoryProviderAdapter[] {
    return [...this.adapters.values()];
  }

  providerIds(): MemoryProvider[] {
    return [...this.adapters.keys()];
  }

  get(id: MemoryProvider): MemoryProviderAdapter | undefined {
    return this.adapters.get(id);
  }

  isProvider(value: unknown): value is MemoryProvider {
    return typeof value === "string" && this.adapters.has(value as MemoryProvider);
  }

  /**
   * 选定生效的记忆提供者：
   * - 显式指定且已注册时直接返回；
   * - 其次优先已部署（isDeployed）的提供者（按 defaultPriority 从高到低）；
   * - 否则在已配置好的适配器中按 meta.defaultPriority 从高到低选择。
   */
  resolveProvider(explicit: MemoryProvider | undefined, home: string): MemoryProvider {
    if (explicit && this.adapters.has(explicit)) return explicit;
    let bestDeployed: MemoryProviderAdapter | undefined;
    let bestDeployedPriority = -Infinity;
    let bestConfigured: MemoryProviderAdapter | undefined;
    let bestConfiguredPriority = -Infinity;
    for (const adapter of this.adapters.values()) {
      if (adapter.isDeployed?.(home)) {
        const priority = adapter.meta.defaultPriority ?? 0;
        if (priority > bestDeployedPriority) {
          bestDeployed = adapter;
          bestDeployedPriority = priority;
        }
      }
      const priority = adapter.meta.defaultPriority;
      if (priority === undefined) continue;
      if (!adapter.isConfigured(home)) continue;
      if (priority > bestConfiguredPriority) {
        bestConfigured = adapter;
        bestConfiguredPriority = priority;
      }
    }
    const fallback = this.adapters.keys().next().value;
    return bestDeployed?.id ?? bestConfigured?.id ?? (fallback as MemoryProvider);
  }

  /** 汇总所有适配器的连接状态与摘要，拼装 GET /api/memory 响应（绝不含明文凭据）。 */
  buildConfig(home: string, revision: number, explicit: MemoryProvider | undefined): MemoryConfig {
    const contributions: Partial<Omit<MemoryConfig, "revision" | "provider" | "providerExplicit">> = {};
    for (const adapter of this.adapters.values()) {
      const part = adapter.configContribution?.(home);
      if (part) Object.assign(contributions, part);
    }
    return {
      revision,
      provider: this.resolveProvider(explicit, home),
      providerExplicit: explicit !== undefined,
      lore: contributions.lore ?? { configured: false, baseUrl: null, source: "none", tokenConfigured: false },
      lorePlugin: contributions.lorePlugin ?? LORE_PLUGIN_VERSION,
      kioku: contributions.kioku ?? {
        configured: false,
        baseUrl: null,
        source: "none",
        deployed: false,
        keyConfigured: false,
      },
      localMemory: contributions.localMemory ?? {
        hasEntries: false,
        entryCount: 0,
        migratedCount: 0,
        remainingCount: 0,
      },
    };
  }

  /** 汇总所有已注册提供者声明的配置文件路径（供 store.validate() 启动完整性校验）。 */
  allConfigFiles(): string[] {
    const files: string[] = [];
    for (const adapter of this.adapters.values()) {
      if (adapter.meta.configFiles?.length) files.push(...adapter.meta.configFiles);
    }
    return files;
  }

  /** 进程启动时统一执行所有记忆提供者的环境变量隔离与清洗。 */
  applyBootEnv(home: string, env: NodeJS.ProcessEnv): void {
    for (const adapter of this.adapters.values()) {
      adapter.applyBootEnv?.(home, env);
    }
  }

  /** 子进程（bash / 浏览器脚本等）启动前统一剥离各提供者敏感部署变量。 */
  scrubShellEnv(env: NodeJS.ProcessEnv): void {
    for (const adapter of this.adapters.values()) {
      adapter.scrubShellEnv?.(env);
    }
  }

  /** 查找工具所属的记忆提供者（用于扩展互斥与来源一致性断言）。 */
  ownerOfTool(name: string): MemoryProvider | undefined {
    for (const adapter of this.adapters.values()) {
      if (adapter.classifyTool(name)) return adapter.id;
    }
    for (const adapter of this.adapters.values()) {
      if (adapter.allowedToolPatterns().some((pattern) => matchesPattern(name, pattern))) {
        return adapter.id;
      }
    }
    return undefined;
  }

  classifyTool(name: string): MemoryToolInfo | undefined {
    for (const adapter of this.adapters.values()) {
      const info = adapter.classifyTool(name);
      if (info) return info;
    }
    return undefined;
  }

  isReadOnlyTool(name: string): boolean {
    return this.classifyTool(name)?.readOnly === true;
  }

  isTurnMetaTool(name: string): boolean {
    return this.classifyTool(name)?.metaTool === true;
  }

  isMemoryTool(name: string): boolean {
    return this.ownerOfTool(name) !== undefined;
  }

  allowedToolPatterns(provider: MemoryProvider): string[] {
    return this.adapters.get(provider)?.allowedToolPatterns() ?? [];
  }

  promptLines(provider: MemoryProvider, options?: { canWrite?: boolean }): string[] {
    return this.adapters.get(provider)?.promptLines(options) ?? [];
  }

  /**
   * 记忆插件互斥断言 + 适配器声明的工具过滤与快照去抖。
   * 只看捆绑插件（additionalExtensionPaths）：内联工厂（`<inline:...>`）直接放行。
   */
  filterExtensions(result: LoadExtensionsResult, provider: MemoryProvider, home = ""): LoadExtensionsResult {
    const isInline = (extension: LoadExtensionsResult["extensions"][number]) => extension.path.startsWith("<inline:");
    const bundled = result.extensions.filter((extension) => !isInline(extension));
    if (bundled.length > 1) throw new Error("记忆插件互斥：一次只能加载一个记忆插件。");

    const families = new Set<MemoryProvider>();
    for (const extension of bundled) {
      for (const name of extension.tools?.keys() ?? []) {
        const owner = this.ownerOfTool(name);
        if (owner) families.add(owner);
      }
    }
    if (families.size > 1) throw new Error("记忆插件互斥：多个记忆提供者的插件不能同时加载。");

    const loaded = [...families][0];
    const adapter = this.adapters.get(provider);
    const spec = adapter?.getExtensionSpec?.(home);
    if (!spec) {
      if (bundled.length > 0 || loaded !== undefined) {
        throw new Error(`记忆插件与当前记忆来源不一致：期望 ${provider}，实际 ${loaded ?? "未知插件"}。`);
      }
    } else if (loaded !== provider) {
      throw new Error(`记忆插件与当前记忆来源不一致：期望 ${provider}，实际 ${loaded ?? "无"}。`);
    }

    const extensions = bundled.map((extension) => {
      let next = extension;
      if (spec?.filterTool && next.tools) {
        let changed = false;
        const tools = new Map(next.tools);
        for (const name of tools.keys()) {
          if (!spec.filterTool(name)) {
            tools.delete(name);
            changed = true;
          }
        }
        if (changed) next = { ...next, tools };
      }
      if ((spec?.stabilizePrompt || spec?.freezePromptInSession) && next.handlers?.has("before_agent_start")) {
        const stabilize = spec.stabilizePrompt;
        const freeze = Boolean(spec.freezePromptInSession);
        const handlers = new Map(next.handlers);
        const resets: Array<() => void> = [];
        const wrapped = (handlers.get("before_agent_start") ?? []).map((handler) => {
          let frozenSuffix: string | undefined;
          resets.push(() => {
            frozenSuffix = undefined;
          });
          return async (event: any, ctx: any) => {
            const basePrompt = typeof event?.systemPrompt === "string" ? event.systemPrompt : "";
            const out = (await handler(event, ctx)) as { systemPrompt?: unknown; [key: string]: unknown } | undefined;
            if (!freeze) {
              if (!out || typeof out.systemPrompt !== "string" || !stabilize) return out;
              return { ...out, systemPrompt: stabilize(out.systemPrompt) };
            }
            if (frozenSuffix === undefined) {
              if (!out || typeof out.systemPrompt !== "string") {
                frozenSuffix = "";
                return out;
              }
              const rawSuffix = out.systemPrompt.startsWith(basePrompt)
                ? out.systemPrompt.slice(basePrompt.length)
                : out.systemPrompt;
              frozenSuffix = stabilize ? stabilize(rawSuffix) : rawSuffix;
              return {
                ...out,
                systemPrompt: out.systemPrompt.startsWith(basePrompt) ? basePrompt + frozenSuffix : frozenSuffix,
              };
            }
            if (!frozenSuffix) {
              if (!out) return undefined;
              const { systemPrompt: _ignored, ...rest } = out;
              return Object.keys(rest).length ? rest : undefined;
            }
            return { ...(out ?? {}), systemPrompt: basePrompt + frozenSuffix };
          };
        });
        handlers.set("before_agent_start", wrapped);
        if (freeze) {
          const compactHandlers = handlers.get("session_compact") ?? [];
          handlers.set("session_compact", [
            ...compactHandlers,
            async () => {
              for (const reset of resets) reset();
            },
          ]);
        }
        next = { ...next, handlers };
      }
      return next;
    });
    return { ...result, extensions: [...result.extensions.filter(isInline), ...extensions] };
  }

  activeSkillsCapability(provider: MemoryProvider): MemorySkillsCapability | undefined {
    return this.adapters.get(provider)?.skillsCapability;
  }

  registerRoutes(app: Hono, ctx: MemoryRouteContext): void {
    for (const adapter of this.adapters.values()) {
      adapter.registerRoutes?.(app, ctx);
    }
  }
}

export interface MemoryManagerOptions {
  home: string;
  getProvider: () => MemoryProvider;
  getLocale?: () => Locale;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** 测试可注入自定义适配器列表 */
  adapters?: readonly MemoryProviderAdapter[];
}

export function createDefaultMemoryAdapters(
  options: {
    home?: string;
    getLocale?: () => Locale;
    fetchImpl?: typeof fetch;
    env?: NodeJS.ProcessEnv;
    now?: () => number;
  } = {},
): MemoryProviderAdapter[] {
  return [
    createOffMemoryAdapter(),
    createLocalMemoryAdapter({
      ...(options.home ? { home: options.home } : {}),
      ...(options.now ? { now: options.now } : {}),
    }),
    createKiokuMemoryAdapter(
      options.home
        ? {
            home: options.home,
            ...(options.getLocale ? { getLocale: options.getLocale } : {}),
            ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
            ...(options.env ? { env: options.env } : {}),
            ...(options.now ? { now: options.now } : {}),
          }
        : options.env
          ? { home: "", env: options.env }
          : undefined,
    ),
    createLoreMemoryAdapter({
      ...(options.home ? { home: options.home } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.env ? { env: options.env } : {}),
    }),
  ];
}

/** 运行时记忆管理器（挂载在 runtime.memory，管理实例级会话生命周期与关机排空）。 */
export class MemoryManager extends MemoryRegistry {
  readonly home: string;
  private readonly getProvider: () => MemoryProvider;

  constructor(options: MemoryManagerOptions) {
    const adapters = options.adapters ?? createDefaultMemoryAdapters(options);
    super(adapters);
    this.home = options.home;
    this.getProvider = options.getProvider;
  }

  activeProvider(): MemoryProvider {
    return this.getProvider();
  }

  activeAdapter(): MemoryProviderAdapter | undefined {
    return this.adapters.get(this.getProvider());
  }

  override promptLines(provider?: MemoryProvider, options?: { canWrite?: boolean }): string[] {
    return this.adapters.get(provider ?? this.getProvider())?.promptLines(options) ?? [];
  }

  async readPromptMemory(): Promise<string | undefined> {
    return await this.activeAdapter()?.readPromptMemory?.(this.home);
  }

  async getCustomTools(ctx: MemoryTurnContext): Promise<ToolDefinition<any, any>[]> {
    return (await this.activeAdapter()?.getCustomTools?.(ctx)) ?? [];
  }

  async onSessionOpen(ctx: MemoryTurnContext): Promise<MemoryBootPayload | undefined> {
    return await this.activeAdapter()?.onSessionOpen?.(ctx);
  }

  async onBeforeTurn(ctx: MemoryTurnContext, rawUserText: string): Promise<string | undefined> {
    return await this.activeAdapter()?.onBeforeTurn?.(ctx, rawUserText);
  }

  async onTurnEnd(ctx: MemoryTurnContext, turn: { user: string; reply: string }): Promise<void> {
    await this.activeAdapter()?.onTurnEnd?.(ctx, turn);
  }

  /**
   * 压缩前通知活跃记忆插件（有界超时 + 容错隔离）。
   * 插件不支持、抛错或超时都跳过，绝不阻塞或中断压缩。
   */
  async onBeforeCompact(
    ctx: MemoryTurnContext,
    payload: MemoryPreCompactionPayload,
    timeoutMs = 5_000,
  ): Promise<void> {
    const adapter = this.activeAdapter();
    if (!adapter?.onBeforeCompact) return;
    if (payload.signal?.aborted) return;

    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    payload.signal?.addEventListener("abort", onParentAbort, { once: true });

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve()
          .then(() => adapter.onBeforeCompact!(ctx, { ...payload, signal: controller.signal }))
          .catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            controller.abort();
            resolve();
          }, Math.max(1, timeoutMs));
          timer.unref?.();
        }),
        ...(payload.signal
          ? [
              new Promise<void>((resolve) => {
                payload.signal!.addEventListener("abort", () => resolve(), { once: true });
              }),
            ]
          : []),
      ]);
    } catch {
      // 插件报错不影响压缩主流程
    } finally {
      if (timer) clearTimeout(timer);
      payload.signal?.removeEventListener("abort", onParentAbort);
    }
  }

  async onSessionCompacted(ctx: MemoryTurnContext): Promise<void> {
    await this.activeAdapter()?.onSessionCompacted?.(ctx);
  }

  onConfigChanged(provider?: MemoryProvider): void {
    if (provider) {
      this.adapters.get(provider)?.onConfigChanged?.();
      return;
    }
    for (const adapter of this.adapters.values()) {
      adapter.onConfigChanged?.();
    }
  }

  async flush(timeoutMs?: number): Promise<void> {
    await Promise.allSettled(this.list().map((adapter) => adapter.flush?.(timeoutMs)));
  }

  async close(timeoutMs?: number): Promise<void> {
    await Promise.allSettled(this.list().map((adapter) => adapter.close?.(timeoutMs)));
  }
}

export function createMemoryManager(options: MemoryManagerOptions): MemoryManager {
  return new MemoryManager(options);
}

/** 进程级默认无状态注册表（供 boot.ts 及未注入运行时的纯函数/单测兜底使用；运行时各模块统一注入 runtime.memory）。 */
export const memoryRegistry = new MemoryRegistry(createDefaultMemoryAdapters());
