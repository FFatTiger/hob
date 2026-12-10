// 市场应用的安装、更新、回滚与更新检查（票 365）。
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { delimiter, join } from "node:path";
import { newerPluginVersion } from "../../shared/plugin-version.ts";
import type { AppSourceRef, AppSummary, AppUpdate } from "../../shared/types.ts";
import { currentHobVersion, parseAppManifest, type AppManifest } from "./app-manifest.ts";
import type { AppHost, AppRecord } from "./apps.ts";
import { assistantAppCodeDir, assistantAppDataDir, engineDir } from "./config.ts";
import { proxyEnvironment } from "./network-proxy.ts";
import { validatePluginValues, type PluginConfig, type PluginConfigValue } from "./plugin-config.ts";
import type { PluginSources, SourceAppEntry } from "./plugin-sources.ts";
import type { HobRuntime } from "./runtime.ts";
import { readSecrets, writeSecret } from "./secrets.ts";
import { killProcessGroup, resolvePosixShell } from "./shell.ts";
import { scrubSubprocessEnv } from "./subprocess-env.ts";

const SETUP_TIMEOUT_MS = 5 * 60_000;
const appSecretKey = (appId: string, key: string) => `app:${appId}:config:${key}`;

function pipeSetupLines(stream: NodeJS.ReadableStream | null, onLine: (line: string) => void): void {
  if (!stream) return;
  stream.setEncoding("utf8");
  let rest = "";
  stream.on("data", (chunk: string) => {
    const parts = (rest + chunk).split("\n");
    rest = parts.pop() ?? "";
    for (const line of parts) onLine(line.replace(/\r$/, ""));
  });
  stream.on("end", () => {
    if (rest) onLine(rest);
    rest = "";
  });
}

function copyCodeDir(src: string, dest: string): void {
  const parent = join(dest, "..");
  mkdirSync(parent, { recursive: true });
  const temp = `${dest}.${randomUUID()}.tmp`;
  const backup = `${dest}.${randomUUID()}.bak`;
  let moved = false;
  try {
    cpSync(src, temp, {
      recursive: true,
      errorOnExist: true,
      filter: (item) => !lstatSync(item).isSymbolicLink(),
    });
    if (existsSync(dest)) {
      renameSync(dest, backup);
      moved = true;
    }
    try {
      renameSync(temp, dest);
    } catch (error) {
      if (moved) renameSync(backup, dest);
      throw error;
    }
    rmSync(backup, { recursive: true, force: true });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function applyAppConfig(
  home: string,
  appId: string,
  schema: PluginConfig | undefined,
  existingConfig: Record<string, PluginConfigValue> | undefined,
  supplied: Record<string, unknown> | undefined,
  requireMissing: boolean,
): { config: Record<string, PluginConfigValue>; secretChanges: { key: string; before?: string; after: string }[] } {
  const defs = schema ?? {};
  const secrets = readSecrets(home);
  const merged: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(defs)) {
    if (supplied && Object.hasOwn(supplied, key)) {
      if (supplied[key] !== undefined && supplied[key] !== null) merged[key] = supplied[key];
      continue;
    }
    if (field.sensitive) {
      const sKey = appSecretKey(appId, key);
      if (secrets[sKey] !== undefined) {
        try { merged[key] = JSON.parse(secrets[sKey]); } catch { merged[key] = secrets[sKey]; }
        continue;
      }
    }
    if (existingConfig && Object.hasOwn(existingConfig, key)) {
      merged[key] = existingConfig[key];
    }
  }

  const missing = validatePluginValues(defs, merged);
  if (requireMissing && missing.length > 0) {
    throw new Error(`缺少必填配置项：${missing.join("、")}`);
  }

  const config: Record<string, PluginConfigValue> = {};
  const secretChanges: { key: string; before?: string; after: string }[] = [];
  for (const [key, field] of Object.entries(defs)) {
    const sKey = appSecretKey(appId, key);
    if (Object.hasOwn(merged, key)) {
      const value = merged[key] as PluginConfigValue;
      if (field.sensitive) {
        secretChanges.push({ key: sKey, before: secrets[sKey], after: JSON.stringify(value) });
      } else {
        config[key] = value;
        if (secrets[sKey] !== undefined) secretChanges.push({ key: sKey, before: secrets[sKey], after: "" });
      }
    } else if (secrets[sKey] !== undefined) {
      secretChanges.push({ key: sKey, before: secrets[sKey], after: "" });
    }
  }
  return { config, secretChanges };
}

function runSetupCommand(
  runtime: HobRuntime,
  rec: AppRecord,
  codeDir: string,
  command: string,
  extraEnv: Record<string, string>,
  secrets: string[],
  timeoutMs = SETUP_TIMEOUT_MS,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const redact = (text: string) => {
    let out = text;
    for (const secret of secrets) if (secret) out = out.replaceAll(secret, "[已隐藏]");
    return out;
  };
  const env = {
    ...proxyEnvironment(scrubSubprocessEnv(process.env, runtime.memory), runtime.settings.settings.general),
    ...extraEnv,
    PATH: [join(engineDir(runtime.home), "bin"), ...runtime.plugins.binDirsForAssistant(rec.assistantId), process.env.PATH ?? ""].filter(Boolean).join(delimiter),
  };
  runtime.apps.pushLog(rec, `$ ${command}`, false);
  return new Promise((resolve) => {
    let settled = false;
    const tail: string[] = [];
    const child = spawn(resolvePosixShell({ env }), ["-c", command], {
      cwd: codeDir,
      env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killProcessGroup(child, "SIGKILL");
      const msg = "setup 命令超时";
      runtime.apps.pushLog(rec, msg, true);
      resolve({ ok: false, error: msg });
    }, timeoutMs);
    timer.unref();
    const record = (text: string, err: boolean) => {
      const clean = redact(text);
      tail.push(clean);
      if (tail.length > 20) tail.shift();
      runtime.apps.pushLog(rec, clean, err);
    };
    pipeSetupLines(child.stdout, (line) => record(line, false));
    pipeSetupLines(child.stderr, (line) => record(line, true));
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const msg = redact(error.message);
      runtime.apps.pushLog(rec, msg, true);
      resolve({ ok: false, error: msg });
    });
    child.on("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve({ ok: true });
      } else {
        const reason = code !== null ? `退出码 ${code}` : `信号 ${signal ?? "未知"}`;
        const summary = tail.length ? `${reason}：${tail.slice(-3).join(" | ")}` : reason;
        resolve({ ok: false, error: `setup 执行失败（${summary}）` });
      }
    });
  });
}

async function verifyStarted(runtime: HobRuntime, rec: AppRecord, child: ChildProcess | undefined): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!child) return { ok: true };
  if (rec.web) {
    const up = await runtime.apps.waitReady(rec.id, child);
    if (up) return { ok: true };
    const tail = runtime.apps.logs(rec.id).slice(-5).map((l) => l.text).join(" | ");
    return { ok: false, error: `应用启动后未就绪${tail ? `：${tail}` : ""}` };
  }
  // 后台应用：短等 300ms 确认没有立刻崩溃退出
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve({ ok: true });
    }, 300);
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      if (code === 0) resolve({ ok: true });
      else resolve({ ok: false, error: `应用启动后立刻退出（${code !== null ? `退出码 ${code}` : `信号 ${signal ?? "未知"}`}）` });
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.off("exit", onExit);
    };
    if (child.exitCode !== null || child.signalCode !== null) {
      onExit(child.exitCode, child.signalCode);
      return;
    }
    child.once("exit", onExit);
  });
}

function checkMinHobVersion(manifest: AppManifest): void {
  if (manifest.minHobVersion && newerPluginVersion(manifest.minHobVersion, currentHobVersion())) {
    throw new Error(`这个应用需要 Hob ${manifest.minHobVersion} 或更高版本（当前是 ${currentHobVersion()}）`);
  }
}

function resolveCatalogEntry(sources: PluginSources, appId: string, sourceId?: string): { entry: SourceAppEntry; manifest: AppManifest } {
  const matches = sources.appCatalog().filter((item) => item.id === appId && (!sourceId || item.source === sourceId));
  if (!matches.length) throw new Error(`市场里没有找到应用：${appId}`);
  const entry = matches[0]!;
  if (entry.error) throw new Error(`应用「${appId}」清单有问题：${entry.error}`);
  const raw = JSON.parse(readFileSync(join(entry.path, "app.json"), "utf8")) as unknown;
  const manifest = parseAppManifest(raw, entry.path);
  return { entry, manifest };
}

export interface InstallMarketAppOptions {
  appId: string;
  source?: string;
  assistantId: string;
  values?: Record<string, unknown>;
  start?: boolean;
}

/** 从市场安装一个应用到指定助手下。 */
export async function installMarketApp(
  runtime: HobRuntime,
  options: InstallMarketAppOptions,
): Promise<{ app: AppSummary; error?: string }> {
  const assistant = runtime.store.assistant(options.assistantId);
  if (!assistant) throw new Error(`助手不存在：${options.assistantId}`);

  const { entry, manifest } = resolveCatalogEntry(runtime.plugins.store.sources, options.appId, options.source);
  checkMinHobVersion(manifest);

  const duplicate = runtime.apps
    .list(assistant.id)
    .some((rec) => rec.id === manifest.id || rec.source?.appId === manifest.id);
  if (duplicate) {
    throw new Error(`助手「${assistant.name}」下已经装过应用「${manifest.name}」（${manifest.id}）`);
  }

  const recId = runtime.apps.uniqueId(manifest.id);
  const { config, secretChanges } = applyAppConfig(runtime.home, recId, manifest.config, undefined, options.values, true);

  const codeRoot = assistantAppCodeDir(runtime.home, assistant.id, recId);
  const codeDir = join(codeRoot, manifest.version);
  const dataDir = assistantAppDataDir(runtime.home, assistant.id, recId);

  copyCodeDir(entry.path, codeDir);
  mkdirSync(dataDir, { recursive: true });
  for (const change of secretChanges) writeSecret(runtime.home, change.key, change.after);

  const now = new Date().toISOString();
  const source: AppSourceRef = {
    sourceId: entry.source,
    sourceName: entry.sourceName,
    appId: manifest.id,
    version: manifest.version,
    ...(manifest.run ? { run: manifest.run } : {}),
    ...(manifest.setup ? { setup: manifest.setup } : {}),
  };
  const rec: AppRecord = {
    id: recId,
    name: manifest.name,
    summary: manifest.description,
    assistantId: assistant.id,
    dir: codeDir,
    ...(manifest.run ? { command: manifest.run } : {}),
    web: manifest.web,
    access: "private",
    running: false,
    status: "stopped",
    since: now,
    autostart: manifest.autostart,
    source,
    ...(Object.keys(config).length ? { config } : {}),
    createdAt: now,
  };
  runtime.apps.save(rec);

  if (manifest.setup) {
    const { env: configEnv, secrets } = runtime.apps.configEnvironment(rec);
    const setupResult = await runSetupCommand(
      runtime,
      rec,
      codeDir,
      manifest.setup,
      { ...configEnv, HOB_APP_DATA: dataDir },
      secrets,
    );
    if (!setupResult.ok) {
      rec.running = false;
      rec.status = "failed";
      rec.since = new Date().toISOString();
      rec.source = { ...rec.source!, updateError: setupResult.error };
      runtime.apps.save(rec);
      runtime.appUpdates.refresh();
      return { app: runtime.apps.summary(rec), error: setupResult.error };
    }
  }

  const shouldStart = options.start ?? manifest.autostart;
  if (shouldStart) {
    try {
      const child = await runtime.apps.run(rec);
      const started = await verifyStarted(runtime, rec, child);
      if (!started.ok) {
        runtime.apps.stop(rec);
        rec.status = "failed";
        rec.since = new Date().toISOString();
        runtime.apps.save(rec);
        runtime.appUpdates.refresh();
        return { app: runtime.apps.summary(rec), error: started.error };
      }
      rec.since = new Date().toISOString();
      runtime.apps.save(rec);
    } catch (error) {
      const reason = runtime.apps.redact(rec, error instanceof Error ? error.message : String(error));
      rec.running = false;
      rec.status = "failed";
      rec.since = new Date().toISOString();
      runtime.apps.pushLog(rec, reason, true);
      runtime.apps.save(rec);
      runtime.appUpdates.refresh();
      return { app: runtime.apps.summary(rec), error: reason };
    }
  }

  runtime.appUpdates.refresh();
  return { app: runtime.apps.summary(rec) };
}

function pruneOldVersions(codeRoot: string, keepVersions: Set<string>): void {
  if (!existsSync(codeRoot)) return;
  for (const entry of readdirSync(codeRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || keepVersions.has(entry.name)) continue;
    rmSync(join(codeRoot, entry.name), { recursive: true, force: true });
  }
}

export interface UpdateMarketAppOptions {
  confirmOverwrite?: boolean;
  values?: Record<string, unknown>;
}

/** 更新从市场安装的应用：保留数据目录，setup 或启动失败时自动切回旧版本并重新拉起。 */
export async function updateMarketApp(
  runtime: HobRuntime,
  id: string,
  options: UpdateMarketAppOptions = {},
): Promise<{ app: AppSummary }> {
  const rec = runtime.apps.get(id);
  if (!rec) throw new Error(`没有这个应用：${id}`);
  if (!rec.source) throw new Error(`应用「${rec.name}」不是从市场安装的`);
  if (rec.source.modified && !options.confirmOverwrite) {
    throw new Error("本地改动会被新版本覆盖，请确认后再更新。");
  }

  const { entry, manifest } = resolveCatalogEntry(runtime.plugins.store.sources, rec.source.appId, rec.source.sourceId);
  checkMinHobVersion(manifest);
  if (!newerPluginVersion(manifest.version, rec.source.version)) {
    throw new Error(`应用「${rec.name}」已经是最新版本（${rec.source.version}）`);
  }

  const { config: nextConfig, secretChanges } = applyAppConfig(
    runtime.home,
    rec.id,
    manifest.config,
    rec.config,
    options.values,
    true,
  );

  const codeRoot = assistantAppCodeDir(runtime.home, rec.assistantId, rec.id);
  const newCodeDir = join(codeRoot, manifest.version);
  const dataDir = assistantAppDataDir(runtime.home, rec.assistantId, rec.id);
  mkdirSync(dataDir, { recursive: true });
  copyCodeDir(entry.path, newCodeDir);

  if (manifest.setup) {
    const { env: baseEnv, secrets: oldSecrets } = runtime.apps.configEnvironment(rec);
    const pendingEnv: Record<string, string> = { ...baseEnv };
    const pendingSecrets = [...oldSecrets];
    for (const [k, v] of Object.entries(nextConfig)) {
      pendingEnv[k] = Array.isArray(v) ? v.map(String).join(",") : String(v);
    }
    for (const change of secretChanges) {
      if (change.after) {
        const key = change.key.slice(`app:${rec.id}:config:`.length);
        try {
          const parsed = JSON.parse(change.after);
          const formatted = Array.isArray(parsed) ? parsed.map(String).join(",") : String(parsed);
          pendingEnv[key] = formatted;
          if (formatted) pendingSecrets.push(formatted);
        } catch { /* ignore */ }
      }
    }
    const setupResult = await runSetupCommand(
      runtime,
      rec,
      newCodeDir,
      manifest.setup,
      { ...pendingEnv, HOB_APP_DATA: dataDir },
      pendingSecrets,
    );
    if (!setupResult.ok) {
      rmSync(newCodeDir, { recursive: true, force: true });
      rec.source = { ...rec.source, updateError: setupResult.error };
      runtime.apps.save(rec);
      throw new Error(setupResult.error);
    }
  }

  const snapshot = {
    name: rec.name,
    summary: rec.summary,
    dir: rec.dir,
    command: rec.command,
    web: rec.web,
    running: rec.running,
    status: rec.status,
    source: { ...rec.source },
    config: rec.config ? { ...rec.config } : undefined,
  };

  if (snapshot.running) runtime.apps.stop(rec);

  for (const change of secretChanges) writeSecret(runtime.home, change.key, change.after);
  rec.name = manifest.name;
  rec.summary = manifest.description;
  rec.dir = newCodeDir;
  if (manifest.run) rec.command = manifest.run;
  else delete rec.command;
  rec.web = manifest.web;
  if (Object.keys(nextConfig).length) rec.config = nextConfig;
  else delete rec.config;
  rec.source = {
    sourceId: entry.source,
    sourceName: entry.sourceName,
    appId: manifest.id,
    version: manifest.version,
    previousVersion: snapshot.source.version,
    ...(manifest.run ? { run: manifest.run } : {}),
    ...(manifest.setup ? { setup: manifest.setup } : {}),
  };
  runtime.apps.save(rec);

  if (snapshot.running) {
    let startError: string | undefined;
    try {
      const child = await runtime.apps.run(rec);
      const started = await verifyStarted(runtime, rec, child);
      if (!started.ok) startError = started.error;
    } catch (error) {
      startError = runtime.apps.redact(rec, error instanceof Error ? error.message : String(error));
    }
    if (startError) {
      runtime.apps.stop(rec);
      for (const change of secretChanges) writeSecret(runtime.home, change.key, change.before ?? "");
      rec.name = snapshot.name;
      rec.summary = snapshot.summary;
      rec.dir = snapshot.dir;
      if (snapshot.command !== undefined) rec.command = snapshot.command;
      else delete rec.command;
      rec.web = snapshot.web;
      if (snapshot.config !== undefined) rec.config = snapshot.config;
      else delete rec.config;
      rec.source = { ...snapshot.source, updateError: startError };
      runtime.apps.save(rec);
      rmSync(newCodeDir, { recursive: true, force: true });
      try {
        const oldChild = await runtime.apps.run(rec);
        await verifyStarted(runtime, rec, oldChild);
      } catch { /* 尝试拉回旧版 */ }
      throw new Error(`新版本启动失败，已切回 ${snapshot.source.version}：${startError}`);
    }
    rec.since = new Date().toISOString();
    runtime.apps.save(rec);
  }

  pruneOldVersions(codeRoot, new Set([manifest.version, snapshot.source.version]));
  runtime.appUpdates.refresh();
  return { app: runtime.apps.summary(rec) };
}

/** 回滚到上一个保存的旧版本，保留数据目录不变。 */
export async function rollbackMarketApp(runtime: HobRuntime, id: string): Promise<{ app: AppSummary }> {
  const rec = runtime.apps.get(id);
  if (!rec) throw new Error(`没有这个应用：${id}`);
  const prevVersion = rec.source?.previousVersion;
  if (!rec.source || !prevVersion) throw new Error(`应用「${rec.name}」没有可回退的上一个版本`);

  const codeRoot = assistantAppCodeDir(runtime.home, rec.assistantId, rec.id);
  const prevDir = join(codeRoot, prevVersion);
  if (!existsSync(join(prevDir, "app.json"))) {
    throw new Error(`上一个版本（${prevVersion}）的代码目录已不存在`);
  }
  const manifest = parseAppManifest(JSON.parse(readFileSync(join(prevDir, "app.json"), "utf8")), prevDir);
  const wasRunning = rec.running;
  const abandonedVersion = rec.source.version;

  if (wasRunning) runtime.apps.stop(rec);

  rec.name = manifest.name;
  rec.summary = manifest.description;
  rec.dir = prevDir;
  if (manifest.run) rec.command = manifest.run;
  else delete rec.command;
  rec.web = manifest.web;
  rec.source = {
    sourceId: rec.source.sourceId,
    ...(rec.source.sourceName ? { sourceName: rec.source.sourceName } : {}),
    appId: rec.source.appId,
    version: manifest.version,
    ...(manifest.run ? { run: manifest.run } : {}),
    ...(manifest.setup ? { setup: manifest.setup } : {}),
  };
  runtime.apps.save(rec);

  if (abandonedVersion !== manifest.version) {
    rmSync(join(codeRoot, abandonedVersion), { recursive: true, force: true });
  }
  if (wasRunning) {
    const child = await runtime.apps.run(rec);
    await verifyStarted(runtime, rec, child);
    rec.since = new Date().toISOString();
    runtime.apps.save(rec);
  }
  runtime.appUpdates.refresh();
  return { app: runtime.apps.summary(rec) };
}

function sameAppUpdates(a: AppUpdate[], b: AppUpdate[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((item, index) => {
    const other = b[index]!;
    return (
      item.id === other.id &&
      item.appId === other.appId &&
      item.source === other.source &&
      item.current === other.current &&
      item.latest === other.latest &&
      item.run === other.run &&
      item.setup === other.setup &&
      item.runChanged === other.runChanged &&
      item.setupChanged === other.setupChanged
    );
  });
}

/** 计算所有从市场安装且来源有更高版本的应用。 */
export function findAppUpdates(apps: AppHost, sources: PluginSources): AppUpdate[] {
  let entries: SourceAppEntry[];
  try {
    entries = sources.appCatalog();
  } catch {
    return [];
  }
  const updates: AppUpdate[] = [];
  for (const rec of apps.list()) {
    if (!rec.source) continue;
    const match = entries.find(
      (entry) => entry.id === rec.source!.appId && entry.source === rec.source!.sourceId && !entry.error && entry.version,
    );
    if (!match || !newerPluginVersion(match.version, rec.source.version)) continue;
    const runChanged = (match.manifest.run ?? undefined) !== (rec.source.run ?? undefined);
    const setupChanged = (match.manifest.setup ?? undefined) !== (rec.source.setup ?? undefined);
    updates.push({
      id: rec.id,
      appId: rec.source.appId,
      source: rec.source.sourceId,
      current: rec.source.version,
      latest: match.version,
      ...(match.manifest.run ? { run: match.manifest.run } : {}),
      ...(match.manifest.setup ? { setup: match.manifest.setup } : {}),
      ...(runChanged ? { runChanged: true } : {}),
      ...(setupChanged ? { setupChanged: true } : {}),
    });
  }
  updates.sort((a, b) => a.id.localeCompare(b.id));
  return updates;
}

export interface AppUpdateCheckerOptions {
  apps: AppHost;
  sources: PluginSources;
  onChange?: (updates: AppUpdate[]) => void;
}

/** 跟踪已安装市场应用的更新状态，并在变化时推事件。 */
export class AppUpdateChecker {
  private result: AppUpdate[];

  constructor(private readonly options: AppUpdateCheckerOptions) {
    this.result = findAppUpdates(options.apps, options.sources);
  }

  status(): AppUpdate[] {
    return this.result;
  }

  sync(): AppUpdate[] {
    this.result = findAppUpdates(this.options.apps, this.options.sources);
    return this.result;
  }

  refresh(): AppUpdate[] {
    const next = findAppUpdates(this.options.apps, this.options.sources);
    const changed = !sameAppUpdates(this.result, next);
    this.result = next;
    if (changed) this.options.onChange?.(next);
    return next;
  }
}
