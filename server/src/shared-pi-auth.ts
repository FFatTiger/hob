// 只读共享本机 pi auth.json（HOB_LOCAL_PI_DIR/auth.json）的安全原子读器：
// - 绝不写回、绝不建文件、绝不写锁文件、绝不改权限/时间戳（支持只读挂载目录）
// - 安全边界：拒绝与 Hob 引擎目录重叠、拒绝目录/文件符号链接（O_NOFOLLOW + lstat/fstat）、
//   拒绝非普通文件、拒绝超过上限的大文件、拒绝 POSIX 全局可写（0o002）文件或目录、明确区分缺失/不可读
// - 并发一致性：通过读前后双 stat（dev/ino/size/mtimeNs/ctimeNs）一致性校验 + 截断/半写 JSON 短退避重试，
//   安全容忍 pi 刷新令牌时的原地 writeFileSync 与原子 rename 写
// - 每次读取均直接感知磁盘变化（包括同毫秒同字节长度覆盖），并在极端短暂半写时按需回退最近一次完整快照
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { OAuthCredential } from "@earendil-works/pi-ai";
import { pathsOverlap } from "./oauth-policy.ts";

const MAX_AUTH_BYTES = 512 * 1024;
const DEFAULT_RETRY_DELAYS_MS = [15, 25, 40, 60, 80];

export type SharedPiAuthStatus = "ok" | "missing" | "unreadable" | "unsafe" | "corrupt" | "stale-fallback";
export type SharedPiAuthUnsafeReason = "symlink" | "not-regular" | "too-large" | "unsafe-permissions" | "overlap";

export interface SharedPiAuthReaderOptions {
  /** 动态解析本机 pi auth.json 路径（默认 join(localPiDir(), "auth.json")） */
  resolvePath?: () => string;
  /** 禁止与本机来源重叠的 Hob 自有引擎目录（如 HOB_HOME/system/engine） */
  forbiddenDir?: string;
  /** 并发写冲突（半写 JSON / 双 stat 不一致 / 瞬态 I/O 错误）时的重试退避（毫秒） */
  retryDelaysMs?: readonly number[];
}

export interface SharedPiAuthReadOptions {
  signal?: AbortSignal;
  /** 为 true 时跳过短暂失败的旧快照回退（仍执行完整重试） */
  strict?: boolean;
}

export interface SharedPiAuthSnapshot {
  path: string;
  status: SharedPiAuthStatus;
  unsafeReason?: SharedPiAuthUnsafeReason;
  credentials: Record<string, OAuthCredential>;
}

interface StatStamp {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

interface CachedSnapshot {
  path: string;
  raw: string;
  credentials: Record<string, OAuthCredential>;
}

function sameStamp(a: StatStamp, b: StatStamp): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 本机原有的引擎目录（启动时记下的原值，没启动过就用默认位置）。 */
export function localPiDir(env: NodeJS.ProcessEnv = process.env): string {
  const raw = typeof env.HOB_LOCAL_PI_DIR === "string" ? env.HOB_LOCAL_PI_DIR.trim() : "";
  return raw || join(homedir(), ".pi", "agent");
}

/** 校验一个原始对象是否是合法的 pi OAuth 凭据条目。 */
export function isValidOAuthCredential(raw: unknown): raw is OAuthCredential {
  return (
    isRecord(raw) &&
    raw.type === "oauth" &&
    typeof raw.access === "string" &&
    raw.access.trim() !== "" &&
    typeof raw.refresh === "string" &&
    typeof raw.expires === "number" &&
    Number.isFinite(raw.expires)
  );
}

function errorCodeOf(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  return typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : undefined;
}

function isRetryableFsCode(code: string | undefined): boolean {
  if (code === "EBUSY" || code === "EAGAIN" || code === "EMFILE") return true;
  // Windows 文件句柄占用瞬态错误表现为 EACCES/EPERM；POSIX 下 EACCES/EPERM 表示真实权限不足
  if (process.platform === "win32" && (code === "EACCES" || code === "EPERM")) return true;
  return false;
}

function isPermissionDeniedCode(code: string | undefined): boolean {
  return code === "EACCES" || code === "EPERM";
}

function isWorldWritableFile(mode: number): boolean {
  return process.platform !== "win32" && (mode & 0o002) !== 0;
}

function isWorldWritableNonStickyDir(mode: number): boolean {
  return process.platform !== "win32" && (mode & 0o002) !== 0 && (mode & 0o1000) === 0;
}

function hasNoReadBits(mode: number): boolean {
  return process.platform !== "win32" && (mode & 0o444) === 0;
}

function extractOAuthCredentials(parsed: Record<string, unknown>): Record<string, OAuthCredential> {
  const out: Record<string, OAuthCredential> = {};
  for (const [id, entry] of Object.entries(parsed)) {
    if (isValidOAuthCredential(entry)) {
      out[id] = structuredClone(entry);
    }
  }
  return out;
}

type AttemptResult =
  | { kind: "ok"; raw: string; parsed?: Record<string, unknown> }
  | { kind: "missing" }
  | { kind: "unreadable" }
  | { kind: "unsafe"; reason: SharedPiAuthUnsafeReason }
  | { kind: "retry"; reason: "torn-read" | "invalid-json" | "io" }
  | { kind: "invalid" };

function checkParentDir(authPath: string, forbiddenDir?: string): AttemptResult | undefined {
  const dir = dirname(authPath);
  if (forbiddenDir && pathsOverlap(dir, forbiddenDir)) {
    return { kind: "unsafe", reason: "overlap" };
  }
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink()) return { kind: "unsafe", reason: "symlink" };
    if (!st.isDirectory()) return { kind: "unsafe", reason: "not-regular" };
    if (isWorldWritableNonStickyDir(st.mode)) {
      return { kind: "unsafe", reason: "unsafe-permissions" };
    }
  } catch (error) {
    const code = errorCodeOf(error);
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    if (isPermissionDeniedCode(code)) return { kind: "unreadable" };
    if (isRetryableFsCode(code)) return { kind: "retry", reason: "io" };
    return { kind: "invalid" };
  }
  return undefined;
}

function tryReadConsistentSync(authPath: string, lastRaw?: string, forbiddenDir?: string): AttemptResult {
  const dirProblem = checkParentDir(authPath, forbiddenDir);
  if (dirProblem) return dirProblem;

  let before: StatStamp;
  try {
    const st = lstatSync(authPath, { bigint: true });
    if (st.isSymbolicLink()) return { kind: "unsafe", reason: "symlink" };
    if (!st.isFile()) return { kind: "unsafe", reason: "not-regular" };
    const mode = Number(st.mode);
    if (isWorldWritableFile(mode)) return { kind: "unsafe", reason: "unsafe-permissions" };
    if (hasNoReadBits(mode)) return { kind: "unreadable" };
    if (st.size > BigInt(MAX_AUTH_BYTES)) return { kind: "unsafe", reason: "too-large" };
    before = st;
  } catch (error) {
    const code = errorCodeOf(error);
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    if (isPermissionDeniedCode(code)) return { kind: "unreadable" };
    if (isRetryableFsCode(code)) return { kind: "retry", reason: "io" };
    return { kind: "invalid" };
  }

  let raw: string;
  let fd: number | undefined;
  try {
    const flags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
    fd = openSync(authPath, flags);
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile()) return { kind: "unsafe", reason: "not-regular" };
    const mode = Number(st.mode);
    if (isWorldWritableFile(mode)) return { kind: "unsafe", reason: "unsafe-permissions" };
    if (hasNoReadBits(mode)) return { kind: "unreadable" };
    if (st.size > BigInt(MAX_AUTH_BYTES)) return { kind: "unsafe", reason: "too-large" };
    if (!sameStamp(before, st)) return { kind: "retry", reason: "torn-read" };

    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(16 * 1024, MAX_AUTH_BYTES + 1);
    const scratch = Buffer.allocUnsafe(chunkSize);
    while (true) {
      const toRead = Math.min(scratch.length, MAX_AUTH_BYTES + 1 - total);
      if (toRead <= 0) break;
      const n = readSync(fd, scratch, 0, toRead, null);
      if (n <= 0) break;
      total += n;
      if (total > MAX_AUTH_BYTES) return { kind: "unsafe", reason: "too-large" };
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    raw = Buffer.concat(chunks, total).toString("utf8");
  } catch (error) {
    const code = errorCodeOf(error);
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    if (code === "ELOOP") return { kind: "unsafe", reason: "symlink" };
    if (isPermissionDeniedCode(code)) return { kind: "unreadable" };
    if (isRetryableFsCode(code)) return { kind: "retry", reason: "io" };
    return { kind: "invalid" };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }

  let after: StatStamp;
  try {
    const st = lstatSync(authPath, { bigint: true });
    if (st.isSymbolicLink()) return { kind: "unsafe", reason: "symlink" };
    after = st;
  } catch (error) {
    const code = errorCodeOf(error);
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "retry", reason: "torn-read" };
    if (isPermissionDeniedCode(code)) return { kind: "unreadable" };
    if (isRetryableFsCode(code)) return { kind: "retry", reason: "io" };
    return { kind: "invalid" };
  }

  if (!sameStamp(before, after)) {
    return { kind: "retry", reason: "torn-read" };
  }

  const stripped = raw.replace(/^\uFEFF/, "");
  if (lastRaw !== undefined && stripped === lastRaw) {
    return { kind: "ok", raw: stripped };
  }
  if (stripped.trim() === "") {
    // pi 使用原地 writeFileSync：截断后尚未写入字节时会读到空串，需退避重试
    return { kind: "retry", reason: "invalid-json" };
  }
  try {
    const parsed: unknown = JSON.parse(stripped);
    if (!isRecord(parsed)) return { kind: "invalid" };
    return { kind: "ok", raw: stripped, parsed };
  } catch {
    return { kind: "retry", reason: "invalid-json" };
  }
}

export class SharedPiAuthReader {
  private readonly resolvePath: () => string;
  private readonly forbiddenDir?: string;
  private readonly retryDelaysMs: readonly number[];
  private lastGood?: CachedSnapshot;

  constructor(options: SharedPiAuthReaderOptions = {}) {
    this.resolvePath = options.resolvePath ?? (() => join(localPiDir(), "auth.json"));
    this.forbiddenDir = options.forbiddenDir;
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  }

  /** 当前指向的本机 pi auth.json 路径。 */
  authPath(): string {
    return this.resolvePath();
  }

  /**
   * 轻量 stat 指纹（用于让模型目录等短缓存感知本机 auth.json 变更，无需建 fs.watch 句柄）。
   */
  fingerprint(): string {
    const authPath = this.resolvePath();
    const dirProblem = checkParentDir(authPath, this.forbiddenDir);
    if (dirProblem) return `${authPath}|${dirProblem.kind}`;
    try {
      const st = lstatSync(authPath, { bigint: true });
      if (st.isSymbolicLink() || !st.isFile()) return `${authPath}|unsafe`;
      return `${authPath}|${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.mode}`;
    } catch {
      return `${authPath}|missing`;
    }
  }

  /** 清除内存中的最近完整快照（路径切换或测试重置用）。 */
  resetCache(): void {
    this.lastGood = undefined;
  }

  /**
   * 异步原子读取本机 pi auth.json 中的全部合法 OAuth 凭据。
   * 每次调用都直接读盘比对内容，确保立刻感知文件变化并容忍 pi 并发刷新写入。
   */
  async readAll(options: SharedPiAuthReadOptions = {}): Promise<SharedPiAuthSnapshot> {
    options.signal?.throwIfAborted();
    const authPath = this.resolvePath();
    const hadLastGood = this.lastGood?.path === authPath;
    const totalAttempts = this.retryDelaysMs.length + 1;
    let missingRetries = 0;

    for (let attempt = 0; attempt < totalAttempts; attempt++) {
      options.signal?.throwIfAborted();
      const lastRaw = this.lastGood?.path === authPath ? this.lastGood.raw : undefined;
      const result = tryReadConsistentSync(authPath, lastRaw, this.forbiddenDir);

      if (result.kind === "ok") {
        if (result.parsed !== undefined) {
          const credentials = extractOAuthCredentials(result.parsed);
          this.lastGood = { path: authPath, raw: result.raw, credentials };
        }
        const credentials = this.lastGood?.path === authPath ? this.lastGood.credentials : {};
        return { path: authPath, status: "ok", credentials };
      }

      if (result.kind === "missing") {
        // 如果之前读到过该文件，短暂再试一次以防极罕见的非原子替换窗口；否则立刻返回缺失
        if (hadLastGood && missingRetries === 0 && attempt < totalAttempts - 1) {
          missingRetries++;
          const waitMs = this.retryDelaysMs[attempt] ?? 15;
          if (waitMs > 0) await delay(waitMs, undefined, { signal: options.signal });
          continue;
        }
        if (this.lastGood?.path === authPath) this.lastGood = undefined;
        return { path: authPath, status: "missing", credentials: {} };
      }

      if (result.kind === "unreadable") {
        if (this.lastGood?.path === authPath) this.lastGood = undefined;
        return { path: authPath, status: "unreadable", credentials: {} };
      }

      if (result.kind === "unsafe") {
        if (this.lastGood?.path === authPath) this.lastGood = undefined;
        return { path: authPath, status: "unsafe", unsafeReason: result.reason, credentials: {} };
      }

      if (result.kind === "invalid") {
        if (this.lastGood?.path === authPath) this.lastGood = undefined;
        return { path: authPath, status: "corrupt", credentials: {} };
      }

      // result.kind === "retry"
      if (attempt < totalAttempts - 1) {
        const waitMs = this.retryDelaysMs[attempt] ?? 15;
        if (waitMs > 0) await delay(waitMs, undefined, { signal: options.signal });
      }
    }

    if (!options.strict && this.lastGood?.path === authPath) {
      return { path: authPath, status: "stale-fallback", credentials: this.lastGood.credentials };
    }
    return { path: authPath, status: "corrupt", credentials: {} };
  }

  /** 读取单个服务商的合法 OAuth 凭据（深拷贝，避免调用方改动内部缓存）。 */
  async readOAuthCredential(
    providerId: string,
    options: SharedPiAuthReadOptions = {},
  ): Promise<OAuthCredential | undefined> {
    const snapshot = await this.readAll(options);
    const cred = snapshot.credentials[providerId];
    return cred ? structuredClone(cred) : undefined;
  }
}

/** 同步安全读 JSON 对象（供 listProviderImports 等同步入口使用，含符号链接/权限校验与有限次一致性重试）。 */
export function readJsonObjectSafeSync(
  path: string,
  options: { maxAttempts?: number; forbiddenDir?: string } | number = 3,
): Record<string, unknown> | undefined {
  const maxAttempts = typeof options === "number" ? options : (options.maxAttempts ?? 3);
  const forbiddenDir = typeof options === "number" ? undefined : options.forbiddenDir;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const result = tryReadConsistentSync(path, undefined, forbiddenDir);
    if (result.kind === "ok") return result.parsed;
    if (
      result.kind === "missing" ||
      result.kind === "unreadable" ||
      result.kind === "unsafe" ||
      result.kind === "invalid"
    ) {
      return undefined;
    }
  }
  return undefined;
}
