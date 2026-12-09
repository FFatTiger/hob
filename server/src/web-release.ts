// 网页发布版本读取、旧 chunk 回退查找与版本切换监听（用于不重启服务上线前端）。
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname, join, sep } from "node:path";

/** 读取当前生效网页的版本指纹（结合真实目录名与 index.html 摘要）。 */
export function readWebVersion(webDir: string): string | undefined {
  try {
    const indexPath = join(webDir, "index.html");
    if (!existsSync(indexPath)) return undefined;
    const realDir = realpathSync(webDir);
    const html = readFileSync(join(realDir, "index.html"), "utf8");
    const hash = createHash("sha256").update(html).digest("hex").slice(0, 12);
    return `${basename(realDir)}:${hash}`;
  } catch {
    return undefined;
  }
}

function safeAssetRelativePath(reqPath: string): string | undefined {
  if (!reqPath.startsWith("/assets/") || reqPath.includes("%") || reqPath.includes("\\") || reqPath.includes("\0")) return undefined;
  let decoded: string;
  try {
    decoded = decodeURI(reqPath);
  } catch {
    return undefined;
  }
  if (!decoded.startsWith("/assets/")) return undefined;
  if (/(?:^|[\\/])\.{1,2}(?:$|[\\/])|[\\/]{2,}|\\/.test(decoded)) return undefined;
  return decoded.slice(1);
}

/** 当前 dist/web 找不到 /assets/* 时，从同级保留的 web-releases/ 目录里按最新到最旧找旧 chunk。 */
export function findReleaseAsset(webDir: string, reqPath: string): string | undefined {
  const rel = safeAssetRelativePath(reqPath);
  if (!rel) return undefined;
  const releasesDir = join(dirname(webDir), "web-releases");
  if (!existsSync(releasesDir)) return undefined;

  const dirs: { name: string; full: string; mtimeMs: number }[] = [];
  try {
    for (const name of readdirSync(releasesDir)) {
      if (name.startsWith(".tmp-")) continue;
      const full = join(releasesDir, name);
      try {
        const stat = lstatSync(full);
        if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
        dirs.push({ name, full, mtimeMs: stat.mtimeMs });
      } catch {
        // 忽略并发清理掉的目录
      }
    }
  } catch {
    return undefined;
  }
  dirs.sort((a, b) => (b.mtimeMs !== a.mtimeMs ? b.mtimeMs - a.mtimeMs : b.name.localeCompare(a.name)));

  for (const dir of dirs) {
    try {
      const rootReal = realpathSync(dir.full);
      const candidate = join(dir.full, rel);
      const stat = statSync(candidate);
      if (!stat.isFile()) continue;
      const real = realpathSync(candidate);
      if (!real.startsWith(rootReal + sep)) continue;
      return real;
    } catch {
      // 这个版本里没有，继续找更早保留的版本
    }
  }
  return undefined;
}

/** 监听 dist/web 指向版本变化：结合目录 fs.watch 与轻量兜底轮询，变化时回调最新版本号。 */
export function watchWebRelease(
  webDir: string,
  options: { onChange: (version: string) => void; pollMs?: number; debounceMs?: number },
): () => void {
  let current = readWebVersion(webDir);
  let stopped = false;
  let watcher: FSWatcher | undefined;
  let debounceTimer: NodeJS.Timeout | undefined;
  const parentDir = dirname(webDir);
  const targetName = basename(webDir);

  const check = () => {
    if (stopped) return;
    const next = readWebVersion(webDir);
    if (next && next !== current) {
      current = next;
      options.onChange(next);
    }
  };

  const scheduleCheck = () => {
    if (stopped) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(check, options.debounceMs ?? 50);
    debounceTimer.unref?.();
  };

  if (existsSync(parentDir)) {
    try {
      watcher = watch(parentDir, { persistent: false }, (_event, filename) => {
        if (!filename || String(filename) === targetName || String(filename) === "web-releases") {
          scheduleCheck();
        }
      });
      watcher.on("error", () => {
        watcher?.close();
        watcher = undefined;
      });
    } catch {
      watcher = undefined;
    }
  }

  const pollTimer = setInterval(check, options.pollMs ?? 5000);
  pollTimer.unref?.();

  return () => {
    stopped = true;
    if (debounceTimer) clearTimeout(debounceTimer);
    clearInterval(pollTimer);
    watcher?.close();
  };
}
