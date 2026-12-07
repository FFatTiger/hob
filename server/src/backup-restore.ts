import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BACKUP_CATEGORIES } from "../../shared/backup.ts";
import type {
  BackupAppManifestEntry,
  BackupCategory,
  BackupLastRestore,
  BackupManifest,
  BackupPendingRestore,
} from "../../shared/types.ts";
import { lastRestoreRecordPath, pendingRestorePlanPath } from "./backup.ts";
import { extractBackupArchive, inspectBackupArchive } from "./backup-archive.ts";
import { systemDir } from "./config.ts";
import { isNewerVersion, readCurrentVersion } from "./update-check.ts";

interface PendingRestorePlan extends BackupPendingRestore {
  apps: BackupAppManifestEntry[];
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

export function hobLockPath(home: string): string {
  return join(systemDir(home), "hob.lock");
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

export function acquireHobLock(home: string, port: number): () => void {
  const path = hobLockPath(home);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ pid: process.pid, port, startedAt: new Date().toISOString() })}\n`);
  return () => {
    try {
      const raw = JSON.parse(readFileSync(path, "utf8")) as { pid?: number };
      if (raw.pid === process.pid) rmSync(path, { force: true });
    } catch {
      // 已被清理
    }
  };
}

export function checkHobRunning(home: string): { running: boolean; reason?: string } {
  const path = hobLockPath(home);
  if (!existsSync(path)) return { running: false };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as { pid?: number; port?: number };
    if (typeof raw.pid === "number" && isPidAlive(raw.pid)) {
      return {
        running: true,
        reason: `Hob 正在运行（数据目录 ${home}，PID ${raw.pid}${raw.port ? `，端口 ${raw.port}` : ""}）。请先停止 Hob 再执行恢复。`,
      };
    }
  } catch {
    // 损坏的锁文件视作无效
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

function copySelectedCategoriesFromExtract(
  extractDir: string,
  destDataDir: string,
  selected: Set<BackupCategory>,
): void {
  const srcHome = join(extractDir, "home");
  const dstHome = join(destDataDir, "home");

  if (selected.has("knowledge") && existsSync(join(srcHome, "knowledge"))) {
    copyTree(join(srcHome, "knowledge"), join(dstHome, "knowledge"));
  }
  if (selected.has("avatars") && existsSync(join(srcHome, "avatars"))) {
    copyTree(join(srcHome, "avatars"), join(dstHome, "avatars"));
  }
  if (selected.has("skills")) {
    if (existsSync(join(srcHome, "skills"))) copyTree(join(srcHome, "skills"), join(dstHome, "skills"));
  }
  if (selected.has("settings")) {
    for (const rel of ["system", "rules.json", "layout.json", "plugins", "plugin-data"]) {
      const p = join(srcHome, rel);
      if (existsSync(p)) copyTree(p, join(dstHome, rel));
    }
  }
  if (selected.has("conversations") && existsSync(join(srcHome, "feed"))) {
    copyTree(join(srcHome, "feed"), join(dstHome, "feed"));
  }

  // assistants/
  const copyAssistantsTree = (relBase: string) => {
    const srcAssistants = join(srcHome, relBase);
    if (!existsSync(srcAssistants)) return;
    for (const entry of readdirSync(srcAssistants, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const srcDir = join(srcAssistants, entry.name);
      const dstDir = join(dstHome, relBase, entry.name);
      for (const child of readdirSync(srcDir, { withFileTypes: true })) {
        const name = child.name;
        const childSrc = join(srcDir, name);
        const childDst = join(dstDir, name);
        if (name === "skills") {
          if (selected.has("skills")) copyTree(childSrc, childDst);
        } else if (name === "apps.json" || name === "app-icons") {
          if (selected.has("apps")) copyTree(childSrc, childDst);
        } else if (selected.has("conversations")) {
          copyTree(childSrc, childDst);
        }
      }
    }
  };
  copyAssistantsTree("assistants");
  copyAssistantsTree(join("archive", "assistants"));

  // groups/
  const copyGroupsTree = (relBase: string) => {
    const srcGroups = join(srcHome, relBase);
    if (!existsSync(srcGroups)) return;
    for (const entry of readdirSync(srcGroups, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const srcDir = join(srcGroups, entry.name);
      const dstDir = join(dstHome, relBase, entry.name);
      for (const child of readdirSync(srcDir, { withFileTypes: true })) {
        const name = child.name;
        const childSrc = join(srcDir, name);
        const childDst = join(dstDir, name);
        if (name === "skills") {
          if (selected.has("skills")) copyTree(childSrc, childDst);
        } else if (selected.has("conversations")) {
          copyTree(childSrc, childDst);
        }
      }
    }
  };
  copyGroupsTree("groups");
  copyGroupsTree(join("archive", "groups"));

  if (selected.has("apps") && existsSync(join(extractDir, "apps"))) {
    copyTree(join(extractDir, "apps"), join(destDataDir, "apps"));
  }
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

export interface StageRestoreOptions {
  home: string;
  archivePath: string;
  archiveName: string;
  password?: string;
  categories: BackupCategory[];
  confirmNewerVersion?: boolean;
  currentVersion?: string;
}

/**
 * 把选中的类别解包到 HOB_HOME/.restore-pending/ 并写好 plan.json 与说明文件，等待重启生效。
 */
export async function stageRestoreFromArchive(options: StageRestoreOptions): Promise<BackupPendingRestore> {
  const currentVersion = options.currentVersion ?? readCurrentVersion();
  const validCategories = options.categories.filter((c): c is BackupCategory =>
    BACKUP_CATEGORIES.includes(c),
  );
  if (!validCategories.length) {
    throw new Error("请至少选择一项要恢复的数据类别。");
  }

  const extractDir = mkdtempSync(join(tmpdir(), "hob-restore-extract-"));
  const stagePending = join(options.home, `.restore-pending-stage-${process.pid}-${Date.now()}`);
  try {
    const manifest = await extractBackupArchive(options.archivePath, extractDir, options.password);
    if (isNewerVersion(manifest.hobVersion, currentVersion) && !options.confirmNewerVersion) {
      throw new NewerBackupVersionError(manifest.hobVersion, currentVersion);
    }

    mkdirSync(join(stagePending, "data"), { recursive: true });
    copySelectedCategoriesFromExtract(extractDir, join(stagePending, "data"), new Set(validCategories));

    const stagedAt = new Date().toISOString();
    const plan: PendingRestorePlan = {
      archiveName: options.archiveName,
      createdAt: manifest.createdAt,
      stagedAt,
      hobVersion: manifest.hobVersion,
      categories: validCategories,
      apps: validCategories.includes("apps") ? (manifest.apps ?? []) : [],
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
  } finally {
    rmSync(extractDir, { recursive: true, force: true });
  }
}

export function cancelPendingRestore(home: string): boolean {
  const pendingDir = join(home, ".restore-pending");
  if (!existsSync(pendingDir)) return false;
  rmSync(pendingDir, { recursive: true, force: true });
  return true;
}

function replaceDir(src: string, dest: string): void {
  rmSync(dest, { recursive: true, force: true });
  if (existsSync(src)) copyTree(src, dest);
}

function replaceFile(src: string, dest: string): void {
  rmSync(dest, { recursive: true, force: true });
  if (existsSync(src)) copyTree(src, dest);
}

function applyAssistantSubtree(
  srcAssistantsRoot: string,
  destAssistantsRoot: string,
  selected: Set<BackupCategory>,
): void {
  const existingIds = existsSync(destAssistantsRoot)
    ? readdirSync(destAssistantsRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
    : [];
  const srcIds = existsSync(srcAssistantsRoot)
    ? readdirSync(srcAssistantsRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
    : [];
  const allIds = new Set([...existingIds, ...srcIds]);

  for (const id of allIds) {
    const srcDir = join(srcAssistantsRoot, id);
    const destDir = join(destAssistantsRoot, id);

    if (selected.has("conversations")) {
      if (existsSync(destDir)) {
        for (const child of readdirSync(destDir, { withFileTypes: true })) {
          if (child.name === "skills" || child.name === "apps.json" || child.name === "app-icons") continue;
          rmSync(join(destDir, child.name), { recursive: true, force: true });
        }
      }
      if (existsSync(srcDir)) {
        for (const child of readdirSync(srcDir, { withFileTypes: true })) {
          if (child.name === "skills" || child.name === "apps.json" || child.name === "app-icons") continue;
          copyTree(join(srcDir, child.name), join(destDir, child.name));
        }
      }
    }
    if (selected.has("skills")) {
      replaceDir(join(srcDir, "skills"), join(destDir, "skills"));
    }
    if (selected.has("apps")) {
      replaceFile(join(srcDir, "apps.json"), join(destDir, "apps.json"));
      replaceDir(join(srcDir, "app-icons"), join(destDir, "app-icons"));
    }
    if (existsSync(destDir) && readdirSync(destDir).length === 0 && !existsSync(srcDir)) {
      rmSync(destDir, { recursive: true, force: true });
    }
  }
}

function applyGroupSubtree(
  srcGroupsRoot: string,
  destGroupsRoot: string,
  selected: Set<BackupCategory>,
): void {
  const existingIds = existsSync(destGroupsRoot)
    ? readdirSync(destGroupsRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
    : [];
  const srcIds = existsSync(srcGroupsRoot)
    ? readdirSync(srcGroupsRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
    : [];
  const allIds = new Set([...existingIds, ...srcIds]);

  for (const id of allIds) {
    const srcDir = join(srcGroupsRoot, id);
    const destDir = join(destGroupsRoot, id);

    if (selected.has("conversations")) {
      if (existsSync(destDir)) {
        for (const child of readdirSync(destDir, { withFileTypes: true })) {
          if (child.name === "skills") continue;
          rmSync(join(destDir, child.name), { recursive: true, force: true });
        }
      }
      if (existsSync(srcDir)) {
        for (const child of readdirSync(srcDir, { withFileTypes: true })) {
          if (child.name === "skills") continue;
          copyTree(join(srcDir, child.name), join(destDir, child.name));
        }
      }
    }
    if (selected.has("skills")) {
      replaceDir(join(srcDir, "skills"), join(destDir, "skills"));
    }
    if (existsSync(destDir) && readdirSync(destDir).length === 0 && !existsSync(srcDir)) {
      rmSync(destDir, { recursive: true, force: true });
    }
  }
}

export interface ApplyPendingRestoreOptions {
  /** 测试用：在应用某个类别之前注入故障，以验证中途失败保留 .restore-pending 且拒绝启动。 */
  beforeCategory?: (category: BackupCategory) => void;
}

/**
 * Hob 启动最开始时调用：若存在 HOB_HOME/.restore-pending，按类别替换对应文件与目录，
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
    if (selected.has("settings")) {
      options.beforeCategory?.("settings");
      for (const dirName of ["system", "plugins", "plugin-data"]) {
        replaceDir(join(srcHome, dirName), join(home, dirName));
      }
      for (const fileName of ["rules.json", "layout.json"]) {
        replaceFile(join(srcHome, fileName), join(home, fileName));
      }
    }

    if (selected.has("knowledge")) {
      options.beforeCategory?.("knowledge");
      replaceDir(join(srcHome, "knowledge"), join(home, "knowledge"));
    }

    if (selected.has("avatars")) {
      options.beforeCategory?.("avatars");
      replaceDir(join(srcHome, "avatars"), join(home, "avatars"));
    }

    if (selected.has("skills")) {
      options.beforeCategory?.("skills");
      replaceDir(join(srcHome, "skills"), join(home, "skills"));
    }

    if (selected.has("conversations")) {
      options.beforeCategory?.("conversations");
      replaceDir(join(srcHome, "feed"), join(home, "feed"));
    }

    if (selected.has("conversations") || selected.has("skills") || selected.has("apps")) {
      applyAssistantSubtree(join(srcHome, "assistants"), join(home, "assistants"), selected);
      applyAssistantSubtree(join(srcHome, "archive", "assistants"), join(home, "archive", "assistants"), selected);
      applyGroupSubtree(join(srcHome, "groups"), join(home, "groups"), selected);
      applyGroupSubtree(join(srcHome, "archive", "groups"), join(home, "archive", "groups"), selected);
    }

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
