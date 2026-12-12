import { randomBytes, randomInt } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
  DesktopLoginIsolation,
  DesktopScreen,
  DesktopScreenKind,
  DesktopScreenMeta,
  DesktopScreenOwner,
  Iso,
  Job,
} from "../../shared/types.ts";
import { desktopScreensPath } from "./config.ts";
import { DesktopHttpError } from "./desktop.ts";
import {
  activeDesktopScreenConnections,
  clearFilledSecrets,
  desktopProfile,
  desktopScreenUsers,
} from "./desktop-tools.ts";
import type { HobRuntime } from "./runtime.ts";

export const SCREEN_ID_RE = /^[a-z0-9-]{1,64}$/;
export const MULTI_SCREEN_CAPABILITIES = ["screen-delete", "screen-isolation", "screen-ephemeral"] as const;
export const DESKTOP_KEEP_RUNNING_CAPABILITY = "screen-keep-running";
export const UPGRADE_DESKTOP_IMAGE_ERROR = "当前云桌面镜像版本不支持多屏幕或独立登录，请升级 hob-desktop 镜像。";
export const UPGRADE_DESKTOP_KEEP_RUNNING_ERROR = "当前云桌面镜像版本不支持屏幕保持运行，请升级 hob-desktop 镜像。";

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const ORPHAN_EPHEMERAL_STALE_MS = 5 * 60_000;
const LIVE_JOB_STATUSES = new Set<Job["status"]>(["queued", "running", "waiting"]);

export class DesktopScreenError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DesktopScreenError";
  }
}

export interface StoredDesktopScreen {
  id: string;
  assistantId: string;
  /** primary 仅在 status="deleting" 时作为归档助手主屏的 tombstone 出现 */
  kind: DesktopScreenKind;
  name?: string;
  purpose?: string;
  loginIsolation: DesktopLoginIsolation;
  owner?: DesktopScreenOwner;
  /** 预留多 desktopd 实例池扩展点，当前缺省 */
  instanceId?: string;
  status: "active" | "deleting";
  createdAt: Iso;
  deletingSince?: Iso;
  /** 归档助手等强制清理路径落盘 tombstone 时标记，重连补删时附带 ?force=1 */
  forceDelete?: boolean;
}

interface DesktopScreensFile {
  version: 1;
  screens: StoredDesktopScreen[];
  sessionBindings: Record<string, string>;
  keepRunning?: Record<string, boolean>;
}

export interface CreateDesktopScreenInput {
  assistantId: string;
  kind: "named" | "ephemeral";
  name?: string;
  purpose?: string;
  loginIsolation?: DesktopLoginIsolation;
  owner?: DesktopScreenOwner;
  instanceId?: string;
}

export interface DeleteDesktopScreenOptions {
  /** 仅限 cleanupAssistant 归档助手时允许删除主屏 */
  allowPrimary?: boolean;
  /** 允许释放当前操作者自己的接管锁（UI 删除自己正在接管的屏幕时传入） */
  allowReleaseClient?: string;
  /** 内部清理路径（归档助手等）跳过常规占用与能力拒绝 */
  force?: boolean;
  /** 仅对 ephemeral 临时屏生效：在通过全部占用/接管/登录卡校验后，允许级联停止并清理该屏的一次性托管应用（严禁放宽主屏与长期屏保护） */
  allowStopEphemeralApps?: boolean;
  /** 忽略指定任务自身（任务结束自动销毁自有临时屏时使用） */
  ignoreJobId?: string;
}

export interface DeleteDesktopScreenResult {
  deleted: true;
  remoteDeleted: boolean;
}

export interface DesktopFileLimits {
  maxFileBytes: number;
  maxScreenFilesBytes: number;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function charLength(value: string): number {
  return [...value].length;
}

function trimTitle(value: string): string {
  return [...value.replace(/[\r\n]+/g, " ").trim()].slice(0, 64).join("");
}

function toMeta(record: StoredDesktopScreen, keepRunning = false): DesktopScreenMeta {
  return {
    id: record.id,
    assistantId: record.assistantId,
    kind: record.kind,
    ...(record.name !== undefined ? { name: record.name } : {}),
    ...(record.purpose !== undefined ? { purpose: record.purpose } : {}),
    loginIsolation: record.loginIsolation,
    ...(keepRunning && record.kind !== "ephemeral" ? { keepRunning: true } : {}),
    ...(record.owner !== undefined ? { owner: cloneOwner(record.owner) } : {}),
    ...(record.instanceId !== undefined ? { instanceId: record.instanceId } : {}),
    createdAt: record.createdAt,
  };
}

function cloneOwner(owner: DesktopScreenOwner): DesktopScreenOwner {
  if (owner.kind === "job") {
    return { kind: "job", jobId: owner.jobId, ...(owner.title ? { title: owner.title } : {}) };
  }
  return {
    kind: "session",
    sessionKey: owner.sessionKey,
    place: {
      ...(owner.place.groupId ? { groupId: owner.place.groupId } : {}),
      ...(owner.place.topicId ? { topicId: owner.place.topicId } : {}),
    },
  };
}

function isValidStoredOwner(raw: unknown): raw is DesktopScreenOwner {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  if (obj.kind === "job") {
    return typeof obj.jobId === "string" && obj.jobId.length > 0 && (obj.title === undefined || typeof obj.title === "string");
  }
  if (obj.kind === "session") {
    if (typeof obj.sessionKey !== "string" || !obj.sessionKey || !obj.place || typeof obj.place !== "object") return false;
    const place = obj.place as Record<string, unknown>;
    return (place.groupId === undefined || typeof place.groupId === "string")
      && (place.topicId === undefined || typeof place.topicId === "string");
  }
  return false;
}

function isValidStoredScreen(raw: unknown): raw is StoredDesktopScreen {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string" || !SCREEN_ID_RE.test(obj.id)) return false;
  if (typeof obj.assistantId !== "string" || !obj.assistantId) return false;
  if (obj.kind !== "primary" && obj.kind !== "named" && obj.kind !== "ephemeral") return false;
  if (obj.loginIsolation !== "shared" && obj.loginIsolation !== "isolated") return false;
  if (obj.status !== "active" && obj.status !== "deleting") return false;
  if (obj.kind === "primary" && obj.status !== "deleting") return false;
  if (typeof obj.createdAt !== "string" || !obj.createdAt) return false;
  if (obj.name !== undefined && typeof obj.name !== "string") return false;
  if (obj.purpose !== undefined && typeof obj.purpose !== "string") return false;
  if (obj.instanceId !== undefined && typeof obj.instanceId !== "string") return false;
  if (obj.deletingSince !== undefined && typeof obj.deletingSince !== "string") return false;
  if (obj.forceDelete !== undefined && typeof obj.forceDelete !== "boolean") return false;
  if (obj.owner !== undefined && !isValidStoredOwner(obj.owner)) return false;
  return true;
}

function compareCreated(a: StoredDesktopScreen, b: StoredDesktopScreen): number {
  return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

function activityMs(screen: DesktopScreen): number {
  if (!screen.lastActiveAt) return 0;
  const parsed = Date.parse(screen.lastActiveAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Hob 云桌面屏幕元数据唯一真相源：
 * - 为每个活跃助手隐式派生 primary 主屏（不落盘冗余）；
 * - 持久化管理 named / ephemeral 扩展屏、会话绑定与待补删 tombstone；
 * - 负责能力探测、配额护栏、429 空闲屏 LRU 休眠让位、重启恢复与归档清理。
 */
export class DesktopScreenManager {
  private readonly filePath: string;
  private readonly screens = new Map<string, StoredDesktopScreen>();
  /** 仅持久化长期屏（named）绑定；临时屏绑定仅存内存 */
  private readonly sessionBindings = new Map<string, string>();
  private readonly ephemeralSessionBindings = new Map<string, string>();
  /** 开启了「保持运行」的主屏/长期屏 ID 集合（持久化在 desktop-screens.json） */
  private readonly keepRunningScreens = new Set<string>();
  /** 按屏幕 ID 串行化 keepRunning 写请求，避免并发乱序 */
  private readonly keepRunningLocks = new Map<string, Promise<unknown>>();
  private readonly keepRunningVersion = new Map<string, number>();
  private healthLoaded = false;
  private _capabilities?: string[];
  private _maxScreens?: number;
  private _fileLimits?: DesktopFileLimits;
  private reconcileInFlight?: Promise<void>;
  private pendingReconcileScreens?: DesktopScreen[];
  private reconcileQueued = false;

  constructor(
    private readonly runtime: HobRuntime,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.filePath = desktopScreensPath(runtime.home);
    this.load();
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<DesktopScreensFile>;
      if (parsed?.version !== 1) return;
      if (Array.isArray(parsed.screens)) {
        for (const item of parsed.screens) {
          if (isValidStoredScreen(item)) {
            this.screens.set(item.id, {
              ...item,
              ...(item.owner ? { owner: cloneOwner(item.owner) } : {}),
            });
          }
        }
      }
      if (parsed.sessionBindings && typeof parsed.sessionBindings === "object") {
        for (const [key, value] of Object.entries(parsed.sessionBindings)) {
          if (typeof key === "string" && key && typeof value === "string" && SCREEN_ID_RE.test(value)) {
            this.sessionBindings.set(key, value);
          }
        }
      }
      if (parsed.keepRunning && typeof parsed.keepRunning === "object" && !Array.isArray(parsed.keepRunning)) {
        for (const [screenId, enabled] of Object.entries(parsed.keepRunning)) {
          if (SCREEN_ID_RE.test(screenId) && enabled === true) {
            const stored = this.screens.get(screenId);
            if (!stored || stored.kind !== "ephemeral") {
              this.keepRunningScreens.add(screenId);
            }
          }
        }
      }
    } catch (error) {
      console.error(`读取云桌面屏幕注册表失败（${this.filePath}）：`, error instanceof Error ? error.message : String(error));
    }
  }

  private save(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const data: DesktopScreensFile = {
      version: 1,
      screens: [...this.screens.values()],
      sessionBindings: Object.fromEntries(this.sessionBindings.entries()),
      ...(this.keepRunningScreens.size > 0
        ? { keepRunning: Object.fromEntries([...this.keepRunningScreens].sort().map((id) => [id, true])) }
        : {}),
    };
    const tmp = `${this.filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.filePath);
  }

  private isDesktopConfigured(): boolean {
    const view = this.runtime.desktop.view();
    return Boolean(view.enabled && view.url && view.tokenConfigured);
  }

  private primaryMeta(assistantId: string): DesktopScreenMeta {
    const id = this.primaryScreenId(assistantId);
    return {
      id,
      assistantId,
      kind: "primary",
      loginIsolation: "shared",
      ...(this.keepRunningScreens.has(id) ? { keepRunning: true } : {}),
    };
  }

  /** 沿用既有 desktopProfile(assistantId) 规则，保证单屏零迁移。 */
  primaryScreenId(assistantId: string): string {
    return desktopProfile(assistantId);
  }

  /** 全量活跃合法屏幕：隐式主屏 + 注册表中 active 的长期/临时屏。 */
  catalog(): DesktopScreenMeta[] {
    const assistants = this.runtime.store.assistants();
    const activeAssistants = new Set(assistants.map((a) => a.id));
    const primaries = assistants.map((a) => this.primaryMeta(a.id));
    const named: StoredDesktopScreen[] = [];
    const ephemeral: StoredDesktopScreen[] = [];
    for (const record of this.screens.values()) {
      if (record.status !== "active" || record.kind === "primary") continue;
      if (!activeAssistants.has(record.assistantId)) continue;
      if (record.kind === "named") named.push(record);
      else ephemeral.push(record);
    }
    named.sort(compareCreated);
    ephemeral.sort(compareCreated);
    return [
      ...primaries,
      ...named.map((record) => toMeta(record, this.keepRunningScreens.has(record.id))),
      ...ephemeral.map((record) => toMeta(record, false)),
    ];
  }

  /** 校验并返回单个活跃合法屏幕的元数据（deleting tombstone 或未知屏一律返回 undefined）。 */
  resolve(screenId: string): DesktopScreenMeta | undefined {
    if (!SCREEN_ID_RE.test(screenId)) return undefined;
    const stored = this.screens.get(screenId);
    if (stored && stored.kind !== "primary") {
      if (stored.status !== "active") return undefined;
      if (!this.runtime.store.assistant(stored.assistantId)) return undefined;
      return toMeta(stored, this.keepRunningScreens.has(stored.id));
    }
    const assistant = this.runtime.store.assistants().find((item) => this.primaryScreenId(item.id) === screenId);
    return assistant ? this.primaryMeta(assistant.id) : undefined;
  }

  /** 按「主屏 → 长期屏（创建时间）→ 临时屏（创建时间）」返回某助手名下屏幕。 */
  listForAssistant(assistantId: string): DesktopScreenMeta[] {
    if (!this.runtime.store.assistant(assistantId)) return [];
    const named: StoredDesktopScreen[] = [];
    const ephemeral: StoredDesktopScreen[] = [];
    for (const record of this.screens.values()) {
      if (record.status !== "active" || record.assistantId !== assistantId || record.kind === "primary") continue;
      if (record.kind === "named") named.push(record);
      else ephemeral.push(record);
    }
    named.sort(compareCreated);
    ephemeral.sort(compareCreated);
    return [
      this.primaryMeta(assistantId),
      ...named.map((record) => toMeta(record, this.keepRunningScreens.has(record.id))),
      ...ephemeral.map((record) => toMeta(record, false)),
    ];
  }

  isKeepRunning(screenId: string): boolean {
    const meta = this.resolve(screenId);
    return Boolean(meta && meta.kind !== "ephemeral" && this.keepRunningScreens.has(screenId));
  }

  /** 读取会话当前绑定的屏幕；目标不存在或归属不匹配时自动清掉失效绑定并回退主屏。 */
  sessionScreen(sessionKey: string, assistantId?: string): string {
    const inferred = assistantId ?? (sessionKey.includes("@") ? sessionKey.slice(0, sessionKey.indexOf("@")) : sessionKey);
    const fallback = inferred ? this.primaryScreenId(inferred) : "";
    const bound = this.ephemeralSessionBindings.get(sessionKey) ?? this.sessionBindings.get(sessionKey);
    if (!bound) return fallback;
    const meta = this.resolve(bound);
    const knownAssistant = inferred && this.runtime.store.assistant(inferred) ? inferred : undefined;
    if (!meta || (knownAssistant && meta.assistantId !== knownAssistant)) {
      this.ephemeralSessionBindings.delete(sessionKey);
      if (this.sessionBindings.delete(sessionKey)) this.save();
      return fallback;
    }
    return meta.id;
  }

  /** 绑定会话到某块合法屏幕：长期屏持久化，临时屏仅存内存，主屏清掉显式绑定。 */
  setSessionScreen(sessionKey: string, screenId: string): void {
    const meta = this.resolve(screenId);
    if (!meta) throw new DesktopScreenError(404, "screen_not_found", "屏幕不存在。");
    const inferred = sessionKey.includes("@") ? sessionKey.slice(0, sessionKey.indexOf("@")) : sessionKey;
    if (inferred && this.runtime.store.assistant(inferred) && meta.assistantId !== inferred) {
      throw new DesktopScreenError(400, "screen_owner_mismatch", "不能把会话绑定到其他助手的屏幕。");
    }
    if (meta.kind === "primary") {
      this.ephemeralSessionBindings.delete(sessionKey);
      if (this.sessionBindings.delete(sessionKey)) this.save();
      return;
    }
    if (meta.kind === "named") {
      this.ephemeralSessionBindings.delete(sessionKey);
      if (this.sessionBindings.get(sessionKey) !== meta.id) {
        this.sessionBindings.set(sessionKey, meta.id);
        this.save();
      }
      return;
    }
    this.ephemeralSessionBindings.set(sessionKey, meta.id);
    if (this.sessionBindings.delete(sessionKey)) this.save();
  }

  clearSessionScreen(sessionKey: string): void {
    this.ephemeralSessionBindings.delete(sessionKey);
    if (this.sessionBindings.delete(sessionKey)) this.save();
  }

  /** 同步 desktopd /api/health 返回的能力集、最大并发屏幕上限与文件传输配额。 */
  updateHealth(health: { capabilities?: unknown; maxScreens?: unknown; limits?: unknown }): void {
    this.healthLoaded = true;
    this._capabilities = Array.isArray(health.capabilities)
      ? health.capabilities.filter((item): item is string => typeof item === "string")
      : [];
    this._maxScreens = typeof health.maxScreens === "number" && Number.isFinite(health.maxScreens) && health.maxScreens > 0
      ? Math.floor(health.maxScreens)
      : undefined;
    if (health.limits && typeof health.limits === "object" && !Array.isArray(health.limits)) {
      const raw = health.limits as { maxFileBytes?: unknown; maxScreenFilesBytes?: unknown };
      const maxFileBytes = typeof raw.maxFileBytes === "number" && Number.isSafeInteger(raw.maxFileBytes) && raw.maxFileBytes > 0
        ? raw.maxFileBytes
        : undefined;
      const maxScreenFilesBytes = typeof raw.maxScreenFilesBytes === "number" && Number.isSafeInteger(raw.maxScreenFilesBytes) && raw.maxScreenFilesBytes > 0
        ? raw.maxScreenFilesBytes
        : undefined;
      this._fileLimits = maxFileBytes !== undefined && maxScreenFilesBytes !== undefined
        ? { maxFileBytes, maxScreenFilesBytes }
        : undefined;
    } else {
      this._fileLimits = undefined;
    }
  }

  resetHealth(): void {
    this.healthLoaded = false;
    this._capabilities = undefined;
    this._maxScreens = undefined;
    this._fileLimits = undefined;
  }

  capabilities(): string[] | undefined {
    return this._capabilities ? [...this._capabilities] : undefined;
  }

  maxScreens(): number | undefined {
    return this._maxScreens;
  }

  fileLimits(): DesktopFileLimits | undefined {
    return this._fileLimits ? { ...this._fileLimits } : undefined;
  }

  hasCapability(capability: string): boolean {
    return Boolean(this._capabilities?.includes(capability));
  }

  supportsMultiScreen(): boolean {
    return MULTI_SCREEN_CAPABILITIES.every((cap) => this.hasCapability(cap));
  }

  supportsKeepRunning(): boolean {
    return this.hasCapability(DESKTOP_KEEP_RUNNING_CAPABILITY);
  }

  private async withKeepRunningLock<T>(screenId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.keepRunningLocks.get(screenId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tracked = run.then(() => undefined, () => undefined);
    this.keepRunningLocks.set(screenId, tracked);
    try {
      return await run;
    } finally {
      if (this.keepRunningLocks.get(screenId) === tracked) {
        this.keepRunningLocks.delete(screenId);
      }
    }
  }

  /**
   * 为主屏或长期屏设置「保持运行」状态：
   * - 临时屏严格拒绝开启/修改；
   * - 旧镜像缺少 screen-keep-running 能力时返回明确 409 升级提示；
   * - 同屏写请求严格串行化，先同步落盘 desktopd 成功后再写入 Hob 注册表并广播。
   */
  async setScreenKeepRunning(
    screenId: string,
    keepRunning: boolean,
    signal?: AbortSignal,
  ): Promise<{ screenId: string; keepRunning: boolean }> {
    if (!SCREEN_ID_RE.test(screenId)) {
      throw new DesktopScreenError(400, "bad_screen_id", "屏幕 id 无效。");
    }
    if (typeof keepRunning !== "boolean") {
      throw new DesktopScreenError(400, "bad_request", "keepRunning 须为布尔值。");
    }
    return await this.withKeepRunningLock(screenId, async () => {
      signal?.throwIfAborted();
      const meta = this.resolve(screenId);
      if (!meta) {
        throw new DesktopScreenError(404, "screen_not_found", "屏幕不存在。");
      }
      if (meta.kind === "ephemeral") {
        throw new DesktopScreenError(409, "ephemeral_keep_running_forbidden", "临时屏幕不允许开启保持运行。");
      }
      if (!this.isDesktopConfigured()) {
        throw new DesktopScreenError(409, "desktop_not_configured", "云桌面尚未启用或未配置。");
      }
      const reqSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
        : AbortSignal.timeout(15_000);
      if (!this.healthLoaded) {
        await this.refreshHealth(reqSignal);
      }
      if (!this.supportsKeepRunning()) {
        throw new DesktopScreenError(409, "desktop_upgrade_required", UPGRADE_DESKTOP_KEEP_RUNNING_ERROR);
      }

      await this.runtime.desktop.request(`/api/screens/${encodeURIComponent(screenId)}/keep-running`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          keepRunning,
          isolated: meta.loginIsolation === "isolated",
          ephemeral: false,
          title: this.screenTitle(meta),
        }),
        signal: reqSignal,
      });

      // 远端成功后复检本地是否刚被并发删除，防止写入僵尸状态
      const afterMeta = this.resolve(screenId);
      if (!afterMeta || afterMeta.kind === "ephemeral") {
        throw new DesktopScreenError(404, "screen_not_found", "屏幕不存在。");
      }

      this.keepRunningVersion.set(screenId, (this.keepRunningVersion.get(screenId) ?? 0) + 1);
      if (keepRunning) this.keepRunningScreens.add(screenId);
      else this.keepRunningScreens.delete(screenId);
      this.save();

      if (this.runtime.desktopEvents) {
        const existingScreen = this.runtime.desktopEvents.screens.find((item) => item.id === screenId);
        if (existingScreen) {
          this.runtime.desktopEvents.screens = this.runtime.desktopEvents.screens.map((item) =>
            item.id === screenId ? { ...item, keepRunning } : item,
          );
        }
        this.runtime.desktopEvents.emit();
      }
      return { screenId, keepRunning };
    });
  }

  /** 主动拉取一次 desktopd /api/health 刷新能力与上限缓存。 */
  async refreshHealth(signal?: AbortSignal): Promise<{ screens?: DesktopScreen[]; capabilities: string[]; maxScreens?: number; limits?: DesktopFileLimits }> {
    signal?.throwIfAborted();
    const response = await this.runtime.desktop.request("/api/health", { signal });
    signal?.throwIfAborted();
    const raw: unknown = await response.json();
    signal?.throwIfAborted();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("云桌面健康检查返回了无效响应。");
    }
    const data = raw as {
      capabilities?: unknown;
      maxScreens?: unknown;
      limits?: unknown;
      screens?: unknown;
    };
    this.updateHealth({ capabilities: data.capabilities, maxScreens: data.maxScreens, limits: data.limits });
    return {
      screens: Array.isArray(data.screens) ? data.screens as DesktopScreen[] : undefined,
      capabilities: this.capabilities() ?? [],
      maxScreens: this._maxScreens,
      ...(this._fileLimits ? { limits: this.fileLimits() } : {}),
    };
  }

  pendingDeletions(): StoredDesktopScreen[] {
    return [...this.screens.values()].filter((record) => record.status === "deleting").map((record) => ({
      ...record,
      ...(record.owner ? { owner: cloneOwner(record.owner) } : {}),
    }));
  }

  private quotas() {
    const desktopMax = this._maxScreens ?? 6;
    return {
      namedPerAssistant: parsePositiveInt(this.env.HOB_MAX_NAMED_SCREENS_PER_ASSISTANT, 4),
      ephemeralPerAssistant: parsePositiveInt(this.env.HOB_MAX_EPHEMERAL_SCREENS_PER_ASSISTANT, 3),
      namedGlobal: parsePositiveInt(this.env.HOB_MAX_NAMED_SCREENS, 20),
      ephemeralGlobal: parsePositiveInt(this.env.HOB_MAX_EPHEMERAL_SCREENS, Math.min(desktopMax, 6)),
    };
  }

  private generateId(kind: "named" | "ephemeral"): string {
    const prefix = kind === "named" ? "sc-" : "ep-";
    const primaryIds = new Set(this.runtime.store.assistants().map((a) => this.primaryScreenId(a.id)));
    for (let attempt = 0; attempt < 64; attempt++) {
      let suffix = "";
      for (let i = 0; i < 8; i++) suffix += ID_ALPHABET[randomInt(0, ID_ALPHABET.length)];
      const id = `${prefix}${suffix}`;
      if (!this.screens.has(id) && !primaryIds.has(id)) return id;
    }
    throw new DesktopScreenError(500, "id_generation_failed", "无法生成唯一屏幕 ID，请稍后重试。");
  }

  private formatScreenSummary(record: StoredDesktopScreen): string {
    const label = record.name ? `「${record.name}」` : record.kind === "ephemeral" ? "临时屏幕" : "长期屏幕";
    const isolation = record.loginIsolation === "isolated" ? "独立登录" : "共享登录";
    const owner = record.owner?.kind === "job"
      ? `，任务 ${record.owner.title ? `「${record.owner.title}」` : record.owner.jobId}`
      : record.owner?.kind === "session"
        ? `，会话 ${record.owner.sessionKey}`
        : "";
    return `${label}（${record.id}，${isolation}${owner}）`;
  }

  /** 注册一块新的长期屏幕或临时屏幕（校验镜像能力、名称/用途规范、助手存在和逻辑配额）。 */
  async createScreen(input: CreateDesktopScreenInput): Promise<DesktopScreenMeta> {
    if (!this.healthLoaded) {
      await this.refreshHealth();
    }
    if (!this.supportsMultiScreen()) {
      throw new DesktopScreenError(409, "desktop_upgrade_required", UPGRADE_DESKTOP_IMAGE_ERROR);
    }
    const assistant = this.runtime.store.assistant(input.assistantId);
    if (!assistant) {
      throw new DesktopScreenError(404, "assistant_not_found", "助手不存在。");
    }
    if (input.kind !== "named" && input.kind !== "ephemeral") {
      throw new DesktopScreenError(400, "invalid_kind", "屏幕类型只能是 named 或 ephemeral。");
    }
    const loginIsolation: DesktopLoginIsolation = input.loginIsolation ?? "shared";
    if (loginIsolation !== "shared" && loginIsolation !== "isolated") {
      throw new DesktopScreenError(400, "invalid_isolation", "登录隔离方式只能是 shared 或 isolated。");
    }

    let name: string | undefined;
    if (input.name !== undefined) {
      if (typeof input.name !== "string" || input.name.includes("\0")) {
        throw new DesktopScreenError(400, "invalid_name", "屏幕名称无效。");
      }
      const trimmed = input.name.trim();
      if (trimmed) {
        if (charLength(trimmed) > 40) {
          throw new DesktopScreenError(400, "invalid_name", "屏幕名称不能超过 40 字。");
        }
        name = trimmed;
      }
    }
    if (input.kind === "named" && !name) {
      throw new DesktopScreenError(400, "invalid_name", "长期屏幕名称须为 1–40 字。");
    }

    let purpose: string | undefined;
    if (input.purpose !== undefined) {
      if (typeof input.purpose !== "string" || input.purpose.includes("\0")) {
        throw new DesktopScreenError(400, "invalid_purpose", "屏幕用途说明无效。");
      }
      const trimmed = input.purpose.trim();
      if (trimmed) {
        if (charLength(trimmed) > 120) {
          throw new DesktopScreenError(400, "invalid_purpose", "屏幕用途说明不能超过 120 字。");
        }
        purpose = trimmed;
      }
    }

    const activeAssistants = new Set(this.runtime.store.assistants().map((a) => a.id));
    const activeRecords = [...this.screens.values()].filter(
      (record) => record.status === "active" && record.kind !== "primary" && activeAssistants.has(record.assistantId),
    );
    const quotas = this.quotas();
    if (input.kind === "named") {
      const assistantNamed = activeRecords.filter((r) => r.kind === "named" && r.assistantId === input.assistantId);
      if (assistantNamed.length >= quotas.namedPerAssistant) {
        const list = assistantNamed.map((r) => this.formatScreenSummary(r)).join("、");
        throw new DesktopScreenError(
          409,
          "quota_exceeded",
          `该助手的长期屏幕数量已达上限（${quotas.namedPerAssistant} 块），请复用或关闭现有屏幕：${list}。`,
        );
      }
      const globalNamed = activeRecords.filter((r) => r.kind === "named");
      if (globalNamed.length >= quotas.namedGlobal) {
        throw new DesktopScreenError(
          409,
          "quota_exceeded",
          `全局长期屏幕数量已达上限（${quotas.namedGlobal} 块），请先关闭不再使用的长期屏幕。`,
        );
      }
    } else {
      const assistantEphemeral = activeRecords.filter((r) => r.kind === "ephemeral" && r.assistantId === input.assistantId);
      if (assistantEphemeral.length >= quotas.ephemeralPerAssistant) {
        const list = assistantEphemeral.map((r) => this.formatScreenSummary(r)).join("、");
        throw new DesktopScreenError(
          409,
          "quota_exceeded",
          `该助手的并发临时屏幕数量已达上限（${quotas.ephemeralPerAssistant} 块），当前占用：${list}。`,
        );
      }
      const globalEphemeral = activeRecords.filter((r) => r.kind === "ephemeral");
      if (globalEphemeral.length >= quotas.ephemeralGlobal) {
        const list = globalEphemeral.map((r) => this.formatScreenSummary(r)).join("、");
        throw new DesktopScreenError(
          409,
          "quota_exceeded",
          `全局并发临时屏幕数量已达上限（${quotas.ephemeralGlobal} 块），当前占用：${list}。`,
        );
      }
    }

    const record: StoredDesktopScreen = {
      id: this.generateId(input.kind),
      assistantId: input.assistantId,
      kind: input.kind,
      ...(name !== undefined ? { name } : {}),
      ...(purpose !== undefined ? { purpose } : {}),
      loginIsolation,
      ...(input.owner !== undefined ? { owner: cloneOwner(input.owner) } : {}),
      ...(input.instanceId !== undefined ? { instanceId: input.instanceId } : {}),
      status: "active",
      createdAt: new Date().toISOString(),
    };
    this.screens.set(record.id, record);
    this.save();
    this.runtime.desktopEvents?.emit();
    return toMeta(record);
  }

  private screenTitle(meta: DesktopScreenMeta): string {
    if (meta.name) return trimTitle(meta.name);
    const assistant = this.runtime.store.assistant(meta.assistantId);
    return trimTitle(assistant?.name || meta.id);
  }

  private isJobLive(jobId: string): boolean {
    if (this.runtime.jobs?.isActive(jobId)) return true;
    const job = this.runtime.store.job(jobId);
    return Boolean(job && LIVE_JOB_STATUSES.has(job.status));
  }

  private hasActiveJobOnScreen(screenId: string, ignoreJobId?: string): Job | undefined {
    for (const job of this.runtime.store.jobs()) {
      if (ignoreJobId && job.id === ignoreJobId) continue;
      if (!LIVE_JOB_STATUSES.has(job.status) && !this.runtime.jobs?.isActive(job.id)) continue;
      if (job.desktop?.screenId === screenId) return job;
      if (job.desktop?.mode === "primary" && this.primaryScreenId(job.assistantId) === screenId) return job;
    }
    const stored = this.screens.get(screenId);
    if (stored?.status === "active" && stored.owner?.kind === "job") {
      if ((!ignoreJobId || stored.owner.jobId !== ignoreJobId) && this.isJobLive(stored.owner.jobId)) {
        return this.runtime.store.job(stored.owner.jobId) ?? {
          id: stored.owner.jobId,
          assistantId: stored.assistantId,
          title: stored.owner.title ?? stored.owner.jobId,
          instruction: "",
          status: "running",
          createdAt: stored.createdAt,
          stats: { reads: 0, commands: 0, edits: 0 },
          activity: [],
        };
      }
    }
    return undefined;
  }

  private hasPendingLoginApproval(screenId: string): boolean {
    for (const approval of this.runtime.store.approvals()) {
      if (approval.status !== "pending" || !approval.login) continue;
      const target = approval.login.screenId ?? this.primaryScreenId(approval.assistantId);
      if (target === screenId) return true;
    }
    return false;
  }

  private describeScreenId(screenId: string): string {
    const meta = this.resolve(screenId);
    if (!meta) return screenId;
    if (meta.name) return `「${meta.name}」（${screenId}）`;
    const assistant = this.runtime.store.assistant(meta.assistantId);
    const label = meta.kind === "primary" ? `${assistant?.name ?? meta.assistantId}主屏` : "临时屏幕";
    return `${label}（${screenId}）`;
  }

  /**
   * 唤醒屏幕或启动屏幕内浏览器：
   * - 每次透传 { isolated, ephemeral, title }，彻底消除创建与首次启动竞态；
   * - 非主屏/独立登录屏在旧 desktopd 上绝不静默降级；
   * - 遇到 429 too_many_screens 时按 LRU 自动休眠 1 块完全空闲屏（仅休眠不删 profile）后重试一次。
   */
  async ensureScreenReady(
    screenId: string,
    kind: "screen" | "browser",
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const meta = this.resolve(screenId);
    if (!meta) throw new DesktopScreenError(404, "screen_not_found", "屏幕不存在。");

    if (meta.kind !== "primary" || meta.loginIsolation === "isolated") {
      if (!this.healthLoaded) {
        await this.refreshHealth(signal);
      }
      if (!this.supportsMultiScreen()) {
        throw new DesktopScreenError(409, "desktop_upgrade_required", UPGRADE_DESKTOP_IMAGE_ERROR);
      }
    }

    const path = kind === "browser"
      ? `/api/screens/${encodeURIComponent(screenId)}/browser/start`
      : `/api/screens/${encodeURIComponent(screenId)}/start`;
    const payload = JSON.stringify({
      isolated: meta.loginIsolation === "isolated",
      ephemeral: meta.kind === "ephemeral",
      ...(meta.kind !== "ephemeral" && this.supportsKeepRunning() ? { keepRunning: this.isKeepRunning(screenId) } : {}),
      title: this.screenTitle(meta),
    });
    const invoke = async (): Promise<Record<string, unknown>> => {
      const response = await this.runtime.desktop.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
        signal,
      });
      const text = await response.text();
      if (!text.trim()) return {};
      try { return JSON.parse(text) as Record<string, unknown>; } catch { return {}; }
    };

    try {
      return await invoke();
    } catch (error) {
      if (!(error instanceof DesktopHttpError) || (error.status !== 429 && error.code !== "too_many_screens")) {
        throw error;
      }
      const { victim, remoteScreens } = await this.pickIdleVictim(screenId, signal);
      if (!victim) {
        const running = this.runningScreenSummary(remoteScreens);
        throw new DesktopScreenError(
          429,
          "too_many_screens",
          `云桌面同时运行的屏幕已达上限，且当前运行中的屏幕均在使用中，无法自动休眠让位${running ? `（运行中：${running}）` : ""}。请先关闭或停止不再使用的屏幕后再试。`,
        );
      }
      // 仅休眠（stop），绝不删 profile
      await this.runtime.desktop.request(`/api/screens/${encodeURIComponent(victim.id)}/stop`, {
        method: "POST",
        signal,
      });
      try {
        return await invoke();
      } catch (retryError) {
        if (retryError instanceof DesktopHttpError && (retryError.status === 429 || retryError.code === "too_many_screens")) {
          const running = this.runningScreenSummary(remoteScreens);
          throw new DesktopScreenError(
            429,
            "too_many_screens",
            `自动休眠空闲屏幕 ${this.describeScreenId(victim.id)} 后仍达同时运行屏幕上限${running ? `（运行中：${running}）` : ""}，请稍后重试。`,
          );
        }
        throw retryError;
      }
    }
  }

  private runningScreenSummary(screens?: DesktopScreen[]): string {
    const list = (screens ?? this.runtime.desktopEvents.screens).filter((s) => s.running);
    return list.map((s) => {
      const base = this.describeScreenId(s.id);
      const reasons: string[] = [];
      if (s.keepRunning || this.isKeepRunning(s.id)) {
        reasons.push("保持运行");
      }
      if ((s.managedAppsRunning ?? 0) > 0) {
        const names = s.managedAppNames?.length ? `：${s.managedAppNames.join("、")}` : "";
        reasons.push(`常驻应用 ${s.managedAppsRunning} 个${names}`);
      }
      return reasons.length > 0 ? `${base}[${reasons.join("、")}]` : base;
    }).join("、");
  }

  /** 挑选 1 块运行中且完全空闲（无观看者、未开启保持运行、无常驻应用、无活跃任务/CDP、未被接管、无待答登录卡）的最久未活动屏幕。 */
  private async pickIdleVictim(
    targetScreenId: string,
    signal?: AbortSignal,
  ): Promise<{ victim?: DesktopScreen; remoteScreens: DesktopScreen[] }> {
    let remoteScreens: DesktopScreen[] | undefined;
    try {
      const health = await this.refreshHealth(signal);
      remoteScreens = health.screens;
    } catch {
      remoteScreens = undefined;
    }
    const candidatesSource = remoteScreens ?? this.runtime.desktopEvents.screens;
    const usersByScreen = desktopScreenUsers(this.runtime);
    const eligible = candidatesSource.filter((screen) => {
      if (!screen.running || screen.id === targetScreenId) return false;
      if (screen.viewers > 0) return false;
      if (screen.keepRunning || this.isKeepRunning(screen.id)) return false;
      if ((screen.managedAppsRunning ?? 0) > 0) return false;
      if (this.runtime.desktopControl.state("", screen.id).taken) return false;
      if ((usersByScreen[screen.id]?.length ?? 0) > 0) return false;
      if (this.hasActiveJobOnScreen(screen.id)) return false;
      if (this.hasPendingLoginApproval(screen.id)) return false;
      return true;
    });
    eligible.sort((a, b) => activityMs(a) - activityMs(b) || a.id.localeCompare(b.id));
    return { victim: eligible[0], remoteScreens: candidatesSource };
  }

  private clearBindingsForScreens(screenIds: Set<string>, assistantId?: string): boolean {
    let persistedChanged = false;
    for (const [key, value] of this.ephemeralSessionBindings) {
      if (screenIds.has(value) || (assistantId && (key === assistantId || key.startsWith(`${assistantId}@`)))) {
        this.ephemeralSessionBindings.delete(key);
      }
    }
    for (const [key, value] of this.sessionBindings) {
      if (screenIds.has(value) || (assistantId && (key === assistantId || key.startsWith(`${assistantId}@`)))) {
        this.sessionBindings.delete(key);
        persistedChanged = true;
      }
    }
    return persistedChanged;
  }

  private removeTombstone(screenId: string): void {
    const current = this.screens.get(screenId);
    if (!current || current.status !== "deleting") return;
    this.screens.delete(screenId);
    this.save();
  }

  private async tryDeleteRemote(screenId: string, force = false): Promise<boolean> {
    const path = `/api/screens/${encodeURIComponent(screenId)}${force ? "?force=1" : ""}`;
    try {
      await this.runtime.desktop.request(path, { method: "DELETE" });
      this.removeTombstone(screenId);
      return true;
    } catch (error) {
      if (error instanceof DesktopHttpError && error.status === 404) {
        this.removeTombstone(screenId);
        return true;
      }
      return false;
    }
  }

  /**
   * 删除屏幕：
   * 1. 拒绝删除活跃助手主屏（除非 allowPrimary: true）；
   * 2. 检查镜像删除能力（离线允许落 deleting tombstone，已连旧镜像则诚实报错）；
   * 3. 校验无运行中常驻应用、无活跃任务、无 CDP 占用、无待答登录审批卡、无他人接管（允许释放当前操作者自己的锁）；
   * 4. 清理接管锁、内存脱敏凭据与会话绑定，写入 deleting tombstone 并广播事件；
   * 5. 尝试远程 DELETE /api/screens/:id（force 时带 ?force=1；200/404 清除 tombstone，离线/网络失败保留待重连补删）。
   */
  async deleteScreen(screenId: string, options: DeleteDesktopScreenOptions = {}): Promise<DeleteDesktopScreenResult> {
    const meta = this.resolve(screenId);
    if (!meta) {
      throw new DesktopScreenError(404, "screen_not_found", "屏幕不存在。");
    }
    if (meta.kind === "primary" && !options.allowPrimary) {
      throw new DesktopScreenError(409, "cannot_delete_primary", "默认主屏不能删除。");
    }

    const allowCascadeEphemeralApps = Boolean(options.allowStopEphemeralApps && meta.kind === "ephemeral");

    if (!options.force) {
      let remoteScreens: DesktopScreen[] | undefined;
      if ((!this.healthLoaded || this.hasCapability("desktop-apps")) && this.isDesktopConfigured()) {
        try {
          remoteScreens = (await this.refreshHealth()).screens;
        } catch {
          // desktopd 离线或暂不可达：允许走离线 tombstone 队列，待重连后 reconcile 补删
        }
      }
      if (this.healthLoaded && !this.hasCapability("screen-delete")) {
        throw new DesktopScreenError(409, "desktop_upgrade_required", UPGRADE_DESKTOP_IMAGE_ERROR);
      }

      if (!allowCascadeEphemeralApps) {
        const liveScreen = (remoteScreens ?? this.runtime.desktopEvents.screens).find((s) => s.id === screenId);
        if ((liveScreen?.managedAppsRunning ?? 0) > 0) {
          const names = liveScreen?.managedAppNames?.length ? `（${liveScreen.managedAppNames.join("、")}）` : "";
          throw new DesktopScreenError(
            409,
            "screen_has_managed_apps",
            `屏幕上仍有 ${liveScreen!.managedAppsRunning} 个运行中的常驻应用${names}，请先停掉后再删除。`,
          );
        }
      }

      const activeJob = this.hasActiveJobOnScreen(screenId, options.ignoreJobId);
      if (activeJob) {
        throw new DesktopScreenError(409, "screen_in_use", `屏幕正在被任务「${activeJob.title}」使用，请等任务结束后再删除。`);
      }

      const connections = activeDesktopScreenConnections(this.runtime, screenId)
        .filter((user) => !options.ignoreJobId || user.jobId !== options.ignoreJobId);
      if (connections.length > 0) {
        throw new DesktopScreenError(409, "screen_in_use", "屏幕当前有正在连接的浏览器会话，请先结束后再删除。");
      }

      if (this.hasPendingLoginApproval(screenId)) {
        throw new DesktopScreenError(409, "screen_in_use", "屏幕上有待处理的登录确认卡，请先处理完再删除。");
      }

      const control = this.runtime.desktopControl.state(options.allowReleaseClient ?? "", screenId);
      if (control.taken && (!options.allowReleaseClient || !control.mine)) {
        throw new DesktopScreenError(409, "screen_taken", "另一位用户正在接管该屏幕，请等对方交还后再删除。");
      }
    }

    this.runtime.desktopControl.clearScreen(screenId);
    clearFilledSecrets(this.runtime, screenId);
    this.clearBindingsForScreens(new Set([screenId]));
    this.keepRunningScreens.delete(screenId);
    this.keepRunningVersion.set(screenId, (this.keepRunningVersion.get(screenId) ?? 0) + 1);

    const now = new Date().toISOString();
    const existing = this.screens.get(screenId);
    const forceDelete = Boolean(options.force || allowCascadeEphemeralApps || existing?.forceDelete);
    const tombstone: StoredDesktopScreen = existing
      ? { ...existing, status: "deleting", deletingSince: existing.deletingSince ?? now, ...(forceDelete ? { forceDelete: true } : {}) }
      : {
          id: screenId,
          assistantId: meta.assistantId,
          kind: meta.kind,
          ...(meta.name !== undefined ? { name: meta.name } : {}),
          ...(meta.purpose !== undefined ? { purpose: meta.purpose } : {}),
          loginIsolation: meta.loginIsolation,
          ...(meta.owner !== undefined ? { owner: cloneOwner(meta.owner) } : {}),
          ...(meta.instanceId !== undefined ? { instanceId: meta.instanceId } : {}),
          status: "deleting",
          createdAt: meta.createdAt ?? now,
          deletingSince: now,
          ...(forceDelete ? { forceDelete: true } : {}),
        };
    this.screens.set(screenId, tombstone);
    this.save();
    this.runtime.desktopEvents?.emit();

    let remoteDeleted = false;
    if (this.hasCapability("screen-delete")) {
      remoteDeleted = await this.tryDeleteRemote(screenId, forceDelete);
    }
    return { deleted: true, remoteDeleted };
  }

  /**
   * 进程启动恢复（必须在 jobs.recover() 之后执行）：
   * - 清理所属助手已不存在的残留屏；
   * - 清理死亡/已完成任务的 ephemeral 屏；
   * - 保护仍有 pending 登录审批卡的会话临时屏，无登录卡的会话临时屏标为 deleting；
   * - 清理失效的 sessionBindings，保留未完成的 deleting tombstone 等待 reconcile 补删。
   */
  recover(): void {
    const now = new Date().toISOString();
    const activeAssistants = new Set(this.runtime.store.assistants().map((a) => a.id));
    const pendingLoginScreens = new Set<string>();
    for (const approval of this.runtime.store.approvals()) {
      if (approval.status !== "pending" || !approval.login) continue;
      pendingLoginScreens.add(approval.login.screenId ?? this.primaryScreenId(approval.assistantId));
    }

    let changed = false;
    const removedScreenIds = new Set<string>();
    for (const [id, record] of this.screens) {
      if (record.status === "deleting") {
        if (!record.deletingSince) {
          record.deletingSince = now;
          changed = true;
        }
        continue;
      }
      if (!activeAssistants.has(record.assistantId)) {
        record.status = "deleting";
        record.deletingSince = now;
        record.forceDelete = true;
        removedScreenIds.add(id);
        changed = true;
        continue;
      }
      if (record.kind === "ephemeral") {
        if (record.owner?.kind === "job") {
          if (!this.isJobLive(record.owner.jobId)) {
            record.status = "deleting";
            record.deletingSince = now;
            record.forceDelete = true;
            removedScreenIds.add(id);
            changed = true;
            const job = this.runtime.store.job(record.owner.jobId);
            if (job?.desktop?.mode === "ephemeral" && job.desktop.screenId === id && !job.desktop.destroyedAt) {
              this.runtime.store.saveJob({ ...job, desktop: { ...job.desktop, destroyedAt: now } });
            }
          }
        } else if (!pendingLoginScreens.has(id)) {
          record.status = "deleting";
          record.deletingSince = now;
          record.forceDelete = true;
          removedScreenIds.add(id);
          changed = true;
        }
      }
    }

    this.ephemeralSessionBindings.clear();
    if (removedScreenIds.size > 0 && this.clearBindingsForScreens(removedScreenIds)) {
      changed = true;
    }
    for (const [key, screenId] of this.sessionBindings) {
      if (!this.resolve(screenId)) {
        this.sessionBindings.delete(key);
        changed = true;
      }
    }
    for (const screenId of [...this.keepRunningScreens]) {
      const meta = this.resolve(screenId);
      if (!meta || meta.kind === "ephemeral") {
        this.keepRunningScreens.delete(screenId);
        changed = true;
      }
    }

    if (changed) {
      this.save();
      this.runtime.desktopEvents?.emit();
    }
    if (this.runtime.desktopEvents?.connected && (this.hasCapability("screen-delete") || this.supportsKeepRunning())) {
      void this.reconcile();
    }
  }

  /**
   * desktopd 连通后同步对账：
   * - 逐一补删 deleting tombstone；
   * - 清扫 desktopd 侧存在但 Hob 未知且已停止/超时的孤儿临时屏。
   */
  async reconcile(remoteScreens?: DesktopScreen[]): Promise<void> {
    if (remoteScreens) this.pendingReconcileScreens = remoteScreens;
    if (this.reconcileInFlight) {
      this.reconcileQueued = true;
      return this.reconcileInFlight;
    }
    this.reconcileInFlight = (async () => {
      do {
        this.reconcileQueued = false;
        const snapshot = this.pendingReconcileScreens;
        this.pendingReconcileScreens = undefined;
        await this.runReconcilePass(snapshot);
      } while (this.reconcileQueued);
    })().finally(() => {
      this.reconcileInFlight = undefined;
    });
    return this.reconcileInFlight;
  }

  private async runReconcilePass(remoteScreens?: DesktopScreen[]): Promise<void> {
    const activePrimaryIds = new Set(this.runtime.store.assistants().map((a) => this.primaryScreenId(a.id)));
    const deletedInThisPass = new Set<string>();

    if (this.hasCapability("screen-delete")) {
      const tombstones = [...this.screens.values()]
        .filter((record) => record.status === "deleting")
        .map((record) => ({ id: record.id, kind: record.kind, forceDelete: Boolean(record.forceDelete) }));
      for (const item of tombstones) {
        if (item.kind === "primary" && activePrimaryIds.has(item.id)) {
          // 同 ID 助手已重新活跃：丢弃过期主屏 tombstone，绝不误删现役主屏
          this.removeTombstone(item.id);
          continue;
        }
        if (await this.tryDeleteRemote(item.id, item.forceDelete)) {
          deletedInThisPass.add(item.id);
        }
      }
    }

    const observed = remoteScreens ?? this.runtime.desktopEvents.screens;

    // 同步主屏/长期屏的「保持运行」设置：跨 Hob 与 desktopd 各自重启保持一致
    if (this.supportsKeepRunning()) {
      const observedById = new Map(observed.map((screen) => [screen.id, screen]));
      for (const screenId of [...this.keepRunningScreens]) {
        if (this.keepRunningLocks.has(screenId)) continue;
        const meta = this.resolve(screenId);
        if (!meta || meta.kind === "ephemeral") continue;
        if (observedById.get(screenId)?.keepRunning === true) continue;
        const verBefore = this.keepRunningVersion.get(screenId) ?? 0;
        await this.withKeepRunningLock(screenId, async () => {
          if ((this.keepRunningVersion.get(screenId) ?? 0) !== verBefore) return;
          if (!this.keepRunningScreens.has(screenId)) return;
          const latestMeta = this.resolve(screenId);
          if (!latestMeta || latestMeta.kind === "ephemeral") return;
          await this.runtime.desktop.request(`/api/screens/${encodeURIComponent(screenId)}/keep-running`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              keepRunning: true,
              isolated: latestMeta.loginIsolation === "isolated",
              ephemeral: false,
              title: this.screenTitle(latestMeta),
            }),
            signal: AbortSignal.timeout(10_000),
          }).catch(() => undefined);
        });
      }

      let absorbed = false;
      for (const screen of observed) {
        if (screen.keepRunning !== true || screen.ephemeral) continue;
        if (this.keepRunningScreens.has(screen.id) || this.keepRunningLocks.has(screen.id)) continue;
        // 仅当本进程从未显式变更过该屏的 keepRunning 时才从 desktopd 吸收（如 Hob 重建数据目录而 desktopd 保留了设置）
        if ((this.keepRunningVersion.get(screen.id) ?? 0) > 0) continue;
        const meta = this.resolve(screen.id);
        if (!meta || meta.kind === "ephemeral") continue;
        this.keepRunningScreens.add(screen.id);
        absorbed = true;
      }
      if (absorbed) {
        this.save();
        this.runtime.desktopEvents?.emit();
      }
    }

    if (!this.hasCapability("screen-delete") || !observed.length) return;

    const knownIds = new Set<string>([...this.screens.keys(), ...activePrimaryIds, ...deletedInThisPass]);
    const usersByScreen = desktopScreenUsers(this.runtime);
    const nowMs = Date.now();
    for (const screen of observed) {
      if (!screen.ephemeral || knownIds.has(screen.id)) continue;
      if (screen.viewers > 0) continue;
      if ((screen.managedAppsRunning ?? 0) > 0) continue;
      if (this.runtime.desktopControl.state("", screen.id).taken) continue;
      if ((usersByScreen[screen.id]?.length ?? 0) > 0) continue;
      const stale = !screen.running
        || (screen.lastActiveAt !== null && nowMs - activityMs(screen) >= ORPHAN_EPHEMERAL_STALE_MS);
      if (!stale) continue;
      await this.runtime.desktop.request(`/api/screens/${encodeURIComponent(screen.id)}`, { method: "DELETE" })
        .catch(() => undefined);
    }
  }

  /**
   * 助手归档时清理该助手的主屏与全部扩展屏：
   * - 释放接管锁、内存脱敏凭据与会话绑定；
   * - 将主屏与扩展屏转入 deleting tombstone 并尝试远程删除；
   * - desktopd 离线或旧镜像时保留 tombstone，绝不阻断助手归档。
   */
  async cleanupAssistant(assistantId: string): Promise<void> {
    const primaryId = this.primaryScreenId(assistantId);
    const ownedRecords = [...this.screens.values()].filter((record) => record.assistantId === assistantId);
    const screenIds = new Set<string>([primaryId, ...ownedRecords.map((r) => r.id)]);

    let keepChanged = false;
    for (const id of screenIds) {
      this.runtime.desktopControl.clearScreen(id);
      clearFilledSecrets(this.runtime, id);
      if (this.keepRunningScreens.delete(id)) {
        keepChanged = true;
        this.keepRunningVersion.set(id, (this.keepRunningVersion.get(id) ?? 0) + 1);
      }
    }
    const bindingsChanged = this.clearBindingsForScreens(screenIds, assistantId) || keepChanged;

    const desktopConfigured = this.isDesktopConfigured();
    if (!desktopConfigured && ownedRecords.length === 0) {
      if (bindingsChanged) this.save();
      return;
    }

    const now = new Date().toISOString();
    for (const record of ownedRecords) {
      record.status = "deleting";
      record.deletingSince ??= now;
      record.forceDelete = true;
    }
    if (desktopConfigured && !this.screens.has(primaryId)) {
      this.screens.set(primaryId, {
        id: primaryId,
        assistantId,
        kind: "primary",
        loginIsolation: "shared",
        status: "deleting",
        createdAt: now,
        deletingSince: now,
        forceDelete: true,
      });
    }

    this.save();
    this.runtime.desktopEvents?.emit();

    if (desktopConfigured && !this.healthLoaded) {
      try {
        await this.refreshHealth();
      } catch {
        // 离线时保留 tombstone，待重连后 reconcile 补删
      }
    }

    if (this.hasCapability("screen-delete")) {
      for (const id of screenIds) {
        if (this.screens.get(id)?.status === "deleting") {
          await this.tryDeleteRemote(id, true);
        }
      }
    }
  }
}
