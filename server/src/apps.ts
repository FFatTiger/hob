import { spawn, type ChildProcess } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { t } from "../../shared/i18n.ts";
import type { AppLogLine, AppStatus, AppSummary, AppsMode, AppsSettings, Approval, ApprovalOption, Iso, Place } from "../../shared/types.ts";
import { assistantAppsPath, engineDir, writeAtomic } from "./config.ts";
import { proxyEnvironment } from "./network-proxy.ts";
import type { HobRuntime } from "./runtime.ts";
import type { ScriptTool } from "./script-tools.ts";

/** 应用 id：小写字母、数字和连字符，不超过 63 个字符，能直接当域名的一段。 */
export const APP_ID_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const LOG_LINES = 500;
const STOP_GRACE_MS = 3_000;
/**
 * 时间参数：测试里改小（见 AppHost.timing）。退避：第 1、2、3 次退出后分别等 2 秒、10 秒、60 秒再起；
 * 10 分钟内第 4 次退出就停下（即「重启 3 次都没起来」）；启动后 15 秒内没有响应就算起不来。
 */
export const APP_TIMING = { restartDelaysMs: [2_000, 10_000, 60_000], restartWindowMs: 10 * 60_000, maxExits: 4, readyMs: 15_000 };
const DEDUPE_MS = 10 * 60_000;
const HOURLY_CAP = 20;
const TOKEN_TTL_MS = 60_000;
const COOKIE_TTL_MS = 30 * 24 * 3600_000;

/** 应用的元数据和运行意图，存在 assistants/<id>/apps.json。运行时的进程和输出只在内存里。 */
export interface AppRecord {
  id: string;
  name: string;
  summary: string;
  assistantId: string;
  /** 启动它的会话：卡片、通知和出错事件都回到这里 */
  place?: Place;
  /** 运行目录（绝对路径）；命令和静态文件都在这里 */
  dir: string;
  command?: string;
  web: boolean;
  public: boolean;
  /** 用户或助手想让它跑着：Hob 重启后据此拉起，出错停下后为假 */
  running: boolean;
  status: AppStatus;
  since: Iso;
  /** 对话里启动它的那张卡片：第一次启动时落一张，之后不重复 */
  itemId?: string;
  /** Hob 重启后要不要自动拉起来。旧记录没写时读成 true；为假的在 Hob 重启后是「已停止」 */
  autostart: boolean;
  createdAt: Iso;
}

interface Proc {
  child?: ChildProcess;
  port?: number;
  lines: AppLogLine[];
  /** 最近 10 分钟内的退出时间 */
  exits: number[];
  restarts: number;
  timer?: NodeJS.Timeout;
  revoke?: () => void;
}

/** Hob 端口上最近一次的请求来源：应用地址按它算，没有 apps.url 时不猜反代后面的地址。 */
export interface HobOrigin {
  proto: string;
  host: string;
  viaProxy: boolean;
}

export interface AppAddress {
  url?: string;
  unavailable?: string;
}

export function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try { process.kill(-child.pid!, signal); }
  catch { try { child.kill(signal); } catch { /* 已经退出 */ } }
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = (probe.address() as AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
}

function pipeLines(stream: Readable | null, onLine: (line: string) => void): void {
  if (!stream) return;
  stream.setEncoding("utf8");
  let rest = "";
  stream.on("data", (chunk: string) => {
    const parts = (rest + chunk).split("\n");
    rest = parts.pop() ?? "";
    for (const line of parts) onLine(line.replace(/\r$/, ""));
  });
  stream.on("end", () => { if (rest) onLine(rest); rest = ""; });
}

function readRecords(file: string): AppRecord[] {
  if (!existsSync(file)) return [];
  try {
    const records = JSON.parse(readFileSync(file, "utf8")) as AppRecord[];
    // 旧记录没有 autostart：那时候所有在跑的应用都随 Hob 启动，照旧
    for (const rec of records) if (typeof rec.autostart !== "boolean") rec.autostart = true;
    return records;
  } catch (error) { console.error(`应用记录读不出来，跳过：${file}`, error); return []; }
}

/** 从 name 推出一个 id：只留小写字母和数字，其余换成连字符；推不出来（比如全是中文）就随机一个。 */
export function deriveAppId(name: string): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63).replace(/-+$/, "");
  return base && APP_ID_RE.test(base) ? base : `app-${randomBytes(3).toString("hex")}`;
}

/**
 * 应用的进程、记录和对外地址。进程用 bash -c 在应用目录里跑，带 PORT 和工具桥（HOB_TOOLS_URL，和定时检查脚本一样）。
 * 工具列表由 toolsFor 给：助手能用的那批，加上 $notify / $handoff。
 */
export class AppHost {
  private readonly records = new Map<string, AppRecord>();
  private readonly procs = new Map<string, Proc>();
  private readonly tokens = new Map<string, { appId: string; expires: number }>();
  private readonly sent = new Map<string, Map<string, number>>();
  private readonly hourly = new Map<string, { hour: number; count: number; noticed: boolean }>();
  private origin?: HobOrigin;
  /** 应用端口没能打开（被占用等）：原因写进地址和工具返回 */
  listenError?: string;
  /** Hob 端口；apps.port 不写时应用端口 = 它 + 1。startHob 启动时设置。 */
  hobPort: number;
  readonly timing = { ...APP_TIMING, restartDelaysMs: [...APP_TIMING.restartDelaysMs] };

  constructor(
    private readonly runtime: HobRuntime,
    private readonly toolsFor: (app: AppRecord) => Promise<ScriptTool[]>,
  ) {
    this.hobPort = runtime.config.port;
    for (const assistant of runtime.store.assistants()) {
      for (const rec of readRecords(assistantAppsPath(runtime.home, assistant.id))) this.records.set(rec.id, rec);
    }
  }

  /** 应用端口：false 表示不开。同源方式下应用走 Hob 自己的地址，不写就不开；Hob 端口为 0（临时端口）时应用也用临时端口。 */
  get appsPort(): number | false {
    const apps = this.runtime.config.apps;
    if (apps.port !== undefined) return apps.port;
    if (apps.sameOrigin) return false;
    return this.hobPort ? this.hobPort + 1 : 0;
  }

  get(id: string): AppRecord | undefined { return this.records.get(id); }

  /** 还在的助手的应用（归档了的不列）。 */
  list(assistantId?: string): AppRecord[] {
    return [...this.records.values()]
      .filter((rec) => (assistantId ? rec.assistantId === assistantId : this.runtime.store.assistant(rec.assistantId)))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /** 新建记录时用：id 全局唯一（域名和路径都靠它分应用）。 */
  uniqueId(name: string): string {
    const base = deriveAppId(name);
    let id = base;
    for (let n = 2; this.records.has(id); n++) id = `${base.slice(0, 63 - String(n).length - 1).replace(/-+$/, "")}-${n}`;
    return id;
  }

  /** 写回这个助手的 apps.json，并通知界面。 */
  save(rec: AppRecord): void {
    this.records.set(rec.id, rec);
    this.persist(rec.assistantId);
    this.runtime.bus.emit({ type: "app", app: this.summary(rec) });
  }

  private persist(assistantId: string): void {
    const file = assistantAppsPath(this.runtime.home, assistantId);
    mkdirSync(dirname(file), { recursive: true });
    const mine = this.list(assistantId);
    writeAtomic(file, `${JSON.stringify(mine, null, 2)}\n`);
  }

  summary(rec: AppRecord): AppSummary {
    const last = this.procs.get(rec.id)?.lines.at(-1);
    const address = this.address(rec);
    return {
      id: rec.id,
      name: rec.name,
      summary: rec.summary,
      assistantId: rec.assistantId,
      status: rec.status,
      since: rec.since,
      ...(rec.place?.groupId || rec.place?.topicId ? { place: rec.place } : {}),
      autostart: rec.autostart,
      ...(rec.web ? { web: { public: rec.public } } : {}),
      ...(rec.itemId ? { itemId: rec.itemId } : {}),
      ...(last ? { last } : {}),
      ...(address.url ? { url: address.url } : {}),
      ...(address.unavailable ? { unavailable: address.unavailable } : {}),
    };
  }

  /** 应用的对外地址（见 docs/architecture.md「应用从哪个地址提供」）。不能算出来时说明原因，不猜。 */
  address(rec: AppRecord): AppAddress {
    if (!rec.web) return {};
    const apps = this.runtime.config.apps;
    const base = this.hobBase();
    if (apps.sameOrigin) return { url: `${base}/apps/${rec.id}/` };
    if (apps.url) return { url: apps.url.includes("{app}") ? `${apps.url.replace("{app}", rec.id).replace(/\/$/, "")}/` : `${apps.url.replace(/\/$/, "")}/${rec.id}/` };
    if (this.listenError) return { unavailable: this.listenError };
    if (this.appsPort === false) return { unavailable: "应用端口关了（apps.port 为 false），启动配置里又没填 apps.url，应用没有对外地址。" };
    if (this.origin?.viaProxy) {
      return { unavailable: "Hob 在 HTTPS 反代后面，但启动配置里没填 apps.url，这里不猜地址。请在 config.json 的 apps.url 里填应用的对外地址（设置 → 应用 有配法）。本机试用不受影响。" };
    }
    const hostname = (this.origin?.host ?? `127.0.0.1:${this.hobPort}`).replace(/:\d+$/, "");
    return { url: `${this.origin?.proto ?? "http"}://${hostname}:${this.appsPort}/${rec.id}/` };
  }

  /** Hob 自己的地址（协议加主机名），没有请求过就用本机地址。 */
  hobBase(): string {
    return this.origin ? `${this.origin.proto}://${this.origin.host}` : `http://127.0.0.1:${this.hobPort}`;
  }

  /** 设置 → 应用 要显示的东西：现在的方式、端口、对外地址、探测地址。只读，改在启动配置里改。 */
  settings(): AppsSettings {
    const apps = this.runtime.config.apps;
    const mode: AppsMode = apps.sameOrigin ? "same" : !apps.url ? "port" : apps.url.includes("{app}") ? "subdomain" : "domain";
    const port = this.appsPort;
    const first = this.list().find((rec) => rec.web);
    const address = first ? this.address(first) : undefined;
    return {
      mode,
      ...(port === false ? {} : { port }),
      ...(apps.url ? { template: apps.url } : {}),
      ...(address?.url ? { url: address.url } : {}),
      ...(address?.url ? { probe: new URL(".hob/ping", address.url).href } : {}),
      ...(address?.unavailable ? { unavailable: address.unavailable } : {}),
      ...(this.listenError ? { portError: this.listenError } : {}),
    };
  }

  /** 记下用户这次打开 Hob 用的协议和主机名：有反代带的 X-Forwarded-Host / X-Forwarded-Proto 就用它们。 */
  recordOrigin(request: Request): void {
    const host = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() || request.headers.get("host");
    if (!host) return;
    const forwarded = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
    this.origin = { proto: forwarded || new URL(request.url).protocol.slice(0, -1), host, viaProxy: forwarded === "https" };
  }

  get hobOrigin(): HobOrigin | undefined { return this.origin; }

  /** 启动：记为运行中，带命令的起进程；返回进程（没有命令的静态网页返回 undefined）。 */
  async run(rec: AppRecord): Promise<ChildProcess | undefined> {
    rec.running = true;
    rec.status = "running";
    rec.since = new Date().toISOString();
    this.save(rec);
    return rec.command ? this.spawn(rec) : undefined;
  }

  /** 停下：不再运行，目录和记录都留着。 */
  stop(rec: AppRecord): void {
    rec.running = false;
    rec.status = "stopped";
    rec.since = new Date().toISOString();
    this.save(rec);
    this.kill(rec.id);
  }

  /** 助手归档：它的应用全部停下（不再拉起来）。 */
  stopAssistant(assistantId: string): void {
    for (const rec of this.list(assistantId)) if (rec.running) this.stop(rec);
  }

  /** 删掉记录（目录里的文件留着）。 */
  remove(rec: AppRecord): void {
    this.kill(rec.id);
    this.procs.delete(rec.id);
    this.records.delete(rec.id);
    this.persist(rec.assistantId);
    this.runtime.bus.emit({ type: "app_removed", id: rec.id });
  }

  /** 改谁能打开。就地改：调用方手里的记录和保存的是同一个对象，返回给界面的才是新状态。 */
  setPublic(rec: AppRecord, open: boolean): void {
    rec.public = open;
    this.save(rec);
  }

  /** 改要不要随 Hob 启动。只影响下次 Hob 启动时拉不拉它，现在在跑的照常跑。 */
  setAutostart(rec: AppRecord, on: boolean): void {
    rec.autostart = on;
    this.save(rec);
  }

  /**
   * 群归档了（连它的话题一起）：在里面建的应用归回建它的那个助手的主对话，照常运行；
   * 之后的卡片和出错事件都去主对话。
   */
  leaveGroup(groupIds: string[]): void {
    const gone = new Set(groupIds);
    for (const rec of this.records.values()) {
      if (!rec.place?.groupId || !gone.has(rec.place.groupId)) continue;
      delete rec.place;
      this.save(rec);
    }
  }

  logs(id: string): AppLogLine[] {
    return this.procs.get(id)?.lines ?? [];
  }

  restarts(id: string): number {
    return this.procs.get(id)?.restarts ?? 0;
  }

  port(id: string): number | undefined {
    return this.procs.get(id)?.port;
  }

  /** 进程还在跑（有子进程）。 */
  alive(id: string): boolean {
    return Boolean(this.procs.get(id)?.child);
  }

  /**
   * 启动 Hob 时把记着「运行中」的应用拉起来；起不来的按出错处理。
   * 不随 Hob 启动的（autostart 为假）记成「已停止」：不当成出错，也不发事件，用户要用时手动启动。
   */
  async resume(): Promise<void> {
    for (const rec of this.records.values()) {
      if (!rec.running) continue;
      if (!rec.autostart) {
        this.stop(rec);
        continue;
      }
      if (!rec.command) continue;
      try { await this.spawn(rec); }
      catch (error) { this.failed(rec, "没能启动", `原因：${error instanceof Error ? error.message : String(error)}`); }
    }
  }

  /** 等网页起来：任何 HTTP 响应都算；进程先退出就直接返回 false。 */
  async waitReady(id: string, child: ChildProcess): Promise<boolean> {
    const port = this.port(id);
    const deadline = Date.now() + this.timing.readyMs;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) return false;
      try {
        const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1_000) });
        await response.body?.cancel();
        return true;
      } catch { /* 还没监听 */ }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return false;
  }

  async spawn(rec: AppRecord): Promise<ChildProcess> {
    const proc = this.proc(rec.id);
    clearTimeout(proc.timer);
    proc.timer = undefined;
    proc.revoke?.();
    const port = await freePort();
    const { scriptTools, home, plugins, settings } = this.runtime;
    await scriptTools.start();
    const credential = scriptTools.issue({ tools: () => this.toolsFor(this.records.get(rec.id) ?? rec) });
    proc.revoke = credential.revoke;
    proc.port = port;
    const env = scriptTools.environment(
      { ...proxyEnvironment(process.env, settings.settings.general), PORT: String(port) },
      credential.token,
      [join(engineDir(home), "bin"), ...plugins.binDirsForAssistant(rec.assistantId)],
    );
    const child = spawn("/bin/bash", ["-c", rec.command!], { cwd: rec.dir, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    proc.child = child;
    pipeLines(child.stdout, (text) => this.push(proc, text, false));
    pipeLines(child.stderr, (text) => this.push(proc, text, true));
    child.on("error", (error) => { this.push(proc, error.message, true); this.exited(rec.id, child, -1, null); });
    child.on("exit", (code, signal) => this.exited(rec.id, child, code, signal));
    return child;
  }

  private proc(id: string): Proc {
    let proc = this.procs.get(id);
    if (!proc) {
      proc = { lines: [], exits: [], restarts: 0 };
      this.procs.set(id, proc);
    }
    return proc;
  }

  private push(proc: Proc, text: string, err: boolean): void {
    proc.lines.push({ at: new Date().toISOString(), text, ...(err ? { err: true as const } : {}) });
    if (proc.lines.length > LOG_LINES) proc.lines.splice(0, proc.lines.length - LOG_LINES);
  }

  private exited(id: string, child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    const proc = this.procs.get(id);
    // 停过或已经换了新进程的，这次退出不算数
    if (!proc || proc.child !== child) return;
    proc.child = undefined;
    proc.revoke?.();
    proc.revoke = undefined;
    this.push(proc, t("进程退出了（{code}）", { code: code ?? signal ?? "未知" }), true);
    const rec = this.records.get(id);
    if (!rec?.running) return;
    const now = Date.now();
    proc.exits = [...proc.exits.filter((at) => now - at < this.timing.restartWindowMs), now];
    if (proc.exits.length >= this.timing.maxExits) {
      // -1 是 spawn 本身出错（没有 exit 事件），不是进程退出
      const last = code !== null && code >= 0 ? `退出码 ${code}` : (signal ?? "没能启动");
      this.failed(rec, "退出了，10 分钟内重启 3 次都没起来", `最后一次${last}，最后 20 行输出：\n${proc.lines.slice(-20).map((line) => line.text).join("\n") || "（没有输出）"}`);
      return;
    }
    proc.restarts++;
    proc.timer = setTimeout(() => {
      proc.timer = undefined;
      const current = this.records.get(id);
      if (!current?.running || proc.child) return;
      this.spawn(current).catch((error: unknown) => this.failed(current, "没能启动", `原因：${error instanceof Error ? error.message : String(error)}`));
    }, this.timing.restartDelaysMs[Math.min(proc.exits.length, this.timing.restartDelaysMs.length) - 1]!);
  }

  /** 停在出错：记录改成出错，并把这件事（headline 说发生了什么，detail 说最后一次的情况）送给应用所在的会话。 */
  private failed(rec: AppRecord, headline: string, detail: string): void {
    this.kill(rec.id);
    const current = this.records.get(rec.id) ?? rec;
    current.running = false;
    current.status = "failed";
    current.since = new Date().toISOString();
    this.save(current);
    const text = `应用「${rec.name}」（${rec.id}）${headline}，现在停着。${detail}`;
    this.runtime.router.event(rec.assistantId, text, undefined, rec.place).catch((error: unknown) => console.error("应用出错事件没送到：", error));
  }

  private kill(id: string): void {
    const proc = this.procs.get(id);
    if (!proc) return;
    clearTimeout(proc.timer);
    proc.timer = undefined;
    proc.revoke?.();
    proc.revoke = undefined;
    const child = proc.child;
    proc.child = undefined;
    if (!child) return;
    killGroup(child, "SIGTERM");
    const timer = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) killGroup(child, "SIGKILL"); }, STOP_GRACE_MS);
    timer.unref();
  }

  /** Hob 关机：杀掉所有应用进程，但记录里的「运行中」留着，下次启动再拉起。 */
  async close(): Promise<void> {
    const waits: Promise<void>[] = [];
    for (const proc of this.procs.values()) {
      clearTimeout(proc.timer);
      proc.revoke?.();
      const child = proc.child;
      proc.child = undefined;
      if (!child) continue;
      waits.push(new Promise<void>((resolve) => {
        const timer = setTimeout(() => { killGroup(child, "SIGKILL"); resolve(); }, STOP_GRACE_MS);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
        killGroup(child, "SIGTERM");
      }));
    }
    await Promise.all(waits);
  }

  /** 应用对外发的话：同一句 10 分钟内只送一次，每小时最多 20 条。 */
  relay(id: string, text: string, handoff: boolean): { ok: true; dropped?: "duplicate" | "hourly" | "stopped" } {
    const rec = this.records.get(id);
    if (!rec?.running) return { ok: true, dropped: "stopped" };
    const now = Date.now();
    const seen = this.sent.get(id) ?? new Map<string, number>();
    this.sent.set(id, seen);
    for (const [key, at] of seen) if (now - at >= DEDUPE_MS) seen.delete(key);
    if (seen.has(text)) return { ok: true, dropped: "duplicate" };
    seen.set(text, now);
    const hour = Math.floor(now / 3_600_000);
    let bucket = this.hourly.get(id);
    if (!bucket || bucket.hour !== hour) this.hourly.set(id, (bucket = { hour, count: 0, noticed: false }));
    bucket.count++;
    if (bucket.count > HOURLY_CAP) {
      if (!bucket.noticed) {
        bucket.noticed = true;
        void this.runtime.router.addItem(rec.assistantId, { kind: "note", icon: "info", text: t("应用「{name}」这一小时发的消息太多，后面的没有转发", { name: rec.name }) }, rec.place);
      }
      return { ok: true, dropped: "hourly" };
    }
    if (handoff) {
      this.runtime.router.event(rec.assistantId, `应用「${rec.name}」交来：${text}`, undefined, rec.place).catch((error: unknown) => console.error("应用交接没送到：", error));
    } else {
      void this.runtime.router.addItem(rec.assistantId, { kind: "assistant", text: t("应用「{name}」：{text}", { name: rec.name, text }) }, rec.place);
    }
    return { ok: true };
  }

  /** 一次性的登录令牌：60 秒、只能用一次、绑定应用。 */
  issueToken(appId: string): string {
    const now = Date.now();
    for (const [key, entry] of this.tokens) if (entry.expires <= now) this.tokens.delete(key);
    const token = randomBytes(24).toString("hex");
    this.tokens.set(token, { appId, expires: now + TOKEN_TTL_MS });
    return token;
  }

  consumeToken(appId: string, token: string): boolean {
    const entry = this.tokens.get(token);
    this.tokens.delete(token);
    return Boolean(entry) && entry!.appId === appId && entry!.expires > Date.now();
  }

  /** 应用源上的登录 cookie：签名加过期时间，绑定应用 id，不用存服务端状态。 */
  appCookieValue(appId: string): string {
    const expires = Date.now() + COOKIE_TTL_MS;
    return `${expires}.${this.sign(appId, expires)}`;
  }

  validAppCookie(appId: string, value: string | undefined): boolean {
    if (!value) return false;
    const dot = value.indexOf(".");
    if (dot <= 0) return false;
    const expires = Number(value.slice(0, dot));
    if (!(expires > Date.now())) return false;
    const given = Buffer.from(value.slice(dot + 1), "utf8");
    const expected = Buffer.from(this.sign(appId, expires), "utf8");
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  private sign(appId: string, expires: number): string {
    return createHmac("sha256", this.runtime.config.cookieSecret).update(`app:${appId}:${expires}`).digest("hex");
  }

  /** 公开确认卡的答复：A 公开，B 先不公开；答完卡片关掉，应用的公开状态照答案改。 */
  answerPublic(approval: Approval, key: ApprovalOption["key"] | undefined): { status: number; body: Record<string, unknown> } {
    if (key !== "A" && key !== "B") return { status: 400, body: { error: "没有这个选项" } };
    const id = approval.app!.id;
    const rec = this.records.get(id);
    const answered: Approval = { ...approval, status: "answered", chosen: key, answeredAt: new Date().toISOString() };
    this.runtime.store.saveApproval(answered);
    this.runtime.bus.emit({ type: "approval", approval: answered });
    if (key === "A") {
      if (!rec) return { status: 404, body: { error: "应用已删除" } };
      this.setPublic(rec, true);
    }
    return { status: 200, body: { ok: true } };
  }
}
