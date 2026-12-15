// 启动入口：在加载任何引擎模块之前把环境定下来，再交给 main.ts。
//
// 引擎里有模块在加载时就算好目录（`utils/tools-manager.js` 的 TOOLS_DIR、`utils/shell.js`
// 的 PATH 前缀都来自 `getAgentDir()`），靠传参管不到，只能先改环境变量。所以这个文件
// 只能静态导入 node 内置模块和不碰引擎的小工具，main.ts 必须动态导入。
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { engineDir, resolveHome } from "./config.ts";
import { applyPendingRestore, checkHobRunning, formatHobRunningStartupError } from "./backup-restore.ts";
import { prepareHome } from "./layout.ts";
import { memoryRegistry } from "./memory/registry.ts";
import { ensurePlaywrightCli } from "./playwright-cli.ts";
import { ensureUserToolsDirs } from "./user-tools.ts";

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
  "ANTHROPIC_OAUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_FEDERATION_RULE_ID",
  "ANTHROPIC_ORGANIZATION_ID",
  "ANTHROPIC_SERVICE_ACCOUNT_ID",
  "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "ANTHROPIC_WORKSPACE_ID",
  "COPILOT_GITHUB_TOKEN",
  "KIMI_API_KEY",
  "META_API_KEY",
  "RADIUS_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GCLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "AZURE_OPENAI_BASE_URL",
  "AZURE_OPENAI_RESOURCE_NAME",
  "AZURE_OPENAI_API_VERSION",
  "AZURE_OPENAI_DEPLOYMENT_NAME_MAP",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_BEDROCK_SKIP_AUTH",
  "AWS_BEDROCK_FORCE_HTTP1",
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

/** 命令行入口：`tsx server/src/boot.ts` 和 npm 包的 `hob` 命令都走这里。 */
export function boot(): void {
  const home = resolveHome();
  const running = checkHobRunning(home);
  if (running.running) {
    console.error(formatHobRunningStartupError(home, running));
    process.exit(1);
  }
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
  try {
    ensureUserToolsDirs(home, process.env);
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
if (isMain) boot();
