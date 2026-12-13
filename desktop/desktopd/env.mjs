// 桌面子进程环境隔离与 sudo 可用性探测。
// 拆分两条隔离路径：
// - screenExecEnv(screen, extraEnv?)：用于浏览器、openbox、X11 工具、命令执行与常驻桌面应用，
//   彻底剥离 DESKTOP_TOKEN / DESKTOP_DOCK_TOKEN / 全部内部 DESKTOP_* 及 HOB_* 前缀变量；
// - dockChildEnv(screen)：仅限 tint2（dock 进程），在脱敏基础上额外注入本屏 DESKTOP_DOCK_TOKEN 与 DESKTOP_PORT。
import path from "node:path";
import { execFile } from "node:child_process";

export const DEFAULT_RUNTIME_DIR = "/tmp/runtime-hob";
export const STANDARD_SYSTEM_PATHS = [
  "/usr/local/sbin",
  "/usr/local/bin",
  "/usr/sbin",
  "/usr/bin",
  "/sbin",
  "/bin",
];

export const STRIPPED_ENV_KEYS = new Set([
  "DESKTOP_TOKEN",
  "DESKTOP_TOKEN_EXPORT",
  "DESKTOP_DOCK_TOKEN",
  "DESKTOP_PORT",
  "DESKTOP_DATA",
  "DESKTOP_ASSETS",
  "DESKTOP_ALLOW_SUDO",
  "DESKTOP_AUTO_RESTORE_PACKAGES",
  "DESKTOP_RUNTIME_DIR",
  "DESKTOP_MAX_SCREENS",
  "DESKTOP_IDLE_MINUTES",
  "DESKTOP_EPHEMERAL_ORPHAN_MINUTES",
  "DESKTOP_RESOLUTION",
  "DESKTOP_BROWSER",
  "DESKTOP_LANG",
]);

export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const DEFAULT_NO_PROXY = "localhost,127.0.0.1,::1";
const PROXY_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"];

export function parseBoolEnv(raw, defaultValue = true) {
  if (raw === undefined || raw === null || raw === "") return defaultValue;
  const v = String(raw).trim().toLowerCase();
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  return defaultValue;
}

export function isStrippedBaseEnvKey(key) {
  if (typeof key !== "string" || !key) return true;
  return STRIPPED_ENV_KEYS.has(key) || /^DESKTOP_/i.test(key) || /^HOB_/i.test(key);
}

export function isForbiddenExtraEnvKey(key) {
  if (typeof key !== "string" || !ENV_NAME_RE.test(key)) return true;
  if (isStrippedBaseEnvKey(key)) return true;
  if (key === "PATH") return true;
  return false;
}

export function validateExtraEnv(extraEnv) {
  if (extraEnv === undefined || extraEnv === null) return { ok: true, env: {} };
  if (typeof extraEnv !== "object" || Array.isArray(extraEnv)) {
    return { ok: false, key: null, reason: "env 须为键值对对象" };
  }
  const clean = {};
  for (const [key, value] of Object.entries(extraEnv)) {
    if (!ENV_NAME_RE.test(key)) {
      return { ok: false, key, reason: `非法的环境变量名 "${key}"` };
    }
    if (isForbiddenExtraEnvKey(key)) {
      return { ok: false, key, reason: `禁止在 env 中覆盖或注入敏感键 "${key}"` };
    }
    if (typeof value !== "string" || value.includes("\0")) {
      return { ok: false, key, reason: `环境变量 "${key}" 的值须为不含空字符的字符串` };
    }
    clean[key] = value;
  }
  return { ok: true, env: clean };
}

export function buildPersistentPath({ dataDir = "/data", basePath = "" } = {}) {
  const homeLocalBin = path.join(dataDir, "home", ".local", "bin");
  const appsBin = path.join(dataDir, "apps", "bin");
  const parts = [homeLocalBin, appsBin];
  if (typeof basePath === "string" && basePath) {
    for (const seg of basePath.split(":")) {
      if (seg) parts.push(seg);
    }
  }
  for (const sys of STANDARD_SYSTEM_PATHS) parts.push(sys);
  const seen = new Set();
  const out = [];
  for (const p of parts) {
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  return out.join(":");
}

function sanitizeProxyEnvUrl(raw) {
  const url = String(raw ?? "").trim();
  if (!url) return "";
  if (/[\s\0\r\n]/.test(url)) {
    throw new Error("屏幕进程环境变量不允许注入非法的代理地址");
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("屏幕进程环境变量不允许注入非法的代理地址");
  }
  if (parsed.username || parsed.password) {
    throw new Error("屏幕进程环境变量不允许注入带凭据的代理地址");
  }
  return url;
}

function applyProxyEnv(env, proxy) {
  if (proxy === null || proxy === false || (proxy && typeof proxy === "object" && proxy.enabled === false)) {
    for (const k of PROXY_KEYS) delete env[k];
    return;
  }
  if (typeof proxy === "string" && proxy.trim()) {
    const url = sanitizeProxyEnvUrl(proxy);
    env.HTTP_PROXY = url;
    env.HTTPS_PROXY = url;
    env.ALL_PROXY = url;
    env.http_proxy = url;
    env.https_proxy = url;
    env.all_proxy = url;
    env.NO_PROXY = DEFAULT_NO_PROXY;
    env.no_proxy = DEFAULT_NO_PROXY;
    return;
  }
  if (proxy && typeof proxy === "object") {
    const http = proxy.http ?? proxy.HTTP_PROXY;
    const https = proxy.https ?? proxy.HTTPS_PROXY;
    const all = proxy.all ?? proxy.ALL_PROXY;
    const noProxy = proxy.noProxy ?? proxy.NO_PROXY;
    let setAny = false;
    if (typeof http === "string" && http.trim()) {
      const clean = sanitizeProxyEnvUrl(http);
      env.HTTP_PROXY = clean;
      env.http_proxy = clean;
      setAny = true;
    }
    if (typeof https === "string" && https.trim()) {
      const clean = sanitizeProxyEnvUrl(https);
      env.HTTPS_PROXY = clean;
      env.https_proxy = clean;
      setAny = true;
    }
    if (typeof all === "string" && all.trim()) {
      const clean = sanitizeProxyEnvUrl(all);
      env.ALL_PROXY = clean;
      env.all_proxy = clean;
      setAny = true;
    }
    if (typeof noProxy === "string" && noProxy.trim()) {
      env.NO_PROXY = noProxy.trim();
      env.no_proxy = noProxy.trim();
    } else if (setAny) {
      env.NO_PROXY = DEFAULT_NO_PROXY;
      env.no_proxy = DEFAULT_NO_PROXY;
    }
  }
}

/**
 * 构造屏幕内普通进程环境（浏览器、openbox、X11 工具、命令执行、托管应用）。
 * 绝不包含 DESKTOP_TOKEN、DESKTOP_DOCK_TOKEN、内部 DESKTOP_* 及任何 HOB_* 变量。
 */
export function screenExecEnv(screen, extraEnv, opts = {}) {
  const {
    baseEnv = process.env,
    dataDir = "/data",
    runtimeDir = DEFAULT_RUNTIME_DIR,
    tz = "UTC",
    lang = { LANG: "zh_CN.UTF-8", LANGUAGE: "zh_CN:zh" },
    user = "hob",
    shell = "/bin/bash",
    rejectForbiddenExtraEnv = false,
  } = opts;

  const env = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value === undefined) continue;
    if (isStrippedBaseEnvKey(key)) continue;
    if (key === "DBUS_SESSION_BUS_ADDRESS") continue;
    env[key] = value;
  }

  const homeDir = path.join(dataDir, "home");
  const effectiveRuntimeDir = screen?.runtimeDir || runtimeDir || DEFAULT_RUNTIME_DIR;

  env.HOME = homeDir;
  env.USER = user;
  env.LOGNAME = user;
  env.SHELL = shell;
  env.XDG_RUNTIME_DIR = effectiveRuntimeDir;
  env.XDG_CONFIG_HOME = path.join(homeDir, ".config");
  env.XDG_DATA_HOME = path.join(homeDir, ".local", "share");
  env.XDG_CACHE_HOME = path.join(homeDir, ".cache");
  env.APPIMAGE_EXTRACT_AND_RUN = "1";
  env.npm_config_prefix = path.join(homeDir, ".local");
  env.PATH = buildPersistentPath({ dataDir, basePath: baseEnv?.PATH || "" });
  env.TZ = screen?.timezone || tz;
  const effectiveLang = screen?.langSetting || (screen?.lang && typeof screen.lang === "object" ? screen.lang : null) || screen?.locale || lang;
  env.LANG = effectiveLang?.LANG || "zh_CN.UTF-8";
  env.LANGUAGE = effectiveLang?.LANGUAGE || "zh_CN:zh";

  if (screen?.display) env.DISPLAY = screen.display;
  else delete env.DISPLAY;

  if (screen?.id) env.DESKTOP_SCREEN = screen.id;
  else delete env.DESKTOP_SCREEN;

  if (screen?.dbusAddress) env.DBUS_SESSION_BUS_ADDRESS = screen.dbusAddress;
  else delete env.DBUS_SESSION_BUS_ADDRESS;

  // 每屏代理（仅本地回环无凭据地址）与每屏文件交换目录
  if (screen && Object.hasOwn(screen, "proxy")) {
    applyProxyEnv(env, screen.proxy);
  } else if (typeof screen?.localProxyUrl === "string" && screen.localProxyUrl.trim()) {
    applyProxyEnv(env, screen.localProxyUrl);
  }
  if (typeof screen?.filesDir === "string" && screen.filesDir.trim()) {
    env.DESKTOP_FILES_DIR = screen.filesDir.trim();
  }

  if (extraEnv !== undefined && extraEnv !== null) {
    if (typeof extraEnv !== "object" || Array.isArray(extraEnv)) {
      if (rejectForbiddenExtraEnv) throw new Error("env 须为键值对对象");
    } else {
      for (const [key, value] of Object.entries(extraEnv)) {
        if (isForbiddenExtraEnvKey(key)) {
          if (rejectForbiddenExtraEnv) throw new Error(`禁止在 env 中覆盖或注入敏感键 "${key}"`);
          continue;
        }
        if (typeof value !== "string" || value.includes("\0")) {
          if (rejectForbiddenExtraEnv) throw new Error(`环境变量 "${key}" 的值非法`);
          continue;
        }
        env[key] = value;
      }
    }
  }

  // 防御性终检：严禁敏感键残留在屏幕进程环境中
  for (const key of Object.keys(env)) {
    if (key === "DESKTOP_SCREEN" || key === "DESKTOP_FILES_DIR") continue;
    if (isStrippedBaseEnvKey(key)) delete env[key];
  }

  return env;
}

/**
 * 仅限 tint2（dock 进程）使用的环境：包含本屏最小权限的 DESKTOP_DOCK_TOKEN 与 DESKTOP_PORT，
 * 仍彻底剥离总令牌 DESKTOP_TOKEN 及全部 HOB_* 内部变量。
 */
export function dockChildEnv(screen, opts = {}) {
  const env = screenExecEnv(screen, undefined, opts);
  env.DESKTOP_DOCK_TOKEN = typeof opts.dockToken === "string" ? opts.dockToken : "";
  env.DESKTOP_PORT = String(opts.port ?? 6080);
  return env;
}

/**
 * 探测当前容器环境是否允许免密 sudo（sudo -n true）。永不抛错、不阻塞启动失败。
 */
export function probeSudoAvailable({ execFileFn = execFile, timeoutMs = 2000, pathEnv } = {}) {
  return new Promise((resolve) => {
    try {
      const cleanPath = pathEnv ?? process.env.PATH ?? STANDARD_SYSTEM_PATHS.join(":");
      execFileFn(
        "sudo",
        ["-n", "true"],
        { timeout: timeoutMs, env: { PATH: cleanPath, LANG: "C" } },
        (err) => resolve(!err),
      );
    } catch {
      resolve(false);
    }
  });
}
