// 系统级 apt / 本地 .deb 声明式持久化与非阻塞启动自动补装。
// 清单目录：<dataDir>/system-packages/
//   manifest.json  — 声明式清单（version: 1, apt, debs, aptSources, untrackedDebs, updatedAt）
//   debs/          — 本地 .deb 归档（sha256 校验，防重建时原下载链接过期）
//   sources/       — 第三方 APT 源配置副本（.list / .sources）
//   keyrings/      — 第三方 APT 源 GPG 密钥副本（.gpg / .asc）
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";

export const MANIFEST_VERSION = 1;
export const DEFAULT_BASE_PACKAGES_LIST = "/app/base-packages.list";
export const PACKAGE_NAME_RE = /^[a-z0-9][a-z0-9+.-]{1,127}$/;
export const REPO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const SHA256_RE = /^[a-f0-9]{64}$/;
export const SYNC_LOCK_STALE_MS = 5 * 60 * 1000;

const SAFE_FILENAME_SEG_RE = /[^a-zA-Z0-9.+~-]/g;

const firstLine = (s) => String(s || "").trim().split("\n")[0].slice(0, 300);

export class PackageError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function isValidPackageName(name) {
  return typeof name === "string" && PACKAGE_NAME_RE.test(name) && !name.includes("..");
}

export function isValidRepoName(name) {
  return typeof name === "string" && REPO_NAME_RE.test(name) && !name.includes("..");
}

export function systemPackagesDir(dataDir = "/data") {
  return path.join(dataDir, "system-packages");
}

function resolveTargetOwner(dataDir) {
  try {
    const st = fs.statSync(dataDir);
    if (st.uid > 0 || st.gid > 0) return { uid: st.uid, gid: st.gid };
  } catch {}
  return { uid: 1000, gid: 1000 };
}

function chownIfRoot(targetPath, dataDir) {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    const { uid, gid } = resolveTargetOwner(dataDir);
    try {
      fs.chownSync(targetPath, uid, gid);
    } catch {}
  }
}

export function ensureSystemPackageDirs(dataDir = "/data") {
  const pkgDir = systemPackagesDir(dataDir);
  for (const dir of [
    pkgDir,
    path.join(pkgDir, "debs"),
    path.join(pkgDir, "sources"),
    path.join(pkgDir, "keyrings"),
  ]) {
    fs.mkdirSync(dir, { recursive: true });
    chownIfRoot(dir, dataDir);
  }
  return pkgDir;
}

export function emptyManifest() {
  return {
    version: MANIFEST_VERSION,
    apt: [],
    debs: [],
    aptSources: [],
    untrackedDebs: [],
    updatedAt: null,
  };
}

export function normalizeManifest(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PackageError("bad_manifest", "系统包清单格式无效：须为 JSON 对象");
  }
  if (raw.version !== undefined && raw.version !== MANIFEST_VERSION) {
    throw new PackageError("bad_manifest", `不支持的系统包清单版本：${raw.version}`);
  }
  const apt = Array.isArray(raw.apt)
    ? [...new Set(raw.apt.filter((x) => typeof x === "string"))].sort()
    : [];
  const debs = Array.isArray(raw.debs)
    ? raw.debs
        .filter((d) => d && typeof d === "object" && !Array.isArray(d))
        .map((d) => ({
          package: typeof d.package === "string" ? d.package : "",
          version: typeof d.version === "string" ? d.version : "",
          file: typeof d.file === "string" ? d.file : "",
          sha256: typeof d.sha256 === "string" ? d.sha256.toLowerCase() : "",
          addedAt: typeof d.addedAt === "string" ? d.addedAt : null,
        }))
    : [];
  const aptSources = Array.isArray(raw.aptSources)
    ? raw.aptSources
        .filter((s) => s && typeof s === "object" && !Array.isArray(s))
        .map((s) => ({
          name: typeof s.name === "string" ? s.name : "",
          listFile: typeof s.listFile === "string" ? s.listFile : "",
          ...(typeof s.keyringFile === "string" && s.keyringFile ? { keyringFile: s.keyringFile } : {}),
        }))
    : [];
  const untrackedDebs = Array.isArray(raw.untrackedDebs)
    ? [...new Set(raw.untrackedDebs.filter((x) => typeof x === "string"))].sort()
    : [];
  return {
    version: MANIFEST_VERSION,
    apt,
    debs,
    aptSources,
    untrackedDebs,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
  };
}

export function readManifest(dataDir = "/data") {
  const pkgDir = systemPackagesDir(dataDir);
  const file = path.join(pkgDir, "manifest.json");
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return emptyManifest();
    throw e;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new PackageError("bad_manifest", `系统包清单 manifest.json 损坏：${e.message}`);
  }
  return normalizeManifest(parsed);
}

export function writeManifest(dataDir, manifest) {
  const pkgDir = ensureSystemPackageDirs(dataDir);
  const file = path.join(pkgDir, "manifest.json");
  const normalized = normalizeManifest(manifest);
  const content = `${JSON.stringify(normalized, null, 2)}\n`;
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, content, { mode: 0o644 });
  fs.chmodSync(tmp, 0o644);
  chownIfRoot(tmp, dataDir);
  fs.renameSync(tmp, file);
  return normalized;
}

export function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return hash.digest("hex");
}

/**
 * 严格校验清单引用的相对文件路径：
 * - 必须是 `<subdir>/<basename>` 形式（禁止绝对路径、反斜杠、空字节、`..`、多级嵌套）
 * - 拒绝符号链接，确认 realpath 严格落在 `<pkgDir>/<subdir>/` 内
 */
export function resolveSafePackageFile(pkgDir, subdir, relPath, { mustExist = true, allowedExtensions = null } = {}) {
  if (typeof relPath !== "string" || !relPath || relPath.includes("\0") || relPath.includes("\\")) {
    throw new PackageError("invalid_path", `非法文件路径：${String(relPath)}`);
  }
  if (path.isAbsolute(relPath)) {
    throw new PackageError("invalid_path", `禁止使用绝对路径：${relPath}`);
  }
  const parts = relPath.split("/");
  if (parts.length !== 2 || parts[0] !== subdir) {
    throw new PackageError("invalid_path", `文件路径必须位于 ${subdir}/ 目录内：${relPath}`);
  }
  const basename = parts[1];
  if (!basename || basename === "." || basename === ".." || basename.includes("..")) {
    throw new PackageError("invalid_path", `文件路径包含越界片段：${relPath}`);
  }
  if (allowedExtensions && !allowedExtensions.some((ext) => basename.endsWith(ext))) {
    throw new PackageError("invalid_path", `文件扩展名不受支持（允许 ${allowedExtensions.join("/")}）：${relPath}`);
  }

  const pkgDirAbs = path.resolve(pkgDir);
  let pkgDirStat;
  try {
    pkgDirStat = fs.lstatSync(pkgDirAbs);
  } catch (e) {
    if (e.code === "ENOENT") throw new PackageError("file_not_found", `系统包目录不存在：${pkgDirAbs}`);
    throw e;
  }
  if (pkgDirStat.isSymbolicLink()) {
    throw new PackageError("symlink_not_allowed", `系统包目录禁止为符号链接：${pkgDirAbs}`);
  }
  if (!pkgDirStat.isDirectory()) {
    throw new PackageError("invalid_path", `系统包路径不是目录：${pkgDirAbs}`);
  }

  const subdirAbs = path.resolve(pkgDirAbs, subdir);
  let subdirStat;
  try {
    subdirStat = fs.lstatSync(subdirAbs);
  } catch (e) {
    if (e.code === "ENOENT") throw new PackageError("file_not_found", `系统包目录缺少子目录 ${subdir}/`);
    throw e;
  }
  if (subdirStat.isSymbolicLink()) {
    throw new PackageError("symlink_not_allowed", `禁止子目录为符号链接：${subdir}`);
  }
  if (!subdirStat.isDirectory()) {
    throw new PackageError("invalid_path", `目标子路径不是目录：${subdir}`);
  }

  const realPkgDir = fs.realpathSync(pkgDirAbs);
  const realSubdir = fs.realpathSync(subdirAbs);
  if (path.dirname(realSubdir) !== realPkgDir || path.basename(realSubdir) !== subdir) {
    throw new PackageError("invalid_path", `子目录真实路径越界：${subdir}`);
  }

  const fullPath = path.resolve(pkgDirAbs, relPath);
  if (!fullPath.startsWith(subdirAbs + path.sep)) {
    throw new PackageError("invalid_path", `文件路径越界：${relPath}`);
  }

  let stat = null;
  try {
    stat = fs.lstatSync(fullPath);
  } catch (e) {
    if (e.code === "ENOENT") {
      if (mustExist) throw new PackageError("file_not_found", `找不到文件：${relPath}`);
      return { fullPath, exists: false, basename };
    }
    throw e;
  }

  if (stat.isSymbolicLink()) {
    throw new PackageError("symlink_not_allowed", `禁止引用符号链接：${relPath}`);
  }
  if (!stat.isFile()) {
    throw new PackageError("not_a_file", `目标不是普通文件：${relPath}`);
  }

  const realFile = fs.realpathSync(fullPath);
  if (!realFile.startsWith(realSubdir + path.sep)) {
    throw new PackageError("invalid_path", `文件真实路径越界：${relPath}`);
  }

  return { fullPath, exists: true, basename };
}

export function parseBasePackages(text) {
  const set = new Set();
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const pkg = line.split(":")[0].trim();
    if (isValidPackageName(pkg)) set.add(pkg);
  }
  return set;
}

export function parseDpkgInstalled(stdout) {
  const installed = new Set();
  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const [rawPkg, rawStatus] = rawLine.split("\t");
    if (!rawPkg || !rawStatus) continue;
    if (!rawStatus.startsWith("ii")) continue;
    const pkg = rawPkg.split(":")[0].trim();
    if (isValidPackageName(pkg)) installed.add(pkg);
  }
  return installed;
}

/**
 * 解析 `apt-cache policy` 输出，返回在配置好的 APT 仓库中可解析（不仅来自 /var/lib/dpkg/status）的包集合。
 */
export function parseAptCachePolicyAvailable(stdout) {
  const available = new Set();
  let currentPkg = null;
  let inVersionTable = false;
  for (const line of String(stdout || "").split(/\r?\n/)) {
    const pkgMatch = /^([a-z0-9][a-z0-9+.-]{1,127})(?::[a-z0-9-]+)?:\s*$/.exec(line);
    if (pkgMatch) {
      currentPkg = pkgMatch[1];
      inVersionTable = false;
      continue;
    }
    if (!currentPkg) continue;
    if (/^\s+Version table:/.test(line)) {
      inVersionTable = true;
      continue;
    }
    if (!inVersionTable) continue;
    if (line.trimStart().startsWith("***")) continue;
    const srcMatch = /^\s+\d+\s+(\S+)/.exec(line);
    if (!srcMatch) continue;
    const source = srcMatch[1];
    if (/^\d+$/.test(source)) continue;
    if (source === "/var/lib/dpkg/status") continue;
    available.add(currentPkg);
  }
  return available;
}

/**
 * 纯函数：根据基础包基线、当前手动安装包、当前已安装包及 APT 仓库可用集，计算下一份 manifest。
 */
export function computePackageSyncDiff({
  prevManifest = emptyManifest(),
  basePackages = new Set(),
  manualPackages = [],
  installedPackages = null,
  aptRepoPackages = new Set(),
  now = new Date().toISOString(),
}) {
  const prev = normalizeManifest(prevManifest);
  const manualSet = new Set();
  for (const raw of manualPackages) {
    const pkg = String(raw || "").trim().split(":")[0];
    if (isValidPackageName(pkg)) manualSet.add(pkg);
  }
  const installedSet = installedPackages ? new Set(installedPackages) : new Set(manualSet);
  const prevAptSet = new Set(prev.apt);

  // 仅保留仍处于已安装状态的归档 .deb 记录（被用户 apt remove 后自动移出，避免重建复生）
  const nextDebs = prev.debs.filter((d) => isValidPackageName(d.package) && installedSet.has(d.package));
  const archivedDebNames = new Set(nextDebs.map((d) => d.package));

  const nextApt = [];
  const nextUntracked = [];
  const delta = [...manualSet]
    .filter((pkg) => !basePackages.has(pkg) && installedSet.has(pkg))
    .sort();

  for (const pkg of delta) {
    if (archivedDebNames.has(pkg)) continue;
    if (aptRepoPackages.has(pkg) || prevAptSet.has(pkg)) {
      nextApt.push(pkg);
    } else {
      nextUntracked.push(pkg);
    }
  }

  return {
    version: MANIFEST_VERSION,
    apt: [...new Set(nextApt)].sort(),
    debs: nextDebs,
    aptSources: prev.aptSources,
    untrackedDebs: [...new Set(nextUntracked)].sort(),
    updatedAt: now,
  };
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

export function acquireSyncLock(lockPath, { staleMs = SYNC_LOCK_STALE_MS, dataDir = null } = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o644);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
      } finally {
        fs.closeSync(fd);
      }
      if (dataDir) chownIfRoot(lockPath, dataDir);
      return true;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let stale = false;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          stale = true;
        } else {
          const info = JSON.parse(fs.readFileSync(lockPath, "utf8"));
          if (Number.isInteger(info?.pid) && !isProcessAlive(info.pid)) {
            stale = true;
          }
        }
      } catch {
        // 锁文件可能刚被释放或内容残缺，再试一次
        stale = attempt === 0;
      }
      if (!stale || attempt === 1) return false;
      try {
        fs.rmSync(lockPath, { force: true });
      } catch {}
    }
  }
  return false;
}

export function releaseSyncLock(lockPath) {
  try {
    fs.rmSync(lockPath, { force: true });
  } catch {}
}

export function defaultRunCmd(cmd, args, { env, timeoutMs = 120_000, maxBuffer = 4 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    const cleanEnv = {};
    for (const [k, v] of Object.entries(env ?? process.env)) {
      if (v === undefined) continue;
      if (/^(DESKTOP_|HOB_)/i.test(k) && k !== "HOB_PKG_SKIP_SYNC") continue;
      cleanEnv[k] = v;
    }
    execFile(cmd, args, { env: cleanEnv, timeout: timeoutMs, maxBuffer }, (err, stdout, stderr) => {
      if (!err) return resolve({ code: 0, out: String(stdout || ""), err: String(stderr || "") });
      const code = typeof err.code === "number" ? err.code : -1;
      const errMsg = String(stderr || err.message || "");
      resolve({ code, out: String(stdout || ""), err: errMsg });
    });
  });
}

function buildPrivilegedCmd(cmd, args, extraEnv = {}, { isRoot = typeof process.getuid === "function" && process.getuid() === 0 } = {}) {
  const envPairs = Object.entries(extraEnv).map(([k, v]) => `${k}=${v}`);
  if (isRoot) {
    return envPairs.length > 0
      ? { cmd: "env", args: [...envPairs, cmd, ...args] }
      : { cmd, args };
  }
  return {
    cmd: "sudo",
    args: ["-n", "env", ...envPairs, cmd, ...args],
  };
}

/**
 * 从当前系统 dpkg/apt 状态增量同步到 manifest.json。
 * 支持防重入：HOB_PKG_SKIP_SYNC=1（hook 模式下）或已持有 .sync.lock 时直接跳过。
 */
export async function syncSystemPackages({
  dataDir = "/data",
  basePackagesPath = process.env.HOB_BASE_PACKAGES_LIST || DEFAULT_BASE_PACKAGES_LIST,
  fromHook = false,
  env = process.env,
  runCmd = defaultRunCmd,
  now = () => new Date().toISOString(),
} = {}) {
  if (fromHook && env?.HOB_PKG_SKIP_SYNC === "1") {
    return { skipped: true, reason: "skip_env" };
  }
  const pkgDir = ensureSystemPackageDirs(dataDir);
  const lockPath = path.join(pkgDir, ".sync.lock");
  if (!acquireSyncLock(lockPath, { dataDir })) {
    return { skipped: true, reason: "locked" };
  }
  try {
    let basePackages = new Set();
    try {
      basePackages = parseBasePackages(fs.readFileSync(basePackagesPath, "utf8"));
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }

    const manualRes = await runCmd("apt-mark", ["showmanual"], { env, timeoutMs: 30_000 });
    if (manualRes.code !== 0) {
      throw new PackageError("sync_failed", `apt-mark showmanual 失败：${firstLine(manualRes.err || manualRes.out)}`);
    }
    const manualPackages = manualRes.out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

    const dpkgRes = await runCmd("dpkg-query", ["-W", "-f=${Package}\t${db:Status-Abbrev}\n"], { env, timeoutMs: 30_000 });
    if (dpkgRes.code !== 0) {
      throw new PackageError("sync_failed", `dpkg-query 失败：${firstLine(dpkgRes.err || dpkgRes.out)}`);
    }
    const installedPackages = parseDpkgInstalled(dpkgRes.out);

    const prevManifest = readManifest(dataDir);
    const archivedDebNames = new Set(prevManifest.debs.map((d) => d.package));
    const candidates = [...new Set(manualPackages.map((p) => p.split(":")[0]))]
      .filter((p) => isValidPackageName(p) && !basePackages.has(p) && installedPackages.has(p) && !archivedDebNames.has(p));

    let aptRepoPackages = new Set();
    if (candidates.length > 0) {
      const policyRes = await runCmd("apt-cache", ["policy", "--", ...candidates], { env, timeoutMs: 30_000 });
      if (policyRes.code === 0) {
        aptRepoPackages = parseAptCachePolicyAvailable(policyRes.out);
      }
    }

    const nextManifest = computePackageSyncDiff({
      prevManifest,
      basePackages,
      manualPackages,
      installedPackages,
      aptRepoPackages,
      now: typeof now === "function" ? now() : now,
    });
    const saved = writeManifest(dataDir, nextManifest);
    return { skipped: false, manifest: saved };
  } finally {
    releaseSyncLock(lockPath);
  }
}

export function sanitizeFilenameSegment(value, fallback = "unknown") {
  const cleaned = String(value || "").trim().replace(SAFE_FILENAME_SEG_RE, "_").replace(/\.{2,}/g, "_");
  return cleaned || fallback;
}

/**
 * 归档本地 .deb 到 /data/system-packages/debs/ 并更新 manifest.json。
 * 默认先校验包信息与 sha256，可选执行安装（install=true 时安装失败会自动回滚归档文件）。
 */
export async function archiveAndInstallDeb({
  dataDir = "/data",
  debPath,
  install = true,
  runCmd = defaultRunCmd,
  env = process.env,
  now = () => new Date().toISOString(),
  isRoot = typeof process.getuid === "function" && process.getuid() === 0,
} = {}) {
  if (typeof debPath !== "string" || !debPath.trim()) {
    throw new PackageError("bad_request", "请提供 .deb 文件路径");
  }
  const absSource = path.resolve(debPath);
  let srcStat;
  try {
    srcStat = fs.statSync(absSource);
  } catch (e) {
    throw new PackageError("file_not_found", `找不到 .deb 文件：${debPath}`);
  }
  if (!srcStat.isFile()) {
    throw new PackageError("not_a_file", `不是普通文件：${debPath}`);
  }

  const metaRes = await runCmd(
    "dpkg-deb",
    ["--show", "--showformat=${Package}\t${Version}\t${Architecture}\n", "--", absSource],
    { env, timeoutMs: 30_000 },
  );
  if (metaRes.code !== 0) {
    throw new PackageError("bad_deb", `读取 .deb 元数据失败：${firstLine(metaRes.err || metaRes.out)}`);
  }
  const [pkgName = "", pkgVersion = "", pkgArch = "all"] = metaRes.out.trim().split("\t");
  if (!isValidPackageName(pkgName)) {
    throw new PackageError("bad_package_name", `非法的 .deb 包名：${pkgName}`);
  }

  const pkgDir = ensureSystemPackageDirs(dataDir);
  const safeVer = sanitizeFilenameSegment(pkgVersion, "0");
  const safeArch = sanitizeFilenameSegment(pkgArch, "all");
  const archiveName = `${pkgName}_${safeVer}_${safeArch}.deb`;
  const relFile = `debs/${archiveName}`;
  const { fullPath: destPath } = resolveSafePackageFile(pkgDir, "debs", relFile, {
    mustExist: false,
    allowedExtensions: [".deb"],
  });

  const lockPath = path.join(pkgDir, ".sync.lock");
  if (!acquireSyncLock(lockPath, { dataDir })) {
    throw new PackageError("busy", "另一个系统包同步或补装任务正在进行，请稍后重试");
  }

  const prevManifest = readManifest(dataDir);
  const previouslyReferenced = prevManifest.debs.some((d) => d.file === relFile);
  const tmpCopy = `${destPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  let copiedNewFile = false;
  try {
    if (path.resolve(absSource) !== path.resolve(destPath)) {
      fs.copyFileSync(absSource, tmpCopy);
      fs.chmodSync(tmpCopy, 0o644);
      chownIfRoot(tmpCopy, dataDir);
      fs.renameSync(tmpCopy, destPath);
      copiedNewFile = !previouslyReferenced;
    }
    const sha256 = sha256File(destPath);

    if (install) {
      const updateCmd = buildPrivilegedCmd(
        "apt-get",
        ["update"],
        { HOB_PKG_SKIP_SYNC: "1", DEBIAN_FRONTEND: "noninteractive" },
        { isRoot },
      );
      await runCmd(updateCmd.cmd, updateCmd.args, { env, timeoutMs: 300_000 });

      const installCmd = buildPrivilegedCmd(
        "apt-get",
        ["install", "-y", "--", destPath],
        { HOB_PKG_SKIP_SYNC: "1", DEBIAN_FRONTEND: "noninteractive" },
        { isRoot },
      );
      const instRes = await runCmd(installCmd.cmd, installCmd.args, { env, timeoutMs: 600_000 });
      if (instRes.code !== 0) {
        if (copiedNewFile) {
          try { fs.rmSync(destPath, { force: true }); } catch {}
        }
        throw new PackageError("install_failed", `安装 ${pkgName} 失败：${firstLine(instRes.err || instRes.out)}`);
      }
    }

    // 清理同名旧版归档文件
    const superseded = prevManifest.debs.filter((d) => d.package === pkgName && d.file !== relFile);
    for (const old of superseded) {
      try {
        const info = resolveSafePackageFile(pkgDir, "debs", old.file, { mustExist: false, allowedExtensions: [".deb"] });
        if (info.exists) fs.rmSync(info.fullPath, { force: true });
      } catch {}
    }

    const entry = {
      package: pkgName,
      version: pkgVersion,
      file: relFile,
      sha256,
      addedAt: typeof now === "function" ? now() : now,
    };
    const nextManifest = writeManifest(dataDir, {
      ...prevManifest,
      apt: prevManifest.apt.filter((p) => p !== pkgName),
      untrackedDebs: prevManifest.untrackedDebs.filter((p) => p !== pkgName),
      debs: [...prevManifest.debs.filter((d) => d.package !== pkgName), entry],
      updatedAt: entry.addedAt,
    });
    return { entry, manifest: nextManifest };
  } finally {
    try { fs.rmSync(tmpCopy, { force: true }); } catch {}
    releaseSyncLock(lockPath);
  }
}

export async function addAptSource({
  dataDir = "/data",
  name,
  listPath,
  keyringPath = null,
  applyToSystem = true,
  runCmd = defaultRunCmd,
  env = process.env,
  now = () => new Date().toISOString(),
  isRoot = typeof process.getuid === "function" && process.getuid() === 0,
} = {}) {
  if (!isValidRepoName(name)) {
    throw new PackageError("bad_repo_name", `非法的仓库名：${String(name)}`);
  }
  const absList = path.resolve(String(listPath || ""));
  if (!fs.existsSync(absList) || !fs.statSync(absList).isFile()) {
    throw new PackageError("file_not_found", `找不到源配置文件：${listPath}`);
  }
  const listExt = absList.endsWith(".sources") ? ".sources" : ".list";
  const pkgDir = ensureSystemPackageDirs(dataDir);
  const relList = `sources/${name}${listExt}`;
  const { fullPath: destList, basename: listBase } = resolveSafePackageFile(pkgDir, "sources", relList, {
    mustExist: false,
    allowedExtensions: [".list", ".sources"],
  });
  fs.copyFileSync(absList, destList);
  fs.chmodSync(destList, 0o644);
  chownIfRoot(destList, dataDir);

  let relKeyring = null;
  let destKeyring = null;
  let keyringBase = null;
  if (keyringPath) {
    const absKey = path.resolve(String(keyringPath));
    if (!fs.existsSync(absKey) || !fs.statSync(absKey).isFile()) {
      throw new PackageError("file_not_found", `找不到密钥文件：${keyringPath}`);
    }
    const keyExt = absKey.endsWith(".asc") ? ".asc" : ".gpg";
    relKeyring = `keyrings/${name}${keyExt}`;
    const info = resolveSafePackageFile(pkgDir, "keyrings", relKeyring, {
      mustExist: false,
      allowedExtensions: [".gpg", ".asc"],
    });
    destKeyring = info.fullPath;
    keyringBase = info.basename;
    fs.copyFileSync(absKey, destKeyring);
    fs.chmodSync(destKeyring, 0o644);
    chownIfRoot(destKeyring, dataDir);
  }

  if (applyToSystem) {
    if (destKeyring && keyringBase) {
      const cmd = buildPrivilegedCmd("install", ["-m", "0644", "--", destKeyring, `/usr/share/keyrings/${keyringBase}`], {}, { isRoot });
      const res = await runCmd(cmd.cmd, cmd.args, { env, timeoutMs: 30_000 });
      if (res.code !== 0) {
        throw new PackageError("source_apply_failed", `写入密钥到 /usr/share/keyrings 失败：${firstLine(res.err || res.out)}`);
      }
    }
    const cmd = buildPrivilegedCmd("install", ["-m", "0644", "--", destList, `/etc/apt/sources.list.d/${listBase}`], {}, { isRoot });
    const res = await runCmd(cmd.cmd, cmd.args, { env, timeoutMs: 30_000 });
    if (res.code !== 0) {
      throw new PackageError("source_apply_failed", `写入源配置到 /etc/apt/sources.list.d 失败：${firstLine(res.err || res.out)}`);
    }
  }

  const prev = readManifest(dataDir);
  const entry = { name, listFile: relList, ...(relKeyring ? { keyringFile: relKeyring } : {}) };
  const manifest = writeManifest(dataDir, {
    ...prev,
    aptSources: [...prev.aptSources.filter((s) => s.name !== name), entry],
    updatedAt: typeof now === "function" ? now() : now,
  });
  return { entry, manifest };
}

export class PackageManager {
  constructor({
    dataDir = "/data",
    basePackagesPath = process.env.HOB_BASE_PACKAGES_LIST || DEFAULT_BASE_PACKAGES_LIST,
    isSudoAvailable = () => false,
    runCmd = defaultRunCmd,
    onStateChange = () => {},
    now = () => new Date().toISOString(),
    isRoot = typeof process.getuid === "function" && process.getuid() === 0,
    lockWaitMs = 10_000,
    lockPollMs = 100,
    aptSourcesDir = "/etc/apt/sources.list.d",
    keyringsDir = "/usr/share/keyrings",
  } = {}) {
    this.dataDir = dataDir;
    this.basePackagesPath = basePackagesPath;
    this.isSudoAvailable = isSudoAvailable;
    this.runCmd = runCmd;
    this.onStateChange = onStateChange;
    this.now = now;
    this.isRoot = isRoot;
    this.lockWaitMs = lockWaitMs;
    this.lockPollMs = lockPollMs;
    this.aptSourcesDir = aptSourcesDir;
    this.keyringsDir = keyringsDir;
    this._restorePromise = null;
    this._state = {
      status: "idle",
      startedAt: null,
      finishedAt: null,
      total: 0,
      missing: 0,
      installed: [],
      alreadyInstalled: [],
      failed: [],
      error: null,
    };
  }

  getRestoreState() {
    return {
      ...this._state,
      installed: [...this._state.installed],
      alreadyInstalled: [...this._state.alreadyInstalled],
      failed: this._state.failed.map((f) => ({ ...f })),
    };
  }

  _setState(patch) {
    this._state = { ...this._state, ...patch };
    try {
      this.onStateChange(this.getRestoreState());
    } catch {}
  }

  readManifest() {
    return readManifest(this.dataDir);
  }

  isRestoring() {
    return this._restorePromise !== null;
  }

  async reconcileOnBoot({ autoRestore = true } = {}) {
    if (!autoRestore) return this.getRestoreState();
    return this.restore();
  }

  restore() {
    if (this._restorePromise) return this._restorePromise;
    const task = this._runRestore().finally(() => {
      if (this._restorePromise === task) this._restorePromise = null;
    });
    this._restorePromise = task;
    return task;
  }

  async _runRestore() {
    const startedAt = this.now();
    let manifest;
    try {
      manifest = this.readManifest();
    } catch (e) {
      this._setState({
        status: "failed",
        startedAt,
        finishedAt: this.now(),
        total: 0,
        missing: 0,
        installed: [],
        alreadyInstalled: [],
        failed: [],
        error: e.message || String(e),
      });
      return this.getRestoreState();
    }

    const total = manifest.apt.length + manifest.debs.length;
    if (total === 0 && manifest.aptSources.length === 0) {
      this._setState({
        status: "done",
        startedAt,
        finishedAt: this.now(),
        total: 0,
        missing: 0,
        installed: [],
        alreadyInstalled: [],
        failed: [],
        error: null,
      });
      return this.getRestoreState();
    }

    const pkgDir = ensureSystemPackageDirs(this.dataDir);
    const lockPath = path.join(pkgDir, ".sync.lock");
    let locked = acquireSyncLock(lockPath, { dataDir: this.dataDir });
    if (!locked && this.lockWaitMs > 0) {
      const deadline = Date.now() + this.lockWaitMs;
      while (!locked && Date.now() < deadline) {
        const waitMs = Math.min(this.lockPollMs, Math.max(1, deadline - Date.now()));
        await new Promise((r) => setTimeout(r, waitMs));
        locked = acquireSyncLock(lockPath, { dataDir: this.dataDir });
      }
    }
    if (!locked) {
      this._setState({
        status: "failed",
        startedAt,
        finishedAt: this.now(),
        total,
        missing: total,
        installed: [],
        alreadyInstalled: [],
        failed: [],
        error: "另一个系统包同步或补装任务正在进行，未能获取锁",
      });
      return this.getRestoreState();
    }

    try {
      const alreadyInstalled = [];
      const missingApt = [];
      const missingDebs = [];

      if (total > 0) {
        const dpkgRes = await this.runCmd("dpkg-query", ["-W", "-f=${Package}\t${db:Status-Abbrev}\n"], { timeoutMs: 30_000 });
        if (dpkgRes.code !== 0) {
          this._setState({
            status: "failed",
            startedAt,
            finishedAt: this.now(),
            total,
            missing: total,
            installed: [],
            alreadyInstalled: [],
            failed: [],
            error: `查询已安装包失败：${firstLine(dpkgRes.err || dpkgRes.out)}`,
          });
          return this.getRestoreState();
        }
        const installedSet = parseDpkgInstalled(dpkgRes.out);

        for (const pkg of manifest.apt) {
          if (isValidPackageName(pkg) && installedSet.has(pkg)) alreadyInstalled.push(pkg);
          else missingApt.push(pkg);
        }
        for (const deb of manifest.debs) {
          if (isValidPackageName(deb.package) && installedSet.has(deb.package)) alreadyInstalled.push(deb.package);
          else missingDebs.push(deb);
        }
      }

      // 检查第三方 APT 源与密钥是否已就位（即便 apt/debs 均为空或均已安装，重建后也需恢复自定义源）
      const missingSources = [];
      for (const src of manifest.aptSources) {
        try {
          if (!isValidRepoName(src.name)) {
            missingSources.push(src);
            continue;
          }
          const listInfo = resolveSafePackageFile(pkgDir, "sources", src.listFile, {
            mustExist: true,
            allowedExtensions: [".list", ".sources"],
          });
          let needsRestore = !fs.existsSync(path.join(this.aptSourcesDir, listInfo.basename));
          if (!needsRestore && src.keyringFile) {
            const keyInfo = resolveSafePackageFile(pkgDir, "keyrings", src.keyringFile, {
              mustExist: true,
              allowedExtensions: [".gpg", ".asc"],
            });
            needsRestore = !fs.existsSync(path.join(this.keyringsDir, keyInfo.basename));
          }
          if (needsRestore) missingSources.push(src);
        } catch {
          missingSources.push(src);
        }
      }

      const missingCount = missingApt.length + missingDebs.length;

      // 快速路径：全部声明的包与 APT 源均已就位，无需 sudo 或 apt-get update
      if (missingCount === 0 && missingSources.length === 0) {
        this._setState({
          status: "done",
          startedAt,
          finishedAt: this.now(),
          total,
          missing: 0,
          installed: [],
          alreadyInstalled,
          failed: [],
          error: null,
        });
        return this.getRestoreState();
      }

      if (!this.isRoot && !this.isSudoAvailable()) {
        const failed = [
          ...missingSources.map((s) => ({ name: String(s.name || s.listFile), type: "source", error: "sudo 不可用" })),
          ...missingApt.map((name) => ({ name: String(name), type: "apt", error: "sudo 不可用" })),
          ...missingDebs.map((d) => ({ name: String(d.package || d.file), type: "deb", error: "sudo 不可用" })),
        ];
        this._setState({
          status: "failed",
          startedAt,
          finishedAt: this.now(),
          total,
          missing: missingCount,
          installed: [],
          alreadyInstalled,
          failed,
          error: "容器已关闭 sudo，无法自动补装系统包",
        });
        return this.getRestoreState();
      }

      this._setState({
        status: "running",
        startedAt,
        finishedAt: null,
        total,
        missing: missingCount,
        installed: [],
        alreadyInstalled,
        failed: [],
        error: null,
      });

      const installed = [];
      const failed = [];
      let sourcesRestored = 0;
      const skipEnv = { HOB_PKG_SKIP_SYNC: "1", DEBIAN_FRONTEND: "noninteractive" };

      // ② 恢复缺失的第三方 aptSources 与 keyrings（严格校验路径防穿越）
      for (const src of missingSources) {
        try {
          if (!isValidRepoName(src.name)) {
            throw new PackageError("bad_repo_name", `非法仓库名：${src.name}`);
          }
          if (src.keyringFile) {
            const keyInfo = resolveSafePackageFile(pkgDir, "keyrings", src.keyringFile, {
              mustExist: true,
              allowedExtensions: [".gpg", ".asc"],
            });
            const kCmd = buildPrivilegedCmd("install", ["-m", "0644", "--", keyInfo.fullPath, path.join(this.keyringsDir, keyInfo.basename)], {}, { isRoot: this.isRoot });
            const kRes = await this.runCmd(kCmd.cmd, kCmd.args, { timeoutMs: 30_000 });
            if (kRes.code !== 0) throw new Error(firstLine(kRes.err || kRes.out));
          }
          const listInfo = resolveSafePackageFile(pkgDir, "sources", src.listFile, {
            mustExist: true,
            allowedExtensions: [".list", ".sources"],
          });
          const lCmd = buildPrivilegedCmd("install", ["-m", "0644", "--", listInfo.fullPath, path.join(this.aptSourcesDir, listInfo.basename)], {}, { isRoot: this.isRoot });
          const lRes = await this.runCmd(lCmd.cmd, lCmd.args, { timeoutMs: 30_000 });
          if (lRes.code !== 0) throw new Error(firstLine(lRes.err || lRes.out));
          sourcesRestored++;
        } catch (e) {
          failed.push({ name: String(src.name || src.listFile), type: "source", error: e.message || String(e) });
        }
      }

      // 校验 apt 包名
      const validMissingApt = [];
      for (const pkg of missingApt) {
        if (!isValidPackageName(pkg)) {
          failed.push({ name: String(pkg), type: "apt", error: `非法包名：${pkg}` });
        } else {
          validMissingApt.push(pkg);
        }
      }

      // 校验本地 .deb 路径与 sha256（任何不合法项在调用 apt 前即拒绝）
      const validMissingDebs = [];
      for (const deb of missingDebs) {
        const label = String(deb.package || deb.file || "(unknown)");
        try {
          if (!isValidPackageName(deb.package)) {
            throw new PackageError("bad_package_name", `非法包名：${deb.package}`);
          }
          if (typeof deb.sha256 !== "string" || !SHA256_RE.test(deb.sha256)) {
            throw new PackageError("bad_sha256", `缺少或非法的 sha256 摘要`);
          }
          const fileInfo = resolveSafePackageFile(pkgDir, "debs", deb.file, {
            mustExist: true,
            allowedExtensions: [".deb"],
          });
          const actualSha = sha256File(fileInfo.fullPath);
          if (actualSha !== deb.sha256) {
            throw new PackageError("sha256_mismatch", `SHA-256 校验失败（期望 ${deb.sha256.slice(0, 12)}…，实际 ${actualSha.slice(0, 12)}…）`);
          }
          validMissingDebs.push({ deb, fullPath: fileInfo.fullPath });
        } catch (e) {
          failed.push({ name: label, type: "deb", error: e.message || String(e) });
        }
      }

      // ③ 仅当有合法待安装包时执行一次 apt-get update
      let updateErr = null;
      if (validMissingApt.length > 0 || validMissingDebs.length > 0) {
        const updCmd = buildPrivilegedCmd("apt-get", ["update"], skipEnv, { isRoot: this.isRoot });
        const updRes = await this.runCmd(updCmd.cmd, updCmd.args, { timeoutMs: 300_000 });
        if (updRes.code !== 0) {
          updateErr = firstLine(updRes.err || updRes.out) || "apt-get update 失败";
        }
      }

      // ④ 批量安装缺失 apt 包；批量失败则降级逐包安装
      if (validMissingApt.length > 0) {
        const batchCmd = buildPrivilegedCmd(
          "apt-get",
          ["install", "-y", "--no-install-recommends", "--", ...validMissingApt],
          skipEnv,
          { isRoot: this.isRoot },
        );
        const batchRes = await this.runCmd(batchCmd.cmd, batchCmd.args, { timeoutMs: 600_000 });
        if (batchRes.code === 0) {
          installed.push(...validMissingApt);
        } else if (validMissingApt.length === 1) {
          failed.push({
            name: validMissingApt[0],
            type: "apt",
            error: firstLine(batchRes.err || batchRes.out) || updateErr || "apt-get install 失败",
          });
        } else {
          for (const pkg of validMissingApt) {
            const oneCmd = buildPrivilegedCmd(
              "apt-get",
              ["install", "-y", "--no-install-recommends", "--", pkg],
              skipEnv,
              { isRoot: this.isRoot },
            );
            const oneRes = await this.runCmd(oneCmd.cmd, oneCmd.args, { timeoutMs: 300_000 });
            if (oneRes.code === 0) {
              installed.push(pkg);
            } else {
              failed.push({
                name: pkg,
                type: "apt",
                error: firstLine(oneRes.err || oneRes.out) || updateErr || "apt-get install 失败",
              });
            }
          }
        }
      }

      // ⑤ 依次安装已通过路径与 sha256 校验的本地 .deb
      for (const { deb, fullPath } of validMissingDebs) {
        const debCmd = buildPrivilegedCmd("apt-get", ["install", "-y", "--", fullPath], skipEnv, { isRoot: this.isRoot });
        const debRes = await this.runCmd(debCmd.cmd, debCmd.args, { timeoutMs: 600_000 });
        if (debRes.code === 0) {
          installed.push(deb.package);
        } else {
          failed.push({
            name: deb.package,
            type: "deb",
            error: firstLine(debRes.err || debRes.out) || updateErr || "本地 .deb 安装失败",
          });
        }
      }

      // ⑥ 汇总最终状态
      let status;
      let error = null;
      if (failed.length === 0) {
        status = "done";
      } else if (installed.length > 0 || alreadyInstalled.length > 0 || sourcesRestored > 0) {
        status = "partial";
        error = `${failed.length} 项系统包补装失败`;
      } else {
        status = "failed";
        error = failed[0]?.error || updateErr || "系统包补装失败";
      }

      this._setState({
        status,
        startedAt,
        finishedAt: this.now(),
        total,
        missing: missingCount,
        installed,
        alreadyInstalled,
        failed,
        error,
      });
      return this.getRestoreState();
    } finally {
      if (locked) releaseSyncLock(lockPath);
    }
  }

  async removePackage(name, { uninstall = false } = {}) {
    if (!isValidPackageName(name)) {
      throw new PackageError("bad_package_name", `非法的系统包名：${String(name)}`);
    }
    if (uninstall && !this.isRoot && !this.isSudoAvailable()) {
      throw new PackageError("sudo_unavailable", "容器已关闭 sudo，无法卸载系统包");
    }

    const pkgDir = systemPackagesDir(this.dataDir);
    const prev = this.readManifest();
    const hadApt = prev.apt.includes(name);
    const matchingDebs = prev.debs.filter((d) => d.package === name);
    const hadUntracked = prev.untrackedDebs.includes(name);
    const removed = hadApt || matchingDebs.length > 0 || hadUntracked;

    // 仅安全删除位于 debs/ 内的归档文件（绝不信任越界路径或符号链接）
    for (const deb of matchingDebs) {
      try {
        const info = resolveSafePackageFile(pkgDir, "debs", deb.file, {
          mustExist: false,
          allowedExtensions: [".deb"],
        });
        if (info.exists) fs.rmSync(info.fullPath, { force: true });
      } catch {}
    }

    const manifest = removed
      ? writeManifest(this.dataDir, {
          ...prev,
          apt: prev.apt.filter((p) => p !== name),
          debs: prev.debs.filter((d) => d.package !== name),
          untrackedDebs: prev.untrackedDebs.filter((p) => p !== name),
          updatedAt: this.now(),
        })
      : prev;

    let uninstalled = false;
    if (uninstall) {
      const rmCmd = buildPrivilegedCmd(
        "apt-get",
        ["remove", "-y", "--", name],
        { HOB_PKG_SKIP_SYNC: "1", DEBIAN_FRONTEND: "noninteractive" },
        { isRoot: this.isRoot },
      );
      const res = await this.runCmd(rmCmd.cmd, rmCmd.args, { timeoutMs: 300_000 });
      if (res.code !== 0) {
        throw new PackageError("uninstall_failed", `卸载 ${name} 失败：${firstLine(res.err || res.out)}`);
      }
      uninstalled = true;
    }

    return { removed, uninstalled, manifest };
  }
}
