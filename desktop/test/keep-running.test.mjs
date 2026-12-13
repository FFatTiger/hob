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

function createMockBinDir(rootDir, dataDir) {
  const binDir = path.join(rootDir, "mock-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const installedFile = path.join(dataDir, "mock-dpkg-installed.json");
  if (!fs.existsSync(installedFile)) fs.writeFileSync(installedFile, JSON.stringify(["bash"]));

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

  for (const daemon of ["openbox", "tint2", "xsetroot", "feh", "xdotool", "xclip", "wmctrl"]) {
    writeExecutable(
      path.join(binDir, daemon),
      `#!/usr/bin/env node
if (${JSON.stringify(["openbox", "tint2"].includes(daemon))}) {
  const t = setInterval(() => {}, 60000);
  process.on("SIGTERM", () => { clearInterval(t); process.exit(0); });
} else {
  process.exit(0);
}
`,
    );
  }

  writeExecutable(path.join(binDir, "hsetroot"), "#!/bin/sh\nexit 0\n");
  writeExecutable(path.join(binDir, "xprop"), "#!/bin/sh\nexit 0\n");
  writeExecutable(
    path.join(binDir, "localedef"),
    `#!/bin/sh
if [ "$1" = "--list-archive" ]; then
  printf 'zh_CN.utf8\\nen_US.utf8\\nja_JP.utf8\\n'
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
  writeExecutable(
    path.join(binDir, "dpkg-query"),
    `#!/usr/bin/env node
process.exit(0);
`,
  );
  writeExecutable(
    path.join(binDir, "sudo"),
    `#!/usr/bin/env node
process.exit(0);
`,
  );
  return binDir;
}

async function startDesktopd({ rootDir, dataDir, binDir, token = "master-keep-token", extraEnv = {} }) {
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
      DESKTOP_AUTO_RESTORE_PACKAGES: "0",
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
        return (await req("GET", "/api/health")).status === 200;
      } catch {
        return false;
      }
    },
    { timeoutMs: 8000, label: "desktopd ready" },
  );

  async function stop() {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch {}
          resolve();
        }, 4000);
        child.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }

  return { port, baseUrl, wsUrl: `ws://127.0.0.1:${port}`, token, req, stop, getLogs: () => logs };
}

test("keepRunning 能力、dockToken 拒绝、临时屏拒绝、防空闲回收、关闭不立即杀进程且跨重启保持", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktop-keep-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const binDir = createMockBinDir(root, dataDir);
  // 1.5s 空闲回收阈值，便于确定性验证防空闲回收与关闭后恢复回收
  const srv = await startDesktopd({
    rootDir: root,
    dataDir,
    binDir,
    extraEnv: { DESKTOP_IDLE_MINUTES: "0.025" },
  });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1. /api/health 暴露 screen-keep-running 能力
  const health0 = await srv.req("GET", "/api/health");
  assert.equal(health0.status, 200);
  assert.ok(health0.json.capabilities.includes("screen-keep-running"));

  // 2. 订阅 /api/events 验证 WS 推送 keepRunning
  const wsEvents = [];
  const ws = new WebSocket(`${srv.wsUrl}/api/events`, {
    headers: { Authorization: `Bearer ${srv.token}` },
  });
  ws.on("message", (m) => wsEvents.push(JSON.parse(m.toString())));
  t.after(() => ws.close());
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });

  // 3. dockToken 禁止访问 PUT /keep-running
  const dt = dockTokenFor(srv.token, "s-keep");
  assert.equal(
    (await srv.req("PUT", "/api/screens/s-keep/keep-running", { authToken: dt, body: { keepRunning: true } })).status,
    401,
  );

  // 4. 临时屏拒绝开启保持运行（无论 start 还是 PUT）
  assert.equal(
    (await srv.req("POST", "/api/screens/ep-deny/start", { body: { ephemeral: true, keepRunning: true } })).status,
    409,
  );
  assert.equal((await srv.req("POST", "/api/screens/ep-deny/start", { body: { ephemeral: true } })).status, 200);
  const epPut = await srv.req("PUT", "/api/screens/ep-deny/keep-running", { body: { keepRunning: true } });
  assert.equal(epPut.status, 409);
  assert.equal(epPut.json.error.code, "ephemeral_keep_running_forbidden");

  // 5. 同刻启动普通屏 s-normal 和保活屏 s-keep：s-normal 到期被空闲回收，s-keep 保持运行
  assert.equal((await srv.req("POST", "/api/screens/s-normal/start", { body: { title: "普通屏" } })).status, 200);
  assert.equal((await srv.req("POST", "/api/screens/s-keep/start", { body: { isolated: true, title: "演示后台" } })).status, 200);
  const enableRes = await srv.req("PUT", "/api/screens/s-keep/keep-running", { body: { keepRunning: true } });
  assert.equal(enableRes.status, 200);
  assert.deepEqual(enableRes.json, { id: "s-keep", keepRunning: true });

  // 确认落盘 0600，且 PATCH /meta 改标题不会抹掉 keepRunning
  const metaFile = path.join(dataDir, "screen-meta", "s-keep.json");
  assert.equal(fs.statSync(metaFile).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(metaFile, "utf8")).keepRunning, true);
  assert.equal((await srv.req("PATCH", "/api/screens/s-keep/meta", { body: { title: "演示后台2" } })).status, 200);
  assert.equal(JSON.parse(fs.readFileSync(metaFile, "utf8")).keepRunning, true);

  await waitFor(
    () => wsEvents.some((e) => e.type === "screens" && e.screens?.some((s) => s.id === "s-keep" && s.keepRunning === true)),
    { label: "ws keepRunning=true event" },
  );

  // 等待 s-normal 被空闲回收，同时 s-keep 仍然在运行
  await waitFor(async () => {
    const h = await srv.req("GET", "/api/health");
    const normal = h.json.screens.find((s) => s.id === "s-normal");
    const keep = h.json.screens.find((s) => s.id === "s-keep");
    return normal && normal.running === false && keep && keep.running === true && keep.keepRunning === true;
  }, { timeoutMs: 8000, label: "s-normal idle reaped while s-keep stays alive" });

  // 再额外等待 1.8s（超过整个 IDLE_MS），s-keep 依旧活着
  await new Promise((r) => setTimeout(r, 1800));
  const afterExtraWait = await srv.req("GET", "/api/health");
  const keepStill = afterExtraWait.json.screens.find((s) => s.id === "s-keep");
  assert.equal(keepStill.running, true);
  assert.equal(keepStill.keepRunning, true);

  // 6. 关闭 s-keep 保持运行：不立即杀进程（500ms 内仍运行），随后经过正常空闲周期才被回收
  const disableRes = await srv.req("PUT", "/api/screens/s-keep/keep-running", { body: { keepRunning: false } });
  assert.equal(disableRes.status, 200);
  assert.deepEqual(disableRes.json, { id: "s-keep", keepRunning: false });
  await new Promise((r) => setTimeout(r, 450));
  const rightAfterDisable = await srv.req("GET", "/api/health");
  assert.equal(rightAfterDisable.json.screens.find((s) => s.id === "s-keep")?.running, true);

  await waitFor(async () => {
    const h = await srv.req("GET", "/api/health");
    return h.json.screens.find((s) => s.id === "s-keep")?.running === false;
  }, { timeoutMs: 8000, label: "s-keep reaped normally after disabling keepRunning" });

  // 休眠时修改网络与保活配置，两个入口都要保留另一侧的设置，并且不能为保存配置唤醒屏幕。
  const proxy = { protocol: "socks5", host: "proxy.example.test", port: 1080, hasAuth: true };
  const env = { proxy, timezone: "Asia/Tokyo", lang: "ja-JP" };
  const pathBase = "/api/screens/region-screen";
  assert.equal((await srv.req("PUT", `${pathBase}/keep-running`, {
    body: { keepRunning: true, isolated: true },
  })).status, 200);
  const patch = await srv.req("PATCH", `${pathBase}/meta`, { body: env });
  assert.equal(patch.status, 200, patch.json.error?.message);
  const readMeta = () => JSON.parse(fs.readFileSync(path.join(dataDir, "screen-meta", "region-screen.json"), "utf8"));
  assert.equal(readMeta().keepRunning, true);
  assert.equal((await srv.req("PUT", `${pathBase}/keep-running`, { body: { keepRunning: false } })).status, 200);
  const saved = readMeta();
  assert.equal(saved.keepRunning, false);
  assert.equal(saved.isolated, true);
  assert.deepEqual({ proxy: saved.proxy, timezone: saved.timezone, lang: saved.lang }, env);
  const afterUpdate = await srv.req("GET", "/api/health");
  assert.equal(afterUpdate.json.screens.find((s) => s.id === "region-screen")?.running, false);

  // 7. 跨 desktopd 重启保持设置（主屏未开过也可写设置，重启后保留设置但不强行自动拉起）
  const preRestart = await srv.req("PUT", "/api/screens/hob/keep-running", { body: { keepRunning: true } });
  assert.equal(preRestart.status, 200);
  assert.equal((await srv.req("PUT", "/api/screens/s-keep/keep-running", { body: { keepRunning: true } })).status, 200);
  await srv.stop();

  const srv2 = await startDesktopd({
    rootDir: root,
    dataDir,
    binDir,
    extraEnv: { DESKTOP_IDLE_MINUTES: "0.025" },
  });
  t.after(async () => {
    await srv2.stop();
  });

  const hAfterRestart = await srv2.req("GET", "/api/health");
  const hobAfter = hAfterRestart.json.screens.find((s) => s.id === "hob");
  const keepAfter = hAfterRestart.json.screens.find((s) => s.id === "s-keep");
  assert.equal(hobAfter?.keepRunning, true);
  assert.equal(hobAfter?.running, false); // 重启不冒充自动恢复任意软件
  assert.equal(keepAfter?.keepRunning, true);
  assert.equal(keepAfter?.running, false);

  // 重启后重新唤醒 s-keep（不传 keepRunning）：继承持久化设置且免受空闲回收
  assert.equal((await srv2.req("POST", "/api/screens/s-keep/start", { body: {} })).status, 200);
  await new Promise((r) => setTimeout(r, 2000));
  const hRunningAfter = await srv2.req("GET", "/api/health");
  assert.equal(hRunningAfter.json.screens.find((s) => s.id === "s-keep")?.running, true);
  assert.equal(hRunningAfter.json.screens.find((s) => s.id === "s-keep")?.keepRunning, true);

  // 手动 stop 仍按原有语义可停止，且保留 keepRunning 元数据；DELETE 彻底删除
  assert.equal((await srv2.req("POST", "/api/screens/s-keep/stop", { body: {} })).status, 200);
  const hStopped = await srv2.req("GET", "/api/health");
  assert.equal(hStopped.json.screens.find((s) => s.id === "s-keep")?.running, false);
  assert.equal(hStopped.json.screens.find((s) => s.id === "s-keep")?.keepRunning, true);

  assert.equal((await srv2.req("DELETE", "/api/screens/s-keep")).status, 200);
  assert.equal(fs.existsSync(metaFile), false);
});

test("keepRunning 与 proxy/timezone/lang 环境共存持久化、停屏带认证代理可切换、PATCH /meta 保留 keepRunning", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktop-keep-env-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const binDir = createMockBinDir(root, dataDir);
  const proxyPort = await getFreePort();
  const srv = await startDesktopd({
    rootDir: root,
    dataDir,
    binDir,
    extraEnv: { DESKTOP_IDLE_MINUTES: "10" },
  });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const proxyMeta = { protocol: "http", host: "127.0.0.1", port: proxyPort, hasAuth: true };
  const proxyUrl = `http://demo-user:demo-pass@127.0.0.1:${proxyPort}`;

  // 1. PUT /keep-running 绝不接受 proxyUrl（防止凭据走元信息接口）
  const rejectUrl = await srv.req("PUT", "/api/screens/s-env/keep-running", {
    body: { keepRunning: true, isolated: true, proxyUrl },
  });
  assert.equal(rejectUrl.status, 400);
  assert.equal(rejectUrl.json?.error?.code, "invalid_proxy");

  // 2. 启动带认证代理、时区、语言的独立登录屏，同时开启 keepRunning
  const startRes = await srv.req("POST", "/api/screens/s-env/start", {
    body: {
      isolated: true,
      ephemeral: false,
      keepRunning: true,
      title: "东京演示台",
      timezone: "Asia/Tokyo",
      lang: "en-US",
      proxy: proxyMeta,
      proxyUrl,
    },
  });
  assert.equal(startRes.status, 200, startRes.text);

  const metaFile = path.join(dataDir, "screen-meta", "s-env.json");
  const disk1 = JSON.parse(fs.readFileSync(metaFile, "utf8"));
  assert.equal(disk1.keepRunning, true);
  assert.equal(disk1.timezone, "Asia/Tokyo");
  assert.equal(disk1.lang, "en-US");
  assert.deepEqual(disk1.proxy, proxyMeta);
  assert.equal(fs.readFileSync(metaFile, "utf8").includes("demo-pass"), false);

  // 3. 运行中切换 keepRunning=false -> true：保留 proxy/timezone/lang
  assert.equal((await srv.req("PUT", "/api/screens/s-env/keep-running", { body: { keepRunning: false } })).status, 200);
  const disk2 = JSON.parse(fs.readFileSync(metaFile, "utf8"));
  assert.equal(disk2.keepRunning, false);
  assert.equal(disk2.timezone, "Asia/Tokyo");
  assert.equal(disk2.lang, "en-US");
  assert.deepEqual(disk2.proxy, proxyMeta);

  // 4. 停屏后（带 hasAuth: true 代理），无需 proxyUrl 即可切换 keepRunning 且不丢失环境字段
  assert.equal((await srv.req("POST", "/api/screens/s-env/stop", { body: {} })).status, 200);
  const toggleStopped = await srv.req("PUT", "/api/screens/s-env/keep-running", {
    body: { keepRunning: true, isolated: true, ephemeral: false, title: "东京演示台" },
  });
  assert.equal(toggleStopped.status, 200, toggleStopped.text);
  const disk3 = JSON.parse(fs.readFileSync(metaFile, "utf8"));
  assert.equal(disk3.keepRunning, true);
  assert.equal(disk3.timezone, "Asia/Tokyo");
  assert.equal(disk3.lang, "en-US");
  assert.deepEqual(disk3.proxy, proxyMeta);

  // 5. PATCH /meta 更新时区/标题后仍保留 keepRunning=true
  const patchRes = await srv.req("PATCH", "/api/screens/s-env/meta", {
    body: { title: "首尔演示台", timezone: "Asia/Seoul" },
  });
  assert.equal(patchRes.status, 200, patchRes.text);
  assert.equal(patchRes.json.timezone, "Asia/Seoul");
  const disk4 = JSON.parse(fs.readFileSync(metaFile, "utf8"));
  assert.equal(disk4.keepRunning, true);
  assert.equal(disk4.timezone, "Asia/Seoul");
  assert.equal(disk4.lang, "en-US");
  assert.deepEqual(disk4.proxy, proxyMeta);

  // 6. 跨 desktopd 重启同时保留 keepRunning 与 proxy/timezone/lang
  await srv.stop();
  const srv2 = await startDesktopd({
    rootDir: root,
    dataDir,
    binDir,
    extraEnv: { DESKTOP_IDLE_MINUTES: "10" },
  });
  t.after(async () => {
    await srv2.stop();
  });

  const healthAfter = await srv2.req("GET", "/api/health");
  const envAfter = healthAfter.json.screens.find((s) => s.id === "s-env");
  assert.equal(envAfter?.running, false);
  assert.equal(envAfter?.keepRunning, true);
  assert.equal(envAfter?.timezone, "Asia/Seoul");
  assert.equal(envAfter?.lang, "en-US");
  assert.deepEqual(envAfter?.proxy, proxyMeta);
});
