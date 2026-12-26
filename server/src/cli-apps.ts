// hob apps：在终端查看、启停、重启应用与阅读最近日志。
import type { AppLogLine, AppSummary } from "../../shared/types.ts";
import { formatAuthRequired, isAuthError, resolveCliConnection, type CliClient, type CliClientOptions } from "./cli-client.ts";
import { createStyler, supportsColor } from "./cli-sprite.ts";

export type AppsAction = "list" | "start" | "stop" | "restart" | "logs";

export interface RunAppsOptions {
  home: string;
  homeExplicit?: boolean;
  url?: string;
  action: AppsAction;
  appId?: string;
  tail: number;
  json: boolean;
  color?: boolean;
  env?: NodeJS.ProcessEnv;
  isTTY?: boolean;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  fetchImpl?: typeof fetch;
  clientFactory?: (opts: CliClientOptions) => CliClient;
}

function statusLabel(status: AppSummary["status"], color: boolean): string {
  const s = createStyler(color);
  if (status === "running") return s.ok("● 运行中");
  if (status === "failed") return s.danger("● 出错");
  return s.muted("○ 已停止");
}

function accessLabel(access: "private" | "key" | "public" | undefined): string {
  if (access === "public") return "公开";
  if (access === "key") return "访问密钥";
  if (access === "private") return "仅自己";
  return "无网页";
}

export function formatAppsList(apps: readonly AppSummary[], color: boolean): string {
  const s = createStyler(color);
  if (apps.length === 0) return `${s.muted("当前没有已创建的应用。")}\n`;

  const lines: string[] = [s.bold(`Hob 应用（共 ${apps.length} 个）`), ""];
  for (const app of apps) {
    const badge = statusLabel(app.status, color);
    const access = accessLabel(app.web?.access);
    const visits = app.visitsToday ? ` · 今日 ${app.visitsToday} 次访问` : "";
    const auto = app.autostart ? "" : " · 手动启动";
    lines.push(`  ${badge}  ${s.bold(app.name)} ${s.dim(`(${app.id})`)}`);
    lines.push(`         ${s.muted(app.summary || "无简介")} · ${access}${visits}${auto}`);
    if (app.url) lines.push(`         ${s.live(app.url)}`);
    else if (app.unavailable) lines.push(`         ${s.danger(app.unavailable)}`);
  }
  return `${lines.join("\n")}\n`;
}

export function formatAppLogs(appId: string, lines: readonly AppLogLine[], tail: number, color: boolean): string {
  const s = createStyler(color);
  const sliced = tail > 0 ? lines.slice(-tail) : [...lines];
  if (sliced.length === 0) return `${s.muted(`应用 ${appId} 暂无输出日志。`)}\n`;
  return `${sliced.map((entry) => {
    const time = entry.at.slice(11, 19);
    const text = entry.err ? s.danger(entry.text) : entry.text;
    return `${s.dim(time)} ${text}`;
  }).join("\n")}\n`;
}

export async function runApps(options: RunAppsOptions): Promise<number> {
  const env = options.env ?? process.env;
  const isTTY = options.isTTY ?? Boolean(process.stdout.isTTY);
  const color = options.color ?? supportsColor(env, isTTY);
  const s = createStyler(color);

  const conn = resolveCliConnection({
    home: options.home,
    homeExplicit: options.homeExplicit,
    url: options.url,
    env,
    fetchImpl: options.fetchImpl,
    clientFactory: options.clientFactory,
  });
  const client = conn.client;
  const failMsg = (error: unknown, fallback: string) => (
    isAuthError(error)
      ? `${formatAuthRequired(conn.url, conn.usedSavedToken)}\n`
      : `${fallback}：${error instanceof Error ? error.message : String(error)}\n`
  );

  if (options.action === "list") {
    try {
      const res = await client.getJson<{ apps?: AppSummary[] }>("/api/apps");
      const apps = Array.isArray(res.apps) ? res.apps : [];
      if (options.json) options.stdout(`${JSON.stringify({ apps }, null, 2)}\n`);
      else options.stdout(formatAppsList(apps, color));
      return 0;
    } catch (error) {
      options.stderr(failMsg(error, "获取应用列表失败"));
      return 1;
    }
  }

  const id = options.appId?.trim();
  if (!id) {
    options.stderr(`缺少应用 id。用法：hob apps ${options.action} <应用 id>\n`);
    return 1;
  }

  if (options.action === "logs") {
    try {
      const res = await client.getJson<{ lines?: AppLogLine[] }>(`/api/apps/${encodeURIComponent(id)}/log`);
      const lines = Array.isArray(res.lines) ? res.lines : [];
      if (options.json) options.stdout(`${JSON.stringify({ id, lines: options.tail > 0 ? lines.slice(-options.tail) : lines }, null, 2)}\n`);
      else options.stdout(formatAppLogs(id, lines, options.tail, color));
      return 0;
    } catch (error) {
      options.stderr(failMsg(error, "读取应用日志失败"));
      return 1;
    }
  }

  const verb = options.action === "start" ? "启动" : options.action === "stop" ? "停止" : "重启";
  try {
    const res = await client.postJson<{ app: AppSummary }>(`/api/apps/${encodeURIComponent(id)}/${options.action}`);
    if (options.json) {
      options.stdout(`${JSON.stringify(res)}\n`);
    } else {
      options.stdout(`${s.ok(`已${verb}`)}应用 ${s.bold(res.app.name)}（${res.app.id}） · ${statusLabel(res.app.status, color)}\n`);
    }
    return 0;
  } catch (error) {
    options.stderr(failMsg(error, `${verb}应用失败`));
    return 1;
  }
}
