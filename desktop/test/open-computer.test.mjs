import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { ensureSystemPackageDirs, sha256File, writeManifest } from "../desktopd/packages.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, "../desktopd/server.mjs");
const ENTRYPOINT_PATH = path.resolve(__dirname, "../entrypoint.sh");
const WS_MODULE_URL = import.meta.resolve("ws");

function cleanProxyEnv(base = process.env) {
  const env = { ...base };
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"]) {
    delete env[key];
  }
  return env;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function dockTokenFor(masterToken, id) {
  return crypto.createHmac("sha256", Buffer.from(masterToken, "utf8")).update(`dock:${id}`).digest("hex");
}

function writeExecutable(file, content) {
  fs.writeFileSync(file, content, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
}

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 40, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`等待超时：${label}${lastErr ? ` (${lastErr.message})` : ""}`);
}

function createMockBinDir(rootDir, dataDir, {
  sudoOk = true,
  aptDelayMs = 0,
  installedFile = path.join(dataDir, "mock-dpkg-installed.json"),
  envDumpDir = path.join(dataDir, "env-dumps"),
  dbusStateFile = path.join(dataDir, "mock-dbus-state.json"),
} = {}) {
  const binDir = path.join(rootDir, "mock-bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(envDumpDir, { recursive: true });
  if (!fs.existsSync(installedFile)) fs.writeFileSync(installedFile, JSON.stringify(["bash"]));

  // 不绑定固定 5901 端口，避免与并行执行的 multi-screen.test.mjs 冲突
  writeExecutable(
    path.join(binDir, "Xtigervnc"),
    `#!/usr/bin/env node
const t = setInterval(() => {}, 60000);
process.on("SIGTERM", () => { clearInterval(t); process.exit(0); });
process.on("SIGINT", () => { clearInterval(t); process.exit(0); });
`,
  );

  // Mock dbus-daemon：在 --address=unix:path=... 处创建真实 Unix socket 并记录生命周期
  writeExecutable(
    path.join(binDir, "dbus-daemon"),
    `#!/usr/bin/env node
import fs from "node:fs";
import net from "node:net";
const stateFile = ${JSON.stringify(dbusStateFile)};
const addrArg = process.argv.slice(2).find((a) => a.startsWith("--address=")) || "";
const sockPath = addrArg.replace(/^--address=unix:path=/, "");
function record(event) {
  let list = [];
  try { list = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch {}
  list.push({ event, pid: process.pid, sockPath, screen: process.env.DESKTOP_SCREEN || null });
  fs.writeFileSync(stateFile, JSON.stringify(list, null, 2));
}
try { fs.rmSync(sockPath, { force: true }); } catch {}
const srv = net.createServer(() => {});
srv.listen(sockPath, () => record("start"));
const stop = () => {
  record("stop");
  srv.close(() => {
    try { fs.rmSync(sockPath, { force: true }); } catch {}
    process.exit(0);
  });
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
`,
  );

  for (const daemon of ["openbox", "tint2"]) {
    writeExecutable(
      path.join(binDir, daemon),
      `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const dumpDir = ${JSON.stringify(envDumpDir)};
const screen = process.env.DESKTOP_SCREEN || "unknown";
fs.writeFileSync(path.join(dumpDir, ${JSON.stringify(daemon)} + "-" + screen + ".json"), JSON.stringify(process.env, null, 2));
const t = setInterval(() => {}, 60000);
process.on("SIGTERM", () => { clearInterval(t); process.exit(0); });
process.on("SIGINT", () => { clearInterval(t); process.exit(0); });
`,
    );
  }

  writeExecutable(path.join(binDir, "hsetroot"), "#!/bin/sh\nexit 0\n");
  writeExecutable(
    path.join(binDir, "localedef"),
    `#!/bin/sh
if [ "$1" = "--list-archive" ]; then
  printf 'zh_CN.utf8\\nen_US.utf8\\n'
fi
exit 0
`,
  );
  writeExecutable(
    path.join(binDir, "xdotool"),
    `#!/bin/sh
if [ "$1" = "getdisplaygeometry" ]; then
  echo "1280 800"
fi
exit 0
`,
  );
  writeExecutable(path.join(binDir, "xprop"), "#!/bin/sh\nexit 0\n");

  writeExecutable(
    path.join(binDir, "chromium"),
    `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { WebSocketServer } from ${JSON.stringify(WS_MODULE_URL)};
const dumpDir = ${JSON.stringify(envDumpDir)};
const args = process.argv.slice(2);
const userDirArg = args.find((a) => a.startsWith("--user-data-dir="));
const userDir = userDirArg ? userDirArg.slice("--user-data-dir=".length) : "";
const screen = process.env.DESKTOP_SCREEN || path.basename(userDir);
fs.writeFileSync(path.join(dumpDir, "chromium-" + screen + ".json"), JSON.stringify(process.env, null, 2));
const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/devtools/browser/mock" });
wss.on("listening", () => {
  const { port } = wss.address();
  fs.writeFileSync(path.join(userDir, "DevToolsActivePort"), port + "\\n/devtools/browser/mock\\n");
});
wss.on("connection", (ws) => {
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.method === "Storage.getCookies") ws.send(JSON.stringify({ id: msg.id, result: { cookies: [] } }));
    else if (msg.method === "Browser.close") {
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
      wss.close(() => process.exit(0));
    } else ws.send(JSON.stringify({ id: msg.id, result: {} }));
  });
});
process.on("SIGTERM", () => wss.close(() => process.exit(0)));
process.on("SIGINT", () => wss.close(() => process.exit(0)));
`,
  );

  writeExecutable(
    path.join(binDir, "sudo"),
    sudoOk
      ? `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
let i = 0;
while (i < args.length && args[i].startsWith("-")) i++;
const cmd = args[i];
const rest = args.slice(i + 1);
if (!cmd || cmd === "true") process.exit(0);
const res = spawnSync(cmd, rest, { stdio: "inherit", env: process.env });
process.exit(res.status ?? 1);
`
      : `#!/bin/sh
echo "sudo: a password is required" >&2
exit 1
`,
  );

  writeExecutable(
    path.join(binDir, "dpkg-query"),
    `#!/usr/bin/env node
import fs from "node:fs";
const list = JSON.parse(fs.readFileSync(${JSON.stringify(installedFile)}, "utf8"));
for (const pkg of list) process.stdout.write(pkg + "\\tii \\n");
`,
  );

  writeExecutable(
    path.join(binDir, "apt-get"),
    `#!/usr/bin/env node
import fs from "node:fs";
const installedFile = ${JSON.stringify(installedFile)};
const delayMs = ${Number(aptDelayMs)};
const args = process.argv.slice(2);
if (delayMs > 0 && args.includes("install")) {
  await new Promise((r) => setTimeout(r, delayMs));
}
if (args.includes("install")) {
  const sep = args.indexOf("--");
  const targets = sep >= 0 ? args.slice(sep + 1) : [];
  const list = new Set(JSON.parse(fs.readFileSync(installedFile, "utf8")));
  for (const t of targets) {
    if (t.endsWith(".deb")) {
      const base = t.split("/").pop().split("_")[0];
      list.add(base);
    } else {
      list.add(t);
    }
  }
  fs.writeFileSync(installedFile, JSON.stringify([...list]));
}
if (args.includes("remove")) {
  const sep = args.indexOf("--");
  const targets = sep >= 0 ? args.slice(sep + 1) : [];
  const list = new Set(JSON.parse(fs.readFileSync(installedFile, "utf8")));
  for (const t of targets) list.delete(t);
  fs.writeFileSync(installedFile, JSON.stringify([...list]));
}
process.exit(0);
`,
  );

  return { binDir, installedFile, envDumpDir, dbusStateFile };
}

async function startDesktopd({ dataDir, binDir, token = "master-secret-token", extraEnv = {} }) {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}`;
  let stderr = "";
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: {
      ...cleanProxyEnv(),
      PATH: `${binDir}:${process.env.PATH}`,
      DESKTOP_DATA: dataDir,
      DESKTOP_PORT: String(port),
      DESKTOP_TOKEN: token,
      DESKTOP_TOKEN_EXPORT: "/tmp/do-not-leak-export",
      DESKTOP_ALLOW_SUDO: "1",
      DESKTOP_BROWSER: "chromium",
      DESKTOP_LANG: "zh-CN",
      HOB_SECRET_KEY: "do-not-leak-hob-secret",
      HOB_DESKTOP_TOKEN: "do-not-leak-hob-desktop-token",
      TZ: "UTC",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (d) => { stderr += d.toString(); });

  let exitedError = null;
  child.once("exit", (code, sig) => {
    exitedError = new Error(`desktopd 提前退出 code=${code} sig=${sig}: ${stderr}`);
  });

  await waitFor(async () => {
    if (exitedError) return true;
    const res = await fetch(`${baseUrl}/api/health`, { headers: { Authorization: `Bearer ${token}` } });
    return res.status === 200;
  }, { timeoutMs: 8000, label: "desktopd /api/health" });
  if (exitedError) throw exitedError;

  async function req(method, route, { body, authToken = token } = {}) {
    const headers = {};
    if (authToken !== null) headers.Authorization = `Bearer ${authToken}`;
    let payload;
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${route}`, { method, headers, body: payload });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    return { status: res.status, text, json };
  }

  async function stop() {
    if (child.exitCode !== null) return;
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      const t = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} resolve(); }, 5000);
      child.once("exit", () => { clearTimeout(t); resolve(); });
    });
  }

  return { port, baseUrl, wsUrl, token, child, req, stop, getStderr: () => stderr };
}

test("/api/health 暴露 sudoAvailable、packagesRestore 与 system-packages；/api/packages* 严格拒绝 dockToken", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-p2b1-api-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const pkgDir = ensureSystemPackageDirs(dataDir);
  const debFile = path.join(pkgDir, "debs", "local-tool_1.0_all.deb");
  fs.writeFileSync(debFile, "local-tool-deb-data");
  writeManifest(dataDir, {
    version: 1,
    apt: ["jq"],
    debs: [{
      package: "local-tool",
      version: "1.0",
      file: "debs/local-tool_1.0_all.deb",
      sha256: sha256File(debFile),
      addedAt: "2026-12-13T00:00:00.000Z",
    }],
    aptSources: [],
    untrackedDebs: [],
    updatedAt: "2026-12-13T00:00:00.000Z",
  });

  // 故意设置 aptDelayMs=700 验证启动补装绝不阻塞 6080 端口就绪
  const { binDir, installedFile } = createMockBinDir(root, dataDir, { sudoOk: true, aptDelayMs: 700 });
  const t0 = Date.now();
  const srv = await startDesktopd({ dataDir, binDir });
  const readyMs = Date.now() - t0;
  t.after(async () => {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 启动即刻就绪，不被 2x700ms 补装卡住
  assert.ok(readyMs < 1200, `期望非阻塞就绪，实际耗时 ${readyMs}ms`);

  const events = [];
  const ws = new WebSocket(`${srv.wsUrl}/api/events`, { headers: { Authorization: `Bearer ${srv.token}` } });
  ws.on("message", (m) => events.push(JSON.parse(m.toString())));
  t.after(() => ws.close());

  const health0 = await srv.req("GET", "/api/health");
  assert.equal(health0.status, 200);
  assert.equal(health0.json.sudoAvailable, true);
  assert.ok(health0.json.capabilities.includes("system-packages"));
  assert.ok(health0.json.capabilities.includes("screen-files"));
  assert.equal(typeof health0.json.limits?.maxFileBytes, "number");
  assert.equal(typeof health0.json.limits?.maxScreenFilesBytes, "number");
  assert.ok(["idle", "running", "done"].includes(health0.json.packagesRestore.status));

  // 等待后台补装完成
  await waitFor(async () => {
    const res = await srv.req("GET", "/api/packages");
    return res.json?.restoreState?.status === "done";
  }, { timeoutMs: 6000, label: "boot packages restore done" });

  const pkgRes = await srv.req("GET", "/api/packages");
  assert.equal(pkgRes.status, 200);
  assert.equal(pkgRes.json.sudoAvailable, true);
  assert.deepEqual(pkgRes.json.manifest.apt, ["jq"]);
  assert.deepEqual(pkgRes.json.restoreState.installed.sort(), ["jq", "local-tool"]);

  // dockToken 绝不允许访问任何 /api/packages* 接口
  const dockTok = dockTokenFor(srv.token, "main");
  assert.equal((await srv.req("GET", "/api/packages", { authToken: dockTok })).status, 401);
  assert.equal((await srv.req("POST", "/api/packages/restore", { authToken: dockTok })).status, 401);
  assert.equal((await srv.req("DELETE", "/api/packages/jq", { authToken: dockTok })).status, 401);
  assert.equal((await srv.req("GET", "/api/packages", { authToken: null })).status, 401);

  // 非法包名与路径穿越返回 400
  assert.equal((await srv.req("DELETE", "/api/packages/..%2Ftoken")).status, 400);
  assert.equal((await srv.req("DELETE", "/api/packages/-flag")).status, 400);

  // DELETE 移除本地 .deb 归档记录与文件，并支持 ?uninstall=1 卸载
  const delDeb = await srv.req("DELETE", "/api/packages/local-tool?uninstall=1");
  assert.equal(delDeb.status, 200);
  assert.equal(delDeb.json.removed, true);
  assert.equal(delDeb.json.uninstalled, true);
  assert.equal(fs.existsSync(debFile), false);
  assert.equal(JSON.parse(fs.readFileSync(installedFile, "utf8")).includes("local-tool"), false);

  // 手动触发 restore（?wait=1 同步返回最终态，异步返回 202）
  const asyncRestore = await srv.req("POST", "/api/packages/restore");
  assert.equal(asyncRestore.status, 202);
  const waitRestore = await srv.req("POST", "/api/packages/restore?wait=1");
  assert.equal(waitRestore.status, 200);
  assert.equal(waitRestore.json.restoreState.status, "done");
});

test("sudo 不可用时 /api/health 报告 sudoAvailable=false，且补装与 uninstall 返回明确错误", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-p2b1-nosudo-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  writeManifest(dataDir, {
    version: 1,
    apt: ["jq"],
    debs: [],
    aptSources: [],
    untrackedDebs: [],
    updatedAt: "2026-12-13T00:00:00.000Z",
  });
  const { binDir } = createMockBinDir(root, dataDir, { sudoOk: false });
  const srv = await startDesktopd({ dataDir, binDir });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  await waitFor(async () => {
    const h = await srv.req("GET", "/api/health");
    return h.json?.packagesRestore?.status === "failed";
  }, { timeoutMs: 5000, label: "no-sudo restore failed" });

  const health = await srv.req("GET", "/api/health");
  assert.equal(health.json.sudoAvailable, false);
  assert.match(health.json.packagesRestore.error, /sudo/);

  const uninst = await srv.req("DELETE", "/api/packages/jq?uninstall=1");
  assert.equal(uninst.status, 403);
  assert.equal(uninst.json.error.code, "sudo_unavailable");

  // 仅从清单移除（不带 uninstall）仍成功
  const rmOnly = await srv.req("DELETE", "/api/packages/jq");
  assert.equal(rmOnly.status, 200);
  assert.equal(rmOnly.json.removed, true);
  assert.equal(rmOnly.json.uninstalled, false);
});

test("真实子进程环境脱敏与每屏独立 dbus-daemon 生命周期", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-p2b1-env-dbus-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const { binDir, envDumpDir, dbusStateFile } = createMockBinDir(root, dataDir, { sudoOk: true });
  const srv = await startDesktopd({ dataDir, binDir });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  assert.equal((await srv.req("POST", "/api/screens/scr-a/browser/start")).status, 200);
  assert.equal((await srv.req("POST", "/api/screens/scr-b/start")).status, 200);

  await waitFor(
    () =>
      fs.existsSync(path.join(envDumpDir, "openbox-scr-a.json")) &&
      fs.existsSync(path.join(envDumpDir, "tint2-scr-a.json")) &&
      fs.existsSync(path.join(envDumpDir, "chromium-scr-a.json")) &&
      fs.existsSync(path.join(envDumpDir, "openbox-scr-b.json")),
    { timeoutMs: 5000, label: "env dump files" },
  );

  const openboxA = JSON.parse(fs.readFileSync(path.join(envDumpDir, "openbox-scr-a.json"), "utf8"));
  const chromeA = JSON.parse(fs.readFileSync(path.join(envDumpDir, "chromium-scr-a.json"), "utf8"));
  const tint2A = JSON.parse(fs.readFileSync(path.join(envDumpDir, "tint2-scr-a.json"), "utf8"));
  const openboxB = JSON.parse(fs.readFileSync(path.join(envDumpDir, "openbox-scr-b.json"), "utf8"));

  const expectedFilesA = path.join(dataDir, "files", "scr-a");
  const expectedFilesB = path.join(dataDir, "files", "scr-b");

  // openbox 与 chromium 严禁含 DESKTOP_TOKEN / DESKTOP_DOCK_TOKEN / HOB_*，且正常注入 DESKTOP_FILES_DIR
  for (const [label, env] of [["openbox", openboxA], ["chromium", chromeA]]) {
    assert.equal(Object.hasOwn(env, "DESKTOP_TOKEN"), false, `${label} 不得含 DESKTOP_TOKEN`);
    assert.equal(Object.hasOwn(env, "DESKTOP_TOKEN_EXPORT"), false, `${label} 不得含 DESKTOP_TOKEN_EXPORT`);
    assert.equal(Object.hasOwn(env, "DESKTOP_DOCK_TOKEN"), false, `${label} 不得含 DESKTOP_DOCK_TOKEN`);
    assert.equal(Object.hasOwn(env, "DESKTOP_PORT"), false, `${label} 不得含 DESKTOP_PORT`);
    assert.equal(Object.hasOwn(env, "DESKTOP_ALLOW_SUDO"), false, `${label} 不得含 DESKTOP_ALLOW_SUDO`);
    assert.equal(Object.hasOwn(env, "HOB_SECRET_KEY"), false, `${label} 不得含 HOB_SECRET_KEY`);
    assert.equal(Object.hasOwn(env, "HOB_DESKTOP_TOKEN"), false, `${label} 不得含 HOB_DESKTOP_TOKEN`);
    assert.equal(env.DESKTOP_SCREEN, "scr-a");
    assert.equal(env.DESKTOP_FILES_DIR, expectedFilesA);
    assert.equal(env.APPIMAGE_EXTRACT_AND_RUN, "1");
    assert.equal(env.npm_config_prefix, path.join(dataDir, "home", ".local"));
    assert.match(env.DBUS_SESSION_BUS_ADDRESS, /^unix:path=.*dbus-scr-a\.sock$/);
  }

  // tint2 仅含本屏 DESKTOP_DOCK_TOKEN 与 DESKTOP_FILES_DIR，仍绝不含总令牌和 HOB_*
  assert.equal(tint2A.DESKTOP_DOCK_TOKEN, dockTokenFor(srv.token, "scr-a"));
  assert.equal(tint2A.DESKTOP_FILES_DIR, expectedFilesA);
  assert.equal(tint2A.DESKTOP_PORT, String(srv.port));
  assert.equal(Object.hasOwn(tint2A, "DESKTOP_TOKEN"), false);
  assert.equal(Object.hasOwn(tint2A, "HOB_SECRET_KEY"), false);
  assert.equal(tint2A.DBUS_SESSION_BUS_ADDRESS, openboxA.DBUS_SESSION_BUS_ADDRESS);
  assert.equal(openboxB.DESKTOP_FILES_DIR, expectedFilesB);

  // 两块屏幕有各自独立的 D-Bus session socket
  assert.match(openboxB.DBUS_SESSION_BUS_ADDRESS, /^unix:path=.*dbus-scr-b\.sock$/);
  assert.notEqual(openboxA.DBUS_SESSION_BUS_ADDRESS, openboxB.DBUS_SESSION_BUS_ADDRESS);

  const sockA = openboxA.DBUS_SESSION_BUS_ADDRESS.replace(/^unix:path=/, "");
  const sockB = openboxB.DBUS_SESSION_BUS_ADDRESS.replace(/^unix:path=/, "");
  assert.equal(fs.existsSync(sockA), true);
  assert.equal(fs.existsSync(sockB), true);

  // 停掉 scr-a：其 dbus-daemon 停止且 socket 清理；scr-b 不受影响
  assert.equal((await srv.req("POST", "/api/screens/scr-a/stop")).status, 200);
  await waitFor(() => !fs.existsSync(sockA), { timeoutMs: 4000, label: "scr-a dbus socket removed" });
  const dbusLog = JSON.parse(fs.readFileSync(dbusStateFile, "utf8"));
  assert.ok(dbusLog.some((e) => e.event === "stop" && e.sockPath === sockA));
  assert.equal(fs.existsSync(sockB), true);
});

test("entrypoint.sh 非 root 启动透传兼容与非法 DESKTOP_ALLOW_SUDO 报错", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-p2b1-entry-"));
  const runtimeDir = path.join(root, "rt");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const runEntry = (env, args) =>
    new Promise((resolve) => {
      const p = spawn("/bin/sh", [ENTRYPOINT_PATH, ...args], {
        env: { ...cleanProxyEnv(), DESKTOP_RUNTIME_DIR: runtimeDir, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      p.stdout.on("data", (d) => { out += d.toString(); });
      p.stderr.on("data", (d) => { err += d.toString(); });
      p.once("exit", (code) => resolve({ code, out, err }));
    });

  const ok = await runEntry({ DESKTOP_ALLOW_SUDO: "0" }, ["/bin/sh", "-c", 'printf "%s" "$XDG_RUNTIME_DIR"']);
  assert.equal(ok.code, 0, ok.err);
  assert.equal(ok.out, runtimeDir);
  assert.equal(fs.statSync(runtimeDir).mode & 0o777, 0o700);

  const bad = await runEntry({ DESKTOP_ALLOW_SUDO: "invalid" }, ["true"]);
  assert.notEqual(bad.code, 0);
  assert.match(bad.err, /DESKTOP_ALLOW_SUDO/);
});

test("entrypoint.sh 符号链接防提权：root 与非 root 阶段绝不跟随符号链接修改目标权限或属主", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-p2b1-symlink-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const victimDir = path.join(root, "victim-dir");
  const victimFile = path.join(root, "victim-file");
  fs.mkdirSync(victimDir, { mode: 0o755 });
  fs.chmodSync(victimDir, 0o755);
  fs.writeFileSync(victimFile, "protected-content", { mode: 0o644 });
  fs.chmodSync(victimFile, 0o644);

  // 1. 模拟 root 阶段启动（DESKTOP_ALLOW_SUDO=0）：拦截 token、子目录、父目录 home、system-packages 内符号链接与 RUNTIME_DIR 符号链接
  const mockBin = path.join(root, "mock-root-bin");
  fs.mkdirSync(mockBin, { recursive: true });
  const opsLog = path.join(root, "root-ops.jsonl");

  writeExecutable(path.join(mockBin, "id"), "#!/bin/sh\necho 0\n");
  writeExecutable(
    path.join(mockBin, "rm"),
    `#!/bin/sh
for a in "$@"; do
  if [ "$a" = "/etc/sudoers.d/hob" ]; then exit 0; fi
done
exec /bin/rm "$@"
`,
  );
  writeExecutable(
    path.join(mockBin, "chown"),
    `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(opsLog)}, JSON.stringify({ cmd: "chown", args }) + "\\n");
process.exit(0);
`,
  );
  writeExecutable(
    path.join(mockBin, "chmod"),
    `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(opsLog)}, JSON.stringify({ cmd: "chmod", args }) + "\\n");
const rootDir = ${JSON.stringify(root)};
const targets = args.slice(1);
if (targets.every((p) => p.startsWith(rootDir + "/") || p === rootDir)) {
  const r = spawnSync("/bin/chmod", args, { stdio: "inherit" });
  process.exit(r.status ?? 1);
}
process.exit(0);
`,
  );
  writeExecutable(
    path.join(mockBin, "setpriv"),
    `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(opsLog)}, JSON.stringify({ cmd: "setpriv", args }) + "\\n");
const sep = args.indexOf("--");
const cmd = args.slice(sep + 1);
const r = spawnSync(cmd[0], cmd.slice(1), { stdio: "inherit", env: process.env });
process.exit(r.status ?? 0);
`,
  );

  const dataAttack = path.join(root, "data-attack");
  const rtAttack = path.join(root, "rt-attack");
  fs.mkdirSync(path.join(dataAttack, "system-packages", "debs"), { recursive: true });
  // 植入多处恶意符号链接：token、screen-meta、files、父目录 home、system-packages 内文件、RUNTIME_DIR
  fs.symlinkSync(victimFile, path.join(dataAttack, "token"));
  fs.symlinkSync(victimDir, path.join(dataAttack, "screen-meta"));
  fs.symlinkSync(victimDir, path.join(dataAttack, "files"));
  fs.symlinkSync(victimDir, path.join(dataAttack, "home"));
  fs.symlinkSync(victimFile, path.join(dataAttack, "system-packages", "debs", "evil.deb"));
  fs.symlinkSync(victimDir, rtAttack);

  const runRootSim = (env) =>
    new Promise((resolve) => {
      const p = spawn("/bin/sh", [ENTRYPOINT_PATH, "/bin/sh", "-c", "echo RAN_OK"], {
        env: { ...cleanProxyEnv(), PATH: `${mockBin}:${process.env.PATH}`, DESKTOP_ALLOW_SUDO: "0", ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      p.stdout.on("data", (d) => { out += d.toString(); });
      p.stderr.on("data", (d) => { err += d.toString(); });
      p.once("exit", (code) => resolve({ code, out, err }));
    });

  const attackRes = await runRootSim({ DESKTOP_DATA: dataAttack, DESKTOP_RUNTIME_DIR: rtAttack });
  assert.equal(attackRes.code, 0, attackRes.err);
  assert.equal(attackRes.out.trim(), "RAN_OK");
  assert.match(attackRes.err, /符号链接/);

  // 受害者文件与目录的权限、内容与目录结构必须纹丝不动
  assert.equal(fs.statSync(victimFile).mode & 0o777, 0o644);
  assert.equal(fs.statSync(victimDir).mode & 0o777, 0o755);
  assert.equal(fs.existsSync(path.join(victimDir, ".local")), false, "绝不能透过 home 符号链接在受害目录建子目录");

  // rtAttack 已被安全替换为真实目录（0700），而不是跟随原符号链接
  assert.equal(fs.lstatSync(rtAttack).isSymbolicLink(), false);
  assert.equal(fs.lstatSync(rtAttack).isDirectory(), true);
  assert.equal(fs.statSync(rtAttack).mode & 0o777, 0o700);

  const ops = fs.readFileSync(opsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const chownOps = ops.filter((o) => o.cmd === "chown");
  const chmodOps = ops.filter((o) => o.cmd === "chmod");
  const setprivOp = ops.find((o) => o.cmd === "setpriv");

  assert.ok(chownOps.length > 0);
  // 所有 chown 必须带 -h（非递归）或 -hRP（递归），且绝不能对 dataAttack 整盘递归，也不能触碰任何符号链接路径
  for (const op of chownOps) {
    assert.ok(
      op.args[0] === "-h" || op.args[0] === "-hRP",
      `chown 必须使用 -h 或 -hRP，实际：${JSON.stringify(op.args)}`,
    );
    if (op.args[0] === "-hRP") {
      assert.notEqual(op.args[2], dataAttack, "禁止对 /data 全盘执行 chown -R");
    }
    for (const target of op.args.slice(2)) {
      assert.notEqual(target, path.join(dataAttack, "token"));
      assert.notEqual(target, path.join(dataAttack, "screen-meta"));
      assert.notEqual(target, path.join(dataAttack, "files"));
      assert.notEqual(target, path.join(dataAttack, "home"));
      assert.equal(target.includes(victimFile), false);
      assert.equal(target.includes(victimDir), false);
    }
  }
  for (const op of chmodOps) {
    for (const target of op.args.slice(1)) {
      assert.notEqual(target, path.join(dataAttack, "token"));
      assert.notEqual(target, path.join(dataAttack, "screen-meta"));
      assert.notEqual(target, path.join(dataAttack, "files"));
      assert.equal(target.includes(victimFile), false);
      assert.equal(target.includes(victimDir), false);
    }
  }
  assert.ok(setprivOp?.args.includes("--no-new-privs"), "DESKTOP_ALLOW_SUDO=0 必须传 --no-new-privs");

  // 2. 正常目录（无符号链接）：应安全创建 /data/files (0700)、/data/screen-meta (0700) 并收紧真实 token 为 0600
  const dataClean = path.join(root, "data-clean");
  const rtClean = path.join(root, "rt-clean");
  fs.mkdirSync(dataClean, { recursive: true });
  fs.writeFileSync(path.join(dataClean, "token"), "abc\n", { mode: 0o644 });
  fs.chmodSync(path.join(dataClean, "token"), 0o644);

  const cleanRes = await runRootSim({ DESKTOP_DATA: dataClean, DESKTOP_RUNTIME_DIR: rtClean });
  assert.equal(cleanRes.code, 0, cleanRes.err);
  assert.equal(fs.statSync(path.join(dataClean, "files")).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(dataClean, "screen-meta")).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(dataClean, "token")).mode & 0o777, 0o600);
  assert.equal(fs.statSync(rtClean).mode & 0o777, 0o700);

  // 3. 非 root 模式遇到符号链接 RUNTIME_DIR 也移除重建，不跟随 chmod 修改受害目录
  const rtNonRoot = path.join(root, "rt-nonroot");
  fs.symlinkSync(victimDir, rtNonRoot);
  const nonRootCode = await new Promise((resolve) => {
    const p = spawn("/bin/sh", [ENTRYPOINT_PATH, "true"], {
      env: { ...cleanProxyEnv(), DESKTOP_RUNTIME_DIR: rtNonRoot },
      stdio: "ignore",
    });
    p.once("exit", resolve);
  });
  assert.equal(nonRootCode, 0);
  assert.equal(fs.statSync(victimDir).mode & 0o777, 0o755);
  assert.equal(fs.lstatSync(rtNonRoot).isSymbolicLink(), false);
  assert.equal(fs.statSync(rtNonRoot).mode & 0o777, 0o700);
});
