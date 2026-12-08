// hob status：终端像素小火苗看板、结构化 JSON、Waybar 状态栏、实时监听与 Linux 原生桌面通知。
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AppSummary, Approval, AssistantSummary, HobEvent, Job } from "../../shared/types.ts";
import { createCliClient, readLocalConfigSnapshot, resolveLocalAuthCookie, type CliClient, type LiveStatusData } from "./cli-client.ts";
import { createStyler, renderTerminalFlame, sideBySide, supportsColor } from "./cli-sprite.ts";
import { layoutFile } from "./config.ts";

export type StatusFormat = "text" | "json" | "waybar";

export interface StatusSummary {
  running: boolean;
  version: string;
  url: string;
  home: string;
  layoutVersion?: number;
  assistant?: { id: string; name: string; sprite: string; busy: boolean };
  assistants: { total: number; busy: number; unread: number };
  approvals: { pending: number; items: Array<{ id: string; assistantId: string; assistantName: string; title: string }> };
  jobs: {
    running: number;
    queued: number;
    waiting: number;
    done: number;
    problem: number;
    active: Array<{ id: string; assistantId: string; assistantName: string; title: string; status: Job["status"]; step?: string }>;
  };
  apps: { running: number; failed: number; total: number };
  desktop?: { enabled: boolean; configured: boolean };
  error?: string;
}

export interface WaybarPayload {
  text: string;
  tooltip: string;
  class: "waiting" | "error" | "live" | "idle" | "offline";
}

export interface DesktopNotification {
  title: string;
  body: string;
  urgency: "low" | "normal" | "critical";
}

export type Notifier = (notification: DesktopNotification) => Promise<{ ok: true } | { ok: false; missing?: boolean; error: string }>;

/** 用 execFile 直接调用 notify-send（不经 shell 拼接，避免命令注入）。 */
export function createNotifySendNotifier(execFileImpl: typeof execFile = execFile): Notifier {
  return (notification) => new Promise((resolve) => {
    execFileImpl(
      "notify-send",
      ["--app-name=Hob", `--urgency=${notification.urgency}`, "--", notification.title, notification.body],
      { timeout: 5_000 },
      (error) => {
        if (!error) { resolve({ ok: true }); return; }
        const code = (error as NodeJS.ErrnoException).code;
        resolve({ ok: false, missing: code === "ENOENT", error: error.message });
      },
    );
  });
}

function readLayoutVersion(home: string): number | undefined {
  const file = layoutFile(home);
  if (!existsSync(file)) return undefined;
  try {
    const doc = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown };
    return typeof doc.version === "number" ? doc.version : undefined;
  } catch {
    return undefined;
  }
}

function readOfflineAssistants(home: string): Array<{ id: string; name: string; sprite: string }> {
  const root = join(home, "assistants");
  if (!existsSync(root)) return [];
  const out: Array<{ id: string; name: string; sprite: string }> = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const profilePath = join(root, entry.name, "profile.json");
    if (!existsSync(profilePath)) continue;
    try {
      const profile = JSON.parse(readFileSync(profilePath, "utf8")) as { id?: unknown; name?: unknown; sprite?: unknown; hidden?: unknown };
      if (profile.hidden === true) continue;
      out.push({
        id: typeof profile.id === "string" ? profile.id : entry.name,
        name: typeof profile.name === "string" ? profile.name : entry.name,
        sprite: typeof profile.sprite === "string" ? profile.sprite : "hob",
      });
    } catch {
      // 跳过损坏的档案文件
    }
  }
  return out;
}

function assistantNameMap(assistants: readonly AssistantSummary[]): Map<string, string> {
  return new Map(assistants.map((item) => [item.id, item.name]));
}

function pickAssistant(assistants: readonly { id: string; name: string; sprite: string; busy?: boolean }[], wantedId?: string) {
  if (wantedId) {
    const lower = wantedId.trim().toLowerCase();
    return assistants.find((item) => item.id.toLowerCase() === lower || item.name.toLowerCase() === lower);
  }
  return assistants.find((item) => item.id === "hob") ?? assistants[0];
}

function jobStepSummary(job: Job): string | undefined {
  const last = job.activity.at(-1);
  if (last?.text) return last.text.trim().slice(0, 72);
  if (job.statusReason) return job.statusReason.trim().slice(0, 72);
  return undefined;
}

export function buildLiveStatusSummary(input: {
  version: string;
  url: string;
  home: string;
  live: LiveStatusData;
  assistantId?: string;
}): StatusSummary {
  const { bootstrap, apps, desktop } = input.live;
  const visibleAssistants = bootstrap.assistants.filter((item) => !item.hidden);
  const names = assistantNameMap(bootstrap.assistants);
  const picked = pickAssistant(bootstrap.assistants, input.assistantId);
  const pendingApprovals = bootstrap.approvals.filter((item) => item.status === "pending");

  const runningJobs = bootstrap.jobs.filter((job) => job.status === "running");
  const queuedJobs = bootstrap.jobs.filter((job) => job.status === "queued");
  const waitingJobs = bootstrap.jobs.filter((job) => job.status === "waiting");
  const doneJobs = bootstrap.jobs.filter((job) => job.status === "done");
  const problemJobs = bootstrap.jobs.filter((job) => job.status === "stuck" || job.status === "failed");

  const activeJobs = [...runningJobs, ...waitingJobs, ...queuedJobs].slice(0, 5).map((job) => {
    const step = jobStepSummary(job);
    return {
      id: job.id,
      assistantId: job.assistantId,
      assistantName: job.assistantName || names.get(job.assistantId) || job.assistantId,
      title: job.title,
      status: job.status,
      ...(step ? { step } : {}),
    };
  });

  const runningApps = apps.filter((app) => app.status === "running").length;
  const failedApps = apps.filter((app) => app.status === "failed").length;

  return {
    running: true,
    version: input.version,
    url: input.url,
    home: input.home,
    layoutVersion: readLayoutVersion(input.home),
    ...(picked ? { assistant: { id: picked.id, name: picked.name, sprite: picked.sprite, busy: Boolean(picked.busy) } } : {}),
    assistants: {
      total: visibleAssistants.length,
      busy: visibleAssistants.filter((item) => item.busy).length,
      unread: visibleAssistants.reduce((sum, item) => sum + (item.unread || 0), 0),
    },
    approvals: {
      pending: pendingApprovals.length,
      items: pendingApprovals.slice(0, 5).map((item) => ({
        id: item.id,
        assistantId: item.assistantId,
        assistantName: names.get(item.assistantId) || item.assistantId,
        title: item.title,
      })),
    },
    jobs: {
      running: runningJobs.length,
      queued: queuedJobs.length,
      waiting: waitingJobs.length,
      done: doneJobs.length,
      problem: problemJobs.length,
      active: activeJobs,
    },
    apps: {
      running: runningApps,
      failed: failedApps,
      total: apps.length,
    },
    ...(desktop ? { desktop: { enabled: Boolean(desktop.enabled), configured: Boolean(desktop.url && desktop.tokenConfigured) } } : {}),
  };
}

export function buildOfflineStatusSummary(input: {
  version: string;
  url: string;
  home: string;
  assistantId?: string;
  error?: string;
}): StatusSummary {
  const localAssistants = readOfflineAssistants(input.home);
  const picked = pickAssistant(localAssistants, input.assistantId);
  return {
    running: false,
    version: input.version,
    url: input.url,
    home: input.home,
    layoutVersion: readLayoutVersion(input.home),
    ...(picked ? { assistant: { id: picked.id, name: picked.name, sprite: picked.sprite, busy: false } } : {}),
    assistants: { total: localAssistants.length, busy: 0, unread: 0 },
    approvals: { pending: 0, items: [] },
    jobs: { running: 0, queued: 0, waiting: 0, done: 0, problem: 0, active: [] },
    apps: { running: 0, failed: 0, total: 0 },
    ...(input.error ? { error: input.error } : {}),
  };
}

/** 生成 Waybar custom module 兼容的 JSON 负载，状态分级对齐 docs/copy.md 角标语义。 */
export function buildWaybarPayload(summary: StatusSummary): WaybarPayload {
  if (!summary.running) {
    return {
      text: "Hob 已停止",
      tooltip: `Hob v${summary.version}\n状态：未运行\n地址：${summary.url}`,
      class: "offline",
    };
  }
  const activeCount = summary.jobs.running + summary.jobs.queued + summary.jobs.waiting;
  const cls: WaybarPayload["class"] =
    summary.approvals.pending > 0 ? "waiting"
      : (summary.jobs.problem > 0 || summary.apps.failed > 0) ? "error"
        : (activeCount > 0 || summary.assistants.busy > 0) ? "live"
          : "idle";

  const parts: string[] = [];
  if (summary.approvals.pending > 0) parts.push(`${summary.approvals.pending}?`);
  if (activeCount > 0) parts.push(`${activeCount} 运行`);
  if (summary.jobs.problem > 0 || summary.apps.failed > 0) parts.push(`${summary.jobs.problem + summary.apps.failed} 异常`);
  const text = parts.length ? `Hob ${parts.join(" · ")}` : "Hob";

  const tooltipLines = [
    `Hob v${summary.version} (${summary.url})`,
    `助手：${summary.assistants.total} 个（进行中 ${summary.assistants.busy}）`,
    `待确认：${summary.approvals.pending} 项`,
    `任务：进行中 ${summary.jobs.running} · 排队 ${summary.jobs.queued} · 已完成 ${summary.jobs.done}`,
    `应用：运行中 ${summary.apps.running}/${summary.apps.total}`,
  ];
  if (summary.approvals.items.length) {
    tooltipLines.push("", ...summary.approvals.items.slice(0, 3).map((item) => `? [${item.assistantName}] ${item.title}`));
  }
  return { text, tooltip: tooltipLines.join("\n"), class: cls };
}

export function formatStatusText(summary: StatusSummary, options: {
  color: boolean;
  faces?: LiveStatusData["bootstrap"]["faces"];
  watching?: boolean;
}): string {
  const s = createStyler(options.color);
  const flame = renderTerminalFlame({
    sprite: summary.assistant?.sprite ?? "hob",
    faces: options.faces,
    color: options.color,
  });

  const stateBadge = summary.running ? s.ok("运行中") : s.muted("未运行");
  const layoutText = summary.layoutVersion ? ` (v${summary.layoutVersion})` : "";
  const titleSuffix = summary.assistant && summary.assistant.id !== "hob"
    ? ` · ${summary.assistant.name}`
    : "";

  const info: string[] = [
    `${s.bold(`Hob v${summary.version}${titleSuffix}`)} ${s.dim("·")} ${stateBadge}`,
    `${s.muted("地址")}      ${summary.url}`,
    `${s.muted("数据目录")}  ${summary.home}${layoutText}`,
  ];

  if (summary.running) {
    const busyText = summary.assistants.busy > 0 ? s.live(`${summary.assistants.busy} 个进行中`) : s.muted("全部空闲");
    const unreadText = summary.assistants.unread > 0 ? ` · ${s.ok(`${summary.assistants.unread} 条未读`)}` : "";
    info.push(`${s.muted("助手")}      ${summary.assistants.total} 个（${busyText}${unreadText}）`);

    const approvalText = summary.approvals.pending > 0
      ? s.accent(`${summary.approvals.pending} 项待确认`)
      : s.muted("0 项待确认");
    const problemCount = summary.jobs.problem + summary.apps.failed;
    const problemText = problemCount > 0 ? ` · ${s.danger(`${problemCount} 项受阻或失败`)}` : "";
    info.push(`${s.muted("待处理")}    ${approvalText}${problemText}`);

    const jobParts = [
      summary.jobs.running > 0 ? s.live(`${summary.jobs.running} 个进行中`) : "0 个进行中",
      ...(summary.jobs.queued > 0 ? [`${summary.jobs.queued} 个排队中`] : []),
      `${summary.jobs.done} 个近期已完成`,
    ];
    const appText = summary.apps.total > 0
      ? `   ${s.muted("应用")}  ${summary.apps.running}/${summary.apps.total} 个运行中`
      : "";
    info.push(`${s.muted("任务")}      ${jobParts.join(" · ")}${appText}`);
  } else {
    info.push(`${s.muted("本地助手")}  ${summary.assistants.total} 个`);
    if (summary.error) info.push(`${s.muted("连接结果")}  ${s.danger(summary.error)}`);
    info.push(`${s.muted("启动提示")}  运行 hob 启动服务，或运行 hob doctor 检查环境`);
  }

  const sections: string[] = [sideBySide(flame, info, 3).join("\n")];

  if (summary.jobs.active.length) {
    const lines = [s.bold("进行中的任务")];
    for (const job of summary.jobs.active) {
      const marker = job.status === "waiting" ? s.accent("?") : job.status === "queued" ? s.muted("○") : s.live("●");
      const step = job.step ? ` ${s.dim(`· ${job.step}`)}` : "";
      lines.push(`  ${marker} [${job.assistantName}] ${job.title}${step}`);
    }
    sections.push(lines.join("\n"));
  }

  if (summary.approvals.items.length) {
    const lines = [s.bold("待确认")];
    for (const approval of summary.approvals.items) {
      lines.push(`  ${s.accent("?")} [${approval.assistantName}] ${approval.title}`);
    }
    sections.push(lines.join("\n"));
  }

  if (options.watching) {
    sections.push(s.dim("实时监听中，按 Ctrl+C 退出。"));
  }

  return `${sections.join("\n\n")}\n`;
}

/** 跟踪已发送过的通知键，避免实时重连或重复事件导致重复弹窗。 */
export class NotificationTracker {
  private readonly seenApprovals = new Set<string>();
  private readonly seenJobStates = new Map<string, Job["status"]>();

  seed(data: LiveStatusData): void {
    this.seenApprovals.clear();
    for (const approval of data.bootstrap.approvals) {
      if (approval.status === "pending") this.seenApprovals.add(approval.id);
    }
    this.seenJobStates.clear();
    for (const job of data.bootstrap.jobs) {
      this.seenJobStates.set(job.id, job.status);
    }
  }

  fromEvent(event: HobEvent, assistantNames: ReadonlyMap<string, string>): DesktopNotification | undefined {
    if (event.type === "approval") {
      return this.onApproval(event.approval, assistantNames);
    }
    if (event.type === "job") {
      return this.onJob(event.job, assistantNames);
    }
    return undefined;
  }

  private onApproval(approval: Approval, assistantNames: ReadonlyMap<string, string>): DesktopNotification | undefined {
    if (approval.status !== "pending") {
      this.seenApprovals.delete(approval.id);
      return undefined;
    }
    if (this.seenApprovals.has(approval.id)) return undefined;
    this.seenApprovals.add(approval.id);
    const name = assistantNames.get(approval.assistantId) ?? approval.assistantId;
    return {
      title: `Hob · ${name}等待确认`,
      body: approval.title,
      urgency: "normal",
    };
  }

  private onJob(job: Job, assistantNames: ReadonlyMap<string, string>): DesktopNotification | undefined {
    const prev = this.seenJobStates.get(job.id);
    this.seenJobStates.set(job.id, job.status);
    if (prev === job.status) return undefined;
    if (job.status !== "done" && job.status !== "stuck" && job.status !== "failed") return undefined;
    const name = job.assistantName || assistantNames.get(job.assistantId) || job.assistantId;
    const label = job.status === "done" ? "已完成" : job.status === "stuck" ? "受阻" : "失败";
    const detail = job.statusReason ? `：${job.statusReason}` : "";
    return {
      title: `Hob · ${name}的任务${label}`,
      body: `${job.title}${detail}`,
      urgency: job.status === "done" ? "normal" : "critical",
    };
  }
}

function applyEventToLiveData(live: LiveStatusData, event: HobEvent): boolean {
  if (event.type === "assistant") {
    const idx = live.bootstrap.assistants.findIndex((a) => a.id === event.assistant.id);
    if (idx >= 0) live.bootstrap.assistants[idx] = event.assistant;
    else live.bootstrap.assistants.push(event.assistant);
    return true;
  }
  if (event.type === "assistant_removed") {
    live.bootstrap.assistants = live.bootstrap.assistants.filter((a) => a.id !== event.id);
    return true;
  }
  if (event.type === "approval") {
    const idx = live.bootstrap.approvals.findIndex((a) => a.id === event.approval.id);
    if (event.approval.status === "pending") {
      if (idx >= 0) live.bootstrap.approvals[idx] = event.approval;
      else live.bootstrap.approvals.unshift(event.approval);
    } else if (idx >= 0) {
      live.bootstrap.approvals.splice(idx, 1);
    }
    return true;
  }
  if (event.type === "job") {
    const idx = live.bootstrap.jobs.findIndex((j) => j.id === event.job.id);
    if (idx >= 0) live.bootstrap.jobs[idx] = event.job;
    else live.bootstrap.jobs.unshift(event.job);
    return true;
  }
  if (event.type === "activity") {
    const job = live.bootstrap.jobs.find((j) => j.id === event.jobId);
    if (job) {
      job.activity = [...job.activity.slice(-199), event.line];
      job.stats = event.stats;
      return true;
    }
    return false;
  }
  if (event.type === "app") {
    const idx = live.apps.findIndex((a) => a.id === event.app.id);
    if (idx >= 0) live.apps[idx] = event.app;
    else live.apps.push(event.app);
    return true;
  }
  if (event.type === "app_removed") {
    live.apps = live.apps.filter((a) => a.id !== event.id);
    return true;
  }
  return false;
}

export interface RunStatusOptions {
  home: string;
  version: string;
  url?: string;
  assistantId?: string;
  format: StatusFormat;
  watch: boolean;
  notify: boolean;
  color?: boolean;
  env?: NodeJS.ProcessEnv;
  isTTY?: boolean;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  fetchImpl?: typeof fetch;
  clientFactory?: (opts: { url: string; cookie?: string; fetchImpl?: typeof fetch }) => CliClient;
  notifier?: Notifier;
  signal?: AbortSignal;
}

function renderOutput(summary: StatusSummary, options: {
  format: StatusFormat;
  color: boolean;
  faces?: LiveStatusData["bootstrap"]["faces"];
  watching: boolean;
}): string {
  if (options.format === "json") return `${JSON.stringify(summary)}\n`;
  if (options.format === "waybar") return `${JSON.stringify(buildWaybarPayload(summary))}\n`;
  return formatStatusText(summary, { color: options.color, faces: options.faces, watching: options.watching });
}

export async function runStatus(options: RunStatusOptions): Promise<number> {
  const env = options.env ?? process.env;
  const isTTY = options.isTTY ?? Boolean(process.stdout.isTTY);
  const color = options.color ?? supportsColor(env, isTTY);
  const localConfig = readLocalConfigSnapshot(options.home, env);
  const targetUrl = (options.url ?? localConfig.url).replace(/\/+$/, "");
  const cookie = resolveLocalAuthCookie(targetUrl, localConfig);
  const factory = options.clientFactory ?? createCliClient;
  const client = factory({ url: targetUrl, cookie, fetchImpl: options.fetchImpl });

  let live: LiveStatusData | undefined;
  let lastError: string | undefined;
  try {
    live = await client.fetchLiveStatus();
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error);
  }

  const makeSummary = (): StatusSummary => (
    live
      ? buildLiveStatusSummary({ version: options.version, url: targetUrl, home: options.home, live, assistantId: options.assistantId })
      : buildOfflineStatusSummary({ version: options.version, url: targetUrl, home: options.home, assistantId: options.assistantId, error: lastError })
  );

  const emit = (watching: boolean) => {
    const rendered = renderOutput(makeSummary(), {
      format: options.format,
      color,
      faces: live?.bootstrap.faces,
      watching,
    });
    if (watching && options.format === "text" && isTTY) {
      options.stdout(`\x1b[2J\x1b[H${rendered}`);
    } else {
      options.stdout(rendered);
    }
  };

  if (!options.watch) {
    emit(false);
    return 0;
  }

  const tracker = new NotificationTracker();
  if (live) tracker.seed(live);
  const notifier = options.notifier ?? createNotifySendNotifier();
  let warnedMissingNotify = false;

  emit(true);

  return await new Promise<number>((resolve) => {
    let settled = false;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;

    const scheduleRender = () => {
      if (refreshTimer) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined;
        emit(true);
      }, 120);
    };

    const unsubscribe = client.subscribeEvents({
      onOpen: () => {
        void client.fetchLiveStatus().then((fresh) => {
          live = fresh;
          lastError = undefined;
          tracker.seed(fresh);
          scheduleRender();
        }).catch(() => undefined);
      },
      onClose: () => {
        if (live) {
          live = undefined;
          lastError = "与 Hob 服务的实时连接已断开，正在重连。";
          scheduleRender();
        }
      },
      onEvent: (event) => {
        if (!live) return;
        const names = assistantNameMap(live.bootstrap.assistants);
        const changed = applyEventToLiveData(live, event);
        if (options.notify) {
          const notice = tracker.fromEvent(event, names);
          if (notice) {
            void notifier(notice).then((res) => {
              if (!res.ok && res.missing && !warnedMissingNotify) {
                warnedMissingNotify = true;
                options.stderr("未检测到 notify-send，已跳过系统桌面通知。\n");
              }
            });
          }
        }
        if (changed) scheduleRender();
      },
    });

    const cleanup = () => {
      if (settled) return;
      settled = true;
      if (refreshTimer) clearTimeout(refreshTimer);
      unsubscribe();
      process.off("SIGINT", cleanup);
      process.off("SIGTERM", cleanup);
      options.signal?.removeEventListener("abort", cleanup);
      resolve(0);
    };

    if (options.signal?.aborted) { cleanup(); return; }
    options.signal?.addEventListener("abort", cleanup, { once: true });
    process.once("SIGINT", cleanup);
    process.once("SIGTERM", cleanup);
  });
}
