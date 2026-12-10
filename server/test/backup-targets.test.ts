import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { DEFAULT_BACKUP_SETTINGS } from "../../shared/backup.ts";
import { formatBackupFilename, planBackupRetention } from "../src/backup-retention.ts";
import {
  createLocalBackupTarget,
  createS3BackupTarget,
  createSftpBackupTarget,
  createWebdavBackupTarget,
  parseWebdavPropfind,
  sshFingerprintFromKey,
  validateLocalBackupPath,
} from "../src/backup-targets.ts";

const tempDirs: string[] = [];
function makeTmp(prefix = "hob-test-target-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("local backup target", () => {
  it("rejects HOB_HOME itself, inside HOB_HOME, and ancestors of HOB_HOME", () => {
    const root = makeTmp();
    const home = join(root, "hob");
    mkdirSync(home, { recursive: true });
    expect(() => validateLocalBackupPath(home, home)).toThrow(/Hob 数据目录/);
    expect(() => validateLocalBackupPath(join(home, "sub"), home)).toThrow(/Hob 数据目录/);
    expect(() => validateLocalBackupPath(root, home)).toThrow(/包含 Hob 数据目录/);
  });

  it("tests, puts, lists, gets, and deletes backups", async () => {
    const root = makeTmp();
    const home = join(root, "hob");
    const targetDir = join(root, "backups");
    const srcDir = join(root, "src");
    mkdirSync(home, { recursive: true });
    mkdirSync(srcDir, { recursive: true });
    const target = createLocalBackupTarget(targetDir, home);

    const testRes = await target.test();
    expect(testRes).toEqual({ ok: true, archiveCount: 0 });

    const archiveName = formatBackupFilename(new Date("2026-12-07T04:00:00Z"), true);
    const localSrc = join(srcDir, archiveName);
    writeFileSync(localSrc, "encrypted-archive-bytes");
    await target.put(archiveName, localSrc);
    writeFileSync(join(targetDir, "unrelated.txt"), "keep-me");

    const listed = await target.list();
    expect(listed.map((i) => i.name)).toEqual([archiveName]);
    expect(listed[0]?.size).toBe("encrypted-archive-bytes".length);

    const downloaded = join(root, "dl.enc");
    await target.get(archiveName, downloaded);
    expect(readFileSync(downloaded, "utf8")).toBe("encrypted-archive-bytes");

    await target.delete(archiveName);
    expect(await target.list()).toEqual([]);
    expect(existsSync(join(targetDir, "unrelated.txt"))).toBe(true);
  });
});

describe("sftp backup target with fake ssh", () => {
  function setupFakeSsh() {
    const root = makeTmp();
    const binDir = join(root, "bin");
    const remoteRoot = join(root, "remote");
    const logFile = join(root, "ssh-calls.log");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(remoteRoot, { recursive: true });

    const hostKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockHostKeyBytesForHobTest1234567890";
    const fingerprint = sshFingerprintFromKey(hostKey);

    const keyscanScript = `#!/usr/bin/env bash
echo "backup.example.test ${hostKey}"
`;
    writeFileSync(join(binDir, "ssh-keyscan"), keyscanScript, { mode: 0o755 });
    chmodSync(join(binDir, "ssh-keyscan"), 0o755);

    // 假 ssh：记录调用参数，提取末尾的远端 shell 命令并在本地执行（把远端目录替换进 $HOB_FAKE_REMOTE）
    const sshScript = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${logFile}"
cmd="\${!#}"
exec bash -c "$cmd"
`;
    writeFileSync(join(binDir, "ssh"), sshScript, { mode: 0o755 });
    chmodSync(join(binDir, "ssh"), 0o755);

    const env = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` };
    return { root, remoteRoot, logFile, hostKey, fingerprint, env };
  }

  it("requires fingerprint confirmation on first connect and rejects mismatch", async () => {
    const { remoteRoot, hostKey, fingerprint, env } = setupFakeSsh();

    const untrusted = createSftpBackupTarget({
      config: { host: "backup.example.test", port: 2222, user: "hob", remoteDir: remoteRoot, auth: "key" },
      privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nmock\n-----END OPENSSH PRIVATE KEY-----\n",
      env,
    });

    const first = await untrusted.test();
    expect(first.ok).toBe(false);
    if (!first.ok) {
      expect(first.needsHostTrust).toEqual({ fingerprint, hostKey });
    }
    await expect(untrusted.list()).rejects.toThrow(/指纹/);

    const mismatched = createSftpBackupTarget({
      config: {
        host: "backup.example.test",
        port: 2222,
        user: "hob",
        remoteDir: remoteRoot,
        auth: "key",
        hostFingerprint: "SHA256:WrongFingerprint",
        hostKey,
      },
      privateKey: "mock-key",
      env,
    });
    const bad = await mismatched.test();
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toMatch(/指纹不匹配/);
  });

  it("uploads via stdin atomic mv, lists, downloads, deletes, and tests via fake ssh", async () => {
    const { root, remoteRoot, logFile, hostKey, fingerprint, env } = setupFakeSsh();
    const target = createSftpBackupTarget({
      config: {
        host: "backup.example.test",
        port: 2222,
        user: "hob",
        remoteDir: remoteRoot,
        auth: "key",
        hostFingerprint: fingerprint,
        hostKey,
      },
      privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nmock\n-----END OPENSSH PRIVATE KEY-----\n",
      env,
    });

    expect(await target.test()).toEqual({ ok: true, archiveCount: 0 });

    const archiveName = formatBackupFilename(new Date("2026-12-07T04:00:00Z"), true);
    const localSrc = join(root, archiveName);
    writeFileSync(localSrc, "sftp-payload-123");
    await target.put(archiveName, localSrc);
    expect(readFileSync(join(remoteRoot, archiveName), "utf8")).toBe("sftp-payload-123");

    const listed = await target.list();
    expect(listed.map((i) => i.name)).toEqual([archiveName]);

    const dl = join(root, "downloaded.enc");
    await target.get(archiveName, dl);
    expect(readFileSync(dl, "utf8")).toBe("sftp-payload-123");

    await target.delete(archiveName);
    expect(existsSync(join(remoteRoot, archiveName))).toBe(false);

    const calls = readFileSync(logFile, "utf8");
    expect(calls).toContain("StrictHostKeyChecking=yes");
    expect(calls).toContain("-p 2222");
  });

  it("detaches password-mode getStream ssh and cleans up child process and stage dir on early destroy", async () => {
    const root = makeTmp();
    const binDir = join(root, "bin");
    const remoteRoot = join(root, "remote");
    const stateFile = join(root, "ssh-state.json");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(remoteRoot, { recursive: true });

    const hostKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockHostKeyBytesForHobTest1234567890";
    const fingerprint = sshFingerprintFromKey(hostKey);

    const sshScript = `#!/usr/bin/env bash
set -euo pipefail
pgid="$(ps -o pgid= -p $$ 2>/dev/null | tr -d ' ' || true)"
printf '{"pid":%s,"pgid":"%s","askpass":"%s"}\n' "$$" "$pgid" "\${SSH_ASKPASS:-}" > "${stateFile}"
printf 'chunk-1'
sleep 30
`;
    writeFileSync(join(binDir, "ssh"), sshScript, { mode: 0o755 });
    chmodSync(join(binDir, "ssh"), 0o755);

    const target = createSftpBackupTarget({
      config: {
        host: "backup.example.test",
        port: 2222,
        user: "hob",
        remoteDir: remoteRoot,
        auth: "password",
        hostFingerprint: fingerprint,
        hostKey,
      },
      password: "secret-password",
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
    });

    const archiveName = formatBackupFilename(new Date("2026-12-07T04:00:00Z"), true);
    const stream = await target.getStream(archiveName);

    const firstChunk = await new Promise<string>((resolve, reject) => {
      stream.once("data", (chunk: Buffer) => resolve(chunk.toString("utf8")));
      stream.once("error", reject);
    });
    expect(firstChunk).toBe("chunk-1");

    const state = JSON.parse(readFileSync(stateFile, "utf8")) as { pid: number; pgid: string; askpass: string };
    expect(Number.isInteger(state.pid) && state.pid > 0).toBe(true);
    expect(state.askpass).toBeTruthy();
    const stageDir = dirname(state.askpass);

    if (process.platform !== "win32" && state.pgid) {
      expect(Number(state.pgid)).toBe(state.pid);
    }

    stream.destroy();

    const deadline = Date.now() + 3_000;
    let alive = true;
    while (Date.now() < deadline) {
      try {
        process.kill(state.pid, 0);
        alive = true;
      } catch {
        alive = false;
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }

    expect(alive).toBe(false);
    expect(existsSync(stageDir)).toBe(false);
  });
});

describe("s3 backup target with fake SigV4 server", () => {
  const servers: Array<ReturnType<typeof createServer>> = [];
  afterEach(async () => {
    while (servers.length) {
      const srv = servers.pop()!;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  function startFakeS3(expectedAccessKey: string, expectedSecretKey: string, expectedRegion: string) {
    const objects = new Map<string, Buffer>();
    const uploads = new Map<string, { key: string; parts: Map<number, Buffer> }>();
    let uploadSeq = 0;
    const seenRequests: string[] = [];

    const verifySigV4 = (req: IncomingMessage, body: Buffer, url: URL): string | null => {
      const auth = req.headers.authorization;
      if (!auth || !auth.startsWith("AWS4-HMAC-SHA256 ")) return "Missing SigV4 Authorization header";
      const match = /^AWS4-HMAC-SHA256 Credential=([^,]+),\s*SignedHeaders=([^,]+),\s*Signature=([0-9a-f]{64})$/.exec(auth);
      if (!match) return `Invalid SigV4 header format: ${auth}`;
      const [, credential, signedHeadersRaw, providedSig] = match;
      const credParts = credential!.split("/");
      if (credParts.length !== 5 || credParts[0] !== expectedAccessKey || credParts[2] !== expectedRegion || credParts[3] !== "s3" || credParts[4] !== "aws4_request") {
        return `Invalid credential scope: ${credential}`;
      }
      const dateStamp = credParts[1]!;
      const amzDate = String(req.headers["x-amz-date"] ?? "");
      if (!/^\d{8}T\d{6}Z$/.test(amzDate)) return `Invalid x-amz-date: ${amzDate}`;

      const payloadHash = createHash("sha256").update(body).digest("hex");
      if (req.headers["x-amz-content-sha256"] !== payloadHash) return "Payload hash mismatch";

      const signedHeaders = signedHeadersRaw!.split(";");
      const canonicalHeaders = signedHeaders.map((h) => `${h}:${String(req.headers[h] ?? "").trim()}\n`).join("");
      const canonicalQuery = [...url.searchParams.entries()]
        .map(([k, v]) => [encodeURIComponent(k), encodeURIComponent(v)] as const)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}=${v}`)
        .join("&");
      const canonicalRequest = [
        req.method ?? "GET",
        url.pathname,
        canonicalQuery,
        canonicalHeaders,
        signedHeadersRaw,
        payloadHash,
      ].join("\n");
      const stringToSign = [
        "AWS4-HMAC-SHA256",
        amzDate,
        `${dateStamp}/${expectedRegion}/s3/aws4_request`,
        createHash("sha256").update(canonicalRequest).digest("hex"),
      ].join("\n");
      const hmac = (k: Buffer | string, d: string) => createHmac("sha256", k).update(d).digest();
      const signingKey = hmac(hmac(hmac(hmac(`AWS4${expectedSecretKey}`, dateStamp), expectedRegion), "s3"), "aws4_request");
      const expectedSig = hmac(signingKey, stringToSign).toString("hex");
      return expectedSig === providedSig ? null : `Signature mismatch`;
    };

    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks);
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

      const sigErr = verifySigV4(req, body, url);
      if (sigErr) {
        res.writeHead(403, { "content-type": "application/xml" });
        res.end(`<Error><Code>SignatureDoesNotMatch</Code><Message>${sigErr}</Message></Error>`);
        return;
      }

      seenRequests.push(`${req.method} ${url.pathname}${url.search}`);
      const parts = url.pathname.replace(/^\/+/, "").split("/");
      const bucket = parts[0] ?? "";
      const key = parts.slice(1).map((s) => decodeURIComponent(s)).join("/");

      if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const items = [...objects.entries()]
          .filter(([k]) => k.startsWith(`${bucket}/${prefix}`))
          .map(([k, v]) => {
            const objKey = k.slice(bucket.length + 1);
            return `<Contents><Key>${objKey}</Key><Size>${v.length}</Size><LastModified>2026-12-07T04:00:00.000Z</LastModified></Contents>`;
          });
        res.writeHead(200, { "content-type": "application/xml" });
        res.end(`<ListBucketResult><IsTruncated>false</IsTruncated>${items.join("")}</ListBucketResult>`);
        return;
      }

      if (req.method === "POST" && url.searchParams.has("uploads")) {
        uploadSeq += 1;
        const uploadId = `up-${uploadSeq}`;
        uploads.set(uploadId, { key: `${bucket}/${key}`, parts: new Map() });
        res.writeHead(200, { "content-type": "application/xml" });
        res.end(`<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`);
        return;
      }

      if (req.method === "PUT" && url.searchParams.has("uploadId") && url.searchParams.has("partNumber")) {
        const uploadId = url.searchParams.get("uploadId")!;
        const partNumber = Number(url.searchParams.get("partNumber"));
        const up = uploads.get(uploadId);
        if (!up) { res.writeHead(404); res.end(); return; }
        up.parts.set(partNumber, body);
        const etag = `"${createHash("md5").update(body).digest("hex")}"`;
        res.writeHead(200, { ETag: etag });
        res.end();
        return;
      }

      if (req.method === "POST" && url.searchParams.has("uploadId")) {
        const uploadId = url.searchParams.get("uploadId")!;
        const up = uploads.get(uploadId);
        if (!up) { res.writeHead(404); res.end(); return; }
        const sorted = [...up.parts.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]);
        objects.set(up.key, Buffer.concat(sorted));
        uploads.delete(uploadId);
        res.writeHead(200, { "content-type": "application/xml" });
        res.end("<CompleteMultipartUploadResult></CompleteMultipartUploadResult>");
        return;
      }

      if (req.method === "PUT") {
        objects.set(`${bucket}/${key}`, body);
        res.writeHead(200, { ETag: '"single"' });
        res.end();
        return;
      }

      if (req.method === "GET") {
        const data = objects.get(`${bucket}/${key}`);
        if (!data) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(data);
        return;
      }

      if (req.method === "DELETE") {
        if (url.searchParams.has("uploadId")) {
          uploads.delete(url.searchParams.get("uploadId")!);
        } else {
          objects.delete(`${bucket}/${key}`);
        }
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(400);
      res.end();
    });

    servers.push(server);
    return new Promise<{ endpoint: string; objects: Map<string, Buffer>; seenRequests: string[] }>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address() as { port: number };
        resolve({ endpoint: `http://127.0.0.1:${addr.port}`, objects, seenRequests });
      });
    });
  }

  it("uploads (single & multipart), lists, downloads, deletes, and tests with valid SigV4", async () => {
    const s3 = await startFakeS3("AKIA_TEST", "SECRET_TEST_KEY", "us-east-1");
    const root = makeTmp();
    const target = createS3BackupTarget({
      config: { endpoint: s3.endpoint, bucket: "hob-bucket", prefix: "prod/", region: "us-east-1" },
      accessKey: "AKIA_TEST",
      secretKey: "SECRET_TEST_KEY",
      multipartThresholdBytes: 1024,
      multipartPartBytes: 400,
    });

    expect(await target.test()).toEqual({ ok: true, archiveCount: 0 });

    // 单次上传（<= 1024 字节）
    const smallName = formatBackupFilename(new Date("2026-12-06T04:00:00Z"), true);
    const smallFile = join(root, smallName);
    writeFileSync(smallFile, "small-s3-payload");
    await target.put(smallName, smallFile);

    // 分片上传（> 1024 字节，按 400 字节分 3 片）
    const largeName = formatBackupFilename(new Date("2026-12-07T04:00:00Z"), true);
    const largeFile = join(root, largeName);
    const largeBuf = Buffer.alloc(1100, 0x61);
    largeBuf.write("HOB_END", 1090);
    writeFileSync(largeFile, largeBuf);
    await target.put(largeName, largeFile);

    expect(s3.seenRequests.some((r) => r.includes("?uploads"))).toBe(true);
    expect(s3.seenRequests.some((r) => r.includes("partNumber=3"))).toBe(true);

    const listed = await target.list();
    expect(listed.map((i) => i.name)).toEqual([largeName, smallName]);

    const dl = join(root, "dl-large.enc");
    await target.get(largeName, dl);
    expect(readFileSync(dl)).toEqual(largeBuf);

    await target.delete(smallName);
    const afterDelete = await target.list();
    expect(afterDelete.map((i) => i.name)).toEqual([largeName]);
  });
});

describe("webdav backup target", () => {
  interface FakeWebdavOptions {
    auth?: { user: string; password: string };
    rejectChunkedStatus?: 411 | 501;
    storeEmptyOnChunked?: boolean;
    forceStatus?: { method?: string; pathIncludes?: string; status: number };
    redirectRule?: (reqUrl: URL) => { status: number; location: string } | undefined;
    initialDirs?: string[];
    tls?: { key: Buffer; cert: Buffer };
    propfindPrefix?: "D:" | "d:" | "";
    propfindAbsoluteHref?: boolean;
  }

  function generateSelfSignedCert(dir: string, label: string): { key: Buffer; cert: Buffer; fingerprint: string } {
    const keyPath = join(dir, `${label}-key.pem`);
    const certPath = join(dir, `${label}-cert.pem`);
    execFileSync("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      `/CN=127.0.0.1`,
    ]);
    const key = readFileSync(keyPath);
    const cert = readFileSync(certPath);
    const fpOut = execFileSync("openssl", ["x509", "-in", certPath, "-noout", "-fingerprint", "-sha256"], {
      encoding: "utf8",
    });
    const fingerprint = fpOut.split("=")[1]!.trim();
    return { key, cert, fingerprint };
  }

  async function startFakeWebdav(opts: FakeWebdavOptions = {}) {
    const dirs = new Set<string>(["/", ...(opts.initialDirs ?? [])]);
    const files = new Map<string, { data: Buffer; mtime: string }>();
    const ops: Array<{ method: string; path: string; chunked: boolean; hasContentLength: boolean }> = [];
    const snapshotsAtPut: Array<{ path: string; existingFiles: string[] }> = [];

    const normDir = (p: string) => {
      const clean = decodeURIComponent(p).replace(/\/+$/, "");
      return clean ? `${clean}/` : "/";
    };
    const parentDir = (p: string) => {
      const idx = p.replace(/\/+$/, "").lastIndexOf("/");
      return idx <= 0 ? "/" : `${p.slice(0, idx)}/`;
    };

    const handle = async (req: IncomingMessage, res: ServerResponse) => {
      const scheme = opts.tls ? "https" : "http";
      const reqUrl = new URL(req.url ?? "/", `${scheme}://${req.headers.host}`);
      const reqPath = decodeURIComponent(reqUrl.pathname);

      if (opts.auth) {
        const expected = `Basic ${Buffer.from(`${opts.auth.user}:${opts.auth.password}`).toString("base64")}`;
        if (req.headers.authorization !== expected) {
          res.writeHead(401, { "www-authenticate": 'Basic realm="webdav"' });
          res.end("Unauthorized");
          return;
        }
      }

      const redir = opts.redirectRule?.(reqUrl);
      if (redir) {
        res.writeHead(redir.status, { location: redir.location });
        res.end();
        return;
      }

      if (
        opts.forceStatus &&
        (!opts.forceStatus.method || opts.forceStatus.method === req.method) &&
        (!opts.forceStatus.pathIncludes || reqPath.includes(opts.forceStatus.pathIncludes))
      ) {
        res.writeHead(opts.forceStatus.status);
        res.end();
        return;
      }

      const isChunked =
        String(req.headers["transfer-encoding"] ?? "").toLowerCase().includes("chunked") &&
        req.headers["content-length"] === undefined;

      if (req.method === "PUT" && isChunked && opts.rejectChunkedStatus) {
        ops.push({ method: "PUT", path: reqPath, chunked: true, hasContentLength: false });
        res.writeHead(opts.rejectChunkedStatus);
        res.end();
        return;
      }

      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks);

      ops.push({
        method: req.method ?? "GET",
        path: reqPath,
        chunked: isChunked,
        hasContentLength: req.headers["content-length"] !== undefined,
      });

      if (req.method === "MKCOL") {
        const d = normDir(reqPath);
        if (dirs.has(d)) {
          res.writeHead(405);
          res.end();
          return;
        }
        if (!dirs.has(parentDir(d))) {
          res.writeHead(409);
          res.end();
          return;
        }
        dirs.add(d);
        res.writeHead(201);
        res.end();
        return;
      }

      if (req.method === "PROPFIND") {
        const depth = String(req.headers.depth ?? "1");
        const prefix = opts.propfindPrefix ?? "D:";
        const tag = (n: string) => `${prefix}${n}`;
        const nsAttr = prefix === "" ? ' xmlns="DAV:"' : ` xmlns:${prefix.slice(0, -1)}="DAV:"`;
        const fmtHref = (p: string) => {
          const encoded = p
            .split("/")
            .map((seg) => encodeURIComponent(seg))
            .join("/");
          return opts.propfindAbsoluteHref ? `${scheme}://${req.headers.host}${encoded}` : encoded;
        };
        const makeResp = (href: string, isDir: boolean, size: number, mtime: string) =>
          `<${tag("response")}><${tag("href")}>${href}</${tag("href")}><${tag("propstat")}><${tag("prop")}>` +
          `<${tag("resourcetype")}>${isDir ? `<${tag("collection")}/>` : ""}</${tag("resourcetype")}>` +
          (isDir ? "" : `<${tag("getcontentlength")}>${size}</${tag("getcontentlength")}><${tag("getlastmodified")}>${mtime}</${tag("getlastmodified")}>`) +
          `</${tag("prop")}><${tag("status")}>HTTP/1.1 200 OK</${tag("status")}></${tag("propstat")}></${tag("response")}>`;

        const d = normDir(reqPath);
        if (dirs.has(d)) {
          const items: string[] = [makeResp(fmtHref(d), true, 0, new Date().toUTCString())];
          if (depth !== "0") {
            for (const sub of dirs) {
              if (sub !== d && parentDir(sub) === d) {
                items.push(makeResp(fmtHref(sub), true, 0, new Date().toUTCString()));
              }
            }
            for (const [fpath, meta] of files.entries()) {
              if (parentDir(fpath) === d) {
                items.push(makeResp(fmtHref(fpath), false, meta.data.length, meta.mtime));
              }
            }
          }
          res.writeHead(207, { "content-type": "application/xml; charset=utf-8" });
          res.end(`<${tag("multistatus")}${nsAttr}>${items.join("")}</${tag("multistatus")}>`);
          return;
        }
        const f = files.get(reqPath);
        if (f) {
          res.writeHead(207, { "content-type": "application/xml; charset=utf-8" });
          res.end(
            `<${tag("multistatus")}${nsAttr}>${makeResp(fmtHref(reqPath), false, f.data.length, f.mtime)}</${tag("multistatus")}>`,
          );
          return;
        }
        res.writeHead(404);
        res.end();
        return;
      }

      if (req.method === "PUT") {
        if (!dirs.has(parentDir(reqPath))) {
          res.writeHead(409);
          res.end();
          return;
        }
        const stored = isChunked && opts.storeEmptyOnChunked ? Buffer.alloc(0) : body;
        files.set(reqPath, { data: stored, mtime: new Date().toUTCString() });
        snapshotsAtPut.push({ path: reqPath, existingFiles: [...files.keys()] });
        res.writeHead(201);
        res.end();
        return;
      }

      if (req.method === "MOVE") {
        const destHeader = String(req.headers.destination ?? "");
        if (!destHeader) {
          res.writeHead(400);
          res.end();
          return;
        }
        const destPath = decodeURIComponent(new URL(destHeader).pathname);
        const src = files.get(reqPath);
        if (!src) {
          res.writeHead(404);
          res.end();
          return;
        }
        if (files.has(destPath) && String(req.headers.overwrite ?? "T").toUpperCase() === "F") {
          res.writeHead(412);
          res.end();
          return;
        }
        files.set(destPath, src);
        files.delete(reqPath);
        res.writeHead(201);
        res.end();
        return;
      }

      if (req.method === "GET") {
        const f = files.get(reqPath);
        if (!f) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { "content-length": String(f.data.length) });
        res.end(f.data);
        return;
      }

      if (req.method === "DELETE") {
        if (files.delete(reqPath) || dirs.delete(normDir(reqPath))) {
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
        return;
      }

      res.writeHead(405);
      res.end();
    };

    const server: import("node:http").Server | HttpsServer = opts.tls
      ? createHttpsServer({ key: opts.tls.key, cert: opts.tls.cert }, (req, res) => void handle(req, res))
      : createServer((req, res) => void handle(req, res));

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    const baseUrl = `${opts.tls ? "https" : "http"}://127.0.0.1:${addr.port}`;

    return {
      baseUrl,
      dirs,
      files,
      ops,
      snapshotsAtPut,
      server,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  it("parses PROPFIND XML across D:, d:, default namespaces, absolute hrefs, and URL-encoded paths", () => {
    const baseDir = "/remote.php/dav/files/alice/hob backups/";
    const archive1 = formatBackupFilename(new Date("2026-12-07T04:00:00Z"), true);
    const archive2 = formatBackupFilename(new Date("2026-12-06T04:00:00Z"), false);
    const xml = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<D:multistatus xmlns:D="DAV:">',
      `  <D:response><D:href>/remote.php/dav/files/alice/hob%20backups/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>`,
      `  <D:response><D:href>https://cloud.example.com/remote.php/dav/files/alice/hob%20backups/${archive1}</D:href><D:propstat><D:prop><D:getcontentlength>4096</D:getcontentlength><D:getlastmodified>Mon, 07 Dec 2026 04:00:00 GMT</D:getlastmodified></D:prop></D:propstat></D:response>`,
      `  <d:response xmlns:d="DAV:"><d:href>/remote.php/dav/files/alice/hob%20backups/${archive2}</d:href><d:propstat><d:prop><d:getcontentlength>2048</d:getcontentlength><d:getlastmodified>Sun, 06 Dec 2026 04:00:00 GMT</d:getlastmodified></d:prop></d:propstat></d:response>`,
      `  <response xmlns="DAV:"><href>/remote.php/dav/files/alice/hob%20backups/${archive1}.part</href><propstat><prop><getcontentlength>100</getcontentlength></prop></propstat></response>`,
      `  <response xmlns="DAV:"><href>/remote.php/dav/files/alice/hob%20backups/notes%20%E4%B8%AD%E6%96%87.txt</href><propstat><prop><getcontentlength>55</getcontentlength></prop></propstat></response>`,
      "</D:multistatus>",
    ].join("\n");

    const entries = parseWebdavPropfind(xml, baseDir);
    expect(entries.map((e) => e.name)).toEqual([
      archive1,
      archive2,
      `${archive1}.part`,
      "notes 中文.txt",
    ]);
    expect(entries[0]).toMatchObject({
      name: archive1,
      size: 4096,
      lastModified: "Mon, 07 Dec 2026 04:00:00 GMT",
      isCollection: false,
    });
    expect(entries[1]?.size).toBe(2048);
  });

  it("creates missing dirs via MKCOL, uploads via .part + MOVE, lists, downloads, and deletes", async () => {
    const dav = await startFakeWebdav({
      auth: { user: "alice", password: "secret" },
      initialDirs: ["/dav/"],
      propfindPrefix: "d:",
      propfindAbsoluteHref: true,
    });
    try {
      const root = makeTmp();
      const target = createWebdavBackupTarget({
        config: { url: `${dav.baseUrl}/dav/nested/hob-backups/`, user: "alice" },
        password: "secret",
        tempDir: join(root, "cache"),
      });

      // 目标目录尚不存在时，list 返回空列表
      expect(await target.list()).toEqual([]);

      // test() 自动逐级 MKCOL 创建目录，并确认支持流式上传
      const testRes = await target.test();
      expect(testRes).toEqual({
        ok: true,
        archiveCount: 0,
        uploadMode: "chunked",
        message: "支持流式上传",
      });
      expect(dav.dirs.has("/dav/nested/")).toBe(true);
      expect(dav.dirs.has("/dav/nested/hob-backups/")).toBe(true);

      // 放一个无关文件和一个 .part 残留文件，list() 和轮换都不应动它们
      dav.files.set("/dav/nested/hob-backups/keep-me.txt", { data: Buffer.from("unrelated"), mtime: "Mon, 07 Dec 2026 00:00:00 GMT" });
      dav.files.set("/dav/nested/hob-backups/hob-backup-2026-12-01T04-00-00-000Z.tar.gz.enc.part", {
        data: Buffer.from("half"),
        mtime: "Mon, 07 Dec 2026 00:00:00 GMT",
      });

      const archiveName = formatBackupFilename(new Date("2026-12-07T04:00:00Z"), true);
      const payload = Buffer.from("webdav-streaming-archive-payload");
      const putRes = await target.putStream(archiveName, Readable.from([payload]));
      expect(putRes.size).toBe(payload.length);

      // 上传时先写 .part，此时正式名还不存在；MOVE 后只有正式名
      const putSnapshot = dav.snapshotsAtPut.find((s) => s.path === `/dav/nested/hob-backups/${archiveName}.part`);
      expect(putSnapshot).toBeDefined();
      expect(putSnapshot?.existingFiles).not.toContain(`/dav/nested/hob-backups/${archiveName}`);
      expect(dav.files.has(`/dav/nested/hob-backups/${archiveName}`)).toBe(true);
      expect(dav.files.has(`/dav/nested/hob-backups/${archiveName}.part`)).toBe(false);
      expect(dav.ops.some((o) => o.method === "MOVE" && o.path.endsWith(`${archiveName}.part`))).toBe(true);

      const listed = await target.list();
      expect(listed.map((i) => i.name)).toEqual([archiveName]);
      expect(listed[0]?.size).toBe(payload.length);

      const downloaded = join(root, "dl.enc");
      await target.get(archiveName, downloaded);
      expect(readFileSync(downloaded)).toEqual(payload);

      await target.delete(archiveName);
      expect(await target.list()).toEqual([]);
      expect(dav.files.has("/dav/nested/hob-backups/keep-me.txt")).toBe(true);
    } finally {
      await dav.close();
    }
  });

  it("falls back to temp file with Content-Length when server rejects chunked (411/501) or stores empty file, and cleans up temp file", async () => {
    for (const mode of [
      { label: "411", opts: { rejectChunkedStatus: 411 as const } },
      { label: "501", opts: { rejectChunkedStatus: 501 as const } },
      { label: "empty-on-chunked", opts: { storeEmptyOnChunked: true } },
    ]) {
      const dav = await startFakeWebdav({
        initialDirs: ["/dav/"],
        ...mode.opts,
      });
      try {
        const root = makeTmp(`hob-webdav-fallback-${mode.label}-`);
        const cacheDir = join(root, "cache");
        const target = createWebdavBackupTarget({
          config: { url: `${dav.baseUrl}/dav/`, user: "" },
          tempDir: cacheDir,
        });

        const testRes = await target.test();
        expect(testRes).toEqual({
          ok: true,
          archiveCount: 0,
          uploadMode: "buffered",
          message: "需要先写临时文件，备份时会临时占用一份包大小的磁盘",
        });

        const archiveName = formatBackupFilename(new Date("2026-12-07T04:00:00Z"), true);
        const payload = Buffer.from(`buffered-payload-${mode.label}`);
        const res = await target.putStream(archiveName, Readable.from([payload]));
        expect(res.size).toBe(payload.length);

        const archivePut = dav.ops.find(
          (o) => o.method === "PUT" && o.path === `/dav/${archiveName}.part`,
        );
        expect(archivePut?.chunked).toBe(false);
        expect(archivePut?.hasContentLength).toBe(true);
        expect(dav.files.get(`/dav/${archiveName}`)?.data).toEqual(payload);
        // 临时文件传完后应已删除
        expect(existsSync(cacheDir) ? readdirSync(cacheDir) : []).toEqual([]);
      } finally {
        await dav.close();
      }
    }
  });

  it("reports clear errors for 401, 403, 507 and rejects cross-host redirects", async () => {
    // 401 用户名或密码不对
    const authDav = await startFakeWebdav({
      auth: { user: "alice", password: "correct" },
      initialDirs: ["/dav/"],
    });
    try {
      const target = createWebdavBackupTarget({
        config: { url: `${authDav.baseUrl}/dav/`, user: "alice" },
        password: "wrong",
      });
      const res = await target.test();
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain("用户名或密码不对");
      await expect(target.list()).rejects.toThrow(/用户名或密码不对/);
    } finally {
      await authDav.close();
    }

    // 403 没有写入权限
    const forbidDav = await startFakeWebdav({
      initialDirs: ["/dav/"],
      forceStatus: { method: "PUT", status: 403 },
    });
    try {
      const target = createWebdavBackupTarget({
        config: { url: `${forbidDav.baseUrl}/dav/`, user: "alice" },
        password: "pw",
      });
      const res = await target.test();
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain("没有写入权限");
    } finally {
      await forbidDav.close();
    }

    // 507 远端空间不够
    const fullDav = await startFakeWebdav({
      initialDirs: ["/dav/"],
      forceStatus: { method: "PUT", status: 507 },
    });
    try {
      const target = createWebdavBackupTarget({
        config: { url: `${fullDav.baseUrl}/dav/`, user: "alice" },
        password: "pw",
      });
      const res = await target.test();
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain("远端空间不够");
    } finally {
      await fullDav.close();
    }

    // 同主机重定向放行，跨主机重定向拒绝
    const redirDav = await startFakeWebdav({
      initialDirs: ["/dav/", "/dav/v2/"],
      redirectRule: (u) => {
        if (u.pathname.startsWith("/old/")) {
          return { status: 308, location: u.pathname.replace("/old/", "/dav/v2/") };
        }
        if (u.pathname.startsWith("/cross/")) {
          return { status: 302, location: "http://other-host.example.test/dav/" };
        }
        return undefined;
      },
    });
    try {
      const sameHost = createWebdavBackupTarget({
        config: { url: `${redirDav.baseUrl}/old/`, user: "alice" },
        password: "pw",
      });
      expect(await sameHost.list()).toEqual([]);

      const crossHost = createWebdavBackupTarget({
        config: { url: `${redirDav.baseUrl}/cross/`, user: "alice" },
        password: "pw",
      });
      await expect(crossHost.list()).rejects.toThrow(/跨主机重定向/);
    } finally {
      await redirDav.close();
    }
  });

  it("handles self-signed HTTPS certificates: probes fingerprint, accepts pinned cert, and rejects cert change", async () => {
    const certDir = makeTmp("hob-webdav-certs-");
    const certA = generateSelfSignedCert(certDir, "cert-a");
    const certB = generateSelfSignedCert(certDir, "cert-b");

    const davA = await startFakeWebdav({
      auth: { user: "nas", password: "pw" },
      initialDirs: ["/dav/"],
      tls: { key: certA.key, cert: certA.cert },
    });
    try {
      const untrusted = createWebdavBackupTarget({
        config: { url: `${davA.baseUrl}/dav/`, user: "nas" },
        password: "pw",
      });
      const first = await untrusted.test();
      expect(first.ok).toBe(false);
      if (!first.ok) {
        expect(first.needsCertTrust?.fingerprint).toBe(certA.fingerprint);
      }
      await expect(untrusted.list()).rejects.toThrow();

      // 存入确认的指纹后可以正常测试连接与上传下载
      const trusted = createWebdavBackupTarget({
        config: { url: `${davA.baseUrl}/dav/`, user: "nas", certFingerprint: certA.fingerprint },
        password: "pw",
        tempDir: join(certDir, "cache"),
      });
      const okRes = await trusted.test();
      expect(okRes.ok).toBe(true);
      const archiveName = formatBackupFilename(new Date("2026-12-07T04:00:00Z"), true);
      await trusted.putStream(archiveName, Readable.from([Buffer.from("tls-archive")]));
      expect((await trusted.list()).map((i) => i.name)).toEqual([archiveName]);
    } finally {
      await davA.close();
    }

    // 服务器换了一张新证书 certB，旧指纹应被拒绝
    const davB = await startFakeWebdav({
      auth: { user: "nas", password: "pw" },
      initialDirs: ["/dav/"],
      tls: { key: certB.key, cert: certB.cert },
    });
    try {
      const pinnedToA = createWebdavBackupTarget({
        config: { url: `${davB.baseUrl}/dav/`, user: "nas", certFingerprint: certA.fingerprint },
        password: "pw",
      });
      const mismatchRes = await pinnedToA.test();
      expect(mismatchRes.ok).toBe(false);
      if (!mismatchRes.ok) {
        expect(mismatchRes.error).toContain("证书指纹不匹配");
      }
      await expect(pinnedToA.list()).rejects.toThrow(/证书指纹不匹配/);
    } finally {
      await davB.close();
    }
  });

  it("rotates retention on WebDAV target and only deletes hob-backup-* files", async () => {
    const dav = await startFakeWebdav({ initialDirs: ["/dav/"] });
    try {
      const target = createWebdavBackupTarget({
        config: { url: `${dav.baseUrl}/dav/`, user: "" },
      });
      const d1Old = formatBackupFilename(new Date("2026-12-07T01:00:00Z"), true);
      const d1New = formatBackupFilename(new Date("2026-12-07T04:00:00Z"), true);
      const d2 = formatBackupFilename(new Date("2026-12-06T04:00:00Z"), true);
      for (const name of [d1Old, d1New, d2]) {
        await target.putStream(name, Readable.from([Buffer.from(name)]));
      }
      dav.files.set("/dav/custom-notes.txt", { data: Buffer.from("keep"), mtime: "Mon, 07 Dec 2026 04:00:00 GMT" });
      dav.files.set(`/dav/${d1New}.part`, { data: Buffer.from("part"), mtime: "Mon, 07 Dec 2026 04:00:00 GMT" });

      const listed = await target.list();
      const plan = planBackupRetention(
        listed.map((i) => i.name),
        { ...DEFAULT_BACKUP_SETTINGS.retention, keepDaily: 1, keepWeekly: 0, keepMonthly: 0 },
        "UTC",
      );
      for (const rmName of plan.remove) {
        await target.delete(rmName);
      }

      expect((await target.list()).map((i) => i.name)).toEqual([d1New]);
      expect(dav.files.has("/dav/custom-notes.txt")).toBe(true);
      expect(dav.files.has(`/dav/${d1New}.part`)).toBe(true);
    } finally {
      await dav.close();
    }
  });
});
