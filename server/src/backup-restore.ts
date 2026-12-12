import { randomUUID } from "node:crypto";
import {
  chmodSync,
  cpSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { BACKUP_CATEGORIES } from "../../shared/backup.ts";
import type {
  BackupAppManifestEntry,
  BackupCategory,
  BackupDeliverableEntry,
  BackupLastRestore,
  BackupManifest,
  BackupPendingRestore,
} from "../../shared/types.ts";
import { lastRestoreRecordPath, pendingRestorePlanPath } from "./backup.ts";
import {
  extractBackupArchive,
  extractBackupStream,
  inspectBackupArchive,
  inspectBackupStream,
} from "./backup-archive.ts";
import { isEncryptedBackupHeader } from "./backup-crypto.ts";
import {
  categoryForHomePath,
  discoverApps,
  isExcludedHomePath,
  isInside,
  isJobWorkSubpath,
  tryRealpath,
} from "./backup-scope.ts";
import { systemDir } from "./config.ts";
import { isNewerVersion, readCurrentVersion } from "./update-check.ts";
import { tryUserToolsHomeExcludeDir } from "./user-tools.ts";

interface PendingRestorePlan extends BackupPendingRestore {
  includeAssistantWork?: boolean;
  apps: BackupAppManifestEntry[];
  allApps?: BackupAppManifestEntry[];
  deliverables?: BackupDeliverableEntry[];
}

export class NewerBackupVersionError extends Error {
  readonly code = "NEWER_VERSION";
  constructor(
    readonly backupVersion: string,
    readonly currentVersion: string,
  ) {
    super(`这份备份来自更新的版本（备份版本 ${backupVersion}，当前版本 ${currentVersion}），确认后才能继续恢复。`);
  }
}

interface HobLockPayload {
  pid?: number;
  port?: number;
  token?: string;
  startedAt?: string;
}

export interface HobLockHandle {
  updatePort: (port: number) => void;
  release: () => void;
}

export function hobLockPath(home: string): string {
  return join(systemDir(home), "hob.lock");
}

function readHobLock(home: string): HobLockPayload | undefined {
  const path = hobLockPath(home);
  if (!existsSync(path)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return raw && typeof raw === "object" ? (raw as HobLockPayload) : undefined;
  } catch {
    return undefined;
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function formatHobRunningStartupError(home: string, running: { pid?: number; port?: number }): string {
  const pidPart = typeof running.pid === "number" ? `，PID ${running.pid}` : "";
  const portPart = typeof running.port === "number" && running.port > 0 ? `，端口 ${running.port}` : "";
  return `Hob 已在运行（数据目录 ${home}${pidPart}${portPart}）。请先停止现有进程，或通过 HOB_HOME 指定其他数据目录。`;
}

/** 原子抢占数据目录锁：阻止多个 Hob 进程同时写入同一 HOB_HOME，并自动清理已退出进程的陈旧锁文件。 */
export function claimHobLock(home: string, port: number): HobLockHandle {
  const path = hobLockPath(home);
  mkdirSync(dirname(path), { recursive: true });
  const token = randomUUID();
  const startedAt = new Date().toISOString();
  const serialize = (currentPort: number) => `${JSON.stringify({ pid: process.pid, port: currentPort, token, startedAt })}\n`;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(path, serialize(port), { flag: "wx", mode: 0o600 });
      try { chmodSync(path, 0o600); } catch { /* Windows 等平台忽略 */ }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const running = checkHobRunning(home);
      if (running.running) throw new Error(formatHobRunningStartupError(home, running));
      if (attempt === 0) {
        rmSync(path, { force: true });
        continue;
      }
      throw new Error(formatHobRunningStartupError(home, checkHobRunning(home)));
    }
  }

  let released = false;
  return {
    updatePort: (actualPort: number) => {
      if (released) return;
      const current = readHobLock(home);
      if (current?.pid !== process.pid || current.token !== token) return;
      writeFileSync(path, serialize(actualPort), { mode: 0o600 });
    },
    release: () => {
      if (released) return;
      released = true;
      try {
        const current = readHobLock(home);
        if (current?.pid === process.pid && (!current.token || current.token === token)) {
          rmSync(path, { force: true });
        }
      } catch {
        // 已被清理
      }
    },
  };
}

export function acquireHobLock(home: string, port: number): () => void {
  const path = hobLockPath(home);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ pid: process.pid, port, startedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
  return () => {
    try {
      const raw = readHobLock(home);
      if (raw?.pid === process.pid) rmSync(path, { force: true });
    } catch {
      // 已被清理
    }
  };
}

export function checkHobRunning(home: string): { running: boolean; pid?: number; port?: number; reason?: string } {
  const raw = readHobLock(home);
  if (raw && typeof raw.pid === "number" && isPidAlive(raw.pid)) {
    const port = typeof raw.port === "number" && raw.port > 0 ? raw.port : undefined;
    return {
      running: true,
      pid: raw.pid,
      ...(port ? { port } : {}),
      reason: `Hob 正在运行（数据目录 ${home}，PID ${raw.pid}${port ? `，端口 ${port}` : ""}）。请先停止 Hob 再执行恢复。`,
    };
  }
  return { running: false };
}

function copyTree(src: string, dest: string): void {
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(src, dest, { recursive: true, verbatimSymlinks: true, force: true });
}

function moveOrCopyAside(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  try {
    renameSync(from, to);
  } catch {
    cpSync(from, to, { recursive: true, verbatimSymlinks: true, force: true });
    rmSync(from, { recursive: true, force: true });
  }
}

function makeArchiveFilter(selected: Set<BackupCategory>): (archivePath: string) => boolean {
  return (archivePath: string) => {
    if (archivePath === "manifest.json") return true;
    if (archivePath.startsWith("apps/")) return selected.has("apps");
    if (archivePath.startsWith("home/")) {
      const rel = archivePath.slice("home/".length);
      const cat = categoryForHomePath(rel);
      return cat !== undefined && selected.has(cat);
    }
    return false;
  };
}

export async function inspectArchiveForRestore(
  archivePath: string,
  password: string | undefined,
  currentVersion = readCurrentVersion(),
): Promise<{ manifest: BackupManifest; currentVersion: string; newerVersion: boolean }> {
  const manifest = await inspectBackupArchive(archivePath, password);
  return {
    manifest,
    currentVersion,
    newerVersion: isNewerVersion(manifest.hobVersion, currentVersion),
  };
}

export async function inspectStreamForRestore(
  stream: Readable,
  encrypted: boolean,
  password: string | undefined,
  currentVersion = readCurrentVersion(),
): Promise<{ manifest: BackupManifest; currentVersion: string; newerVersion: boolean }> {
  const manifest = await inspectBackupStream(stream, encrypted, password);
  return {
    manifest,
    currentVersion,
    newerVersion: isNewerVersion(manifest.hobVersion, currentVersion),
  };
}

export interface StageRestoreOptions {
  home: string;
  archivePath?: string;
  archiveStream?: Readable;
  encrypted?: boolean;
  archiveName: string;
  password?: string;
  categories: BackupCategory[];
  confirmNewerVersion?: boolean;
  currentVersion?: string;
}

/**
 * 流式把选中的类别直接解包到 HOB_HOME/.restore-pending/data 并写好 plan.json 与说明文件，
 * 不在 os.tmpdir() 落地整份副本。
 */
export async function stageRestoreFromArchive(options: StageRestoreOptions): Promise<BackupPendingRestore> {
  const currentVersion = options.currentVersion ?? readCurrentVersion();
  const validCategories = options.categories.filter((c): c is BackupCategory =>
    BACKUP_CATEGORIES.includes(c),
  );
  if (!validCategories.length) {
    throw new Error("请至少选择一项要恢复的数据类别。");
  }
  const selected = new Set(validCategories);
  const stagePending = join(options.home, `.restore-pending-stage-${process.pid}-${Date.now()}`);
  const dataDir = join(stagePending, "data");

  try {
    mkdirSync(dataDir, { recursive: true });
    const filter = makeArchiveFilter(selected);
    let manifest: BackupManifest;
    if (options.archiveStream) {
      const encrypted = options.encrypted ?? options.archiveName.endsWith(".enc");
      manifest = await extractBackupStream(options.archiveStream, encrypted, dataDir, options.password, filter);
    } else if (options.archivePath) {
      const encrypted = options.encrypted ?? (options.archivePath.endsWith(".enc") || isEncryptedBackupHeader(options.archivePath));
      manifest = await extractBackupArchive(options.archivePath, dataDir, options.password, filter);
      void encrypted;
    } else {
      throw new Error("未指定备份来源。");
    }

    if (isNewerVersion(manifest.hobVersion, currentVersion) && !options.confirmNewerVersion) {
      throw new NewerBackupVersionError(manifest.hobVersion, currentVersion);
    }

    // 删掉 staging data 里的 manifest.json，使 data/ 里只保留 home/ 与 apps/
    rmSync(join(dataDir, "manifest.json"), { force: true });

    const stagedAt = new Date().toISOString();
    const plan: PendingRestorePlan = {
      archiveName: options.archiveName,
      createdAt: manifest.createdAt,
      stagedAt,
      hobVersion: manifest.hobVersion,
      categories: validCategories,
      includeAssistantWork: Boolean(manifest.includeAssistantWork),
      apps: validCategories.includes("apps") ? (manifest.apps ?? []) : [],
      allApps: manifest.apps ?? [],
      ...(manifest.deliverables ? { deliverables: manifest.deliverables } : {}),
    };
    writeFileSync(join(stagePending, "plan.json"), `${JSON.stringify(plan, null, 2)}\n`);
    writeFileSync(
      join(stagePending, "README.txt"),
      [
        "Hob 待恢复内容说明",
        `来源备份：${plan.archiveName}`,
        `备份时间：${plan.createdAt}`,
        `暂存时间：${plan.stagedAt}`,
        `备份版本：${plan.hobVersion}`,
        `恢复类别：${plan.categories.join(", ")}`,
        "",
        "Hob 下次启动时会自动套用此目录中的内容并在完成后删除 .restore-pending。",
        "如需取消恢复，请在启动前删除此目录，或在界面点击「取消待恢复」。",
        "",
      ].join("\n"),
    );

    const pendingDir = join(options.home, ".restore-pending");
    rmSync(pendingDir, { recursive: true, force: true });
    mkdirSync(options.home, { recursive: true });
    renameSync(stagePending, pendingDir);

    return {
      archiveName: plan.archiveName,
      createdAt: plan.createdAt,
      stagedAt: plan.stagedAt,
      hobVersion: plan.hobVersion,
      categories: plan.categories,
    };
  } catch (error) {
    rmSync(stagePending, { recursive: true, force: true });
    throw error;
  }
}

export function cancelPendingRestore(home: string): boolean {
  const pendingDir = join(home, ".restore-pending");
  if (!existsSync(pendingDir)) return false;
  rmSync(pendingDir, { recursive: true, force: true });
  return true;
}

function syncHomeWithScope(
  srcHome: string,
  destHome: string,
  plan: PendingRestorePlan,
  selected: Set<BackupCategory>,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const includeAssistantWork = Boolean(plan.includeAssistantWork);
  const customUserToolsDir = tryUserToolsHomeExcludeDir(destHome, env);
  const excludeRealDirs = customUserToolsDir ? [tryRealpath(customUserToolsDir)] : undefined;
  const deliverableSet = new Set(
    (plan.deliverables ?? []).map((d) => d.archivePath.replace(/^home\//, "")),
  );

  // registered app directories are always handled exclusively by the "apps" step (never pruned/overwritten in syncHomeWithScope)
  const protectedAppRealDirs: string[] = [];
  {
    const seen = new Set<string>();
    for (const app of [...(plan.allApps ?? []), ...discoverApps(destHome)]) {
      const real = tryRealpath(app.dir);
      if (!seen.has(real)) {
        seen.add(real);
        protectedAppRealDirs.push(real);
      }
    }
  }

  const isProtectedAppPath = (fullPath: string): boolean => {
    if (!protectedAppRealDirs.length) return false;
    const real = tryRealpath(fullPath);
    return protectedAppRealDirs.some((appReal) => isInside(appReal, real));
  };

  const hasDeliverableDescendant = (relDir: string): boolean => {
    const prefix = `${relDir}/`;
    for (const rel of deliverableSet) {
      if (rel.startsWith(prefix)) return true;
    }
    return false;
  };

  const isSelected = (relPosix: string): boolean => {
    const cat = categoryForHomePath(relPosix);
    return cat !== undefined && selected.has(cat);
  };

  const isCoveredForRestore = (relPosix: string, fullPath: string): boolean => {
    if (deliverableSet.has(relPosix)) return true;
    if (isExcludedHomePath(relPosix, {
      includeAssistantWork,
      ...(excludeRealDirs ? { excludeRealDirs, realPath: tryRealpath(fullPath) } : {}),
    })) return false;
    if (isProtectedAppPath(fullPath)) return false;
    return true;
  };

  // Pass 1：清理 destHome 里「属于本备份覆盖范围且属于本次恢复类别，但在 srcHome 中已不存在」的文件
  // 任何被排除的路径（cache、backup-*、任务 work/、未备份的助手 work/、node_modules/.venv/__pycache__、未选中的应用目录）一律不删不动
  const pruneDir = (destDir: string, relDir: string): void => {
    if (!existsSync(destDir)) return;
    for (const dirent of readdirSync(destDir, { withFileTypes: true })) {
      const relPosix = relDir ? `${relDir}/${dirent.name}` : dirent.name;
      const destPath = join(destDir, dirent.name);
      const srcPath = join(srcHome, relPosix);

      if (isJobWorkSubpath(relPosix)) {
        if (dirent.isDirectory() && hasDeliverableDescendant(relPosix)) {
          pruneDir(destPath, relPosix);
        } else if (!dirent.isDirectory() && deliverableSet.has(relPosix) && isSelected(relPosix) && !existsSync(srcPath)) {
          rmSync(destPath, { force: true });
        }
        continue;
      }

      if (!isCoveredForRestore(relPosix, destPath)) continue;

      if (dirent.isDirectory()) {
        pruneDir(destPath, relPosix);
        if (isSelected(relPosix) && !existsSync(srcPath)) {
          try {
            if (readdirSync(destPath).length === 0) {
              rmSync(destPath, { recursive: true, force: true });
            }
          } catch { /* ignore */ }
        }
      } else {
        if (isSelected(relPosix) && !existsSync(srcPath)) {
          rmSync(destPath, { force: true });
        }
      }
    }
  };

  pruneDir(destHome, "");

  // Pass 2：把 srcHome 里属于选中类别且在覆盖范围内的条目写入 destHome
  const applyDir = (srcDir: string, relDir: string): void => {
    if (!existsSync(srcDir)) return;
    for (const dirent of readdirSync(srcDir, { withFileTypes: true })) {
      const relPosix = relDir ? `${relDir}/${dirent.name}` : dirent.name;
      const srcPath = join(srcDir, dirent.name);
      const destPath = join(destHome, relPosix);

      if (dirent.isDirectory()) {
        if (isJobWorkSubpath(relPosix)) {
          if (hasDeliverableDescendant(relPosix)) {
            mkdirSync(destPath, { recursive: true });
            applyDir(srcPath, relPosix);
          }
          continue;
        }
        if (!isCoveredForRestore(relPosix, destPath)) continue;
        // 若这个目录存在选中类别或作为多类别容器（assistants / groups / archive），继续递归
        mkdirSync(destPath, { recursive: true });
        applyDir(srcPath, relPosix);
      } else {
        if (!isSelected(relPosix)) continue;
        if (!isCoveredForRestore(relPosix, destPath)) continue;
        mkdirSync(dirname(destPath), { recursive: true });
        rmSync(destPath, { force: true });
        cpSync(srcPath, destPath, { verbatimSymlinks: true, force: true });
      }
    }
  };

  applyDir(srcHome, "");
}

export interface ApplyPendingRestoreOptions {
  /** 测试用：在应用某个类别之前注入故障，以验证中途失败保留 .restore-pending 且拒绝启动。 */
  beforeCategory?: (category: BackupCategory) => void;
  env?: NodeJS.ProcessEnv;
}

/**
 * Hob 启动最开始时调用：若存在 HOB_HOME/.restore-pending，按类别与备份覆盖范围替换对应文件与目录，
 * 成功后删除 .restore-pending 并写系统日志记录；中途失败保留 .restore-pending 并抛错阻止启动。
 */
export function applyPendingRestore(
  home: string,
  options: ApplyPendingRestoreOptions = {},
): BackupLastRestore | undefined {
  const pendingDir = join(home, ".restore-pending");
  if (!existsSync(pendingDir)) return undefined;

  const planPath = pendingRestorePlanPath(home);
  let plan: PendingRestorePlan;
  try {
    if (!existsSync(planPath)) {
      throw new Error(`找不到待恢复计划文件：${planPath}`);
    }
    const raw = JSON.parse(readFileSync(planPath, "utf8")) as Partial<PendingRestorePlan>;
    if (typeof raw.archiveName !== "string" || !Array.isArray(raw.categories) || raw.categories.length === 0) {
      throw new Error("待恢复计划文件（plan.json）内容无效。");
    }
    plan = raw as PendingRestorePlan;
  } catch (error) {
    const msg = `恢复失败，已中止启动（待恢复目录保留在 ${pendingDir}）：${error instanceof Error ? error.message : String(error)}`;
    console.error(msg);
    throw new Error(msg, { cause: error });
  }

  const dataRoot = join(pendingDir, "data");
  const srcHome = join(dataRoot, "home");
  const selected = new Set<BackupCategory>(plan.categories);
  const displacedAppDirs: Array<{ from: string; to: string }> = [];

  try {
    for (const cat of plan.categories) {
      if (cat !== "apps") options.beforeCategory?.(cat);
    }

    syncHomeWithScope(srcHome, home, plan, selected, options.env);

    if (selected.has("apps")) {
      options.beforeCategory?.("apps");
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      for (const app of plan.apps ?? []) {
        const srcApp = join(dataRoot, app.archivePrefix);
        if (!existsSync(srcApp)) continue;
        if (existsSync(app.dir)) {
          const movedTo = `${app.dir}.before-restore-${stamp}`;
          moveOrCopyAside(app.dir, movedTo);
          displacedAppDirs.push({ from: app.dir, to: movedTo });
        }
        copyTree(srcApp, app.dir);
      }
    }

    const record: BackupLastRestore = {
      archiveName: plan.archiveName,
      restoredAt: new Date().toISOString(),
      hobVersion: plan.hobVersion,
      categories: plan.categories,
      ...(displacedAppDirs.length ? { displacedAppDirs } : {}),
    };
    const recordPath = lastRestoreRecordPath(home);
    mkdirSync(dirname(recordPath), { recursive: true });
    writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`);

    rmSync(pendingDir, { recursive: true, force: true });
    console.log(`已从备份 ${record.archiveName} 恢复类别：${record.categories.join(", ")}`);
    return record;
  } catch (error) {
    const msg = `恢复过程出错，已中止启动（待恢复目录保留在 ${pendingDir} 供排查）：${error instanceof Error ? error.message : String(error)}`;
    console.error(msg);
    throw new Error(msg, { cause: error });
  }
}

export { createReadStream };
