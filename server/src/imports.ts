// 从本机已有的配置导入服务商和 Lore/Kioku 连接：只读来源文件，绝不写回、不改权限和时间戳。
// Key / Token / 请求头只在内存里传给调用方，任何接口返回值、公开 settings 与日志里都不出现明文。
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { OAuthCredential } from "@earendil-works/pi-ai";
import { t } from "../../shared/i18n.ts";
import { THINKING_LEVELS, THINKING_TEXT_MAX } from "../../shared/thinking.ts";
import type {
  ProviderApi,
  ProviderImportItem,
  ProviderImportKey,
  ProviderImportNoteCode,
  ProviderModelSetting,
  ProviderOAuthMode,
  ProviderOAuthStatus,
  ProviderSettings,
  ThinkingLevelMapSetting,
} from "../../shared/types.ts";
import {
  BLOCKED_SUBSCRIPTION_OAUTH_PROVIDERS,
  MAX_DISPLAY_EXPIRES_MS,
  OAUTH_REFRESH_THRESHOLD_MS,
  RESERVED_PROVIDER_IDS,
  checkOAuthAdmission,
  isAllowedImportEnvVar,
  isCommandConfigString,
  pathsOverlap,
  readRegularFileBounded,
  validateProviderBaseUrl,
} from "./oauth-policy.ts";
import { isValidOAuthCredential, localPiDir, readJsonObjectSafeSync } from "./shared-pi-auth.ts";
export { isValidOAuthCredential, localPiDir };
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

const MAX_BYTES = 256 * 1024;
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

/** 嵌套对象中禁止出现的敏感/命令字段名（用于清洗 compat 等嵌套结构）。 */
const FORBIDDEN_NESTED_KEY_RE =
  /(?:^|[-_])(?:headers?|authorization|auth|api[-_]?key|apikey|access[-_]?key|secret|token|password|passwd|credential|cookie|oauth|base[-_]?url)(?:$|[-_])/i;

const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_VAR_NAME_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*/;
const AUTH_HEADER_RE =
  /(?:^|[-_])(?:authorization|auth|api[-_]?key|apikey|access[-_]?key|secret[-_]?key|private[-_]?key|subscription[-_]?key|auth[-_]?key|token|secret|password|passwd|credential|cookie)(?:$|[-_])/i;

export interface OAuthStatusOptions {
  now?: number;
  /** 服务端真实刷新能力：仅当复制模式下内置/受控适配器有 refresh 且凭据具备 refresh token 时为 true。 */
  canRefresh?: boolean;
  /** 接入方式：shared = 引用本机 pi auth.json（不复制、不刷新）；copy = 复制在 Hob 独立目录。 */
  mode?: ProviderOAuthMode;
  /** 共享引用模式下的本机 auth.json 路径（仅提示展示用，不含明文）。 */
  sourcePath?: string;
}

/**
 * 从 OAuth 凭据提取可安全返回给界面的状态（绝不包含 access/refresh 等敏感字段）。
 * - 共享引用模式（mode="shared"）：Hob 不主动刷新令牌，但直接透传直到 expires <= now（不提前 5 分钟阻断）。
 * - 复制模式（mode="copy"）：对不可自动刷新的凭据，对齐 pi-ai 的 5 分钟刷新阈值计算最早不可用时间与过期状态。
 */
export function oauthStatusFromCredential(
  credential: Pick<OAuthCredential, "expires"> & { refresh?: string },
  nowOrOptions: number | OAuthStatusOptions = Date.now(),
): ProviderOAuthStatus {
  const opts: OAuthStatusOptions =
    typeof nowOrOptions === "number" ? { now: nowOrOptions } : nowOrOptions;
  const now = opts.now ?? Date.now();
  const mode: ProviderOAuthMode | undefined = opts.mode;
  const expires = credential.expires;
  const hasFiniteExpiry = Number.isFinite(expires) && expires > 0 && expires < MAX_DISPLAY_EXPIRES_MS;
  const expiresAt = hasFiniteExpiry ? new Date(expires).toISOString() : undefined;
  const sharedMeta =
    mode === "shared"
      ? { source: "shared" as const, ...(opts.sourcePath ? { sourcePath: opts.sourcePath } : {}) }
      : mode === "copy"
        ? { source: "copy" as const }
        : {};

  if (!hasFiniteExpiry) {
    return {
      loggedIn: true,
      ...sharedMeta,
      expired: false,
      canRefresh: false,
    };
  }
  if (mode === "shared") {
    const expired = expires <= now;
    return {
      loggedIn: true,
      ...sharedMeta,
      expiresAt,
      usableUntil: expiresAt,
      expired,
      canRefresh: false,
      ...(expired ? { errorCode: "shared_expired" as const } : {}),
    };
  }
  const hasRefreshToken = typeof credential.refresh === "string" && credential.refresh.trim() !== "";
  const canRefresh = hasFiniteExpiry && Boolean(opts.canRefresh && hasRefreshToken);
  if (canRefresh) {
    return {
      loggedIn: true,
      ...sharedMeta,
      expiresAt,
      usableUntil: expiresAt,
      expired: expires <= now,
      canRefresh: true,
    };
  }
  // 复制模式下的不可刷新凭据：pi-ai 在剩余 ≤ 5 分钟时即强制触发 refresh 并失败，因此最早不可用时间是 expires - 5 分钟
  const earliestUnusable = Math.max(0, expires - OAUTH_REFRESH_THRESHOLD_MS);
  const usableUntil = new Date(earliestUnusable).toISOString();
  const expired = now >= earliestUnusable;
  return {
    loggedIn: true,
    ...sharedMeta,
    expiresAt,
    usableUntil,
    expired,
    canRefresh: false,
    ...(expired ? { errorCode: "expired_no_refresh" as const } : {}),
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

/** 按 pi 引擎同款词法规则拆解配置值（不执行命令，也不在此处读取宿主 process.env）。 */
function parseConfigTemplate(raw: string): ParsedConfigTemplate {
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
      if (end >= 0) {
        const name = raw.slice(dollar + 2, end);
        if (ENV_VAR_NAME_RE.test(name)) {
          parts.push({ type: "env", name });
          if (!envVars.includes(name)) envVars.push(name);
          i = end + 1;
          continue;
        }
      }
    } else if (next !== undefined) {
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
  | { kind: "env-unconsented"; envVars: string[]; allowedEnvVars: string[]; disallowedEnvVars: string[] }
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
  const disallowedEnvVars = parsed.envVars.filter((name) => !isAllowedImportEnvVar(name, policy?.extraAllowedEnvVars));
  const consented = policy?.consentedEnvVars;
  if (
    !policy?.env ||
    !consented ||
    disallowedEnvVars.length > 0 ||
    parsed.envVars.some((name) => !consented.has(name))
  ) {
    return {
      kind: "env-unconsented",
      envVars: parsed.envVars,
      allowedEnvVars,
      disallowedEnvVars,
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
  /** 检测到命令型请求头 */
  hasCommandHeader: boolean;
  /** 导入时的本地化提示 */
  notes: string[];
}

/**
 * 校验并提取请求头：
 * - 所有请求头值默认按秘密存储（plain 永远不落 settings.json）；
 * - 统一禁止 `!command` 命令型请求头；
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
  if (!isRecord(raw)) return { envVars: [], allowedEnvVars: [], hasCommandHeader: false, notes: [] };
  const secret: Record<string, string> = {};
  const envVars: string[] = [];
  const allowedEnvVars: string[] = [];
  const notes: string[] = [];
  let hasCommandHeader = false;
  const addUnique = (list: string[], items: string[]) => {
    for (const item of items) if (!list.includes(item)) list.push(item);
  };
  for (const [key, value] of Object.entries(raw)) {
    const headerName = key.trim();
    if (!headerName || typeof value !== "string") continue;
    if (isCommandConfigString(value)) {
      hasCommandHeader = true;
      notes.push(t("请求头 {name} 需通过命令获取，已禁止自动执行并跳过导入。", { name: headerName }));
      continue;
    }
    if (options.literalOnly) {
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
      notes.push(t("请求头 {name} 需通过命令获取，已禁止自动执行并跳过导入。", { name: headerName }));
      continue;
    }
    if (evaluated.kind === "env-unconsented") {
      addUnique(envVars, evaluated.envVars);
      addUnique(allowedEnvVars, evaluated.allowedEnvVars);
      if (evaluated.disallowedEnvVars.length) {
        notes.push(
          t("请求头 {name} 引用了不在白名单内的环境变量 {vars}，已跳过自动读取。", {
            name: headerName,
            vars: evaluated.disallowedEnvVars.join("、"),
          }),
        );
      } else {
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
      notes.push(
        t("请求头 {name} 引用的环境变量 {vars} 未设置，已跳过自动导入。", {
          name: headerName,
          vars: evaluated.missing.join("、"),
        }),
      );
      continue;
    }
    if (evaluated.kind === "literal" || evaluated.kind === "env-resolved") {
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
    hasCommandHeader,
    notes,
  };
}

/** 递归清洗公开配置中的嵌套对象（如 compat），剥离任何敏感键或命令型字符串值。 */
export function sanitizePublicNestedValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return undefined;
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return typeof value === "number" && !Number.isFinite(value) ? undefined : value;
  }
  if (typeof value === "string") {
    if (isCommandConfigString(value)) return undefined;
    return value;
  }
  if (Array.isArray(value)) {
    const out = value
      .map((item) => sanitizePublicNestedValue(item, depth + 1))
      .filter((item) => item !== undefined);
    return out;
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_NESTED_KEY_RE.test(k)) continue;
      const clean = sanitizePublicNestedValue(v, depth + 1);
      if (clean !== undefined) out[k] = clean;
    }
    return Object.keys(out).length ? out : undefined;
  }
  return undefined;
}

/** 按公开字段白名单构造服务商级 extra（绝不包含 headers / apiKey / oauth / 未知字段）。 */
export function sanitizeProviderPublicExtra(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, unknown> = {};
  if (typeof raw.authHeader === "boolean") {
    out.authHeader = raw.authHeader;
  }
  if (isRecord(raw.compat)) {
    const compat = sanitizePublicNestedValue(raw.compat);
    if (compat !== undefined) out.compat = compat;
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
    const compat = sanitizePublicNestedValue(raw.compat);
    if (compat !== undefined) out.compat = compat;
  }
  if (isRecord(raw.cost)) {
    const cost: Record<string, number> = {};
    for (const field of ["input", "output", "cacheRead", "cacheWrite", "imageOutput"] as const) {
      const n = Number(raw.cost[field]);
      if (Number.isFinite(n) && n >= 0) cost[field] = n;
    }
    if (Object.keys(cost).length) out.cost = cost;
  }
  for (const key of ["inputLimits", "promptCache", "samplingParams", "samplingParamsByThinkingLevel"] as const) {
    if (isRecord(raw[key])) {
      const clean = sanitizePublicNestedValue(raw[key]);
      if (clean !== undefined) out[key] = clean;
    }
  }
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

function readJsonSafe(path: string): Record<string, unknown> | undefined {
  const result = readRegularFileBounded(path, MAX_BYTES);
  if (result.status !== "ok") return undefined;
  try {
    const parsed: unknown = JSON.parse(result.content.replace(/^\uFEFF/, ""));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export interface ImportKey {
  kind: ProviderImportKey;
  /** 字面值或经白名单+逐项同意后解析的环境变量值；命令和未同意环境变量永不返回明文值 */
  value?: string;
  envVars?: string[];
  allowedEnvVars?: string[];
  noteCode?: ProviderImportNoteCode;
  note?: string;
}

/**
 * 解析本机配置里的 Key：
 * - `!command`：禁止执行，返回 kind="command"；
 * - `$ENV` / `${ENV}`：预览默认绝不读取宿主 `process.env`，仅返回引用类型与变量名；
 *   只有显式传入 `policy.consentedEnvVars` 且变量在独立白名单内时才在提交阶段取值；
 * - 字面值：直接返回。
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
    return { kind: "literal", value: evaluated.value.trim() };
  }
  if (evaluated.kind === "env-resolved") {
    return {
      kind: "env",
      value: evaluated.value.trim(),
      envVars: evaluated.envVars,
      allowedEnvVars: evaluated.allowedEnvVars,
    };
  }
  if (evaluated.kind === "env-unconsented") {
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
    kind: "none",
    envVars: evaluated.envVars,
    allowedEnvVars: evaluated.allowedEnvVars,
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
  crossOriginBaseUrl?: boolean;
  notes: string[];
}

function mapModel(
  raw: unknown,
  providerOrigin: string,
  envPolicy?: EnvResolutionPolicy,
): MappedModelResult | undefined {
  if (!isRecord(raw)) return undefined;
  const id = text(raw.id);
  if (!id) return undefined;
  const notes: string[] = [];
  const envVars: string[] = [];
  const allowedEnvVars: string[] = [];
  let secretHeaders: Record<string, string> | undefined;
  let crossOriginBaseUrl = false;

  // 模型级 baseUrl 不能覆盖或跳出服务商的规范化目标源
  const rawModelBaseUrl = text(raw.baseUrl);
  if (rawModelBaseUrl) {
    try {
      const checked = validateProviderBaseUrl(rawModelBaseUrl);
      if (!providerOrigin || checked.origin !== providerOrigin) {
        crossOriginBaseUrl = true;
      }
    } catch {
      crossOriginBaseUrl = true;
    }
  }

  // 模型级 apiKey 绝不能落入公开配置
  if (typeof raw.apiKey === "string" && raw.apiKey.trim()) {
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
    ...(crossOriginBaseUrl ? { crossOriginBaseUrl: true } : {}),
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
  /** 复制模式下要写进引擎 auth.json（0600）的 OAuth 凭据；纯自定义会清空无用 refresh token；共享引用模式不携带凭据 */
  oauth?: OAuthCredential;
  /** 共享引用本机 pi auth.json（不复制凭据到 Hob 数据目录） */
  sharedOAuth?: boolean;
  /** 要写进 secrets.json 的服务商级请求头（所有请求头默认按秘密存储） */
  secretHeaders?: Record<string, string>;
  /** 要写进 secrets.json 的模型级请求头（按模型 id 分组） */
  secretModelHeaders?: Record<string, Record<string, string>>;
  /** 导入那一刻从本机复制的思考档，键是模型 ref（之后只看 Hob 设置） */
  thinking?: Record<string, ThinkingLevelMapSetting>;
}

export interface ListProviderImportsOptions {
  /** 本机引擎目录（HOB_LOCAL_PI_DIR） */
  source: string;
  /** 禁止与来源重叠的 Hob 自有引擎目录 */
  forbiddenDir?: string;
  /** 已经配置过的服务商 id（界面上标「将覆盖」） */
  existing: Set<string>;
  /** 引擎自带的服务商 id（严格分区：不可被自定义 models.json 同名覆盖） */
  builtinIds: ReadonlySet<string>;
  /** 插件或系统保留的服务商 id（严格分区：不可被自定义 models.json 同名覆盖） */
  pluginIds?: ReadonlySet<string>;
  /** 引擎里支持 OAuth 鉴权的内置服务商 id */
  builtinOAuthIds?: ReadonlySet<string>;
  /** 引擎里标记为 isSubscription=true 的内置 OAuth 服务商 id */
  builtinSubscriptionOAuthIds?: ReadonlySet<string>;
  /** 显式开放白名单内的订阅 OAuth 服务商（仅复制模式使用，默认空集；google-ai-ultra 与 anthropic 复制模式永远阻断） */
  allowedSubscriptionOAuth?: ReadonlySet<string>;
  /** OAuth 接入模式：shared = 引用本机 pi auth.json（默认，不复制）；copy = 复制到 Hob 独立目录（受 OAuth 准入策略限制） */
  oauthMode?: ProviderOAuthMode;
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

type OAuthEvaluation =
  | { kind: "invalid"; noteCode: ProviderImportNoteCode; note: string }
  | { kind: "expired-no-refresh"; oauth: ProviderOAuthStatus; noteCode: ProviderImportNoteCode; note: string }
  | {
      kind: "valid";
      oauth: ProviderOAuthStatus;
      credential?: OAuthCredential;
      shared: boolean;
      noteCode: ProviderImportNoteCode;
      note: string;
    };

/** 按接入模式、真实刷新能力与 5 分钟刷新阈值统一口径校验 pi auth.json 中的 OAuth 凭据。 */
function evaluateOAuthCredential(
  raw: Record<string, unknown>,
  now: number,
  options: { canRefresh: boolean; mode: ProviderOAuthMode; sourcePath?: string },
): OAuthEvaluation {
  if (!isValidOAuthCredential(raw)) {
    return {
      kind: "invalid",
      noteCode: "oauth_invalid",
      note: t("OAuth 凭据缺少必要字段，无法导入。"),
    };
  }
  if (options.mode === "shared") {
    const oauth = oauthStatusFromCredential(raw, {
      now,
      mode: "shared",
      sourcePath: options.sourcePath,
    });
    if (oauth.expired) {
      return {
        kind: "valid",
        oauth,
        shared: true,
        noteCode: "oauth_shared_expired",
        note: t("访问令牌已过期；引用本机 pi 登录（不复制凭据），待本机 pi 刷新后自动生效（无需重新导入）。"),
      };
    }
    return {
      kind: "valid",
      oauth,
      shared: true,
      noteCode: "oauth_shared",
      note: t("引用本机 pi 登录（不复制凭据），令牌刷新由本机 pi 统一完成并自动同步。"),
    };
  }

  const hasFiniteExpiry = Number.isFinite(raw.expires) && raw.expires > 0 && raw.expires < MAX_DISPLAY_EXPIRES_MS;
  const hasRefreshToken = raw.refresh.trim() !== "";
  const effectiveCanRefresh = hasFiniteExpiry && options.canRefresh && hasRefreshToken;
  const oauth = oauthStatusFromCredential(raw, { now, canRefresh: effectiveCanRefresh });

  if (!effectiveCanRefresh && oauth.expired) {
    return {
      kind: "expired-no-refresh",
      oauth,
      noteCode: "oauth_expired_no_refresh",
      note: options.canRefresh
        ? t("OAuth 凭据已过期且缺少刷新令牌，请先在本机 pi 重新登录。")
        : t("该 OAuth 凭据不支持在 Hob 内自动刷新，且已过期或距离过期不足 5 分钟，无法导入。请先在本机 pi 重新登录。"),
    };
  }

  const credential = structuredClone(raw);
  // 不可刷新凭据（尤其是纯自定义 OAuth）不保留无用的 refresh token
  if (!effectiveCanRefresh && hasFiniteExpiry) {
    credential.refresh = "";
  }

  if (!hasFiniteExpiry) {
    return {
      kind: "valid",
      oauth,
      credential,
      shared: false,
      noteCode: "oauth_static_copy",
      note: t("凭据将复制到 Hob 独立目录（0600），来源文件只读。"),
    };
  }
  if (!effectiveCanRefresh) {
    return {
      kind: "valid",
      oauth,
      credential,
      shared: false,
      noteCode: "oauth_custom_no_refresh",
      note: t("凭据将复制到 Hob 独立目录（0600）。该自定义 OAuth 无法在 Hob 内自动刷新，将在到期前 5 分钟失效，届时请先在本机 pi 重新登录后重新导入。"),
    };
  }
  if (oauth.expired) {
    return {
      kind: "valid",
      oauth,
      credential,
      shared: false,
      noteCode: "oauth_expired_rotation",
      note: t("访问令牌已过期，使用时将自动刷新；若刷新失败请先在本机 pi 重新登录后重新导入。凭据将复制到 Hob 独立目录（0600），与本机 pi 同时使用同一登录时一方刷新可能导致另一方失效。"),
    };
  }
  return {
    kind: "valid",
    oauth,
    credential,
    shared: false,
    noteCode: "oauth_rotation",
    note: t("凭据将复制到 Hob 独立目录（0600）。与本机 pi 同时使用同一登录时，一方刷新令牌可能导致另一方失效，建议避免并发使用；如失效请先在本机 pi 重新登录后重新导入。"),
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
    extraAllowedEnvVars: options.extraAllowedEnvVars,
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
  const pluginIds = options.pluginIds;
  if (
    options.builtinIds.has(normalizedId) ||
    BLOCKED_SUBSCRIPTION_OAUTH_PROVIDERS.has(normalizedId)
  ) {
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
  if (RESERVED_PROVIDER_IDS.has(normalizedId) || pluginIds?.has(normalizedId)) {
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
  let baseUrlError: string | undefined;
  if (rawBaseUrl) {
    try {
      const checked = validateProviderBaseUrl(rawBaseUrl);
      baseUrl = checked.baseUrl;
      targetOrigin = checked.origin;
    } catch (error) {
      baseUrlError = error instanceof Error ? error.message : t("服务地址无效。");
    }
  }

  const mapped = Array.isArray(raw.models)
    ? raw.models.map((entry) => mapModel(entry, targetOrigin, envPolicy)).filter((entry) => entry !== undefined)
    : [];
  const models = mapped.map((entry) => entry.model);
  const hasCrossOriginModelUrl = mapped.some((entry) => entry.crossOriginBaseUrl);
  const api = (text(raw.api) ||
    (models.length > 0 && models.every((model) => text(model.extra?.api)) ? text(models[0]!.extra?.api) : "")) as ProviderApi;
  const hasApi = api !== "" && !isCommandConfigString(api);
  const thinking: Record<string, ThinkingLevelMapSetting> = {};
  const secretModelHeaders: Record<string, Record<string, string>> = {};
  const headerNotes: string[] = [];
  const allEnvVars: string[] = [];
  const allAllowedEnvVars: string[] = [];
  const addUnique = (target: string[], items: string[] | undefined) => {
    for (const item of items ?? []) if (!target.includes(item)) target.push(item);
  };
  for (const entry of mapped) {
    if (entry.thinking) thinking[`${id}/${entry.model.id}`] = entry.thinking;
    if (entry.secretHeaders) secretModelHeaders[entry.model.id] = entry.secretHeaders;
    headerNotes.push(...entry.notes);
    addUnique(allEnvVars, entry.envVars);
    addUnique(allAllowedEnvVars, entry.allowedEnvVars);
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
    addUnique(allEnvVars, split.envVars);
    addUnique(allAllowedEnvVars, split.allowedEnvVars);
  }
  const extra = sanitizeProviderPublicExtra(raw);

  const modelKey = resolveImportKey(raw.apiKey, envPolicy);
  addUnique(allEnvVars, modelKey.envVars);
  addUnique(allAllowedEnvVars, modelKey.allowedEnvVars);

  const baseUsable = SLUG.test(id) && hasApi && baseUrl !== "" && !baseUrlError && !hasCrossOriginModelUrl && models.length > 0;
  const oauthMode: ProviderOAuthMode = options.oauthMode === "copy" ? "copy" : "shared";
  let key: ImportKey = modelKey;
  let oauthStatus: ProviderOAuthStatus | undefined;
  let oauthCredential: OAuthCredential | undefined;
  let sharedOAuth = false;
  let authBlockNote: string | undefined;
  let authBlockCode: ProviderImportNoteCode | undefined;

  // models.json 已有可用 apiKey（或明确 env 引用）时以它为准；缺失/解析为空或为命令时，尝试合并 auth.json 同 id 凭据
  if ((modelKey.kind === "none" || modelKey.kind === "command") && isRecord(authRaw)) {
    const credentialType = text(authRaw.type);
    if (credentialType === "oauth") {
      const admission = checkOAuthAdmission(normalizedId, {
        kind: "custom",
        mode: oauthMode,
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
            ? t("依据服务商合规与客户端授权边界，已禁止复制导入「{id}」的 OAuth 凭据。", { id })
            : t("订阅类 OAuth「{id}」默认关闭复制导入。", { id });
      } else {
        // 纯自定义服务商在 Hob 内没有刷新端点，canRefresh 必须为 false；共享模式直接引用本机 pi auth.json
        const evaluated = evaluateOAuthCredential(authRaw, options.now?.() ?? Date.now(), {
          canRefresh: false,
          mode: oauthMode,
          sourcePath: join(options.source, "auth.json"),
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
          sharedOAuth = evaluated.shared;
        }
      }
    } else if (credentialType === "api_key") {
      const authKey = resolveImportKey(authRaw.key, envPolicy);
      addUnique(allEnvVars, authKey.envVars);
      addUnique(allAllowedEnvVars, authKey.allowedEnvVars);
      if (authKey.value || authKey.kind === "env") {
        key = authKey;
      } else if (modelKey.kind === "none" && !modelKey.note) {
        key = authKey;
      }
    }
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
    models: models.length,
    key: key.kind,
    ...(allEnvVars.length ? { envVars: allEnvVars } : {}),
    ...(allAllowedEnvVars.length ? { allowedEnvVars: allAllowedEnvVars } : {}),
    ...(oauthStatus ? { oauth: oauthStatus } : {}),
    ...(key.kind === "oauth" ? { oauthMode } : {}),
    exists: options.existing.has(id),
    selectable: usable,
    ...(noteCode ? { noteCode } : {}),
    ...(note ? { note } : {}),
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
    ...(sharedOAuth ? { authSource: "local-pi" as const } : {}),
  };
  return {
    item,
    provider,
    ...(key.value ? { key: key.value } : {}),
    ...(oauthCredential ? { oauth: oauthCredential } : {}),
    ...(sharedOAuth ? { sharedOAuth: true } : {}),
    ...(secretHeaders ? { secretHeaders } : {}),
    ...(Object.keys(secretModelHeaders).length ? { secretModelHeaders } : {}),
    ...(Object.keys(thinking).length ? { thinking } : {}),
  };
}

function builtinCandidate(
  id: string,
  raw: unknown,
  options: ListProviderImportsOptions,
): ProviderImportCandidate | undefined {
  if (!options.builtinIds.has(id) || !isRecord(raw)) return undefined;
  const models = options.builtinModelCount?.(id) ?? 0;
  const credentialType = text(raw.type);
  const oauthMode: ProviderOAuthMode = options.oauthMode === "copy" ? "copy" : "shared";
  if (credentialType === "oauth") {
    const admission = checkOAuthAdmission(id, {
      kind: "builtin",
      mode: oauthMode,
      isSubscriptionBuiltin: options.builtinSubscriptionOAuthIds?.has(id),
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
          ? t("依据服务商合规与客户端授权边界，复制模式禁止导入「{id}」的订阅 OAuth 凭据；请改用「引用本机 pi 登录（不复制）」。", { id })
          : t("订阅类 OAuth「{id}」在复制模式下默认关闭（尚未纳入白名单）；请改用「引用本机 pi 登录（不复制）」。", { id });
      return {
        item: {
          id,
          kind: "builtin",
          models,
          key: "oauth",
          oauthMode,
          exists: options.existing.has(id),
          selectable: false,
          noteCode,
          note,
        },
      };
    }
    if (options.builtinOAuthIds && !options.builtinOAuthIds.has(id)) {
      return {
        item: {
          id,
          kind: "builtin",
          models,
          key: "none",
          exists: options.existing.has(id),
          selectable: false,
          noteCode: "oauth_unsupported_builtin",
          note: t("该内置服务商不支持 OAuth 登录凭据。"),
        },
      };
    }
    const evaluated = evaluateOAuthCredential(raw, options.now?.() ?? Date.now(), {
      canRefresh: oauthMode === "copy",
      mode: oauthMode,
      sourcePath: join(options.source, "auth.json"),
    });
    if (evaluated.kind === "invalid") {
      return {
        item: {
          id,
          kind: "builtin",
          models,
          key: "none",
          exists: options.existing.has(id),
          selectable: false,
          noteCode: evaluated.noteCode,
          note: evaluated.note,
        },
      };
    }
    if (evaluated.kind === "expired-no-refresh") {
      return {
        item: {
          id,
          kind: "builtin",
          models,
          key: "oauth",
          oauthMode,
          oauth: evaluated.oauth,
          exists: options.existing.has(id),
          selectable: false,
          noteCode: evaluated.noteCode,
          note: evaluated.note,
        },
      };
    }
    return {
      item: {
        id,
        kind: "builtin",
        models,
        key: "oauth",
        oauthMode,
        oauth: evaluated.oauth,
        exists: options.existing.has(id),
        selectable: true,
        noteCode: evaluated.noteCode,
        note: evaluated.note,
      },
      provider: {
        kind: "builtin",
        id,
        ...(evaluated.shared ? { authSource: "local-pi" as const } : {}),
      },
      ...(evaluated.credential ? { oauth: evaluated.credential } : {}),
      ...(evaluated.shared ? { sharedOAuth: true } : {}),
    };
  }
  if (credentialType !== "api_key") {
    return {
      item: {
        id,
        kind: "builtin",
        models,
        key: "none",
        exists: options.existing.has(id),
        selectable: false,
        noteCode: "unsupported_credential_type",
        note: t("暂不支持导入该类型的凭据。"),
      },
    };
  }
  const envPolicy = policyForProvider(id, options);
  const key = resolveImportKey(raw.key, envPolicy);
  return {
    item: {
      id,
      kind: "builtin",
      models,
      key: key.kind,
      ...(key.envVars?.length ? { envVars: key.envVars } : {}),
      ...(key.allowedEnvVars?.length ? { allowedEnvVars: key.allowedEnvVars } : {}),
      exists: options.existing.has(id),
      selectable: true,
      ...(key.noteCode ? { noteCode: key.noteCode } : {}),
      ...(key.note ? { note: key.note } : {}),
    },
    provider: { kind: "builtin", id },
    ...(key.value ? { key: key.value } : {}),
  };
}

/**
 * 读本机的 models.json（兼容接口）和 auth.json（内置服务商或同 id 凭据），列出能导入的项。
 * - 严格分区：内置 ID 永远走 builtin 路径，禁止 models.json 同名覆盖内置服务商或套取 auth.json OAuth 身份。
 * - 拒绝来源与 Hob 引擎目录重叠、拒绝符号链接与非普通文件、按句柄限量读取（256 KiB）。
 * - 预览阶段默认绝不读取宿主 process.env，仅返回引用类型与变量名。
 */
export function listProviderImports(options: ListProviderImportsOptions): ProviderImportCandidate[] {
  if (!options.source?.trim()) return [];
  if (options.forbiddenDir && pathsOverlap(options.source, options.forbiddenDir)) {
    return [];
  }
  try {
    const st = lstatSync(options.source);
    if (st.isSymbolicLink() || !st.isDirectory()) return [];
  } catch {
    return [];
  }

  const modelsFile = readJsonSafe(join(options.source, "models.json"));
  const authFile = readJsonObjectSafeSync(join(options.source, "auth.json"), {
    forbiddenDir: options.forbiddenDir,
  });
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
  return out;
}
