// 启动入口：在加载任何引擎模块之前把环境定下来，再交给 main.ts。
//
// 引擎里有模块在加载时就算好目录（`utils/tools-manager.js` 的 TOOLS_DIR、`utils/shell.js`
// 的 PATH 前缀都来自 `getAgentDir()`），靠传参管不到，只能先改环境变量。所以这个文件
// 只能静态导入 node 内置模块和不碰引擎的小工具，main.ts 必须动态导入。
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { engineDir, resolveHome } from "./config.ts";
import { applyPendingRestore } from "./backup-restore.ts";
import { prepareHome } from "./layout.ts";
import { memoryRegistry } from "./memory/registry.ts";
import { ensurePlaywrightCli } from "./playwright-cli.ts";

/** 从本机导入时要读的目录（只记路径，不记密钥）。 */
export interface LocalConfigDirs {
  /** 原 PI_CODING_AGENT_DIR，没有就是 ~/.pi/agent */
  piDir: string;
  /** 原 LORE_HOME，没有就是 ~/.lore */
  loreHome: string;
  /** 原 KIOKU_CONFIG_DIR，没有就是 $XDG_CONFIG_HOME/kioku 或 ~/.config/kioku */
  kiokuConfigDir: string;
}

/**
 * 从启动终端继承的模型密钥：Hob 的服务商 Key 只从自己的 secrets.json 来，不读环境变量。
 * 留着的话，任务里的命令能直接拿到用户别的客户端的 Key。
 */
const INHERITED_MODEL_ENV = [
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENROUTER_API_KEY",
  "XAI_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "CLAUDECODE",
  "CLAUDE_CONFIG_DIR",
];

/**
 * 启动方式带来的运行模式（pm2、Docker 里是 NODE_ENV=production）：服务端自己不读它。
 * 留着的话会传给任务的 shell，任务在用户的项目里跑 `npm install` / `npm ci` 就会悄悄跳过 devDependencies。
 */
const INHERITED_MODE_ENV = ["NODE_ENV"];

/** 按前缀删：CLAUDE_CODE_OAUTH_TOKEN 这类 Claude Code 自己的变量一个不留。 */
const INHERITED_ENV_PREFIXES = ["CLAUDE_CODE_"];

/**
 * 把引擎和记忆的环境变量指到 HOB_HOME，删掉从 shell 继承的记忆凭据、模型密钥、Claude Code 的变量和 NODE_ENV，
 * 返回本机配置的目录。纯函数：只改传进来的 env，不读 process.env。
 */
export function applyEngineEnv(env: NodeJS.ProcessEnv, home: string): LocalConfigDirs {
  const piDir = env.HOB_LOCAL_PI_DIR?.trim() || env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
  env.HOB_LOCAL_PI_DIR = piDir;
  env.PI_CODING_AGENT_DIR = engineDir(home);
  // 各记忆提供者的环境目录指向与继承凭据清洗统一委托给 memoryRegistry
  memoryRegistry.applyBootEnv(home, env);
  for (const key of [...INHERITED_MODEL_ENV, ...INHERITED_MODE_ENV]) delete env[key];
  for (const key of Object.keys(env)) {
    if (INHERITED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) delete env[key];
  }
  return {
    piDir,
    loreHome: env.HOB_LOCAL_LORE_HOME ?? "",
    kiokuConfigDir: env.HOB_LOCAL_KIOKU_CONFIG_DIR ?? "",
  };
}

export function cliVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: string };
  return `hob ${pkg.version ?? "unknown"}`;
}

export function formatCliHelp(): string {
  return [
    "用法：",
    "  hob",
    "  hob layout [--dry-run | --restore]",
    "  hob restore <备份文件或 URL> [选项]",
    "",
    "选项：",
    "  --help, -h            显示帮助",
    "  --version             显示版本号",
    "",
    "子命令：",
    "  layout                检查或恢复 HOB_HOME v2 布局迁移",
    "  restore               从备份归档恢复数据（支持 --help 查看参数）",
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
  ].join("\n");
}

/** 处理命令行参数：--help / -h / --version 只打印后直接返回，不创建 HOB_HOME、不启动服务。 */
export function runCli(args: string[] = process.argv.slice(2)): void {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(formatCliHelp());
    return;
  }
  if (args.includes("--version")) {
    console.log(cliVersion());
    return;
  }
  boot();
}

/** 命令行入口：`tsx server/src/boot.ts` 和 npm 包的 `hob` 命令都走这里。 */
export function boot(): void {
  const home = resolveHome();
  // 待恢复内容必须在加载任何数据或迁移之前套用，失败则保留 .restore-pending 并阻止启动
  try {
    applyPendingRestore(home);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
  // 迁移要在设置引擎目录之前：engine / lore / memory 都在这次搬迁里换位置
  try {
    prepareHome(home);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
  applyEngineEnv(process.env, home);
  ensurePlaywrightCli(engineDir(home));
  import("./main.ts")
    .then(({ startHob, attachShutdownSignals, formatStartupMessage }) =>
      startHob({ home }).then((server) => ({ server, attachShutdownSignals, formatStartupMessage })))
    .then(({ server, attachShutdownSignals, formatStartupMessage }) => {
      console.log(formatStartupMessage(server));
      attachShutdownSignals(server);
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    });
}

const isMain = process.argv[1]?.endsWith("boot.ts") || process.argv[1]?.endsWith("boot.js");
if (isMain) runCli();
