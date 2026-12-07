import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBackupArchive } from "../src/backup-archive.ts";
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

    const created = await createBackupArchive({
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

    const created = await createBackupArchive({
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

    const created = await createBackupArchive({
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
});

describe("hob restore CLI", () => {
  it("refuses when Hob is running and restores when stopped", async () => {
    const root = makeTmp();
    const { home } = buildSampleHome(root);
    const outDir = join(root, "backups");

    const created = await createBackupArchive({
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
});
