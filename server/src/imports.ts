// 从本机已有的配置导入服务商和 Lore/Kioku 连接：只读来源文件，绝不写回、不改权限和时间戳。
// Key / Token / 请求头只在内存里传给调用方，任何接口返回值、公开 settings 与日志里都不出现明文。
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import type { OAuthCredential } from "@earendil-works/pi-ai";
import { t } from "../../shared/i18n.ts";
import { THINKING_LEVELS, THINKING_TEXT_MAX } from "../../shared/thinking.ts";
import type {
  ProviderApi,
  ProviderImportItem,
  ProviderImportKey,
  ProviderImportNoteCode,
  ProviderImportWarning,
  ProviderModelSetting,
  ProviderOAuthStatus,
  ProviderSettings,
  ThinkingLevelMapSetting,
} from "../../shared/types.ts";
import {
  BLOCKED_SUBSCRIPTION_OAUTH_PROVIDERS,
  CUSTOM_UNSUPPORTED_APIS,
  MAX_DISPLAY_EXPIRES_MS,
  MAX_ENGINE_AUTH_BYTES,
  MIN_VALID_OAUTH_EXPIRES_MS,
  OAUTH_ONLY_BUILTIN_PROVIDERS,
  OAUTH_REFRESH_THRESHOLD_MS,
  STATIC_OAUTH_PROVIDERS,
  assertSafeAncestorChain,
  checkOAuthAdmission,
  isAllowedImportEnvVar,
  isBootStrippedImportEnvVar,
  isCommandConfigString,
  isDisguisedSubscriptionOAuthToken,
  isLocalHttpHost,
  isModelUrlWithinProviderTarget,
  isReservedProviderId,
  normalizedOriginOf,
  pathsOverlap,
  readRegularFileBounded,
  validateProviderBaseUrl,
} from "./oauth-policy.ts";
export {
  localKiokuConfigDir,
  readLocalKioku,
  readLocalKiokuConnections,
} from "./memory/providers/kioku-client.ts";
export {
  localLoreHome,
  readLocalLore,
  readLocalLoreConnection,
} from "./memory/providers/lore.ts";

const MAX_BYTES = MAX_ENGINE_AUTH_BYTES;
const SLUG = /^[a-z0-9][a-z0-9._-]*$/;

/** 服务商级公开 extra 允许白名单：只保留非敏感的引擎配置字段，绝不包含 headers / apiKey / oauth 等。 */
export const ALLOWED_PROVIDER_EXTRA_KEYS = new Set(["compat", "authHeader"]);

/** 模型级公开 extra 允许白名单：只保留非敏感的协议与推理参数，绝不包含 apiKey / headers / baseUrl / oauth。 */
export const ALLOWED_MODEL_EXTRA_KEYS = new Set([
  "api",
  "compat",
  "cost",
  "inputLimits",
  "promptCache",
  "samplingParams",
  "samplingParamsByThinkingLevel",
]);

const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_VAR_NAME_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*/;
const AUTH_HEADER_RE =
  /(?:^|[-_])(?:authorization|auth|api[-_]?key|apikey|access[-_]?key|secret[-_]?key|private[-_]?key|subscription[-_]?key|auth[-_]?key|token|secret|password|passwd|credential|cookie)(?:$|[-_])/i;

/** SDK compat-schema.js 明确支持的布尔字段白名单。 */
const COMPAT_BOOLEAN_KEYS = new Set([
  "supportsStore",
  "supportsDeveloperRole",
  "supportsReasoningEffort",
  "supportsUsageInStreaming",
  "supportsFinishReason",
  "requiresToolResultName",
  "requiresAssistantAfterToolResult",
  "requiresNonNullAssistantContent",
  "requiresToolsWithToolHistory",
  "requiresThinkingAsText",
  "requiresReasoningContentOnAssistantMessages",
  "zaiToolStream",
  "supportsThinkingTokenBudget",
  "supportsOpenAIGrammarTools",
  "supportsMidConvoSystemMessages",
  "supportsMidConvoToolAdditions",
  "supportsStrictMode",
  "sendSessionAffinityHeaders",
  "supportsLongCacheRetention",
  "supportsAdditionalTools",
  "supportsToolSearch",
  "supportsExplicitPromptCacheMode",
  "supportsMidConvoEffort",
  "supportsMaxOutputTokens",
  "supportsEagerToolInputStreaming",
  "supportsCacheControlOnTools",
  "supportsTemperature",
  "forceAdaptiveThinking",
  "allowEmptySignature",
  "supportsStrictTools",
  "supportsMidConvoToolChanges",
  "supportsMessageThreads",
  "supportsReasoningReplay",
  "sendImageOptInHeader",
]);

/** SDK compat-schema.js 明确支持的枚举字段白名单。 */
const COMPAT_ENUM_KEYS: Record<string, ReadonlySet<string>> = {
  maxTokensField: new Set(["max_completion_tokens", "max_tokens"]),
  thinkingFormat: new Set([
    "openai",
    "openrouter",
    "deepseek",
    "ant-ling",
    "together",
    "baseten",
    "zai",
    "qwen",
    "chat-template",
    "qwen-chat-template",
    "string-thinking",
  ]),
  thinkingTokenBudgetField: new Set(["thinking_token_budget", "thinking_budget", "thinking_budget_tokens"]),
  cacheControlFormat: new Set(["anthropic"]),
  sessionAffinityFormat: new Set(["openai", "openai-nosession", "openrouter"]),
  promptCacheKeyMode: new Set(["auto", "enabled", "disabled"]),
  imageInput: new Set(["assets", "images", "state-image-urls"]),
};

const CHAT_TEMPLATE_VAR_VALUES = new Set(["thinking.enabled", "thinking.effort", "thinking.budget"]);
const SECRET_LIKE_CAMEL_OR_SNAKE_KEY_RE =
  /(?:header|auth|apikey|api_key|api-key|accesskey|access_key|accesstoken|access_token|refreshtoken|refresh_token|idtoken|id_token|secret|token|password|passwd|privatekey|private_key|credential|cookie|oauth|baseurl|base_url|signature|sessionid)/i;

const SAMPLING_NUMBER_KEYS = new Set([
  "temperature",
  "top_p",
  "top_k",
  "min_p",
  "typical_p",
  "presence_penalty",
  "frequency_penalty",
  "repetition_penalty",
  "repeat_penalty",
  "seed",
  "n",
  "max_tokens",
  "max_completion_tokens",
  "top_logprobs",
  "mirostat",
  "mirostat_tau",
  "mirostat_eta",
  "tfs_z",
  "min_tokens",
  "thinking_budget",
  "thinking_token_budget",
  "thinking_budget_tokens",
]);

const SAMPLING_BOOLEAN_KEYS = new Set([
  "logprobs",
  "parallel_tool_calls",
  "enable_thinking",
  "preserve_thinking",
]);

const SAMPLING_ENUM_KEYS: Record<string, ReadonlySet<string>> = {
  reasoning_effort: new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]),
  service_tier: new Set(["auto", "default", "flex", "scale", "priority"]),
  truncation: new Set(["auto", "disabled"]),
  verbosity: new Set(["low", "medium", "high"]),
};

/** 判定某个已识别内置 OAuth 凭据是否满足对应 SDK 适配器的必要刷新条件。 */
export function hasRequiredOAuthRefreshFields(providerId: string, raw: Record<string, unknown>): boolean {
  const id = providerId.trim().toLowerCase();
  const refresh = typeof raw.refresh === "string" ? raw.refresh.trim() : "";
  if (!refresh) return false;
  if (id === "openai") {
    // pi-ai `openai-chatgpt.js`: refreshAccessToken 强依赖已签发的 clientId
    return typeof raw.clientId === "string" && raw.clientId.trim() !== "";
  }
  return true;
}

/** 校验一个原始对象是否是合法的 pi OAuth 凭据条目（严格校验正数毫秒时间戳，仅静态提供商支持远期哨兵）。 */
export function isValidOAuthCredential(raw: unknown, providerId?: string): raw is OAuthCredential {
  if (
    !isRecord(raw) ||
    raw.type !== "oauth" ||
    typeof raw.access !== "string" ||
    raw.access.trim() === "" ||
    typeof raw.refresh !== "string" ||
    typeof raw.expires !== "number" ||
    !Number.isFinite(raw.expires) ||
    raw.expires <= 0
  ) {
    return false;
  }
  if (isCommandConfigString(raw.access) || isDisguisedSubscriptionOAuthToken(raw.access)) {
    return false;
  }
  const id = providerId?.trim().toLowerCase() ?? "";
  const isStaticProvider = id !== "" && STATIC_OAUTH_PROVIDERS.has(id);
  if (raw.expires >= MAX_DISPLAY_EXPIRES_MS) {
    return isStaticProvider;
  }
  // 拒绝秒级时间戳与 2000 年前异常时间戳
  return raw.expires >= MIN_VALID_OAUTH_EXPIRES_MS;
}

/** 按类型清洗要落盘的 OAuth 凭据：纯自定义仅保留最小必要字段并清空 refresh 与无关刷新材料。 */
export function normalizeOAuthCredentialForStorage(
  raw: OAuthCredential,
  options: { kind: "builtin" | "custom"; providerId: string; canRefresh: boolean },
): OAuthCredential {
  const id = options.providerId.trim().toLowerCase();
  if (options.kind === "custom") {
    return {
      type: "oauth",
      access: raw.access,
      refresh: "",
      expires: raw.expires,
    };
  }
  const cloned = structuredClone(raw);
  if (STATIC_OAUTH_PROVIDERS.has(id) && cloned.expires >= MAX_DISPLAY_EXPIRES_MS) {
    cloned.refresh = "";
    return cloned;
  }
  if (!options.canRefresh) {
    cloned.refresh = "";
  }
  return cloned;
}

export interface OAuthStatusOptions {
  now?: number;
  /** 服务端真实刷新能力：仅当内置/受控适配器有 refresh 且凭据具备刷新必要字段时为 true。 */
  canRefresh?: boolean;
  providerId?: string;
}

/**
 * 从 OAuth 凭据提取可安全返回给界面的状态（绝不包含 access/refresh 等敏感字段）。
 * 对不可自动刷新的凭据，对齐 pi-ai 的 5 分钟刷新阈值计算最早不可用时间与过期状态。
 */
export function oauthStatusFromCredential(
  credential: Pick<OAuthCredential, "expires"> & { refresh?: string; clientId?: unknown },
  nowOrOptions: number | OAuthStatusOptions = Date.now(),
): ProviderOAuthStatus {
  const opts: OAuthStatusOptions =
    typeof nowOrOptions === "number" ? { now: nowOrOptions } : nowOrOptions;
  const now = opts.now ?? Date.now();
  const expires = credential.expires;
  const id = opts.providerId?.trim().toLowerCase() ?? "";
  const isStaticSentinel =
    Number.isFinite(expires) &&
    expires >= MAX_DISPLAY_EXPIRES_MS &&
    (id === "" || STATIC_OAUTH_PROVIDERS.has(id));

  if (isStaticSentinel) {
    return {
      loggedIn: true,
      expired: false,
      canRefresh: false,
    };
  }

  const hasValidFiniteExpiry =
    Number.isFinite(expires) && expires >= MIN_VALID_OAUTH_EXPIRES_MS && expires < MAX_DISPLAY_EXPIRES_MS;
  if (!hasValidFiniteExpiry) {
    return {
      loggedIn: true,
      expired: true,
      canRefresh: false,
      errorCode: "expired_no_refresh",
    };
  }

  const expiresAt = new Date(expires).toISOString();
  const hasRefreshFields = id
    ? hasRequiredOAuthRefreshFields(id, credential as Record<string, unknown>)
    : typeof credential.refresh === "string" && credential.refresh.trim() !== "";
  const canRefresh = Boolean(opts.canRefresh && hasRefreshFields);
  const missingBuiltinRefresh = Boolean(opts.canRefresh && !hasRefreshFields);

  if (canRefresh) {
    return {
      loggedIn: true,
      expiresAt,
      usableUntil: expiresAt,
      expired: expires <= now,
      canRefresh: true,
    };
  }
  // 不可刷新凭据：pi-ai 在剩余 ≤ 5 分钟时即强制触发 refresh 并失败，因此最早不可用时间是 expires - 5 分钟
  const earliestUnusable = Math.max(0, expires - OAUTH_REFRESH_THRESHOLD_MS);
  const usableUntil = new Date(earliestUnusable).toISOString();
  const expired = now >= earliestUnusable;
  return {
    loggedIn: true,
    expiresAt,
    usableUntil,
    expired,
    canRefresh: false,
    ...(expired
      ? { errorCode: missingBuiltinRefresh ? ("refresh_missing_fields" as const) : ("expired_no_refresh" as const) }
      : missingBuiltinRefresh
        ? { errorCode: "refresh_missing_fields" as const }
        : {}),
  };
}

/** 判定一个请求头名是否属于鉴权/凭据类（保留导出以兼容既有调用方；当前所有头值默认均按秘密存储）。 */
export function isAuthHeaderName(name: string): boolean {
  const trimmed = name.trim();
  return trimmed !== "" && AUTH_HEADER_RE.test(trimmed);
}

type ParsedTemplatePart = { type: "literal"; value: string } | { type: "env"; name: string };

type ParsedConfigTemplate =
  | { kind: "command" }
  | { kind: "template"; parts: ParsedTemplatePart[]; envVars: string[] };

/**
 * 与 pi-coding-agent `resolve-config-value.js` 完全对齐的词法拆解（不执行命令，也不在此处读取宿主 process.env）：
 * - 原始字符串以 `!` 开头视为命令型配置
 * - `$$` 解为字面 `$`，`$!` 解为字面 `!`
 * - `${NAME}` 中 NAME 合法时作为环境变量引用；非法花括号表达式整体保留为字面量并跳过至 `}` 之后
 */
export function parseConfigTemplate(raw: string): ParsedConfigTemplate {
  if (isCommandConfigString(raw)) return { kind: "command" };
  const parts: ParsedTemplatePart[] = [];
  const envVars: string[] = [];
  const pushLiteral = (s: string) => {
    if (!s) return;
    const prev = parts[parts.length - 1];
    if (prev?.type === "literal") prev.value += s;
    else parts.push({ type: "literal", value: s });
  };
  let i = 0;
  while (i < raw.length) {
    const dollar = raw.indexOf("$", i);
    if (dollar < 0) {
      pushLiteral(raw.slice(i));
      break;
    }
    pushLiteral(raw.slice(i, dollar));
    const next = raw[dollar + 1];
    if (next === "$" || next === "!") {
      pushLiteral(next);
      i = dollar + 2;
      continue;
    }
    if (next === "{") {
      const end = raw.indexOf("}", dollar + 2);
      if (end < 0) {
        pushLiteral("$");
        i = dollar + 1;
        continue;
      }
      const name = raw.slice(dollar + 2, end);
      if (ENV_VAR_NAME_RE.test(name)) {
        parts.push({ type: "env", name });
        if (!envVars.includes(name)) envVars.push(name);
      } else {
        // 与 SDK resolve-config-value.js:46-52 一致：非法 ${...} 整体作为字面量保留，不继续扫描其内部
        pushLiteral(raw.slice(dollar, end + 1));
      }
      i = end + 1;
      continue;
    }
    if (next !== undefined) {
      const match = ENV_VAR_NAME_PREFIX_RE.exec(raw.slice(dollar + 1));
      if (match) {
        const name = match[0];
        parts.push({ type: "env", name });
        if (!envVars.includes(name)) envVars.push(name);
        i = dollar + 1 + name.length;
        continue;
      }
    }
    pushLiteral("$");
    i = dollar + 1;
  }
  return { kind: "template", parts, envVars };
}

export interface EnvResolutionPolicy {
  /** 允许读取的宿主环境变量（仅当用户显式逐项同意且在白名单内时才查） */
  env?: NodeJS.ProcessEnv;
  /** 本次提交用户明确同意读取的环境变量名集合（预览阶段必须为空/undefined） */
  consentedEnvVars?: ReadonlySet<string>;
  /** 额外允许的环境变量白名单（可选，仍受敏感前缀硬隔离） */
  extraAllowedEnvVars?: ReadonlySet<string>;
}

type EvaluatedValue =
  | { kind: "empty" }
  | { kind: "command" }
  | { kind: "literal"; value: string }
  | { kind: "env-resolved"; value: string; envVars: string[]; allowedEnvVars: string[] }
  | {
      kind: "env-unconsented";
      envVars: string[];
      allowedEnvVars: string[];
      disallowedEnvVars: string[];
      bootStrippedEnvVars: string[];
    }
  | { kind: "env-missing"; missing: string[]; envVars: string[]; allowedEnvVars: string[] };

function evaluateConfigValue(raw: string, policy?: EnvResolutionPolicy): EvaluatedValue {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: "empty" };
  const parsed = parseConfigTemplate(raw);
  if (parsed.kind === "command") return { kind: "command" };
  if (parsed.envVars.length === 0) {
    const literal = parsed.parts.map((p) => (p.type === "literal" ? p.value : "")).join("");
    return literal.trim() ? { kind: "literal", value: literal } : { kind: "empty" };
  }
  const allowedEnvVars = parsed.envVars.filter((name) => isAllowedImportEnvVar(name, policy?.extraAllowedEnvVars));
  const bootStrippedEnvVars = parsed.envVars.filter(
    (name) => !isAllowedImportEnvVar(name, policy?.extraAllowedEnvVars) && isBootStrippedImportEnvVar(name),
  );
  const disallowedEnvVars = parsed.envVars.filter(
    (name) => !isAllowedImportEnvVar(name, policy?.extraAllowedEnvVars) && !isBootStrippedImportEnvVar(name),
  );
  const consented = policy?.consentedEnvVars;
  if (
    !policy?.env ||
    !consented ||
    disallowedEnvVars.length > 0 ||
    bootStrippedEnvVars.length > 0 ||
    parsed.envVars.some((name) => !consented.has(name))
  ) {
    return {
      kind: "env-unconsented",
      envVars: parsed.envVars,
      allowedEnvVars,
      disallowedEnvVars,
      bootStrippedEnvVars,
    };
  }
  let resolved = "";
  const missing: string[] = [];
  for (const part of parsed.parts) {
    if (part.type === "literal") {
      resolved += part.value;
      continue;
    }
    const val = policy.env[part.name];
    if (val !== undefined && val !== "") resolved += val;
    else if (!missing.includes(part.name)) missing.push(part.name);
  }
  if (missing.length) {
    return { kind: "env-missing", missing, envVars: parsed.envVars, allowedEnvVars };
  }
  return resolved.trim()
    ? { kind: "env-resolved", value: resolved, envVars: parsed.envVars, allowedEnvVars }
    : { kind: "empty" };
}

export interface SplitHeadersResult {
  /** 所有请求头值默认按秘密存储，公开 plain 始终为空，绝不明文进 settings.json */
  plain?: undefined;
  /** 所有请求头：全部进 secrets.json，绝不明文进 settings.json */
  secret?: Record<string, string>;
  /** 请求头中引用的环境变量名（供预览展示，不读取宿主 process.env） */
  envVars: string[];
  /** 在白名单内的引用环境变量名 */
  allowedEnvVars: string[];
  /** 授权后缺失的环境变量名 */
  missingEnvVars: string[];
  /** 检测到命令型请求头 */
  hasCommandHeader: boolean;
  /** 检测到伪装订阅 OAuth 令牌的请求头 */
  hasBlockedSubscriptionToken: boolean;
  /** 结构化多条告警列表 */
  warnings: ProviderImportWarning[];
  /** 导入时的本地化提示 */
  notes: string[];
}

/**
 * 校验并提取请求头：
 * - 所有请求头值默认按秘密存储（plain 永远不落 settings.json）；
 * - 统一禁止 `!command` 命令型请求头与伪装的阻断订阅令牌；
 * - 对含 `$ENV` 的请求头，仅在显式提供白名单与逐项同意时解析，绝不在预览阶段求值宿主 process.env。
 */
export function splitAuthHeaders(
  raw: unknown,
  options: {
    resolveEnv?: NodeJS.ProcessEnv;
    consentedEnvVars?: ReadonlySet<string>;
    extraAllowedEnvVars?: ReadonlySet<string>;
    /** 直接 PUT 等场景传入字面量时：不按模板展开 `$ENV`，但仍禁止命令型 `!` 头值。 */
    literalOnly?: boolean;
  } = {},
): SplitHeadersResult {
  if (!isRecord(raw)) {
    return {
      envVars: [],
      allowedEnvVars: [],
      missingEnvVars: [],
      hasCommandHeader: false,
      hasBlockedSubscriptionToken: false,
      warnings: [],
      notes: [],
    };
  }
  const secret: Record<string, string> = {};
  const envVars: string[] = [];
  const allowedEnvVars: string[] = [];
  const missingEnvVars: string[] = [];
  const warnings: ProviderImportWarning[] = [];
  const notes: string[] = [];
  let hasCommandHeader = false;
  let hasBlockedSubscriptionToken = false;
  const addUnique = (list: string[], items: string[]) => {
    for (const item of items) if (!list.includes(item)) list.push(item);
  };
  for (const [key, value] of Object.entries(raw)) {
    const headerName = key.trim();
    if (!headerName || typeof value !== "string") continue;
    if (isCommandConfigString(value)) {
      hasCommandHeader = true;
      warnings.push({ code: "header_command_skipped", name: headerName });
      notes.push(t("请求头 {name} 需通过命令获取，已禁止自动执行并跳过导入。", { name: headerName }));
      continue;
    }
    if (options.literalOnly) {
      if (isDisguisedSubscriptionOAuthToken(value)) {
        hasBlockedSubscriptionToken = true;
        continue;
      }
      if (value.trim()) secret[headerName] = value;
      continue;
    }
    const evaluated = evaluateConfigValue(value, {
      env: options.resolveEnv,
      consentedEnvVars: options.consentedEnvVars,
      extraAllowedEnvVars: options.extraAllowedEnvVars,
    });
    if (evaluated.kind === "command") {
      hasCommandHeader = true;
      warnings.push({ code: "header_command_skipped", name: headerName });
      notes.push(t("请求头 {name} 需通过命令获取，已禁止自动执行并跳过导入。", { name: headerName }));
      continue;
    }
    if (evaluated.kind === "env-unconsented") {
      addUnique(envVars, evaluated.envVars);
      addUnique(allowedEnvVars, evaluated.allowedEnvVars);
      if (evaluated.bootStrippedEnvVars.length) {
        warnings.push({
          code: "header_env_stripped_on_boot",
          name: headerName,
          vars: evaluated.bootStrippedEnvVars,
        });
        notes.push(
          t("请求头 {name} 引用的环境变量 {vars} 已在 Hob 启动隔离时清除，已跳过自动读取。", {
            name: headerName,
            vars: evaluated.bootStrippedEnvVars.join("、"),
          }),
        );
      } else if (evaluated.disallowedEnvVars.length) {
        warnings.push({
          code: "header_env_not_allowed",
          name: headerName,
          vars: evaluated.disallowedEnvVars,
        });
        notes.push(
          t("请求头 {name} 引用了不在白名单内的环境变量 {vars}，已跳过自动读取。", {
            name: headerName,
            vars: evaluated.disallowedEnvVars.join("、"),
          }),
        );
      } else {
        warnings.push({
          code: "header_env_consent_required",
          name: headerName,
          vars: evaluated.envVars,
        });
        notes.push(
          t("请求头 {name} 引用了环境变量 {vars}，默认不读取宿主环境变量。", {
            name: headerName,
            vars: evaluated.envVars.join("、"),
          }),
        );
      }
      continue;
    }
    if (evaluated.kind === "env-missing") {
      addUnique(envVars, evaluated.envVars);
      addUnique(allowedEnvVars, evaluated.allowedEnvVars);
      addUnique(missingEnvVars, evaluated.missing);
      warnings.push({
        code: "header_env_missing",
        name: headerName,
        vars: evaluated.missing,
      });
      notes.push(
        t("请求头 {name} 引用的环境变量 {vars} 未设置，已跳过自动导入。", {
          name: headerName,
          vars: evaluated.missing.join("、"),
        }),
      );
      continue;
    }
    if (evaluated.kind === "literal" || evaluated.kind === "env-resolved") {
      if (isDisguisedSubscriptionOAuthToken(evaluated.value)) {
        hasBlockedSubscriptionToken = true;
        continue;
      }
      secret[headerName] = evaluated.value;
      if (evaluated.kind === "env-resolved") {
        addUnique(envVars, evaluated.envVars);
        addUnique(allowedEnvVars, evaluated.allowedEnvVars);
      }
    }
  }
  return {
    ...(Object.keys(secret).length ? { secret } : {}),
    envVars,
    allowedEnvVars,
    missingEnvVars,
    hasCommandHeader,
    hasBlockedSubscriptionToken,
    warnings,
    notes,
  };
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
  const n = finiteNumber(value);
  return n !== undefined && n >= 0 ? n : undefined;
}

function positiveInt(value: unknown): number | undefined {
  const n = finiteNumber(value);
  return n !== undefined && Number.isInteger(n) && n >= 1 ? n : undefined;
}

function stringArray(value: unknown, maxLen = 64, maxItemLen = 128): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (out.length >= maxLen) break;
    if (typeof item !== "string") continue;
    const s = item.trim();
    if (!s || s.length > maxItemLen || isCommandConfigString(s) || isDisguisedSubscriptionOAuthToken(s)) continue;
    out.push(s);
  }
  return out.length ? out : undefined;
}

function projectPercentileCutoffs(raw: unknown): number | Record<string, number> | undefined {
  const n = nonNegativeNumber(raw);
  if (n !== undefined) return n;
  if (!isRecord(raw)) return undefined;
  const out: Record<string, number> = {};
  for (const k of ["p50", "p75", "p90", "p99"] as const) {
    const v = nonNegativeNumber(raw[k]);
    if (v !== undefined) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

function projectOpenRouterRouting(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, unknown> = {};
  for (const k of ["allow_fallbacks", "require_parameters", "zdr", "enforce_distillable_text"] as const) {
    if (typeof raw[k] === "boolean") out[k] = raw[k];
  }
  if (raw.data_collection === "allow" || raw.data_collection === "deny") {
    out.data_collection = raw.data_collection;
  }
  for (const k of ["order", "only", "ignore", "quantizations"] as const) {
    const arr = stringArray(raw[k]);
    if (arr) out[k] = arr;
  }
  if (typeof raw.sort === "string" && raw.sort.trim() && raw.sort.length <= 64 && !isCommandConfigString(raw.sort)) {
    out.sort = raw.sort.trim();
  } else if (isRecord(raw.sort)) {
    const sortObj: Record<string, unknown> = {};
    if (typeof raw.sort.by === "string" && raw.sort.by.trim() && raw.sort.by.length <= 64 && !isCommandConfigString(raw.sort.by)) {
      sortObj.by = raw.sort.by.trim();
    }
    if (raw.sort.partition === null || (typeof raw.sort.partition === "string" && raw.sort.partition.length <= 32 && !isCommandConfigString(raw.sort.partition))) {
      sortObj.partition = raw.sort.partition;
    }
    if (Object.keys(sortObj).length) out.sort = sortObj;
  }
  if (isRecord(raw.max_price)) {
    const mp: Record<string, number | string> = {};
    for (const k of ["prompt", "completion", "image", "audio", "request"] as const) {
      const val = raw.max_price[k];
      const num = nonNegativeNumber(val);
      if (num !== undefined) mp[k] = num;
      else if (typeof val === "string" && /^\d+(?:\.\d+)?$/.test(val.trim())) mp[k] = val.trim();
    }
    if (Object.keys(mp).length) out.max_price = mp;
  }
  const minT = projectPercentileCutoffs(raw.preferred_min_throughput);
  if (minT !== undefined) out.preferred_min_throughput = minT;
  const maxL = projectPercentileCutoffs(raw.preferred_max_latency);
  if (maxL !== undefined) out.preferred_max_latency = maxL;
  return Object.keys(out).length ? out : undefined;
}

function projectVercelGatewayRouting(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, unknown> = {};
  const only = stringArray(raw.only);
  if (only) out.only = only;
  const order = stringArray(raw.order);
  if (order) out.order = order;
  return Object.keys(out).length ? out : undefined;
}

function projectChatTemplateRecord(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!k || k.length > 64 || SECRET_LIKE_CAMEL_OR_SNAKE_KEY_RE.test(k)) continue;
    if (v === null || typeof v === "boolean") {
      out[k] = v;
    } else if (typeof v === "number" && Number.isFinite(v)) {
      out[k] = v;
    } else if (typeof v === "string" && v.length <= 64 && !isCommandConfigString(v) && !isDisguisedSubscriptionOAuthToken(v)) {
      out[k] = v;
    } else if (isRecord(v) && typeof v.$var === "string" && CHAT_TEMPLATE_VAR_VALUES.has(v.$var)) {
      out[k] = {
        $var: v.$var,
        ...(typeof v.omitWhenOff === "boolean" ? { omitWhenOff: v.omitWhenOff } : {}),
      };
    }
  }
  return Object.keys(out).length ? out : undefined;
}

function projectCost(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, unknown> = {};
  for (const field of ["input", "output", "cacheRead", "cacheWrite", "imageOutput"] as const) {
    const n = nonNegativeNumber(raw[field]);
    if (n !== undefined) out[field] = n;
  }
  if (Array.isArray(raw.tiers)) {
    const tiers: Record<string, number>[] = [];
    for (const tier of raw.tiers.slice(0, 16)) {
      if (!isRecord(tier)) continue;
      const above = nonNegativeNumber(tier.inputTokensAbove);
      const input = nonNegativeNumber(tier.input);
      const output = nonNegativeNumber(tier.output);
      const cacheRead = nonNegativeNumber(tier.cacheRead);
      const cacheWrite = nonNegativeNumber(tier.cacheWrite);
      if (above !== undefined && input !== undefined && output !== undefined && cacheRead !== undefined && cacheWrite !== undefined) {
        tiers.push({ inputTokensAbove: above, input, output, cacheRead, cacheWrite });
      }
    }
    if (tiers.length) out.tiers = tiers;
  }
  return Object.keys(out).length ? out : undefined;
}

function projectAllowedFallbackModels(raw: unknown): Record<string, unknown>[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: Record<string, unknown>[] = [];
  for (const item of raw.slice(0, 3)) {
    if (!isRecord(item)) continue;
    const provider = text(item.provider);
    const model = text(item.model);
    const cost = projectCost(item.cost);
    if (provider && model && cost && !isCommandConfigString(provider) && !isCommandConfigString(model)) {
      out.push({ provider, model, cost });
    }
  }
  return out.length ? out : undefined;
}

/** 严格按 SDK `compat-schema.js` 白名单子字段与类型投影 compat，丢弃所有未知或敏感键（如 accessToken/refreshToken/privateKey）。 */
export function projectCompat(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (COMPAT_BOOLEAN_KEYS.has(k)) {
      if (typeof v === "boolean") out[k] = v;
      continue;
    }
    const enumSet = COMPAT_ENUM_KEYS[k];
    if (enumSet) {
      if (typeof v === "string" && enumSet.has(v)) out[k] = v;
      continue;
    }
    if (k === "openRouterRouting") {
      const clean = projectOpenRouterRouting(v);
      if (clean) out[k] = clean;
      continue;
    }
    if (k === "vercelGatewayRouting") {
      const clean = projectVercelGatewayRouting(v);
      if (clean) out[k] = clean;
      continue;
    }
    if (k === "chatTemplateKwargs" || k === "chatTemplateArgs") {
      const clean = projectChatTemplateRecord(v);
      if (clean) out[k] = clean;
      continue;
    }
    if (k === "allowedFallbackModels") {
      const clean = projectAllowedFallbackModels(v);
      if (clean) out[k] = clean;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

function projectInputLimits(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, unknown> = {};
  const maxReq = positiveInt(raw.maxRequestBytes);
  if (maxReq !== undefined) out.maxRequestBytes = maxReq;
  if (isRecord(raw.images)) {
    const img: Record<string, unknown> = {};
    const maxPerMsg = positiveInt(raw.images.maxPerMessage);
    if (maxPerMsg !== undefined) img.maxPerMessage = maxPerMsg;
    const maxPerReq = positiveInt(raw.images.maxPerRequest);
    if (maxPerReq !== undefined) img.maxPerRequest = maxPerReq;
    if (isRecord(raw.images.resize)) {
      const resize: Record<string, number> = {};
      for (const f of ["maxWidth", "maxHeight", "maxBytes", "jpegQuality"] as const) {
        const val = positiveInt(raw.images.resize[f]);
        if (val !== undefined && (f !== "jpegQuality" || val <= 100)) resize[f] = val;
      }
      if (Object.keys(resize).length) img.resize = resize;
    }
    if (Object.keys(img).length) out.images = img;
  }
  return Object.keys(out).length ? out : undefined;
}

function projectPromptCache(raw: unknown): Record<string, number> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, number> = {};
  for (const k of ["short", "long"] as const) {
    const n = finiteNumber(raw[k]);
    if (n !== undefined && n > 0) out[k] = n;
  }
  return Object.keys(out).length ? out : undefined;
}

/** 按明确白名单投影采样参数，拒绝任意未知或含秘密的子字段。 */
export function projectSamplingParams(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (SAMPLING_NUMBER_KEYS.has(k)) {
      const n = finiteNumber(v);
      if (n !== undefined) out[k] = n;
      continue;
    }
    if (SAMPLING_BOOLEAN_KEYS.has(k)) {
      if (typeof v === "boolean") out[k] = v;
      continue;
    }
    const enumSet = SAMPLING_ENUM_KEYS[k];
    if (enumSet) {
      if (typeof v === "string" && enumSet.has(v)) out[k] = v;
      continue;
    }
    if (k === "stop") {
      if (typeof v === "string" && v.length > 0 && v.length <= 64 && !isCommandConfigString(v)) {
        out.stop = v;
      } else {
        const arr = stringArray(v, 8, 64);
        if (arr) out.stop = arr;
      }
    }
  }
  return Object.keys(out).length ? out : undefined;
}

function projectSamplingParamsByThinkingLevel(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, unknown> = {};
  for (const level of THINKING_LEVELS) {
    if (!(level in raw)) continue;
    const clean = projectSamplingParams(raw[level]);
    if (clean) out[level] = clean;
  }
  return Object.keys(out).length ? out : undefined;
}

/** 按公开字段白名单构造服务商级 extra（绝不包含 headers / apiKey / oauth / 未知字段）。 */
export function sanitizeProviderPublicExtra(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, unknown> = {};
  if (typeof raw.authHeader === "boolean") {
    out.authHeader = raw.authHeader;
  }
  if (isRecord(raw.compat)) {
    const compat = projectCompat(raw.compat);
    if (compat) out.compat = compat;
  }
  return Object.keys(out).length ? out : undefined;
}

/** 按公开字段白名单构造模型级 extra（绝不包含 apiKey / headers / baseUrl / oauth / 未知字段）。 */
export function sanitizeModelPublicExtra(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, unknown> = {};
  const api = text(raw.api);
  if (api && !isCommandConfigString(api)) out.api = api;
  if (isRecord(raw.compat)) {
    const compat = projectCompat(raw.compat);
    if (compat) out.compat = compat;
  }
  const cost = projectCost(raw.cost);
  if (cost) out.cost = cost;
  const inputLimits = projectInputLimits(raw.inputLimits);
  if (inputLimits) out.inputLimits = inputLimits;
  const promptCache = projectPromptCache(raw.promptCache);
  if (promptCache) out.promptCache = promptCache;
  const samplingParams = projectSamplingParams(raw.samplingParams);
  if (samplingParams) out.samplingParams = samplingParams;
  const samplingByLevel = projectSamplingParamsByThinkingLevel(raw.samplingParamsByThinkingLevel);
  if (samplingByLevel) out.samplingParamsByThinkingLevel = samplingByLevel;
  return Object.keys(out).length ? out : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function positive(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
}

export interface SourceFileFingerprint {
  exists: boolean;
  sha256?: string;
  bytes?: number;
  mtimeMs?: number;
  ino?: number;
}

export interface SourceScanError {
  file: "source" | "models.json" | "auth.json";
  code: "overlap" | "symlink" | "not-regular" | "too-large" | "untrusted-dir" | "permission" | "io" | "corrupt";
  message: string;
}

type CheckedJsonRead =
  | { status: "missing"; fingerprint: SourceFileFingerprint }
  | { status: "ok"; data: Record<string, unknown>; fingerprint: SourceFileFingerprint }
  | { status: "error"; error: SourceScanError };

function readSourceJsonChecked(
  filePath: string,
  file: "models.json" | "auth.json",
  trustedBaseDir?: string,
): CheckedJsonRead {
  const result = readRegularFileBounded(filePath, MAX_BYTES, { trustedBaseDir });
  if (result.status === "missing") {
    return { status: "missing", fingerprint: { exists: false } };
  }
  if (result.status === "error") {
    return {
      status: "error",
      error: {
        file,
        code: result.code,
        message: result.message,
      },
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.content.replace(/^\uFEFF/, ""));
  } catch {
    return {
      status: "error",
      error: {
        file,
        code: "corrupt",
        message: `来源文件 ${basename(filePath)} JSON 格式已损坏，无法安全导入。`,
      },
    };
  }
  if (!isRecord(parsed)) {
    return {
      status: "error",
      error: {
        file,
        code: "corrupt",
        message: `来源文件 ${basename(filePath)} 格式无效，无法安全导入。`,
      },
    };
  }
  const sha256 = createHash("sha256").update(result.content, "utf8").digest("hex");
  return {
    status: "ok",
    data: parsed,
    fingerprint: {
      exists: true,
      sha256,
      bytes: result.bytes,
      mtimeMs: result.mtimeMs,
      ino: result.ino,
    },
  };
}

/** 本机原有的引擎目录（启动时记下的原值，没启动过就用默认位置）。 */
export function localPiDir(env: NodeJS.ProcessEnv = process.env): string {
  return text(env.HOB_LOCAL_PI_DIR) || join(homedir(), ".pi", "agent");
}

export interface ImportKey {
  kind: ProviderImportKey;
  /** 字面值或经白名单+逐项同意后解析的环境变量值；命令和未同意环境变量永不返回明文值 */
  value?: string;
  envVars?: string[];
  allowedEnvVars?: string[];
  /** 已同意读取但宿主环境中缺失的变量名 */
  missingEnvVars?: string[];
  /** 是否检测到被阻断的伪装订阅 OAuth 令牌 */
  blockedSubscriptionToken?: boolean;
  noteCode?: ProviderImportNoteCode;
  note?: string;
}

/**
 * 解析本机配置里的 Key：
 * - `!command`：禁止执行，返回 kind="command"；
 * - `$ENV` / `${ENV}`：预览默认绝不读取宿主 `process.env`，仅返回引用类型与变量名；
 *   只有显式传入 `policy.consentedEnvVars` 且变量在独立白名单内时才在提交阶段取值；
 *   已同意但缺失时保持 kind="env" 并带 missingEnvVars，绝不静默降级成 none 换身份；
 * - 字面值：直接返回（并拦截伪装成 API Key 的阻断订阅 OAuth 令牌）。
 */
export function resolveImportKey(
  raw: unknown,
  policy?: EnvResolutionPolicy,
): ImportKey {
  const str = typeof raw === "string" ? raw : "";
  const evaluated = evaluateConfigValue(str, policy);
  if (evaluated.kind === "empty") return { kind: "none" };
  if (evaluated.kind === "command") {
    return {
      kind: "command",
      noteCode: "command_key",
      note: t("Key 需通过命令获取，已禁止自动执行，请导入后手动填写。"),
    };
  }
  if (evaluated.kind === "literal") {
    const value = evaluated.value.trim();
    if (isDisguisedSubscriptionOAuthToken(value)) {
      return {
        kind: "none",
        blockedSubscriptionToken: true,
        noteCode: "oauth_blocked_subscription",
        note: t("检测到被禁用的订阅 OAuth 令牌特征，已拒绝作为 API Key 导入。"),
      };
    }
    return { kind: "literal", value };
  }
  if (evaluated.kind === "env-resolved") {
    const value = evaluated.value.trim();
    if (isDisguisedSubscriptionOAuthToken(value)) {
      return {
        kind: "env",
        envVars: evaluated.envVars,
        allowedEnvVars: evaluated.allowedEnvVars,
        blockedSubscriptionToken: true,
        noteCode: "oauth_blocked_subscription",
        note: t("环境变量解析结果包含被禁用的订阅 OAuth 令牌特征，已拒绝导入。"),
      };
    }
    return {
      kind: "env",
      value,
      envVars: evaluated.envVars,
      allowedEnvVars: evaluated.allowedEnvVars,
    };
  }
  if (evaluated.kind === "env-unconsented") {
    if (evaluated.bootStrippedEnvVars.length) {
      return {
        kind: "env",
        envVars: evaluated.envVars,
        allowedEnvVars: evaluated.allowedEnvVars,
        noteCode: "env_stripped_on_boot",
        note: t("Key 引用的环境变量 {vars} 已在 Hob 启动隔离时清除，无法自动读取，请导入后手动填写。", {
          vars: evaluated.bootStrippedEnvVars.join("、"),
        }),
      };
    }
    if (evaluated.disallowedEnvVars.length) {
      return {
        kind: "env",
        envVars: evaluated.envVars,
        allowedEnvVars: evaluated.allowedEnvVars,
        noteCode: "env_not_allowed",
        note: t("Key 引用了不在白名单内的环境变量 {vars}，默认不读取，请导入后手动填写。", {
          vars: evaluated.envVars.join("、"),
        }),
      };
    }
    return {
      kind: "env",
      envVars: evaluated.envVars,
      allowedEnvVars: evaluated.allowedEnvVars,
      noteCode: "env_consent_required",
      note: t("Key 引用了环境变量 {vars}，默认不读取宿主环境变量；如需带入请在导入时明确勾选授权，或导入后手动填写。", {
        vars: evaluated.envVars.join("、"),
      }),
    };
  }
  return {
    kind: "env",
    envVars: evaluated.envVars,
    allowedEnvVars: evaluated.allowedEnvVars,
    missingEnvVars: evaluated.missing,
    noteCode: "env_missing",
    note: t("Key 引用的环境变量 {vars} 未设置，请导入后手动填写。", {
      vars: evaluated.missing.join("、"),
    }),
  };
}

/**
 * 本机那份 thinkingLevelMap 在导入那一刻原样复制进 Hob 的自定义档位：
 * 写明的字符串和 null 都带上（null = 这一档不要），没写的键不补。
 */
function importThinking(raw: unknown): ThinkingLevelMapSetting | undefined {
  if (!isRecord(raw)) return undefined;
  const map: ThinkingLevelMapSetting = {};
  for (const level of THINKING_LEVELS) {
    if (!(level in raw)) continue;
    const value = raw[level];
    if (value === null) {
      if (level !== "off") map[level] = null;
      continue;
    }
    const str = typeof value === "string" ? value.trim() : "";
    if (!str || str.length > THINKING_TEXT_MAX) continue;
    map[level] = str;
  }
  return Object.keys(map).length ? map : undefined;
}

interface MappedModelResult {
  model: ProviderModelSetting;
  thinking?: ThinkingLevelMapSetting;
  secretHeaders?: Record<string, string>;
  envVars: string[];
  allowedEnvVars: string[];
  missingEnvVars: string[];
  hasBlockedSubscriptionToken: boolean;
  crossOriginBaseUrl?: boolean;
  warnings: ProviderImportWarning[];
  notes: string[];
}

function mapModel(
  raw: unknown,
  providerBaseUrl: string,
  envPolicy?: EnvResolutionPolicy,
): MappedModelResult | undefined {
  if (!isRecord(raw)) return undefined;
  const id = text(raw.id);
  if (!id) return undefined;
  const notes: string[] = [];
  const warnings: ProviderImportWarning[] = [];
  const envVars: string[] = [];
  const allowedEnvVars: string[] = [];
  const missingEnvVars: string[] = [];
  let secretHeaders: Record<string, string> | undefined;
  let crossOriginBaseUrl = false;
  let hasBlockedSubscriptionToken = false;

  // 模型级 baseUrl 不能跨源或跳出服务商的租户路径范围
  const rawModelBaseUrl = text(raw.baseUrl);
  if (rawModelBaseUrl) {
    if (!providerBaseUrl || !isModelUrlWithinProviderTarget(rawModelBaseUrl, providerBaseUrl)) {
      crossOriginBaseUrl = true;
    }
  }

  // 模型级 apiKey 绝不能落入公开配置
  if (typeof raw.apiKey === "string" && raw.apiKey.trim()) {
    warnings.push({ code: "model_api_key_ignored", name: id });
    notes.push(t("模型 {id} 的独立 apiKey 不会写入公开配置，已忽略。", { id }));
  }

  if ("headers" in raw) {
    const split = splitAuthHeaders(raw.headers, {
      resolveEnv: envPolicy?.env,
      consentedEnvVars: envPolicy?.consentedEnvVars,
      extraAllowedEnvVars: envPolicy?.extraAllowedEnvVars,
    });
    if (split.secret) secretHeaders = split.secret;
    envVars.push(...split.envVars);
    allowedEnvVars.push(...split.allowedEnvVars);
    missingEnvVars.push(...split.missingEnvVars);
    if (split.hasBlockedSubscriptionToken) hasBlockedSubscriptionToken = true;
    warnings.push(...split.warnings);
    notes.push(...split.notes);
  }

  const extra = sanitizeModelPublicExtra(raw);
  const name = text(raw.name);
  const input = Array.isArray(raw.input)
    ? raw.input.filter((kind): kind is "text" | "image" => kind === "text" || kind === "image")
    : [];
  const contextWindow = positive(raw.contextWindow);
  const maxTokens = positive(raw.maxTokens);
  const reasoning = typeof raw.reasoning === "boolean" ? raw.reasoning : false;
  const thinking = reasoning ? importThinking(raw.thinkingLevelMap) : undefined;
  return {
    model: {
      id,
      ...(name ? { name } : {}),
      ...(input.length ? { input } : {}),
      ...(typeof raw.reasoning === "boolean" ? { reasoning: raw.reasoning } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(maxTokens ? { maxTokens } : {}),
      ...(extra ? { extra } : {}),
    },
    ...(thinking ? { thinking } : {}),
    ...(secretHeaders ? { secretHeaders } : {}),
    envVars,
    allowedEnvVars,
    missingEnvVars,
    hasBlockedSubscriptionToken,
    ...(crossOriginBaseUrl ? { crossOriginBaseUrl: true } : {}),
    warnings,
    notes,
  };
}

/** 一个候选：界面看到的那一项 + 真正要写进设置的内容。 */
export interface ProviderImportCandidate {
  item: ProviderImportItem;
  /** 可导入时有值：要写进 settings.json 的服务商（Key 与所有请求头均不在里面） */
  provider?: ProviderSettings;
  /** 要写进 secrets.json 的 Key（命令和未授权环境变量没有） */
  key?: string;
  /** 要写进引擎 auth.json（0600）的 OAuth 凭据；纯自定义会清空无用 refresh 与额外字段 */
  oauth?: OAuthCredential;
  /** 要写进 secrets.json 的服务商级请求头（所有请求头默认按秘密存储） */
  secretHeaders?: Record<string, string>;
  /** 要写进 secrets.json 的模型级请求头（按模型 id 分组） */
  secretModelHeaders?: Record<string, Record<string, string>>;
  /** 导入那一刻从本机复制的思考档，键是模型 ref（之后只看 Hob 设置） */
  thinking?: Record<string, ThinkingLevelMapSetting>;
  /** 提交阶段若存在授权但宿主缺失的环境变量，记录以便整批拒绝 */
  missingEnvVars?: string[];
}

export interface ListProviderImportsOptions {
  /** 本机引擎目录（HOB_LOCAL_PI_DIR） */
  source: string;
  /** 禁止与来源重叠的 Hob 自有引擎目录（兼容旧参数） */
  forbiddenDir?: string;
  /** 禁止与来源重叠的全部目录（含 HOB_HOME 与引擎目录，避免来源落入备份/恢复范围） */
  forbiddenDirs?: readonly string[];
  /** 已经配置过的服务商 id（界面上标「将覆盖」） */
  existing: Set<string>;
  /** 已有服务商的现有配置（用于覆盖前展示目标变更） */
  existingProviders?: ReadonlyMap<string, ProviderSettings>;
  /** 已有服务商中当前存在已配置凭据的 id（用于拦截静默无身份覆盖） */
  existingAuthenticatedIds?: ReadonlySet<string>;
  /** 引擎自带的服务商 id（严格分区：不可被自定义 models.json 同名覆盖） */
  builtinIds: ReadonlySet<string>;
  /** 插件或系统保留的服务商 id（严格分区：不可被自定义 models.json 同名覆盖） */
  pluginIds?: ReadonlySet<string>;
  /** 引擎里支持 OAuth 鉴权的内置服务商 id */
  builtinOAuthIds?: ReadonlySet<string>;
  /** 引擎里支持 API Key 鉴权的内置服务商 id */
  builtinApiKeyIds?: ReadonlySet<string>;
  /** 引擎里标记为 isSubscription=true 的内置 OAuth 服务商 id */
  builtinSubscriptionOAuthIds?: ReadonlySet<string>;
  /** 显式开放白名单内的订阅 OAuth 服务商（默认空集；google-ai-ultra 与 anthropic 永远阻断） */
  allowedSubscriptionOAuth?: ReadonlySet<string>;
  /** 引擎自带的模型数（内置服务商那一项显示用） */
  builtinModelCount?: (id: string) => number;
  /** 已废弃的协议白名单参数（保留可选以兼容旧调用方） */
  apis?: readonly ProviderApi[];
  /** 仅在提交阶段且配合 resolveEnvConsent 时才用于读取白名单环境变量；预览阶段不会读取 */
  env?: NodeJS.ProcessEnv;
  /** 按服务商 id 记录用户逐项同意读取的环境变量名集合（缺省 = 预览模式，绝不读取 process.env） */
  resolveEnvConsent?: Record<string, readonly string[]>;
  /** 额外允许的环境变量白名单 */
  extraAllowedEnvVars?: ReadonlySet<string>;
  now?: () => number;
}

export type OAuthEvaluation =
  | { kind: "invalid"; noteCode: ProviderImportNoteCode; note: string }
  | { kind: "expired-no-refresh"; oauth: ProviderOAuthStatus; noteCode: ProviderImportNoteCode; note: string }
  | { kind: "valid"; oauth: ProviderOAuthStatus; credential: OAuthCredential; noteCode: ProviderImportNoteCode; note: string };

/** 按真实刷新能力、适配器必要字段与 5 分钟刷新阈值统一口径校验 pi auth.json 中的 OAuth 凭据。 */
export function evaluateOAuthCredential(
  providerId: string,
  raw: Record<string, unknown>,
  now: number,
  options: { kind: "builtin" | "custom"; canRefresh: boolean },
): OAuthEvaluation {
  if (!isValidOAuthCredential(raw, providerId)) {
    return {
      kind: "invalid",
      noteCode: "oauth_invalid",
      note: t("OAuth 凭据缺少必要字段或到期时间无效，无法导入。"),
    };
  }
  const id = providerId.trim().toLowerCase();
  const isStaticSentinel = STATIC_OAUTH_PROVIDERS.has(id) && raw.expires >= MAX_DISPLAY_EXPIRES_MS;
  const hasRefreshFields = hasRequiredOAuthRefreshFields(id, raw);
  const effectiveCanRefresh = !isStaticSentinel && options.kind === "builtin" && options.canRefresh && hasRefreshFields;
  const oauth = oauthStatusFromCredential(raw, { now, canRefresh: effectiveCanRefresh, providerId: id });

  if (!effectiveCanRefresh && !isStaticSentinel && oauth.expired) {
    return {
      kind: "expired-no-refresh",
      oauth,
      noteCode: options.kind === "builtin" && options.canRefresh ? "oauth_builtin_missing_refresh" : "oauth_expired_no_refresh",
      note: options.kind === "builtin" && options.canRefresh
        ? t("OAuth 凭据已过期或剩余不超过 5 分钟，且缺少刷新所需字段，请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。")
        : t("自定义 OAuth 无法在 Hob 自动刷新，距到期 5 分钟起不可用。请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。"),
    };
  }

  const credential = normalizeOAuthCredentialForStorage(raw, {
    kind: options.kind,
    providerId: id,
    canRefresh: effectiveCanRefresh,
  });

  if (isStaticSentinel) {
    return {
      kind: "valid",
      oauth,
      credential,
      noteCode: "oauth_static_copy",
      note: t("凭据将复制到 Hob 独立目录（0600），来源文件只读。"),
    };
  }
  if (!effectiveCanRefresh) {
    if (options.kind === "builtin") {
      return {
        kind: "valid",
        oauth,
        credential,
        noteCode: "oauth_builtin_missing_refresh",
        note: t("该内置 OAuth 凭据缺少刷新所需字段，无法在 Hob 自动刷新，距到期 5 分钟起不可用。请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。"),
      };
    }
    return {
      kind: "valid",
      oauth,
      credential,
      noteCode: "oauth_custom_no_refresh",
      note: t("自定义 OAuth 无法在 Hob 自动刷新，距到期 5 分钟起不可用。请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。"),
    };
  }
  if (oauth.expired) {
    return {
      kind: "valid",
      oauth,
      credential,
      noteCode: "oauth_expired_rotation",
      note: t("访问令牌已过期，使用时将尝试刷新；若刷新失败请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。Hob 和本机 pi 同时使用同一登录时，一方刷新令牌可能使另一方失效。请尽量避免同时使用。"),
    };
  }
  return {
    kind: "valid",
    oauth,
    credential,
    noteCode: "oauth_rotation",
    note: t("Hob 和本机 pi 同时使用同一登录时，一方刷新令牌可能使另一方失效。请尽量避免同时使用。失效后请在本机 pi 重新登录并重新导入。"),
  };
}

function policyForProvider(id: string, options: ListProviderImportsOptions): EnvResolutionPolicy | undefined {
  const consentedList = options.resolveEnvConsent?.[id];
  if (!consentedList?.length) {
    return options.extraAllowedEnvVars ? { extraAllowedEnvVars: options.extraAllowedEnvVars } : undefined;
  }
  return {
    env: options.env ?? process.env,
    consentedEnvVars: new Set(consentedList),
    ...(options.extraAllowedEnvVars ? { extraAllowedEnvVars: options.extraAllowedEnvVars } : {}),
  };
}

function customCandidate(
  id: string,
  raw: unknown,
  options: ListProviderImportsOptions,
  authRaw?: unknown,
): ProviderImportCandidate | undefined {
  if (!isRecord(raw)) return undefined;
  const normalizedId = id.trim().toLowerCase();

  // 严格 ID 分区：禁止自定义 models.json 条目与内置、阻断或插件/系统保留 ID 冲突
  if (options.builtinIds.has(normalizedId) || BLOCKED_SUBSCRIPTION_OAUTH_PROVIDERS.has(normalizedId)) {
    return {
      item: {
        id,
        kind: "custom",
        models: Array.isArray(raw.models) ? raw.models.length : 0,
        key: "none",
        exists: options.existing.has(id),
        selectable: false,
        noteCode: "id_conflict_builtin",
        note: t("服务商标识「{id}」与内置服务商冲突，禁止作为兼容接口导入或覆盖内置凭据。", { id }),
      },
    };
  }
  if (isReservedProviderId(normalizedId) || options.pluginIds?.has(normalizedId)) {
    return {
      item: {
        id,
        kind: "custom",
        models: Array.isArray(raw.models) ? raw.models.length : 0,
        key: "none",
        exists: options.existing.has(id),
        selectable: false,
        noteCode: "id_conflict_plugin",
        note: t("服务商标识「{id}」与插件或系统保留标识冲突，无法导入。", { id }),
      },
    };
  }

  const envPolicy = policyForProvider(id, options);
  const rawBaseUrl = text(raw.baseUrl);
  let baseUrl = "";
  let targetOrigin = "";
  let parsedUrl: URL | undefined;
  let baseUrlError: string | undefined;
  if (rawBaseUrl) {
    try {
      const checked = validateProviderBaseUrl(rawBaseUrl);
      baseUrl = checked.baseUrl;
      targetOrigin = checked.origin;
      parsedUrl = checked.url;
    } catch (error) {
      baseUrlError = error instanceof Error ? error.message : t("服务地址无效。");
    }
  }

  const mapped = Array.isArray(raw.models)
    ? raw.models.map((entry) => mapModel(entry, baseUrl, envPolicy)).filter((entry) => entry !== undefined)
    : [];
  const models = mapped.map((entry) => entry.model);
  const hasCrossOriginModelUrl = mapped.some((entry) => entry.crossOriginBaseUrl);
  const api = (text(raw.api) ||
    (models.length > 0 && models.every((model) => text(model.extra?.api)) ? text(models[0]!.extra?.api) : "")) as ProviderApi;
  const hasApi = api !== "" && !isCommandConfigString(api);
  const allEffectiveApis = [api, ...models.map((m) => text(m.extra?.api))].filter(Boolean);
  const hasUnsupportedCustomApi =
    allEffectiveApis.some((a) => CUSTOM_UNSUPPORTED_APIS.has(a)) ||
    (Boolean(parsedUrl?.search) && allEffectiveApis.includes("pi-messages"));
  const thinking: Record<string, ThinkingLevelMapSetting> = {};
  const secretModelHeaders: Record<string, Record<string, string>> = {};
  const headerNotes: string[] = [];
  const warnings: ProviderImportWarning[] = [];
  const allEnvVars: string[] = [];
  const allAllowedEnvVars: string[] = [];
  const allMissingEnvVars: string[] = [];
  let hasBlockedSubscriptionToken = false;

  const addUnique = (target: string[], items: string[] | undefined) => {
    for (const item of items ?? []) if (!target.includes(item)) target.push(item);
  };
  for (const entry of mapped) {
    if (entry.thinking) thinking[`${id}/${entry.model.id}`] = entry.thinking;
    if (entry.secretHeaders) secretModelHeaders[entry.model.id] = entry.secretHeaders;
    headerNotes.push(...entry.notes);
    warnings.push(...entry.warnings);
    addUnique(allEnvVars, entry.envVars);
    addUnique(allAllowedEnvVars, entry.allowedEnvVars);
    addUnique(allMissingEnvVars, entry.missingEnvVars);
    if (entry.hasBlockedSubscriptionToken) hasBlockedSubscriptionToken = true;
  }

  let secretHeaders: Record<string, string> | undefined;
  if ("headers" in raw) {
    const split = splitAuthHeaders(raw.headers, {
      resolveEnv: envPolicy?.env,
      consentedEnvVars: envPolicy?.consentedEnvVars,
      extraAllowedEnvVars: envPolicy?.extraAllowedEnvVars,
    });
    if (split.secret) secretHeaders = split.secret;
    headerNotes.push(...split.notes);
    warnings.push(...split.warnings);
    addUnique(allEnvVars, split.envVars);
    addUnique(allAllowedEnvVars, split.allowedEnvVars);
    addUnique(allMissingEnvVars, split.missingEnvVars);
    if (split.hasBlockedSubscriptionToken) hasBlockedSubscriptionToken = true;
  }
  const extra = sanitizeProviderPublicExtra(raw);

  const modelKey = resolveImportKey(raw.apiKey, envPolicy);
  addUnique(allEnvVars, modelKey.envVars);
  addUnique(allAllowedEnvVars, modelKey.allowedEnvVars);
  addUnique(allMissingEnvVars, modelKey.missingEnvVars);
  if (modelKey.blockedSubscriptionToken) hasBlockedSubscriptionToken = true;

  const baseUsable =
    SLUG.test(id) &&
    hasApi &&
    !hasUnsupportedCustomApi &&
    baseUrl !== "" &&
    !baseUrlError &&
    !hasCrossOriginModelUrl &&
    models.length > 0;
  let key: ImportKey = modelKey;
  let oauthStatus: ProviderOAuthStatus | undefined;
  let oauthCredential: OAuthCredential | undefined;
  let authBlockNote: string | undefined;
  let authBlockCode: ProviderImportNoteCode | undefined;

  if (hasBlockedSubscriptionToken) {
    authBlockCode = "oauth_blocked_subscription";
    authBlockNote = t("检测到被禁用的订阅 OAuth 令牌特征，已禁止导入「{id}」。", { id });
  }

  // 仅当 models.json 未指定 apiKey（真正为空，而非 !command 或 $ENV）时，才尝试合并 auth.json 同 id 凭据，禁止静默换身份
  if (!authBlockNote && modelKey.kind === "none" && !modelKey.blockedSubscriptionToken && isRecord(authRaw)) {
    const credentialType = text(authRaw.type);
    if (credentialType === "oauth") {
      const admission = checkOAuthAdmission(normalizedId, {
        kind: "custom",
        allowedSubscriptionOAuth: options.allowedSubscriptionOAuth,
        env: options.env,
      });
      if (!admission.allowed) {
        key = { kind: "oauth" };
        authBlockCode =
          admission.reason === "blocked-subscription"
            ? "oauth_blocked_subscription"
            : "oauth_subscription_disabled";
        authBlockNote =
          admission.reason === "blocked-subscription"
            ? t("依据服务商合规与客户端授权边界，已禁止导入「{id}」的 OAuth 凭据。", { id })
            : t("订阅类 OAuth「{id}」默认关闭，当前不允许导入。", { id });
      } else {
        // 纯自定义服务商在 Hob 内没有刷新端点，canRefresh 必须为 false
        const evaluated = evaluateOAuthCredential(id, authRaw, options.now?.() ?? Date.now(), {
          kind: "custom",
          canRefresh: false,
        });
        if (evaluated.kind === "invalid") {
          key = { kind: "none" };
          authBlockCode = evaluated.noteCode;
          authBlockNote = evaluated.note;
        } else if (evaluated.kind === "expired-no-refresh") {
          key = { kind: "oauth" };
          oauthStatus = evaluated.oauth;
          authBlockCode = evaluated.noteCode;
          authBlockNote = evaluated.note;
        } else {
          key = { kind: "oauth", noteCode: evaluated.noteCode, note: evaluated.note };
          oauthStatus = evaluated.oauth;
          oauthCredential = evaluated.credential;
        }
      }
    } else if (credentialType === "api_key") {
      const authKey = resolveImportKey(authRaw.key, envPolicy);
      addUnique(allEnvVars, authKey.envVars);
      addUnique(allAllowedEnvVars, authKey.allowedEnvVars);
      addUnique(allMissingEnvVars, authKey.missingEnvVars);
      if (authKey.blockedSubscriptionToken) {
        authBlockCode = "oauth_blocked_subscription";
        authBlockNote = t("检测到被禁用的订阅 OAuth 令牌特征，已禁止导入「{id}」。", { id });
      } else {
        key = authKey;
      }
    }
  }

  // 将可能经由白名单环境变量求值得到的 Key 与请求头纳入非本地 HTTP 风险，避免预览无框而提交被拒
  const hasCarryableCredentials = Boolean(
    key.value ||
    oauthCredential ||
    secretHeaders ||
    Object.keys(secretModelHeaders).length > 0 ||
    allAllowedEnvVars.length > 0,
  );
  const insecureHttpWarning = Boolean(
    parsedUrl &&
    parsedUrl.protocol === "http:" &&
    !isLocalHttpHost(parsedUrl) &&
    hasCarryableCredentials,
  );
  if (insecureHttpWarning) {
    warnings.push({ code: "insecure_http_credentials" });
  }

  const existingProvider = options.existingProviders?.get(id);
  const existingBaseUrl = existingProvider?.kind === "custom" ? existingProvider.baseUrl : undefined;
  const existingTargetOrigin = existingBaseUrl ? normalizedOriginOf(existingBaseUrl) : undefined;
  const exists = options.existing.has(id);
  const hasResolvedCredential = Boolean(
    key.value ||
    oauthCredential ||
    secretHeaders ||
    Object.keys(secretModelHeaders).length > 0,
  );
  // 若将覆盖已有已认证服务商但导入项无已解析凭据（包括无 Key、命令 Key、未同意/不可读的 env，且无字面量请求头），标明需显式仅配置覆盖确认
  const configOnlyOverwrite = Boolean(
    exists &&
    options.existingAuthenticatedIds?.has(id) &&
    !hasResolvedCredential,
  );
  if (configOnlyOverwrite && allAllowedEnvVars.length === 0) {
    warnings.push({ code: "config_only_overwrite" });
  }

  const usable = baseUsable && !authBlockNote;
  const usableNotes = [key.note, ...headerNotes].filter((entry): entry is string => Boolean(entry));
  let noteCode: ProviderImportNoteCode | undefined;
  let note: string | undefined;
  if (!baseUsable) {
    if (!SLUG.test(id)) {
      noteCode = "invalid_id";
      note = t("服务商标识不符合要求，无法导入。");
    } else if (!hasApi) {
      noteCode = "missing_api";
      note = t("缺少协议，无法导入。");
    } else if (hasUnsupportedCustomApi) {
      noteCode = "unsupported_custom_api";
      note = t("该协议或地址参数组合不支持作为兼容接口导入，请改用内置服务商或移除查询参数。");
    } else if (!rawBaseUrl) {
      noteCode = "missing_base_url";
      note = t("缺少服务地址，无法导入。");
    } else if (baseUrlError) {
      noteCode = "invalid_base_url";
      note = t("服务地址不安全或无效，无法导入。");
    } else if (hasCrossOriginModelUrl) {
      noteCode = "cross_origin_model_url";
      note = t("存在与服务商目标源不一致或无效的模型级地址，无法导入。");
    } else {
      noteCode = "missing_models";
      note = t("没有模型列表，无法导入。");
    }
  } else if (authBlockNote) {
    noteCode = authBlockCode;
    note = authBlockNote;
  } else {
    noteCode = key.noteCode;
    note = usableNotes.length ? usableNotes.join(" ") : undefined;
  }

  const item: ProviderImportItem = {
    id,
    kind: "custom",
    ...(hasApi ? { api } : {}),
    // 绝不回显包含认证信息或非法参数的原始 URL
    ...(baseUrl ? { baseUrl } : {}),
    ...(targetOrigin ? { targetOrigin } : {}),
    ...(existingBaseUrl ? { existingBaseUrl } : {}),
    ...(existingTargetOrigin ? { existingTargetOrigin } : {}),
    models: models.length,
    key: key.kind,
    ...(allEnvVars.length ? { envVars: allEnvVars } : {}),
    ...(allAllowedEnvVars.length ? { allowedEnvVars: allAllowedEnvVars } : {}),
    ...(oauthStatus ? { oauth: oauthStatus } : {}),
    ...(insecureHttpWarning ? { insecureHttpWarning: true } : {}),
    ...(configOnlyOverwrite ? { configOnlyOverwrite: true } : {}),
    exists,
    selectable: usable,
    ...(noteCode ? { noteCode } : {}),
    ...(note ? { note } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
  if (!usable) return { item };
  const provider: ProviderSettings = {
    kind: "custom",
    id,
    name: id,
    api,
    baseUrl,
    models,
    ...(extra ? { extra } : {}),
  };
  return {
    item,
    provider,
    ...(key.value ? { key: key.value } : {}),
    ...(oauthCredential ? { oauth: oauthCredential } : {}),
    ...(secretHeaders ? { secretHeaders } : {}),
    ...(Object.keys(secretModelHeaders).length ? { secretModelHeaders } : {}),
    ...(Object.keys(thinking).length ? { thinking } : {}),
    ...(allMissingEnvVars.length ? { missingEnvVars: allMissingEnvVars } : {}),
  };
}

function builtinCandidate(
  id: string,
  raw: unknown,
  options: ListProviderImportsOptions,
): ProviderImportCandidate | undefined {
  const normalizedId = id.trim().toLowerCase();
  if (isReservedProviderId(normalizedId) || options.pluginIds?.has(normalizedId)) return undefined;
  if (!options.builtinIds.has(normalizedId) || !isRecord(raw)) return undefined;
  const models = options.builtinModelCount?.(normalizedId) ?? 0;
  const credentialType = text(raw.type);
  if (credentialType === "oauth") {
    const admission = checkOAuthAdmission(normalizedId, {
      kind: "builtin",
      isSubscriptionBuiltin: options.builtinSubscriptionOAuthIds?.has(normalizedId),
      allowedSubscriptionOAuth: options.allowedSubscriptionOAuth,
      env: options.env,
    });
    if (!admission.allowed) {
      const noteCode: ProviderImportNoteCode =
        admission.reason === "blocked-subscription"
          ? "oauth_blocked_subscription"
          : "oauth_subscription_disabled";
      const note =
        admission.reason === "blocked-subscription"
          ? t("依据服务商合规与客户端授权边界，已禁止导入和使用「{id}」的订阅 OAuth 凭据。", { id: normalizedId })
          : t("订阅类 OAuth「{id}」默认关闭（尚未纳入白名单），暂不可导入。", { id: normalizedId });
      return {
        item: {
          id: normalizedId,
          kind: "builtin",
          models,
          key: "oauth",
          exists: options.existing.has(normalizedId),
          selectable: false,
          noteCode,
          note,
        },
      };
    }
    if (options.builtinOAuthIds && !options.builtinOAuthIds.has(normalizedId)) {
      return {
        item: {
          id: normalizedId,
          kind: "builtin",
          models,
          key: "none",
          exists: options.existing.has(normalizedId),
          selectable: false,
          noteCode: "oauth_unsupported_builtin",
          note: t("该内置服务商不支持 OAuth 登录凭据。"),
        },
      };
    }
    const evaluated = evaluateOAuthCredential(normalizedId, raw, options.now?.() ?? Date.now(), {
      kind: "builtin",
      canRefresh: true,
    });
    if (evaluated.kind === "invalid") {
      return {
        item: {
          id: normalizedId,
          kind: "builtin",
          models,
          key: "none",
          exists: options.existing.has(normalizedId),
          selectable: false,
          noteCode: evaluated.noteCode,
          note: evaluated.note,
        },
      };
    }
    if (evaluated.kind === "expired-no-refresh") {
      return {
        item: {
          id: normalizedId,
          kind: "builtin",
          models,
          key: "oauth",
          oauth: evaluated.oauth,
          exists: options.existing.has(normalizedId),
          selectable: false,
          noteCode: evaluated.noteCode,
          note: evaluated.note,
        },
      };
    }
    return {
      item: {
        id: normalizedId,
        kind: "builtin",
        models,
        key: "oauth",
        oauth: evaluated.oauth,
        exists: options.existing.has(normalizedId),
        selectable: true,
        noteCode: evaluated.noteCode,
        note: evaluated.note,
      },
      provider: { kind: "builtin", id: normalizedId },
      oauth: evaluated.credential,
    };
  }
  if (credentialType !== "api_key") {
    return {
      item: {
        id: normalizedId,
        kind: "builtin",
        models,
        key: "none",
        exists: options.existing.has(normalizedId),
        selectable: false,
        noteCode: "unsupported_credential_type",
        note: t("暂不支持导入该类型的凭据。"),
      },
    };
  }
  // 仅支持 OAuth 的内置服务商（如 google-ai-ultra / openai-codex）拒绝导入无意义的 API Key
  if (
    OAUTH_ONLY_BUILTIN_PROVIDERS.has(normalizedId) ||
    (options.builtinApiKeyIds && !options.builtinApiKeyIds.has(normalizedId))
  ) {
    return {
      item: {
        id: normalizedId,
        kind: "builtin",
        models,
        key: "none",
        exists: options.existing.has(normalizedId),
        selectable: false,
        noteCode: "oauth_only_builtin_key",
        note: t("该内置服务商不支持 API Key 认证，无法导入 API Key。"),
      },
    };
  }
  const envPolicy = policyForProvider(normalizedId, options);
  const key = resolveImportKey(raw.key, envPolicy);
  if (key.blockedSubscriptionToken) {
    return {
      item: {
        id: normalizedId,
        kind: "builtin",
        models,
        key: "none",
        exists: options.existing.has(normalizedId),
        selectable: false,
        noteCode: "oauth_blocked_subscription",
        note: t("检测到被禁用的订阅 OAuth 令牌特征，已禁止导入「{id}」。", { id: normalizedId }),
      },
    };
  }
  const exists = options.existing.has(normalizedId);
  const configOnlyOverwrite = Boolean(
    exists &&
    options.existingAuthenticatedIds?.has(normalizedId) &&
    !key.value &&
    (key.kind === "none" || key.kind === "command" || key.kind === "env"),
  );
  return {
    item: {
      id: normalizedId,
      kind: "builtin",
      models,
      key: key.kind,
      ...(key.envVars?.length ? { envVars: key.envVars } : {}),
      ...(key.allowedEnvVars?.length ? { allowedEnvVars: key.allowedEnvVars } : {}),
      ...(configOnlyOverwrite ? { configOnlyOverwrite: true } : {}),
      exists,
      selectable: true,
      ...(key.noteCode ? { noteCode: key.noteCode } : {}),
      ...(key.note ? { note: key.note } : {}),
    },
    provider: { kind: "builtin", id: normalizedId },
    ...(key.value ? { key: key.value } : {}),
    ...(key.missingEnvVars?.length ? { missingEnvVars: key.missingEnvVars } : {}),
  };
}

export interface ScanProviderImportsResult {
  candidates: ProviderImportCandidate[];
  modelsFingerprint: SourceFileFingerprint;
  authFingerprint: SourceFileFingerprint;
  sourceErrors: SourceScanError[];
}

/**
 * 扫描本机 models.json 和 auth.json，明确区分来源不存在、路径重叠、符号链接、不可信目录、权限不足、超限与损坏，
 * 并返回两份来源文件指纹以供一次性 previewId 校验。
 */
export function scanProviderImports(options: ListProviderImportsOptions): ScanProviderImportsResult {
  const emptyFingerprint: SourceFileFingerprint = { exists: false };
  if (!options.source?.trim()) {
    return {
      candidates: [],
      modelsFingerprint: emptyFingerprint,
      authFingerprint: emptyFingerprint,
      sourceErrors: [],
    };
  }

  const forbidden = [
    ...(options.forbiddenDir ? [options.forbiddenDir] : []),
    ...(options.forbiddenDirs ?? []),
  ];
  for (const dir of forbidden) {
    if (dir && pathsOverlap(options.source, dir)) {
      return {
        candidates: [],
        modelsFingerprint: emptyFingerprint,
        authFingerprint: emptyFingerprint,
        sourceErrors: [
          {
            file: "source",
            code: "overlap",
            message: "导入来源目录不能与 Hob 数据目录或引擎目录重叠。",
          },
        ],
      };
    }
  }

  // 若导入目录严格位于用户主目录下，允许主目录自身为合法符号链接（Linux/macOS 常见家目录挂载），
  // 但主目录之下的 .pi / agent / models.json / auth.json 以及其他自定义路径均严格禁止符号链接。
  const userHomeAbs = resolve(homedir());
  const sourceAbs = resolve(options.source);
  const relFromHome = relative(userHomeAbs, sourceAbs);
  const sourceTrustedBase =
    relFromHome !== "" && !relFromHome.startsWith(`..${sep}`) && relFromHome !== ".." && !relFromHome.startsWith("../")
      ? userHomeAbs
      : undefined;

  try {
    assertSafeAncestorChain(options.source, "导入来源目录", {
      checkTargetAsDir: true,
      trustedBaseDir: sourceTrustedBase,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "导入来源目录路径不安全。";
    const isLink = /符号链接/.test(msg);
    return {
      candidates: [],
      modelsFingerprint: emptyFingerprint,
      authFingerprint: emptyFingerprint,
      sourceErrors: [
        {
          file: "source",
          code: isLink ? "symlink" : "untrusted-dir",
          message: msg,
        },
      ],
    };
  }

  try {
    const st = lstatSync(options.source);
    if (st.isSymbolicLink()) {
      return {
        candidates: [],
        modelsFingerprint: emptyFingerprint,
        authFingerprint: emptyFingerprint,
        sourceErrors: [
          { file: "source", code: "symlink", message: "拒绝从符号链接目录导入配置。" },
        ],
      };
    }
    if (!st.isDirectory()) {
      return {
        candidates: [],
        modelsFingerprint: emptyFingerprint,
        authFingerprint: emptyFingerprint,
        sourceErrors: [
          { file: "source", code: "not-regular", message: "导入来源路径不是有效目录。" },
        ],
      };
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return {
        candidates: [],
        modelsFingerprint: emptyFingerprint,
        authFingerprint: emptyFingerprint,
        sourceErrors: [],
      };
    }
    return {
      candidates: [],
      modelsFingerprint: emptyFingerprint,
      authFingerprint: emptyFingerprint,
      sourceErrors: [
        {
          file: "source",
          code: code === "EACCES" || code === "EPERM" ? "permission" : "io",
          message: code === "EACCES" || code === "EPERM"
            ? "没有权限访问导入来源目录。"
            : "无法安全访问导入来源目录。",
        },
      ],
    };
  }

  const modelsRead = readSourceJsonChecked(join(options.source, "models.json"), "models.json", sourceTrustedBase);
  const authRead = readSourceJsonChecked(join(options.source, "auth.json"), "auth.json", sourceTrustedBase);
  const sourceErrors: SourceScanError[] = [];
  if (modelsRead.status === "error") sourceErrors.push(modelsRead.error);
  if (authRead.status === "error") sourceErrors.push(authRead.error);

  const modelsFingerprint = modelsRead.status === "error" ? emptyFingerprint : modelsRead.fingerprint;
  const authFingerprint = authRead.status === "error" ? emptyFingerprint : authRead.fingerprint;

  // 若任一来源文件损坏、超限或不可安全读取，绝不静默当成缺失继续产出可覆盖候选
  if (sourceErrors.length > 0) {
    return {
      candidates: [],
      modelsFingerprint,
      authFingerprint,
      sourceErrors,
    };
  }

  const modelsFile = modelsRead.status === "ok" ? modelsRead.data : undefined;
  const authFile = authRead.status === "ok" ? authRead.data : undefined;
  const out: ProviderImportCandidate[] = [];
  const seen = new Set<string>();
  const push = (candidate: ProviderImportCandidate | undefined) => {
    if (!candidate || seen.has(candidate.item.id)) return;
    seen.add(candidate.item.id);
    out.push(candidate);
  };
  const providers = modelsFile?.providers;
  if (isRecord(providers)) {
    for (const [id, raw] of Object.entries(providers)) {
      const normalizedId = id.trim().toLowerCase();
      // 若 models.json 中的 id 属于内置服务商，绝不允许覆盖内置候选：
      // auth.json 里有该内置条目时按内置处理（受 OAuth 准入约束），否则明确标为不可导入的标识冲突。
      if (options.builtinIds.has(normalizedId) && authFile && normalizedId in authFile) {
        push(builtinCandidate(normalizedId, authFile[normalizedId], options));
        continue;
      }
      push(customCandidate(id, raw, options, authFile?.[id]));
    }
  }
  if (authFile) {
    for (const [id, raw] of Object.entries(authFile)) {
      push(builtinCandidate(id, raw, options));
    }
  }
  return {
    candidates: out,
    modelsFingerprint,
    authFingerprint,
    sourceErrors,
  };
}

/**
 * 读本机的 models.json（兼容接口）和 auth.json（内置服务商或同 id 凭据），列出能导入的项。
 * - 严格分区：内置 ID 永远走 builtin 路径，禁止 models.json 同名覆盖内置服务商或套取 auth.json OAuth 身份。
 * - 拒绝来源与 Hob 引擎/数据目录重叠、拒绝符号链接与非普通文件、按句柄限量读取（256 KiB）。
 * - 预览阶段默认绝不读取宿主 process.env，仅返回引用类型与变量名。
 */
export function listProviderImports(options: ListProviderImportsOptions): ProviderImportCandidate[] {
  return scanProviderImports(options).candidates;
}
