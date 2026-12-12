import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleScreenFilesRequest, removeScreenFiles } from "../../desktop/desktopd/screen-files.mjs";
import { setLocale } from "../../shared/i18n.ts";
import {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_SCREEN_FILES_BYTES,
  DESKTOP_FILES_CAPABILITY,
  UPGRADE_DESKTOP_FILES_ERROR,
  deleteScreenFile,
  listScreenFiles,
  pullFileFromScreen,
  pushFileToScreen,
} from "../src/desktop-files.ts";
import { MULTI_SCREEN_CAPABILITIES } from "../src/desktop-screens.ts";
import { DesktopToolSession, desktopScreenUsers } from "../src/desktop-tools.ts";
import { createApp } from "../src/http.ts";
import { activityLabel } from "../src/router-activity.ts";
import { scriptToolList } from "../src/script-tools.ts";
import { writeSecret } from "../src/secrets.ts";
import { toolTitle } from "../src/transcript.ts";
import { call, makeHob, text, type TestHob } from "./helpers.ts";

const execFileAsync = promisify(execFile);

afterEach(() => {
  setLocale("zh-CN");
  vi.restoreAllMocks();
});

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function enableDesktop(hob: TestHob, url: string, token: string): void {
  hob.runtime.settings.setDesktop(hob.runtime.settings.get().revision, { url, enabled: true });
  writeSecret(hob.home, "desktop:token", token);
}

async function signIn(app: ReturnType<typeof createApp>): Promise<string> {
  const res = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

interface MockFilesDesktopdOptions {
  token?: string;
  capabilities?: string[] | null;
  limits?: { maxFileBytes: number; maxScreenFilesBytes: number } | null;
  /** 可选自定义下载拦截器，用于模拟恶意/异常上游（例如省略 Content-Disposition 或中断流） */
  onDownload?: (req: IncomingMessage, res: ServerResponse, screenId: string, relPath: string | null) => boolean | Promise<boolean>;
}

async function startMockFilesDesktopd(options: MockFilesDesktopdOptions = {}) {
  const token = options.token ?? "test-desktop-files-token";
  const dataDir = mkdtempSync(join(tmpdir(), "hob-desktopd-files-"));
  const capabilities = options.capabilities === undefined
    ? [...MULTI_SCREEN_CAPABILITIES, DESKTOP_FILES_CAPABILITY]
    : options.capabilities;
  const limits = options.limits === undefined
    ? { maxFileBytes: DEFAULT_MAX_FILE_BYTES, maxScreenFilesBytes: DEFAULT_MAX_SCREEN_FILES_BYTES }
    : options.limits;

  const requests: Array<{ method: string; pathname: string; search: string }> = [];

  const sendJson = (res: ServerResponse, status: number, body: unknown) => {
    const raw = JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(raw),
    });
    res.end(raw);
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    requests.push({ method: req.method ?? "GET", pathname: url.pathname, search: url.search });

    if (req.headers.authorization !== `Bearer ${token}`) {
      return sendJson(res, 401, { error: { code: "unauthorized", message: "缺 Bearer 令牌" } });
    }

    if (req.method === "GET" && url.pathname === "/api/health") {
      return sendJson(res, 200, {
        version: "test",
        display: { width: 1280, height: 800 },
        browser: "chromium",
        maxScreens: 6,
        ...(capabilities !== null ? { capabilities } : {}),
        ...(limits !== null ? { limits } : {}),
        screens: [],
      });
    }

    const filesMatch = /^\/api\/screens\/([^/]+)\/files(?:\/content)?$/.exec(url.pathname);
    if (filesMatch) {
      const screenId = filesMatch[1]!;
      const isContent = url.pathname.endsWith("/files/content");
      if (isContent && req.method === "GET" && options.onDownload) {
        const handled = await options.onDownload(req, res, screenId, url.searchParams.get("path"));
        if (handled) return;
      }
      await handleScreenFilesRequest(req, res, {
        screenId,
        isContent,
        searchParams: url.searchParams,
        dataDir,
        limits: limits ?? { maxFileBytes: DEFAULT_MAX_FILE_BYTES, maxScreenFilesBytes: DEFAULT_MAX_SCREEN_FILES_BYTES },
      });
      return;
    }

    const delScreenMatch = /^\/api\/screens\/([a-z0-9-]{1,64})$/.exec(url.pathname);
    if (delScreenMatch && req.method === "DELETE") {
      removeScreenFiles(dataDir, delScreenMatch[1]!);
      return sendJson(res, 200, { deleted: true });
    }

    return sendJson(res, 404, { error: { code: "not_found", message: `未知接口：${req.method} ${url.pathname}` } });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}`,
    token,
    dataDir,
    requests,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

describe("desktop-files service & desktop_files tool", () => {
  it("支持 list / push / pull / delete 流式全链路、本屏绝对路径自动剥离、冲突重命名/覆盖与拒绝跨屏绝对路径", async () => {
    const desktopd = await startMockFilesDesktopd();
    const hob = makeHob();
    const workDir = join(hob.home, "assistants", "hob", "work");
    mkdirSync(workDir, { recursive: true });
    enableDesktop(hob, desktopd.url, desktopd.token);

    try {
      await hob.runtime.desktopScreens.refreshHealth();
      const scB = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "named",
        name: "第二屏",
        loginIsolation: "shared",
      });

      // 1. 大文件（1.5 MiB 随机二进制）流式 push + SHA-256 核对 + 0 字节文件 + Unicode 文件名
      const bigData = randomBytes(1536 * 1024 + 97);
      const bigLocal = join(workDir, "dataset.bin");
      writeFileSync(bigLocal, bigData);

      const pushed = await pushFileToScreen(hob.runtime, "hob", "dataset.bin", undefined, { cwd: workDir });
      expect(pushed.path).toBe("inbox/dataset.bin");
      expect(pushed.name).toBe("dataset.bin");
      expect(pushed.size).toBe(bigData.length);
      expect(pushed.sha256).toBe(sha256(bigData));
      expect(pushed.desktopPath).toBe(join(desktopd.dataDir, "files", "hob", "inbox", "dataset.bin"));

      // 同名默认 rename（不静默覆盖）
      const pushed2 = await pushFileToScreen(hob.runtime, "hob", bigLocal);
      expect(pushed2.path).toBe("inbox/dataset-2.bin");

      // 显式 overwrite=true 覆盖原文件
      const smallLocal = join(workDir, "报告 2026.txt");
      writeFileSync(smallLocal, "第一版内容");
      const upCn = await pushFileToScreen(hob.runtime, "hob", smallLocal, "/data/files/hob/inbox/报告 2026.txt");
      expect(upCn.path).toBe("inbox/报告 2026.txt");
      writeFileSync(smallLocal, "覆盖后的内容");
      const upCnOver = await pushFileToScreen(hob.runtime, "hob", smallLocal, "/data/files/hob/inbox/报告 2026.txt", { overwrite: true });
      expect(upCnOver.path).toBe("inbox/报告 2026.txt");

      // 0 字节文件上传
      const emptyLocal = join(workDir, "empty.txt");
      writeFileSync(emptyLocal, "");
      const upEmpty = await pushFileToScreen(hob.runtime, "hob", emptyLocal, "inbox/");
      expect(upEmpty.path).toBe("inbox/empty.txt");
      expect(upEmpty.size).toBe(0);

      // 2. list 支持相对目录与本屏绝对路径，并拒绝跨屏绝对路径
      const listed = await listScreenFiles(hob.runtime, "hob", { dir: "/data/files/hob/inbox" });
      expect(listed.entries.map((e) => e.name)).toEqual(expect.arrayContaining(["dataset.bin", "dataset-2.bin", "报告 2026.txt", "empty.txt"]));

      await expect(listScreenFiles(hob.runtime, "hob", { dir: `/data/files/${scB.id}/inbox` }))
        .rejects.toMatchObject({ status: 403, code: "cross_screen_path" });
      await expect(pushFileToScreen(hob.runtime, "hob", smallLocal, `/data/files/${scB.id}/inbox/evil.txt`))
        .rejects.toMatchObject({ status: 403, code: "cross_screen_path" });
      await expect(pushFileToScreen(hob.runtime, "hob", smallLocal, "/etc/passwd"))
        .rejects.toMatchObject({ status: 400, code: "invalid_path" });
      await expect(pushFileToScreen(hob.runtime, "hob", smallLocal, "../profiles/hob/Cookies"))
        .rejects.toMatchObject({ status: 400, code: "invalid_path" });

      // 3. 在桌面 downloads/ 放文件，用相对路径与本屏绝对路径 pull 回工作目录并核对 SHA-256
      const dlDir = join(desktopd.dataDir, "files", "hob", "downloads");
      mkdirSync(dlDir, { recursive: true });
      writeFileSync(join(dlDir, "export.bin"), bigData);

      const pulledDefault = await pullFileFromScreen(
        hob.runtime,
        "hob",
        "/data/files/hob/downloads/export.bin",
        undefined,
        { cwd: workDir, allowedWriteRoots: [workDir] },
      );
      expect(pulledDefault.localPath).toBe(join(workDir, "desktop-downloads", "export.bin"));
      expect(pulledDefault.size).toBe(bigData.length);
      expect(sha256(readFileSync(pulledDefault.localPath))).toBe(sha256(bigData));

      // 再次 pull 到同一路径且未传 overwrite：自动追加 -2 后缀避免静默覆盖
      const pulledAgain = await pullFileFromScreen(
        hob.runtime,
        "hob",
        "downloads/export.bin",
        undefined,
        { cwd: workDir, allowedWriteRoots: [workDir] },
      );
      expect(pulledAgain.localPath).toBe(join(workDir, "desktop-downloads", "export-2.bin"));

      // pull 覆盖后的中文文件确认内容一致
      const pulledCn = await pullFileFromScreen(
        hob.runtime,
        "hob",
        "/data/files/hob/inbox/报告 2026.txt",
        "pulled-cn.txt",
        { cwd: workDir, allowedWriteRoots: [workDir] },
      );
      expect(readFileSync(pulledCn.localPath, "utf8")).toBe("覆盖后的内容");

      // pull 拒绝跨屏绝对路径与其他绝对路径
      await expect(pullFileFromScreen(hob.runtime, "hob", `/data/files/${scB.id}/downloads/a.txt`, undefined, { cwd: workDir, allowedWriteRoots: [workDir] }))
        .rejects.toMatchObject({ status: 403, code: "cross_screen_path" });
      await expect(pullFileFromScreen(hob.runtime, "hob", "/data/token", undefined, { cwd: workDir, allowedWriteRoots: [workDir] }))
        .rejects.toMatchObject({ status: 400, code: "invalid_path" });

      // 4. delete 支持本屏绝对路径、幂等删除，并保护 inbox/downloads 顶层目录与拒绝跨屏删除
      expect(await deleteScreenFile(hob.runtime, "hob", "/data/files/hob/inbox/empty.txt")).toEqual({ deleted: true });
      expect(await deleteScreenFile(hob.runtime, "hob", "inbox/empty.txt")).toEqual({ deleted: false });
      await expect(deleteScreenFile(hob.runtime, "hob", "inbox")).rejects.toMatchObject({ status: 400, code: "protected_path" });
      await expect(deleteScreenFile(hob.runtime, "hob", "downloads")).rejects.toMatchObject({ status: 400, code: "protected_path" });
      await expect(deleteScreenFile(hob.runtime, "hob", `/data/files/${scB.id}/inbox/x.txt`)).rejects.toMatchObject({ status: 403, code: "cross_screen_path" });

      // 5. 全程未拉起 X/Chrome（无 /start 或 /browser/start 请求）
      expect(desktopd.requests.some((r) => r.pathname.endsWith("/start"))).toBe(false);
    } finally {
      await desktopd.close();
      hob.close();
    }
  });

  it("push 严格拦截敏感文件与目录；pull 经 write-protection 拦截写入 HOB_HOME/system/* 并在中途失败时清理临时文件", async () => {
    const desktopd = await startMockFilesDesktopd();
    const hob = makeHob();
    const workDir = join(hob.home, "assistants", "hob", "work");
    const extTemp = mkdtempSync(join(tmpdir(), "hob-df-sensitive-"));
    mkdirSync(workDir, { recursive: true });
    enableDesktop(hob, desktopd.url, desktopd.token);

    try {
      await hob.runtime.desktopScreens.refreshHealth();

      // 构造各类敏感文件
      const secretsPath = join(hob.home, "system", "secrets.json");
      const localToolDir = join(hob.home, "local", "bin");
      mkdirSync(localToolDir, { recursive: true });
      const localToolFile = join(localToolDir, "my-cli");
      writeFileSync(localToolFile, "#!/bin/sh\necho secret\n");

      const envFile = join(workDir, ".env");
      const envProd = join(workDir, ".env.production");
      const keyFile = join(workDir, "server.key");
      const pemFile = join(workDir, "cert.pem");
      const idRsa = join(workDir, "id_rsa");
      const bakFile = join(workDir, "dump.bak");
      const sshDir = join(extTemp, ".ssh");
      mkdirSync(sshDir, { recursive: true });
      const sshConfig = join(sshDir, "config");
      const gitDir = join(extTemp, ".git");
      mkdirSync(gitDir, { recursive: true });
      const gitConfig = join(gitDir, "config");
      for (const f of [envFile, envProd, keyFile, pemFile, idRsa, bakFile, sshConfig, gitConfig]) {
        writeFileSync(f, "SENSITIVE");
      }

      // 软链指向 secrets.json
      const sneakyLink = join(workDir, "innocent.txt");
      symlinkSync(secretsPath, sneakyLink);

      for (const sensitive of [
        secretsPath,
        join(hob.home, "system", "config.json"),
        localToolFile,
        envFile,
        envProd,
        keyFile,
        pemFile,
        idRsa,
        bakFile,
        sshConfig,
        gitConfig,
        sneakyLink,
      ]) {
        await expect(pushFileToScreen(hob.runtime, "hob", sensitive), sensitive)
          .rejects.toMatchObject({ status: 403, code: "sensitive_path" });
      }

      // 自定义 HOB_USER_TOOLS_DIR 也拦截
      const customTools = join(extTemp, "custom-tools");
      mkdirSync(join(customTools, "bin"), { recursive: true });
      const customBin = join(customTools, "bin", "tool");
      writeFileSync(customBin, "bin");
      await expect(pushFileToScreen(hob.runtime, "hob", customBin, undefined, { env: { HOB_USER_TOOLS_DIR: customTools } }))
        .rejects.toMatchObject({ status: 403, code: "sensitive_path" });

      // 目录不能 push
      await expect(pushFileToScreen(hob.runtime, "hob", workDir))
        .rejects.toMatchObject({ status: 400, code: "not_a_file" });

      // 确认 desktopd 上没有任何敏感文件被上传
      const listed = await listScreenFiles(hob.runtime, "hob");
      expect(listed.entries).toEqual([]);

      // pull 写保护测试：准备远端文件
      const dlDir = join(desktopd.dataDir, "files", "hob", "downloads");
      mkdirSync(dlDir, { recursive: true });
      writeFileSync(join(dlDir, "payload.txt"), "remote-payload");

      const origSecrets = readFileSync(secretsPath, "utf8");
      await expect(pullFileFromScreen(
        hob.runtime,
        "hob",
        "downloads/payload.txt",
        secretsPath,
        { cwd: workDir, allowedWriteRoots: [workDir], overwrite: true },
      )).rejects.toThrow("这是 Hob 自己的数据，不能直接改");
      expect(readFileSync(secretsPath, "utf8")).toBe(origSecrets);

      // 试图覆盖 HOB_HOME/system/settings.json 或借软链逃逸写入 HOB_HOME/system
      const symlinkToSystem = join(workDir, "escape-dir");
      symlinkSync(join(hob.home, "system"), symlinkToSystem);
      await expect(pullFileFromScreen(
        hob.runtime,
        "hob",
        "downloads/payload.txt",
        join(symlinkToSystem, "pwn.json"),
        { cwd: workDir, allowedWriteRoots: [workDir] },
      )).rejects.toThrow("这是 Hob 自己的数据，不能直接改");
      expect(existsSync(join(hob.home, "system", "pwn.json"))).toBe(false);

      // 流式中途失败时清理临时文件且不落盘残缺目标
      const failingDesktopd = await startMockFilesDesktopd({
        onDownload: (_req, res) => {
          res.writeHead(200, { "content-type": "application/octet-stream", "content-length": "10000" });
          res.write(Buffer.from("partial-bytes"));
          setTimeout(() => res.destroy(), 15);
          return true;
        },
      });
      try {
        enableDesktop(hob, failingDesktopd.url, failingDesktopd.token);
        hob.runtime.desktopScreens.resetHealth();
        const pullTarget = join(workDir, "broken.bin");
        await expect(pullFileFromScreen(
          hob.runtime,
          "hob",
          "downloads/broken.bin",
          pullTarget,
          { cwd: workDir, allowedWriteRoots: [workDir] },
        )).rejects.toThrow();
        expect(existsSync(pullTarget)).toBe(false);
        expect(readdirSync(workDir).filter((n) => n.startsWith(".hob-pull-"))).toEqual([]);
      } finally {
        await failingDesktopd.close();
      }
    } finally {
      rmSync(extTemp, { recursive: true, force: true });
      await desktopd.close();
      hob.close();
    }
  });

  it("DesktopToolSession 切屏 A→B 后 desktop_files 自动跟随屏幕 B、接管返回 TAKEN、已销毁临时屏报错且不抢占 CDP 锁", async () => {
    const desktopd = await startMockFilesDesktopd();
    const hob = makeHob();
    const workDir = join(hob.home, "assistants", "hob", "work");
    mkdirSync(workDir, { recursive: true });
    enableDesktop(hob, desktopd.url, desktopd.token);

    try {
      await hob.runtime.desktopScreens.refreshHealth();
      const scB = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "named",
        name: "工作屏B",
        loginIsolation: "isolated",
      });
      const ep = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
        name: "临时屏",
        loginIsolation: "shared",
      });

      const localA = join(workDir, "a.txt");
      const localB = join(workDir, "b.txt");
      writeFileSync(localA, "screen-A");
      writeFileSync(localB, "screen-B");

      // Router 会话测试（router = true）
      const routerSession = new DesktopToolSession(hob.runtime, "hob", false, undefined, true, undefined, { place: {} }, { screenId: "hob" });
      const routerTool = routerSession.filesTool({ cwd: workDir, allowedWriteRoots: [workDir], canWrite: true });

      // Worker 会话测试（router = false）
      const workerSession = new DesktopToolSession(hob.runtime, "hob", false, "任务1", false, undefined, { jobId: "t-w1", place: {} }, { screenId: "hob", ownerJobId: "t-w1" });
      const workerTool = workerSession.filesTool({ cwd: workDir, allowedWriteRoots: [workDir], canWrite: true });
      const readOnlyWorkerTool = workerSession.filesTool({ cwd: workDir, allowedWriteRoots: [workDir], canWrite: false });

      try {
        // 屏幕 A（hob）上传
        const pushA = await routerTool.execute("p1", { action: "push", local_path: "a.txt" });
        expect(pushA.isError).not.toBe(true);
        expect(pushA.content[0]!.text).toContain("inbox/a.txt");
        expect(desktopScreenUsers(hob.runtime)).toEqual({});

        // 切到屏幕 B 后上传，自动落到屏幕 B 而非屏幕 A
        await routerSession.switchScreen(scB.id);
        const pushB = await routerTool.execute("p2", { action: "push", local_path: "b.txt" });
        expect(pushB.isError).not.toBe(true);
        expect(pushB.content[0]!.text).toContain(scB.id);
        expect(existsSync(join(desktopd.dataDir, "files", scB.id, "inbox", "b.txt"))).toBe(true);
        expect(existsSync(join(desktopd.dataDir, "files", "hob", "inbox", "b.txt"))).toBe(false);

        // 切到屏幕 B 后传入屏幕 A 的绝对路径会被拒绝
        const crossPull = await routerTool.execute("x1", { action: "pull", remote_path: "/data/files/hob/inbox/a.txt" });
        expect(crossPull.isError).toBe(true);
        expect(crossPull.content[0]!.text).toContain("不允许跨屏幕访问文件");

        // Router 与 Worker pull 后续提示按角色区分
        const routerPull = await routerTool.execute("r1", { action: "pull", remote_path: "inbox/b.txt" });
        expect(routerPull.isError).not.toBe(true);
        expect(routerPull.content[0]!.text).toContain("read");
        expect(routerPull.content[0]!.text).toContain("send_file");

        const workerPull = await workerTool.execute("w1", { action: "pull", remote_path: "inbox/a.txt" });
        expect(workerPull.isError).not.toBe(true);
        expect(workerPull.content[0]!.text).toContain("read");
        expect(workerPull.content[0]!.text).toContain("report");

        // abilities.write === false 仅拦 pull，允许 list
        const blockedPull = await readOnlyWorkerTool.execute("ro1", { action: "pull", remote_path: "inbox/a.txt" });
        expect(blockedPull.isError).toBe(true);
        expect(blockedPull.content[0]!.text).toContain("写入本地文件");
        const allowedList = await readOnlyWorkerTool.execute("ro2", { action: "list" });
        expect(allowedList.isError).not.toBe(true);

        // 用户接管屏幕 B 时返回统一 TAKEN，屏幕 A 不受影响
        const clientId = "11111111-1111-4111-8111-111111111111";
        hob.runtime.desktopControl.connected(clientId, scB.id);
        hob.runtime.desktopControl.take(clientId, scB.id);
        const takenRes = await routerTool.execute("t1", { action: "list" });
        expect(takenRes.isError).toBe(true);
        expect(takenRes.content[0]!.text).toContain("用户正在操作云桌面");
        const screenAStillOk = await workerTool.execute("t2", { action: "list" });
        expect(screenAStillOk.isError).not.toBe(true);
        hob.runtime.desktopControl.release(clientId, scB.id);
        hob.runtime.desktopControl.disconnected(clientId, scB.id);

        // 切到临时屏并销毁后报错
        await routerSession.switchScreen(ep.id);
        await hob.runtime.desktopScreens.deleteScreen(ep.id);
        const destroyedRes = await routerTool.execute("d1", { action: "list" });
        expect(destroyedRes.isError).toBe(true);
        expect(destroyedRes.content[0]!.text).toContain("屏幕不存在或已销毁");

        // 全程不拉起 X/Chrome，不占 CDP 锁
        expect(desktopScreenUsers(hob.runtime)).toEqual({});
        expect(desktopd.requests.some((r) => r.pathname.endsWith("/start"))).toBe(false);
      } finally {
        await routerSession.dispose();
        await workerSession.dispose();
      }
    } finally {
      await desktopd.close();
      hob.close();
    }
  });

  it("旧版 desktopd（缺 screen-files 能力）诚实提示升级镜像；.crdownload/.part/.tmp 默认提醒未完成并支持 allow_incomplete", async () => {
    const legacyDesktopd = await startMockFilesDesktopd({
      capabilities: [...MULTI_SCREEN_CAPABILITIES], // 缺 "screen-files"
    });
    const modernDesktopd = await startMockFilesDesktopd();
    const hob = makeHob();
    const workDir = join(hob.home, "assistants", "hob", "work");
    mkdirSync(workDir, { recursive: true });

    try {
      // 1. 旧版镜像
      enableDesktop(hob, legacyDesktopd.url, legacyDesktopd.token);
      await expect(listScreenFiles(hob.runtime, "hob")).rejects.toMatchObject({
        status: 409,
        code: "desktop_upgrade_required",
        message: UPGRADE_DESKTOP_FILES_ERROR,
      });

      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);
      const legacyHttp = await app.request("/api/desktop/screens/hob/files", { headers: { cookie } });
      expect(legacyHttp.status).toBe(409);
      expect(await legacyHttp.json()).toMatchObject({ error: UPGRADE_DESKTOP_FILES_ERROR });

      // 2. 新版镜像 + 未完成下载文件提醒
      enableDesktop(hob, modernDesktopd.url, modernDesktopd.token);
      hob.runtime.desktopScreens.resetHealth();
      const dlDir = join(modernDesktopd.dataDir, "files", "hob", "downloads");
      mkdirSync(dlDir, { recursive: true });
      writeFileSync(join(dlDir, "archive.zip.crdownload"), "half-downloaded");
      writeFileSync(join(dlDir, "movie.part"), "partial-part");
      writeFileSync(join(dlDir, "sheet.tmp"), "partial-tmp");

      const listed = await listScreenFiles(hob.runtime, "hob", { dir: "downloads" });
      expect(listed.entries.every((e) => e.incomplete === true)).toBe(true);

      for (const name of ["archive.zip.crdownload", "movie.part", "sheet.tmp"]) {
        await expect(pullFileFromScreen(
          hob.runtime,
          "hob",
          `downloads/${name}`,
          undefined,
          { cwd: workDir, allowedWriteRoots: [workDir] },
        )).rejects.toMatchObject({ status: 409, code: "incomplete_download" });
      }

      // allow_incomplete: true 显式允许拉取
      const forced = await pullFileFromScreen(
        hob.runtime,
        "hob",
        "downloads/archive.zip.crdownload",
        undefined,
        { cwd: workDir, allowedWriteRoots: [workDir], allowIncomplete: true },
      );
      expect(readFileSync(forced.localPath, "utf8")).toBe("half-downloaded");
    } finally {
      await legacyDesktopd.close();
      await modernDesktopd.close();
      hob.close();
    }
  });

  it("Router（单聊/群主/群成员）、Worker 与 scriptToolList 均正确挂载 desktop_files，且 transcript 与 router-activity 活动标签一致", async () => {
    const desktopd = await startMockFilesDesktopd();
    const hob = makeHob();
    enableDesktop(hob, desktopd.url, desktopd.token);

    try {
      // 创建一个非主助手并拉进群，核对群主与普通群成员都能用 desktop_files
      const memberId = "writer";
      hob.runtime.store.saveAssistant({
        id: memberId,
        name: "写手",
        role: "写作",
        primary: false,
        createdAt: new Date().toISOString(),
      });
      const group = hob.runtime.groups.create({
        name: "协作群",
        purpose: "协作",
        ownerId: "hob",
        members: ["hob", memberId],
      });

      const opened: Array<{ file: string; names: string[]; bashSpawnHook: (arg: { command: string; cwd: string; env: NodeJS.ProcessEnv }) => { env: NodeJS.ProcessEnv } }> = [];
      const origOpen = hob.runtime.pi.open.bind(hob.runtime.pi);
      vi.spyOn(hob.runtime.pi, "open").mockImplementation(async (options) => {
        const result = await origOpen(options);
        opened.push({
          file: options.file,
          names: result.session.getActiveToolNames(),
          bashSpawnHook: options.bashSpawnHook as never,
        });
        return result;
      });

      await hob.runtime.router.ensure("hob");
      await hob.runtime.router.ensure("hob", { groupId: group.id });
      await hob.runtime.router.ensure(memberId, { groupId: group.id });
      hob.faux.setResponses([call("report", { outcome: "done", result: "完成" }), text("完成")]);
      await hob.runtime.jobs.start("hob", { title: "文件任务", instruction: "检查桌面文件" });
      await hob.runtime.jobs.waitIdle();

      const routerSingle = opened.find((item) => item.file.endsWith("/assistants/hob/router.jsonl"))!;
      const routerGroupOwner = opened.find((item) => item.file.includes(`/groups/${group.id}/`) && item.file.endsWith("hob.jsonl"))!;
      const routerGroupMember = opened.find((item) => item.file.includes(`/groups/${group.id}/`) && item.file.endsWith(`${memberId}.jsonl`))!;
      const worker = opened.find((item) => item.file.endsWith("worker.jsonl"))!;

      expect(routerSingle.names).toContain("desktop_files");
      expect(routerGroupOwner.names).toContain("desktop_files");
      expect(routerGroupMember.names).toContain("desktop_files");
      expect(worker.names).toContain("desktop_files");

      // 云桌面未启用时，Router 与 Worker 均不注册 desktop_files
      const hobOff = makeHob();
      try {
        const offOpened: Array<{ file: string; names: string[] }> = [];
        const origOffOpen = hobOff.runtime.pi.open.bind(hobOff.runtime.pi);
        vi.spyOn(hobOff.runtime.pi, "open").mockImplementation(async (options) => {
          const result = await origOffOpen(options);
          offOpened.push({ file: options.file, names: result.session.getActiveToolNames() });
          return result;
        });
        await hobOff.runtime.router.ensure("hob");
        hobOff.faux.setResponses([call("report", { outcome: "done", result: "完成" }), text("完成")]);
        await hobOff.runtime.jobs.start("hob", { title: "无桌面任务", instruction: "测试" });
        await hobOff.runtime.jobs.waitIdle();
        expect(offOpened.every((item) => !item.names.includes("desktop_files"))).toBe(true);
      } finally {
        hobOff.close();
      }

      // scriptToolList 放行 desktop_files，且在 node 脚本里能实际调到
      const session = new DesktopToolSession(hob.runtime, "hob", false, undefined, true);
      const workDir = join(hob.home, "assistants", "hob", "work");
      mkdirSync(workDir, { recursive: true });
      const fileTool = session.filesTool({ cwd: workDir, allowedWriteRoots: [workDir] });
      expect(scriptToolList([fileTool], false).map((t) => t.name)).toEqual(["desktop_files"]);

      await hob.runtime.scriptTools.start();
      const cred = hob.runtime.scriptTools.issue({ tools: async () => scriptToolList([fileTool], false) });
      try {
        const scriptEnv = hob.runtime.scriptTools.environment({ ...process.env }, cred.token);
        const { stdout } = await execFileAsync(
          process.execPath,
          ["--input-type=module", "-e", "console.log(await tools.desktop_files({ action: 'list' }))"],
          { env: scriptEnv },
        );
        expect(stdout).toContain("当前目录为空");
      } finally {
        cred.revoke();
        await session.dispose();
      }

      // transcript 与 router-activity 标签核对（中英文）
      expect(toolTitle("desktop_files", { action: "list" })).toBe("桌面 · 列出文件");
      expect(toolTitle("desktop_files", { action: "push", local_path: "/tmp/work/report.pdf" })).toBe("桌面 · 上传 report.pdf");
      expect(toolTitle("desktop_files", { action: "pull", remote_path: "/data/files/hob/downloads/data.csv" })).toBe("桌面 · 拉取 data.csv");
      expect(toolTitle("desktop_files", { action: "delete", remote_path: "inbox/old.txt" })).toBe("桌面 · 删除文件");
      expect(activityLabel("desktop_files", { action: "list" })).toBe("桌面 · 列出文件");
      expect(activityLabel("desktop_files", { action: "push", local_path: "a/b.png" })).toBe("桌面 · 上传 b.png");
      expect(activityLabel("desktop_files", { action: "pull", remote_path: "downloads/c.pdf" })).toBe("桌面 · 拉取 c.pdf");
      expect(activityLabel("desktop_files", { action: "delete", remote_path: "inbox/d.txt" })).toBe("桌面 · 删除文件");

      setLocale("en");
      expect(toolTitle("desktop_files", { action: "list" })).toBe("Desktop · List files");
      expect(toolTitle("desktop_files", { action: "push", local_path: "report.pdf" })).toBe("Desktop · Upload report.pdf");
      expect(toolTitle("desktop_files", { action: "pull", remote_path: "downloads/data.csv" })).toBe("Desktop · Pull data.csv");
      expect(toolTitle("desktop_files", { action: "delete", remote_path: "inbox/old.txt" })).toBe("Desktop · Delete file");
    } finally {
      await desktopd.close();
      hob.close();
    }
  });

  it("HTTP 代理端点鉴权、Origin 校验、屏幕校验、multipart/raw 流式上传、413/507 透传、列目录、删除与强制 attachment + nosniff 下载", async () => {
    const smallLimitDesktopd = await startMockFilesDesktopd({
      limits: { maxFileBytes: 64 * 1024, maxScreenFilesBytes: 128 * 1024 },
    });
    const hob = makeHob();
    enableDesktop(hob, smallLimitDesktopd.url, smallLimitDesktopd.token);

    try {
      const app = createApp(hob.runtime, { home: hob.home });

      // 1. 未登录一律 401
      expect((await app.request("/api/desktop/screens/hob/files")).status).toBe(401);
      expect((await app.request("/api/desktop/screens/hob/files/upload?filename=a.txt", { method: "POST", body: "hi" })).status).toBe(401);
      expect((await app.request("/api/desktop/screens/hob/files/download?path=inbox/a.txt")).status).toBe(401);
      expect((await app.request("/api/desktop/screens/hob/files?path=inbox/a.txt", { method: "DELETE" })).status).toBe(401);

      const cookie = await signIn(app);

      // 2. 写接口跨站 Origin 校验 → 403
      const csrfUpload = await app.request("/api/desktop/screens/hob/files/upload?filename=a.txt", {
        method: "POST",
        headers: { cookie, host: "localhost:3000", origin: "https://evil.example" },
        body: "hi",
      });
      expect(csrfUpload.status).toBe(403);
      const csrfDelete = await app.request("/api/desktop/screens/hob/files?path=inbox/a.txt", {
        method: "DELETE",
        headers: { cookie, host: "localhost:3000", origin: "https://evil.example" },
      });
      expect(csrfDelete.status).toBe(403);

      // 3. 非法屏幕 ID → 400；不存在的屏幕 → 404
      expect((await app.request("/api/desktop/screens/BAD_ID/files", { headers: { cookie } })).status).toBe(400);
      expect((await app.request("/api/desktop/screens/nonexistent/files", { headers: { cookie } })).status).toBe(404);

      // 4. 无需接管即可上传（multipart/form-data 单/多文件）
      expect(hob.runtime.desktopControl.state("", "hob").taken).toBe(false);
      const form = new FormData();
      form.append("file", new File(["<html><script>alert(1)</script></html>"], "report.html", { type: "text/html" }));
      form.append("file", new File(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(2)</script></svg>'], "icon.svg", { type: "image/svg+xml" }));
      const multiRes = await app.request("/api/desktop/screens/hob/files/upload", {
        method: "POST",
        headers: { cookie },
        body: form,
      });
      expect(multiRes.status).toBe(201);
      const multiJson = await multiRes.json() as { files: Array<{ path: string; name: string }> };
      expect(multiJson.files.map((f) => f.path)).toEqual(["inbox/report.html", "inbox/icon.svg"]);

      // 5. Raw body + X-File-Name（含 UTF-8 编码与路径穿越名清理）
      const rawBuf = Buffer.from("raw-upload-body-内容", "utf8");
      const rawRes = await app.request("/api/desktop/screens/hob/files/upload", {
        method: "POST",
        headers: {
          cookie,
          "content-type": "application/octet-stream",
          "x-file-name": encodeURIComponent("../../季度汇总.txt"),
        },
        body: rawBuf,
      });
      expect(rawRes.status).toBe(201);
      const rawJson = await rawRes.json() as { path: string; desktopPath: string; size: number; sha256: string };
      expect(rawJson.path).toBe("inbox/季度汇总.txt");
      expect(rawJson.size).toBe(rawBuf.length);
      expect(rawJson.sha256).toBe(sha256(rawBuf));

      // 6. 列目录
      const listRes = await app.request("/api/desktop/screens/hob/files?dir=inbox", { headers: { cookie } });
      expect(listRes.status).toBe(200);
      const listJson = await listRes.json() as { entries: Array<{ name: string }> };
      expect(listJson.entries.map((e) => e.name)).toEqual(expect.arrayContaining(["report.html", "icon.svg", "季度汇总.txt"]));

      // 7. 下载 .html 与 .svg 强制 Content-Disposition: attachment + X-Content-Type-Options: nosniff
      for (const name of ["report.html", "icon.svg"]) {
        const dlRes = await app.request(`/api/desktop/screens/hob/files/download?path=${encodeURIComponent(`inbox/${name}`)}`, {
          headers: { cookie },
        });
        expect(dlRes.status).toBe(200);
        expect(dlRes.headers.get("content-disposition")).toMatch(new RegExp(`^attachment; filename="${name.replace(".", "\\.")}"; filename\\*=UTF-8''`));
        expect(dlRes.headers.get("x-content-type-options")).toBe("nosniff");
        expect(dlRes.headers.get("cache-control")).toBe("private, no-store");
        expect(await dlRes.text()).toContain("<script>");
      }

      // 即使上游 desktopd 返回 inline 且不带 nosniff，Hob 代理依然强制 attachment + nosniff
      const inlineMockDesktopd = await startMockFilesDesktopd({
        onDownload: (_req, res) => {
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "content-disposition": "inline",
          });
          res.end("<h1>inline-attempt</h1>");
          return true;
        },
      });
      try {
        enableDesktop(hob, inlineMockDesktopd.url, inlineMockDesktopd.token);
        hob.runtime.desktopScreens.resetHealth();
        const safeRes = await app.request("/api/desktop/screens/hob/files/download?path=inbox/evil.html", {
          headers: { cookie },
        });
        expect(safeRes.status).toBe(200);
        expect(safeRes.headers.get("content-disposition")).toBe('attachment; filename="evil.html"; filename*=UTF-8\'\'evil.html');
        expect(safeRes.headers.get("x-content-type-options")).toBe("nosniff");
      } finally {
        await inlineMockDesktopd.close();
      }

      // 切回小配额 desktopd 测试 413 与 507 透传以及 DELETE
      enableDesktop(hob, smallLimitDesktopd.url, smallLimitDesktopd.token);
      hob.runtime.desktopScreens.resetHealth();

      // 单文件超过 64 KiB → 413（带 Content-Length 与无 Content-Length 流式分块两种场景）
      const tooLargeRes = await app.request("/api/desktop/screens/hob/files/upload?filename=big.bin", {
        method: "POST",
        headers: { cookie, "content-type": "application/octet-stream" },
        body: randomBytes(70 * 1024),
      });
      expect(tooLargeRes.status).toBe(413);

      const chunkedTooLarge = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < 6; i++) controller.enqueue(randomBytes(16 * 1024));
          controller.close();
        },
      });
      const chunkedReq = new Request("http://localhost/api/desktop/screens/hob/files/upload?filename=chunked-big.bin", {
        method: "POST",
        headers: { cookie, "content-type": "application/octet-stream" },
        body: chunkedTooLarge,
        duplex: "half",
      } as RequestInit);
      const chunkedRes = await app.request(chunkedReq);
      expect(chunkedRes.status).toBe(413);

      // 缺少文件名的原始上传 → 400
      const noNameRes = await app.request("/api/desktop/screens/hob/files/upload", {
        method: "POST",
        headers: { cookie, "content-type": "application/octet-stream" },
        body: "abc",
      });
      expect(noNameRes.status).toBe(400);

      // 累计超过 128 KiB 屏幕总配额 → 507 透传
      const ok1 = await app.request("/api/desktop/screens/hob/files/upload?filename=p1.bin", {
        method: "POST",
        headers: { cookie, "content-type": "application/octet-stream" },
        body: randomBytes(55 * 1024),
      });
      expect(ok1.status).toBe(201);
      const ok2 = await app.request("/api/desktop/screens/hob/files/upload?filename=p2.bin", {
        method: "POST",
        headers: { cookie, "content-type": "application/octet-stream" },
        body: randomBytes(55 * 1024),
      });
      expect(ok2.status).toBe(201);
      const fullRes = await app.request("/api/desktop/screens/hob/files/upload?filename=p3.bin", {
        method: "POST",
        headers: { cookie, "content-type": "application/octet-stream" },
        body: randomBytes(30 * 1024),
      });
      expect(fullRes.status).toBe(507);

      // DELETE 代理
      const delRes = await app.request("/api/desktop/screens/hob/files?path=inbox/p1.bin", {
        method: "DELETE",
        headers: { cookie },
      });
      expect(delRes.status).toBe(200);
      expect(await delRes.json()).toEqual({ deleted: true });

      const delProtected = await app.request("/api/desktop/screens/hob/files?path=inbox", {
        method: "DELETE",
        headers: { cookie },
      });
      expect(delProtected.status).toBe(400);
    } finally {
      await smallLimitDesktopd.close();
      hob.close();
    }
  });
});
