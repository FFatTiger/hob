#!/usr/bin/env node
// DPkg::Post-Invoke hook 与手动增量同步脚本：
// 计算 `apt-mark showmanual - /app/base-packages.list`，增量更新 /data/system-packages/manifest.json。
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_BASE_PACKAGES_LIST, syncSystemPackages } from "./packages.mjs";

export async function runSyncCli(argv = process.argv.slice(2), env = process.env) {
  const fromHook = argv.includes("--hook");
  const jsonOut = argv.includes("--json");
  if (fromHook && env.HOB_PKG_SKIP_SYNC === "1") {
    return { exitCode: 0, skipped: true, reason: "skip_env" };
  }

  const dataDir = env.DESKTOP_DATA || "/data";
  const basePackagesPath = env.HOB_BASE_PACKAGES_LIST || DEFAULT_BASE_PACKAGES_LIST;

  try {
    const result = await syncSystemPackages({ dataDir, basePackagesPath, fromHook, env });
    if (!fromHook) {
      if (jsonOut) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else if (result.skipped) {
        process.stdout.write(`hob-pkg sync: skipped (${result.reason})\n`);
      } else {
        const m = result.manifest;
        process.stdout.write(
          `hob-pkg sync: apt=${m.apt.length}, debs=${m.debs.length}, sources=${m.aptSources.length}, untracked=${m.untrackedDebs.length}\n`,
        );
      }
    }
    return { exitCode: 0, ...result };
  } catch (err) {
    process.stderr.write(`sync-system-packages: ${err?.message || err}\n`);
    // hook 模式下永不阻断 apt/dpkg 退出码
    return { exitCode: fromHook ? 0 : 1, error: err?.message || String(err) };
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = await runSyncCli(process.argv.slice(2), process.env);
  process.exit(res.exitCode);
}
