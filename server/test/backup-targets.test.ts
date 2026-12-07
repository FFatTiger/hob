import { afterEach, describe, expect, it } from "vitest";
import { createHash, createHmac } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatBackupFilename } from "../src/backup-retention.ts";
import {
  createLocalBackupTarget,
  createS3BackupTarget,
  createSftpBackupTarget,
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
