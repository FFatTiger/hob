#!/usr/bin/env node
// desktopd：按需管理独立屏幕，屏幕内监督 Xtigervnc、openbox、dock 和浏览器。
// 对外只开一个令牌保护的 HTTP/WS 端口；VNC 和 CDP 只监听容器回环。
// 接口约定见仓库 .scratch/v2/design-desktop-screens.md。
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { pointerEventLength } from "./pointer-event.mjs";
import { ensureLocale } from "./locale.mjs";
import { DEFAULT_RUNTIME_DIR, dockChildEnv, parseBoolEnv, probeSudoAvailable, screenExecEnv } from "./env.mjs";
import { ExecError, ScreenExecManager, handleScreenExecRequest } from "./exec.mjs";
import { PackageError, PackageManager, ensureSystemPackageDirs, isValidPackageName } from "./packages.mjs";
import { DesktopAppError, DesktopAppManager, handleDesktopAppsRequest, parseAppTimingFromEnv } from "./apps.mjs";
import { SharedLoginStore, changedCookies, cookieSite, pageMatchesCookieSite, pushCookiesToBrowsers, refreshAllowed, removedCookies } from "./shared-login.mjs";
import {
  ScreenFileError,
  alignChromiumPreferences,
  ensureScreenFilesDirs,
  gcOrphanEphemeralFiles,
  handleScreenFilesRequest,
  initFilesBaseDir,
  parseScreenFilesLimits,
  removeScreenFiles,
  screenFilesRoot,
  validateScreenFilesDir,
} from "./screen-files.mjs";
import {
  WindowError,
  createWindowController,
  encodeHeaderJson,
  matchWindowRoute,
} from "./windows.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const version = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version;

// ---------- 配置 ----------
const DATA_DIR = process.env.DESKTOP_DATA || "/data";
const PORT = Number(process.env.DESKTOP_PORT || 6080);
const MAX_SCREENS = Number(process.env.DESKTOP_MAX_SCREENS || 6);
const IDLE_MS = Number(process.env.DESKTOP_IDLE_MINUTES || 30) * 60000;
const rawOrphanMinutes = process.env.DESKTOP_EPHEMERAL_ORPHAN_MINUTES;
const ORPHAN_MINUTES = rawOrphanMinutes === undefined || rawOrphanMinutes === "" ? 60 : Number(rawOrphanMinutes);
const CAPABILITIES = ["screen-delete", "screen-isolation", "screen-ephemeral", "screen-files", "screen-keep-running", "system-packages", "exec", "desktop-apps", "windows"];
const AUTO_RESTORE_PACKAGES = parseBoolEnv(process.env.DESKTOP_AUTO_RESTORE_PACKAGES, true);
const RUNTIME_DIR = process.env.DESKTOP_RUNTIME_DIR || (DATA_DIR === "/data" ? DEFAULT_RUNTIME_DIR : path.join(DATA_DIR, "runtime"));
const BROWSER = process.env.DESKTOP_BROWSER || (fs.existsSync("/app/browser-kind") ? fs.readFileSync("/app/browser-kind", "utf8").trim() : "chromium");
const context = new AsyncLocalStorage();
const screens = new Map();
const eventClients = new Set();
const TZ = process.env.TZ || "UTC";
function validTimezone(value) {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value }).format();
    return true;
  } catch {
    return false;
  }
}
function requestTimezone(req) {
  const raw = req.headers["x-hob-timezone"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value === "string" && validTimezone(value)) return value;
  return TZ;
}
// 壁纸、dock 配置和启动器 .desktop 随镜像走（镜像里在 /app/desktop）
const ASSETS = process.env.DESKTOP_ASSETS || path.join(__dirname, "..", "desktop");

function fail(msg) {
  console.error(`desktopd: ${msg}`);
  process.exit(1);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const firstLine = (s) => String(s || "").trim().split("\n")[0].slice(0, 300);
class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const resM = /^(\d{3,4})x(\d{3,4})$/.exec(process.env.DESKTOP_RESOLUTION || "1280x800");
if (!resM) fail(`无效的 DESKTOP_RESOLUTION "${process.env.DESKTOP_RESOLUTION}"（要 1280x800 这种）`);
const width = Number(resM[1]);
const height = Number(resM[2]);
if (width < 320 || width > 7680 || height < 240 || height > 4320) fail(`分辨率超出范围：${width}x${height}`);
if (!Number.isFinite(ORPHAN_MINUTES) || ORPHAN_MINUTES <= 0) {
  fail(`无效的 DESKTOP_EPHEMERAL_ORPHAN_MINUTES "${rawOrphanMinutes}"（要大于 0 的数字，允许小数）`);
}
const ORPHAN_MS = ORPHAN_MINUTES * 60000;
let FILE_LIMITS;
try {
  FILE_LIMITS = parseScreenFilesLimits(process.env);
} catch (e) {
  fail(e.message);
}
// 桌面语言（BCP 47）：决定的程序和浏览器看到的语言，见 locale.mjs。
let LANG_SETTING;
try {
  LANG_SETTING = ensureLocale(process.env.DESKTOP_LANG || "zh-CN");
} catch (e) {
  fail(e.message);
}
// 时区：TZ 原样传给所有子进程；写了地区却不在 zoneinfo 里时早点报错，别让桌面悄悄跑在 UTC。
if (TZ.includes("/") && !fs.existsSync(path.join("/usr/share/zoneinfo", TZ))) fail(`无效的 TZ "${TZ}"（要 IANA 时区名，如 Asia/Shanghai、America/New_York）`);

const PROFILES_DIR = path.join(DATA_DIR, "profiles");
const SCREEN_META_DIR = path.join(DATA_DIR, "screen-meta");
fs.mkdirSync(PROFILES_DIR, { recursive: true });
fs.mkdirSync(SCREEN_META_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(RUNTIME_DIR, { recursive: true, mode: 0o700 });
for (const dir of [
  path.join(DATA_DIR, "home"),
  path.join(DATA_DIR, "home", ".local", "bin"),
  path.join(DATA_DIR, "home", ".config"),
  path.join(DATA_DIR, "home", ".local", "share"),
  path.join(DATA_DIR, "home", ".cache"),
  path.join(DATA_DIR, "apps", "bin"),
]) {
  fs.mkdirSync(dir, { recursive: true });
}
initFilesBaseDir(DATA_DIR);
ensureSystemPackageDirs(DATA_DIR);

let sudoAvailable = false;
function publishPackagesRestore(state) {
  const msg = JSON.stringify({ type: "packages-restore", packagesRestore: state });
  for (const ws of eventClients) if (ws.readyState === WebSocket.OPEN) ws.send(msg);
}
const packageManager = new PackageManager({
  dataDir: DATA_DIR,
  isSudoAvailable: () => sudoAvailable,
  onStateChange: publishPackagesRestore,
});
const execManager = new ScreenExecManager({
  dataDir: DATA_DIR,
  isSudoAvailable: () => sudoAvailable,
});

// ---------- 令牌 ----------
function atomicWrite(file, content, mode) {
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, content, { mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}

const TOKEN_FILE = path.join(DATA_DIR, "token");
let token = null;
if (process.env.DESKTOP_TOKEN) {
  token = process.env.DESKTOP_TOKEN;
} else {
  try {
    const v = fs.readFileSync(TOKEN_FILE, "utf8").trim();
    if (v) {
      fs.chmodSync(TOKEN_FILE, 0o600);
      token = v;
    }
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
}
if (!token) {
  token = crypto.randomBytes(32).toString("base64url");
  atomicWrite(TOKEN_FILE, token + "\n", 0o600);
}
if (process.env.DESKTOP_TOKEN_EXPORT) {
  atomicWrite(process.env.DESKTOP_TOKEN_EXPORT, token + "\n", 0o600);
}
console.log(`desktopd: 令牌${process.env.DESKTOP_TOKEN ? "来自 DESKTOP_TOKEN 环境变量" : `文件 ${TOKEN_FILE}`}`);
const tokenBuf = Buffer.from(String(token), "utf8");

function safeEqual(a, b) {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) {
    crypto.timingSafeEqual(ab, ab); // 长度不一致也走一遍比较，保持常量时间
    return false;
  }
  return crypto.timingSafeEqual(ab, bb);
}
function authorized(req) {
  const m = /^Bearer (.+)$/s.exec(req.headers.authorization || "");
  return !!m && safeEqual(m[1], tokenBuf);
}
/**
 * 屏幕里的程序（dock 启动器）拿到的只是这块屏幕的小令牌：只能开 / 切到这块屏幕自己的浏览器。
 * 总令牌绝不进屏幕里的进程环境，否则屏幕上开个终端就能拿去操作别的屏幕。
 */
function dockToken(id) {
  return crypto.createHmac("sha256", tokenBuf).update(`dock:${id}`).digest("hex");
}
function dockAuthorized(req, pathname) {
  const m = /^Bearer (.+)$/s.exec(req.headers.authorization || "");
  const route = /^\/api\/screens\/([a-z0-9-]{1,64})\/browser\/(?:start|focus)$/.exec(pathname);
  return req.method === "POST" && !!m && !!route && safeEqual(m[1], Buffer.from(dockToken(route[1]), "utf8"));
}

// ---------- X / 窗口管理器 ----------
let shuttingDown = false;

function watchCritical(name, child) {
  const screen = context.getStore();
  screen.children.add(child);
  console.log(`desktopd: ${screen.id} ${name} pid=${child.pid}`);
  child.on("exit", (code, sig) => {
    screen.children.delete(child);
    if (!screen.stopping && !shuttingDown && !deletingScreens.has(screen.id)) {
      console.error(`desktopd: ${screen.id} 的 ${name} 退出（${code}, ${sig}），重启屏幕`);
      const restartBrowser = !!browsers.get(screen.id);
      stopScreen(screen.id, false, { internal: true })
        .then(() => (deletingScreens.has(screen.id) ? undefined : ensureScreen(screen.id)))
        .then((s) => (s && restartBrowser ? context.run(s, () => ensureBrowser(s.id, s.isolated)) : undefined))
        .catch(console.error);
    }
  });
}

// 监督一个常驻的辅助进程：退出后在 2 秒后重新拉起，直到进程停。
function watchService(name, cmd, args, { envFn = execEnvFor } = {}) {
  const screen = context.getStore();
  let child = null;
  let timer = null;
  let stopping = false;
  const restart = () => {
    if (stopping) return;
    clearTimeout(timer);
    timer = setTimeout(start, 2000);
  };
  const start = () => {
    if (stopping) return;
    child = spawn(cmd, args, { env: envFn(screen), stdio: ["ignore", "inherit", "inherit"] });
    child.on("error", (e) => {
      child = null;
      console.error(`desktopd: ${name} 启动失败：${e.message}`);
      restart();
    });
    child.on("exit", (code, sig) => {
      child = null;
      if (stopping) return;
      console.error(`desktopd: ${name} 退出（code=${code} signal=${sig}），2 秒后重启`);
      restart();
    });
  };
  start();
  screen.services.add(() => {
    stopping = true;
    clearTimeout(timer);
    try { child?.kill("SIGTERM"); } catch {}
  });
}

function withScreenFilesDir(screen) {
  if (!screen || !screen.id || screen.filesDir) return screen;
  return { ...screen, filesDir: screenFilesRoot(DATA_DIR, screen.id) };
}

function execEnvFor(screen = context.getStore(), extraEnv, extraOpts = {}) {
  return screenExecEnv(withScreenFilesDir(screen), extraEnv, {
    baseEnv: process.env,
    dataDir: DATA_DIR,
    runtimeDir: RUNTIME_DIR,
    tz: TZ,
    lang: LANG_SETTING,
    ...extraOpts,
  });
}

function dockEnvFor(screen = context.getStore()) {
  return dockChildEnv(withScreenFilesDir(screen), {
    baseEnv: process.env,
    dataDir: DATA_DIR,
    runtimeDir: RUNTIME_DIR,
    tz: TZ,
    lang: LANG_SETTING,
    port: PORT,
    dockToken: screen ? dockToken(screen.id) : "",
  });
}

function screenDbusSocketPath(screenId) {
  const direct = path.join(RUNTIME_DIR, `dbus-${screenId}.sock`);
  if (Buffer.byteLength(direct) <= 96) return direct;
  const hash = crypto.createHash("sha256").update(screenId).digest("hex").slice(0, 16);
  return path.join(RUNTIME_DIR, `dbus-${hash}.sock`);
}

async function startScreenDbus(screen) {
  fs.mkdirSync(RUNTIME_DIR, { recursive: true, mode: 0o700 });
  const sockPath = screenDbusSocketPath(screen.id);
  const address = `unix:path=${sockPath}`;
  try { fs.rmSync(sockPath, { force: true }); } catch {}

  let stopping = false;
  let restartTimer = null;
  let child = null;

  const spawnDbus = () => {
    if (stopping || screen.stopping || shuttingDown) return null;
    try { fs.rmSync(sockPath, { force: true }); } catch {}
    const proc = spawn(
      "dbus-daemon",
      ["--session", "--nofork", "--nopidfile", `--address=${address}`],
      { env: execEnvFor(screen), stdio: ["ignore", "ignore", "pipe"] },
    );
    child = proc;
    screen.children.add(proc);
    let errTail = "";
    proc.stderr?.on("data", (d) => { errTail = (errTail + d).slice(-2048); });
    proc.on("error", (e) => {
      screen.children.delete(proc);
      if (child === proc) child = null;
      console.error(`desktopd: ${screen.id} dbus-daemon 启动失败：${e.message}`);
    });
    proc.on("exit", (code, sig) => {
      screen.children.delete(proc);
      if (child === proc) child = null;
      if (stopping || screen.stopping || shuttingDown) return;
      console.error(`desktopd: ${screen.id} dbus-daemon 退出（code=${code} signal=${sig}）：${firstLine(errTail)}，2 秒后重启`);
      clearTimeout(restartTimer);
      restartTimer = setTimeout(spawnDbus, 2000);
      restartTimer.unref?.();
    });
    return proc;
  };

  const first = spawnDbus();
  if (!first) return;

  const ready = await new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      clearTimeout(timer);
      first.removeListener("error", onFail);
      first.removeListener("exit", onFail);
      resolve(ok);
    };
    const onFail = () => finish(false);
    first.once("error", onFail);
    first.once("exit", onFail);
    const poll = setInterval(() => {
      if (fs.existsSync(sockPath)) finish(true);
    }, 25);
    const timer = setTimeout(() => finish(fs.existsSync(sockPath)), 2000);
  });

  if (!ready) {
    stopping = true;
    clearTimeout(restartTimer);
    if (child) {
      try { child.kill("SIGTERM"); } catch {}
    }
    screen.dbusAddress = null;
    screen.dbusSocketPath = null;
    try { fs.rmSync(sockPath, { force: true }); } catch {}
    return;
  }

  screen.dbusAddress = address;
  screen.dbusSocketPath = sockPath;
  screen.services.add(() => {
    stopping = true;
    clearTimeout(restartTimer);
    if (child) {
      try { child.kill("SIGTERM"); } catch {}
    }
    try { fs.rmSync(sockPath, { force: true }); } catch {}
  });
}

function run(cmd, args, { timeoutMs = 15000, input, maxOutput = 65536 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const child = spawn(cmd, args, { env: execEnvFor() });
    let out = Buffer.alloc(0);
    let err = "";
    child.stdout.on("data", (d) => {
      out = Buffer.concat([out, d]).subarray(-maxOutput);
    });
    child.stderr.on("data", (d) => {
      err = (err + d).slice(-65536);
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, out: out.toString("utf8"), err });
    };
    child.on("error", (e) => {
      err = (err + "\n" + String(e.message || e)).slice(-65536);
      finish(-1);
    });
    child.on(cmd === "xclip" && args.includes("-out") ? "close" : "exit", (code) => finish(code ?? -1));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

async function startDisplay() {
  ensureScreenFilesDirs(DATA_DIR, context.getStore().id);
  const vnc = spawn(
    "Xtigervnc",
    [
      context.getStore().display,
      "-geometry",
      `${width}x${height}`,
      "-depth",
      "24",
      "-dpi",
      "96",
      "-rfbport",
      String(context.getStore().vncPort),
      "-SecurityTypes",
      "None",
      "-localhost",
      "yes",
      "-ac", // X 只在容器内的 unix socket 上可达（-nolisten tcp），关掉 X 自身的访问控制
      "-nolisten",
      "tcp",
    ],
    { env: execEnvFor(), stdio: ["ignore", "inherit", "inherit"] }
  );
  watchCritical("Xtigervnc", vnc);
  for (let i = 0; i < 30; i++) {
    const r = await run("xdotool", ["getdisplaygeometry"], { timeoutMs: 5000 });
    if (r.code === 0) {
      const got = r.out.trim();
      if (got !== `${width} ${height}`) console.error(`desktopd: 实际几何 ${got} 与请求的 ${width}x${height} 不一致`);
      break;
    }
    if (i === 29) throw new Error("Xtigervnc 15 秒内没有就绪");
    await sleep(500);
  }
  await startScreenDbus(context.getStore());
  const wm = spawn("openbox", [], { env: execEnvFor(), stdio: ["ignore", "inherit", "inherit"] });
  watchCritical("openbox", wm);
  await sleep(500);
  await setWallpaper();
  watchService("tint2", "tint2", ["-c", path.join(ASSETS, "dock", "tint2rc")], { envFn: dockEnvFor });
  startBrowserTitles();
}

// 壁纸用 hsetroot 一次性设（-fill 裁切铺满，分辨率改了也满屏）。
// 不用 pcmanfm --desktop：那会多一个常驻的桌面进程还会铺桌面图标，这里只要一张干净的壁纸。
async function setWallpaper() {
  const file = path.join(ASSETS, "wallpaper.png");
  for (let i = 1; i <= 3; i++) {
    const r = await run("hsetroot", ["-fill", file]);
    if (r.code === 0) return;
    console.error(`desktopd: 壁纸设置失败（第 ${i} 次）：${firstLine(r.err || r.out)}`);
    await sleep(1000);
  }
}

// 助手的浏览器窗口标题是网页标题，在 dock 上看不出是哪个助手：
// 定期把 hob-<profile> 窗口的标题补成「助手浏览器 · <profile> — 网页标题」。
// 网页导航后 Chromium 会重写标题，所以不是设一次就完事。
// 用 xprop 而不是 `xdotool set_window --name`：后者把 _NET_WM_NAME 写成 STRING 类型、
// 中文标题在 tint2 里会变成乱码（实测）。
function startBrowserTitles() {
  const tick = async () => {
    const screen = context.getStore();
    if (shuttingDown || screen.stopping) return;
    for (const [profile, entry] of browsers) {
      if (profile !== screen.id) continue;
      if (!entry.settledOk) continue;
      const meta = readScreenMetaSafe(profile);
      const prefix = browserTitlePrefix(profile, meta?.title ?? screen.title);
      const prev = entry.lastTitlePrefix;
      const found = await run("xdotool", ["search", "--onlyvisible", "--class", `^hob-${profile}$`]);
      let updated = false;
      for (const id of found.out.trim().split("\n").filter(Boolean)) {
        const cur = (await run("xdotool", ["getwindowname", id])).out.trim();
        if (!cur || cur === prefix || cur.startsWith(`${prefix} — `)) continue;
        const pageTitle = prev && cur.startsWith(`${prev} — `) ? cur.slice(prev.length + 3) : cur;
        await run("xprop", ["-id", id, "-f", "_NET_WM_NAME", "8u", "-set", "_NET_WM_NAME", `${prefix} — ${pageTitle}`]);
        updated = true;
      }
      if (updated) entry.lastTitlePrefix = prefix;
    }
    setTimeout(tick, 3000).unref();
  };
  setTimeout(tick, 3000).unref();
}

// ---------- 屏幕元数据与隔离 ----------
const browsers = new Map(); // profile -> { child, port, wsPath, noSandbox, settledOk, isolated, lastTitlePrefix, ready }
const sharedLogin = new SharedLoginStore(DATA_DIR);
const PROFILE_RE = /^[a-z0-9-]{1,64}$/;
const SCREEN_META_VERSION = 1;
const deletingScreens = new Map();

function normalizeTitle(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return null;
  const cleaned = value
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
    .replace(/ {2,}/g, " ")
    .trim();
  if (!cleaned) return null;
  return Array.from(cleaned).slice(0, 64).join("").trim() || null;
}

function browserTitlePrefix(profile, title) {
  const label = normalizeTitle(title) || profile;
  return `${label} 的浏览器`;
}

function resolveSafeProfileDir(id, { create = false } = {}) {
  if (typeof id !== "string" || !PROFILE_RE.test(id)) {
    throw new HttpError(400, "bad_profile", "无效的屏幕 ID");
  }
  const userDir = path.join(PROFILES_DIR, id);
  if (path.resolve(userDir).slice(0, PROFILES_DIR.length + 1) !== PROFILES_DIR + path.sep) {
    throw new HttpError(400, "bad_profile", "profile 路径越界");
  }
  let stat = null;
  try {
    stat = fs.lstatSync(userDir);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  if (stat) {
    if (stat.isSymbolicLink()) {
      throw new HttpError(400, "bad_profile", "profile 路径越界或是符号链接");
    }
  } else if (create) {
    fs.mkdirSync(userDir, { recursive: true });
    stat = fs.lstatSync(userDir);
    if (stat.isSymbolicLink()) {
      throw new HttpError(400, "bad_profile", "profile 路径越界或是符号链接");
    }
  }
  if (stat) {
    const realRoot = fs.realpathSync(PROFILES_DIR);
    const realDir = fs.realpathSync(userDir);
    if (path.dirname(realDir) !== realRoot) {
      throw new HttpError(400, "bad_profile", "profile 路径越界或是符号链接");
    }
  }
  return { userDir, exists: !!stat };
}

function resolveSafeMetaFile(id) {
  if (typeof id !== "string" || !PROFILE_RE.test(id)) {
    throw new HttpError(400, "bad_profile", "无效的屏幕 ID");
  }
  const metaFile = path.join(SCREEN_META_DIR, `${id}.json`);
  if (path.resolve(metaFile).slice(0, SCREEN_META_DIR.length + 1) !== SCREEN_META_DIR + path.sep) {
    throw new HttpError(400, "bad_profile", "screen-meta 路径越界");
  }
  let stat = null;
  try {
    stat = fs.lstatSync(metaFile);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  if (stat) {
    if (stat.isSymbolicLink()) {
      throw new HttpError(400, "bad_profile", "screen-meta 路径越界或是符号链接");
    }
    const realRoot = fs.realpathSync(SCREEN_META_DIR);
    const realFile = fs.realpathSync(metaFile);
    if (path.dirname(realFile) !== realRoot) {
      throw new HttpError(400, "bad_profile", "screen-meta 路径越界或是符号链接");
    }
  }
  return { metaFile, exists: !!stat };
}

function readScreenMeta(id) {
  const { metaFile, exists } = resolveSafeMetaFile(id);
  if (!exists) return null;
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(metaFile, "utf8"));
  } catch {
    throw new HttpError(500, "bad_screen_meta", `屏幕元数据损坏：${metaFile}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.version !== SCREEN_META_VERSION || typeof raw.isolated !== "boolean" || typeof raw.ephemeral !== "boolean") {
    throw new HttpError(500, "bad_screen_meta", `屏幕元数据格式不对：${metaFile}`);
  }
  if (raw.keepRunning !== undefined && typeof raw.keepRunning !== "boolean") {
    throw new HttpError(500, "bad_screen_meta", `屏幕元数据 keepRunning 字段格式不对：${metaFile}`);
  }
  const title = raw.title === undefined || raw.title === null ? null : (typeof raw.title === "string" ? normalizeTitle(raw.title) : null);
  const keepRunning = raw.ephemeral ? false : raw.keepRunning === true;
  const createdAt = typeof raw.createdAt === "string" ? raw.createdAt : null;
  const stoppedAt = typeof raw.stoppedAt === "string" ? raw.stoppedAt : null;
  return { version: SCREEN_META_VERSION, isolated: raw.isolated, ephemeral: raw.ephemeral, keepRunning, title, createdAt, stoppedAt };
}

function readScreenMetaSafe(id) {
  try {
    return readScreenMeta(id);
  } catch (e) {
    console.error(`desktopd: 读取屏幕 ${id} 元数据失败：${e.message || e}`);
    return null;
  }
}

function writeScreenMeta(id, meta) {
  const { metaFile } = resolveSafeMetaFile(id);
  fs.mkdirSync(SCREEN_META_DIR, { recursive: true, mode: 0o700 });
  const ephemeral = Boolean(meta.ephemeral);
  const record = {
    version: SCREEN_META_VERSION,
    isolated: Boolean(meta.isolated),
    ephemeral,
    keepRunning: ephemeral ? false : Boolean(meta.keepRunning),
    title: normalizeTitle(meta.title),
    createdAt: typeof meta.createdAt === "string" ? meta.createdAt : new Date().toISOString(),
    stoppedAt: typeof meta.stoppedAt === "string" ? meta.stoppedAt : null,
  };
  atomicWrite(metaFile, JSON.stringify(record, null, 2) + "\n", 0o600);
  return record;
}

function markScreenMetaStopped(id) {
  const { exists } = resolveSafeMetaFile(id);
  if (!exists) return;
  const existing = readScreenMetaSafe(id);
  if (!existing) return;
  writeScreenMeta(id, { ...existing, stoppedAt: new Date().toISOString() });
}

function parseStartOptions(body) {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "bad_request", "请求体须为 JSON 对象");
  }
  const opts = {};
  if (Object.hasOwn(body, "isolated") && body.isolated !== undefined) {
    if (typeof body.isolated !== "boolean") throw new HttpError(400, "bad_request", "isolated 须为布尔值");
    opts.isolated = body.isolated;
  }
  if (Object.hasOwn(body, "ephemeral") && body.ephemeral !== undefined) {
    if (typeof body.ephemeral !== "boolean") throw new HttpError(400, "bad_request", "ephemeral 须为布尔值");
    opts.ephemeral = body.ephemeral;
  }
  if (Object.hasOwn(body, "keepRunning") && body.keepRunning !== undefined) {
    if (typeof body.keepRunning !== "boolean") throw new HttpError(400, "bad_request", "keepRunning 须为布尔值");
    opts.keepRunning = body.keepRunning;
  }
  if (Object.hasOwn(body, "title") && body.title !== undefined) {
    if (body.title !== null && typeof body.title !== "string") throw new HttpError(400, "bad_request", "title 须为字符串或 null");
    opts.hasTitle = true;
    opts.title = normalizeTitle(body.title);
  }
  return opts;
}

function prepareScreenMeta(id, opts = {}) {
  const { exists: profileExists } = resolveSafeProfileDir(id);
  const existingMeta = readScreenMeta(id);
  const running = screens.get(id);

  if (existingMeta) {
    if (opts.isolated !== undefined && opts.isolated !== existingMeta.isolated) {
      throw new HttpError(409, "screen_isolation_mismatch", `屏幕 ${id} 的登录隔离模式已固定，不能更改`);
    }
    if (opts.ephemeral !== undefined && opts.ephemeral !== existingMeta.ephemeral) {
      throw new HttpError(409, "screen_ephemeral_mismatch", `屏幕 ${id} 的临时属性已固定，不能更改`);
    }
  } else if (profileExists || running) {
    const currentIsolated = running ? Boolean(running.isolated) : false;
    const currentEphemeral = running ? Boolean(running.ephemeral) : false;
    if (opts.isolated !== undefined && opts.isolated !== currentIsolated) {
      throw new HttpError(409, "screen_isolation_mismatch", `屏幕 ${id} 已是共享屏幕，不能改为独立登录`);
    }
    if (opts.ephemeral !== undefined && opts.ephemeral !== currentEphemeral) {
      throw new HttpError(409, "screen_ephemeral_mismatch", `屏幕 ${id} 的临时属性已固定，不能更改`);
    }
  }

  const isolated = existingMeta ? existingMeta.isolated : (running ? Boolean(running.isolated) : (opts.isolated ?? false));
  const ephemeral = existingMeta ? existingMeta.ephemeral : (running ? Boolean(running.ephemeral) : (opts.ephemeral ?? false));
  if (ephemeral && opts.keepRunning === true) {
    throw new HttpError(409, "ephemeral_keep_running_forbidden", "临时屏幕不允许开启保持运行");
  }
  const keepRunning = ephemeral
    ? false
    : opts.keepRunning !== undefined
      ? opts.keepRunning
      : existingMeta
        ? Boolean(existingMeta.keepRunning)
        : Boolean(running?.keepRunning);
  const title = opts.hasTitle ? opts.title : (existingMeta ? existingMeta.title : (running ? running.title : null));
  const shouldPersist = Boolean(existingMeta) || opts.isolated !== undefined || opts.ephemeral !== undefined || opts.keepRunning !== undefined || opts.hasTitle;

  return {
    isolated,
    ephemeral,
    keepRunning,
    title,
    persist: () => {
      if (!shouldPersist) return null;
      return writeScreenMeta(id, {
        isolated,
        ephemeral,
        keepRunning,
        title,
        createdAt: existingMeta?.createdAt ?? new Date().toISOString(),
        stoppedAt: null,
      });
    },
  };
}

function screenList() {
  return listProfiles().map((id) => {
    const s = screens.get(id);
    const meta = readScreenMetaSafe(id);
    const appSummary = appManager.screenAppsSummary(id);
    const ephemeral = !!(s?.ephemeral ?? meta?.ephemeral);
    return {
      id,
      running: !!s && !s.stopping,
      browserRunning: !!browsers.get(id)?.settledOk,
      viewers: s?.viewers || 0,
      lastActiveAt: s?.lastActiveAt || null,
      isolated: !!(s?.isolated ?? meta?.isolated),
      ephemeral,
      keepRunning: ephemeral ? false : Boolean(s?.keepRunning ?? meta?.keepRunning),
      ...appSummary,
    };
  });
}
function broadcastEvent(payload) {
  const msg = JSON.stringify(payload);
  for (const ws of eventClients) if (ws.readyState === WebSocket.OPEN) ws.send(msg);
}
function publish() {
  broadcastEvent({ type: "screens", screens: screenList() });
}
const appManager = new DesktopAppManager({
  dataDir: DATA_DIR,
  ensureScreen: (id) => ensureScreen(id, TZ, {}),
  getScreen: (id) => screens.get(id) ?? null,
  readScreenMeta: (id) => readScreenMetaSafe(id),
  screenExists: (id) => {
    if (screens.has(id)) return true;
    try {
      if (resolveSafeMetaFile(id).exists) return true;
    } catch {}
    try {
      if (resolveSafeProfileDir(id).exists) return true;
    } catch {}
    return false;
  },
  execEnvFor: (screen, extraEnv) => execEnvFor(screen, extraEnv),
  isSudoAvailable: () => sudoAvailable,
  timing: parseAppTimingFromEnv(process.env),
  onStateChange: (screenId) => {
    const s = screens.get(screenId);
    if (s) touch(s);
    publish();
  },
  onAppFailed: (app) => {
    broadcastEvent({ type: "desktop-app-failed", app });
  },
});
function touch(s) { s.lastActiveAt = new Date().toISOString(); }
/** 带 `preview=1` 的观看连接是右栏预览：只推画面，不算在看。老 Hob 不带参数，按普通观看算。 */
function isPreview(req) {
  try { return new URL(req.url, "http://localhost").searchParams.get("preview") === "1"; }
  catch { return false; }
}
/**
 * 观看连接：预览连上去不记观看者、不刷新最近活动时间，到点照样回收，回收时随 sockets 一起断开；
 * 其余（全屏、接管、在侧栏展开）算在看，有它就不回收。
 */
function attachViewer(s, ws, preview) {
  s.sockets.add(ws);
  if (preview) {
    ws.on("close", () => { s.sockets.delete(ws); });
    return;
  }
  s.viewers++; touch(s); publish();
  ws.on("close", () => { s.viewers--; s.sockets.delete(ws); touch(s); publish(); });
}
function ensureScreen(id, timezone = TZ, opts = {}) {
  const deleting = deletingScreens.get(id);
  if (deleting) return deleting.catch(() => {}).then(() => ensureScreen(id, timezone, opts));
  if (shuttingDown) return Promise.reject(new HttpError(503, "shutting_down", "桌面正在关闭"));
  const existing = screens.get(id);
  if (existing?.stopping) return existing.stopping.catch(() => {}).then(() => ensureScreen(id, timezone, opts));
  let plan;
  try {
    plan = prepareScreenMeta(id, opts);
  } catch (e) {
    return Promise.reject(e);
  }
  if (existing) {
    const keepChanged = Boolean(existing.keepRunning) !== Boolean(plan.keepRunning);
    existing.timezone = timezone;
    existing.title = plan.title;
    existing.keepRunning = plan.keepRunning;
    try { plan.persist(); } catch (e) { return Promise.reject(e); }
    touch(existing);
    if (keepChanged) publish();
    return existing.ready;
  }
  if (screens.size >= MAX_SCREENS) return Promise.reject(new HttpError(429, "too_many_screens", "屏幕数量已达上限"));
  try { plan.persist(); } catch (e) { return Promise.reject(e); }
  const used = new Set([...screens.values()].map((s) => s.number));
  let number = 1;
  while (used.has(number)) number++;
  const s = {
    id, number, display: `:${number}`, vncPort: 5900 + number, timezone,
    isolated: plan.isolated, ephemeral: plan.ephemeral, keepRunning: plan.keepRunning, title: plan.title,
    filesDir: screenFilesRoot(DATA_DIR, id),
    children: new Set(), services: new Set(), viewers: 0, cdpClients: 0, activeRequests: 1, sockets: new Set(), inputQueue: Promise.resolve(),
  };
  touch(s);
  screens.set(id, s);
  s.ready = context.run(s, () => startDisplay()).then(() => { publish(); return s; }).catch(async (e) => { if (!s.stopping) await stopScreen(id, true, { internal: true }); throw e; }).finally(() => { s.activeRequests--; touch(s); });
  return s.ready;
}
async function stopScreen(id, failed = false, { skipMetaStopUpdate = false, force = false, internal = false } = {}) {
  if (!internal && !failed) {
    const runningApps = appManager.runningAppsForScreen(id);
    if (runningApps.length > 0) {
      if (!force) {
        const list = runningApps.map((a) => `${a.name}（${a.id}）`).join("、");
        throw new HttpError(409, "screen_has_managed_apps", `屏幕 ${id} 有 ${runningApps.length} 个运行中的常驻应用（${list}），请先停止它们或传 ?force=1 强制停止`);
      }
      await appManager.stopAppsForScreen(id, { preserveDesiredState: false });
    }
  }
  const s = screens.get(id);
  if (!s) return;
  if (s.stopping) return s.stopping;
  s.stopping = (async () => {
    if (!failed) await s.ready.catch(() => {});
    await execManager.killScreen(id);
    await stopBrowser(id);
    for (const ws of s.sockets) ws.terminate();
    for (const stop of s.services) stop();
    await Promise.all([...s.children].map((child) => killAndWait(child, "SIGTERM", 3000)));
    if (screens.get(id) === s) screens.delete(id);
    if (!skipMetaStopUpdate) {
      try { markScreenMetaStopped(id); } catch (e) { console.error(`desktopd: 更新屏幕 ${id} 停止时间失败：${e.message || e}`); }
    }
    publish();
  })();
  return s.stopping;
}
async function deleteScreen(id, { onlyIfStopped = false, force = false } = {}) {
  const initialProfile = resolveSafeProfileDir(id);
  const initialMeta = resolveSafeMetaFile(id);
  const initialFiles = validateScreenFilesDir(DATA_DIR, id);
  if (deletingScreens.has(id)) return deletingScreens.get(id);
  if (!force) {
    const runningApps = appManager.runningAppsForScreen(id);
    if (runningApps.length > 0) {
      const list = runningApps.map((a) => `${a.name}（${a.id}）`).join("、");
      throw new HttpError(409, "screen_has_managed_apps", `屏幕 ${id} 有 ${runningApps.length} 个运行中的常驻应用（${list}），请先停止并移除它们或传 ?force=1 强制删屏`);
    }
  }
  const task = (async () => {
    if (onlyIfStopped && (screens.has(id) || browsers.has(id) || appManager.managedAppsRunningCount(id) > 0)) return { deleted: false };
    const removedApps = await appManager.removeAppsForScreen(id);
    await execManager.killScreen(id);
    const wasRunning = screens.has(id) || browsers.has(id);
    if (wasRunning) {
      await stopScreen(id, false, { skipMetaStopUpdate: true, internal: true });
      await stopBrowser(id);
    }
    const profileInfo = resolveSafeProfileDir(id);
    const metaInfo = resolveSafeMetaFile(id);
    let removedAny = wasRunning || removedApps > 0 || initialProfile.exists || initialMeta.exists || initialFiles.exists;
    if (profileInfo.exists) {
      fs.rmSync(profileInfo.userDir, { recursive: true, force: true });
      removedAny = true;
    }
    if (metaInfo.exists) {
      fs.rmSync(metaInfo.metaFile, { force: true });
      removedAny = true;
    }
    if (removeScreenFiles(DATA_DIR, id)) {
      removedAny = true;
    }
    const forgot = await sharedLogin.forgetProfile(id);
    if (forgot) removedAny = true;
    if (removedAny) publish();
    return { deleted: removedAny };
  })();
  deletingScreens.set(id, task);
  try {
    return await task;
  } finally {
    if (deletingScreens.get(id) === task) deletingScreens.delete(id);
  }
}
function runningScreen(id) {
  const s = screens.get(id);
  if (!s || s.stopping) throw new HttpError(404, "not_running", `屏幕 ${id} 没在跑`);
  touch(s);
  return s;
}
setInterval(() => {
  for (const s of screens.values()) {
    if (
      !s.stopping
      && !s.viewers
      && !s.cdpClients
      && !s.activeRequests
      && !s.keepRunning
      && appManager.managedAppsRunningCount(s.id) === 0
      && Date.now() - Date.parse(s.lastActiveAt) >= IDLE_MS
    ) {
      stopScreen(s.id, false, { internal: true }).catch(console.error);
    }
  }
}, Math.max(250, Math.min(10000, IDLE_MS / 2))).unref();

let orphanGcRunning = false;
async function gcOrphanEphemeralScreens() {
  if (shuttingDown || orphanGcRunning) return;
  orphanGcRunning = true;
  try {
    let entries = [];
    try {
      entries = fs.readdirSync(SCREEN_META_DIR, { withFileTypes: true });
    } catch {
      entries = [];
    }
    const now = Date.now();
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const id = entry.name.slice(0, -5);
      if (!PROFILE_RE.test(id)) continue;
      if (screens.has(id) || browsers.has(id) || deletingScreens.has(id)) continue;
      const meta = readScreenMetaSafe(id);
      if (!meta || meta.ephemeral !== true) continue;
      const anchorRaw = meta.stoppedAt ?? meta.createdAt;
      const anchorMs = typeof anchorRaw === "string" ? Date.parse(anchorRaw) : NaN;
      if (!Number.isFinite(anchorMs) || now - anchorMs < ORPHAN_MS) continue;
      try {
        const res = await deleteScreen(id, { onlyIfStopped: true });
        if (res.deleted) console.log(`desktopd: 清理过期孤儿临时屏幕 ${id}`);
      } catch (error) {
        console.error(`desktopd: 清理孤儿临时屏幕 ${id} 失败：${error.message || error}`);
      }
    }
    const skipIds = new Set([...screens.keys(), ...browsers.keys(), ...deletingScreens.keys(), ...listProfiles()]);
    for (const id of gcOrphanEphemeralFiles(DATA_DIR, { orphanMs: ORPHAN_MS, now, skipIds })) {
      console.log(`desktopd: 清理过期孤儿临时屏文件区 ${id}`);
    }
  } finally {
    orphanGcRunning = false;
  }
}
const ORPHAN_GC_INTERVAL_MS = Math.max(250, Math.min(300000, ORPHAN_MS / 2));
const orphanGcTimer = setInterval(() => {
  void gcOrphanEphemeralScreens().catch((error) => console.error(`desktopd: 孤儿临时屏清理失败：${error.message || error}`));
}, ORPHAN_GC_INTERVAL_MS);
orphanGcTimer.unref();

function chromiumArgs(profile, userDir, noSandbox) {
  const args = [
    `--user-data-dir=${userDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-crash-reporter",
    // --lang 是界面语言；--accept-lang 是发给网站的 Accept-Language 和 navigator.languages
    // （两者都传，已有的 profile 也按部署配置，用户在浏览器设置里改的会被盖掉）。
    `--lang=${LANG_SETTING.tag}`,
    `--accept-lang=${LANG_SETTING.acceptLanguage}`,
    `--class=hob-${profile}`,
    `--name=hob-${profile}`,
    "--start-maximized",
    // 部署方可能没给 --shm-size；/dev/shm 太小会让 Chromium 崩，直接用 /tmp
    "--disable-dev-shm-usage",
    "--disable-blink-features=AutomationControlled",
    "--enable-features=ReducedSystemInfo,SpoofWebGLInfo",
    "--enable-unsafe-swiftshader",
    "--use-angle=gl",
    "--use-gl=angle",
    "--ignore-gpu-blocklist",
    "--webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0",
  ];
  if (noSandbox) args.push("--no-sandbox");
  return args;
}

function waitPortFile(child, file, ms, errRef) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    let done = false;
    const timer = setInterval(() => {
      if (fs.existsSync(file)) {
        try {
          const lines = fs.readFileSync(file, "utf8").split("\n");
          if (lines[0].trim() && lines[1] && lines[1].includes("/")) {
            finish();
            resolve();
            return;
          }
        } catch {}
      }
      if (Date.now() - t0 > ms) finish(new Error(`chromium ${ms / 1000}s 内没就绪；stderr：${firstLine(errRef())}`));
    }, 150);
    const onExit = (code, sig) => finish(new Error(`chromium 启动即退出（code=${code} signal=${sig}）：${firstLine(errRef())}`));
    function finish(err) {
      if (done) return;
      done = true;
      clearInterval(timer);
      child.removeListener("exit", onExit);
      if (err) reject(err);
    }
    child.on("exit", onExit);
  });
}

async function launchBrowser(profile, entry) {
  const { userDir } = resolveSafeProfileDir(profile, { create: true });
  const screenFiles = ensureScreenFilesDirs(DATA_DIR, profile);
  alignChromiumPreferences(userDir, screenFiles);
  // 容器被 SIGKILL（如 docker rm -f）时 Chromium 没清锁；换容器后主机名不同，
  // Chromium 会认为 profile 被别的机器锁着而不敢用。启动前清掉 Singleton 残留（会自动重建）。
  for (const f of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
    fs.rmSync(path.join(userDir, f), { force: true });
  }
  const portFile = path.join(userDir, "DevToolsActivePort");
  fs.rmSync(portFile, { force: true });
  let errTail = "";
  const errRef = () => errTail;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const child = spawn(BROWSER === "chrome" ? "google-chrome-stable" : "chromium", chromiumArgs(profile, userDir, entry.noSandbox), {
      // 界面语言两头都设：这个 Debian 构建只认 LANG/LANGUAGE（实测），--lang 给认它的构建
      env: execEnvFor(),
      stdio: ["ignore", "ignore", "pipe"],
    });
    entry.child = child;
    errTail = "";
    child.stderr.on("data", (d) => {
      errTail = (errTail + d).slice(-4096);
    });
    child.on("exit", (code, sig) => {
      if (browsers.get(profile) === entry && entry.settledOk && !entry.stopping) {
        browsers.delete(profile);
        publish();
        console.log(`desktopd: chromium[${profile}] 退出（code=${code} signal=${sig}）`);
      }
    });
    try {
      await waitPortFile(child, portFile, 30000, errRef);
      const lines = fs.readFileSync(portFile, "utf8").split("\n");
      entry.port = Number(lines[0].trim());
      entry.wsPath = lines[1].trim();
    } catch (e) {
      await killAndWait(child, "SIGTERM", 3000);
      const msg = String(e.message || e);
      if (attempt === 1 && /sandbox|namespace|SUID/i.test(msg)) {
        entry.noSandbox = true;
        console.error(`desktopd: chromium[${profile}] 沙箱不可用（${firstLine(msg)}）；改用 --no-sandbox 重试。代价：浏览器失去内核级沙箱，隔离只剩容器边界`);
        continue;
      }
      throw new HttpError(500, "start_failed", msg);
    }
    try {
      await cdpCommand(entry, "Browser.setDownloadBehavior", {
        behavior: "allow",
        downloadPath: screenFiles.downloadsDir,
        eventsEnabled: false,
      });
    } catch (e) {
      console.error(`desktopd: chromium[${profile}] 设置下载目录失败：${e.message || e}`);
    }
    entry.settledOk = true;
    if (!entry.isolated) {
      await syncBrowserCookies(profile, entry, "migrate");
    }
    publish();
    console.log(`desktopd: chromium[${profile}] 就绪 cdp=127.0.0.1:${entry.port}${entry.noSandbox ? "（--no-sandbox）" : ""}${entry.isolated ? "（isolated）" : ""}`);
    return entry;
  }
}

function ensureBrowser(profile, isolated = false) {
  if (shuttingDown) return Promise.reject(new HttpError(503, "shutting_down", "桌面正在关闭"));
  const cur = browsers.get(profile);
  if (cur) return cur.stopping ? cur.stopping.then(() => ensureBrowser(profile, isolated)) : cur.ready;
  const entry = { child: null, port: 0, wsPath: "", noSandbox: false, settledOk: false, isolated: Boolean(isolated), lastTitlePrefix: "", cookieBaseline: [], pendingRefreshSites: new Set(), refreshHistory: new Map(), ready: null, profile };
  entry.ready = launchBrowser(profile, entry).catch(async (e) => {
    if (browsers.get(profile) === entry && !entry.stopping) browsers.delete(profile);
    await killAndWait(entry.child, "SIGTERM", 3000);
    throw e;
  });
  browsers.set(profile, entry);
  return entry.ready;
}

function stopBrowser(profile) {
  const entry = browsers.get(profile);
  if (!entry) return Promise.resolve();
  if (entry.stopping) return entry.stopping;
  // 启动中的浏览器也要等它就绪后关闭；关闭完成前不能启动同一 profile。
  entry.stopping = entry.ready.catch(() => {}).then(async () => {
    if (!entry.isolated) {
      await syncBrowserCookies(profile, entry, "sync").catch((error) => console.error(`desktopd: ${profile} 共享登录同步失败：${error.message || error}`));
    }
    await cdpClose(entry);
    if (!(await waitForExit(entry.child, 5000))) await killAndWait(entry.child, "SIGTERM", 8000);
    if (browsers.get(profile) === entry) browsers.delete(profile);
    publish();
    console.log(`desktopd: chromium[${profile}] 已停止`);
  });
  return entry.stopping;
}

// 没在跑的 child 返回 true；在跑的等它退出，超时返回 false
function waitForExit(child, ms) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolve(true);
    const t = setTimeout(() => { child.removeListener("exit", yes); resolve(false); }, ms);
    const yes = () => { clearTimeout(t); resolve(true); };
    child.once("exit", yes);
  });
}

function killAndWait(child, sig, ms) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolve();
    const t = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
    }, ms);
    child.once("exit", () => { clearTimeout(t); resolve(); });
    try { child.kill(sig); } catch {}
  });
}

function cdpCommand(entry, method, params = {}) {
  return new Promise((resolve, reject) => {
    if (!entry.port || !entry.wsPath || !entry.child || entry.child.exitCode !== null || entry.child.signalCode !== null) return reject(new Error("浏览器没有可用的 CDP 连接"));
    let ws;
    try { ws = new WebSocket(`ws://127.0.0.1:${entry.port}${entry.wsPath}`); }
    catch (error) { reject(error); return; }
    const timer = setTimeout(() => { try { ws.terminate(); } catch {} reject(new Error(`CDP ${method} 超时`)); }, 5000);
    const finish = (error, value) => { clearTimeout(timer); try { ws.close(); } catch {} if (error) reject(error); else resolve(value); };
    ws.on("open", () => ws.send(JSON.stringify({ id: 1, method, params })));
    ws.on("message", (data) => {
      let value;
      try { value = JSON.parse(data.toString()); } catch { return; }
      if (value.id !== 1) return;
      if (value.error) finish(new Error(`CDP ${method} 失败：${value.error.message || "未知错误"}`));
      else finish(null, value.result ?? {});
    });
    ws.on("error", (error) => finish(error));
  });
}

async function cdpTargetCommand(entry, targetId, method, params = {}) {
  return new Promise((resolve, reject) => {
    if (!entry.port || !entry.wsPath || !entry.child || entry.child.exitCode !== null || entry.child.signalCode !== null) return reject(new Error("浏览器没有可用的 CDP 连接"));
    let ws;
    try { ws = new WebSocket(`ws://127.0.0.1:${entry.port}${entry.wsPath}`); }
    catch (error) { reject(error); return; }
    let sessionId = "";
    const timer = setTimeout(() => { try { ws.terminate(); } catch {} reject(new Error(`CDP ${method} 超时`)); }, 5000);
    const finish = (error, value) => { clearTimeout(timer); try { ws.close(); } catch {} if (error) reject(error); else resolve(value); };
    ws.on("open", () => ws.send(JSON.stringify({ id: 1, method: "Target.attachToTarget", params: { targetId, flatten: true } })));
    ws.on("message", (data) => {
      let value;
      try { value = JSON.parse(data.toString()); } catch { return; }
      if (value.id === 1) {
        if (value.error || !value.result?.sessionId) return finish(new Error(`CDP Target.attachToTarget 失败：${value.error?.message || "没有 session"}`));
        sessionId = value.result.sessionId;
        ws.send(JSON.stringify({ id: 2, sessionId, method, params }));
      } else if (value.id === 2) {
        if (value.error) finish(new Error(`CDP ${method} 失败：${value.error.message || "未知错误"}`));
        else finish(null, value.result ?? {});
      }
    });
    ws.on("error", (error) => finish(error));
  });
}

async function refreshBrowserPages(entry, sites) {
  const result = await cdpCommand(entry, "Target.getTargets");
  let refreshed = false;
  for (const target of result.targetInfos ?? []) {
    if (target.type !== "page" || !/^https?:/i.test(target.url) || ![...sites].some((site) => pageMatchesCookieSite(target.url, site))) continue;
    try {
      await cdpTargetCommand(entry, target.targetId, "Page.reload", { ignoreCache: false });
      refreshed = true;
    } catch (error) {
      console.error(`desktopd: ${entry.profile} 刷新登录页面失败：${error.message || error}`);
    }
  }
  return refreshed;
}

async function flushRefreshes(profile, entry) {
  if (!entry.pendingRefreshSites.size || screens.get(profile)?.cdpClients) return;
  const now = Date.now();
  for (const site of [...entry.pendingRefreshSites]) {
    const history = (entry.refreshHistory.get(site) ?? []).filter((at) => now - at < 60_000);
    entry.refreshHistory.set(site, history);
    if (!refreshAllowed(history, now)) continue;
    try {
      const refreshed = await refreshBrowserPages(entry, new Set([site]));
      if (refreshed) {
        history.push(Date.now());
        entry.refreshHistory.set(site, history);
      }
      entry.pendingRefreshSites.delete(site);
    } catch {
      // The browser may be navigating or closing; leave it pending for the next tick.
    }
  }
}

async function pushSharedCookies(source, cookies, removed) {
  const sites = new Set([...cookies, ...removed].map(cookieSite).filter(Boolean));
  await pushCookiesToBrowsers(source, browsers, cookies, async (entry, next, deleted) => {
    if (next.length) await cdpCommand(entry, "Storage.setCookies", { cookies: next });
    for (const cookie of deleted) {
      await cdpCommand(entry, "Storage.setCookies", { cookies: [{ ...cookie, value: "", expires: 0 }] });
    }
    for (const site of sites) entry.pendingRefreshSites.add(site);
    await flushRefreshes(entry.profile, entry);
  }, removed);
}

async function syncBrowserCookies(profile, entry, mode) {
  if (entry.isolated) return 0;
  const result = await cdpCommand(entry, "Storage.getCookies");
  const cookies = Array.isArray(result.cookies) ? result.cookies : [];
  const before = sharedLogin.snapshot();
  const previous = mode === "migrate" ? before : entry.cookieBaseline;
  const changed = changedCookies(previous, cookies);
  const removed = removedCookies(previous, cookies);
  const common = mode === "migrate"
    ? await sharedLogin.migrateProfile(profile, cookies)
    : changed.length || removed.length ? await sharedLogin.syncProfile(profile, changed, removed) : before;
  const actual = mode === "migrate"
    ? (await cdpCommand(entry, "Storage.setCookies", { cookies: common }), (await cdpCommand(entry, "Storage.getCookies")).cookies)
    : cookies;
  entry.cookieBaseline = (Array.isArray(actual) ? actual : []).map((cookie) => ({ ...cookie }));
  const added = changedCookies(before, common);
  const deleted = removedCookies(before, common);
  if (added.length || deleted.length) await pushSharedCookies(profile, added, deleted);
  if (mode !== "migrate") await flushRefreshes(profile, entry);
  return common.length;
}

let cookieSyncing = false;
async function syncOpenBrowsers() {
  if (cookieSyncing) return;
  cookieSyncing = true;
  try {
    for (const [profile, entry] of browsers) {
      if (!entry.settledOk || entry.stopping || entry.isolated) continue;
      await syncBrowserCookies(profile, entry, "sync");
    }
    for (const [profile, entry] of browsers) {
      if (entry.settledOk && !entry.stopping && !entry.isolated) await flushRefreshes(profile, entry);
    }
  } finally {
    cookieSyncing = false;
  }
}
const cookieSyncTimer = setInterval(() => { void syncOpenBrowsers().catch((error) => console.error(`desktopd: 定时同步登录态失败：${error.message || error}`)); }, 5000);
cookieSyncTimer.unref();

function cdpClose(entry) {
  return new Promise((resolve) => {
    if (!entry.port || !entry.wsPath || !entry.child || entry.child.exitCode !== null || entry.child.signalCode !== null) return resolve();
    let ws;
    try {
      ws = new WebSocket(`ws://127.0.0.1:${entry.port}${entry.wsPath}`);
    } catch {
      return resolve();
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try { ws.terminate(); } catch {}
      resolve();
    };
    ws.on("open", () => {
      try { ws.send(JSON.stringify({ id: 1, method: "Browser.close" })); } catch {}
    });
    ws.on("error", finish);
    setTimeout(finish, 3000);
  });
}

async function focusBrowser(profile) {
  const entry = browsers.get(profile);
  if (!entry || !entry.settledOk) throw new HttpError(404, "not_running", `浏览器 ${profile} 没在跑`);
  // start 返回时窗口可能还没 map，搜几秒
  let ids = [];
  for (let i = 0; i < 20 && !ids.length; i++) {
    const r = await run("xdotool", ["search", "--onlyvisible", "--class", `hob-${profile}`]);
    ids = r.out.trim().split("\n").filter(Boolean);
    if (!ids.length) await sleep(250);
  }
  if (!ids.length) throw new HttpError(404, "no_window", `没找到 ${profile} 的窗口`);
  const act = await run("xdotool", ["windowactivate", "--sync", ids[0]], { timeoutMs: 5000 });
  if (act.code !== 0) throw new HttpError(500, "focus_failed", `windowactivate 失败：${firstLine(act.err || act.out)}`);
  await run("xdotool", ["windowraise", ids[0]]);
}

// ---------- 截图 / 输入 ----------
async function screenshot() {
  const file = `/tmp/desktopd-shot-${process.pid}-${crypto.randomUUID()}.png`;
  const r = await run("scrot", ["-z", "-o", file], { timeoutMs: 20000 });
  if (r.code !== 0) throw new HttpError(500, "screenshot_failed", `scrot 失败：${firstLine(r.err || r.out)}`);
  try { return fs.readFileSync(file); } finally { fs.rmSync(file, { force: true }); }
}

const BUTTONS = { left: "1", middle: "2", right: "3" };
function xyErr(v, label) {
  if (!v || typeof v !== "object") return `${label}：要 {x,y}`;
  if (!Number.isInteger(v.x) || !Number.isInteger(v.y)) return `${label}：x/y 要整数`;
  if (v.x < 0 || v.x >= width || v.y < 0 || v.y >= height) return `${label}：坐标越界（桌面 ${width}x${height}）`;
  return null;
}

function validateActions(actions) {
  if (!Array.isArray(actions) || actions.length === 0) return "actions：要非空数组";
  if (actions.length > 100) return "actions：一次最多 100 个";
  let totalWait = 0;
  for (let i = 0; i < actions.length; i++) {
    const a = actions[i];
    if (!a || typeof a !== "object" || typeof a.type !== "string") return `actions[${i}]：要带 type 的对象`;
    switch (a.type) {
      case "click": {
        const e = xyErr(a, `actions[${i}]`);
        if (e) return e;
        if (a.button !== undefined && (typeof a.button !== "string" || !Object.hasOwn(BUTTONS, a.button))) return `actions[${i}]：button 只能是 left/right/middle`;
        if (a.count !== undefined && !(Number.isInteger(a.count) && a.count >= 1 && a.count <= 3)) return `actions[${i}]：count 要 1-3`;
        break;
      }
      case "move": {
        const e = xyErr(a, `actions[${i}]`);
        if (e) return e;
        break;
      }
      case "drag": {
        let e = xyErr(a.from, `actions[${i}].from`);
        if (e) return e;
        e = xyErr(a.to, `actions[${i}].to`);
        if (e) return e;
        break;
      }
      case "type": {
        if (typeof a.text !== "string" || a.text.length === 0 || a.text.length > 5000) return `actions[${i}]：text 要 1-5000 字符`;
        break;
      }
      case "key": {
        if (typeof a.keys !== "string" || !/^[a-zA-Z0-9_]+(\+[a-zA-Z0-9_]+){0,7}$/.test(a.keys)) {
          return `actions[${i}]：keys 要 ctrl+l、Return、alt+Home 这种（最多 8 个键名）`;
        }
        break;
      }
      case "scroll": {
        const e = xyErr(a, `actions[${i}]`);
        if (e) return e;
        if (!Number.isInteger(a.dy) || Math.abs(a.dy) > 50) return `actions[${i}]：dy 要 -50..50 的整数`;
        if (a.dx !== undefined && (!Number.isInteger(a.dx) || Math.abs(a.dx) > 50)) return `actions[${i}]：dx 要 -50..50 的整数`;
        break;
      }
      case "wait": {
        if (!Number.isInteger(a.ms) || a.ms < 0 || a.ms > 5000) return `actions[${i}]：ms 要 0-5000`;
        totalWait += a.ms;
        if (totalWait > 30000) return "actions：wait 加起来最多 30 秒";
        break;
      }
      default:
        return `actions[${i}]：不认识的 type "${a.type}"`;
    }
  }
  return null;
}

function actionArgs(a) {
  switch (a.type) {
    case "click":
      return ["mousemove", String(a.x), String(a.y), "click", "--repeat", String(a.count ?? 1), BUTTONS[a.button ?? "left"]];
    case "move":
      return ["mousemove", String(a.x), String(a.y)];
    case "drag":
      return ["mousemove", String(a.from.x), String(a.from.y), "mousedown", "1", "mousemove", "--sync", String(a.to.x), String(a.to.y), "mouseup", "1"];
    case "type":
      return ["type", "--clearmodifiers", "--delay", "15", "--", a.text];
    case "key":
      return ["key", "--clearmodifiers", a.keys];
    case "scroll": {
      const args = ["mousemove", String(a.x), String(a.y)];
      if (a.dy) args.push("click", "--repeat", String(Math.abs(a.dy)), a.dy > 0 ? "5" : "4");
      if (a.dx) args.push("click", "--repeat", String(Math.abs(a.dx)), a.dx > 0 ? "7" : "6");
      return args;
    }
  }
}

function doInput(actions) {
  return enqueueScreenInput(() => executeActionsUnlocked(actions));
}

function enqueueScreenInput(fn) {
  const screen = context.getStore();
  screen.inputQueue = screen.inputQueue.catch(() => {}).then(fn);
  return screen.inputQueue;
}

async function pasteTextUnlocked(text, pasteKeys = "ctrl+v") {
  const written = await run("xclip", ["-selection", "clipboard", "-in"], { input: text });
  if (written.code !== 0) throw new HttpError(500, "clipboard_failed", `写入剪贴板失败：${firstLine(written.err)}`);
  const read = await run("xclip", ["-selection", "clipboard", "-out"], { maxOutput: 1024 * 1024 });
  if (read.code !== 0 || read.out !== text) throw new HttpError(500, "clipboard_failed", "无法确认云桌面剪贴板内容。");
  const pasted = await run("xdotool", ["key", "--clearmodifiers", pasteKeys]);
  if (pasted.code !== 0) throw new HttpError(500, "input_failed", `粘贴失败：${firstLine(pasted.err)}`);
}

async function executeActionsUnlocked(actions) {
  for (let i = 0; i < actions.length; i++) {
    const a = actions[i];
    if (a.type === "wait") {
      await sleep(a.ms);
      continue;
    }
    if (a.type === "paste") {
      await pasteTextUnlocked(a.text, a.keys || "ctrl+v");
      continue;
    }
    if (a.type === "type" && typeof a.text === "string" && /[^\x00-\x7f]/.test(a.text)) {
      await pasteTextUnlocked(a.text, "ctrl+v");
      continue;
    }
    const r = await run("xdotool", actionArgs(a), { timeoutMs: 20000 });
    if (r.code !== 0) throw new HttpError(500, "input_failed", `actions[${i}]（${a.type}）执行失败：${firstLine(r.err || r.out)}`);
  }
}

function pasteText(text) {
  return enqueueScreenInput(() => pasteTextUnlocked(text));
}

// ---------- HTTP / WS ----------
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
  res.end(body);
}
function sendError(res, status, code, message) {
  sendJson(res, status, { error: { code, message } });
}

function readRawBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, "too_large", "请求体超过 1MB"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("error", reject);
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

async function readJson(req, limit = 1024 * 1024) {
  const buf = await readRawBody(req, limit);
  const text = buf.toString("utf8").trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "bad_json", "请求体不是合法 JSON");
  }
}

function listProfiles() {
  let dirs = [];
  try {
    dirs = fs
      .readdirSync(PROFILES_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && PROFILE_RE.test(d.name))
      .map((d) => d.name);
  } catch {}
  let metas = [];
  try {
    metas = fs
      .readdirSync(SCREEN_META_DIR, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith(".json"))
      .map((d) => d.name.slice(0, -5))
      .filter((id) => PROFILE_RE.test(id));
  } catch {}
  return [...new Set([...dirs, ...metas, ...screens.keys()])];
}

const windowController = createWindowController({
  run,
  getDisplaySize: () => ({ width, height }),
  enqueueInput: enqueueScreenInput,
  captureRawPng: screenshot,
  executeInputActionsUnlocked: executeActionsUnlocked,
  sleep,
});

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, "http://localhost");
  const pathname = reqUrl.pathname;
  const isMaster = authorized(req);
  const isDock = !isMaster && dockAuthorized(req, pathname);
  if (!isMaster && !isDock) return sendError(res, 401, "unauthorized", "缺 Bearer 令牌");
  const route = /^\/api\/screens\/([a-z0-9-]{1,64})\/(start|stop|screenshot|input|paste|browser\/(?:start|stop|focus|sync))$/.exec(pathname);
  const execRoute = /^\/api\/screens\/([^/]+)\/exec(?:\/([^/]+)\/kill)?$/.exec(pathname);
  const filesRoute = /^\/api\/screens\/([^/]+)\/files(?:\/content)?$/.exec(pathname);
  const windowRoute = matchWindowRoute(pathname);
  const keepRunningRoute = /^\/api\/screens\/([^/]+)\/keep-running$/.exec(pathname);
  const metaRoute = /^\/api\/screens\/([^/]+)\/meta$/.exec(pathname);
  const deleteRoute = /^\/api\/screens\/([^/]+)$/.exec(pathname);
  const packageDeleteRoute = /^\/api\/packages\/([^/]+)$/.exec(pathname);
  try {
    if (req.method === "GET" && pathname === "/api/health") {
      return sendJson(res, 200, {
        version,
        display: { width, height },
        browser: BROWSER,
        timezone: TZ,
        lang: { tag: LANG_SETTING.tag, locale: LANG_SETTING.LANG, acceptLanguage: LANG_SETTING.acceptLanguage },
        maxScreens: MAX_SCREENS,
        sudoAvailable,
        packagesRestore: packageManager.getRestoreState(),
        capabilities: CAPABILITIES,
        limits: { maxFileBytes: FILE_LIMITS.maxFileBytes, maxScreenFilesBytes: FILE_LIMITS.maxScreenFilesBytes },
        screens: screenList(),
      });
    }
    if (pathname === "/api/desktop-apps" || pathname.startsWith("/api/desktop-apps/")) {
      if (!isMaster) throw new HttpError(401, "unauthorized", "仅限总令牌访问");
      const handled = await handleDesktopAppsRequest(req, res, {
        pathname,
        searchParams: reqUrl.searchParams,
        readJson,
        appManager,
      });
      if (handled) return;
    }
    if (execRoute) {
      if (!isMaster) return sendError(res, 401, "unauthorized", "仅限总令牌访问");
      await handleScreenExecRequest(req, res, {
        screenId: execRoute[1],
        killExecId: execRoute[2] ?? null,
        execManager,
        profileRe: PROFILE_RE,
        readJson,
        sendJson,
        ensureScreen: (id) => ensureScreen(id, requestTimezone(req)),
        isScreenStopping: (id, s) => s.stopping || deletingScreens.has(id) || screens.get(id) !== s,
        execEnvFor: (s, extraEnv) => execEnvFor(s, extraEnv, { rejectForbiddenExtraEnv: true }),
        touch,
      });
      return;
    }
    if (filesRoute) {
      if (!isMaster) return sendError(res, 401, "unauthorized", "缺 Bearer 令牌");
      await handleScreenFilesRequest(req, res, {
        screenId: filesRoute[1],
        isContent: pathname.endsWith("/files/content"),
        searchParams: reqUrl.searchParams,
        dataDir: DATA_DIR,
        limits: FILE_LIMITS,
      });
      return;
    }
    if (windowRoute) {
      if (!isMaster) return sendError(res, 401, "unauthorized", "仅限总令牌访问");
      const id = windowRoute.screenId;
      if (!PROFILE_RE.test(id)) throw new HttpError(400, "bad_profile", "无效的屏幕 ID");
      if (windowRoute.kind === "list" && req.method === "GET") {
        const running = screens.get(id);
        if (!running || running.stopping) {
          return sendJson(res, 200, { screenRunning: false, display: { width, height }, activeWindowId: null, windows: [] });
        }
        touch(running);
        running.activeRequests++;
        try {
          await running.ready;
          const includeAll = reqUrl.searchParams.get("all") === "1" || reqUrl.searchParams.get("all") === "true";
          const result = await context.run(running, () => windowController.listWindows({ includeAll }));
          return sendJson(res, 200, result);
        } finally {
          running.activeRequests--;
          touch(running);
        }
      }
      if (req.method === "POST" && (windowRoute.kind === "focus" || windowRoute.kind === "geometry" || windowRoute.kind === "close")) {
        const s = runningScreen(id);
        s.activeRequests++;
        try {
          await s.ready;
          return await context.run(s, async () => {
            if (windowRoute.kind === "focus") return sendJson(res, 200, await windowController.focusWindow(windowRoute.rawWindowId));
            if (windowRoute.kind === "geometry") return sendJson(res, 200, await windowController.setWindowGeometry(windowRoute.rawWindowId, await readJson(req)));
            return sendJson(res, 200, await windowController.closeWindow(windowRoute.rawWindowId));
          });
        } finally {
          s.activeRequests--;
          touch(s);
        }
      }
      return sendError(res, 404, "not_found", `没有这个接口：${req.method} ${pathname}`);
    }
    if (req.method === "GET" && pathname === "/api/packages") {
      if (!isMaster) throw new HttpError(401, "unauthorized", "仅限总令牌访问");
      return sendJson(res, 200, {
        sudoAvailable,
        manifest: packageManager.readManifest(),
        restoreState: packageManager.getRestoreState(),
      });
    }
    if (req.method === "POST" && pathname === "/api/packages/restore") {
      if (!isMaster) throw new HttpError(401, "unauthorized", "仅限总令牌访问");
      const wait = reqUrl.searchParams.get("wait") === "1" || reqUrl.searchParams.get("wait") === "true";
      const alreadyRunning = packageManager.isRestoring();
      const task = packageManager.restore();
      if (wait) {
        const restoreState = await task;
        return sendJson(res, 200, { started: !alreadyRunning, restoreState });
      }
      void task.catch((error) => console.error(`desktopd: 系统包补装失败：${error.message || error}`));
      return sendJson(res, 202, { started: !alreadyRunning, restoreState: packageManager.getRestoreState() });
    }
    if (req.method === "DELETE" && packageDeleteRoute) {
      if (!isMaster) throw new HttpError(401, "unauthorized", "仅限总令牌访问");
      let pkgName;
      try {
        pkgName = decodeURIComponent(packageDeleteRoute[1]);
      } catch {
        throw new HttpError(400, "bad_package_name", "无效的包名编码");
      }
      if (!isValidPackageName(pkgName)) {
        throw new HttpError(400, "bad_package_name", `非法的系统包名：${pkgName}`);
      }
      const uninstall = reqUrl.searchParams.get("uninstall") === "1" || reqUrl.searchParams.get("uninstall") === "true";
      const result = await packageManager.removePackage(pkgName, { uninstall });
      return sendJson(res, 200, result);
    }
    if (req.method === "PUT" && keepRunningRoute) {
      if (!isMaster) throw new HttpError(401, "unauthorized", "仅限总令牌访问");
      const id = keepRunningRoute[1];
      if (!PROFILE_RE.test(id)) throw new HttpError(400, "bad_profile", "无效的屏幕 ID");
      if (deletingScreens.has(id)) throw new HttpError(409, "screen_stopping", `屏幕 ${id} 正在删除`);
      const body = await readJson(req);
      if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.keepRunning !== "boolean") {
        throw new HttpError(400, "bad_request", "keepRunning 须为布尔值");
      }
      const options = parseStartOptions(body);
      if (deletingScreens.has(id)) throw new HttpError(409, "screen_stopping", `屏幕 ${id} 正在删除`);
      const running = screens.get(id);
      if (running?.stopping) throw new HttpError(409, "screen_stopping", `屏幕 ${id} 正在停止`);
      const existingMeta = readScreenMeta(id);
      const plan = prepareScreenMeta(id, options);
      if (plan.ephemeral) {
        throw new HttpError(409, "ephemeral_keep_running_forbidden", "临时屏幕不允许开启保持运行");
      }
      const updated = writeScreenMeta(id, {
        isolated: plan.isolated,
        ephemeral: false,
        keepRunning: plan.keepRunning,
        title: plan.title,
        createdAt: existingMeta?.createdAt ?? new Date().toISOString(),
        stoppedAt: running ? null : (existingMeta?.stoppedAt ?? null),
      });
      if (running && !running.stopping) {
        running.keepRunning = updated.keepRunning;
        running.title = updated.title;
        // 关闭保持运行时重置活跃时间，从此刻起恢复正常空闲回收，不立即杀进程
        if (!updated.keepRunning) touch(running);
      }
      publish();
      return sendJson(res, 200, { id, keepRunning: updated.keepRunning });
    }
    if (req.method === "PATCH" && metaRoute) {
      const id = metaRoute[1];
      if (!PROFILE_RE.test(id)) throw new HttpError(400, "bad_profile", "无效的屏幕 ID");
      const body = await readJson(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new HttpError(400, "bad_request", "请求体须为 JSON 对象");
      }
      if (Object.hasOwn(body, "isolated") || Object.hasOwn(body, "ephemeral")) {
        throw new HttpError(400, "immutable_field", "isolated 和 ephemeral 创建后不可修改");
      }
      if (Object.hasOwn(body, "title") && body.title !== null && body.title !== undefined && typeof body.title !== "string") {
        throw new HttpError(400, "bad_request", "title 须为字符串或 null");
      }
      const { exists: profileExists } = resolveSafeProfileDir(id);
      const existingMeta = readScreenMeta(id);
      const running = screens.get(id);
      if (!existingMeta && !profileExists && !running) {
        throw new HttpError(404, "not_found", `屏幕 ${id} 不存在`);
      }
      const title = Object.hasOwn(body, "title")
        ? normalizeTitle(body.title)
        : (existingMeta ? existingMeta.title : (running?.title ?? null));
      const updated = writeScreenMeta(id, {
        isolated: existingMeta ? existingMeta.isolated : Boolean(running?.isolated),
        ephemeral: existingMeta ? existingMeta.ephemeral : Boolean(running?.ephemeral),
        keepRunning: existingMeta ? Boolean(existingMeta.keepRunning) : Boolean(running?.keepRunning),
        title,
        createdAt: existingMeta?.createdAt ?? new Date().toISOString(),
        stoppedAt: running ? null : (existingMeta?.stoppedAt ?? null),
      });
      if (running) running.title = updated.title;
      return sendJson(res, 200, { isolated: updated.isolated, ephemeral: updated.ephemeral, title: updated.title });
    }
    if (req.method === "DELETE" && deleteRoute) {
      const id = deleteRoute[1];
      const force = reqUrl.searchParams.get("force") === "1" || reqUrl.searchParams.get("force") === "true";
      const result = await deleteScreen(id, { force });
      return sendJson(res, 200, result);
    }
    if (route) {
      const [, id, action] = route;
      if (req.method === "POST" && action === "start") {
        const options = parseStartOptions(await readJson(req));
        const s = await ensureScreen(id, requestTimezone(req), options);
        // ensureScreen 返回到这里之间有事件循环空档：并发停屏/删屏可能已介入，
        // 此时不能误报成功，统一按 409 拒绝。
        if (s.stopping || deletingScreens.has(id) || screens.get(id) !== s) {
          throw new HttpError(409, "screen_stopping", `屏幕 ${id} 正在停止或删除`);
        }
        return sendJson(res, 200, {});
      }
      if (req.method === "POST" && action === "stop") {
        const body = await readJson(req);
        const force = reqUrl.searchParams.get("force") === "1" || reqUrl.searchParams.get("force") === "true" || body?.force === true;
        await stopScreen(id, false, { force });
        return sendJson(res, 200, {});
      }
      if (req.method === "POST" && action === "browser/start") {
        let options = {};
        if (isDock) {
          const raw = await readRawBody(req);
          if (raw.length > 0) throw new HttpError(403, "forbidden", "dock 令牌调用 browser/start 仅允许空请求体");
        } else {
          options = parseStartOptions(await readJson(req));
        }
        const s = await ensureScreen(id, requestTimezone(req), options);
        if (s.stopping || deletingScreens.has(id) || screens.get(id) !== s) {
          throw new HttpError(409, "screen_stopping", `屏幕 ${id} 正在停止或删除`);
        }
        s.activeRequests++;
        try {
          await context.run(s, () => ensureBrowser(id, s.isolated));
          // 浏览器就绪期间同样可能被并发停屏/删屏介入，复检后再决定返回码。
          if (s.stopping || deletingScreens.has(id) || screens.get(id) !== s) {
            throw new HttpError(409, "screen_stopping", `屏幕 ${id} 正在停止或删除`);
          }
          return sendJson(res, 200, { cdp: `/cdp/${id}` });
        } finally {
          s.activeRequests--;
          touch(s);
        }
      }
      const s = runningScreen(id);
      s.activeRequests++;
      try {
        await s.ready;
        return await context.run(s, async () => {
          if (req.method === "GET" && action === "screenshot") {
            if (!isMaster) return sendError(res, 401, "unauthorized", "仅限总令牌访问");
            const { png, meta } = await windowController.captureScreenshot(reqUrl.searchParams);
            res.writeHead(200, {
              "content-type": "image/png",
              "x-hob-screenshot-meta": encodeHeaderJson(meta),
            });
            return res.end(png);
          }
          if (req.method === "POST" && action === "paste") {
            const body = await readJson(req);
            if (typeof body?.text !== "string" || !body.text || body.text.includes("\0") || Buffer.byteLength(body.text) > 512 * 1024) {
              return sendError(res, 400, "bad_request", "文字须为非空文本，且不能超过 512KB 或包含空字符。");
            }
            await pasteText(body.text);
            return sendJson(res, 200, {});
          }
          if (req.method === "POST" && action === "input") {
            if (!isMaster) return sendError(res, 401, "unauthorized", "仅限总令牌访问");
            const body = await readJson(req);
            await windowController.executeInput(body);
            touch(s);
            return sendJson(res, 200, {});
          }
          if (req.method === "POST" && action === "browser/stop") { await stopBrowser(id); return sendJson(res, 200, {}); }
          if (req.method === "POST" && action === "browser/sync") {
            if (s.isolated || browsers.get(id)?.isolated) {
              return sendJson(res, 200, { cookies: 0, skipped: true });
            }
            const entry = browsers.get(id);
            if (!entry || !entry.settledOk) throw new HttpError(404, "not_running", `浏览器 ${id} 没有可同步的自动化连接`);
            const cookies = await syncBrowserCookies(id, entry, "sync");
            return sendJson(res, 200, { cookies });
          }
          if (req.method === "POST" && action === "browser/focus") { await focusBrowser(id); return sendJson(res, 200, {}); }
          return sendError(res, 404, "not_found", "没有这个接口");
        });
      } finally {
        s.activeRequests--;
        touch(s);
      }
    }
    return sendError(res, 404, "not_found", `没有这个接口：${req.method} ${pathname}`);
  } catch (e) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (e instanceof HttpError || e instanceof ScreenFileError || e instanceof DesktopAppError || e instanceof ExecError || e instanceof WindowError) {
      return sendError(res, e.status, e.code, e.message);
    }
    if (e instanceof PackageError) {
      const status = e.code === "bad_package_name" || e.code === "invalid_path" || e.code === "bad_request"
        ? 400
        : e.code === "sudo_unavailable"
          ? 403
          : 500;
      return sendError(res, status, e.code, e.message);
    }
    console.error("desktopd:", e);
    return sendError(res, 500, "internal", String(e.message || e));
  }
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 * 1024 });

server.on("upgrade", (req, socket, head) => {
  const deny = (status, message) => {
    socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  };
  if (!authorized(req)) return deny(401, "Unauthorized");
  const pathname = new URL(req.url, "http://localhost").pathname;
  if (pathname === "/api/events") {
    wss.handleUpgrade(req, socket, head, (ws) => {
      eventClients.add(ws);
      ws.send(JSON.stringify({ type: "screens", screens: screenList() }));
      ws.on("close", () => eventClients.delete(ws));
      ws.on("error", () => {});
    });
    return;
  }
  const vncM = /^\/vnc\/([a-z0-9-]{1,64})$/.exec(pathname);
  if (vncM) {
    const s = screens.get(vncM[1]);
    if (!s || s.stopping) return deny(404, "Not Found");
    wss.handleUpgrade(req, socket, head, (ws) => {
      attachViewer(s, ws, isPreview(req));
      pipeVnc(ws, s.vncPort);
    });
    return;
  }
  const cdpM = /^\/cdp\/([a-z0-9-]{1,64})$/.exec(pathname);
  if (!cdpM) return deny(404, "Not Found");
  const entry = browsers.get(cdpM[1]);
  const screen = screens.get(cdpM[1]);
  if (!entry || !entry.settledOk || !screen || screen.stopping) return deny(404, "Not Found");
  const upstream = new WebSocket(`ws://127.0.0.1:${entry.port}${entry.wsPath}`, { perMessageDeflate: false });
  upstream.on("open", () => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      screen.cdpClients++; screen.sockets.add(ws); touch(screen);
      ws.on("close", () => { screen.cdpClients--; screen.sockets.delete(ws); touch(screen); });
      relayWs(ws, upstream);
    });
  });
  upstream.on("error", () => deny(502, "Bad Gateway"));
});

// RFB 字节流透传（语义同 websockify）
// RFB 字节流透传（语义同 websockify）。
// 一个例外：客户端→服务端方向的 SetEncodings 里滤掉 ExtendedDesktopSize(-308)。
// Debian bookworm 的 TigerVNC 1.12.0 收到它后就一个 framebuffer 更新都不发（实测复现），
// 而 noVNC 默认会宣告它；它只用于 resizeSession，去掉不影响观看。
const ENC_EXTENDED_DESKTOP_SIZE = -308;
function createSetEncodingsFilter() {
  let pending = Buffer.alloc(0);
  let seen = 0;
  let version = Buffer.alloc(0);
  let handshakeLength = 14; // RFB 3.7/3.8：版本、安全选择、ClientInit
  const FIXED_LEN = { 0: 20, 3: 10, 4: 8, 5: 6, 150: 10, 255: 12 };
  return (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    const out = [];
    if (seen < 12) {
      const n = Math.min(12 - seen, pending.length);
      const part = pending.subarray(0, n);
      version = Buffer.concat([version, part]);
      out.push(part);
      pending = pending.subarray(n);
      seen += n;
      if (seen < 12) return out;
      if (version.toString("ascii") === "RFB 003.003\n") handshakeLength = 13;
    }
    if (seen < handshakeLength) {
      const n = Math.min(handshakeLength - seen, pending.length);
      out.push(pending.subarray(0, n));
      pending = pending.subarray(n);
      seen += n;
      if (seen < handshakeLength) return out;
    }
    let cur = 0;
    while (cur < pending.length) {
      const type = pending[cur];
      let len = FIXED_LEN[type];
      if (type === 5) {
        len = pointerEventLength(pending, cur);
        if (len === undefined) break;
      }
      if (type === 2) {
        if (pending.length < cur + 4) break;
        len = 4 + pending.readUInt16BE(cur + 2) * 4;
      }
      if (type === 6) {
        if (pending.length < cur + 8) break;
        // 扩展剪贴板用负的有符号长度表示压缩载荷。
        len = 8 + Math.abs(pending.readInt32BE(cur + 4));
        if (len > 1024 * 1024) throw new Error("VNC 剪贴板消息过大");
      }
      if (type === 248) {
        if (pending.length < cur + 9) break;
        len = 9 + pending[cur + 8];
      }
      if (type === 251) {
        if (pending.length < cur + 8) break;
        len = 8 + pending[cur + 6] * 16;
      }
      if (len === undefined) throw new Error(`不支持的 VNC 客户端消息类型 ${type}`);
      if (pending.length < cur + len) break;
      const msg = pending.slice(cur, cur + len);
      if (type === 2) {
        const count = msg.readUInt16BE(2);
        const keep = [];
        for (let i = 0; i < count; i++) {
          const enc = msg.readInt32BE(4 + i * 4);
          if (enc !== ENC_EXTENDED_DESKTOP_SIZE) keep.push(enc);
        }
        if (keep.length !== count) {
          const rewritten = Buffer.alloc(4 + keep.length * 4);
          rewritten[0] = 2;
          rewritten.writeUInt16BE(keep.length, 2);
          keep.forEach((e, i) => rewritten.writeInt32BE(e, 4 + i * 4));
          out.push(rewritten);
        } else {
          out.push(msg);
        }
      } else {
        out.push(msg);
      }
      cur += len;
    }
    pending = pending.slice(cur);
    return out;
  };
}

function pipeVnc(ws, vncPort) {
  const rfb = net.connect(vncPort, "127.0.0.1");
  const filter = createSetEncodingsFilter();
  ws.on("error", () => rfb.destroy());
  rfb.on("error", () => ws.close(1011, "VNC 不可用"));
  ws.on("message", (data) => {
    try {
      for (const piece of filter(Buffer.from(data))) {
        if (piece.length && !rfb.write(piece)) ws.pause();
      }
    } catch (e) {
      console.error(`desktopd: VNC 协议错误：${e.message}`);
      ws.close(1002, "不支持的 VNC 消息");
      rfb.destroy();
    }
  });
  rfb.on("drain", () => ws.resume());
  rfb.on("data", (chunk) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(chunk, { binary: true });
    if (ws.bufferedAmount > 32 * 1024 * 1024) rfb.pause();
  });
  ws._socket?.on("drain", () => rfb.resume());
  ws.on("close", () => rfb.destroy());
  rfb.on("close", () => {
    try {
      ws.close();
    } catch {}
  });
}

function relayWs(a, b) {
  const aOnMessage = (data, isBinary) => {
    b.send(data, { binary: isBinary });
    if (b.bufferedAmount > 64 * 1024 * 1024) a.pause();
  };
  a.on("message", aOnMessage);
  b.on("message", (data, isBinary) => {
    a.send(data, { binary: isBinary });
    if (a.bufferedAmount > 64 * 1024 * 1024) b.pause();
  });
  // ws 的底层 socket 在 _socket 上（open/connection 回调时已可用）
  b._socket?.on("drain", () => a.resume());
  a._socket?.on("drain", () => b.resume());
  const bye = () => {
    try {
      a.close();
    } catch {}
    try {
      b.close();
    } catch {}
  };
  a.on("close", bye);
  b.on("close", bye);
  a.on("error", bye);
  b.on("error", bye);
}

// ---------- 停止 ----------
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("desktopd: 收到停止信号，关闭中");
  server.close();
  Promise.allSettled([execManager.killAll(), appManager.shutdown(), windowController.close()])
    .then(() => Promise.all([...screens.keys()].map((id) => stopScreen(id, false, { internal: true }))))
    .catch(console.error)
    .finally(() => process.exit(0));
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

// ---------- main ----------
sudoAvailable = await probeSudoAvailable();
console.log(`desktopd ${version}：display ${width}x${height}，TZ=${TZ}，语言 ${LANG_SETTING.tag}（${LANG_SETTING.LANG}${LANG_SETTING.generated ? "，本次生成" : ""}），数据目录 ${DATA_DIR}，sudo=${sudoAvailable ? "可用" : "不可用"}`);
await new Promise((resolve) => server.listen(PORT, "0.0.0.0", resolve));
console.log(`desktopd: 监听 0.0.0.0:${PORT}（访问控制靠令牌；映射到哪个接口由部署方决定）`);
const bootPackagesTask = packageManager
  .reconcileOnBoot({ autoRestore: AUTO_RESTORE_PACKAGES })
  .catch((error) => console.error(`desktopd: 启动自动补装系统包失败：${error.message || error}`));
void bootPackagesTask
  .then(() => appManager.startAutostartApps())
  .catch((error) => console.error(`desktopd: 启动自动拉起常驻应用失败：${error.message || error}`));
void gcOrphanEphemeralScreens().catch((error) => console.error(`desktopd: 孤儿临时屏清理失败：${error.message || error}`));
