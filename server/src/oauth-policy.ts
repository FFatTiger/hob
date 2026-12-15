// 凭据安全边界与订阅 OAuth 准入策略（单一事实来源，供 imports / providers / pi / backup-restore 共用）。
import { lstatSync, openSync, fstatSync, readSync, closeSync, constants } from "node:fs";
import { basename, dirname, resolve } from "node:path";

/** pi-ai 的 OAuth 自动刷新阈值：剩余 ≤ 5 分钟即触发刷新。 */
export const OAUTH_REFRESH_THRESHOLD_MS = 5 * 60 * 1000;

/** 超过公元 3000 年的 expires 视为静态无过期时间（如 OpenRouter）。 */
export const MAX_DISPLAY_EXPIRES_MS = Date.UTC(3000, 0, 1);

/**
 * 明确阻断的订阅 OAuth 服务商：即使白名单配置也不可开启。
 * - google-ai-ultra：上游客户端仅获 Google 批准供 pi 使用
 * - anthropic：官方条款限制第三方产品代存/中转 Claude 订阅登录
 */
export const BLOCKED_SUBSCRIPTION_OAUTH_PROVIDERS: ReadonlySet<string> = new Set([
  "google-ai-ultra",
  "anthropic",
]);

/**
 * 默认关闭的订阅类 OAuth 服务商：须逐家核实授权边界后通过白名单显式开启。
 */
export const GATED_SUBSCRIPTION_OAUTH_PROVIDERS: ReadonlySet<string> = new Set([
  "openai",
  "openai-codex",
  "github-copilot",
  "kimi-coding",
  "meta",
  "xai",
]);

/** 非订阅类内置 OAuth 服务商（与订阅 OAuth 区分对待：OpenRouter 为静态凭据，Radius 为企业网关）。 */
export const NON_SUBSCRIPTION_BUILTIN_OAUTH_PROVIDERS: ReadonlySet<string> = new Set([
  "openrouter",
  "radius",
]);

/** 插件/系统保留的服务商 ID，禁止自定义服务商同名覆盖。 */
export const RESERVED_PROVIDER_IDS: ReadonlySet<string> = new Set([
  "claude-bridge",
]);

/**
 * 导入时允许在用户逐项明确同意后读取的宿主环境变量白名单。
 * 绝不包含 HOB_*、GITHUB_TOKEN、AWS_SECRET_ACCESS_KEY 等宿主敏感变量。
 */
export const ALLOWED_IMPORT_ENV_VARS: ReadonlySet<string> = new Set([
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENROUTER_API_KEY",
  "MISTRAL_API_KEY",
  "GROQ_API_KEY",
  "XAI_API_KEY",
  "ZAI_API_KEY",
  "MOONSHOT_API_KEY",
  "MINIMAX_API_KEY",
  "DASHSCOPE_API_KEY",
  "VOLCENGINE_API_KEY",
  "CEREBRAS_API_KEY",
  "HUGGINGFACE_API_KEY",
  "HF_TOKEN",
  "TOGETHER_API_KEY",
  "PERPLEXITY_API_KEY",
  "COHERE_API_KEY",
  "FIREWORKS_API_KEY",
  "SILICONFLOW_API_KEY",
  "KIMI_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "CEREBRAS_KEY",
  "VENICE_API_KEY",
  "NOVITA_API_KEY",
  "BAILIAN_API_KEY",
  "ZHIPU_API_KEY",
]);

/** 解析额外允许的订阅 OAuth 白名单（默认空集；硬阻断列表永远优先）。 */
export function allowedSubscriptionOAuthSet(
  explicit?: ReadonlySet<string>,
  env: NodeJS.ProcessEnv = process.env,
): ReadonlySet<string> {
  if (explicit) {
    const out = new Set<string>();
    for (const id of explicit) {
      const clean = id.trim().toLowerCase();
      if (clean && !BLOCKED_SUBSCRIPTION_OAUTH_PROVIDERS.has(clean)) out.add(clean);
    }
    return out;
  }
  const raw = env.HOB_ALLOWED_SUBSCRIPTION_OAUTH?.trim() ?? "";
  if (!raw) return new Set<string>();
  const out = new Set<string>();
  for (const part of raw.split(",")) {
    const clean = part.trim().toLowerCase();
    if (clean && !BLOCKED_SUBSCRIPTION_OAUTH_PROVIDERS.has(clean)) out.add(clean);
  }
  return out;
}

export type OAuthAdmissionMode = "copy" | "shared";

export type OAuthAdmissionDecision =
  | { allowed: true; category: "non-subscription" | "subscription-whitelisted" | "subscription-shared" | "custom" }
  | { allowed: false; reason: "blocked-subscription" | "subscription-disabled" };

/**
 * 判定一个服务商 ID 是否允许导入或使用 OAuth 凭据。
 * - shared（共享引用本机 ~/.pi/agent/auth.json，不复制/不保管凭据、不刷新令牌）：
 *   Hob 仅在请求时只读本机 pi 的 auth.json，由 pi 自身完成登录与刷新；
 *   google-ai-ultra、anthropic 与其他订阅 OAuth 均可在共享引用模式下使用（仍受严格 ID 分区约束：自定义不可冒充阻断内置 ID）。
 * - copy（复制到 Hob 独立目录 HOB_HOME/system/engine/auth.json，默认判定口径）：
 *   - 硬阻断：google-ai-ultra / anthropic（无论内置还是同名自定义、恢复、发现一律禁止）
 *   - 默认关闭的订阅 OAuth：openai / openai-codex / github-copilot / kimi-coding / meta / xai
 *     以及任何 SDK 标记 `isSubscription === true` 的内置 OAuth（仅白名单显式开放）
 *   - OpenRouter / Radius 单独作为非订阅 OAuth 放行
 *   - 非内置纯自定义服务商（不与内置/阻断名单重名）按纯自定义规则放行
 */
export function checkOAuthAdmission(
  providerId: string,
  options: {
    kind?: "builtin" | "custom";
    mode?: OAuthAdmissionMode;
    isSubscriptionBuiltin?: boolean;
    allowedSubscriptionOAuth?: ReadonlySet<string>;
    env?: NodeJS.ProcessEnv;
  } = {},
): OAuthAdmissionDecision {
  const id = providerId.trim().toLowerCase();
  const mode: OAuthAdmissionMode = options.mode ?? "copy";
  const isBlockedSub = BLOCKED_SUBSCRIPTION_OAUTH_PROVIDERS.has(id);
  const isGatedSub = GATED_SUBSCRIPTION_OAUTH_PROVIDERS.has(id) || Boolean(options.isSubscriptionBuiltin);

  if (mode === "shared") {
    // 严格分区兜底：禁止自定义服务商冒用阻断内置 ID
    if (options.kind === "custom" && isBlockedSub) {
      return { allowed: false, reason: "blocked-subscription" };
    }
    if (isBlockedSub || isGatedSub) {
      return { allowed: true, category: "subscription-shared" };
    }
    if (NON_SUBSCRIPTION_BUILTIN_OAUTH_PROVIDERS.has(id) || options.kind === "builtin") {
      return { allowed: true, category: "non-subscription" };
    }
    return { allowed: true, category: "custom" };
  }

  if (isBlockedSub) {
    return { allowed: false, reason: "blocked-subscription" };
  }
  if (isGatedSub) {
    const allowlist = allowedSubscriptionOAuthSet(options.allowedSubscriptionOAuth, options.env);
    if (allowlist.has(id)) {
      return { allowed: true, category: "subscription-whitelisted" };
    }
    return { allowed: false, reason: "subscription-disabled" };
  }
  if (NON_SUBSCRIPTION_BUILTIN_OAUTH_PROVIDERS.has(id) || options.kind === "builtin") {
    return { allowed: true, category: "non-subscription" };
  }
  return { allowed: true, category: "custom" };
}

/** 判定环境变量名是否在导入允许白名单内（永远排除 HOB_*、AWS_*、GITHUB_* 等敏感宿主变量）。 */
export function isAllowedImportEnvVar(name: string, extraAllowlist?: ReadonlySet<string>): boolean {
  const trimmed = name.trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) return false;
  if (
    trimmed.startsWith("HOB_") ||
    trimmed.startsWith("AWS_") ||
    trimmed.startsWith("GITHUB_") ||
    trimmed.startsWith("GH_") ||
    trimmed.startsWith("SSH_") ||
    trimmed.startsWith("NPM_") ||
    trimmed.startsWith("DOCKER_")
  ) {
    return false;
  }
  return ALLOWED_IMPORT_ENV_VARS.has(trimmed) || Boolean(extraAllowlist?.has(trimmed));
}

/** 判定一个配置值是否是 pi 命令型配置（`!...`）。 */
export function isCommandConfigString(value: unknown): boolean {
  if (typeof value !== "string") return false;
  return value.startsWith("!") || value.trimStart().startsWith("!");
}

/**
 * 将字面量转义为 pi-coding-agent `resolve-config-value.js` 不会二次求值的形式：
 * - 所有 `$` 写成 `$$`（阻止 `$ENV` / `${ENV}` 宿主环境变量读取与转义歧义）
 * - 若原值以 `!` 开头，前面加 `$` 写成 `$!`（阻止 shell 命令执行）
 * 经 SDK `resolveConfigValue` 解析后精确还原为原始字面量。
 */
export function escapeSdkConfigLiteral(value: string): string {
  const escapedDollars = value.replaceAll("$", () => "$$");
  return escapedDollars.startsWith("!") ? `$${escapedDollars}` : escapedDollars;
}

/** 批量把 header map 的值转义为 SDK 字面量。 */
export function escapeSdkHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = escapeSdkConfigLiteral(v);
  }
  return Object.keys(out).length ? out : undefined;
}

/** 查询参数里疑似携带凭据/密钥的参数名。 */
const SECRET_QUERY_PARAM_RE =
  /^(?:key|api[-_]?key|apikey|token|access[-_]?token|refresh[-_]?token|id[-_]?token|auth|authorization|secret|client[-_]?secret|password|passwd|pwd|sig|signature|credential|x[-_]?api[-_]?key|x[-_]?goog[-_]?api[-_]?key|subscription[-_]?key|session|cookie)$/i;

/** 校验并规范化服务商 baseUrl：只允许 http/https，禁止 userinfo、fragment 与携带秘密的查询参数。 */
export function validateProviderBaseUrl(raw: string): { baseUrl: string; origin: string; url: URL } {
  const baseUrl = raw.trim().replace(/\/+$/, "");
  if (!baseUrl) throw new Error("请填写服务地址，如 http://127.0.0.1:8080/v1。");
  if (/[\u0000-\u001F\u007F\s]/.test(baseUrl)) {
    throw new Error("服务地址无效：不能包含空白或控制字符。");
  }
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error("服务地址无效：需以 http:// 或 https:// 开头。");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("服务地址协议无效：仅支持 http:// 或 https://。");
  }
  if (url.username || url.password) {
    throw new Error("服务地址不能包含用户名或密码。");
  }
  if (url.hash) {
    throw new Error("服务地址不能包含片段（#）。");
  }
  for (const [param] of url.searchParams) {
    if (SECRET_QUERY_PARAM_RE.test(param.trim())) {
      throw new Error("服务地址不能在查询参数中包含密钥或认证信息。");
    }
  }
  return { baseUrl, origin: url.origin, url };
}

/** 规范化 URL 的源（协议 + 主机 + 规范端口）；无效返回空串。 */
export function normalizedOriginOf(raw: string | undefined): string {
  if (!raw?.trim()) return "";
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    return url.origin;
  } catch {
    return "";
  }
}

export type SafeReadResult =
  | { status: "missing" }
  | { status: "ok"; content: string; bytes: number }
  | { status: "error"; code: "symlink" | "not-regular" | "too-large" | "io"; message: string };

/**
 * 通过文件句柄安全限量读取普通文件：
 * - 使用 `O_NOFOLLOW` 拒绝符号链接（同时检查 lstat 防止跨平台绕过）
 * - 用 `fstatSync(fd)` 确认是普通文件（拒绝目录、FIFO、设备文件、socket）
 * - 先检查 size 再按块读最多 `maxBytes + 1` 字节，防止大文件撑爆内存
 */
export function readRegularFileBounded(filePath: string, maxBytes: number): SafeReadResult {
  let fd: number | undefined;
  try {
    try {
      const lst = lstatSync(filePath);
      if (lst.isSymbolicLink()) {
        return { status: "error", code: "symlink", message: `拒绝读取符号链接文件：${basename(filePath)}。` };
      }
      if (!lst.isFile()) {
        return { status: "error", code: "not-regular", message: `拒绝读取非普通文件：${basename(filePath)}。` };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { status: "missing" };
      }
      throw error;
    }

    const flags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
    fd = openSync(filePath, flags);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { status: "error", code: "not-regular", message: `拒绝读取非普通文件：${basename(filePath)}。` };
    }
    if (st.size > maxBytes) {
      return { status: "error", code: "too-large", message: `文件 ${basename(filePath)} 超过大小上限（${maxBytes} 字节）。` };
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(16 * 1024, maxBytes + 1);
    const scratch = Buffer.allocUnsafe(chunkSize);
    while (true) {
      const toRead = Math.min(scratch.length, maxBytes + 1 - total);
      if (toRead <= 0) break;
      const n = readSync(fd, scratch, 0, toRead, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        return { status: "error", code: "too-large", message: `文件 ${basename(filePath)} 超过大小上限（${maxBytes} 字节）。` };
      }
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    return { status: "ok", content: Buffer.concat(chunks, total).toString("utf8"), bytes: total };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { status: "missing" };
    if (code === "ELOOP") {
      return { status: "error", code: "symlink", message: `拒绝读取符号链接文件：${basename(filePath)}。` };
    }
    return { status: "error", code: "io", message: `无法安全读取文件 ${basename(filePath)}。` };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

/** 校验路径自身不能是符号链接（用于引擎目录 / 目标文件等敏感位置）。 */
export function assertNotSymlink(targetPath: string, label: string): void {
  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`${label}是符号链接，已拒绝访问。`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

/** 校验两个目录路径是否重合或相互包含（用于防止来源目录与 Hob 引擎目录重叠）。 */
export function pathsOverlap(a: string, b: string): boolean {
  const ra = resolve(a);
  const rb = resolve(b);
  if (ra === rb) return true;
  const sepA = ra.endsWith("/") ? ra : `${ra}/`;
  const sepB = rb.endsWith("/") ? rb : `${rb}/`;
  return rb.startsWith(sepA) || ra.startsWith(sepB);
}

/** 校验目录或其父级不是目标路径的符号链接（检查 target 本身及其所在的直接目录）。 */
export function assertRegularFileOrMissing(filePath: string, label: string): void {
  assertNotSymlink(dirname(filePath), `${label}所在目录`);
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink()) {
      throw new Error(`${label}是符号链接，已拒绝访问。`);
    }
    if (!st.isFile()) {
      throw new Error(`${label}不是普通文件，已拒绝访问。`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}
