import { spawn } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type {
  BackupArchiveInfo,
  BackupS3Target,
  BackupSettings,
  BackupSftpTarget,
  BackupTestResult,
} from "../../shared/types.ts";
import { parseBackupFilename } from "./backup-retention.ts";

export interface BackupTarget {
  put(archiveName: string, localFilePath: string): Promise<void>;
  putStream(archiveName: string, stream: Readable): Promise<{ size: number }>;
  list(): Promise<BackupArchiveInfo[]>;
  get(archiveName: string, localDestPath: string): Promise<void>;
  getStream(archiveName: string): Promise<Readable>;
  delete(archiveName: string): Promise<void>;
  test(): Promise<BackupTestResult>;
}

const SAFE_ARCHIVE_NAME_RE = /^[A-Za-z0-9._-]+$/;

function assertSafeArchiveName(name: string): string {
  const clean = name.trim();
  if (!clean || clean === "." || clean === ".." || !SAFE_ARCHIVE_NAME_RE.test(clean)) {
    throw new Error(`非法的备份文件名：${name}`);
  }
  return clean;
}

function expandHome(raw: string): string {
  if (raw === "~") return homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(homedir(), raw.slice(2));
  return raw;
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return !rel || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function resolveWithExistingAncestor(targetPath: string): string {
  const abs = resolve(targetPath);
  const parts: string[] = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    parts.unshift(cursor.slice(parent.length).replace(/^[/\\]+/, ""));
    cursor = parent;
  }
  let base = cursor;
  try {
    base = realpathSync(cursor);
  } catch {
    base = resolve(cursor);
  }
  return parts.length ? join(base, ...parts) : base;
}

function countStreamBytes(stream: Readable, onBytes: (n: number) => void): Readable {
  const counter = new PassThrough();
  stream.on("data", (chunk: Buffer) => onBytes(chunk.length));
  stream.on("error", (err) => counter.destroy(err));
  stream.pipe(counter);
  return counter;
}

/**
 * 校验本地备份目录：必须是绝对路径（可含 ~/），且不能是 HOB_HOME 本身、其内部目录或它的上级目录。
 */
export function validateLocalBackupPath(rawPath: string, home: string): string {
  const expanded = expandHome(rawPath.trim());
  if (!expanded || !isAbsolute(expanded)) {
    throw new Error("备份目录必须填写绝对路径（如 /var/backups/hob）。");
  }
  const candidate = resolve(expanded);
  if (existsSync(candidate)) {
    let isDir = false;
    try { isDir = statSync(candidate).isDirectory(); } catch { isDir = false; }
    if (!isDir) throw new Error(`备份路径不是文件夹：${candidate}`);
  }
  const realTarget = resolveWithExistingAncestor(candidate);
  const realHome = resolveWithExistingAncestor(home);
  if (isInside(realHome, realTarget)) {
    throw new Error("不能把备份目录设在 Hob 数据目录内，否则数据损坏时会一起丢失。");
  }
  if (isInside(realTarget, realHome)) {
    throw new Error("备份目录范围过大（包含 Hob 数据目录），请指定数据目录以外的专用目录。");
  }
  return candidate;
}

export function createLocalBackupTarget(rawPath: string, home: string): BackupTarget {
  const dir = validateLocalBackupPath(rawPath, home);
  return {
    async putStream(archiveName, stream) {
      const name = assertSafeArchiveName(archiveName);
      mkdirSync(dir, { recursive: true });
      const part = join(dir, `${name}.part.${process.pid}.${Date.now()}`);
      const dest = join(dir, name);
      let size = 0;
      try {
        await pipeline(
          countStreamBytes(stream, (n) => { size += n; }),
          createWriteStream(part, { mode: 0o600 }),
        );
        renameSync(part, dest);
        return { size };
      } catch (error) {
        rmSync(part, { force: true });
        throw error;
      }
    },
    async put(archiveName, localFilePath) {
      await this.putStream(archiveName, createReadStream(localFilePath));
    },
    async list() {
      if (!existsSync(dir)) return [];
      const out: BackupArchiveInfo[] = [];
      for (const name of readdirSync(dir)) {
        const parsed = parseBackupFilename(name);
        if (!parsed) continue;
        try {
          const st = statSync(join(dir, name));
          if (!st.isFile()) continue;
          out.push({
            name,
            size: st.size,
            createdAt: parsed.date.toISOString(),
            encrypted: parsed.encrypted,
            preRestore: parsed.preRestore,
          });
        } catch {
          // 并发删除时跳过
        }
      }
      return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.name.localeCompare(a.name));
    },
    async getStream(archiveName) {
      const name = assertSafeArchiveName(archiveName);
      const src = join(dir, name);
      if (!existsSync(src)) throw new Error(`找不到备份文件：${name}`);
      return createReadStream(src);
    },
    async get(archiveName, localDestPath) {
      const name = assertSafeArchiveName(archiveName);
      const src = join(dir, name);
      if (!existsSync(src)) throw new Error(`找不到备份文件：${name}`);
      mkdirSync(dirname(localDestPath), { recursive: true });
      const tmp = `${localDestPath}.${process.pid}.${Date.now()}.tmp`;
      try {
        copyFileSync(src, tmp);
        renameSync(tmp, localDestPath);
      } catch (error) {
        rmSync(tmp, { force: true });
        throw error;
      }
    },
    async delete(archiveName) {
      const name = assertSafeArchiveName(archiveName);
      if (!parseBackupFilename(name)) throw new Error(`只能删除 Hob 备份文件：${name}`);
      rmSync(join(dir, name), { force: true });
    },
    async test() {
      try {
        mkdirSync(dir, { recursive: true });
        const probe = join(dir, `.hob-backup-test-${process.pid}-${Date.now()}.tmp`);
        writeFileSync(probe, "hob-backup-test\n", { mode: 0o600 });
        const listed = readdirSync(dir);
        if (!listed.includes(probe.split(sep).pop()!)) {
          throw new Error("写入测试文件后未能从目录中列出。");
        }
        rmSync(probe, { force: true });
        const archives = await this.list();
        return { ok: true, archiveCount: archives.length };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

/* ---------------- SFTP / SSH 目标 ---------------- */

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function validateSftpConfig(cfg: BackupSftpTarget): { host: string; port: number; user: string; remoteDir: string } {
  const host = cfg.host.trim();
  const user = cfg.user.trim();
  const remoteDir = cfg.remoteDir.trim();
  const port = cfg.port || 22;
  if (!host || /[\s\0]/.test(host)) throw new Error("SSH 主机地址无效。");
  if (!user || /[\s\0]/.test(user)) throw new Error("SSH 用户名无效。");
  if (!remoteDir || /[\r\n\0]/.test(remoteDir)) throw new Error("远端备份目录无效。");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("SSH 端口无效。");
  return { host, port, user, remoteDir };
}

export function sshFingerprintFromKey(keyTypeAndBase64: string): string {
  const parts = keyTypeAndBase64.trim().split(/\s+/);
  const b64 = parts.length >= 2 ? parts[1]! : parts[0]!;
  const digest = createHash("sha256").update(Buffer.from(b64, "base64")).digest("base64").replace(/=+$/, "");
  return `SHA256:${digest}`;
}

export async function probeSshHostKey(
  host: string,
  port = 22,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ fingerprint: string; hostKey: string }> {
  const cleanHost = host.trim();
  if (!cleanHost || /[\s\0]/.test(cleanHost)) throw new Error("SSH 主机地址无效。");
  const args = ["-p", String(port), "-T", "5", cleanHost];
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn("ssh-keyscan", args, { env, stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => stdout.push(c));
    child.stderr.on("data", (c: Buffer) => stderr.push(c));
    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      const text = Buffer.concat(stdout).toString("utf8");
      if (code === 0 && text.trim()) resolve(text);
      else reject(new Error(Buffer.concat(stderr).toString("utf8").trim() || `ssh-keyscan 退出码 ${code}`));
    });
  });
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 3) continue;
    const hostKey = `${parts[1]} ${parts[2]}`;
    return { fingerprint: sshFingerprintFromKey(hostKey), hostKey };
  }
  throw new Error(`未能获取 ${cleanHost}:${port} 的 SSH 主机公钥。`);
}

export interface SftpTargetOptions {
  config: BackupSftpTarget;
  password?: string;
  privateKey?: string;
  env?: NodeJS.ProcessEnv;
}

export function createSftpBackupTarget(options: SftpTargetOptions): BackupTarget {
  const { config, password, privateKey } = options;
  const envBase = options.env ?? process.env;
  const { host, port, user, remoteDir } = validateSftpConfig(config);

  const buildSshContext = () => {
    if (!config.hostFingerprint) {
      throw new Error("尚未确认 SSH 主机指纹，请先在设置中测试连接并确认指纹。");
    }
    const auth = config.auth;
    if (auth === "key" && !privateKey) throw new Error("未配置 SSH 私钥。");
    if (auth === "password" && !password) throw new Error("未配置 SSH 密码。");

    const stage = mkdtempSync(join(tmpdir(), "hob-ssh-"));
    const args: string[] = [
      "-p",
      String(port),
      "-o",
      "ConnectTimeout=15",
      "-o",
      "ServerAliveInterval=15",
    ];
    if (config.hostKey) {
      const knownHosts = join(stage, "known_hosts");
      const hostEntries = port === 22
        ? `${host} ${config.hostKey}\n`
        : `[${host}]:${port} ${config.hostKey}\n${host} ${config.hostKey}\n`;
      writeFileSync(knownHosts, hostEntries, { mode: 0o600 });
      chmodSync(knownHosts, 0o600);
      args.push("-o", "StrictHostKeyChecking=yes", "-o", `UserKnownHostsFile=${knownHosts}`);
    } else {
      args.push("-o", "StrictHostKeyChecking=yes");
    }

    const childEnv: NodeJS.ProcessEnv = { ...envBase };
    if (auth === "key" && privateKey) {
      const keyPath = join(stage, "id_key");
      const normalizedKey = privateKey.endsWith("\n") ? privateKey : `${privateKey}\n`;
      writeFileSync(keyPath, normalizedKey, { mode: 0o600 });
      chmodSync(keyPath, 0o600);
      args.push("-i", keyPath, "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes");
    } else if (auth === "password" && password) {
      const askpass = join(stage, "askpass.sh");
      writeFileSync(askpass, "#!/bin/sh\nprintf '%s\\n' \"$HOB_SSH_ASKPASS_SECRET\"\n", { mode: 0o700 });
      chmodSync(askpass, 0o700);
      args.push("-o", "PubkeyAuthentication=no");
      childEnv.HOB_SSH_ASKPASS_SECRET = password;
      childEnv.SSH_ASKPASS = askpass;
      childEnv.SSH_ASKPASS_REQUIRE = "force";
      childEnv.DISPLAY = childEnv.DISPLAY || ":0";
    }

    args.push(`${user}@${host}`);
    return { stage, args, childEnv };
  };

  const runSsh = async (
    remoteCommand: string,
    io?: { stdinStream?: Readable; stdoutFile?: string },
  ): Promise<string> => {
    const ctx = buildSshContext();
    try {
      return await new Promise<string>((resolvePromise, reject) => {
        const child = spawn("ssh", [...ctx.args, remoteCommand], {
          env: ctx.childEnv,
          stdio: [io?.stdinStream ? "pipe" : "ignore", "pipe", "pipe"],
        });
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let outStream: ReturnType<typeof createWriteStream> | undefined;
        let outPromise: Promise<void> | undefined;

        if (io?.stdoutFile && child.stdout) {
          outStream = createWriteStream(io.stdoutFile, { mode: 0o600 });
          outPromise = pipeline(child.stdout, outStream);
        } else {
          child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
        }
        child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
        child.on("error", (err) => reject(new Error(`执行 ssh 失败：${err.message}`)));

        if (io?.stdinStream && child.stdin) {
          io.stdinStream.on("error", (err) => {
            child.kill();
            reject(err);
          });
          child.stdin.on("error", () => {
            // ssh 提前退出时忽略 EPIPE，交给 close 处理 stderr
          });
          io.stdinStream.pipe(child.stdin);
        }

        child.on("close", (code) => {
          const finish = async () => {
            if (outPromise) await outPromise.catch(() => undefined);
            if (code === 0) {
              resolvePromise(Buffer.concat(stdoutChunks).toString("utf8"));
            } else {
              const errText = Buffer.concat(stderrChunks).toString("utf8").trim();
              reject(new Error(errText || `SSH 命令失败（退出码 ${code}）。`));
            }
          };
          void finish();
        });
      });
    } finally {
      rmSync(ctx.stage, { recursive: true, force: true });
    }
  };

  const remotePath = (name: string) => {
    const base = remoteDir === "/" ? "" : remoteDir.replace(/\/+$/, "");
    return `${base}/${name}`;
  };

  return {
    async putStream(archiveName, stream) {
      const name = assertSafeArchiveName(archiveName);
      const part = remotePath(`${name}.part.${process.pid}`);
      const dest = remotePath(name);
      let size = 0;
      const counted = countStreamBytes(stream, (n) => { size += n; });
      await runSsh(`mkdir -p ${shQuote(remoteDir)} && cat > ${shQuote(part)} && mv ${shQuote(part)} ${shQuote(dest)}`, {
        stdinStream: counted,
      });
      return { size };
    },
    async put(archiveName, localFilePath) {
      await this.putStream(archiveName, createReadStream(localFilePath));
    },
    async list() {
      const output = await runSsh(`mkdir -p ${shQuote(remoteDir)} && ls -la ${shQuote(remoteDir)}`);
      const out: BackupArchiveInfo[] = [];
      for (const line of output.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("total ")) continue;
        const parts = trimmed.split(/\s+/);
        if (parts.length < 9) continue;
        const name = parts.slice(8).join(" ");
        const parsed = parseBackupFilename(name);
        if (!parsed) continue;
        const size = Number(parts[4]);
        out.push({
          name,
          size: Number.isFinite(size) ? size : 0,
          createdAt: parsed.date.toISOString(),
          encrypted: parsed.encrypted,
          preRestore: parsed.preRestore,
        });
      }
      return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.name.localeCompare(a.name));
    },
    async getStream(archiveName) {
      const name = assertSafeArchiveName(archiveName);
      const ctx = buildSshContext();
      const child = spawn("ssh", [...ctx.args, `cat ${shQuote(remotePath(name))}`], {
        env: ctx.childEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const out = new PassThrough();
      const stderrChunks: Buffer[] = [];
      child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
      child.stdout?.on("data", (chunk: Buffer) => {
        if (!out.write(chunk)) {
          child.stdout?.pause();
          out.once("drain", () => child.stdout?.resume());
        }
      });
      child.on("error", (err) => {
        rmSync(ctx.stage, { recursive: true, force: true });
        out.destroy(err);
      });
      child.on("close", (code) => {
        rmSync(ctx.stage, { recursive: true, force: true });
        if (code === 0) out.end();
        else out.destroy(new Error(Buffer.concat(stderrChunks).toString("utf8").trim() || `SSH 下载失败（退出码 ${code}）。`));
      });
      return out;
    },
    async get(archiveName, localDestPath) {
      const name = assertSafeArchiveName(archiveName);
      mkdirSync(dirname(localDestPath), { recursive: true });
      const tmp = `${localDestPath}.${process.pid}.${Date.now()}.tmp`;
      try {
        await runSsh(`cat ${shQuote(remotePath(name))}`, { stdoutFile: tmp });
        renameSync(tmp, localDestPath);
      } catch (error) {
        rmSync(tmp, { force: true });
        throw error;
      }
    },
    async delete(archiveName) {
      const name = assertSafeArchiveName(archiveName);
      if (!parseBackupFilename(name)) throw new Error(`只能删除 Hob 备份文件：${name}`);
      await runSsh(`rm -f ${shQuote(remotePath(name))}`);
    },
    async test() {
      try {
        if (!config.hostFingerprint) {
          const probed = await probeSshHostKey(host, port, envBase);
          return {
            ok: false,
            error: `需要确认 SSH 主机指纹：${probed.fingerprint}`,
            needsHostTrust: probed,
          };
        }
        try {
          const probed = await probeSshHostKey(host, port, envBase);
          if (probed.fingerprint !== config.hostFingerprint) {
            return {
              ok: false,
              error: `SSH 主机指纹不匹配（期望 ${config.hostFingerprint}，实际 ${probed.fingerprint}），已拒绝连接。`,
            };
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          if (msg.includes("指纹不匹配")) throw error;
        }

        const probeName = `.hob-backup-test-${process.pid}-${Date.now()}.tmp`;
        const probeRemote = remotePath(probeName);
        try {
          await runSsh(`mkdir -p ${shQuote(remoteDir)} && cat > ${shQuote(probeRemote)}`, {
            stdinStream: Readable.from([Buffer.from("hob-backup-test\n")]),
          });
          const listing = await runSsh(`ls -la ${shQuote(remoteDir)}`);
          if (!listing.includes(probeName)) {
            throw new Error("写入测试文件后未能在远端目录列出。");
          }
        } finally {
          await runSsh(`rm -f ${shQuote(probeRemote)}`).catch(() => undefined);
        }
        const archives = await this.list();
        return { ok: true, archiveCount: archives.length };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

/* ---------------- S3 兼容存储目标（fetch + SigV4 + 流式分片上传） ---------------- */

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeS3Path(key: string): string {
  return key.split("/").map((seg) => encodeRfc3986(seg)).join("/");
}

function formatAmzDates(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString();
  const dateStamp = iso.slice(0, 10).replace(/-/g, "");
  const amzDate = `${dateStamp}T${iso.slice(11, 19).replace(/:/g, "")}Z`;
  return { amzDate, dateStamp };
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'");
}

function xmlTag(block: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(block);
  return match ? decodeXmlEntities(match[1]!.trim()) : undefined;
}

export interface S3TargetOptions {
  config: BackupS3Target;
  accessKey: string;
  secretKey: string;
  fetchImpl?: typeof fetch;
  multipartThresholdBytes?: number;
  multipartPartBytes?: number;
}

const DEFAULT_MULTIPART_THRESHOLD = 16 * 1024 * 1024;
const DEFAULT_MULTIPART_PART = 8 * 1024 * 1024;

export function createS3BackupTarget(options: S3TargetOptions): BackupTarget {
  const { config, accessKey, secretKey } = options;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const multipartThreshold = options.multipartThresholdBytes ?? DEFAULT_MULTIPART_THRESHOLD;
  const partSize = options.multipartPartBytes ?? DEFAULT_MULTIPART_PART;

  const rawEndpoint = config.endpoint.trim().replace(/\/+$/, "");
  if (!rawEndpoint) throw new Error("请填写 S3 Endpoint。");
  let parsedEndpoint: URL;
  try {
    parsedEndpoint = new URL(rawEndpoint);
  } catch {
    throw new Error(`S3 Endpoint 格式无效：${rawEndpoint}`);
  }
  if (parsedEndpoint.protocol !== "http:" && parsedEndpoint.protocol !== "https:") {
    throw new Error("S3 Endpoint 必须以 http:// 或 https:// 开头。");
  }

  const bucket = config.bucket.trim();
  if (!bucket || bucket.includes("/")) throw new Error("请填写有效的 S3 Bucket 名称。");
  const region = config.region.trim() || "us-east-1";
  const cleanPrefix = config.prefix.trim().replace(/^\/+/, "");
  const prefix = cleanPrefix && !cleanPrefix.endsWith("/") ? `${cleanPrefix}/` : cleanPrefix;

  if (!accessKey.trim() || !secretKey.trim()) {
    throw new Error("未配置 S3 Access Key 或 Secret Key。");
  }

  const baseEndpointPath = parsedEndpoint.pathname.replace(/\/+$/, "");

  const signedFetch = async (
    method: string,
    objectKey: string,
    queryParams: Array<[string, string]> = [],
    body?: Buffer,
    extraHeaders: Record<string, string> = {},
  ): Promise<Response> => {
    const keyPart = objectKey ? `/${encodeS3Path(objectKey)}` : "";
    const pathname = `${baseEndpointPath}/${encodeRfc3986(bucket)}${keyPart}`;
    const sortedQuery = [...queryParams].sort(([ak, av], [bk, bv]) => {
      const k1 = encodeRfc3986(ak);
      const k2 = encodeRfc3986(bk);
      return k1 === k2 ? encodeRfc3986(av).localeCompare(encodeRfc3986(bv)) : k1.localeCompare(k2);
    });
    const canonicalQuery = sortedQuery.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join("&");
    const targetUrl = `${parsedEndpoint.origin}${pathname}${canonicalQuery ? `?${canonicalQuery}` : ""}`;

    const now = new Date();
    const { amzDate, dateStamp } = formatAmzDates(now);
    const payloadHash = sha256Hex(body ?? Buffer.alloc(0));

    const headerMap: Record<string, string> = {
      host: parsedEndpoint.host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
    };
    for (const [k, v] of Object.entries(extraHeaders)) {
      headerMap[k.toLowerCase()] = v.trim();
    }
    const sortedHeaderNames = Object.keys(headerMap).sort();
    const canonicalHeaders = sortedHeaderNames.map((k) => `${k}:${headerMap[k]}\n`).join("");
    const signedHeaders = sortedHeaderNames.join(";");

    const canonicalRequest = [
      method.toUpperCase(),
      pathname,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join("\n");

    const kDate = hmacSha256(`AWS4${secretKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, region);
    const kService = hmacSha256(kRegion, "s3");
    const kSigning = hmacSha256(kService, "aws4_request");
    const signature = hmacSha256(kSigning, stringToSign).toString("hex");

    const headers: Record<string, string> = {
      "x-amz-date": amzDate,
      "x-amz-content-sha256": payloadHash,
      Authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
      ...extraHeaders,
    };

    const response = await fetchImpl(targetUrl, {
      method,
      headers,
      body: body ? new Uint8Array(body) : undefined,
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) {
      const errBody = await response.text().catch(() => "");
      const code = xmlTag(errBody, "Code");
      const msg = xmlTag(errBody, "Message");
      const detail = [code, msg].filter(Boolean).join(": ") || errBody.slice(0, 200);
      throw new Error(`S3 请求失败（HTTP ${response.status}）${detail ? `：${detail}` : ""}`);
    }
    return response;
  };

  const putSingleObject = async (key: string, data: Buffer) => {
    await signedFetch("PUT", key, [], data, { "content-type": "application/octet-stream" });
  };

  return {
    async putStream(archiveName, stream) {
      const name = assertSafeArchiveName(archiveName);
      const key = `${prefix}${name}`;

      let pendingChunks: Buffer[] = [];
      let pendingLen = 0;
      let totalSize = 0;
      let uploadId: string | undefined;
      const parts: Array<{ partNumber: number; etag: string }> = [];
      let nextPartNumber = 1;

      const flushPendingAsPart = async (buf: Buffer) => {
        if (!uploadId) {
          const createRes = await signedFetch("POST", key, [["uploads", ""]]);
          const createXml = await createRes.text();
          uploadId = xmlTag(createXml, "UploadId");
          if (!uploadId) throw new Error("S3 分片上传初始化失败：响应缺少 UploadId。");
        }
        const partNumber = nextPartNumber++;
        const partRes = await signedFetch(
          "PUT",
          key,
          [["partNumber", String(partNumber)], ["uploadId", uploadId]],
          buf,
        );
        const etag = partRes.headers.get("etag") ?? `"part-${partNumber}"`;
        parts.push({ partNumber, etag });
      };

      const takeExact = (size: number): Buffer => {
        const merged = pendingChunks.length === 1 ? pendingChunks[0]! : Buffer.concat(pendingChunks);
        const head = merged.subarray(0, size);
        const rest = merged.subarray(size);
        pendingChunks = rest.length ? [rest] : [];
        pendingLen = rest.length;
        return head;
      };

      try {
        for await (const raw of stream) {
          const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
          if (!chunk.length) continue;
          totalSize += chunk.length;
          pendingChunks.push(chunk);
          pendingLen += chunk.length;

          const currentLimit = () => (uploadId ? partSize : Math.max(partSize, multipartThreshold + 1));
          while (pendingLen >= currentLimit()) {
            const partBuf = takeExact(partSize);
            await flushPendingAsPart(partBuf);
          }
        }

        const remaining = pendingLen > 0
          ? (pendingChunks.length === 1 ? pendingChunks[0]! : Buffer.concat(pendingChunks))
          : Buffer.alloc(0);

        if (!uploadId) {
          await putSingleObject(key, remaining);
        } else {
          if (remaining.length > 0) {
            await flushPendingAsPart(remaining);
          }
          const completeXml = [
            "<CompleteMultipartUpload>",
            ...parts.map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${p.etag}</ETag></Part>`),
            "</CompleteMultipartUpload>",
          ].join("");
          await signedFetch("POST", key, [["uploadId", uploadId]], Buffer.from(completeXml, "utf8"), {
            "content-type": "application/xml",
          });
        }
        return { size: totalSize };
      } catch (error) {
        if (uploadId) {
          await signedFetch("DELETE", key, [["uploadId", uploadId]]).catch(() => undefined);
        }
        throw error;
      }
    },
    async put(archiveName, localFilePath) {
      await this.putStream(archiveName, createReadStream(localFilePath));
    },
    async list() {
      const out: BackupArchiveInfo[] = [];
      let continuationToken: string | undefined;
      do {
        const query: Array<[string, string]> = [["list-type", "2"]];
        if (prefix) query.push(["prefix", prefix]);
        if (continuationToken) query.push(["continuation-token", continuationToken]);
        const res = await signedFetch("GET", "", query);
        const xml = await res.text();
        const contentsRe = /<Contents>([\s\S]*?)<\/Contents>/g;
        let match: RegExpExecArray | null;
        while ((match = contentsRe.exec(xml)) !== null) {
          const block = match[1]!;
          const fullKey = xmlTag(block, "Key");
          if (!fullKey) continue;
          const name = prefix && fullKey.startsWith(prefix) ? fullKey.slice(prefix.length) : fullKey;
          if (!name || name.includes("/")) continue;
          const parsed = parseBackupFilename(name);
          if (!parsed) continue;
          const size = Number(xmlTag(block, "Size") ?? "0");
          out.push({
            name,
            size: Number.isFinite(size) ? size : 0,
            createdAt: parsed.date.toISOString(),
            encrypted: parsed.encrypted,
            preRestore: parsed.preRestore,
          });
        }
        const truncated = xmlTag(xml, "IsTruncated") === "true";
        continuationToken = truncated ? xmlTag(xml, "NextContinuationToken") : undefined;
      } while (continuationToken);
      return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.name.localeCompare(a.name));
    },
    async getStream(archiveName) {
      const name = assertSafeArchiveName(archiveName);
      const res = await signedFetch("GET", `${prefix}${name}`);
      if (!res.body) {
        const buf = Buffer.from(await res.arrayBuffer());
        return Readable.from([buf]);
      }
      return Readable.fromWeb(res.body as import("node:stream/web").ReadableStream);
    },
    async get(archiveName, localDestPath) {
      const stream = await this.getStream(archiveName);
      mkdirSync(dirname(localDestPath), { recursive: true });
      const tmp = `${localDestPath}.${process.pid}.${Date.now()}.tmp`;
      try {
        await pipeline(stream, createWriteStream(tmp, { mode: 0o600 }));
        renameSync(tmp, localDestPath);
      } catch (error) {
        rmSync(tmp, { force: true });
        throw error;
      }
    },
    async delete(archiveName) {
      const name = assertSafeArchiveName(archiveName);
      if (!parseBackupFilename(name)) throw new Error(`只能删除 Hob 备份文件：${name}`);
      await signedFetch("DELETE", `${prefix}${name}`);
    },
    async test() {
      try {
        const probeName = `.hob-backup-test-${process.pid}-${Date.now()}.tmp`;
        const probeKey = `${prefix}${probeName}`;
        await putSingleObject(probeKey, Buffer.from("hob-backup-test\n"));
        try {
          const query: Array<[string, string]> = [["list-type", "2"]];
          if (prefix) query.push(["prefix", prefix]);
          const listRes = await signedFetch("GET", "", query);
          const xml = await listRes.text();
          if (!xml.includes(probeKey)) {
            throw new Error("写入测试对象后未能在 S3 列表中找到。");
          }
        } finally {
          await signedFetch("DELETE", probeKey).catch(() => undefined);
        }
        const archives = await this.list();
        return { ok: true, archiveCount: archives.length };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

export function createBackupTargetFromSettings(options: {
  home: string;
  settings: BackupSettings;
  secrets: {
    sshPassword?: string;
    sshKey?: string;
    s3AccessKey?: string;
    s3SecretKey?: string;
  };
  env?: NodeJS.ProcessEnv;
}): BackupTarget {
  const { home, settings, secrets, env } = options;
  if (settings.targetType === "local") {
    return createLocalBackupTarget(settings.local.path, home);
  }
  if (settings.targetType === "sftp") {
    return createSftpBackupTarget({
      config: settings.sftp,
      password: secrets.sshPassword,
      privateKey: secrets.sshKey,
      env,
    });
  }
  return createS3BackupTarget({
    config: settings.s3,
    accessKey: secrets.s3AccessKey ?? "",
    secretKey: secrets.s3SecretKey ?? "",
  });
}
