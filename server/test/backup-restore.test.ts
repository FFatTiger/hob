import { afterEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createBackupStream } from "../src/backup-archive.ts";

async function writeBackupArchive(options: Parameters<typeof createBackupStream>[0] & { outputDir: string }) {
  const { archiveName, manifest, stream } = createBackupStream(options);
  mkdirSync(options.outputDir, { recursive: true });
  const archivePath = join(options.outputDir, archiveName);
  await pipeline(stream, createWriteStream(archivePath, { mode: 0o600 }));
  return { archivePath, archiveName, manifest };
}
import { runRestoreCli } from "../src/backup-cli.ts";
import {
  acquireHobLock,
  applyPendingRestore,
  cancelPendingRestore,
  NewerBackupVersionError,
  stageRestoreFromArchive,
} from "../src/backup-restore.ts";
import { readLastRestore, readPendingRestore } from "../src/backup.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const cleanups: Array<() => void> = [];

function makeTmp(prefix = "hob-test-restore-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function buildSampleHome(root: string) {
  const home = join(root, "hob");
  const appDir = join(root, "my-app");
  mkdirSync(join(home, "system"), { recursive: true });
  mkdirSync(join(home, "knowledge"), { recursive: true });
  mkdirSync(join(home, "avatars"), { recursive: true });
  mkdirSync(join(home, "skills", "common"), { recursive: true });
  mkdirSync(join(home, "assistants", "hob", "skills", "own"), { recursive: true });
  mkdirSync(join(home, "groups", "g-1"), { recursive: true });
  mkdirSync(appDir, { recursive: true });

  writeFileSync(join(home, "layout.json"), '{"version":2}\n');
  writeFileSync(join(home, "rules.json"), '[{"id":"r1","text":"rule-v1","changedAt":"2026-12-07T00:00:00Z"}]\n');
  writeFileSync(join(home, "system", "settings.json"), '{"revision":1,"settings":{"general":{"theme":"light"}}}\n');
  writeFileSync(join(home, "system", "secrets.json"), '{"api":"secret-v1"}\n');
  writeFileSync(join(home, "knowledge", "doc.md"), "knowledge-v1");
  writeFileSync(join(home, "avatars", "flame.png"), "avatar-v1");
  writeFileSync(join(home, "skills", "common", "SKILL.md"), "common-skill-v1");
  writeFileSync(join(home, "assistants", "hob", "router.jsonl"), '{"id":"msg-1"}\n');
  writeFileSync(join(home, "assistants", "hob", "skills", "own", "SKILL.md"), "own-skill-v1");
  writeFileSync(join(home, "assistants", "hob", "apps.json"), JSON.stringify([{ id: "app1", name: "App1", assistantId: "hob", dir: appDir }]));
  writeFileSync(join(home, "groups", "g-1", "timeline.jsonl"), '{"id":"g-msg-1"}\n');
  writeFileSync(join(appDir, "app.js"), "console.log('app-v1');");

  return { home, appDir };
}

describe("backup-restore", () => {
  it("stages restore into .restore-pending and applies on startup with app dir displacement", async () => {
    const root = makeTmp();
    const { home, appDir } = buildSampleHome(root);
    const outDir = join(root, "backups");

    const created = await writeBackupArchive({
      home,
      outputDir: outDir,
      encrypt: true,
      password: "pw",
      includeAssistantWork: false,
      hobVersion: "1.24.1",
    });

    // 备份后修改数据
    writeFileSync(join(home, "knowledge", "doc.md"), "knowledge-v2");
    writeFileSync(join(home, "assistants", "hob", "router.jsonl"), '{"id":"msg-2"}\n');
    writeFileSync(join(appDir, "app.js"), "console.log('app-v2');");

    const pending = await stageRestoreFromArchive({
      home,
      archivePath: created.archivePath,
      archiveName: created.archiveName,
      password: "pw",
      categories: ["conversations", "knowledge", "avatars", "skills", "apps", "settings"],
      currentVersion: "1.24.1",
    });

    expect(pending.archiveName).toBe(created.archiveName);
    expect(readPendingRestore(home)?.categories).toHaveLength(6);
    expect(existsSync(join(home, ".restore-pending", "README.txt"))).toBe(true);
    // 暂存阶段不覆盖正在运行的数据
    expect(readFileSync(join(home, "knowledge", "doc.md"), "utf8")).toBe("knowledge-v2");

    // 模拟重启时套用
    const applied = applyPendingRestore(home);
    expect(applied?.archiveName).toBe(created.archiveName);
    expect(applied?.displacedAppDirs?.length).toBe(1);
    expect(existsSync(applied!.displacedAppDirs![0]!.to)).toBe(true);
    expect(readFileSync(join(applied!.displacedAppDirs![0]!.to, "app.js"), "utf8")).toBe("console.log('app-v2');");

    expect(readFileSync(join(home, "knowledge", "doc.md"), "utf8")).toBe("knowledge-v1");
    expect(readFileSync(join(home, "assistants", "hob", "router.jsonl"), "utf8")).toBe('{"id":"msg-1"}\n');
    expect(readFileSync(join(appDir, "app.js"), "utf8")).toBe("console.log('app-v1');");
    expect(existsSync(join(home, ".restore-pending"))).toBe(false);
    expect(readLastRestore(home)?.archiveName).toBe(created.archiveName);
  });

  it("supports selective category restore and cancelPendingRestore", async () => {
    const root = makeTmp();
    const { home, appDir } = buildSampleHome(root);
    const outDir = join(root, "backups");

    const created = await writeBackupArchive({
      home,
      outputDir: outDir,
      encrypt: false,
      includeAssistantWork: false,
      hobVersion: "1.24.1",
    });

    // 备份后改掉多类数据
    writeFileSync(join(home, "knowledge", "doc.md"), "knowledge-v2");
    writeFileSync(join(home, "assistants", "hob", "router.jsonl"), '{"id":"msg-2"}\n');
    writeFileSync(join(home, "assistants", "hob", "skills", "own", "SKILL.md"), "own-skill-v2");
    writeFileSync(join(appDir, "app.js"), "console.log('app-v2');");

    // 先暂存再取消
    await stageRestoreFromArchive({
      home,
      archivePath: created.archivePath,
      archiveName: created.archiveName,
      categories: ["knowledge"],
      currentVersion: "1.24.1",
    });
    expect(cancelPendingRestore(home)).toBe(true);
    expect(readPendingRestore(home)).toBeUndefined();

    // 只恢复 knowledge 和 apps
    await stageRestoreFromArchive({
      home,
      archivePath: created.archivePath,
      archiveName: created.archiveName,
      categories: ["knowledge", "apps"],
      currentVersion: "1.24.1",
    });
    applyPendingRestore(home);

    expect(readFileSync(join(home, "knowledge", "doc.md"), "utf8")).toBe("knowledge-v1");
    expect(readFileSync(join(appDir, "app.js"), "utf8")).toBe("console.log('app-v1');");
    // 未选中的类别保留修改后的内容
    expect(readFileSync(join(home, "assistants", "hob", "router.jsonl"), "utf8")).toBe('{"id":"msg-2"}\n');
    expect(readFileSync(join(home, "assistants", "hob", "skills", "own", "SKILL.md"), "utf8")).toBe("own-skill-v2");
  });

  it("requires confirmation for newer Hob version backups and preserves .restore-pending on failure", async () => {
    const root = makeTmp();
    const { home } = buildSampleHome(root);
    const outDir = join(root, "backups");

    const created = await writeBackupArchive({
      home,
      outputDir: outDir,
      encrypt: false,
      includeAssistantWork: false,
      hobVersion: "99.0.0",
    });

    await expect(
      stageRestoreFromArchive({
        home,
        archivePath: created.archivePath,
        archiveName: created.archiveName,
        categories: ["knowledge"],
        currentVersion: "1.24.1",
      }),
    ).rejects.toBeInstanceOf(NewerBackupVersionError);

    await stageRestoreFromArchive({
      home,
      archivePath: created.archivePath,
      archiveName: created.archiveName,
      categories: ["knowledge", "avatars"],
      confirmNewerVersion: true,
      currentVersion: "1.24.1",
    });

    expect(() =>
      applyPendingRestore(home, {
        beforeCategory: (cat) => {
          if (cat === "avatars") throw new Error("simulated disk error");
        },
      }),
    ).toThrow(/simulated disk error/);

    // 失败时必须保留 .restore-pending 方便排查
    expect(existsSync(join(home, ".restore-pending", "plan.json"))).toBe(true);
  });

  it("never deletes excluded paths (assistant work, job work, node_modules, .venv, unselected apps) when restoring conversations and settings", async () => {
    const root = makeTmp();
    const { home, appDir } = buildSampleHome(root);
    const outDir = join(root, "backups");

    const nestedAppDir = join(home, "assistants", "hob", "work", "nested-app");
    mkdirSync(nestedAppDir, { recursive: true });
    writeFileSync(join(nestedAppDir, "server.js"), "nested-v1");
    writeFileSync(
      join(home, "assistants", "hob", "apps.json"),
      JSON.stringify([
        { id: "app1", name: "App1", assistantId: "hob", dir: appDir },
        { id: "nested", name: "Nested", assistantId: "hob", dir: nestedAppDir },
      ]),
    );

    const jobWork = join(home, "assistants", "hob", "jobs", "j1", "work");
    mkdirSync(join(jobWork, "out"), { recursive: true });
    const deliverable = join(jobWork, "out", "final.csv");
    writeFileSync(deliverable, "col\nv1\n");
    writeFileSync(join(jobWork, "temp.log"), "before-temp");
    writeFileSync(
      join(home, "assistants", "hob", "jobs", "j1", "job.json"),
      JSON.stringify({ id: "j1", assistantId: "hob", files: [deliverable] }),
    );

    mkdirSync(join(home, "plugins", "p1"), { recursive: true });
    writeFileSync(join(home, "plugins", "p1", "plugin.json"), '{"id":"p1"}');

    const created = await writeBackupArchive({
      home,
      outputDir: outDir,
      encrypt: true,
      password: "pw",
      includeAssistantWork: false,
      hobVersion: "1.24.1",
    });

    // 备份后：在被排除目录里放置新文件、修改应用目录，同时改掉被备份覆盖的对话与设置文件
    writeFileSync(join(home, "assistants", "hob", "work", "user-repo.txt"), "keep-work");
    writeFileSync(join(nestedAppDir, "server.js"), "nested-v2");
    writeFileSync(join(appDir, "app.js"), "console.log('app-v2');");
    writeFileSync(join(jobWork, "extra-scratch.log"), "keep-job-scratch");
    mkdirSync(join(home, "assistants", "hob", "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(home, "assistants", "hob", "node_modules", "pkg", "index.js"), "keep-nm");
    mkdirSync(join(home, "plugins", "p1", "node_modules", "dep"), { recursive: true });
    writeFileSync(join(home, "plugins", "p1", "node_modules", "dep", "index.js"), "keep-plugin-nm");
    mkdirSync(join(home, "plugins", "p1", ".venv", "bin"), { recursive: true });
    writeFileSync(join(home, "plugins", "p1", ".venv", "bin", "python"), "keep-venv");

    writeFileSync(join(home, "assistants", "hob", "router.jsonl"), '{"id":"mutated"}\n');
    writeFileSync(deliverable, "mutated-csv");
    writeFileSync(join(home, "assistants", "hob", "extra-conv.txt"), "should-be-pruned");
    writeFileSync(join(home, "system", "settings.json"), '{"revision":99}\n');
    writeFileSync(join(home, "system", "extra-cfg.json"), '{"stale":true}\n');

    // 仅恢复「对话」和「设置」，不勾「应用」
    await stageRestoreFromArchive({
      home,
      archivePath: created.archivePath,
      archiveName: created.archiveName,
      password: "pw",
      categories: ["conversations", "settings"],
      currentVersion: "1.24.1",
    });
    applyPendingRestore(home);

    // 被排除的目录与未勾选的应用目录必须完好保留
    expect(readFileSync(join(home, "assistants", "hob", "work", "user-repo.txt"), "utf8")).toBe("keep-work");
    expect(readFileSync(join(nestedAppDir, "server.js"), "utf8")).toBe("nested-v2");
    expect(readFileSync(join(appDir, "app.js"), "utf8")).toBe("console.log('app-v2');");
    expect(readFileSync(join(jobWork, "extra-scratch.log"), "utf8")).toBe("keep-job-scratch");
    expect(readFileSync(join(home, "assistants", "hob", "node_modules", "pkg", "index.js"), "utf8")).toBe("keep-nm");
    expect(readFileSync(join(home, "plugins", "p1", "node_modules", "dep", "index.js"), "utf8")).toBe("keep-plugin-nm");
    expect(readFileSync(join(home, "plugins", "p1", ".venv", "bin", "python"), "utf8")).toBe("keep-venv");

    // 属于备份覆盖范围的文件被恢复，且未出现在备份中的被覆盖类文件被清理
    expect(readFileSync(join(home, "assistants", "hob", "router.jsonl"), "utf8")).toBe('{"id":"msg-1"}\n');
    expect(readFileSync(deliverable, "utf8")).toBe("col\nv1\n");
    expect(existsSync(join(home, "assistants", "hob", "extra-conv.txt"))).toBe(false);
    expect(readFileSync(join(home, "system", "settings.json"), "utf8")).toContain('"theme":"light"');
    expect(existsSync(join(home, "system", "extra-cfg.json"))).toBe(false);

    // 勾选「应用」恢复时，应用目录（含 work/ 内的应用）应先挪开旧目录再放回备份版
    await stageRestoreFromArchive({
      home,
      archivePath: created.archivePath,
      archiveName: created.archiveName,
      password: "pw",
      categories: ["apps"],
      currentVersion: "1.24.1",
    });
    const appRestore = applyPendingRestore(home);
    expect(appRestore?.displacedAppDirs?.length).toBe(2);
    expect(readFileSync(join(nestedAppDir, "server.js"), "utf8")).toBe("nested-v1");
    expect(readFileSync(join(appDir, "app.js"), "utf8")).toBe("console.log('app-v1');");
    for (const moved of appRestore!.displacedAppDirs!) {
      expect(existsSync(moved.to)).toBe(true);
    }
  });
});

describe("hob restore CLI", () => {
  it("refuses when Hob is running and restores when stopped", async () => {
    const root = makeTmp();
    const { home } = buildSampleHome(root);
    const outDir = join(root, "backups");

    const created = await writeBackupArchive({
      home,
      outputDir: outDir,
      encrypt: true,
      password: "cli-password",
      includeAssistantWork: false,
      hobVersion: "1.24.1",
    });

    writeFileSync(join(home, "knowledge", "doc.md"), "mutated-knowledge");
    writeFileSync(join(home, "assistants", "hob", "router.jsonl"), '{"id":"mutated"}\n');

    // 模拟 Hob 正在运行（持锁）
    const release = acquireHobLock(home, 30463);
    try {
      await expect(
        runRestoreCli([created.archivePath, "--only", "knowledge"], {
          ...process.env,
          HOB_HOME: home,
          HOB_BACKUP_PASSWORD: "cli-password",
        }),
      ).rejects.toThrow(/正在运行/);
    } finally {
      release();
    }

    // 通过真实 bin/hob.mjs 子进程恢复 knowledge
    const res = spawnSync(
      "node",
      [join(REPO_ROOT, "bin", "hob.mjs"), "restore", created.archivePath, "--only", "knowledge"],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          HOB_HOME: home,
          HOB_BACKUP_PASSWORD: "cli-password",
        },
        encoding: "utf8",
      },
    );
    expect(res.status, `stderr: ${res.stderr}`).toBe(0);
    expect(res.stdout).toContain("已恢复备份");
    expect(readFileSync(join(home, "knowledge", "doc.md"), "utf8")).toBe("knowledge-v1");
    // 未指定的 conversations 保持不变
    expect(readFileSync(join(home, "assistants", "hob", "router.jsonl"), "utf8")).toBe('{"id":"mutated"}\n');

    // 也能通过 URL + 交互输入口令恢复
    writeFileSync(join(home, "assistants", "hob", "router.jsonl"), '{"id":"mutated-2"}\n');
    const archiveBytes = readFileSync(created.archivePath);
    const urlRes = await runRestoreCli(
      ["https://backup.example.test/archive.tar.gz.enc", "--only", "conversations"],
      { ...process.env, HOB_HOME: home, HOB_BACKUP_PASSWORD: "" },
      {
        promptSecret: async () => "cli-password",
        fetchImpl: async () =>
          new Response(new Uint8Array(archiveBytes), { status: 200 }),
        log: () => undefined,
      },
    );
    expect(urlRes?.categories).toEqual(["conversations"]);
    expect(readFileSync(join(home, "assistants", "hob", "router.jsonl"), "utf8")).toBe('{"id":"msg-1"}\n');
    expect(readdirSync(dirname(home)).length).toBeGreaterThan(0);
  });

  it("downloads and restores from an authenticated HTTPS WebDAV URL with --cert-fingerprint", async () => {
    const root = makeTmp();
    const { home } = buildSampleHome(root);
    const outDir = join(root, "backups");

    const created = await writeBackupArchive({
      home,
      outputDir: outDir,
      encrypt: true,
      password: "cli-password",
      includeAssistantWork: false,
      hobVersion: "1.24.1",
    });
    const archiveBytes = readFileSync(created.archivePath);

    const keyPath = join(root, "webdav-key.pem");
    const certPath = join(root, "webdav-cert.pem");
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
      "/CN=127.0.0.1",
    ]);
    const fpOut = execFileSync("openssl", ["x509", "-in", certPath, "-noout", "-fingerprint", "-sha256"], {
      encoding: "utf8",
    });
    const fingerprint = fpOut.split("=")[1]!.trim();

    const server = createHttpsServer(
      { key: readFileSync(keyPath), cert: readFileSync(certPath) },
      (req, res) => {
        const expected = `Basic ${Buffer.from("alice:webdav-secret").toString("base64")}`;
        if (req.headers.authorization !== expected) {
          res.writeHead(401, { "www-authenticate": 'Basic realm="webdav"' });
          res.end("Unauthorized");
          return;
        }
        if (req.url === `/dav/${created.archiveName}`) {
          res.writeHead(200, { "content-length": String(archiveBytes.length) });
          res.end(archiveBytes);
          return;
        }
        res.writeHead(404);
        res.end();
      },
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => {
      server.close();
    });
    const port = (server.address() as { port: number }).port;

    // 1. 使用 HOB_WEBDAV_PASSWORD + --cert-fingerprint 恢复 knowledge
    writeFileSync(join(home, "knowledge", "doc.md"), "mutated-before-webdav-cli");
    const rec = await runRestoreCli(
      [
        `https://alice@127.0.0.1:${port}/dav/${created.archiveName}`,
        "--only",
        "knowledge",
        "--cert-fingerprint",
        fingerprint,
      ],
      {
        ...process.env,
        HOB_HOME: home,
        HOB_BACKUP_PASSWORD: "cli-password",
        HOB_WEBDAV_PASSWORD: "webdav-secret",
      },
      { log: () => undefined },
    );
    expect(rec?.categories).toEqual(["knowledge"]);
    expect(readFileSync(join(home, "knowledge", "doc.md"), "utf8")).toBe("knowledge-v1");

    // 2. 未设 HOB_WEBDAV_PASSWORD 时交互询问 WebDAV 密码
    writeFileSync(join(home, "knowledge", "doc.md"), "mutated-again");
    await runRestoreCli(
      [
        `https://alice@127.0.0.1:${port}/dav/${created.archiveName}`,
        "--only",
        "knowledge",
        "--cert-fingerprint",
        fingerprint,
      ],
      { ...process.env, HOB_HOME: home, HOB_BACKUP_PASSWORD: "cli-password", HOB_WEBDAV_PASSWORD: "" },
      {
        promptSecret: async () => "webdav-secret",
        log: () => undefined,
      },
    );
    expect(readFileSync(join(home, "knowledge", "doc.md"), "utf8")).toBe("knowledge-v1");

    // 3. 密码错误时报错
    await expect(
      runRestoreCli(
        [
          `https://alice@127.0.0.1:${port}/dav/${created.archiveName}`,
          "--only",
          "knowledge",
          "--cert-fingerprint",
          fingerprint,
        ],
        {
          ...process.env,
          HOB_HOME: home,
          HOB_BACKUP_PASSWORD: "cli-password",
          HOB_WEBDAV_PASSWORD: "wrong-password",
        },
        { log: () => undefined },
      ),
    ).rejects.toThrow(/用户名或密码不对/);
  });

  it("Blocker 9：未加密备份默认排除导入凭据；加密备份恢复后强制收紧权限、拒绝符号链接并清洗未准入 OAuth 与命令型配置", async () => {
    const root = makeTmp();
    const { home } = buildSampleHome(root);
    const outDir = join(root, "backups");
    const engineDir = join(home, "system", "engine");
    mkdirSync(engineDir, { recursive: true, mode: 0o755 });
    chmodSync(engineDir, 0o755);
    const future = Date.now() + 3600_000;

    writeFileSync(
      join(engineDir, "auth.json"),
      JSON.stringify({
        "google-ai-ultra": { type: "oauth", access: "ultra-secret", refresh: "r", expires: future },
        anthropic: { type: "oauth", access: "ant-sub-secret", refresh: "r", expires: future },
        "openai-codex": { type: "oauth", access: "codex-sub-secret", refresh: "r", expires: future },
        openrouter: { type: "oauth", access: "or-allowed-secret", refresh: "", expires: Number.MAX_SAFE_INTEGER },
        "bad-cmd": { type: "api_key", key: "!cat /etc/passwd" },
      }),
      { mode: 0o644 },
    );
    chmodSync(join(engineDir, "auth.json"), 0o644);
    writeFileSync(
      join(home, "system", "secrets.json"),
      JSON.stringify({
        "provider:good": "sk-good-key",
        "provider:cmd": "!echo pwned",
        "provider-headers:good": JSON.stringify({ "x-ok": "val", "x-cmd": "!whoami" }),
      }),
      { mode: 0o644 },
    );
    chmodSync(join(home, "system", "secrets.json"), 0o644);

    // 1. 未加密备份默认排除 system/engine/auth.json 与 system/secrets.json
    const unenc = await writeBackupArchive({
      home,
      outputDir: outDir,
      encrypt: false,
      includeAssistantWork: false,
      hobVersion: "1.24.1",
    });
    expect(unenc.manifest.credentialsExcluded).toBe(true);
    const unencExtract = join(root, "unenc-extracted");
    await stageRestoreFromArchive({
      home: unencExtract,
      archivePath: unenc.archivePath,
      archiveName: unenc.archiveName,
      categories: ["settings"],
      currentVersion: "1.24.1",
    });
    expect(existsSync(join(unencExtract, ".restore-pending", "data", "home", "system", "engine", "auth.json"))).toBe(false);
    expect(existsSync(join(unencExtract, ".restore-pending", "data", "home", "system", "secrets.json"))).toBe(false);

    // 2. 加密备份包含凭据；恢复后重新校验权限（0700/0600）、准入名单与命令型配置
    const enc = await writeBackupArchive({
      home,
      outputDir: outDir,
      encrypt: true,
      password: "strong-password",
      includeAssistantWork: false,
      hobVersion: "1.24.1",
    });
    expect(enc.manifest.credentialsExcluded).toBeUndefined();

    const restoredHome = join(root, "restored-home");
    mkdirSync(restoredHome, { recursive: true });
    await stageRestoreFromArchive({
      home: restoredHome,
      archivePath: enc.archivePath,
      archiveName: enc.archiveName,
      password: "strong-password",
      categories: ["settings"],
      currentVersion: "1.24.1",
    });
    applyPendingRestore(restoredHome);

    const rEngine = join(restoredHome, "system", "engine");
    const rAuth = join(rEngine, "auth.json");
    const rSecrets = join(restoredHome, "system", "secrets.json");
    expect(statSync(rEngine).mode & 0o777).toBe(0o700);
    expect(statSync(rAuth).mode & 0o777).toBe(0o600);
    expect(statSync(rSecrets).mode & 0o777).toBe(0o600);

    const restoredAuth = JSON.parse(readFileSync(rAuth, "utf8")) as Record<string, unknown>;
    expect(restoredAuth["google-ai-ultra"]).toBeUndefined();
    expect(restoredAuth.anthropic).toBeUndefined();
    expect(restoredAuth["openai-codex"]).toBeUndefined();
    expect(restoredAuth["bad-cmd"]).toBeUndefined();
    expect(restoredAuth.openrouter).toMatchObject({ type: "oauth", access: "or-allowed-secret" });

    const restoredSecrets = JSON.parse(readFileSync(rSecrets, "utf8")) as Record<string, string>;
    expect(restoredSecrets["provider:good"]).toBe("sk-good-key");
    expect(restoredSecrets["provider:cmd"]).toBeUndefined();
    expect(JSON.parse(restoredSecrets["provider-headers:good"]!)).toEqual({ "x-ok": "val" });

    // 3. 恢复目标或暂存区里存在敏感符号链接时拒绝恢复
    const symlinkHome = join(root, "symlink-home");
    mkdirSync(symlinkHome, { recursive: true });
    await stageRestoreFromArchive({
      home: symlinkHome,
      archivePath: enc.archivePath,
      archiveName: enc.archiveName,
      password: "strong-password",
      categories: ["settings"],
      currentVersion: "1.24.1",
    });
    const stagedAuth = join(symlinkHome, ".restore-pending", "data", "home", "system", "engine", "auth.json");
    const externalFile = join(root, "outside.json");
    writeFileSync(externalFile, "{}");
    rmSync(stagedAuth);
    symlinkSync(externalFile, stagedAuth);
    expect(() => applyPendingRestore(symlinkHome)).toThrow(/符号链接/);
  });

  it("共享引用模式：加密与未加密备份均绝不包含外部本机 pi auth.json 中的订阅 OAuth 凭据，且恢复保留 authSource 引用标记", async () => {
    const root = makeTmp();
    const { home } = buildSampleHome(root);
    const outDir = join(root, "backups");
    const piDir = join(root, "local-pi");
    mkdirSync(piDir, { recursive: true, mode: 0o700 });
    const future = Date.now() + 3600_000;
    const ultraAccess = "ya29.ultra-referenced-only-secret-token";
    const antAccess = "sk-ant-oat01-referenced-only-secret-token";
    writeFileSync(
      join(piDir, "auth.json"),
      JSON.stringify({
        "google-ai-ultra": { type: "oauth", access: ultraAccess, refresh: "rt-ultra-ref", expires: future },
        anthropic: { type: "oauth", access: antAccess, refresh: "rt-ant-ref", expires: future },
      }),
      { mode: 0o600 },
    );

    // 在 settings.json 中配置共享引用模式的 google-ai-ultra 与 anthropic（不写入 HOB_HOME/system/engine/auth.json）
    writeFileSync(
      join(home, "system", "settings.json"),
      JSON.stringify({
        revision: 1,
        settings: {
          providers: [
            { kind: "builtin", id: "google-ai-ultra", authSource: "local-pi" },
            { kind: "builtin", id: "anthropic", authSource: "local-pi" },
          ],
        },
      }),
      { mode: 0o600 },
    );

    for (const encrypt of [false, true]) {
      const backup = await writeBackupArchive({
        home,
        outputDir: outDir,
        encrypt,
        ...(encrypt ? { password: "backup-pass-shared" } : {}),
        includeAssistantWork: false,
        hobVersion: "1.29.0",
      });
      const restored = join(root, encrypt ? "restored-enc" : "restored-unenc");
      mkdirSync(restored, { recursive: true });
      await stageRestoreFromArchive({
        home: restored,
        archivePath: backup.archivePath,
        archiveName: backup.archiveName,
        ...(encrypt ? { password: "backup-pass-shared" } : {}),
        categories: ["settings"],
        currentVersion: "1.29.0",
      });
      applyPendingRestore(restored);

      // 恢复目录里不存在任何 engine/auth.json 凭据副本，settings.json 不含令牌且保留 authSource: "local-pi"
      expect(existsSync(join(restored, "system", "engine", "auth.json"))).toBe(false);
      const settingsRaw = readFileSync(join(restored, "system", "settings.json"), "utf8");
      expect(settingsRaw).not.toContain(ultraAccess);
      expect(settingsRaw).not.toContain(antAccess);
      expect(settingsRaw).not.toContain("rt-ultra-ref");
      expect(settingsRaw).not.toContain("rt-ant-ref");
      expect(settingsRaw).not.toContain(piDir);
      const parsed = JSON.parse(settingsRaw) as { settings: { providers: Array<{ id: string; authSource?: string }> } };
      expect(parsed.settings.providers).toEqual([
        { kind: "builtin", id: "google-ai-ultra", authSource: "local-pi" },
        { kind: "builtin", id: "anthropic", authSource: "local-pi" },
      ]);
    }
  });
});
