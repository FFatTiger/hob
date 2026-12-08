import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { BackupCategory, StorageCategoryKey } from "../../shared/types.ts";

export const ALWAYS_SKIP_NAMES = new Set(["node_modules", ".venv", "__pycache__"]);
export const ROOT_SKIP_NAMES = new Set(["cache", ".restore-pending"]);
export const ROOT_SKIP_PREFIXES = ["backup-", ".backup-stage-", ".plugin-stage-", ".restore-pending-stage-"];

export function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return !rel || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function normalizePosix(rel: string): string {
  return rel.split(sep).join("/");
}

export function tryRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

export function isJobWorkSubpath(relPosix: string): boolean {
  const parts = relPosix.split("/");
  if (parts[0] === "assistants" && parts[2] === "jobs" && parts[4] === "work") return true;
  if (parts[0] === "archive" && parts[1] === "assistants" && parts[3] === "jobs" && parts[5] === "work") return true;
  return false;
}

export function isAssistantWorkSubpath(relPosix: string): boolean {
  const parts = relPosix.split("/");
  if (parts[0] === "assistants" && parts.length >= 3 && parts[2] === "work") return true;
  if (parts[0] === "archive" && parts[1] === "assistants" && parts.length >= 4 && parts[3] === "work") return true;
  return false;
}

export interface HomeExclusionOptions {
  includeAssistantWork: boolean;
  includeJobWork?: boolean;
  excludeRealDirs?: string[];
  realPath?: string;
}

/**
 * 打包与恢复共用的单一排除判定：
 * 返回 true 表示该路径不属于备份覆盖范围（打包时不打入，恢复时一律不删除、不覆盖）。
 */
export function isExcludedHomePath(relPosix: string, options: HomeExclusionOptions): boolean {
  const parts = relPosix.split("/").filter(Boolean);
  if (parts.length === 0) return false;
  if (parts.some((seg) => ALWAYS_SKIP_NAMES.has(seg))) return true;

  const top = parts[0]!;
  if (ROOT_SKIP_NAMES.has(top)) return true;
  if (ROOT_SKIP_PREFIXES.some((prefix) => top.startsWith(prefix))) return true;
  if (relPosix === "system/hob.lock") return true;

  if (options.realPath && options.excludeRealDirs?.some((ex) => isInside(ex, options.realPath!))) {
    return true;
  }

  if (isJobWorkSubpath(relPosix)) return !options.includeJobWork;
  if (!options.includeAssistantWork && isAssistantWorkSubpath(relPosix)) return true;

  return false;
}

/** 助手目录下归「应用」的条目：记录、图标、市场应用的代码、数据和发布导出（票 365、366）。 */
const APP_ENTRIES = new Set(["apps.json", "app-icons", "app-code", "app-data", "app-releases"]);

export function categoryForHomePath(relPosix: string): BackupCategory | undefined {
  const parts = relPosix.split("/");
  const top = parts[0];
  if (!top) return undefined;
  if (top === "knowledge") return "knowledge";
  if (top === "avatars") return "avatars";
  if (top === "skills") return "skills";
  if (top === "system" || top === "rules.json" || top === "layout.json" || top === "plugins" || top === "plugin-data") {
    return "settings";
  }
  if (top === "feed") return "conversations";
  if (top === "groups") {
    if (parts[2] === "skills") return "skills";
    return "conversations";
  }
  if (top === "assistants") {
    if (parts[2] === "skills") return "skills";
    if (APP_ENTRIES.has(parts[2] ?? "")) return "apps";
    return "conversations";
  }
  if (top === "archive") {
    if (parts[1] === "assistants") {
      if (parts[3] === "skills") return "skills";
      if (APP_ENTRIES.has(parts[3] ?? "")) return "apps";
      return "conversations";
    }
    if (parts[1] === "groups") {
      if (parts[3] === "skills") return "skills";
      return "conversations";
    }
    return undefined;
  }
  return undefined;
}

/** 存储占用统计分类：与备份共用 categoryForHomePath，另外区分缓存、迁移备份、助手工作目录与任务工作目录。 */
export function storageCategoryForHomePath(relPosix: string): StorageCategoryKey {
  const parts = relPosix.split("/").filter(Boolean);
  const top = parts[0];
  if (top === "cache") return "cache";
  if (top?.startsWith("backup-")) return "backups";
  if (isJobWorkSubpath(relPosix)) return "jobWork";
  if (isAssistantWorkSubpath(relPosix)) return "assistantWork";
  return categoryForHomePath(relPosix) ?? "other";
}

export interface AppEntry {
  id: string;
  assistantId: string;
  name: string;
  dir: string;
}

export interface JobDeliverable {
  assistantId: string;
  jobId: string;
  workRealDir: string;
  realPath: string;
  relFromWork: string;
  relFromHome: string;
  archived?: boolean;
  archiveFolder?: string;
}

function readJsonSafe<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export function discoverApps(home: string): AppEntry[] {
  const out: AppEntry[] = [];
  const seen = new Set<string>();
  const scanAssistantDir = (assistantsRoot: string) => {
    if (!existsSync(assistantsRoot)) return;
    for (const entry of readdirSync(assistantsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const appsFile = join(assistantsRoot, entry.name, "apps.json");
      const list = readJsonSafe<Array<{ id?: unknown; name?: unknown; assistantId?: unknown; dir?: unknown }>>(appsFile);
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        const id = typeof item?.id === "string" ? item.id.trim() : "";
        const dir = typeof item?.dir === "string" ? item.dir.trim() : "";
        const assistantId = typeof item?.assistantId === "string" && item.assistantId.trim()
          ? item.assistantId.trim()
          : entry.name;
        const name = typeof item?.name === "string" ? item.name : id;
        if (!id || !dir) continue;
        const key = `${assistantId}:${id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ id, assistantId, name, dir: resolve(dir) });
      }
    }
  };
  scanAssistantDir(join(home, "assistants"));
  scanAssistantDir(join(home, "archive", "assistants"));
  return out;
}

export function discoverDeliverables(home: string): JobDeliverable[] {
  const all: JobDeliverable[] = [];
  const scanRoot = (assistantsRoot: string, archived: boolean) => {
    if (!existsSync(assistantsRoot)) return;
    for (const aEntry of readdirSync(assistantsRoot, { withFileTypes: true })) {
      if (!aEntry.isDirectory()) continue;
      const jobsDir = join(assistantsRoot, aEntry.name, "jobs");
      if (!existsSync(jobsDir)) continue;
      for (const jEntry of readdirSync(jobsDir, { withFileTypes: true })) {
        if (!jEntry.isDirectory()) continue;
        const jobDir = join(jobsDir, jEntry.name);
        const jobJson = readJsonSafe<{ id?: unknown; assistantId?: unknown; files?: unknown }>(join(jobDir, "job.json"));
        if (!jobJson || !Array.isArray(jobJson.files) || jobJson.files.length === 0) continue;
        const workDir = join(jobDir, "work");
        if (!existsSync(workDir)) continue;
        const workRealDir = tryRealpath(workDir);
        const assistantId = typeof jobJson.assistantId === "string" ? jobJson.assistantId : aEntry.name;
        const jobId = typeof jobJson.id === "string" ? jobJson.id : jEntry.name;
        for (const rawFile of jobJson.files) {
          if (typeof rawFile !== "string" || !rawFile.trim()) continue;
          const abs = resolve(rawFile.trim());
          if (!existsSync(abs)) continue;
          const realPath = tryRealpath(abs);
          if (!isInside(workRealDir, realPath)) continue;
          const relFromWork = normalizePosix(relative(workRealDir, realPath));
          if (!relFromWork || relFromWork.startsWith("..")) continue;
          const relFromHome = normalizePosix(relative(home, join(workDir, relFromWork)));
          all.push({
            assistantId,
            jobId,
            workRealDir,
            realPath,
            relFromWork,
            relFromHome,
            ...(archived ? { archived: true, archiveFolder: aEntry.name } : {}),
          });
        }
      }
    }
  };
  scanRoot(join(home, "assistants"), false);
  scanRoot(join(home, "archive", "assistants"), true);
  return all;
}

export interface WalkedNode {
  relPosix: string;
  fullPath: string;
  kind: "file" | "dir" | "symlink";
  mode: number;
  mtime: Date;
  size: number;
  linkname?: string;
}

export interface WalkResult {
  nodes: WalkedNode[];
  fileCount: number;
  rawBytes: number;
}

export function walkTree(
  root: string,
  shouldSkip: (relPosix: string, name: string, fullPath: string, realPath: string, isDir: boolean) => boolean,
): WalkResult {
  const nodes: WalkedNode[] = [];
  let fileCount = 0;
  let rawBytes = 0;

  const visit = (dir: string, relDir: string) => {
    const dirents = readdirSync(dir, { withFileTypes: true });
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirents) {
      const fullPath = join(dir, dirent.name);
      const relPosix = relDir ? `${relDir}/${dirent.name}` : dirent.name;
      const stat = lstatSync(fullPath);
      const isDirectory = stat.isDirectory();
      const realPath = isDirectory ? tryRealpath(fullPath) : resolve(fullPath);
      if (shouldSkip(relPosix, dirent.name, fullPath, realPath, isDirectory)) continue;
      if (isDirectory) {
        nodes.push({
          relPosix,
          fullPath,
          kind: "dir",
          mode: stat.mode & 0o777,
          mtime: stat.mtime,
          size: 0,
        });
        visit(fullPath, relPosix);
      } else if (stat.isSymbolicLink()) {
        // 延迟或交由调用方读取 readlink
        nodes.push({
          relPosix,
          fullPath,
          kind: "symlink",
          mode: stat.mode & 0o777,
          mtime: stat.mtime,
          size: 0,
        });
        fileCount += 1;
      } else if (stat.isFile()) {
        nodes.push({
          relPosix,
          fullPath,
          kind: "file",
          mode: stat.mode & 0o777,
          mtime: stat.mtime,
          size: stat.size,
        });
        fileCount += 1;
        rawBytes += stat.size;
      }
    }
  };

  if (existsSync(root)) visit(root, "");
  return { nodes, fileCount, rawBytes };
}

/** 计算 assistants/asterisk/work 的总字节数（排除 node_modules/.venv/__pycache__）。 */
export function calculateAssistantWorkBytes(home: string): number {
  const assistantsRoot = join(home, "assistants");
  if (!existsSync(assistantsRoot)) return 0;
  let total = 0;
  for (const entry of readdirSync(assistantsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const workDir = join(assistantsRoot, entry.name, "work");
    if (!existsSync(workDir)) continue;
    const walked = walkTree(workDir, (_rel, name) => ALWAYS_SKIP_NAMES.has(name));
    total += walked.rawBytes;
  }
  return total;
}
