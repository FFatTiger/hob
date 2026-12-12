#!/usr/bin/env node
// /usr/local/bin/hob-pkg：云桌面容器系统包持久化管理助手。
// 子命令：install | install-deb | add-repo | remove | list | sync | restore
import path from "node:path";
import { fileURLToPath } from "node:url";
import { probeSudoAvailable } from "./env.mjs";
import {
  DEFAULT_BASE_PACKAGES_LIST,
  PackageManager,
  addAptSource,
  archiveAndInstallDeb,
  defaultRunCmd,
  isValidPackageName,
  readManifest,
  syncSystemPackages,
} from "./packages.mjs";

const USAGE = `Usage: hob-pkg <command> [args...]

Commands:
  install <pkg...>                        Install APT packages and record in /data/system-packages/manifest.json
  install-deb <file.deb>                  Archive local .deb to /data/system-packages/debs/ (sha256) and install
  add-repo <name> <list-file> [keyring]   Persist third-party APT source & optional keyring
  remove <pkg...>                         Remove package(s) from manifest (and archived .deb) and apt-get remove
  list [--json]                           Show persisted apt packages, archived .debs, repos and untracked debs
  sync [--json]                           Recompute manifest diff from current dpkg/apt state
  restore [--json]                        Reconcile & restore missing packages declared in manifest
`;

function formatList(manifest) {
  const lines = [];
  lines.push(`APT packages (${manifest.apt.length}): ${manifest.apt.length ? manifest.apt.join(", ") : "(none)"}`);
  lines.push(`Archived .deb (${manifest.debs.length}):`);
  if (manifest.debs.length === 0) {
    lines.push("  (none)");
  } else {
    for (const d of manifest.debs) {
      lines.push(`  - ${d.package} (${d.version || "?"}) -> ${d.file} [sha256:${(d.sha256 || "").slice(0, 12)}]`);
    }
  }
  lines.push(`APT sources (${manifest.aptSources.length}):`);
  if (manifest.aptSources.length === 0) {
    lines.push("  (none)");
  } else {
    for (const s of manifest.aptSources) {
      lines.push(`  - ${s.name}: ${s.listFile}${s.keyringFile ? ` (keyring: ${s.keyringFile})` : ""}`);
    }
  }
  if (manifest.untrackedDebs.length > 0) {
    lines.push(`Untracked local packages (${manifest.untrackedDebs.length}): ${manifest.untrackedDebs.join(", ")}`);
    lines.push("  Tip: reinstall via 'hob-pkg install-deb <file.deb>' so they survive container rebuilds.");
  }
  if (manifest.updatedAt) lines.push(`Updated: ${manifest.updatedAt}`);
  return `${lines.join("\n")}\n`;
}

export async function runHobPkgCli(
  argv = process.argv.slice(2),
  { env = process.env, runCmd = defaultRunCmd, stdout = process.stdout, stderr = process.stderr, isRoot, sudoAvailable = null } = {},
) {
  const [cmd, ...rest] = argv;
  const dataDir = env.DESKTOP_DATA || "/data";
  const basePackagesPath = env.HOB_BASE_PACKAGES_LIST || DEFAULT_BASE_PACKAGES_LIST;
  const effectiveIsRoot = isRoot ?? (typeof process.getuid === "function" && process.getuid() === 0);
  const checkSudo = async () => {
    if (effectiveIsRoot) return true;
    if (typeof sudoAvailable === "boolean") return sudoAvailable;
    return probeSudoAvailable({ pathEnv: env.PATH });
  };

  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    stdout.write(USAGE);
    return 0;
  }

  try {
    if (cmd === "list") {
      const jsonOut = rest.includes("--json");
      const manifest = readManifest(dataDir);
      stdout.write(jsonOut ? `${JSON.stringify(manifest, null, 2)}\n` : formatList(manifest));
      return 0;
    }

    if (cmd === "sync") {
      const jsonOut = rest.includes("--json");
      const result = await syncSystemPackages({ dataDir, basePackagesPath, fromHook: false, env, runCmd });
      if (jsonOut) {
        stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else if (result.skipped) {
        stdout.write(`sync skipped: ${result.reason}\n`);
      } else {
        stdout.write(formatList(result.manifest));
      }
      return 0;
    }

    if (cmd === "install") {
      const pkgs = rest.filter((a) => a !== "--");
      if (pkgs.length === 0) {
        stderr.write("hob-pkg install: 请提供至少一个包名\n");
        return 1;
      }
      for (const pkg of pkgs) {
        if (!isValidPackageName(pkg)) {
          stderr.write(`hob-pkg install: 非法包名 "${pkg}"\n`);
          return 1;
        }
      }
      if (!(await checkSudo())) {
        stderr.write("hob-pkg install: 容器已关闭 sudo，无法安装系统包\n");
        return 1;
      }
      const prefix = effectiveIsRoot
        ? { cmd: "env", base: ["HOB_PKG_SKIP_SYNC=1", "DEBIAN_FRONTEND=noninteractive"] }
        : { cmd: "sudo", base: ["-n", "env", "HOB_PKG_SKIP_SYNC=1", "DEBIAN_FRONTEND=noninteractive"] };

      const upd = await runCmd(prefix.cmd, [...prefix.base, "apt-get", "update"], { env, timeoutMs: 300_000 });
      if (upd.code !== 0) {
        stderr.write(`hob-pkg install: apt-get update 失败：${upd.err || upd.out}\n`);
        return 1;
      }
      const inst = await runCmd(
        prefix.cmd,
        [...prefix.base, "apt-get", "install", "-y", "--no-install-recommends", "--", ...pkgs],
        { env, timeoutMs: 600_000 },
      );
      if (inst.code !== 0) {
        stderr.write(`hob-pkg install: 安装失败：${inst.err || inst.out}\n`);
        return 1;
      }
      const synced = await syncSystemPackages({ dataDir, basePackagesPath, fromHook: false, env, runCmd });
      stdout.write(`已安装并记录：${pkgs.join(", ")}\n`);
      if (synced.manifest) stdout.write(formatList(synced.manifest));
      return 0;
    }

    if (cmd === "install-deb") {
      const debPath = rest[0];
      if (!debPath) {
        stderr.write("hob-pkg install-deb: 请提供 .deb 文件路径\n");
        return 1;
      }
      if (!(await checkSudo())) {
        stderr.write("hob-pkg install-deb: 容器已关闭 sudo，无法安装系统包\n");
        return 1;
      }
      const { entry } = await archiveAndInstallDeb({
        dataDir,
        debPath,
        install: true,
        runCmd,
        env,
        isRoot: effectiveIsRoot,
      });
      stdout.write(`已归档并安装 ${entry.package} (${entry.version}) -> ${entry.file} [sha256:${entry.sha256}]\n`);
      return 0;
    }

    if (cmd === "add-repo") {
      const [name, listPath, keyringPath] = rest;
      if (!name || !listPath) {
        stderr.write("hob-pkg add-repo: 用法 hob-pkg add-repo <name> <list-file> [keyring-file]\n");
        return 1;
      }
      if (!(await checkSudo())) {
        stderr.write("hob-pkg add-repo: 容器已关闭 sudo，无法写入系统 APT 源\n");
        return 1;
      }
      const { entry } = await addAptSource({
        dataDir,
        name,
        listPath,
        keyringPath: keyringPath || null,
        applyToSystem: true,
        runCmd,
        env,
        isRoot: effectiveIsRoot,
      });
      stdout.write(`已保存并启用 APT 源 ${entry.name} (${entry.listFile})\n`);
      return 0;
    }

    if (cmd === "remove") {
      const pkgs = rest.filter((a) => a !== "--");
      if (pkgs.length === 0) {
        stderr.write("hob-pkg remove: 请提供至少一个包名\n");
        return 1;
      }
      const sudoOk = await checkSudo();
      const mgr = new PackageManager({
        dataDir,
        basePackagesPath,
        isSudoAvailable: () => sudoOk,
        runCmd,
        isRoot: effectiveIsRoot,
      });
      for (const pkg of pkgs) {
        await mgr.removePackage(pkg, { uninstall: true });
        stdout.write(`已卸载并移出持久化清单：${pkg}\n`);
      }
      return 0;
    }

    if (cmd === "restore") {
      const jsonOut = rest.includes("--json");
      const sudoOk = await checkSudo();
      const mgr = new PackageManager({
        dataDir,
        basePackagesPath,
        isSudoAvailable: () => sudoOk,
        runCmd,
        isRoot: effectiveIsRoot,
      });
      const state = await mgr.restore();
      if (jsonOut) {
        stdout.write(`${JSON.stringify(state, null, 2)}\n`);
      } else {
        stdout.write(
          `restore ${state.status}: installed=${state.installed.length}, already=${state.alreadyInstalled.length}, failed=${state.failed.length}${state.error ? ` (${state.error})` : ""}\n`,
        );
        for (const f of state.failed) {
          stderr.write(`  failed [${f.type}] ${f.name}: ${f.error}\n`);
        }
      }
      return state.status === "done" ? 0 : 1;
    }

    stderr.write(`hob-pkg: 未知子命令 "${cmd}"\n${USAGE}`);
    return 1;
  } catch (err) {
    stderr.write(`hob-pkg ${cmd}: ${err?.message || err}\n`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = await runHobPkgCli(process.argv.slice(2));
  process.exit(code);
}
