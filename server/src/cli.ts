// hob 命令行子命令入口：仅在执行只读查询或帮助命令时动态加载，不启动服务和模型引擎。
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { runDoctor, type RunDoctorOptions } from "./cli-doctor.ts";
import { runStatus, type Notifier, type StatusFormat } from "./cli-status.ts";
import { validateServiceUrl, type CliClient } from "./cli-client.ts";
import { expandHome, resolveHome } from "./config.ts";

export interface CliRuntimeIo {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  env?: NodeJS.ProcessEnv;
  isTTY?: boolean;
  platform?: NodeJS.Platform;
  nodeVersion?: string;
  fetchImpl?: typeof fetch;
  clientFactory?: (opts: { url: string; cookie?: string; fetchImpl?: typeof fetch }) => CliClient;
  notifier?: Notifier;
  hasCommand?: RunDoctorOptions["hasCommand"];
  signal?: AbortSignal;
}

export function readHobVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export function formatMainHelp(version: string): string {
  return [
    `Hob v${version} · 自托管个人助手`,
    "",
    "用法：",
    "  hob                          启动 Hob 服务",
    "  hob status [选项]            查看运行状态与助手看板",
    "  hob doctor [选项]            检查本机运行环境与数据目录",
    "  hob layout [--dry-run | --restore]  检查或恢复数据目录布局",
    "  hob restore <备份文件或 URL> [选项]  从备份归档恢复数据（hob restore --help 查看参数）",
    "  hob --version                显示版本号",
    "  hob --help                   显示帮助信息",
    "",
    "status 常用选项：",
    "  -a, --assistant <id>         以指定助手的像素火苗展示看板（如 hacker、dev）",
    "  -w, --watch                  连接实时事件流持续刷新",
    "  -n, --notify                 结合实时监听通过 notify-send 发送桌面通知",
    "      --json                   输出结构化 JSON",
    "      --format <类型>          输出格式：text | json | waybar",
    "      --home <目录>            指定数据目录（默认读取 HOB_HOME 或 ~/.hob）",
    "      --url <地址>             指定 Hob 服务地址",
    "      --no-color               禁用终端颜色",
    "",
    "常用环境变量：",
    "  HOB_HOME              数据目录（默认 ~/.hob）",
    "  HOB_PORT              HTTP 监听端口（默认 30148）",
    "  HOB_HOST              监听地址（默认 127.0.0.1）",
    "  HOB_PASSWORD          首次启动登录密码",
    "  HOB_APPS_PORT         应用独立端口（默认 HOB_PORT + 1，填 off 关闭）",
    "  HOB_APPS_URL          应用对外地址（如 https://apps.example.com 或 https://{app}.apps.example.com）",
    "  HOB_APPS_SAME_ORIGIN  设为 1 或 true 时应用挂在 Hob 同源 /apps/<id>/ 下",
    "  HOB_DESKTOP_URL       云桌面地址（配合 HOB_DESKTOP_TOKEN 或 HOB_DESKTOP_TOKEN_FILE）",
    "  HOB_KIOKU_URL         Kioku 记忆服务地址（配合 HOB_KIOKU_API_KEY 或 HOB_KIOKU_API_KEY_FILE）",
    "  HOB_BACKUP_DIR        部署指定的本地备份目录（可配合 HOB_BACKUP_PASSWORD）",
    "",
    "首次启动示例：",
    "  HOB_PASSWORD='你的密码' hob",
    "",
    "运行 hob <子命令> --help 查看对应子命令说明。",
    "",
  ].join("\n");
}

function formatStatusHelp(): string {
  return [
    "用法：hob status [选项]",
    "",
    "查看运行中的 Hob 助手、任务、待确认审批和应用状态；服务未运行时展示本地概况。",
    "",
    "选项：",
    "  -a, --assistant <id>         显示指定助手的像素火苗（可填 id 或名称）",
    "  -w, --watch                  订阅 /api/events/ws 实时刷新（搭配 --format waybar 输出流式 JSON）",
    "  -n, --notify                 有新审批或任务结束时调用 notify-send 弹出桌面通知（自动开启监听）",
    "      --json                   输出结构化 JSON（等同 --format json）",
    "      --format <类型>          输出格式：text | json | waybar（默认 text）",
    "      --home <目录>            指定 Hob 数据目录",
    "      --url <地址>             指定 Hob 服务地址",
    "      --no-color               禁用终端 ANSI 颜色",
    "  -h, --help                   显示本帮助",
    "",
  ].join("\n");
}

function formatDoctorHelp(): string {
  return [
    "用法：hob doctor [选项]",
    "",
    "只读检查 Node.js 版本、HOB_HOME 数据目录与权限、服务连通性、模型配置与本机工具。",
    "",
    "选项：",
    "      --json                   以 JSON 格式输出检查报告",
    "      --home <目录>            指定 Hob 数据目录",
    "      --url <地址>             指定 Hob 服务地址",
    "      --no-color               禁用终端 ANSI 颜色",
    "  -h, --help                   显示本帮助",
    "",
  ].join("\n");
}

function resolveTargetHome(homeFlag: string | undefined, env: NodeJS.ProcessEnv): string {
  return homeFlag?.trim() ? expandHome(homeFlag.trim()) : resolveHome(env);
}

function parseColorFlag(noColor: boolean | undefined): boolean | undefined {
  return noColor ? false : undefined;
}

export async function runCli(argv: readonly string[], io: CliRuntimeIo = {}): Promise<number> {
  const stdout = io.stdout ?? ((text: string) => { process.stdout.write(text); });
  const stderr = io.stderr ?? ((text: string) => { process.stderr.write(text); });
  const env = io.env ?? process.env;
  const version = readHobVersion();
  const [command, ...rest] = argv;

  if (!command || command === "help" || command === "--help" || command === "-h") {
    stdout(formatMainHelp(version));
    return 0;
  }

  if (command === "version" || command === "--version" || command === "-v") {
    stdout(`hob ${version}\n`);
    return 0;
  }

  if (command === "status") {
    let parsed: ReturnType<typeof parseArgs>;
    try {
      parsed = parseArgs({
        args: [...rest],
        strict: true,
        allowPositionals: false,
        options: {
          assistant: { type: "string", short: "a" },
          watch: { type: "boolean", short: "w", default: false },
          notify: { type: "boolean", short: "n", default: false },
          json: { type: "boolean", default: false },
          format: { type: "string" },
          home: { type: "string" },
          url: { type: "string" },
          "no-color": { type: "boolean", default: false },
          help: { type: "boolean", short: "h", default: false },
        },
      });
    } catch (error) {
      stderr(`参数无效：${error instanceof Error ? error.message : String(error)}\n运行 hob status --help 查看用法。\n`);
      return 1;
    }

    const values = parsed.values as {
      assistant?: string;
      watch?: boolean;
      notify?: boolean;
      json?: boolean;
      format?: string;
      home?: string;
      url?: string;
      "no-color"?: boolean;
      help?: boolean;
    };

    if (values.help) {
      stdout(formatStatusHelp());
      return 0;
    }

    let format: StatusFormat = "text";
    if (values.format !== undefined) {
      if (values.format !== "text" && values.format !== "json" && values.format !== "waybar") {
        stderr(`不支持的输出格式：${values.format}。可选值为 text、json 或 waybar。\n`);
        return 1;
      }
      format = values.format;
    } else if (values.json) {
      format = "json";
    }

    if (values.url !== undefined) {
      const urlError = validateServiceUrl(values.url);
      if (urlError) {
        stderr(`参数无效：${urlError}\n`);
        return 1;
      }
    }

    const notify = Boolean(values.notify);
    const watch = Boolean(values.watch) || notify;
    return await runStatus({
      home: resolveTargetHome(values.home, env),
      version,
      url: values.url,
      assistantId: values.assistant,
      format,
      watch,
      notify,
      color: parseColorFlag(values["no-color"]),
      env,
      isTTY: io.isTTY,
      stdout,
      stderr,
      fetchImpl: io.fetchImpl,
      clientFactory: io.clientFactory,
      notifier: io.notifier,
      signal: io.signal,
    });
  }

  if (command === "doctor") {
    let parsed: ReturnType<typeof parseArgs>;
    try {
      parsed = parseArgs({
        args: [...rest],
        strict: true,
        allowPositionals: false,
        options: {
          json: { type: "boolean", default: false },
          home: { type: "string" },
          url: { type: "string" },
          "no-color": { type: "boolean", default: false },
          help: { type: "boolean", short: "h", default: false },
        },
      });
    } catch (error) {
      stderr(`参数无效：${error instanceof Error ? error.message : String(error)}\n运行 hob doctor --help 查看用法。\n`);
      return 1;
    }

    const values = parsed.values as {
      json?: boolean;
      home?: string;
      url?: string;
      "no-color"?: boolean;
      help?: boolean;
    };

    if (values.help) {
      stdout(formatDoctorHelp());
      return 0;
    }

    if (values.url !== undefined) {
      const urlError = validateServiceUrl(values.url);
      if (urlError) {
        stderr(`参数无效：${urlError}\n`);
        return 1;
      }
    }

    return await runDoctor({
      home: resolveTargetHome(values.home, env),
      url: values.url,
      json: Boolean(values.json),
      color: parseColorFlag(values["no-color"]),
      env,
      isTTY: io.isTTY,
      platform: io.platform,
      nodeVersion: io.nodeVersion,
      stdout,
      fetchImpl: io.fetchImpl,
      clientFactory: io.clientFactory,
      hasCommand: io.hasCommand,
    });
  }

  stderr(`未知命令：${command}\n运行 hob --help 查看可用命令。\n`);
  return 1;
}

const isMain = process.argv[1]?.endsWith("cli.ts") || process.argv[1]?.endsWith("cli.js");
if (isMain) {
  runCli(process.argv.slice(2))
    .then((code) => {
      if (code !== 0) process.exitCode = code;
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
}
