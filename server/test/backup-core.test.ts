import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  calculateAssistantWorkBytes,
  createBackupArchive,
  extractBackupArchive,
  inspectBackupArchive,
} from "../src/backup-archive.ts";
import { decryptBackupFile, encryptBackupFile } from "../src/backup-crypto.ts";
import { formatBackupFilename, planBackupRetention } from "../src/backup-retention.ts";

const tempDirs: string[] = [];
function makeTmp(prefix = "hob-test-backup-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("backup-crypto", () => {
  it("encrypts and decrypts a file with scrypt + AES-256-GCM", async () => {
    const dir = makeTmp();
    const plain = join(dir, "plain.bin");
    const enc = join(dir, "out.tar.gz.enc");
    const dec = join(dir, "dec.bin");
    const payload = Buffer.from("hello-hob-backup-" + "x".repeat(64 * 1024));
    writeFileSync(plain, payload);

    await encryptBackupFile(plain, enc, "secret-passphrase");
    expect(readFileSync(enc).subarray(0, 8).toString("ascii")).toBe("HOBBAK01");

    await decryptBackupFile(enc, dec, "secret-passphrase");
    expect(readFileSync(dec)).toEqual(payload);
  });

  it("rejects wrong password with a clear error", async () => {
    const dir = makeTmp();
    const plain = join(dir, "plain.txt");
    const enc = join(dir, "out.enc");
    const dec = join(dir, "dec.txt");
    writeFileSync(plain, "top-secret");
    await encryptBackupFile(plain, enc, "right-password");

    await expect(decryptBackupFile(enc, dec, "wrong-password")).rejects.toThrow(/口令错误|解密失败/);
    expect(existsSync(dec)).toBe(false);
  });

  it("fails GCM authentication if header or ciphertext is tampered", async () => {
    const dir = makeTmp();
    const plain = join(dir, "plain.txt");
    const enc = join(dir, "out.enc");
    const dec = join(dir, "dec.txt");
    writeFileSync(plain, "important-data");
    await encryptBackupFile(plain, enc, "pw-123");

    // 篡改 header 中的 salt/iv 字节（索引 12 在 37 字节头部内）
    const bytes = Buffer.from(readFileSync(enc));
    bytes[12] ^= 0xff;
    const tamperedHeader = join(dir, "tampered-header.enc");
    writeFileSync(tamperedHeader, bytes);
    await expect(decryptBackupFile(tamperedHeader, dec, "pw-123")).rejects.toThrow(/解密失败/);

    // 篡改密文字节
    const bytes2 = Buffer.from(readFileSync(enc));
    bytes2[40] ^= 0x01;
    const tamperedBody = join(dir, "tampered-body.enc");
    writeFileSync(tamperedBody, bytes2);
    await expect(decryptBackupFile(tamperedBody, dec, "pw-123")).rejects.toThrow(/解密失败/);
  });
});

describe("backup-retention", () => {
  it("keeps daily, weekly, monthly backups and never deletes pre-restore or unrelated files", () => {
    const files: string[] = [];
    const base = Date.parse("2026-12-07T04:00:00Z");
    // 连续 10 天的每日备份（每天 1 份，其中第 0 天放 2 份）
    files.push(formatBackupFilename(new Date(base - 2 * 3600_000), true));
    for (let d = 0; d < 10; d += 1) {
      files.push(formatBackupFilename(new Date(base - d * 86_400_000), true));
    }
    // 过去 12 周每周一份（从第 14 天起往前）
    for (let w = 2; w < 12; w += 1) {
      files.push(formatBackupFilename(new Date(base - w * 7 * 86_400_000), true));
    }
    // 过去 10 个月每月一份（从 3 个月前起）
    for (let m = 3; m <= 9; m += 1) {
      const dt = new Date(Date.UTC(2026, 11 - m, 1, 4, 0, 0));
      files.push(formatBackupFilename(dt, true));
    }
    const preRestore = formatBackupFilename(new Date(base - 100 * 86_400_000), true, true);
    const unrelated = "readme.txt";
    const otherTar = "manual-copy.tar.gz";
    files.push(preRestore, unrelated, otherTar);

    const plan = planBackupRetention(files, { keepDaily: 7, keepWeekly: 4, keepMonthly: 6 }, "UTC");
    expect(plan.remove).not.toContain(preRestore);
    expect(plan.remove).not.toContain(unrelated);
    expect(plan.remove).not.toContain(otherTar);
    expect(plan.keep).not.toContain(preRestore);
    expect(plan.keep).not.toContain(unrelated);

    // 同一天较早的那份应被删掉，最新那份保留
    expect(plan.keep).toContain(formatBackupFilename(new Date(base), true));
    expect(plan.remove).toContain(formatBackupFilename(new Date(base - 2 * 3600_000), true));
    // 超出 6 个月的（第 9 个月，即 2026-03）应被删掉
    const march = formatBackupFilename(new Date(Date.UTC(2026, 2, 1, 4, 0, 0)), true);
    expect(plan.remove).toContain(march);
    // 最近 6 个月内（如 2026-07）应保留
    const july = formatBackupFilename(new Date(Date.UTC(2026, 6, 1, 4, 0, 0)), true);
    expect(plan.keep).toContain(july);
  });
});

describe("backup-archive exclusions and manifest", () => {
  function setupSampleHome() {
    const root = makeTmp();
    const home = join(root, "hob-home");
    const externalApp = join(root, "external-app");
    const targetInsideHome = join(home, "my-backups");

    mkdirSync(join(home, "system"), { recursive: true });
    mkdirSync(join(home, "cache"), { recursive: true });
    mkdirSync(join(home, "backup-v1-2026"), { recursive: true });
    mkdirSync(join(home, "knowledge"), { recursive: true });
    mkdirSync(join(home, "avatars"), { recursive: true });
    mkdirSync(join(home, "skills", "common"), { recursive: true });
    mkdirSync(join(home, "assistants", "hob", "work", "nested-app"), { recursive: true });
    mkdirSync(join(home, "assistants", "hob", "work", "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(home, "assistants", "hob", "jobs", "j1", "work", "out"), { recursive: true });
    mkdirSync(join(home, "node_modules", "bad"), { recursive: true });
    mkdirSync(join(home, ".venv", "bin"), { recursive: true });
    mkdirSync(join(home, "__pycache__"), { recursive: true });
    mkdirSync(targetInsideHome, { recursive: true });
    mkdirSync(join(externalApp, "node_modules", "dep"), { recursive: true });
    mkdirSync(join(externalApp, "__pycache__"), { recursive: true });

    writeFileSync(join(home, "system", "settings.json"), '{"revision":1}');
    writeFileSync(join(home, "system", "secrets.json"), '{"backup:password":"pw"}');
    writeFileSync(join(home, "rules.json"), "[]");
    writeFileSync(join(home, "cache", "thumb.png"), "cached");
    writeFileSync(join(home, "backup-v1-2026", "old.json"), "old");
    writeFileSync(join(home, "knowledge", "doc.md"), "# Note");
    writeFileSync(join(home, "avatars", "a.png"), "png");
    writeFileSync(join(home, "skills", "common", "SKILL.md"), "# Skill");
    writeFileSync(join(home, "assistants", "hob", "router.jsonl"), '{"id":"1"}\n');
    writeFileSync(join(home, "assistants", "hob", "work", "scratch.txt"), "work-scratch");
    writeFileSync(join(home, "assistants", "hob", "work", "node_modules", "pkg", "index.js"), "ignored");
    writeFileSync(join(home, "assistants", "hob", "work", "nested-app", "server.js"), "nested-app");
    writeFileSync(join(home, "assistants", "hob", "jobs", "j1", "work", "temp.log"), "intermediate");
    const deliverable = join(home, "assistants", "hob", "jobs", "j1", "work", "out", "final.csv");
    writeFileSync(deliverable, "col1,col2\n1,2\n");
    writeFileSync(join(home, "assistants", "hob", "jobs", "j1", "job.json"), JSON.stringify({
      id: "j1",
      assistantId: "hob",
      files: [deliverable],
    }));
    writeFileSync(join(home, "assistants", "hob", "apps.json"), JSON.stringify([
      { id: "ext-app", name: "External App", assistantId: "hob", dir: externalApp },
      { id: "nested-app", name: "Nested App", assistantId: "hob", dir: join(home, "assistants", "hob", "work", "nested-app") },
    ]));
    writeFileSync(join(home, "node_modules", "bad", "x.js"), "bad");
    writeFileSync(join(home, ".venv", "bin", "python"), "bad");
    writeFileSync(join(home, "__pycache__", "a.pyc"), "bad");
    writeFileSync(join(targetInsideHome, "old-backup.tar.gz"), "do-not-recurse");
    writeFileSync(join(externalApp, "index.ts"), "console.log('app')");
    writeFileSync(join(externalApp, "node_modules", "dep", "x.js"), "bad");
    writeFileSync(join(externalApp, "__pycache__", "x.pyc"), "bad");

    return { root, home, externalApp, targetInsideHome };
  }

  it("applies all exclusion rules while keeping deliverables and app dirs", async () => {
    const { root, home, targetInsideHome } = setupSampleHome();

    expect(calculateAssistantWorkBytes(home)).toBe("work-scratch".length + "nested-app".length);

    const created = await createBackupArchive({
      home,
      outputDir: targetInsideHome,
      encrypt: true,
      password: "test-password",
      includeAssistantWork: false,
      excludeDirs: [targetInsideHome],
      hobVersion: "1.24.1",
    });

    const manifest = await inspectBackupArchive(created.archivePath, "test-password");
    expect(manifest.hobVersion).toBe("1.24.1");
    expect(manifest.categories.sort()).toEqual(["apps", "avatars", "conversations", "knowledge", "settings", "skills"]);
    expect(manifest.apps.map((a) => a.id).sort()).toEqual(["ext-app", "nested-app"]);

    const extracted = join(root, "extracted");
    await extractBackupArchive(created.archivePath, extracted, "test-password");

    // 应包含的内容
    expect(existsSync(join(extracted, "home", "system", "settings.json"))).toBe(true);
    expect(existsSync(join(extracted, "home", "system", "secrets.json"))).toBe(true);
    expect(existsSync(join(extracted, "home", "knowledge", "doc.md"))).toBe(true);
    expect(existsSync(join(extracted, "home", "avatars", "a.png"))).toBe(true);
    expect(existsSync(join(extracted, "home", "skills", "common", "SKILL.md"))).toBe(true);
    expect(existsSync(join(extracted, "home", "assistants", "hob", "router.jsonl"))).toBe(true);
    expect(existsSync(join(extracted, "home", "assistants", "hob", "jobs", "j1", "work", "out", "final.csv"))).toBe(true);
    expect(existsSync(join(extracted, "apps", "hob", "ext-app", "index.ts"))).toBe(true);
    expect(existsSync(join(extracted, "apps", "hob", "nested-app", "server.js"))).toBe(true);

    // 应排除的内容
    expect(existsSync(join(extracted, "home", "cache"))).toBe(false);
    expect(existsSync(join(extracted, "home", "backup-v1-2026"))).toBe(false);
    expect(existsSync(join(extracted, "home", "my-backups"))).toBe(false);
    expect(existsSync(join(extracted, "home", "node_modules"))).toBe(false);
    expect(existsSync(join(extracted, "home", ".venv"))).toBe(false);
    expect(existsSync(join(extracted, "home", "__pycache__"))).toBe(false);
    expect(existsSync(join(extracted, "home", "assistants", "hob", "jobs", "j1", "work", "temp.log"))).toBe(false);
    expect(existsSync(join(extracted, "home", "assistants", "hob", "work", "scratch.txt"))).toBe(false);
    expect(existsSync(join(extracted, "apps", "hob", "ext-app", "node_modules"))).toBe(false);
    expect(existsSync(join(extracted, "apps", "hob", "ext-app", "__pycache__"))).toBe(false);
  });

  it("includes assistant work directories when includeAssistantWork is true", async () => {
    const { root, home, targetInsideHome } = setupSampleHome();

    const created = await createBackupArchive({
      home,
      outputDir: join(root, "out"),
      encrypt: false,
      includeAssistantWork: true,
      excludeDirs: [targetInsideHome],
    });

    const extracted = join(root, "extracted-work");
    await extractBackupArchive(created.archivePath, extracted);
    expect(existsSync(join(extracted, "home", "assistants", "hob", "work", "scratch.txt"))).toBe(true);
    expect(existsSync(join(extracted, "home", "assistants", "hob", "work", "node_modules"))).toBe(false);
  });
});
