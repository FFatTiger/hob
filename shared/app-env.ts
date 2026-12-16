// 应用环境变量键名与危险变量禁止表的共享定义：服务端安全门禁与前端表单校验共用同一份规则，避免漂移。

/** 环境变量键名正则：与 plugin-config.ts 兼容，上限 128 字符。 */
export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** 单个自定义环境变量/文件配置值的 UTF-8 字节上限（64 KB）。 */
export const MAX_ENV_VALUE_BYTES = 64 * 1024;

/** 禁止覆盖或注入的系统保留与危险环境变量（精确匹配，全部大写归一化）。 */
const FORBIDDEN_APP_ENV_EXACT = new Set([
  // Hob 与引擎保留
  "PORT",
  // Shell 与 PATH 劫持
  "PATH",
  "PATHEXT",
  "SHELL",
  "BASH_ENV",
  "ENV",
  "CDPATH",
  "IFS",
  "GLOBIGNORE",
  "PROMPT_COMMAND",
  "PS4",
  "FPATH",
  "ZDOTDIR",
  "LESSOPEN",
  "PAGER",
  "EDITOR",
  "VISUAL",
  // 语言运行时注入
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_REDIRECT_WARNINGS",
  "NODE_EXTRA_CA_CERTS",
  "RUBYOPT",
  "RUBYLIB",
  "PERLLIB",
  "JAVA_TOOL_OPTIONS",
  "_JAVA_OPTIONS",
  "JDK_JAVA_OPTIONS",
  "DOTNET_STARTUP_HOOKS",
  "GCONV_PATH",
  "LOCPATH",
  "HOSTALIASES",
  "RES_OPTIONS",
  // 网络代理（由 Hob 代理设置统一注入，大小写归一化后一起挡住）
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  // 系统身份与目录锚点
  "HOME",
  "USER",
  "LOGNAME",
  "UID",
  "EUID",
  "TMPDIR",
  "TEMP",
  "TMP",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_BIN_HOME",
]);

/** 禁止覆盖或注入的变量前缀（全部大写归一化）。 */
const FORBIDDEN_APP_ENV_PREFIXES = [
  "HOB_",
  "PI_",
  "LD_",
  "DYLD_",
  "BASH_FUNC_",
  "NPM_CONFIG_",
  "GIT_",
  "PYTHON",
  "PERL5",
  "LUA_INIT",
  "SSL_CERT_",
] as const;

export function isValidAppEnvKey(key: string): boolean {
  return ENV_KEY_RE.test(key);
}

/** 大小写不敏感判断某个变量名是否属于系统保留或危险变量。 */
export function isForbiddenAppEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (FORBIDDEN_APP_ENV_EXACT.has(upper)) return true;
  return FORBIDDEN_APP_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/** 单一判定：键名合法且不在系统保留/危险名单中。 */
export function isAllowedAppEnvKey(key: string): boolean {
  return isValidAppEnvKey(key) && !isForbiddenAppEnvKey(key);
}
