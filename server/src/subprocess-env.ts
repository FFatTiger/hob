// 统一子进程环境清洗：所有由 Hob 派生的子进程（bash、定时检查脚本、助手应用、stdio MCP 插件、命令取值、git 拉取等）
// 在启动前必须经过此处，剥离云桌面与各记忆提供者的敏感部署环境变量（如 HOB_DESKTOP_*、HOB_KIOKU_*）。
import { memoryRegistry, type MemoryRegistry } from "./memory/registry.ts";

const SUBPROCESS_SECRET_ENV_VARS = [
  "HOB_DESKTOP_URL",
  "HOB_DESKTOP_TOKEN",
  "HOB_DESKTOP_TOKEN_FILE",
];

/** 从子进程环境变量副本中移除 Hob 内部与已注册记忆提供者的敏感部署凭据。 */
export function scrubSubprocessEnv(
  env: NodeJS.ProcessEnv,
  memory: MemoryRegistry = memoryRegistry,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...env };
  for (const key of SUBPROCESS_SECRET_ENV_VARS) delete result[key];
  memory.scrubShellEnv(result);
  return result;
}
