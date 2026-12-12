// 统一子进程环境清洗：所有由 Hob 派生的子进程（bash、定时检查脚本、助手应用、stdio MCP 插件、命令取值、git 拉取等）
// 在启动前必须经过此处，剥离云桌面与各记忆提供者的敏感部署环境变量（如 HOB_DESKTOP_*、HOB_KIOKU_*），
// 并在显式启用 HOB_USER_TOOLS_DIR 时统一注入持久化用户工具目录环境变量与 PATH。
import { resolveHome } from "./config.ts";
import { memoryRegistry, type MemoryRegistry } from "./memory/registry.ts";
import { stripUserToolsPath, userToolsEnvironment } from "./user-tools.ts";

const SUBPROCESS_SECRET_ENV_VARS = [
  "HOB_DESKTOP_URL",
  "HOB_DESKTOP_TOKEN",
  "HOB_DESKTOP_TOKEN_FILE",
];

export interface ScrubSubprocessEnvOptions {
  home?: string;
  userTools?: boolean;
}

/** 从子进程环境变量副本中移除 Hob 内部与已注册记忆提供者的敏感部署凭据，并按需接入持久化用户工具环境。 */
export function scrubSubprocessEnv(
  env: NodeJS.ProcessEnv,
  memory: MemoryRegistry = memoryRegistry,
  options?: ScrubSubprocessEnvOptions,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...env };
  for (const key of SUBPROCESS_SECRET_ENV_VARS) delete result[key];
  memory.scrubShellEnv(result);
  const home = options?.home ?? resolveHome(env);
  if (options?.userTools === false) {
    return stripUserToolsPath(result, home);
  }
  return userToolsEnvironment(result, home);
}
