// 定期清理与存储空间统计：任务工作目录（按保留天数 + 占用/磁盘剩余水位）、缓存、迁移备份。
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statfsSync,
  unlinkSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { Cron } from "croner";
import {
  CLEANUP_BACKUP_DAYS,
  CLEANUP_CACHE_DAYS,
  CLEANUP_CACHE_MAX_BYTES,
  cleanupSettings,
} from "../../shared/cleanup.ts";
import type {
  CleanupRunResult,
  Job,
  JobStatus,
  StorageCategory,
  StorageCategoryKey,
  StorageStats,
} from "../../shared/types.ts";
import { archiveAssistantsDir, assistantAppsPath, systemDir } from "./config.ts";
import { isCurrentLayout } from "./layout.ts";
import type { Bus } from "./bus.ts";
import type { SettingsStore } from "./settings.ts";
import type { Store } from "./store.ts";

const ENDED_STATUSES = new Set<JobStatus>(["done", "failed", "stuck", "stopped"]);
const DAY_MS = 86_400_000;
const GB_BYTES = 1024 * 1024 * 1024;
const STARTUP_DELAY_MS = 5 * 60_000;
const HOURLY_CRON = "0 * * * *";
const BACKUP_PREFIX = "backup-v1-";
const BACKUP_MARKER = ".hob-backup.json";
const STATE_FILE = "storage-stats.json";
const YIELD_EVERY = 128;

export interface DiskStats {
  totalBytes: number;
  freeBytes: number;
}

export type DiskStatsFn = (path: string) => DiskStats;

export interface CleanupServiceOptions {
  home: string;
  store: Store;
  settings: SettingsStore;
  bus?: Bus;
  now?: () => number;
  diskStats?: DiskStatsFn;
  log?: (line: string) => void;
  isJobActive?: (jobId: string) => boolean;
  isCacheBusy?: (entryName: string) => boolean;
  startupDelayMs?: number;
  appDirs?: () => string[];
}

interface EntryMeasure {
  bytes: number;
  latestMtimeMs: number;
}

interface CleanupLogItem {
  jobId: string;
  bytes: number;
  reason: "age" | "disk";
}

function yieldLoop(): Promise<void> {
  return new Promise((resolvePromise) => setImmediate(resolvePromise));
}

export function defaultDiskStats(target: string): DiskStats {
  let probe = resolve(target);
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const stats = statfsSync(probe);
  const bsize = Number(stats.bsize);
  return {
    totalBytes: Number(stats.blocks) * bsize,
    freeBytes: Number(stats.bavail) * bsize,
  };
}

function safeRealpath(target: string): string | undefined {
  try {
    return realpathSync(target);
  } catch {
    return undefined;
  }
}

function isSameOrInside(parent: string, child: string): boolean {
  return child === parent || child.startsWith(`${parent}${sep}`);
}

/** 递归统计路径体积和最新修改时间；严格使用 lstatSync，不跟随符号链接。 */
async function measureEntry(target: string): Promise<EntryMeasure> {
  let rootStat;
  try {
    rootStat = lstatSync(target);
  } catch {
    return { bytes: 0, latestMtimeMs: 0 };
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    return { bytes: rootStat.size, latestMtimeMs: rootStat.mtimeMs };
  }

  let bytes = 0;
  let latestMtimeMs = rootStat.mtimeMs;
  let visited = 0;
  const stack = [target];

  while (stack.length) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.mtimeMs > latestMtimeMs) latestMtimeMs = st.mtimeMs;
      if (st.isSymbolicLink() || !st.isDirectory()) {
        bytes += st.size;
      } else {
        stack.push(full);
      }
      visited += 1;
      if (visited % YIELD_EVERY === 0) await yieldLoop();
    }
  }
  return { bytes, latestMtimeMs };
}

/** 安全删除树：绝不跟随符号链接，只删真实路径或符号链接本身。返回实际释放的字节数。 */
async function safeRemoveTree(target: string): Promise<number> {
  let st;
  try {
    st = lstatSync(target);
  } catch {
    return 0;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    try {
      unlinkSync(target);
      return st.size;
    } catch {
      return 0;
    }
  }
  let freed = 0;
  let entries;
  try {
    entries = readdirSync(target, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    freed += await safeRemoveTree(join(target, entry.name));
  }
  try {
    rmdirSync(target);
  } catch {
    // 忽略目录已被移走或非空
  }
  return freed;
}

// 校验任务自己的 work 目录确实在 HOB_HOME/(archive/)assistants/<id>/jobs/<jobId>/work 下。
function verifyJobWorkPath(realHome: string, workPath: string, jobId: string): string | undefined {
  let st;
  try {
    st = lstatSync(workPath);
  } catch {
    return undefined;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
  const realWork = safeRealpath(workPath);
  if (!realWork) return undefined;
  const rel = relative(realHome, realWork);
  if (!rel || rel.startsWith("..") || rel.startsWith(sep)) return undefined;
  const parts = rel.split(sep);
  const validLive =
    parts.length === 5
    && parts[0] === "assistants"
    && Boolean(parts[1])
    && parts[2] === "jobs"
    && parts[3] === jobId
    && parts[4] === "work";
  const validArchived =
    parts.length === 6
    && parts[0] === "archive"
    && parts[1] === "assistants"
    && Boolean(parts[2])
    && parts[3] === "jobs"
    && parts[4] === jobId
    && parts[5] === "work";
  return validLive || validArchived ? realWork : undefined;
}

/** 收集任务所有轮次交付文件与报告路径，并算出 work/ 内应保留的文件集合与祖先目录集合。 */
function preservedTargetsInWork(job: Job, realWork: string): {
  exactPaths: Set<string>;
  ancestorDirs: Set<string>;
} {
  const candidates: string[] = [];
  if (job.reportPath) candidates.push(job.reportPath);
  if (job.files) candidates.push(...job.files);
  for (const round of job.rounds ?? []) {
    if (round.reportPath) candidates.push(round.reportPath);
    if (round.files) candidates.push(...round.files);
  }
  const exactPaths = new Set<string>();
  const ancestorDirs = new Set<string>();

  for (const raw of candidates) {
    const resolved = resolve(raw);
    let st;
    try {
      st = lstatSync(resolved);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    const real = safeRealpath(resolved);
    if (!real || !isSameOrInside(realWork, real) || real === realWork) continue;
    exactPaths.add(real);
    let cursor = dirname(real);
    while (cursor.length >= realWork.length && isSameOrInside(realWork, cursor)) {
      ancestorDirs.add(cursor);
      if (cursor === realWork) break;
      cursor = dirname(cursor);
    }
  }
  return { exactPaths, ancestorDirs };
}

/** 清理单个任务工作目录：保留交付文件，其余删掉。 */
async function cleanWorkDirectory(realWork: string, job: Job): Promise<number> {
  const { exactPaths, ancestorDirs } = preservedTargetsInWork(job, realWork);
  if (!exactPaths.size) {
    return safeRemoveTree(realWork);
  }

  let freed = 0;
  const walkAndDelete = async (dir: string, preservedParent: boolean): Promise<boolean> => {
    if (preservedParent) return true;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    let keptAny = false;
    for (const entry of entries) {
      const full = join(dir, entry.name);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        try {
          unlinkSync(full);
          freed += st.size;
        } catch {
          // ignore
        }
        continue;
      }
      if (exactPaths.has(full)) {
        keptAny = true;
        continue;
      }
      if (st.isDirectory()) {
        const childKept = await walkAndDelete(full, false);
        if (childKept || ancestorDirs.has(full)) {
          keptAny = true;
        } else {
          try {
            rmdirSync(full);
          } catch {
            keptAny = true;
          }
        }
      } else {
        try {
          unlinkSync(full);
          freed += st.size;
        } catch {
          keptAny = true;
        }
      }
    }
    return keptAny;
  };

  await walkAndDelete(realWork, false);
  return freed;
}

/** 读所有助手 apps.json 中登记的应用目录。 */
function readRegisteredAppDirs(home: string): string[] {
  const dirs: string[] = [];
  const roots = [join(home, "assistants")];
  const archived = archiveAssistantsDir(home);
  if (existsSync(archived)) {
    try {
      for (const folder of readdirSync(archived)) {
        const file = join(archived, folder, "apps.json");
        if (existsSync(file)) addAppDirsFromFile(file, dirs);
      }
    } catch {
      // ignore
    }
  }
  for (const root of roots) {
    if (!existsSync(root)) continue;
    try {
      for (const id of readdirSync(root)) {
        addAppDirsFromFile(assistantAppsPath(home, id), dirs);
      }
    } catch {
      // ignore
    }
  }
  return dirs;
}

function addAppDirsFromFile(file: string, out: string[]): void {
  if (!existsSync(file)) return;
  try {
    const list = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (item && typeof item === "object" && typeof (item as { dir?: unknown }).dir === "string") {
        const raw = (item as { dir: string }).dir.trim();
        if (raw) out.push(raw);
      }
    }
  } catch {
    // ignore malformed apps.json
  }
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

function fmtMb(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export class CleanupService {
  private startupTimer?: ReturnType<typeof setTimeout>;
  private cron?: Cron;
  private cleanupPromise?: Promise<CleanupRunResult>;
  private statsPromise?: Promise<StorageStats>;
  private cachedStats?: StorageStats;

  constructor(private readonly options: CleanupServiceOptions) {
    this.cachedStats = this.loadCachedStats();
  }

  private get home(): string {
    return this.options.home;
  }

  private get now(): () => number {
    return this.options.now ?? (() => Date.now());
  }

  private get diskStats(): DiskStatsFn {
    return this.options.diskStats ?? defaultDiskStats;
  }

  private get log(): (line: string) => void {
    return this.options.log ?? ((line) => console.log(line));
  }

  private get statePath(): string {
    return join(systemDir(this.home), STATE_FILE);
  }

  private loadCachedStats(): StorageStats | undefined {
    try {
      const raw = JSON.parse(readFileSync(this.statePath, "utf8")) as StorageStats;
      if (raw && typeof raw === "object" && typeof raw.computedAt === "string" && Array.isArray(raw.categories)) {
        return { ...raw, cleaning: false };
      }
    } catch {
      // 不存在或损坏时重新算
    }
    return undefined;
  }

  private saveCachedStats(stats: StorageStats): void {
    const clean: StorageStats = { ...stats, cleaning: false };
    this.cachedStats = clean;
    try {
      writeJsonAtomic(this.statePath, clean);
    } catch (error) {
      console.error("保存存储空间统计缓存失败：", error);
    }
  }

  start(): void {
    if (this.cron || this.startupTimer) return;
    const delay = this.options.startupDelayMs ?? STARTUP_DELAY_MS;
    this.startupTimer = setTimeout(() => {
      this.startupTimer = undefined;
      void this.runAuto().catch((error) => console.error("定期清理失败：", error));
    }, delay);
    this.startupTimer.unref?.();

    const timezone = this.options.settings.settings.general.timezone;
    this.cron = new Cron(HOURLY_CRON, { timezone }, () => {
      void this.runAuto().catch((error) => console.error("定期清理失败：", error));
    });
  }

  stop(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = undefined;
    }
    if (this.cron) {
      this.cron.stop();
      this.cron = undefined;
    }
  }

  reload(): void {
    if (!this.cron) return;
    this.cron.stop();
    const timezone = this.options.settings.settings.general.timezone;
    this.cron = new Cron(HOURLY_CRON, { timezone }, () => {
      void this.runAuto().catch((error) => console.error("定期清理失败：", error));
    });
  }

  isCleaning(): boolean {
    return Boolean(this.cleanupPromise);
  }

  isRefreshingStats(): boolean {
    return Boolean(this.statsPromise);
  }

  /** 非阻塞读取缓存中的存储占用；若尚未统计过则触发后台统计。 */
  storageView(): { stats: StorageStats | null; refreshing: boolean } {
    if (!this.cachedStats && !this.statsPromise) {
      void this.refreshStats().catch((error) => console.error("后台统计存储空间失败：", error));
    }
    return {
      stats: this.cachedStats ? { ...this.cachedStats, cleaning: Boolean(this.cleanupPromise) } : null,
      refreshing: Boolean(this.statsPromise),
    };
  }

  async refreshStats(): Promise<StorageStats> {
    if (this.statsPromise) return this.statsPromise;
    this.statsPromise = this.computeStorageStats().finally(() => {
      this.statsPromise = undefined;
    });
    const stats = await this.statsPromise;
    this.saveCachedStats(stats);
    const out = { ...stats, cleaning: Boolean(this.cleanupPromise) };
    this.options.bus?.emit({ type: "storage", stats: out });
    return out;
  }

  async runAuto(): Promise<CleanupRunResult | undefined> {
    if (!cleanupSettings(this.options.settings.settings).enabled) return undefined;
    return this.runCleanup("auto");
  }

  /** 执行一次清理；同时只允许一个实例运行。 */
  async runCleanup(trigger: "manual" | "auto" = "manual"): Promise<CleanupRunResult> {
    if (this.cleanupPromise) return this.cleanupPromise;
    this.cleanupPromise = this.executeCleanup(trigger).finally(() => {
      this.cleanupPromise = undefined;
    });
    if (this.cachedStats) {
      this.options.bus?.emit({ type: "storage", stats: { ...this.cachedStats, cleaning: true } });
    }
    const result = await this.cleanupPromise;
    const stats = await this.computeStorageStats(result);
    this.saveCachedStats(stats);
    this.options.bus?.emit({ type: "storage", stats });
    return result;
  }

  private async executeCleanup(trigger: "manual" | "auto"): Promise<CleanupRunResult> {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const settings = cleanupSettings(this.options.settings.settings);
    const realHome = safeRealpath(resolve(this.home)) ?? resolve(this.home);

    const jobResult = await this.cleanJobWorks(realHome, settings, nowMs, nowIso);
    const cacheResult = await this.cleanCache(realHome, nowMs);
    const backupResult = await this.cleanBackups(realHome, nowMs);

    const totalBytesFreed =
      jobResult.bytesFreed + cacheResult.bytesFreed + backupResult.bytesFreed;
    const result: CleanupRunResult = {
      at: nowIso,
      trigger,
      jobsCleaned: jobResult.items.length,
      jobBytesFreed: jobResult.bytesFreed,
      cacheEntriesRemoved: cacheResult.removed,
      cacheBytesFreed: cacheResult.bytesFreed,
      backupsRemoved: backupResult.removed,
      backupBytesFreed: backupResult.bytesFreed,
      totalBytesFreed,
    };

    const jobDesc = jobResult.items.length
      ? jobResult.items
          .map((item) => `${item.jobId}(${fmtMb(item.bytes)}, ${item.reason === "age" ? "到期" : "水位"})`)
          .join("、")
      : "无";
    this.log(
      `[cleanup] 清理完成（${trigger === "manual" ? "手动" : "定时"}）：任务目录 ${jobResult.items.length} 个（${jobDesc}），缓存 ${cacheResult.removed} 项（${fmtMb(cacheResult.bytesFreed)}），备份 ${backupResult.removed} 份（${fmtMb(backupResult.bytesFreed)}），共释放 ${fmtMb(totalBytesFreed)}`,
    );

    return result;
  }

  private protectedAppDirs(): string[] {
    const rawDirs = this.options.appDirs ? this.options.appDirs() : readRegisteredAppDirs(this.home);
    const out: string[] = [];
    for (const raw of rawDirs) {
      const resolved = resolve(raw);
      out.push(safeRealpath(resolved) ?? resolved);
    }
    return [...new Set(out)];
  }

  private async cleanJobWorks(
    realHome: string,
    settings: ReturnType<typeof cleanupSettings>,
    nowMs: number,
    nowIso: string,
  ): Promise<{ items: CleanupLogItem[]; bytesFreed: number }> {
    const appDirs = this.protectedAppDirs();
    const jobs = this.options.store.jobs();
    const ageCutoffMs = settings.jobWorkDays * DAY_MS;

    interface Candidate {
      job: Job;
      realWork: string;
      bytes: number;
      endedMs: number;
      eligible: boolean;
    }

    const candidates: Candidate[] = [];
    let totalWorkBytes = 0;

    for (const job of jobs) {
      const workPath = this.options.store.workDirPath(job.id, job.assistantId);
      let st;
      try {
        st = lstatSync(workPath);
      } catch {
        continue;
      }
      const realWork = verifyJobWorkPath(realHome, workPath, job.id);
      if (!realWork) {
        this.log(`[cleanup] 跳过异常任务工作目录（符号链接或不在受控路径下）：${workPath}${st.isSymbolicLink() ? " [symlink]" : ""}`);
        continue;
      }

      const measure = await measureEntry(realWork);
      totalWorkBytes += measure.bytes;

      const ended = ENDED_STATUSES.has(job.status);
      const active = !ended || this.options.isJobActive?.(job.id) || job.sediment?.status === "running";
      const hasApp = appDirs.some((appDir) => isSameOrInside(realWork, appDir));
      const eligible = !active && !job.keepWork && !job.workCleaned && !hasApp;
      const endedMs = Date.parse(job.endedAt ?? job.startedAt ?? job.createdAt);

      candidates.push({
        job,
        realWork,
        bytes: measure.bytes,
        endedMs: Number.isFinite(endedMs) ? endedMs : 0,
        eligible,
      });
    }

    const cleanedItems: CleanupLogItem[] = [];
    let bytesFreed = 0;
    const cleanedIds = new Set<string>();

    const performClean = async (entry: Candidate, reason: "age" | "disk"): Promise<void> => {
      // 扫描和删除之间会让出事件循环：任务可能刚被接着做或被钉住，删之前按最新记录再判断一次
      const fresh = this.options.store.job(entry.job.id);
      if (!fresh || !ENDED_STATUSES.has(fresh.status) || this.options.isJobActive?.(fresh.id) || fresh.keepWork || fresh.workCleaned) return;
      const freed = await cleanWorkDirectory(entry.realWork, fresh);
      cleanedIds.add(entry.job.id);
      cleanedItems.push({ jobId: entry.job.id, bytes: freed, reason });
      bytesFreed += freed;
      totalWorkBytes = Math.max(0, totalWorkBytes - freed);
      const latest = this.options.store.job(entry.job.id) ?? entry.job;
      const updated: Job = {
        ...latest,
        workCleaned: { at: nowIso, reason, bytes: freed },
      };
      this.options.store.saveJob(updated);
      this.options.bus?.emit({ type: "job", job: updated });
      await yieldLoop();
    };

    // 第一阶段：超过保留天数的已结束任务
    for (const entry of candidates) {
      if (!entry.eligible) continue;
      if (nowMs - entry.endedMs >= ageCutoffMs) {
        await performClean(entry, "age");
      }
    }

    // 第二阶段：工作目录合计超上限 或 磁盘剩余空间低于阈值时，按最早结束顺序清理
    const maxBytes = settings.jobWorkMaxGb * GB_BYTES;
    const isLowDisk = (): boolean => {
      try {
        const disk = this.diskStats(this.home);
        if (!disk.totalBytes || disk.totalBytes <= 0) return false;
        return (disk.freeBytes / disk.totalBytes) * 100 < settings.diskFreeMinPercent;
      } catch {
        return false;
      }
    };

    if (totalWorkBytes > maxBytes || isLowDisk()) {
      const remaining = candidates
        .filter((entry) => entry.eligible && !cleanedIds.has(entry.job.id))
        .sort((a, b) => a.endedMs - b.endedMs || a.job.createdAt.localeCompare(b.job.createdAt) || a.job.id.localeCompare(b.job.id));

      for (const entry of remaining) {
        if (totalWorkBytes <= maxBytes && !isLowDisk()) break;
        await performClean(entry, "disk");
      }
    }

    return { items: cleanedItems, bytesFreed };
  }

  private async cleanCache(realHome: string, nowMs: number): Promise<{ removed: number; bytesFreed: number }> {
    const cacheRoot = join(this.home, "cache");
    let rootStat;
    try {
      rootStat = lstatSync(cacheRoot);
    } catch {
      return { removed: 0, bytesFreed: 0 };
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return { removed: 0, bytesFreed: 0 };
    const realCache = safeRealpath(cacheRoot);
    if (!realCache || realCache !== join(realHome, "cache")) return { removed: 0, bytesFreed: 0 };

    let dirEntries;
    try {
      dirEntries = readdirSync(realCache, { withFileTypes: true });
    } catch {
      return { removed: 0, bytesFreed: 0 };
    }

    interface CacheItem {
      name: string;
      path: string;
      bytes: number;
      latestMtimeMs: number;
      busy: boolean;
    }

    const items: CacheItem[] = [];
    for (const entry of dirEntries) {
      const full = join(realCache, entry.name);
      const measured = await measureEntry(full);
      items.push({
        name: entry.name,
        path: full,
        bytes: measured.bytes,
        latestMtimeMs: measured.latestMtimeMs,
        busy: Boolean(this.options.isCacheBusy?.(entry.name)),
      });
    }

    const ageCutoffMs = CLEANUP_CACHE_DAYS * DAY_MS;
    let removed = 0;
    let bytesFreed = 0;
    const deleted = new Set<string>();
    let totalBytes = items.reduce((sum, item) => sum + item.bytes, 0);

    for (const item of items) {
      if (item.busy) continue;
      if (nowMs - item.latestMtimeMs >= ageCutoffMs) {
        const freed = await safeRemoveTree(item.path);
        deleted.add(item.name);
        removed += 1;
        bytesFreed += freed;
        totalBytes = Math.max(0, totalBytes - item.bytes);
        await yieldLoop();
      }
    }

    if (totalBytes > CLEANUP_CACHE_MAX_BYTES) {
      const remaining = items
        .filter((item) => !item.busy && !deleted.has(item.name))
        .sort((a, b) => a.latestMtimeMs - b.latestMtimeMs || a.name.localeCompare(b.name));

      for (const item of remaining) {
        if (totalBytes <= CLEANUP_CACHE_MAX_BYTES) break;
        const freed = await safeRemoveTree(item.path);
        removed += 1;
        bytesFreed += freed;
        totalBytes = Math.max(0, totalBytes - item.bytes);
        await yieldLoop();
      }
    }

    return { removed, bytesFreed };
  }

  private async cleanBackups(realHome: string, nowMs: number): Promise<{ removed: number; bytesFreed: number }> {
    // 迁移没完成时一份都不删（layout.ts 会沿用完整备份恢复）
    if (!isCurrentLayout(this.home)) return { removed: 0, bytesFreed: 0 };

    let entries;
    try {
      entries = readdirSync(realHome, { withFileTypes: true });
    } catch {
      return { removed: 0, bytesFreed: 0 };
    }

    const cutoffMs = CLEANUP_BACKUP_DAYS * DAY_MS;
    let removed = 0;
    let bytesFreed = 0;

    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (!entry.name.startsWith(BACKUP_PREFIX)) continue;

      const dir = join(realHome, entry.name);
      const realDir = safeRealpath(dir);
      if (!realDir || realDir !== dir) continue;

      const markerPath = join(realDir, BACKUP_MARKER);
      let markerStat;
      try {
        markerStat = lstatSync(markerPath);
      } catch {
        continue;
      }
      if (markerStat.isSymbolicLink() || !markerStat.isFile()) continue;

      let createdAt: unknown;
      try {
        const parsed = JSON.parse(readFileSync(markerPath, "utf8")) as { createdAt?: unknown };
        createdAt = parsed?.createdAt;
      } catch {
        continue;
      }
      if (typeof createdAt !== "string") continue;
      const createdMs = Date.parse(createdAt);
      if (!Number.isFinite(createdMs) || nowMs - createdMs < cutoffMs) continue;

      const freed = await safeRemoveTree(realDir);
      removed += 1;
      bytesFreed += freed;
      await yieldLoop();
    }

    return { removed, bytesFreed };
  }

  /** 统计 HOB_HOME 各类占用和外部应用目录占用。 */
  async computeStorageStats(lastCleanupOverride?: CleanupRunResult): Promise<StorageStats> {
    const totals: Record<StorageCategoryKey, number> = {
      jobWork: 0,
      assistantWork: 0,
      apps: 0,
      conversations: 0,
      knowledge: 0,
      cache: 0,
      backups: 0,
      other: 0,
    };

    const realHome = safeRealpath(resolve(this.home)) ?? resolve(this.home);

    const classifyAssistantDir = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isSymbolicLink() || entry.isFile()) {
          const m = await measureEntry(full);
          if (entry.name === "router.jsonl") totals.conversations += m.bytes;
          else totals.other += m.bytes;
          continue;
        }
        if (!entry.isDirectory()) continue;
        if (entry.name === "work") {
          totals.assistantWork += (await measureEntry(full)).bytes;
        } else if (entry.name === "feed") {
          totals.conversations += (await measureEntry(full)).bytes;
        } else if (entry.name === "topics") {
          await classifyTopicsDir(full);
        } else if (entry.name === "jobs") {
          await classifyJobsDir(full);
        } else {
          totals.other += (await measureEntry(full)).bytes;
        }
      }
    };

    const classifyTopicsDir = async (topicsDir: string): Promise<void> => {
      let entries;
      try {
        entries = readdirSync(topicsDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const topic of entries) {
        const topicPath = join(topicsDir, topic.name);
        if (!topic.isDirectory() || topic.isSymbolicLink()) {
          totals.other += (await measureEntry(topicPath)).bytes;
          continue;
        }
        let sub;
        try {
          sub = readdirSync(topicPath, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const item of sub) {
          const full = join(topicPath, item.name);
          const m = await measureEntry(full);
          if (item.name === "router.jsonl") totals.conversations += m.bytes;
          else totals.other += m.bytes;
        }
      }
    };

    const classifyJobsDir = async (jobsDir: string): Promise<void> => {
      let entries;
      try {
        entries = readdirSync(jobsDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const jobEntry of entries) {
        const jobPath = join(jobsDir, jobEntry.name);
        if (!jobEntry.isDirectory() || jobEntry.isSymbolicLink()) {
          totals.other += (await measureEntry(jobPath)).bytes;
          continue;
        }
        let sub;
        try {
          sub = readdirSync(jobPath, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const item of sub) {
          const full = join(jobPath, item.name);
          if (item.name === "work" && item.isDirectory() && !item.isSymbolicLink()) {
            totals.jobWork += (await measureEntry(full)).bytes;
          } else if (item.name === "worker.jsonl" || item.name === "steps") {
            totals.conversations += (await measureEntry(full)).bytes;
          } else {
            totals.other += (await measureEntry(full)).bytes;
          }
        }
      }
    };

    const classifyGroupDir = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.name === "timeline.jsonl" || entry.name === "members") {
          totals.conversations += (await measureEntry(full)).bytes;
        } else if (entry.name === "topics" && entry.isDirectory() && !entry.isSymbolicLink()) {
          let topics;
          try {
            topics = readdirSync(full, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const topic of topics) {
            const tp = join(full, topic.name);
            if (topic.isDirectory() && !topic.isSymbolicLink()) await classifyGroupDir(tp);
            else totals.other += (await measureEntry(tp)).bytes;
          }
        } else {
          totals.other += (await measureEntry(full)).bytes;
        }
      }
    };

    let rootEntries: Dirent[] = [];
    try {
      rootEntries = readdirSync(realHome, { withFileTypes: true });
    } catch {
      rootEntries = [];
    }

    for (const entry of rootEntries) {
      const full = join(realHome, entry.name);
      if (entry.name === "cache") {
        totals.cache += (await measureEntry(full)).bytes;
      } else if (entry.name === "knowledge") {
        totals.knowledge += (await measureEntry(full)).bytes;
      } else if (entry.name.startsWith("backup-")) {
        totals.backups += (await measureEntry(full)).bytes;
      } else if (entry.name === "assistants" && entry.isDirectory() && !entry.isSymbolicLink()) {
        try {
          for (const child of readdirSync(full, { withFileTypes: true })) {
            const p = join(full, child.name);
            if (child.isDirectory() && !child.isSymbolicLink()) await classifyAssistantDir(p);
            else totals.other += (await measureEntry(p)).bytes;
          }
        } catch {
          // ignore
        }
      } else if (entry.name === "groups" && entry.isDirectory() && !entry.isSymbolicLink()) {
        try {
          for (const child of readdirSync(full, { withFileTypes: true })) {
            const p = join(full, child.name);
            if (child.isDirectory() && !child.isSymbolicLink()) await classifyGroupDir(p);
            else totals.other += (await measureEntry(p)).bytes;
          }
        } catch {
          // ignore
        }
      } else if (entry.name === "archive" && entry.isDirectory() && !entry.isSymbolicLink()) {
        try {
          for (const sub of readdirSync(full, { withFileTypes: true })) {
            const subPath = join(full, sub.name);
            if (sub.name === "assistants" && sub.isDirectory() && !sub.isSymbolicLink()) {
              for (const child of readdirSync(subPath, { withFileTypes: true })) {
                const p = join(subPath, child.name);
                if (child.isDirectory() && !child.isSymbolicLink()) await classifyAssistantDir(p);
                else totals.other += (await measureEntry(p)).bytes;
              }
            } else if (sub.name === "groups" && sub.isDirectory() && !sub.isSymbolicLink()) {
              for (const child of readdirSync(subPath, { withFileTypes: true })) {
                const p = join(subPath, child.name);
                if (child.isDirectory() && !child.isSymbolicLink()) await classifyGroupDir(p);
                else totals.other += (await measureEntry(p)).bytes;
              }
            } else {
              totals.other += (await measureEntry(subPath)).bytes;
            }
          }
        } catch {
          // ignore
        }
      } else {
        totals.other += (await measureEntry(full)).bytes;
      }
    }

    // 应用目录合计（去重嵌套目录）
    const appRoots = this.protectedAppDirs()
      .sort((a, b) => a.length - b.length)
      .filter((dir, index, arr) => !arr.slice(0, index).some((parent) => isSameOrInside(parent, dir)));
    for (const dir of appRoots) {
      totals.apps += (await measureEntry(dir)).bytes;
    }

    let diskTotalBytes = 0;
    let diskFreeBytes = 0;
    let diskError: string | undefined;
    try {
      const disk = this.diskStats(this.home);
      diskTotalBytes = disk.totalBytes;
      diskFreeBytes = disk.freeBytes;
    } catch (error) {
      diskError = error instanceof Error ? error.message : String(error);
    }

    const categories: StorageCategory[] = [
      { key: "jobWork", bytes: totals.jobWork, autoClean: true },
      { key: "assistantWork", bytes: totals.assistantWork, autoClean: false },
      { key: "apps", bytes: totals.apps, autoClean: false },
      { key: "conversations", bytes: totals.conversations, autoClean: false },
      { key: "knowledge", bytes: totals.knowledge, autoClean: false },
      { key: "cache", bytes: totals.cache, autoClean: true },
      { key: "backups", bytes: totals.backups, autoClean: true },
      { key: "other", bytes: totals.other, autoClean: false },
    ];

    const lastCleanup = lastCleanupOverride ?? this.cachedStats?.lastCleanup;
    return {
      computedAt: new Date(this.now()).toISOString(),
      diskTotalBytes,
      diskFreeBytes,
      ...(diskError ? { diskError } : {}),
      categories,
      ...(lastCleanup ? { lastCleanup } : {}),
      cleaning: Boolean(this.cleanupPromise),
    };
  }
}
