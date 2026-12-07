import { spawn } from "node:child_process";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import type {
  BackupAppManifestEntry,
  BackupCategory,
  BackupDeliverableEntry,
  BackupManifest,
} from "../../shared/types.ts";
import { decryptBackupFile, encryptBackupFile, isEncryptedBackupHeader } from "./backup-crypto.ts";
import { formatBackupFilename } from "./backup-retention.ts";
import { readCurrentVersion } from "./update-check.ts";

const ALWAYS_SKIP_NAMES = new Set(["node_modules", ".venv", "__pycache__"]);
const ROOT_SKIP_NAMES = new Set(["cache", ".restore-pending"]);
const ROOT_SKIP_PREFIXES = ["backup-", ".backup-stage-", ".plugin-stage-"];

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return !rel || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function normalizePosix(rel: string): string {
  return rel.split(sep).join("/");
}

function tryRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

interface AppEntry {
  id: string;
  assistantId: string;
  name: string;
  dir: string;
}

interface JobDeliverable {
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

function discoverApps(home: string): AppEntry[] {
  const out: AppEntry[] = [];
  const seen = new Set<string>();
  const scanAssistantDir = (assistantsRoot: string, isArchive: boolean) => {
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
          : isArchive
            ? entry.name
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
  scanAssistantDir(join(home, "assistants"), false);
  scanAssistantDir(join(home, "archive", "assistants"), true);
  return out;
}

function discoverDeliverables(home: string): {
  deliverablesByWork: Map<string, JobDeliverable[]>;
  all: JobDeliverable[];
} {
  const deliverablesByWork = new Map<string, JobDeliverable[]>();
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
          const item: JobDeliverable = {
            assistantId,
            jobId,
            workRealDir,
            realPath,
            relFromWork,
            relFromHome,
            ...(archived ? { archived: true, archiveFolder: aEntry.name } : {}),
          };
          all.push(item);
          const list = deliverablesByWork.get(workRealDir) ?? [];
          list.push(item);
          deliverablesByWork.set(workRealDir, list);
        }
      }
    }
  };

  scanRoot(join(home, "assistants"), false);
  scanRoot(join(home, "archive", "assistants"), true);
  return { deliverablesByWork, all };
}

interface WalkResult {
  entries: string[];
  fileCount: number;
  rawBytes: number;
}

function walkTree(
  root: string,
  shouldSkip: (relPosix: string, name: string, fullPath: string, realPath: string, isDir: boolean) => boolean,
): WalkResult {
  const entries: string[] = [];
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
        entries.push(relPosix);
        visit(fullPath, relPosix);
      } else {
        entries.push(relPosix);
        fileCount += 1;
        if (stat.isFile()) rawBytes += stat.size;
      }
    }
  };

  if (existsSync(root)) visit(root, "");
  return { entries, fileCount, rawBytes };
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

function categoryForHomePath(relPosix: string): BackupCategory | undefined {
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
    if (parts[2] === "apps.json" || parts[2] === "app-icons") return "apps";
    return "conversations";
  }
  if (top === "archive") {
    if (parts[1] === "assistants") {
      if (parts[3] === "skills") return "skills";
      if (parts[3] === "apps.json" || parts[3] === "app-icons") return "apps";
    }
    if (parts[1] === "groups" && parts[3] === "skills") return "skills";
    return "conversations";
  }
  return "conversations";
}

function runTar(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("tar", args, { stdio: ["ignore", "pipe", "pipe"] });
    const stderr: Buffer[] = [];
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (err) => reject(new Error(`执行 tar 失败：${err.message}`)));
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`tar 退出码 ${code}：${Buffer.concat(stderr).toString("utf8").trim()}`));
    });
  });
}

function runTarStdout(args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn("tar", args, { stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (err) => reject(new Error(`执行 tar 失败：${err.message}`)));
    child.on("close", (code) => {
      if (code === 0) resolve(Buffer.concat(stdout));
      else reject(new Error(`tar 退出码 ${code}：${Buffer.concat(stderr).toString("utf8").trim()}`));
    });
  });
}

export interface CreateBackupArchiveOptions {
  home: string;
  outputDir: string;
  encrypt: boolean;
  password?: string;
  includeAssistantWork: boolean;
  excludeDirs?: string[];
  hobVersion?: string;
  createdAt?: Date;
  preRestore?: boolean;
}

export interface CreatedBackupArchive {
  archivePath: string;
  archiveName: string;
  size: number;
  manifest: BackupManifest;
}

/**
 * 把 HOB_HOME 和登记的应用目录打成单个 .tar.gz（或加密的 .tar.gz.enc），包含 manifest.json。
 */
export async function createBackupArchive(options: CreateBackupArchiveOptions): Promise<CreatedBackupArchive> {
  if (options.encrypt && !options.password) {
    throw new Error("未设置备份口令，无法创建加密备份。");
  }
  const createdAt = options.createdAt ?? new Date();
  const archiveName = formatBackupFilename(createdAt, options.encrypt, Boolean(options.preRestore));
  const archivePath = join(options.outputDir, archiveName);

  const realExcludeDirs = (options.excludeDirs ?? []).map((dir) => tryRealpath(dir));
  const isExcludedDir = (realPath: string) => realExcludeDirs.some((ex) => isInside(ex, realPath));

  const { deliverablesByWork, all: allDeliverables } = discoverDeliverables(options.home);
  const apps = discoverApps(options.home);

  const homeWalk = walkTree(options.home, (relPosix, name, fullPath, realPath, isDirectory) => {
    if (ALWAYS_SKIP_NAMES.has(name)) return true;
    const parts = relPosix.split("/");
    if (parts.length === 1) {
      if (ROOT_SKIP_NAMES.has(name)) return true;
      if (ROOT_SKIP_PREFIXES.some((prefix) => name.startsWith(prefix))) return true;
    }
    if (isDirectory && isExcludedDir(realPath)) return true;
    if (!isDirectory && realExcludeDirs.some((ex) => isInside(ex, tryRealpath(fullPath)))) return true;

    // assistants/<id>/jobs/<jid>/work 或 archive/assistants/<folder>/jobs/<jid>/work：一律排除（仅保留登记的交付文件）
    const isActiveJobWork = parts[0] === "assistants" && parts[2] === "jobs" && parts[4] === "work";
    const isArchivedJobWork = parts[0] === "archive" && parts[1] === "assistants" && parts[3] === "jobs" && parts[5] === "work";
    if (isActiveJobWork || isArchivedJobWork) {
      return true;
    }

    // assistants/<id>/work 或 archive/assistants/<folder>/work：按开关决定
    if (!options.includeAssistantWork) {
      if (parts[0] === "assistants" && parts.length === 3 && parts[2] === "work") return true;
      if (parts[0] === "archive" && parts[1] === "assistants" && parts.length === 4 && parts[3] === "work") return true;
    }

    return false;
  });

  // 把落在任务 work/ 里的交付文件补回 home 条目列表（附带父目录链确保 tar 解包完整）
  const homeEntriesSet = new Set(homeWalk.entries);
  let extraFileCount = 0;
  let extraBytes = 0;
  const manifestDeliverables: BackupDeliverableEntry[] = [];
  for (const deliv of allDeliverables) {
    const parts = deliv.relFromHome.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      homeEntriesSet.add(parts.slice(0, i).join("/"));
    }
    if (!homeEntriesSet.has(deliv.relFromHome)) {
      homeEntriesSet.add(deliv.relFromHome);
      extraFileCount += 1;
      try {
        const s = statSync(deliv.realPath);
        if (s.isFile()) extraBytes += s.size;
      } catch { /* ignore */ }
    }
    manifestDeliverables.push({
      assistantId: deliv.assistantId,
      jobId: deliv.jobId,
      originalPath: deliv.realPath,
      archivePath: `home/${deliv.relFromHome}`,
      ...(deliv.archived ? { archived: true, archiveFolder: deliv.archiveFolder } : {}),
    });
  }
  // 忽略未使用的 deliverablesByWork 变量提示（保持结构清晰）
  void deliverablesByWork;

  const homeEntries = [...homeEntriesSet].sort();

  const appWalks: Array<{ app: AppEntry; archivePrefix: string; entries: string[] }> = [];
  const manifestApps: BackupAppManifestEntry[] = [];
  let appFileCount = 0;
  let appRawBytes = 0;

  for (const app of apps) {
    if (!existsSync(app.dir)) continue;
    let isDir = false;
    try { isDir = statSync(app.dir).isDirectory(); } catch { isDir = false; }
    if (!isDir) continue;
    const walked = walkTree(app.dir, (_rel, name, fullPath, realPath, isDirectory) => {
      if (ALWAYS_SKIP_NAMES.has(name)) return true;
      if (isDirectory && isExcludedDir(realPath)) return true;
      if (!isDirectory && realExcludeDirs.some((ex) => isInside(ex, tryRealpath(fullPath)))) return true;
      return false;
    });
    const archivePrefix = `apps/${app.assistantId}/${app.id}`;
    appWalks.push({ app, archivePrefix, entries: walked.entries });
    manifestApps.push({
      id: app.id,
      assistantId: app.assistantId,
      name: app.name,
      dir: app.dir,
      archivePrefix,
    });
    appFileCount += walked.fileCount;
    appRawBytes += walked.rawBytes;
  }

  const categorySet = new Set<BackupCategory>();
  for (const entry of homeEntries) {
    const cat = categoryForHomePath(entry);
    if (cat) categorySet.add(cat);
  }
  if (manifestApps.length > 0) categorySet.add("apps");

  const manifest: BackupManifest = {
    formatVersion: 1,
    hobVersion: options.hobVersion ?? readCurrentVersion(),
    createdAt: createdAt.toISOString(),
    categories: [...categorySet],
    fileCount: homeWalk.fileCount + extraFileCount + appFileCount,
    rawBytes: homeWalk.rawBytes + extraBytes + appRawBytes,
    includeAssistantWork: options.includeAssistantWork,
    apps: manifestApps,
    ...(manifestDeliverables.length ? { deliverables: manifestDeliverables } : {}),
  };

  const stageDir = mkdtempSync(join(tmpdir(), "hob-backup-"));
  try {
    writeFileSync(join(stageDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    const tarPath = join(stageDir, "archive.tar");
    await runTar(["-cf", tarPath, "-C", stageDir, "manifest.json"]);

    if (homeEntries.length > 0) {
      const listPath = join(stageDir, "home.list");
      writeFileSync(listPath, `${homeEntries.join("\0")}\0`);
      await runTar([
        "-rf",
        tarPath,
        "--no-recursion",
        "--transform=flags=r;s|^|home/|",
        "-C",
        options.home,
        "--null",
        "-T",
        listPath,
      ]);
    }

    for (let i = 0; i < appWalks.length; i += 1) {
      const walk = appWalks[i]!;
      if (walk.entries.length === 0) continue;
      const listPath = join(stageDir, `app-${i}.list`);
      writeFileSync(listPath, `${walk.entries.join("\0")}\0`);
      await runTar([
        "-rf",
        tarPath,
        "--no-recursion",
        `--transform=flags=r;s|^|${walk.archivePrefix}/|`,
        "-C",
        walk.app.dir,
        "--null",
        "-T",
        listPath,
      ]);
    }

    const tarGzPath = join(stageDir, "archive.tar.gz");
    await pipeline(createReadStream(tarPath), createGzip(), createWriteStream(tarGzPath, { mode: 0o600 }));

    mkdirSync(options.outputDir, { recursive: true });
    if (options.encrypt) {
      await encryptBackupFile(tarGzPath, archivePath, options.password!);
    } else {
      const tmpDest = `${archivePath}.${process.pid}.${Date.now()}.tmp`;
      await pipeline(createReadStream(tarGzPath), createWriteStream(tmpDest, { mode: 0o600 }));
      renameSync(tmpDest, archivePath);
    }

    const size = statSync(archivePath).size;
    return { archivePath, archiveName, size, manifest };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

async function resolveTarGz(archivePath: string, password: string | undefined, tempDir: string): Promise<string> {
  const encrypted = archivePath.endsWith(".enc") || isEncryptedBackupHeader(archivePath);
  if (!encrypted) return archivePath;
  const decrypted = join(tempDir, "decrypted.tar.gz");
  await decryptBackupFile(archivePath, decrypted, password ?? "");
  return decrypted;
}

export async function inspectBackupArchive(archivePath: string, password?: string): Promise<BackupManifest> {
  const tempDir = mkdtempSync(join(tmpdir(), "hob-inspect-"));
  try {
    const tarGz = await resolveTarGz(archivePath, password, tempDir);
    const raw = await runTarStdout(["-xOzf", tarGz, "manifest.json"]);
    const manifest = JSON.parse(raw.toString("utf8")) as Partial<BackupManifest>;
    if (manifest.formatVersion !== 1 || typeof manifest.hobVersion !== "string" || !Array.isArray(manifest.categories)) {
      throw new Error("备份清单（manifest.json）格式无效。");
    }
    return manifest as BackupManifest;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export async function extractBackupArchive(archivePath: string, destDir: string, password?: string): Promise<BackupManifest> {
  const manifest = await inspectBackupArchive(archivePath, password);
  const tempDir = mkdtempSync(join(tmpdir(), "hob-extract-"));
  try {
    const tarGz = await resolveTarGz(archivePath, password, tempDir);
    mkdirSync(destDir, { recursive: true });
    await runTar(["-xzf", tarGz, "-C", destDir]);
    return manifest;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}
