import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_BACKUP_SETTINGS } from "../../shared/backup.ts";
import type { BackupArchiveInfo, BackupInspectResult, BackupView } from "../../shared/types.ts";
import { createApp } from "../src/http.ts";
import { startHob } from "../src/main.ts";
import { PiHost } from "../src/pi.ts";
import { makeHob } from "./helpers.ts";

const cleanups: Array<() => Promise<void> | void> = [];

function makeTmp(prefix = "hob-test-bkhttp-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
});

describe("backup HTTP API", () => {
  it("handles config, test, run, recovery-kit, inspect, stage restore, and cancel", async () => {
    const hob = makeHob();
    cleanups.push(() => hob.close());
    const backupDir = makeTmp("hob-bkhttp-dir-");

    const app = createApp(hob.runtime, { home: hob.home });
    const loginRes = await app.request("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "test" }),
    });
    const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] ?? "";

    // 未登录拒绝
    const unauth = await app.request("/api/backup");
    expect(unauth.status).toBe(401);

    const getRes = await app.request("/api/backup", { headers: { cookie } });
    expect(getRes.status).toBe(200);
    const initial = (await getRes.json()) as BackupView;
    expect(initial.secretsConfigured.password).toBe(false);
    expect(initial.settings.enabled).toBe(false);

    // enabled: true 但缺少目标和口令时应 400 并返回缺什么
    const badPut = await app.request("/api/backup", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        revision: initial.revision,
        backup: {
          ...DEFAULT_BACKUP_SETTINGS,
          enabled: true,
          encrypt: true,
          targetType: "local",
          local: { path: "" },
        },
      }),
    });
    expect(badPut.status).toBe(400);
    const badBody = (await badPut.json()) as { error: string };
    expect(badBody.error).toContain("本地目录");
    expect(badBody.error).toContain("备份口令");

    // 写入配置和口令
    const putRes = await app.request("/api/backup", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        revision: initial.revision,
        backup: {
          ...DEFAULT_BACKUP_SETTINGS,
          enabled: true,
          encrypt: true,
          targetType: "local",
          local: { path: backupDir },
        },
        secrets: { password: "api-password" },
      }),
    });
    expect(putRes.status).toBe(200);
    const saved = (await putRes.json()) as BackupView;
    expect(saved.secretsConfigured.password).toBe(true);
    expect(JSON.stringify(saved)).not.toContain("api-password");

    // 测试连接
    const testRes = await app.request("/api/backup/test", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({}),
    });
    expect(testRes.status).toBe(200);
    expect(await testRes.json()).toEqual({ ok: true, archiveCount: 0 });

    // 写入知识库文件并立即备份
    mkdirSync(join(hob.home, "knowledge"), { recursive: true });
    writeFileSync(join(hob.home, "knowledge", "guide.md"), "guide-v1");

    const runRes = await app.request("/api/backup/run", {
      method: "POST",
      headers: { cookie },
    });
    expect(runRes.status).toBe(200);
    const runBody = (await runRes.json()) as { ok: boolean; archiveName: string; view: BackupView };
    expect(runBody.ok).toBe(true);
    expect(runBody.view.status.lastSuccessName).toBe(runBody.archiveName);

    // 下载恢复说明
    const kitRes = await app.request("/api/backup/recovery-kit", { headers: { cookie } });
    expect(kitRes.status).toBe(200);
    const kitText = await kitRes.text();
    expect(kitText).toContain("api-password");
    expect(kitText).toContain("hob restore");

    // 列出备份并检查 manifest
    const listRes = await app.request("/api/backup/archives", { headers: { cookie } });
    const listBody = (await listRes.json()) as { archives: BackupArchiveInfo[] };
    expect(listBody.archives.map((a) => a.name)).toEqual([runBody.archiveName]);

    const inspectRes = await app.request("/api/backup/inspect", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ archiveName: runBody.archiveName }),
    });
    expect(inspectRes.status).toBe(200);
    const inspected = (await inspectRes.json()) as BackupInspectResult;
    expect(inspected.manifest.categories).toContain("knowledge");

    // 修改知识库后暂存恢复（应自动生成 pre-restore 备份 + .restore-pending）
    writeFileSync(join(hob.home, "knowledge", "guide.md"), "guide-v2");
    const restoreRes = await app.request("/api/backup/restore", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        archiveName: runBody.archiveName,
        categories: ["knowledge"],
      }),
    });
    expect(restoreRes.status).toBe(200);
    const restoreBody = (await restoreRes.json()) as {
      preRestoreArchiveName: string;
      view: BackupView;
    };
    expect(restoreBody.preRestoreArchiveName).toMatch(/^hob-backup-pre-restore-/);
    expect(restoreBody.view.pendingRestore?.categories).toEqual(["knowledge"]);
    expect(existsSync(join(hob.home, ".restore-pending", "plan.json"))).toBe(true);

    // 取消待恢复
    const cancelRes = await app.request("/api/backup/restore", {
      method: "DELETE",
      headers: { cookie },
    });
    expect(cancelRes.status).toBe(200);
    expect(existsSync(join(hob.home, ".restore-pending"))).toBe(false);
  });

  it("applies staged restore on startHob restart and releases hob.lock on close", async () => {
    const root = makeTmp("hob-restart-restore-");
    const home = join(root, "hob");
    const backupDir = join(root, "backups");
    mkdirSync(join(home, "system"), { recursive: true });
    writeFileSync(
      join(home, "system", "config.json"),
      JSON.stringify({ host: "127.0.0.1", port: 0, password: "test", apps: { port: false } }),
    );

    const server1 = await startHob({
      home,
      port: 0,
      pi: new PiHost({ home, engineDir: join(home, "system", "engine") }),
    });
    let closed1 = false;
    cleanups.push(async () => {
      if (!closed1) await server1.close();
    });

    expect(existsSync(join(home, "system", "hob.lock"))).toBe(true);

    server1.runtime.backup.saveConfig({
      revision: server1.runtime.settings.get().revision,
      backup: {
        ...DEFAULT_BACKUP_SETTINGS,
        enabled: false,
        encrypt: true,
        targetType: "local",
        local: { path: backupDir },
      },
      secrets: { password: "restart-pw" },
    });

    mkdirSync(join(home, "knowledge"), { recursive: true });
    writeFileSync(join(home, "knowledge", "note.txt"), "before-backup");
    const run = await server1.runtime.backup.runNow();
    expect(run.ok).toBe(true);

    writeFileSync(join(home, "knowledge", "note.txt"), "after-mutation");
    await server1.runtime.backup.stageRestore({
      archiveName: run.archiveName!,
      categories: ["knowledge"],
    });
    expect(readFileSync(join(home, "knowledge", "note.txt"), "utf8")).toBe("after-mutation");

    await server1.close();
    closed1 = true;
    expect(existsSync(join(home, "system", "hob.lock"))).toBe(false);

    // 重启 Hob：应自动套用 .restore-pending 并删除之
    const server2 = await startHob({
      home,
      port: 0,
      pi: new PiHost({ home, engineDir: join(home, "system", "engine") }),
    });
    cleanups.push(() => server2.close());

    expect(readFileSync(join(home, "knowledge", "note.txt"), "utf8")).toBe("before-backup");
    expect(existsSync(join(home, ".restore-pending"))).toBe(false);
    expect(server2.runtime.backup.view().lastRestore?.archiveName).toBe(run.archiveName);
  });

  it("saves webdav settings and webdavPassword secret without echoing password", async () => {
    const hob = makeHob();
    cleanups.push(() => hob.close());

    const files = new Map<string, Buffer>();
    const server = createServer(async (req, res) => {
      if (req.headers.authorization !== `Basic ${Buffer.from("alice:wd-secret").toString("base64")}`) {
        res.writeHead(401);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = Buffer.concat(chunks);
      const path = new URL(req.url ?? "/", `http://${req.headers.host}`).pathname;

      if (req.method === "PROPFIND") {
        if (path === "/dav" || path === "/dav/") {
          const items = [...files.entries()]
            .map(([p, b]) => `<D:response><D:href>${p}</D:href><D:propstat><D:prop><D:getcontentlength>${b.length}</D:getcontentlength></D:prop></D:propstat></D:response>`)
            .join("");
          res.writeHead(207, { "content-type": "application/xml" });
          res.end(`<D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/</D:href></D:response>${items}</D:multistatus>`);
          return;
        }
        const f = files.get(path);
        if (f) {
          res.writeHead(207, { "content-type": "application/xml" });
          res.end(`<D:multistatus xmlns:D="DAV:"><D:response><D:href>${path}</D:href><D:propstat><D:prop><D:getcontentlength>${f.length}</D:getcontentlength></D:prop></D:propstat></D:response></D:multistatus>`);
          return;
        }
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.method === "PUT") {
        files.set(path, body);
        res.writeHead(201);
        res.end();
        return;
      }
      if (req.method === "MOVE") {
        const dest = new URL(String(req.headers.destination)).pathname;
        const src = files.get(path);
        if (!src) { res.writeHead(404); res.end(); return; }
        files.set(dest, src);
        files.delete(path);
        res.writeHead(201);
        res.end();
        return;
      }
      if (req.method === "DELETE") {
        files.delete(path);
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(405);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => server.close());
    const port = (server.address() as { port: number }).port;

    const app = createApp(hob.runtime, { home: hob.home });
    const loginRes = await app.request("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "test" }),
    });
    const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] ?? "";

    const initial = (await (await app.request("/api/backup", { headers: { cookie } })).json()) as BackupView;
    const nextBackup = {
      ...DEFAULT_BACKUP_SETTINGS,
      targetType: "webdav" as const,
      webdav: { url: `http://127.0.0.1:${port}/dav/`, user: "alice" },
    };

    // 草稿测试连接（未保存前带 secrets.webdavPassword）
    const draftTestRes = await app.request("/api/backup/test", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ backup: nextBackup, secrets: { webdavPassword: "wd-secret" } }),
    });
    expect(draftTestRes.status).toBe(200);
    expect(await draftTestRes.json()).toEqual({
      ok: true,
      archiveCount: 0,
      uploadMode: "chunked",
      message: "支持流式上传",
    });

    // 保存设置与密码，不回显密码
    const putRes = await app.request("/api/backup", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        revision: initial.revision,
        backup: nextBackup,
        secrets: { webdavPassword: "wd-secret" },
      }),
    });
    expect(putRes.status).toBe(200);
    const saved = (await putRes.json()) as BackupView;
    expect(saved.settings.targetType).toBe("webdav");
    expect(saved.secretsConfigured.webdavPassword).toBe(true);
    expect(JSON.stringify(saved)).not.toContain("wd-secret");

    // 恢复说明包含 WebDAV 信息
    const kit = await (await app.request("/api/backup/recovery-kit", { headers: { cookie } })).text();
    expect(kit).toContain(`http://127.0.0.1:${port}/dav/`);
    expect(kit).toContain("alice");
  });
});
