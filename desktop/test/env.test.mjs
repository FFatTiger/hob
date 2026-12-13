import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_NO_PROXY,
  DEFAULT_RUNTIME_DIR,
  buildPersistentPath,
  dockChildEnv,
  isForbiddenExtraEnvKey,
  probeSudoAvailable,
  screenExecEnv,
  validateExtraEnv,
} from "../desktopd/env.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const BASE_DIRTY_ENV = {
  PATH: "/usr/local/bin:/usr/bin:/bin",
  DESKTOP_TOKEN: "master-token-must-never-leak",
  DESKTOP_TOKEN_EXPORT: "/shared/desktop-token",
  DESKTOP_DOCK_TOKEN: "stale-dock-token",
  DESKTOP_PORT: "6080",
  DESKTOP_DATA: "/data",
  DESKTOP_ASSETS: "/app/desktop",
  DESKTOP_ALLOW_SUDO: "1",
  DESKTOP_AUTO_RESTORE_PACKAGES: "1",
  DESKTOP_MAX_SCREENS: "6",
  DESKTOP_IDLE_MINUTES: "30",
  DESKTOP_EPHEMERAL_ORPHAN_MINUTES: "60",
  DESKTOP_CUSTOM_INTERNAL: "secret",
  HOB_DESKTOP_TOKEN: "hob-desktop-secret",
  HOB_KIOKU_API_KEY: "kioku-secret",
  HOB_PASSWORD: "hob-password",
  hob_lowercase_secret: "lower-secret",
  DBUS_SESSION_BUS_ADDRESS: "unix:path=/foreign/host-dbus.sock",
  SAFE_KEEP: "hello",
};

test("screenExecEnv 彻底剥离 DESKTOP_* / HOB_* / 旧 DBUS，并注入标准持久环境", () => {
  const env = screenExecEnv(
    {
      id: "main",
      display: ":1",
      timezone: "Asia/Shanghai",
      dbusAddress: "unix:path=/tmp/runtime-hob/dbus-main.sock",
    },
    { MY_APP_FLAG: "on" },
    {
      baseEnv: BASE_DIRTY_ENV,
      dataDir: "/data",
      runtimeDir: DEFAULT_RUNTIME_DIR,
      tz: "UTC",
      lang: { LANG: "zh_CN.UTF-8", LANGUAGE: "zh_CN:zh" },
    },
  );

  // 绝不能包含任何敏感键或 HOB_* 前缀
  for (const key of [
    "DESKTOP_TOKEN",
    "DESKTOP_TOKEN_EXPORT",
    "DESKTOP_DOCK_TOKEN",
    "DESKTOP_PORT",
    "DESKTOP_DATA",
    "DESKTOP_ASSETS",
    "DESKTOP_ALLOW_SUDO",
    "DESKTOP_AUTO_RESTORE_PACKAGES",
    "DESKTOP_MAX_SCREENS",
    "DESKTOP_CUSTOM_INTERNAL",
    "HOB_DESKTOP_TOKEN",
    "HOB_KIOKU_API_KEY",
    "HOB_PASSWORD",
    "hob_lowercase_secret",
  ]) {
    assert.equal(Object.hasOwn(env, key), false, `不应泄露 ${key}`);
  }
  for (const k of Object.keys(env)) {
    assert.equal(/^HOB_/i.test(k), false, `不应包含 HOB_* 前缀键 ${k}`);
  }

  assert.equal(env.DISPLAY, ":1");
  assert.equal(env.DESKTOP_SCREEN, "main");
  assert.equal(env.DBUS_SESSION_BUS_ADDRESS, "unix:path=/tmp/runtime-hob/dbus-main.sock");
  assert.equal(env.XDG_RUNTIME_DIR, "/tmp/runtime-hob");
  assert.equal(env.HOME, "/data/home");
  assert.equal(env.USER, "hob");
  assert.equal(env.LOGNAME, "hob");
  assert.equal(env.SHELL, "/bin/bash");
  assert.equal(env.XDG_CONFIG_HOME, "/data/home/.config");
  assert.equal(env.XDG_DATA_HOME, "/data/home/.local/share");
  assert.equal(env.XDG_CACHE_HOME, "/data/home/.cache");
  assert.equal(env.APPIMAGE_EXTRACT_AND_RUN, "1");
  assert.equal(env.npm_config_prefix, "/data/home/.local");
  assert.equal(env.TZ, "Asia/Shanghai");
  assert.equal(env.LANG, "zh_CN.UTF-8");
  assert.equal(env.LANGUAGE, "zh_CN:zh");
  assert.equal(env.SAFE_KEEP, "hello");
  assert.equal(env.MY_APP_FLAG, "on");
  assert.ok(env.PATH.startsWith("/data/home/.local/bin:/data/apps/bin:"));
  assert.ok(env.PATH.includes("/usr/bin"));
  assert.ok(env.PATH.includes("/bin"));
});

test("screenExecEnv 未配置 screen.dbusAddress 时不继承外部 DBUS_SESSION_BUS_ADDRESS", () => {
  const env = screenExecEnv({ id: "s1", display: ":2" }, undefined, { baseEnv: BASE_DIRTY_ENV });
  assert.equal(Object.hasOwn(env, "DBUS_SESSION_BUS_ADDRESS"), false);
});

test("screenExecEnv 支持 Track A 代理与文件目录预留，并能显式清空代理", () => {
  const withProxy = screenExecEnv(
    {
      id: "s-proxy",
      display: ":3",
      proxy: { http: "http://127.0.0.1:7890", https: "http://127.0.0.1:7890", noProxy: "127.0.0.1,localhost,.internal" },
      filesDir: "/data/files/s-proxy",
    },
    undefined,
    { baseEnv: BASE_DIRTY_ENV },
  );
  assert.equal(withProxy.HTTP_PROXY, "http://127.0.0.1:7890");
  assert.equal(withProxy.https_proxy, "http://127.0.0.1:7890");
  assert.equal(withProxy.NO_PROXY, "127.0.0.1,localhost,.internal");
  assert.equal(withProxy.DESKTOP_FILES_DIR, "/data/files/s-proxy");

  const clearedProxy = screenExecEnv(
    { id: "s-direct", display: ":4", proxy: null },
    undefined,
    { baseEnv: { ...BASE_DIRTY_ENV, HTTP_PROXY: "http://inherited:8080", https_proxy: "http://inherited:8080" } },
  );
  assert.equal(Object.hasOwn(clearedProxy, "HTTP_PROXY"), false);
  assert.equal(Object.hasOwn(clearedProxy, "https_proxy"), false);
});

test("extraEnv 禁止注入敏感键、覆盖 DESKTOP_* / HOB_* / PATH 或非法变量名", () => {
  const maliciousExtra = {
    DESKTOP_TOKEN: "injected-master",
    DESKTOP_DOCK_TOKEN: "injected-dock",
    DESKTOP_SCREEN: "hijacked-screen",
    DESKTOP_FILES_DIR: "/etc",
    HOB_SECRET: "injected-hob",
    PATH: "/tmp/evil-only",
    "BAD-NAME": "1",
    NULL_VAL: "abc\0def",
    GOOD_KEY: "safe-value",
  };

  // 默认模式：防御性剥离敏感键，保留合法键与完整 PATH
  const env = screenExecEnv({ id: "main", display: ":1" }, maliciousExtra, { baseEnv: BASE_DIRTY_ENV });
  assert.equal(Object.hasOwn(env, "DESKTOP_TOKEN"), false);
  assert.equal(Object.hasOwn(env, "DESKTOP_DOCK_TOKEN"), false);
  assert.equal(Object.hasOwn(env, "HOB_SECRET"), false);
  assert.equal(Object.hasOwn(env, "BAD-NAME"), false);
  assert.equal(Object.hasOwn(env, "NULL_VAL"), false);
  assert.equal(env.DESKTOP_SCREEN, "main");
  assert.equal(Object.hasOwn(env, "DESKTOP_FILES_DIR"), false);
  assert.notEqual(env.PATH, "/tmp/evil-only");
  assert.ok(env.PATH.startsWith("/data/home/.local/bin:/data/apps/bin:"));
  assert.equal(env.GOOD_KEY, "safe-value");

  // 严格模式（供 P2B-2 HTTP 参数校验）：拒绝敏感键
  assert.throws(
    () => screenExecEnv({ id: "main" }, { DESKTOP_TOKEN: "x" }, { baseEnv: BASE_DIRTY_ENV, rejectForbiddenExtraEnv: true }),
    /敏感键/,
  );
  assert.throws(
    () => screenExecEnv({ id: "main" }, { PATH: "/tmp/x" }, { baseEnv: BASE_DIRTY_ENV, rejectForbiddenExtraEnv: true }),
    /敏感键/,
  );
  assert.equal(isForbiddenExtraEnvKey("DESKTOP_DOCK_TOKEN"), true);
  assert.equal(isForbiddenExtraEnvKey("HOB_API_KEY"), true);
  assert.equal(isForbiddenExtraEnvKey("PATH"), true);
  assert.equal(isForbiddenExtraEnvKey("CUSTOM_OK"), false);

  assert.equal(validateExtraEnv({ CUSTOM_OK: "1" }).ok, true);
  assert.equal(validateExtraEnv({ HOB_ANY: "1" }).ok, false);
  assert.equal(validateExtraEnv({ DESKTOP_PORT: "9999" }).ok, false);
});

test("dockChildEnv 仅向 tint2 注入本屏 DESKTOP_DOCK_TOKEN 与 DESKTOP_PORT，仍剥离总令牌与 HOB_*", () => {
  const env = dockChildEnv(
    { id: "work", display: ":2", dbusAddress: "unix:path=/tmp/runtime-hob/dbus-work.sock" },
    {
      baseEnv: BASE_DIRTY_ENV,
      dockToken: "dock-only-hmac",
      port: 6080,
    },
  );
  assert.equal(env.DESKTOP_DOCK_TOKEN, "dock-only-hmac");
  assert.equal(env.DESKTOP_PORT, "6080");
  assert.equal(env.DESKTOP_SCREEN, "work");
  assert.equal(env.DISPLAY, ":2");
  assert.equal(env.DBUS_SESSION_BUS_ADDRESS, "unix:path=/tmp/runtime-hob/dbus-work.sock");
  assert.equal(Object.hasOwn(env, "DESKTOP_TOKEN"), false);
  assert.equal(Object.hasOwn(env, "DESKTOP_TOKEN_EXPORT"), false);
  assert.equal(Object.hasOwn(env, "DESKTOP_ALLOW_SUDO"), false);
  assert.equal(Object.hasOwn(env, "HOB_DESKTOP_TOKEN"), false);
  assert.equal(Object.hasOwn(env, "HOB_KIOKU_API_KEY"), false);
});

test("buildPersistentPath 去重并保持持久用户目录优先", () => {
  const p = buildPersistentPath({
    dataDir: "/data",
    basePath: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  });
  assert.equal(
    p,
    "/data/home/.local/bin:/data/apps/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  );
});

test("所有非浏览器 dock 启动器均清除 DESKTOP_DOCK_TOKEN，且 files.desktop 保留 DESKTOP_FILES_DIR", (t) => {
  const appsDir = path.resolve(__dirname, "../dock/applications");
  for (const name of ["terminal.desktop", "files.desktop", "editor.desktop", "images.desktop", "calculator.desktop"]) {
    const content = fs.readFileSync(path.join(appsDir, name), "utf8");
    assert.match(content, /^Exec=env -u DESKTOP_DOCK_TOKEN /m, `${name} 应通过 env -u DESKTOP_DOCK_TOKEN 清除令牌`);
  }
  const browserContent = fs.readFileSync(path.join(appsDir, "browser.desktop"), "utf8");
  assert.match(browserContent, /^Exec=node \/app\/desktopd\/dock-browser\.mjs$/m);

  // 实跑 files.desktop 的 Exec：DESKTOP_DOCK_TOKEN 被剥离，DESKTOP_FILES_DIR 正常传给 pcmanfm
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hob-dock-files-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const fakePcmanfm = path.join(tmp, "pcmanfm");
  fs.writeFileSync(fakePcmanfm, '#!/bin/sh\nprintf "arg=%s|tok=%s" "$1" "${DESKTOP_DOCK_TOKEN:-}"\n', { mode: 0o755 });
  const filesDesktop = fs.readFileSync(path.join(appsDir, "files.desktop"), "utf8");
  const execCmd = filesDesktop.split("\n").find((l) => l.startsWith("Exec=")).slice("Exec=".length);
  const out = execFileSync("/bin/sh", ["-c", execCmd], {
    env: {
      PATH: `${tmp}:${process.env.PATH}`,
      DESKTOP_DOCK_TOKEN: "should-be-stripped",
      DESKTOP_FILES_DIR: "/data/files/screen-1",
    },
    encoding: "utf8",
  });
  assert.equal(out, "arg=/data/files/screen-1|tok=");
});

test("probeSudoAvailable 根据 sudo -n true 结果返回布尔值且不抛错", async () => {
  const ok = await probeSudoAvailable({
    execFileFn: (cmd, args, _opts, cb) => {
      assert.equal(cmd, "sudo");
      assert.deepEqual(args, ["-n", "true"]);
      cb(null, "", "");
    },
  });
  assert.equal(ok, true);

  const denied = await probeSudoAvailable({
    execFileFn: (_cmd, _args, _opts, cb) => cb(Object.assign(new Error("a password is required"), { code: 1 })),
  });
  assert.equal(denied, false);
});

test("screenExecEnv 与 dockChildEnv 注入每屏回环代理、完整 NO_PROXY、每屏语言/时区并拒绝带凭据代理地址", () => {
  const screen = {
    id: "sc-jp",
    display: ":5",
    timezone: "Asia/Tokyo",
    langSetting: { tag: "ja-JP", LANG: "ja_JP.UTF-8", LANGUAGE: "ja_JP:ja", acceptLanguage: "ja-JP,ja" },
    localProxyUrl: "http://127.0.0.1:43210",
    filesDir: "/data/files/sc-jp",
  };
  const env = screenExecEnv(screen, undefined, {
    baseEnv: { ...BASE_DIRTY_ENV, NO_PROXY: "corp.internal", no_proxy: "corp.internal" },
  });
  assert.equal(env.HTTP_PROXY, "http://127.0.0.1:43210");
  assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:43210");
  assert.equal(env.ALL_PROXY, "http://127.0.0.1:43210");
  assert.equal(env.http_proxy, "http://127.0.0.1:43210");
  assert.equal(env.https_proxy, "http://127.0.0.1:43210");
  assert.equal(env.all_proxy, "http://127.0.0.1:43210");
  assert.equal(env.NO_PROXY, DEFAULT_NO_PROXY);
  assert.equal(env.no_proxy, DEFAULT_NO_PROXY);
  assert.equal(env.TZ, "Asia/Tokyo");
  assert.equal(env.LANG, "ja_JP.UTF-8");
  assert.equal(env.LANGUAGE, "ja_JP:ja");

  const dockEnv = dockChildEnv(screen, { baseEnv: BASE_DIRTY_ENV, dockToken: "dock-jp", port: 6080 });
  assert.equal(dockEnv.HTTP_PROXY, "http://127.0.0.1:43210");
  assert.equal(dockEnv.NO_PROXY, DEFAULT_NO_PROXY);
  assert.equal(dockEnv.TZ, "Asia/Tokyo");
  assert.equal(dockEnv.LANG, "ja_JP.UTF-8");
  assert.equal(dockEnv.DESKTOP_DOCK_TOKEN, "dock-jp");
  assert.equal(Object.hasOwn(dockEnv, "DESKTOP_TOKEN"), false);

  // 带凭据的代理地址严禁注入子进程 env，且报错不回显凭据
  assert.throws(
    () => screenExecEnv({ id: "bad", localProxyUrl: "http://secretUser:secretPass99@127.0.0.1:8080" }, undefined, { baseEnv: BASE_DIRTY_ENV }),
    (err) => {
      assert.match(err.message, /不允许注入带凭据的代理地址/);
      assert.equal(err.message.includes("secretUser"), false);
      assert.equal(err.message.includes("secretPass99"), false);
      return true;
    },
  );
  assert.throws(
    () => screenExecEnv({ id: "bad2", proxy: { http: "socks5://u1:p1@127.0.0.1:1080" } }, undefined, { baseEnv: BASE_DIRTY_ENV }),
    (err) => !err.message.includes("u1") && !err.message.includes("p1"),
  );
});
