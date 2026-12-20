// Hob 记忆系统统一适配器接口与类型定义。
// 所有记忆提供者（off / local / lore / kioku 以及未来扩展）均实现 MemoryProviderAdapter，
// 核心引擎（router / groups / jobs / pi / boot / store / http / transcript / skills）只依赖此处抽象。
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Hono } from "hono";
import type { MemoryConfig, MemoryProvider, Place } from "../../../shared/types.ts";
import type { PiHost } from "../pi.ts";

export type MemoryToolKind = "read" | "write" | "meta";

export interface MemoryToolInfo {
  kind: MemoryToolKind;
  readOnly: boolean;
  metaTool: boolean;
  activityLabel: () => string;
  transcriptLabel: () => string;
}

export interface MemoryBootPayload {
  /** 稳态常驻提示词段（字节稳定，进 systemPrompt；严禁放动态时间戳或 episodes） */
  stablePrompt?: string;
  /** 会话首轮 / 压缩后首轮随用户消息注入一次的动态上下文（如 episodes），严禁进 systemPrompt */
  initialContext?: string;
}

export interface MemoryTurnContext {
  sessionId: string;
  place: Place;
  role: "router" | "worker" | "group";
  assistantId: string;
  /** 仅显式绑定外部工作目录时传入 */
  boundCwd?: string;
  chatType: "direct" | "group" | "subagent" | "cron";
}

export interface MemoryPreCompactionPayload {
  /** 触发本次压缩的原因（manual / threshold / overflow）。 */
  reason: "manual" | "threshold" | "overflow";
  /** 即将被压缩掉的消息（含本轮拆分前缀，按时间顺序排列）。 */
  messagesToCompact: readonly AgentMessage[];
  /** 上一份压缩摘要（如有）。 */
  previousSummary?: string;
  /** 本次压缩前估算或真实 token 数。 */
  tokensBefore: number;
  /** 取消信号（用户取消或超时时中止，不阻塞压缩）。 */
  signal?: AbortSignal;
  /** 已知敏感值集合（用于脱敏）。 */
  knownSecrets?: readonly string[];
}

export interface MemoryExtensionSpec {
  path: string;
  env?: Record<string, string>;
  filterTool?: (toolName: string) => boolean;
  stabilizePrompt?: (text: string) => string;
  /** 同一会话内冻住首轮注入的记忆快照，直到会话重开或压缩后再重取。 */
  freezePromptInSession?: boolean;
  bindExtensions?: boolean;
}

export interface MemorySkillsCapability {
  discoverPaths(pi: PiHost): Promise<string[]>;
  getCachedPaths(pi: PiHost): string[];
  clearCachedPaths(pi: PiHost): void;
  consoleUrl(home: string): string | null;
  sourceTag: string;
}

export interface MemoryRouteContext {
  home: string;
  pi: PiHost;
  getMemoryConfig: () => MemoryConfig;
  releaseSessions: () => void;
}

export interface MemoryProviderMeta {
  /** 相对 HOB_HOME 的配置文件路径（供 store.validate() 启动完整性校验） */
  configFiles?: string[];
  /** 启动时必须从进程环境清洗的继承变量名 */
  scrubEnvVars?: string[];
  /** 未显式选择提供者时的自动选型优先级（数值越大越优先；缺省表示不参与自动选型） */
  defaultPriority?: number;
}

export interface MemoryProviderAdapter {
  readonly id: MemoryProvider;
  readonly meta: MemoryProviderMeta;

  // 环境与启动
  applyBootEnv?(home: string, env: NodeJS.ProcessEnv): void;
  scrubShellEnv?(env: NodeJS.ProcessEnv): void;

  // 配置与状态
  isConfigured(home: string): boolean;
  isDeployed?(home: string): boolean;
  notConfiguredError?(): string;
  configContribution?(home: string): Partial<Omit<MemoryConfig, "revision" | "provider" | "providerExplicit">>;
  onConfigChanged?(): void;

  // 提示词 / 扩展 / 工具（单一事实源）
  promptLines(options?: { canWrite?: boolean }): string[];
  /** 给后台一次性会话（如动态）直接放进系统提示词的记忆快照，不挂扩展和记忆工具。 */
  readPromptMemory?(home: string): Promise<string | undefined>;
  allowedToolPatterns(): string[];
  getExtensionSpec?(home: string): MemoryExtensionSpec | undefined;
  getCustomTools?(ctx: MemoryTurnContext): Promise<ToolDefinition<any, any>[]>;
  classifyTool(name: string): MemoryToolInfo | undefined;

  // 统一会话生命周期钩子
  onSessionOpen?(ctx: MemoryTurnContext): Promise<MemoryBootPayload | undefined>;
  onBeforeTurn?(ctx: MemoryTurnContext, rawUserText: string): Promise<string | undefined>;
  onTurnEnd?(ctx: MemoryTurnContext, turn: { user: string; reply: string }): void | Promise<void>;
  /** 压缩前通知：让记忆插件有机会在内容被压掉前存下值得记住的信息；不支持可不实现，绝不阻塞压缩。 */
  onBeforeCompact?(ctx: MemoryTurnContext, payload: MemoryPreCompactionPayload): void | Promise<void>;
  onSessionCompacted?(ctx: MemoryTurnContext): void | Promise<void>;
  flush?(timeoutMs?: number): Promise<void>;
  close?(timeoutMs?: number): Promise<void>;

  // HTTP 路由注册
  registerRoutes?(app: Hono, ctx: MemoryRouteContext): void;

  // 可选能力槽（如 Lore 远程技能发现）
  skillsCapability?: MemorySkillsCapability;
}
