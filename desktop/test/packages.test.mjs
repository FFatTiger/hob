import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  PackageManager,
  acquireSyncLock,
  addAptSource,
  archiveAndInstallDeb,
  computePackageSyncDiff,
  ensureSystemPackageDirs,
  isValidPackageName,
  isValidRepoName,
  parseAptCachePolicyAvailable,
  parseBasePackages,
  parseDpkgInstalled,
  readManifest,
  releaseSyncLock,
  resolveSafePackageFile,
  sha256File,
  syncSystemPackages,
  writeManifest,
} from "../desktopd/packages.mjs";
import { runHobPkgCli } from "../desktopd/hob-pkg.mjs";

function makeTempDir(prefix = "hob-pkg-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("包名与仓库名校验：接受合法 Debian 名并拦截路径穿越、参数注入和壳元字符", () => {
  for (const good of ["jq", "ffmpeg", "g++", "python3.11", "libreoffice-writer", "libgtk+3.0", "a0"]) {
    assert.equal(isValidPackageName(good), true, `应允许 ${good}`);
  }
  for (const bad of ["", "a", "-y", "--force", "../token", "foo/bar", "a..b", "foo;rm", "foo$(id)", "FooBar", "pkg name"]) {
    assert.equal(isValidPackageName(bad), false, `应拒绝 ${bad}`);
  }
  assert.equal(isValidRepoName("example-repo_1.0"), true);
  assert.equal(isValidRepoName("../evil"), false);
  assert.equal(isValidRepoName("a/b"), false);
});

test("解析 base-packages、dpkg-query 与 apt-cache policy 输出", () => {
  const base = parseBasePackages("# comment\ncurl\nbash:amd64\n\n../evil\n");
  assert.deepEqual([...base].sort(), ["bash", "curl"]);

  const installed = parseDpkgInstalled("bash\tii \njq\tii \nremoved-pkg\trc \nffmpeg:amd64\tii \n");
  assert.equal(installed.has("bash"), true);
  assert.equal(installed.has("jq"), true);
  assert.equal(installed.has("ffmpeg"), true);
  assert.equal(installed.has("removed-pkg"), false);

  const policy = `
jq:
  Installed: 1.6-2.1
  Candidate: 1.6-2.1
  Version table:
 *** 1.6-2.1 500
        500 http://deb.debian.org/debian bookworm/main amd64 Packages
        100 /var/lib/dpkg/status
local-only:
  Installed: 1.0.0
  Candidate: 1.0.0
  Version table:
 *** 1.0.0 100
        100 /var/lib/dpkg/status
`;
  const avail = parseAptCachePolicyAvailable(policy);
  assert.equal(avail.has("jq"), true);
  assert.equal(avail.has("local-only"), false);
});

test("computePackageSyncDiff 增量 diff、卸载移除、归档 .deb 去重与旧 apt 保留", () => {
  const basePackages = new Set(["bash", "curl", "sudo"]);
  const prevManifest = {
    version: 1,
    apt: ["already-tracked", "removed-apt"],
    debs: [
      { package: "archived-app", version: "1.0", file: "debs/archived-app_1.0_amd64.deb", sha256: "a".repeat(64), addedAt: "2026-01-01T00:00:00.000Z" },
      { package: "removed-deb", version: "2.0", file: "debs/removed-deb_2.0_amd64.deb", sha256: "b".repeat(64), addedAt: "2026-01-01T00:00:00.000Z" },
    ],
    aptSources: [{ name: "myrepo", listFile: "sources/myrepo.list" }],
    untrackedDebs: [],
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  const next = computePackageSyncDiff({
    prevManifest,
    basePackages,
    manualPackages: ["bash", "curl", "already-tracked", "new-apt", "archived-app", "rogue-local-deb"],
    installedPackages: new Set(["bash", "curl", "already-tracked", "new-apt", "archived-app", "rogue-local-deb"]),
    // 故意不含 already-tracked（模拟 /var/lib/apt/lists 被清空）
    aptRepoPackages: new Set(["new-apt"]),
    now: "2026-12-13T00:00:00.000Z",
  });

  assert.deepEqual(next.apt, ["already-tracked", "new-apt"]);
  assert.deepEqual(next.debs.map((d) => d.package), ["archived-app"]);
  assert.deepEqual(next.untrackedDebs, ["rogue-local-deb"]);
  assert.deepEqual(next.aptSources, prevManifest.aptSources);
  assert.equal(next.updatedAt, "2026-12-13T00:00:00.000Z");
});

test("resolveSafePackageFile 拦截路径穿越、绝对路径、错子目录与符号链接", (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pkgDir = ensureSystemPackageDirs(dir);
  const outsideFile = path.join(dir, "token");
  fs.writeFileSync(outsideFile, "secret");
  const goodDeb = path.join(pkgDir, "debs", "demo_1.0_amd64.deb");
  fs.writeFileSync(goodDeb, "deb-bytes");
  const symlinkDeb = path.join(pkgDir, "debs", "evil_1.0_amd64.deb");
  fs.symlinkSync(outsideFile, symlinkDeb);

  const ok = resolveSafePackageFile(pkgDir, "debs", "debs/demo_1.0_amd64.deb", { allowedExtensions: [".deb"] });
  assert.equal(ok.fullPath, goodDeb);

  for (const bad of [
    "../token",
    "debs/../../token",
    "/etc/passwd",
    "sources/demo_1.0_amd64.deb",
    "debs/sub/demo_1.0_amd64.deb",
    "debs/demo.txt",
    "debs/evil_1.0_amd64.deb",
    "debs/missing.deb",
  ]) {
    assert.throws(
      () => resolveSafePackageFile(pkgDir, "debs", bad, { allowedExtensions: [".deb"] }),
      `应拒绝非法路径 ${bad}`,
    );
  }
});

test("防重入保护：HOB_PKG_SKIP_SYNC=1 与活跃 .sync.lock 跳过，过期死进程锁自动恢复", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pkgDir = ensureSystemPackageDirs(dir);
  const baseList = path.join(dir, "base-packages.list");
  fs.writeFileSync(baseList, "bash\n");

  let cmdCalls = 0;
  const fakeRun = async (cmd) => {
    cmdCalls++;
    if (cmd === "apt-mark") return { code: 0, out: "bash\njq\n", err: "" };
    if (cmd === "dpkg-query") return { code: 0, out: "bash\tii \njq\tii \n", err: "" };
    if (cmd === "apt-cache") return { code: 0, out: "jq:\n  Version table:\n *** 1.6 500\n        500 http://deb.debian.org/debian bookworm/main amd64 Packages\n", err: "" };
    return { code: 0, out: "", err: "" };
  };

  // 1. hook 模式带 HOB_PKG_SKIP_SYNC=1 直接跳过
  const rSkip = await syncSystemPackages({
    dataDir: dir,
    basePackagesPath: baseList,
    fromHook: true,
    env: { HOB_PKG_SKIP_SYNC: "1" },
    runCmd: fakeRun,
  });
  assert.equal(rSkip.skipped, true);
  assert.equal(rSkip.reason, "skip_env");
  assert.equal(cmdCalls, 0);

  // 2. 活跃锁存在时跳过（防重入）
  const lockPath = path.join(pkgDir, ".sync.lock");
  assert.equal(acquireSyncLock(lockPath), true);
  const rLocked = await syncSystemPackages({
    dataDir: dir,
    basePackagesPath: baseList,
    fromHook: true,
    env: {},
    runCmd: fakeRun,
  });
  assert.equal(rLocked.skipped, true);
  assert.equal(rLocked.reason, "locked");
  assert.equal(cmdCalls, 0);
  releaseSyncLock(lockPath);

  // 3. 遗留的死进程锁会被自动清理并完成同步
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999999, startedAt: "2026-01-01T00:00:00.000Z" }));
  const rOk = await syncSystemPackages({
    dataDir: dir,
    basePackagesPath: baseList,
    fromHook: true,
    env: {},
    runCmd: fakeRun,
  });
  assert.equal(rOk.skipped, false);
  assert.deepEqual(rOk.manifest.apt, ["jq"]);
  assert.equal(fs.existsSync(lockPath), false);
});

test("archiveAndInstallDeb 归档 .deb、计算 sha256、替换旧版本并在安装失败时回滚", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const debV1 = path.join(dir, "sample-1.0.deb");
  const debV2 = path.join(dir, "sample-2.0.deb");
  fs.writeFileSync(debV1, "fake-deb-v1-payload");
  fs.writeFileSync(debV2, "fake-deb-v2-payload");

  const calls = [];
  let failInstall = false;
  const fakeRun = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === "dpkg-deb") {
      const target = args[args.length - 1];
      const ver = target.includes("2.0") ? "2.0-1" : "1.0-1";
      return { code: 0, out: `sample-app\t${ver}\tamd64\n`, err: "" };
    }
    if (args.includes("install") && failInstall) {
      return { code: 100, out: "", err: "dependency missing" };
    }
    return { code: 0, out: "", err: "" };
  };

  // 安装 v1
  const r1 = await archiveAndInstallDeb({ dataDir: dir, debPath: debV1, runCmd: fakeRun, isRoot: false });
  assert.equal(r1.entry.package, "sample-app");
  assert.equal(r1.entry.file, "debs/sample-app_1.0-1_amd64.deb");
  assert.equal(r1.entry.sha256, crypto.createHash("sha256").update("fake-deb-v1-payload").digest("hex"));
  const v1Archived = path.join(dir, "system-packages", r1.entry.file);
  assert.equal(fs.existsSync(v1Archived), true);
  // 确认调用 apt-get 时携带了 HOB_PKG_SKIP_SYNC=1
  assert.ok(calls.some((c) => c.includes("HOB_PKG_SKIP_SYNC=1") && c.includes("apt-get")));

  // 升级到 v2：旧 v1 归档自动清理
  const r2 = await archiveAndInstallDeb({ dataDir: dir, debPath: debV2, runCmd: fakeRun, isRoot: false });
  assert.equal(r2.entry.file, "debs/sample-app_2.0-1_amd64.deb");
  assert.equal(fs.existsSync(v1Archived), false);
  assert.equal(fs.existsSync(path.join(dir, "system-packages", r2.entry.file)), true);
  assert.equal(readManifest(dir).debs.length, 1);

  // 新包安装失败时回滚新归档文件
  const debBad = path.join(dir, "broken.deb");
  fs.writeFileSync(debBad, "broken-deb-bytes");
  failInstall = true;
  await assert.rejects(
    () =>
      archiveAndInstallDeb({
        dataDir: dir,
        debPath: debBad,
        isRoot: false,
        runCmd: async (cmd, args) => {
          if (cmd === "dpkg-deb") return { code: 0, out: "broken-pkg\t0.1\tall\n", err: "" };
          if (args.includes("install")) return { code: 1, out: "", err: "broken deps" };
          return { code: 0, out: "", err: "" };
        },
      }),
    /安装 broken-pkg 失败/,
  );
  assert.equal(fs.existsSync(path.join(dir, "system-packages", "debs", "broken-pkg_0.1_all.deb")), false);
  assert.equal(readManifest(dir).debs.some((d) => d.package === "broken-pkg"), false);
});

test("PackageManager 非阻塞补装状态机：快速路径、无 sudo 失败、逐包降级 partial、sha256/穿越拦截与并发单飞", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pkgDir = ensureSystemPackageDirs(dir);

  // 1. 空清单快速路径：不调用 dpkg-query 和 sudo
  let calls = [];
  const emptyMgr = new PackageManager({
    dataDir: dir,
    isSudoAvailable: () => false,
    isRoot: false,
    runCmd: async (cmd, args) => { calls.push([cmd, ...args]); return { code: 0, out: "", err: "" }; },
  });
  const emptyState = await emptyMgr.reconcileOnBoot({ autoRestore: true });
  assert.equal(emptyState.status, "done");
  assert.equal(emptyState.total, 0);
  assert.equal(calls.length, 0);

  // 2. 写入清单：good-apt + bad-apt + 有效 deb + 被篡改 sha256 deb + 路径穿越 deb
  const validDebPath = path.join(pkgDir, "debs", "ok-deb_1.0_all.deb");
  fs.writeFileSync(validDebPath, "ok-deb-content");
  const validSha = sha256File(validDebPath);

  const tamperedDebPath = path.join(pkgDir, "debs", "tampered_1.0_all.deb");
  fs.writeFileSync(tamperedDebPath, "tampered-bytes");

  writeManifest(dir, {
    version: 1,
    apt: ["already-here", "good-apt", "bad-apt"],
    debs: [
      { package: "ok-deb", version: "1.0", file: "debs/ok-deb_1.0_all.deb", sha256: validSha, addedAt: "2026-12-13T00:00:00.000Z" },
      { package: "tampered", version: "1.0", file: "debs/tampered_1.0_all.deb", sha256: "f".repeat(64), addedAt: "2026-12-13T00:00:00.000Z" },
      { package: "escape-deb", version: "1.0", file: "../token", sha256: "a".repeat(64), addedAt: "2026-12-13T00:00:00.000Z" },
    ],
    aptSources: [],
    untrackedDebs: [],
    updatedAt: "2026-12-13T00:00:00.000Z",
  });

  // 3. 无 sudo 且有缺失包 -> 立即失败并说明原因
  const noSudoMgr = new PackageManager({
    dataDir: dir,
    isSudoAvailable: () => false,
    isRoot: false,
    runCmd: async (cmd) => {
      if (cmd === "dpkg-query") return { code: 0, out: "already-here\tii \n", err: "" };
      throw new Error(`无 sudo 时不应执行 ${cmd}`);
    },
  });
  const noSudoState = await noSudoMgr.restore();
  assert.equal(noSudoState.status, "failed");
  assert.match(noSudoState.error, /关闭 sudo/);
  assert.equal(noSudoState.missing, 5);

  // 4. 有 sudo：批量 apt 失败 -> 降级逐包安装；合法 deb 成功；篡改与穿越 deb 在调用 apt 前即被拦截
  const transitions = [];
  const aptCalls = [];
  const mgr = new PackageManager({
    dataDir: dir,
    isSudoAvailable: () => true,
    isRoot: false,
    onStateChange: (s) => transitions.push(s.status),
    runCmd: async (cmd, args) => {
      if (cmd === "dpkg-query") return { code: 0, out: "already-here\tii \n", err: "" };
      aptCalls.push([cmd, ...args]);
      if (args.includes("update")) return { code: 0, out: "", err: "" };
      // 模拟批量安装同时含 good-apt 和 bad-apt 时失败
      if (args.includes("good-apt") && args.includes("bad-apt")) {
        return { code: 100, out: "", err: "E: Unable to locate package bad-apt" };
      }
      if (args.includes("bad-apt")) {
        return { code: 100, out: "", err: "E: Unable to locate package bad-apt" };
      }
      // 绝不应尝试安装篡改或越界 deb
      assert.equal(args.some((a) => a.includes("tampered") || a.includes("token")), false);
      await new Promise((r) => setTimeout(r, 20));
      return { code: 0, out: "", err: "" };
    },
  });

  // 并发两次 restore 共享同一个单飞 Promise
  const [st1, st2] = await Promise.all([mgr.restore(), mgr.restore()]);
  assert.deepEqual(st1, st2);
  assert.deepEqual(transitions, ["running", "partial"]);
  assert.equal(st1.status, "partial");
  assert.deepEqual(st1.alreadyInstalled, ["already-here"]);
  assert.deepEqual(st1.installed.sort(), ["good-apt", "ok-deb"]);
  assert.equal(st1.failed.length, 3);
  assert.ok(st1.failed.some((f) => f.name === "bad-apt" && f.type === "apt"));
  assert.ok(st1.failed.some((f) => f.name === "tampered" && /SHA-256/.test(f.error)));
  assert.ok(st1.failed.some((f) => f.name === "escape-deb" && /路径|目录/.test(f.error)));

  // 5. 全部已装快速路径（即便 sudoAvailable=false 也直接 done）
  const fastMgr = new PackageManager({
    dataDir: dir,
    isSudoAvailable: () => false,
    isRoot: false,
    runCmd: async (cmd) => {
      if (cmd === "dpkg-query") {
        return {
          code: 0,
          out: "already-here\tii \ngood-apt\tii \nbad-apt\tii \nok-deb\tii \ntampered\tii \nescape-deb\tii \n",
          err: "",
        };
      }
      throw new Error(`快速路径不应执行 ${cmd}`);
    },
  });
  const fastState = await fastMgr.restore();
  assert.equal(fastState.status, "done");
  assert.equal(fastState.missing, 0);
});

test("hob-pkg CLI 与 addAptSource / removePackage 端到端行为", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const baseList = path.join(dir, "base-packages.list");
  fs.writeFileSync(baseList, "bash\n");

  const srcList = path.join(dir, "demo.list");
  const srcKey = path.join(dir, "demo.gpg");
  fs.writeFileSync(srcList, "deb [signed-by=/usr/share/keyrings/demo.gpg] https://repo.example/deb stable main\n");
  fs.writeFileSync(srcKey, "gpg-key-bytes");

  await addAptSource({
    dataDir: dir,
    name: "demo",
    listPath: srcList,
    keyringPath: srcKey,
    applyToSystem: false,
  });
  assert.equal(readManifest(dir).aptSources.length, 1);

  const installedSet = new Set(["bash"]);
  const runCmd = async (cmd, args) => {
    if (cmd === "apt-mark") return { code: 0, out: `${[...installedSet].join("\n")}\n`, err: "" };
    if (cmd === "dpkg-query") return { code: 0, out: [...installedSet].map((p) => `${p}\tii `).join("\n") + "\n", err: "" };
    if (cmd === "apt-cache") {
      const pkgs = args.slice(2);
      const out = pkgs.map((p) => `${p}:\n  Version table:\n *** 1.0 500\n        500 http://deb.debian.org/debian bookworm/main amd64 Packages\n`).join("");
      return { code: 0, out, err: "" };
    }
    if (args.includes("install")) {
      const idx = args.indexOf("--");
      for (const p of args.slice(idx + 1)) installedSet.add(p);
      return { code: 0, out: "", err: "" };
    }
    if (args.includes("remove")) {
      const idx = args.indexOf("--");
      for (const p of args.slice(idx + 1)) installedSet.delete(p);
      return { code: 0, out: "", err: "" };
    }
    return { code: 0, out: "", err: "" };
  };

  const makeStreams = () => {
    let out = "";
    let err = "";
    return {
      stdout: { write: (s) => { out += s; } },
      stderr: { write: (s) => { err += s; } },
      get out() { return out; },
      get err() { return err; },
    };
  };

  const s1 = makeStreams();
  const c1 = await runHobPkgCli(["install", "jq"], {
    env: { DESKTOP_DATA: dir, HOB_BASE_PACKAGES_LIST: baseList },
    runCmd,
    stdout: s1.stdout,
    stderr: s1.stderr,
    isRoot: false,
    sudoAvailable: true,
  });
  assert.equal(c1, 0, s1.err);
  assert.deepEqual(readManifest(dir).apt, ["jq"]);

  const s2 = makeStreams();
  const c2 = await runHobPkgCli(["list", "--json"], {
    env: { DESKTOP_DATA: dir, HOB_BASE_PACKAGES_LIST: baseList },
    runCmd,
    stdout: s2.stdout,
    stderr: s2.stderr,
  });
  assert.equal(c2, 0);
  assert.deepEqual(JSON.parse(s2.out).apt, ["jq"]);

  // 非法包名拒绝
  const sBad = makeStreams();
  const cBad = await runHobPkgCli(["install", "../evil"], {
    env: { DESKTOP_DATA: dir, HOB_BASE_PACKAGES_LIST: baseList },
    runCmd,
    stdout: sBad.stdout,
    stderr: sBad.stderr,
    sudoAvailable: true,
  });
  assert.equal(cBad, 1);
  assert.match(sBad.err, /非法包名/);

  // remove 同时卸载并移出清单
  const s3 = makeStreams();
  const c3 = await runHobPkgCli(["remove", "jq"], {
    env: { DESKTOP_DATA: dir, HOB_BASE_PACKAGES_LIST: baseList },
    runCmd,
    stdout: s3.stdout,
    stderr: s3.stderr,
    isRoot: false,
    sudoAvailable: true,
  });
  assert.equal(c3, 0, s3.err);
  assert.deepEqual(readManifest(dir).apt, []);
  assert.equal(installedSet.has("jq"), false);
});

test("resolveSafePackageFile(mustExist: false) 同样拦截被替换为符号链接的父目录", (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pkgDir = ensureSystemPackageDirs(dir);
  const outside = path.join(dir, "outside");
  fs.mkdirSync(outside, { recursive: true });

  // 把 debs/ 子目录替换成指向外部目录的符号链接
  fs.rmSync(path.join(pkgDir, "debs"), { recursive: true, force: true });
  fs.symlinkSync(outside, path.join(pkgDir, "debs"));

  assert.throws(
    () => resolveSafePackageFile(pkgDir, "debs", "debs/new-pkg_1.0_all.deb", { mustExist: false, allowedExtensions: [".deb"] }),
    (err) => err?.code === "symlink_not_allowed",
  );
});

test("PackageManager._runRestore 持锁轮询：锁未释放时不无锁运行，锁释放后正常补装", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pkgDir = ensureSystemPackageDirs(dir);
  writeManifest(dir, {
    version: 1,
    apt: ["jq"],
    debs: [],
    aptSources: [],
    untrackedDebs: [],
    updatedAt: "2026-12-13T00:00:00.000Z",
  });

  const lockPath = path.join(pkgDir, ".sync.lock");
  assert.equal(acquireSyncLock(lockPath), true);

  let cmdCount = 0;
  const blockedMgr = new PackageManager({
    dataDir: dir,
    isSudoAvailable: () => true,
    isRoot: false,
    lockWaitMs: 120,
    lockPollMs: 25,
    runCmd: async () => {
      cmdCount++;
      return { code: 0, out: "", err: "" };
    },
  });
  const blockedState = await blockedMgr.restore();
  assert.equal(blockedState.status, "failed");
  assert.match(blockedState.error, /锁/);
  assert.equal(cmdCount, 0, "未获得锁时绝不能运行 dpkg-query 或 apt-get");

  // 锁在等待期内释放 -> 成功获取锁并完成补装
  setTimeout(() => releaseSyncLock(lockPath), 60);
  const waitMgr = new PackageManager({
    dataDir: dir,
    isSudoAvailable: () => true,
    isRoot: false,
    lockWaitMs: 500,
    lockPollMs: 20,
    runCmd: async (cmd) => {
      if (cmd === "dpkg-query") return { code: 0, out: "bash\tii \n", err: "" };
      return { code: 0, out: "", err: "" };
    },
  });
  const okState = await waitMgr.restore();
  assert.equal(okState.status, "done");
  assert.deepEqual(okState.installed, ["jq"]);
  assert.equal(fs.existsSync(lockPath), false);
});

test("PackageManager._runRestore 在 apt/debs 均为空但 aptSources 非空时仍恢复自定义 APT 源", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pkgDir = ensureSystemPackageDirs(dir);
  const fakeSourcesDir = path.join(dir, "etc-sources");
  const fakeKeyringsDir = path.join(dir, "usr-keyrings");
  fs.mkdirSync(fakeSourcesDir, { recursive: true });
  fs.mkdirSync(fakeKeyringsDir, { recursive: true });

  fs.writeFileSync(path.join(pkgDir, "sources", "custom.list"), "deb https://repo.example/deb stable main\n");
  fs.writeFileSync(path.join(pkgDir, "keyrings", "custom.gpg"), "gpg-bytes");
  writeManifest(dir, {
    version: 1,
    apt: [],
    debs: [],
    aptSources: [{ name: "custom", listFile: "sources/custom.list", keyringFile: "keyrings/custom.gpg" }],
    untrackedDebs: [],
    updatedAt: "2026-12-13T00:00:00.000Z",
  });

  // 1. 重建后系统源目录为空 -> 自动恢复 keyring 和 list，无需跑 dpkg-query/apt-get update
  const cmds = [];
  const mgr = new PackageManager({
    dataDir: dir,
    isSudoAvailable: () => true,
    isRoot: false,
    aptSourcesDir: fakeSourcesDir,
    keyringsDir: fakeKeyringsDir,
    runCmd: async (cmd, args) => {
      cmds.push([cmd, ...args]);
      if (args.includes("install")) {
        const sep = args.indexOf("--");
        fs.copyFileSync(args[sep + 1], args[sep + 2]);
      }
      return { code: 0, out: "", err: "" };
    },
  });
  const st1 = await mgr.restore();
  assert.equal(st1.status, "done");
  assert.equal(fs.existsSync(path.join(fakeKeyringsDir, "custom.gpg")), true);
  assert.equal(fs.existsSync(path.join(fakeSourcesDir, "custom.list")), true);
  assert.equal(cmds.some((c) => c[0] === "dpkg-query" || c.includes("apt-get")), false);

  // 2. 再次重启且源文件已存在 -> 走快速路径（即使 sudo 不可用也直接 done）
  const fastMgr = new PackageManager({
    dataDir: dir,
    isSudoAvailable: () => false,
    isRoot: false,
    aptSourcesDir: fakeSourcesDir,
    keyringsDir: fakeKeyringsDir,
    runCmd: async () => { throw new Error("源已就位时不应调用外部命令"); },
  });
  const st2 = await fastMgr.restore();
  assert.equal(st2.status, "done");
});

