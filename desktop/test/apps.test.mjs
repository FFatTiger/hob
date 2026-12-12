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
import { DesktopAppManager } from "../desktopd/apps.mjs";
import { ensureSystemPackageDirs, writeManifest } from "../desktopd/packages.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, "../desktopd/server.mjs");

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

async function waitFor(fn, { timeoutMs = 10_000, intervalMs = 40, label = "condition" } = {}) {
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

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

function createMockBinDir(rootDir, dataDir, { aptDelayMs = 0, aptLogFile = path.join(dataDir, "mock-apt-log.json") } = {}) {
  const binDir = path.join(rootDir, "mock-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const installedFile = path.join(dataDir, "mock-dpkg-installed.json");
  if (!fs.existsSync(installedFile)) fs.writeFileSync(installedFile, JSON.stringify(["bash"]));

  // 不绑定固定 5901 端口，避免与并行测试冲突
  writeExecutable(
    path.join(binDir, "Xtigervnc"),
    `#!/usr/bin/env node
const t = setInterval(() => {}, 60000);
process.on("SIGTERM", () => { clearInterval(t); process.exit(0); });
process.on("SIGINT", () => { clearInterval(t); process.exit(0); });
`,
  );

  writeExecutable(
    path.join(binDir, "dbus-daemon"),
    `#!/usr/bin/env node
import fs from "node:fs";
import net from "node:net";
const addrArg = process.argv.slice(2).find((a) => a.startsWith("--address=")) || "";
const sockPath = addrArg.replace(/^--address=unix:path=/, "");
try { fs.rmSync(sockPath, { force: true }); } catch {}
const srv = net.createServer(() => {});
srv.listen(sockPath);
const stop = () => srv.close(() => { try { fs.rmSync(sockPath, { force: true }); } catch {} process.exit(0); });
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
`,
  );

  for (const daemon of ["openbox", "tint2"]) {
    writeExecutable(
      path.join(binDir, daemon),
      `#!/usr/bin/env node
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
    path.join(binDir, "dpkg-query"),
    `#!/usr/bin/env node
import fs from "node:fs";
let installed = [];
try { installed = JSON.parse(fs.readFileSync(${JSON.stringify(installedFile)}, "utf8")); } catch {}
for (const pkg of installed) process.stdout.write(pkg + "\\tinstall ok installed\\n");
`,
  );

  writeExecutable(
    path.join(binDir, "apt-get"),
    `#!/usr/bin/env node
import fs from "node:fs";
const delayMs = ${JSON.stringify(aptDelayMs)};
const logFile = ${JSON.stringify(aptLogFile)};
const installedFile = ${JSON.stringify(installedFile)};
const args = process.argv.slice(2);
function logEvent(ev) {
  let list = [];
  try { list = JSON.parse(fs.readFileSync(logFile, "utf8")); } catch {}
  list.push({ ev, args, at: Date.now() });
  fs.writeFileSync(logFile, JSON.stringify(list, null, 2));
}
if (args.includes("install")) {
  logEvent("apt-install-start");
  setTimeout(() => {
    let installed = [];
    try { installed = JSON.parse(fs.readFileSync(installedFile, "utf8")); } catch {}
    for (const a of args) {
      if (!a.startsWith("-") && a !== "install" && !installed.includes(a)) installed.push(a);
    }
    fs.writeFileSync(installedFile, JSON.stringify(installed));
    logEvent("apt-install-done");
    process.exit(0);
  }, delayMs);
} else {
  process.exit(0);
}
`,
  );

  writeExecutable(
    path.join(binDir, "sudo"),
    `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
const rest = args[0] === "-n" ? args.slice(1) : args;
if (rest[0] === "true") process.exit(0);
if (rest.length === 0) process.exit(0);
const res = spawnSync(rest[0], rest.slice(1), { stdio: "inherit", env: process.env });
process.exit(res.status ?? 1);
`,
  );

  return binDir;
}

async function startDesktopd({ rootDir, dataDir, binDir, token = "master-apps-secret-token", extraEnv = {} }) {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const assetsDir = path.join(rootDir, "assets");
  fs.mkdirSync(path.join(assetsDir, "dock"), { recursive: true });
  fs.writeFileSync(path.join(assetsDir, "wallpaper.png"), "");
  fs.writeFileSync(path.join(assetsDir, "dock", "tint2rc"), "");

  let logs = "";
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: {
      ...cleanProxyEnv(),
      PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}`,
      DESKTOP_PORT: String(port),
      DESKTOP_DATA: dataDir,
      DESKTOP_ASSETS: assetsDir,
      DESKTOP_TOKEN: token,
      DESKTOP_LANG: "zh-CN",
      DESKTOP_RESOLUTION: "1280x800",
      DESKTOP_RUNTIME_DIR: path.join(rootDir, "runtime"),
      HOB_INTERNAL_LEAK: "must-never-leak",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (d) => { logs += d.toString("utf8"); });
  child.stderr.on("data", (d) => { logs += d.toString("utf8"); });

  async function req(method, urlPath, { body, authToken = token } = {}) {
    const headers = {};
    if (authToken !== null) headers.authorization = `Bearer ${authToken}`;
    let payload;
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, { method, headers, body: payload });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    return { status: res.status, json, text };
  }

  await waitFor(
    async () => {
      if (child.exitCode !== null) throw new Error(`desktopd 提前退出 (${child.exitCode}):\n${logs}`);
      try {
        const r = await req("GET", "/api/health");
        return r.status === 200;
      } catch {
        return false;
      }
    },
    { timeoutMs: 8000, label: "desktopd health ready" },
  );

  async function stop() {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch {}
          resolve();
        }, 6000);
        child.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }

  function connectEvents() {
    const events = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    ws.on("message", (data) => {
      try { events.push(JSON.parse(data.toString("utf8"))); } catch {}
    });
    return {
      ws,
      events,
      ready: new Promise((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      }),
      close: () => new Promise((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) return resolve();
        ws.once("close", resolve);
        ws.close();
      }),
    };
  }

  return { port, baseUrl, child, req, stop, connectEvents, getLogs: () => logs };
}

test("注册/CRUD/环形日志/env 脱敏/capabilities/screen 摘要与 dockToken 全 401", async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "hob-apps-crud-"));
  const dataDir = path.join(rootDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const binDir = createMockBinDir(rootDir, dataDir);
  const masterToken = "master-token-apps-crud";
  const srv = await startDesktopd({ rootDir, dataDir, binDir, token: masterToken });
  const ev = srv.connectEvents();
  t.after(async () => {
    await ev.close().catch(() => {});
    await srv.stop();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });
  await ev.ready;

  // 1. capabilities 包含 desktop-apps
  const health0 = await srv.req("GET", "/api/health");
  assert.equal(health0.status, 200);
  assert.ok(health0.json.capabilities.includes("desktop-apps"));

  // 2. 拒绝非法 env（DESKTOP_TOKEN / HOB_* / PATH）
  for (const badEnv of [{ DESKTOP_TOKEN: "x" }, { HOB_FOO: "1" }, { PATH: "/tmp" }]) {
    const r = await srv.req("POST", "/api/desktop-apps", {
      body: { name: "BadEnv", screenId: "s1", command: "sleep 30", env: badEnv },
    });
    assert.equal(r.status, 400);
    assert.equal(r.json.error.code, "invalid_env");
  }

  // 3. 注册并启动 4 个应用在同一屏，验证 managedAppNames 最多 3 个、日志环形缓冲与 env 脱敏
  const envOut = path.join(dataDir, "app-env.json");
  const create1 = await srv.req("POST", "/api/desktop-apps", {
    body: {
      id: "demo-writer",
      name: "文档编辑",
      screenId: "s1",
      command: `node -e 'const fs=require("fs"); fs.writeFileSync(${JSON.stringify(envOut)}, JSON.stringify(process.env)); for(let i=1;i<=520;i++) console.log("line-"+i); setTimeout(()=>console.error("err-marker"), 80); setInterval(()=>{},60000);'`,
      env: { CUSTOM_APP_VAR: "hello-world" },
    },
  });
  assert.equal(create1.status, 201);
  assert.equal(create1.json.created, true);
  assert.equal(create1.json.app.id, "demo-writer");
  assert.equal(create1.json.app.status, "running");
  assert.ok(Number.isInteger(create1.json.app.pid));

  // 验证注册表持久化为 0o600 且 version === 1
  const regFile = path.join(dataDir, "desktop-apps.json");
  assert.equal(fs.statSync(regFile).mode & 0o777, 0o600);
  const reg = JSON.parse(fs.readFileSync(regFile, "utf8"));
  assert.equal(reg.version, 1);
  assert.equal(reg.apps.length, 1);

  // 验证子进程环境无内部令牌，但有 DISPLAY 与自定义变量
  await waitFor(() => fs.existsSync(envOut), { label: "app env dump" });
  const dumpedEnv = JSON.parse(fs.readFileSync(envOut, "utf8"));
  assert.equal(dumpedEnv.DESKTOP_TOKEN, undefined);
  assert.equal(dumpedEnv.DESKTOP_DOCK_TOKEN, undefined);
  assert.equal(dumpedEnv.HOB_INTERNAL_LEAK, undefined);
  assert.equal(dumpedEnv.CUSTOM_APP_VAR, "hello-world");
  assert.equal(dumpedEnv.DESKTOP_SCREEN, "s1");
  assert.match(dumpedEnv.DISPLAY, /^:\d+$/);

  // 验证日志：共输出 521 行（520 stdout + 1 stderr），环形缓冲截断为 500 行，GET ?lines=250 上限 200
  await waitFor(async () => {
    const r = await srv.req("GET", "/api/desktop-apps/demo-writer?lines=250");
    return r.json?.logs?.some((l) => l.text === "err-marker" && l.stream === "stderr");
  }, { label: "logs flushed" });
  const detail = await srv.req("GET", "/api/desktop-apps/demo-writer?lines=250");
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.json.app.envKeys, ["CUSTOM_APP_VAR"]);
  assert.equal(detail.json.app.env, undefined);
  assert.equal(detail.json.logs.length, 200);
  assert.equal(detail.json.logs.at(-1).stream, "stderr");
  assert.equal(detail.json.logs.at(-1).text, "err-marker");
  assert.ok(detail.json.logs.at(-1).at);

  // 再启动 3 个应用验证 managedAppNames 最多返回 3 个
  for (const idx of [2, 3, 4]) {
    const r = await srv.req("POST", "/api/desktop-apps", {
      body: { id: `bg-${idx}`, name: `常驻${idx}`, screenId: "s1", command: "sleep 60" },
    });
    assert.equal(r.status, 201);
  }
  const health1 = await srv.req("GET", "/api/health");
  const s1Info = health1.json.screens.find((s) => s.id === "s1");
  assert.equal(s1Info.managedAppsRunning, 4);
  assert.equal(s1Info.managedAppsTotal, 4);
  assert.equal(s1Info.managedAppNames.length, 3);
  assert.deepEqual(s1Info.managedAppNames, ["文档编辑", "常驻2", "常驻3"]);

  // WS /api/events 也携带了屏幕常驻应用摘要
  await waitFor(
    () => ev.events.some((e) => e.type === "screens" && e.screens?.some((s) => s.id === "s1" && s.managedAppsRunning === 4)),
    { label: "ws screens event with managedAppsRunning=4" },
  );

  // 4. dockToken 对全部 /api/desktop-apps* 与 DELETE /api/screens/:id 全返回 401
  const dt = dockTokenFor(masterToken, "s1");
  for (const [m, p, b] of [
    ["GET", "/api/desktop-apps", undefined],
    ["POST", "/api/desktop-apps", { name: "x", screenId: "s1", command: "sleep 10" }],
    ["GET", "/api/desktop-apps/demo-writer", undefined],
    ["POST", "/api/desktop-apps/demo-writer/start", undefined],
    ["POST", "/api/desktop-apps/demo-writer/stop", undefined],
    ["POST", "/api/desktop-apps/demo-writer/restart", undefined],
    ["DELETE", "/api/desktop-apps/demo-writer", undefined],
    ["DELETE", "/api/screens/s1", undefined],
  ]) {
    const denied = await srv.req(m, p, { body: b, authToken: dt });
    assert.equal(denied.status, 401, `dockToken should get 401 for ${m} ${p}`);
  }

  // 5. 按 id 更新配置并重启 + stop + start + restart + remove
  const oldPid = detail.json.app.pid;
  const updated = await srv.req("POST", "/api/desktop-apps", {
    body: { id: "demo-writer", name: "文档编辑v2", command: "sleep 60" },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.created, false);
  assert.equal(updated.json.app.name, "文档编辑v2");
  assert.notEqual(updated.json.app.pid, oldPid);

  const stopped = await srv.req("POST", "/api/desktop-apps/demo-writer/stop");
  assert.equal(stopped.status, 200);
  assert.equal(stopped.json.app.status, "stopped");
  assert.equal(stopped.json.app.desiredState, "stopped");

  const restarted = await srv.req("POST", "/api/desktop-apps/demo-writer/restart");
  assert.equal(restarted.status, 200);
  assert.equal(restarted.json.app.status, "running");

  const removed = await srv.req("DELETE", "/api/desktop-apps/demo-writer");
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.json, { deleted: true, id: "demo-writer" });
  assert.equal((await srv.req("GET", "/api/desktop-apps/demo-writer")).status, 404);

  // 按 screenId 过滤列表
  const listS1 = await srv.req("GET", "/api/desktop-apps?screenId=s1");
  assert.equal(listS1.status, 200);
  assert.equal(listS1.json.apps.length, 3);
  const listEmpty = await srv.req("GET", "/api/desktop-apps?screenId=s-other");
  assert.equal(listEmpty.status, 200);
  assert.equal(listEmpty.json.apps.length, 0);
});

test("崩溃退避与 4 次熔断（failed + WS desktop-app-failed）与 restartPolicy 语义", async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "hob-apps-crash-"));
  const dataDir = path.join(rootDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const binDir = createMockBinDir(rootDir, dataDir);
  const srv = await startDesktopd({
    rootDir,
    dataDir,
    binDir,
    extraEnv: {
      DESKTOP_APP_RESTART_DELAYS_MS: "40,80,120",
      DESKTOP_APP_RESTART_WINDOW_MS: "60000",
    },
  });
  const ev = srv.connectEvents();
  t.after(async () => {
    await ev.close().catch(() => {});
    await srv.stop();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });
  await ev.ready;

  const counterFile = path.join(dataDir, "crash-count.txt");
  const created = await srv.req("POST", "/api/desktop-apps", {
    body: {
      id: "crasher",
      name: "会崩溃的程序",
      screenId: "s-crash",
      restartPolicy: "on-failure",
      command: `node -e 'const fs=require("fs"); const f=${JSON.stringify(counterFile)}; const n=(fs.existsSync(f)?Number(fs.readFileSync(f,"utf8")):0)+1; fs.writeFileSync(f,String(n)); console.error("crash-run-"+n); process.exit(42);'`,
    },
  });
  assert.equal(created.status, 201);

  // 等待 4 次退出触发熔断（初次 1 次 + 3 次退避重启）
  const failedDetail = await waitFor(async () => {
    const r = await srv.req("GET", "/api/desktop-apps/crasher?lines=50");
    return r.json?.app?.status === "failed" ? r.json : null;
  }, { timeoutMs: 8000, label: "app enters failed state" });

  assert.equal(failedDetail.app.restartCount, 3);
  assert.equal(failedDetail.app.lastExitCode, 42);
  assert.ok(failedDetail.app.lastError && failedDetail.app.lastError.includes("4 次"));
  assert.equal(Number(fs.readFileSync(counterFile, "utf8")), 4);

  // 确认 WS 推送了 desktop-app-failed 事件
  const failedEvent = await waitFor(
    () => ev.events.find((e) => e.type === "desktop-app-failed" && e.app?.id === "crasher"),
    { timeoutMs: 4000, label: "desktop-app-failed ws event" },
  );
  assert.equal(failedEvent.app.name, "会崩溃的程序");
  assert.equal(failedEvent.app.screenId, "s-crash");
  assert.equal(failedEvent.app.lastExitCode, 42);
  assert.ok(failedEvent.app.tail.includes("crash-run-4"));

  // 等待一段时间确认不会继续重启
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(Number(fs.readFileSync(counterFile, "utf8")), 4);

  // on-failure 退出码 0 直接 stopped，不重启
  const cleanFile = path.join(dataDir, "clean-count.txt");
  const cleanRes = await srv.req("POST", "/api/desktop-apps", {
    body: {
      id: "clean-exit",
      name: "正常退出程序",
      screenId: "s-crash",
      restartPolicy: "on-failure",
      command: `node -e 'const fs=require("fs"); const f=${JSON.stringify(cleanFile)}; const n=(fs.existsSync(f)?Number(fs.readFileSync(f,"utf8")):0)+1; fs.writeFileSync(f,String(n)); process.exit(0);'`,
    },
  });
  assert.equal(cleanRes.status, 201);
  const cleanDetail = await waitFor(async () => {
    const r = await srv.req("GET", "/api/desktop-apps/clean-exit");
    return r.json?.app?.status === "stopped" ? r.json.app : null;
  }, { timeoutMs: 4000, label: "clean exit stopped" });
  assert.equal(cleanDetail.restartCount, 0);
  assert.equal(cleanDetail.lastExitCode, 0);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(Number(fs.readFileSync(cleanFile, "utf8")), 1);
});

test("常驻应用阻止短 DESKTOP_IDLE_MINUTES 空闲回收（含 restarting 退避态）", async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "hob-apps-idle-"));
  const dataDir = path.join(rootDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const binDir = createMockBinDir(rootDir, dataDir);
  const srv = await startDesktopd({
    rootDir,
    dataDir,
    binDir,
    extraEnv: {
      DESKTOP_IDLE_MINUTES: "0.01", // 600ms
      DESKTOP_APP_RESTART_DELAYS_MS: "2000,2000,2000",
    },
  });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  // 启动空闲屏 s-idle（无常驻应用）和保活屏 s-keep（有常驻应用）与退避屏 s-backoff
  assert.equal((await srv.req("POST", "/api/screens/s-idle/start", { body: {} })).status, 200);
  assert.equal((await srv.req("POST", "/api/desktop-apps", {
    body: { id: "keep-alive", name: "常驻守卫", screenId: "s-keep", command: "sleep 60" },
  })).status, 201);
  assert.equal((await srv.req("POST", "/api/desktop-apps", {
    body: { id: "backoff-guard", name: "退避守卫", screenId: "s-backoff", command: "exit 1", restartPolicy: "on-failure" },
  })).status, 201);

  // 等待退避屏进入 restarting 状态，且空闲屏被回收
  await waitFor(async () => {
    const app = (await srv.req("GET", "/api/desktop-apps/backoff-guard")).json?.app;
    return app?.status === "restarting";
  }, { timeoutMs: 4000, label: "backoff app in restarting" });

  await waitFor(async () => {
    const health = (await srv.req("GET", "/api/health")).json;
    const idleScreen = health.screens.find((s) => s.id === "s-idle");
    return !idleScreen || idleScreen.running === false;
  }, { timeoutMs: 5000, label: "s-idle reclaimed" });

  // 再多等 900ms（超过 IDLE_MS），s-keep 与 s-backoff 仍应保持运行
  await new Promise((r) => setTimeout(r, 900));
  const healthMid = (await srv.req("GET", "/api/health")).json;
  assert.equal(healthMid.screens.find((s) => s.id === "s-keep")?.running, true);
  assert.equal(healthMid.screens.find((s) => s.id === "s-backoff")?.running, true);

  // 停掉 s-keep 的常驻应用后，s-keep 应按空闲超时被正常回收
  assert.equal((await srv.req("POST", "/api/desktop-apps/keep-alive/stop")).status, 200);
  await waitFor(async () => {
    const health = (await srv.req("GET", "/api/health")).json;
    const keepScreen = health.screens.find((s) => s.id === "s-keep");
    return !keepScreen || keepScreen.running === false;
  }, { timeoutMs: 5000, label: "s-keep reclaimed after app stop" });
});

test("ephemeral 临时屏拒绑 autostart: true，允许 autostart: false + never 一次性运行", async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "hob-apps-eph-"));
  const dataDir = path.join(rootDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const binDir = createMockBinDir(rootDir, dataDir);
  const srv = await startDesktopd({ rootDir, dataDir, binDir });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  assert.equal((await srv.req("POST", "/api/screens/ep-job1/start", { body: { ephemeral: true } })).status, 200);

  // 默认 autostart: true 被拒
  const rejectedDefault = await srv.req("POST", "/api/desktop-apps", {
    body: { name: "BadAuto", screenId: "ep-job1", command: "sleep 30" },
  });
  assert.equal(rejectedDefault.status, 400);
  assert.equal(rejectedDefault.json.error.code, "ephemeral_screen_not_allowed");

  // 显式 autostart: true 被拒
  const rejectedExplicit = await srv.req("POST", "/api/desktop-apps", {
    body: { name: "BadAuto2", screenId: "ep-job1", command: "sleep 30", autostart: true },
  });
  assert.equal(rejectedExplicit.status, 400);
  assert.equal(rejectedExplicit.json.error.code, "ephemeral_screen_not_allowed");

  // 临时屏同样禁止自动重启（autostart: false + on-failure / always）
  for (const policy of ["on-failure", "always"]) {
    const rejectedRestart = await srv.req("POST", "/api/desktop-apps", {
      body: { name: `BadRestart-${policy}`, screenId: "ep-job1", command: "sleep 30", autostart: false, restartPolicy: policy },
    });
    assert.equal(rejectedRestart.status, 400);
    assert.equal(rejectedRestart.json.error.code, "ephemeral_screen_not_allowed");
  }

  // autostart: false + restartPolicy: "never" 允许在临时屏运行
  const allowed = await srv.req("POST", "/api/desktop-apps", {
    body: {
      id: "oneshot-gui",
      name: "一次性修图",
      screenId: "ep-job1",
      command: "sleep 60",
      autostart: false,
      restartPolicy: "never",
    },
  });
  assert.equal(allowed.status, 201);
  assert.equal(allowed.json.app.status, "running");
  assert.equal(allowed.json.app.autostart, false);
  assert.equal(allowed.json.app.restartPolicy, "never");
});

test("DELETE / stop 屏无 ?force=1 报 409，带 ?force=1 级联停清，SIGTERM->SIGKILL 进程组兜底", async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "hob-apps-guard-"));
  const dataDir = path.join(rootDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const binDir = createMockBinDir(rootDir, dataDir);
  const srv = await startDesktopd({
    rootDir,
    dataDir,
    binDir,
    extraEnv: { DESKTOP_APP_STOP_GRACE_MS: "250" },
  });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  // 在 s-guard 启一个忽略 SIGTERM 的进程，验证 SIGKILL 兜底与防误删
  const r1 = await srv.req("POST", "/api/desktop-apps", {
    body: {
      id: "stubborn-app",
      name: "顽固桌面程序",
      screenId: "s-guard",
      command: "trap '' TERM; sleep 60",
    },
  });
  assert.equal(r1.status, 201);
  const stubbornPid = r1.json.app.pid;
  assert.ok(isPidAlive(stubbornPid));

  // stopScreen 无 force 报 409 screen_has_managed_apps
  const stopDenied = await srv.req("POST", "/api/screens/s-guard/stop", { body: {} });
  assert.equal(stopDenied.status, 409);
  assert.equal(stopDenied.json.error.code, "screen_has_managed_apps");

  // DELETE 屏无 force 报 409 screen_has_managed_apps
  const delDenied = await srv.req("DELETE", "/api/screens/s-guard");
  assert.equal(delDenied.status, 409);
  assert.equal(delDenied.json.error.code, "screen_has_managed_apps");
  assert.ok(isPidAlive(stubbornPid));

  // DELETE 屏带 ?force=1 级联停掉进程并从注册表清除
  const delForce = await srv.req("DELETE", "/api/screens/s-guard?force=1");
  assert.equal(delForce.status, 200);
  assert.deepEqual(delForce.json, { deleted: true });
  assert.equal(isPidAlive(stubbornPid), false);
  assert.equal((await srv.req("GET", "/api/desktop-apps/stubborn-app")).status, 404);
  const regAfterDel = JSON.parse(fs.readFileSync(path.join(dataDir, "desktop-apps.json"), "utf8"));
  assert.equal(regAfterDel.apps.length, 0);

  // stopScreen 带 ?force=1 停掉应用和屏幕，但保留注册表项
  const r2 = await srv.req("POST", "/api/desktop-apps", {
    body: { id: "keep-reg", name: "仅停屏不卸载", screenId: "s-stopforce", command: "sleep 60" },
  });
  assert.equal(r2.status, 201);
  const stopForce = await srv.req("POST", "/api/screens/s-stopforce/stop?force=1", { body: {} });
  assert.equal(stopForce.status, 200);
  const afterStopForce = await srv.req("GET", "/api/desktop-apps/keep-reg");
  assert.equal(afterStopForce.status, 200);
  assert.equal(afterStopForce.json.app.status, "stopped");
  assert.equal(afterStopForce.json.app.desiredState, "stopped");
});

test("容器重启优雅关机保留 desiredState，等待包补装完成后按 createdAt 拉起，跳过已删临时屏并处理 MAX_SCREENS", async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "hob-apps-boot-"));
  const dataDir = path.join(rootDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const aptLogFile = path.join(dataDir, "mock-apt-log.json");
  const binDir = createMockBinDir(rootDir, dataDir, { aptDelayMs: 300, aptLogFile });

  // 第一次启动：注册 3 个应用
  const srv1 = await startDesktopd({
    rootDir,
    dataDir,
    binDir,
    extraEnv: { DESKTOP_AUTO_RESTORE_PACKAGES: "0" },
  });
  t.after(async () => {
    await srv1.stop().catch(() => {});
  });

  const bootMarker = path.join(dataDir, "boot-started.json");
  const rAuto = await srv1.req("POST", "/api/desktop-apps", {
    body: {
      id: "auto-one",
      name: "开机自启1",
      screenId: "s1",
      autostart: true,
      command: `node -e 'const fs=require("fs"); fs.writeFileSync(${JSON.stringify(bootMarker)}, JSON.stringify({ at: Date.now() })); setInterval(()=>{},60000);'`,
    },
  });
  assert.equal(rAuto.status, 201);
  await waitFor(() => fs.existsSync(bootMarker), { label: "first boot marker" });

  const rNoAuto = await srv1.req("POST", "/api/desktop-apps", {
    body: { id: "no-auto", name: "不自启", screenId: "s1", autostart: false, command: "sleep 60" },
  });
  assert.equal(rNoAuto.status, 201);

  const rStopped = await srv1.req("POST", "/api/desktop-apps", {
    body: { id: "was-stopped", name: "已手停", screenId: "s1", autostart: true, command: "sleep 60" },
  });
  assert.equal(rStopped.status, 201);
  assert.equal((await srv1.req("POST", "/api/desktop-apps/was-stopped/stop")).status, 200);

  // 优雅关闭 srv1：不能把 auto-one 的 desiredState 改成 stopped
  await srv1.stop();
  const regPath = path.join(dataDir, "desktop-apps.json");
  const regBeforeReboot = JSON.parse(fs.readFileSync(regPath, "utf8"));
  assert.equal(regBeforeReboot.apps.find((a) => a.id === "auto-one").desiredState, "running");
  assert.equal(regBeforeReboot.apps.find((a) => a.id === "was-stopped").desiredState, "stopped");

  // 删除旧 marker，额外往注册表注入：已不存在的临时屏 ep-gone 和超出 MAX_SCREENS=1 的第二块屏 s2
  fs.rmSync(bootMarker, { force: true });
  regBeforeReboot.apps.push(
    {
      id: "ghost-ephemeral",
      name: "残留临时屏应用",
      screenId: "ep-gone",
      command: "sleep 60",
      cwd: path.join(dataDir, "home"),
      env: {},
      autostart: true,
      restartPolicy: "on-failure",
      desiredState: "running",
      createdAt: "2026-12-13T00:00:00.000Z",
      updatedAt: "2026-12-13T00:00:00.000Z",
    },
    {
      id: "overflow-s2",
      name: "满屏失败应用",
      screenId: "s2",
      command: "sleep 60",
      cwd: path.join(dataDir, "home"),
      env: {},
      autostart: true,
      restartPolicy: "on-failure",
      desiredState: "running",
      createdAt: "2099-01-01T00:00:00.000Z",
      updatedAt: "2099-01-01T00:00:00.000Z",
    },
  );
  fs.writeFileSync(regPath, JSON.stringify(regBeforeReboot, null, 2), { mode: 0o600 });

  // 预置一个需要补装的 apt 包，验证 autostart 等待 reconcileOnBoot 完成
  ensureSystemPackageDirs(dataDir);
  writeManifest(dataDir, {
    version: 1,
    updatedAt: new Date().toISOString(),
    apt: ["jq"],
    debs: [],
    untrackedDebs: [],
    aptSources: [],
  });

  // 第二次启动（MAX_SCREENS=1，开启包补装）
  const srv2 = await startDesktopd({
    rootDir,
    dataDir,
    binDir,
    extraEnv: {
      DESKTOP_MAX_SCREENS: "1",
      DESKTOP_AUTO_RESTORE_PACKAGES: "1",
    },
  });
  t.after(async () => {
    await srv2.stop();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  // 等待 auto-one 自动拉起完成且 overflow-s2 进入 failed
  await waitFor(() => fs.existsSync(bootMarker), { timeoutMs: 8000, label: "auto-one started after reboot" });
  const overflow = await waitFor(async () => {
    const r = await srv2.req("GET", "/api/desktop-apps/overflow-s2");
    return r.json?.app?.status === "failed" ? r.json.app : null;
  }, { timeoutMs: 8000, label: "overflow-s2 failed on MAX_SCREENS" });

  // 验证启动顺序：auto-one 在 apt install 完成后才启动
  const aptEvents = JSON.parse(fs.readFileSync(aptLogFile, "utf8"));
  const aptDone = aptEvents.find((e) => e.ev === "apt-install-done");
  const autoStart = JSON.parse(fs.readFileSync(bootMarker, "utf8"));
  assert.ok(aptDone, "apt install should have completed");
  assert.ok(autoStart.at >= aptDone.at - 50, `auto-one (${autoStart.at}) should start after apt done (${aptDone.at})`);

  // 验证各应用最终状态
  assert.equal((await srv2.req("GET", "/api/desktop-apps/auto-one")).json.app.status, "running");
  assert.equal((await srv2.req("GET", "/api/desktop-apps/no-auto")).json.app.status, "stopped");
  assert.equal((await srv2.req("GET", "/api/desktop-apps/was-stopped")).json.app.status, "stopped");
  assert.equal((await srv2.req("GET", "/api/desktop-apps/ghost-ephemeral")).json.app.status, "stopped");
  assert.ok(overflow.lastError && overflow.lastError.includes("上限"));

  // ghost-ephemeral 对应的已不存在临时屏不应被拉起
  const health2 = (await srv2.req("GET", "/api/health")).json;
  assert.equal(health2.screens.some((s) => s.id === "ep-gone" && s.running), false);
});

test("restartPolicy=always 退出码 0 同样退避重启并在第 4 次熔断，及 sudo kill 兜底路径", async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "hob-apps-unit-"));
  const dataDir = path.join(rootDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const failedEvents = [];
  const mgr = new DesktopAppManager({
    dataDir,
    ensureScreen: async (id) => ({ id, display: ":99" }),
    execEnvFor: (screen, extra) => ({ ...process.env, DISPLAY: screen.display, ...extra }),
    timing: { restartDelaysMs: [20, 30, 40], restartWindowMs: 60_000, maxExits: 4, stopGraceMs: 100 },
    onAppFailed: (payload) => failedEvents.push(payload),
  });
  t.after(() => mgr.shutdown());

  const countFile = path.join(dataDir, "always-count.txt");
  await mgr.registerOrUpdate({
    id: "always-zero",
    name: "总是重启测试",
    screenId: "s1",
    restartPolicy: "always",
    command: `node -e 'const fs=require("fs"); const f=${JSON.stringify(countFile)}; const n=(fs.existsSync(f)?Number(fs.readFileSync(f,"utf8")):0)+1; fs.writeFileSync(f,String(n)); process.exit(0);'`,
  });

  await waitFor(() => mgr.getApp("always-zero").app.status === "failed", { timeoutMs: 5000, label: "always-zero failed" });
  assert.equal(Number(fs.readFileSync(countFile, "utf8")), 4);
  assert.equal(mgr.getApp("always-zero").app.restartCount, 3);
  assert.equal(failedEvents.length, 1);
  assert.equal(failedEvents[0].id, "always-zero");

  // 验证 EPERM 时会触发 sudo -n kill 兜底（注入 execFileFn 模拟）
  const sudoCalls = [];
  const fakeChild = new (await import("node:events")).EventEmitter();
  fakeChild.pid = 999999;
  fakeChild.exitCode = null;
  fakeChild.signalCode = null;
  fakeChild.stdout = null;
  fakeChild.stderr = null;
  fakeChild.kill = () => {};

  const origKill = process.kill;
  process.kill = (pid, sig) => {
    if (pid === -999999) {
      const err = new Error("Operation not permitted");
      err.code = "EPERM";
      throw err;
    }
    return origKill.call(process, pid, sig);
  };
  try {
    const sudoMgr = new DesktopAppManager({
      dataDir: path.join(rootDir, "sudo-data"),
      ensureScreen: async (id) => ({ id, display: ":98" }),
      execEnvFor: () => ({}),
      isSudoAvailable: () => true,
      timing: { stopGraceMs: 40 },
      execFileFn: (cmd, args, _opts, cb) => {
        sudoCalls.push([cmd, ...args]);
        if (args.includes("-KILL")) {
          fakeChild.signalCode = "SIGKILL";
          fakeChild.emit("exit", null, "SIGKILL");
        }
        cb(null, "", "");
      },
    });
    await sudoMgr._killChildProcessGroup(fakeChild);
  } finally {
    process.kill = origKill;
  }
  assert.ok(sudoCalls.some((c) => c[0] === "sudo" && c.includes("-TERM") && c.includes("-999999")));
  assert.ok(sudoCalls.some((c) => c[0] === "sudo" && c.includes("-KILL") && c.includes("-999999")));
});

test("不同屏同名应用互不串扰，且 exec + files + desktop-apps 同屏协同与清理顺序正确", async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "hob-apps-integ-"));
  const dataDir = path.join(rootDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const binDir = createMockBinDir(rootDir, dataDir);
  const srv = await startDesktopd({
    rootDir,
    dataDir,
    binDir,
    extraEnv: { DESKTOP_APP_STOP_GRACE_MS: "250" },
  });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  // 1. capabilities 同时包含 exec、screen-files、desktop-apps 等全部能力
  const health = await srv.req("GET", "/api/health");
  assert.equal(health.status, 200);
  for (const cap of ["screen-delete", "screen-isolation", "screen-ephemeral", "screen-files", "system-packages", "exec", "desktop-apps"]) {
    assert.ok(health.json.capabilities.includes(cap), `missing capability ${cap}`);
  }

  // 2. 不同屏幕（s1、s2）注册同名应用（无显式 id），ID 自动区分且互不干扰
  const s1App = await srv.req("POST", "/api/desktop-apps", {
    body: { name: "Mail", screenId: "s1", command: "sleep 60" },
  });
  const s2App = await srv.req("POST", "/api/desktop-apps", {
    body: { name: "Mail", screenId: "s2", command: "sleep 60" },
  });
  assert.equal(s1App.status, 201);
  assert.equal(s2App.status, 201);
  assert.notEqual(s1App.json.app.id, s2App.json.app.id);
  assert.equal(s1App.json.app.screenId, "s1");
  assert.equal(s2App.json.app.screenId, "s2");

  const listS1 = await srv.req("GET", "/api/desktop-apps?screenId=s1");
  const listS2 = await srv.req("GET", "/api/desktop-apps?screenId=s2");
  assert.deepEqual(listS1.json.apps.map((a) => a.id), [s1App.json.app.id]);
  assert.deepEqual(listS2.json.apps.map((a) => a.id), [s2App.json.app.id]);

  // 3. 同屏同时可用 exec、screen-files 与 desktop-apps
  const execRes = await srv.req("POST", "/api/screens/s1/exec", {
    body: { command: "echo hello-from-exec; echo $DESKTOP_SCREEN" },
  });
  assert.equal(execRes.status, 200);
  assert.equal(execRes.json.exitCode, 0);
  assert.ok(execRes.json.stdout.includes("hello-from-exec"));
  assert.ok(execRes.json.stdout.includes("s1"));

  const filesRes = await srv.req("GET", "/api/screens/s1/files");
  assert.equal(filesRes.status, 200);
  assert.ok(Array.isArray(filesRes.json.entries));

  // 4. 在 s1 启动长耗时 exec 进程后用 DELETE ?force=1 删 s1：s1 应用与 exec 全部清理，s2 同名应用不受影响
  const pidFile = path.join(dataDir, "s1-exec-pid.txt");
  const longExecPromise = srv.req("POST", "/api/screens/s1/exec", {
    body: { command: `echo $$ > ${JSON.stringify(pidFile)}; exec sleep 60`, timeoutMs: 30_000 },
  }).catch(() => null);
  await waitFor(() => fs.existsSync(pidFile) && Number(fs.readFileSync(pidFile, "utf8").trim()) > 0, { label: "exec pid recorded" });
  const execPid = Number(fs.readFileSync(pidFile, "utf8").trim());
  const s1AppPid = s1App.json.app.pid;
  const s2AppPid = s2App.json.app.pid;

  const delS1 = await srv.req("DELETE", "/api/screens/s1?force=1");
  assert.equal(delS1.status, 200);
  await longExecPromise;
  await waitFor(() => !isPidAlive(execPid) && !isPidAlive(s1AppPid), { label: "s1 exec and app cleaned up" });

  // s2 的同名应用完全不受影响
  assert.equal(isPidAlive(s2AppPid), true);
  const s2Detail = await srv.req("GET", `/api/desktop-apps/${s2App.json.app.id}`);
  assert.equal(s2Detail.status, 200);
  assert.equal(s2Detail.json.app.status, "running");
});


