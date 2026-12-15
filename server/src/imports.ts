// 从本机已有的配置导入服务商和 Lore 连接：只读来源文件，绝不写回、不改权限和时间戳。
// Key / Token 只在内存里传给调用方，任何接口返回值和日志里都不出现明文。
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { OAuthCredential } from "@earendil-works/pi-ai";
import { THINKING_LEVELS, THINKING_TEXT_MAX } from "../../shared/thinking.ts";
import type {
  ProviderApi,
  ProviderImportItem,
  ProviderImportKey,
  ProviderModelSetting,
  ProviderOAuthStatus,
  ProviderSettings,
  ThinkingLevelMapSetting,
} from "../../shared/types.ts";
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
/** 整个值就是一个环境变量引用的写法（和引擎的解析规则一致：`$NAME` / `${NAME}`）。 */
const SINGLE_ENV_REF = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/;
/** 服务商里由 Hob 自己管的字段，其余（compat、headers、authHeader…）原样透传给引擎。 */
const PROVIDER_OWNED_KEYS = new Set(["name", "baseUrl", "api", "apiKey", "models"]);
/** 模型里由 Hob 自己映射的字段，其余进模型的 extra；thinkingLevelMap 进 Hob 的自定义思考档。 */
const MODEL_OWNED_KEYS = new Set(["id", "name", "input", "reasoning", "contextWindow", "maxTokens", "thinkingLevelMap"]);

const COMMAND_KEY_NOTE = "Key 需通过命令获取，请导入后手动填写。";
const OAUTH_ROTATION_NOTE =
  "凭据将复制到 Hob 独立目录（0600）。与本机 pi 同时使用同一登录时，一方刷新令牌可能导致另一方失效，建议避免并发使用；如失效请先在本机 pi 重新登录后重新导入。";
const OAUTH_EXPIRED_ROTATION_NOTE =
  "访问令牌已过期，使用时将自动刷新；若刷新失败请先在本机 pi 重新登录后重新导入。凭据将复制到 Hob 独立目录（0600），与本机 pi 同时使用同一登录时一方刷新可能导致另一方失效。";
const OAUTH_STATIC_COPY_NOTE = "凭据将复制到 Hob 独立目录（0600），来源文件只读。";
/** 超过公元 3000 年的 expires 视为无固定过期时间（如 OpenRouter 的 MAX_SAFE_INTEGER）。 */
const MAX_DISPLAY_EXPIRES_MS = Date.UTC(3000, 0, 1);

/** 校验一个原始对象是否是合法的 pi OAuth 凭据条目。 */
export function isValidOAuthCredential(raw: unknown): raw is OAuthCredential {
  return (
    isRecord(raw) &&
    raw.type === "oauth" &&
    typeof raw.access === "string" &&
    raw.access.trim() !== "" &&
    typeof raw.refresh === "string" &&
    typeof raw.expires === "number" &&
    Number.isFinite(raw.expires)
  );
}

/** 从 OAuth 凭据提取可安全返回给界面的状态（绝不包含 access/refresh 等敏感字段）。 */
export function oauthStatusFromCredential(
  credential: Pick<OAuthCredential, "expires">,
  now = Date.now(),
): ProviderOAuthStatus {
  const expires = credential.expires;
  const expiresAt =
    Number.isFinite(expires) && expires > 0 && expires < MAX_DISPLAY_EXPIRES_MS
      ? new Date(expires).toISOString()
      : undefined;
  return {
    loggedIn: true,
    ...(expiresAt ? { expiresAt } : {}),
    expired: expires <= now,
  };
}
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_VAR_NAME_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*/;
const AUTH_HEADER_RE =
  /(?:^|[-_])(?:authorization|auth|api[-_]?key|apikey|access[-_]?key|secret[-_]?key|private[-_]?key|subscription[-_]?key|auth[-_]?key|token|secret|password|passwd|credential|cookie)(?:$|[-_])/i;

/** 判定一个请求头名是否属于鉴权/凭据类（大小写不敏感）。这类头绝不明文进 settings.json，只进 secrets.json。 */
export function isAuthHeaderName(name: string): boolean {
  const trimmed = name.trim();
  return trimmed !== "" && AUTH_HEADER_RE.test(trimmed);
}

type ResolvedTemplate =
  | { kind: "resolved"; value: string }
  | { kind: "command" }
  | { kind: "missing-env"; missing: string[] };

/** 按 pi 引擎同款规则解析头值里的 `$ENV` / `${ENV}`（不执行 `!command`）。 */
function resolveHeaderValue(raw: string, env: NodeJS.ProcessEnv): ResolvedTemplate {
  if (raw.trim().startsWith("!")) return { kind: "command" };
  let out = "";
  const missing: string[] = [];
  let i = 0;
  while (i < raw.length) {
    const dollar = raw.indexOf("$", i);
    if (dollar < 0) {
      out += raw.slice(i);
      break;
    }
    out += raw.slice(i, dollar);
    const next = raw[dollar + 1];
    if (next === "$" || next === "!") {
      out += next;
      i = dollar + 2;
      continue;
    }
    if (next === "{") {
      const end = raw.indexOf("}", dollar + 2);
      if (end >= 0) {
        const name = raw.slice(dollar + 2, end);
        if (ENV_VAR_NAME_RE.test(name)) {
          const val = env[name];
          if (val !== undefined && val !== "") out += val;
          else if (!missing.includes(name)) missing.push(name);
          i = end + 1;
          continue;
        }
      }
    } else if (next !== undefined) {
      const match = ENV_VAR_NAME_PREFIX_RE.exec(raw.slice(dollar + 1));
      if (match) {
        const name = match[0];
        const val = env[name];
        if (val !== undefined && val !== "") out += val;
        else if (!missing.includes(name)) missing.push(name);
        i = dollar + 1 + name.length;
        continue;
      }
    }
    out += "$";
    i = dollar + 1;
  }
  if (missing.length) return { kind: "missing-env", missing };
  return { kind: "resolved", value: out };
}

export interface SplitHeadersResult {
  /** 非鉴权请求头：原样保留，写进 settings.json */
  plain?: Record<string, string>;
  /** 鉴权类请求头：只进 secrets.json，绝不明文进 settings.json */
  secret?: Record<string, string>;
  /** 导入时的提示（如命令头不执行、环境变量未设置） */
  notes: string[];
}

/** 把 headers 拆成「可明文进 settings 的普通头」与「必须进 secrets 的鉴权头」。 */
export function splitAuthHeaders(
  raw: unknown,
  options: { resolveEnv?: NodeJS.ProcessEnv } = {},
): SplitHeadersResult {
  if (!isRecord(raw)) return { notes: [] };
  const plain: Record<string, string> = {};
  const secret: Record<string, string> = {};
  const notes: string[] = [];
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") continue;
    if (!isAuthHeaderName(key)) {
      plain[key] = value;
      continue;
    }
    if (options.resolveEnv) {
      const resolved = resolveHeaderValue(value, options.resolveEnv);
      if (resolved.kind === "command") {
        notes.push(`请求头 ${key} 需通过命令获取，已跳过自动导入。`);
        continue;
      }
      if (resolved.kind === "missing-env") {
        notes.push(`请求头 ${key} 引用的环境变量 ${resolved.missing.join("、")} 未设置，已跳过自动导入。`);
        continue;
      }
      if (resolved.value.trim()) secret[key] = resolved.value;
    } else if (value.trim()) {
      secret[key] = value;
    }
  }
  return {
    ...(Object.keys(plain).length ? { plain } : {}),
    ...(Object.keys(secret).length ? { secret } : {}),
    notes,
  };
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

function readJson(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const raw = readFileSync(path, "utf8");
    if (Buffer.byteLength(raw, "utf8") > MAX_BYTES) return undefined;
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** 本机原有的引擎目录（启动时记下的原值，没启动过就用默认位置）。 */
export function localPiDir(env: NodeJS.ProcessEnv = process.env): string {
  return text(env.HOB_LOCAL_PI_DIR) || join(homedir(), ".pi", "agent");
}

export interface ImportKey {
  kind: ProviderImportKey;
  /** 字面值或环境变量的值；命令不执行，所以没有 */
  value?: string;
  note?: string;
}

/** 把本机配置里的 Key 解析成能直接用的样子：字面值直接用，环境变量取值，命令不执行。 */
export function resolveImportKey(raw: unknown, env: NodeJS.ProcessEnv = process.env): ImportKey {
  const value = text(raw);
  if (!value) return { kind: "none" };
  if (value.startsWith("!")) return { kind: "command", note: COMMAND_KEY_NOTE };
  const reference = SINGLE_ENV_REF.exec(value);
  if (reference) {
    const name = reference[1]!;
    const resolved = text(env[name]);
    if (resolved) return { kind: "env", value: resolved };
    return { kind: "none", note: `Key 引用的环境变量 ${name} 未设置，请导入后手动填写。` };
  }
  return { kind: "literal", value };
}

/**
 * 本机那份 thinkingLevelMap 在导入那一刻原样复制进 Hob 的自定义档位：
 * 写明的字符串和 null 都带上（null = 这一档不要），没写的键不补。
 * 没写的档之后按 Hob 的默认规则算（默认范围里引擎默认不开的 xhigh / max 会自动开），
 * 不再拿档名去补齐——写了字符串的档引擎会原样发出去，那不是每个协议都收的值。
 * 返回 undefined 表示本机没写思考档（用默认规则）。
 */
function importThinking(raw: unknown): ThinkingLevelMapSetting | undefined {
  if (!isRecord(raw)) return undefined;
  const map: ThinkingLevelMapSetting = {};
  for (const level of THINKING_LEVELS) {
    if (!(level in raw)) continue;
    const value = raw[level];
    if (value === null) {
      // 关闭这一档不能删（Hob 的规矩），本机写 null 就当没改
      if (level !== "off") map[level] = null;
      continue;
    }
    const text = typeof value === "string" ? value.trim() : "";
    // 读不懂的值当没写，不因此把这一档删掉
    if (!text || text.length > THINKING_TEXT_MAX) continue;
    map[level] = text;
  }
  return Object.keys(map).length ? map : undefined;
}

function mapModel(
  raw: unknown,
  env: NodeJS.ProcessEnv,
): { model: ProviderModelSetting; thinking?: ThinkingLevelMapSetting; secretHeaders?: Record<string, string>; notes: string[] } | undefined {
  if (!isRecord(raw)) return undefined;
  const id = text(raw.id);
  if (!id) return undefined;
  const extra: Record<string, unknown> = {};
  let secretHeaders: Record<string, string> | undefined;
  const notes: string[] = [];
  for (const [key, value] of Object.entries(raw)) {
    if (MODEL_OWNED_KEYS.has(key)) continue;
    if (key === "headers") {
      const split = splitAuthHeaders(value, { resolveEnv: env });
      if (split.plain) extra.headers = split.plain;
      if (split.secret) secretHeaders = split.secret;
      notes.push(...split.notes);
      continue;
    }
    extra[key] = value;
  }
  const name = text(raw.name);
  const input = Array.isArray(raw.input)
    ? raw.input.filter((kind): kind is "text" | "image" => kind === "text" || kind === "image")
    : [];
  const contextWindow = positive(raw.contextWindow);
  const maxTokens = positive(raw.maxTokens);
  const reasoning = typeof raw.reasoning === "boolean" ? raw.reasoning : false;
  // 本机那份的思考档只复制这一次：之后只看 Hob 设置里存的，和本机再无关系
  const thinking = reasoning ? importThinking(raw.thinkingLevelMap) : undefined;
  return {
    model: {
      id,
      ...(name ? { name } : {}),
      ...(input.length ? { input } : {}),
      ...(typeof raw.reasoning === "boolean" ? { reasoning: raw.reasoning } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(maxTokens ? { maxTokens } : {}),
      ...(Object.keys(extra).length ? { extra } : {}),
    },
    ...(thinking ? { thinking } : {}),
    ...(secretHeaders ? { secretHeaders } : {}),
    notes,
  };
}

/** 一个候选：界面看到的那一项 + 真正要写进设置的内容。 */
export interface ProviderImportCandidate {
  item: ProviderImportItem;
  /** 可导入时有值：要写进 settings.json 的服务商（Key 与鉴权类请求头不在里面） */
  provider?: ProviderSettings;
  /** 要写进 secrets.json 的 Key（命令和缺失的环境变量没有） */
  key?: string;
  /** 要原样写进引擎 auth.json（0600）的 OAuth 凭据；不进 settings.json、secrets.json 与任何接口返回 */
  oauth?: OAuthCredential;
  /** 要写进 secrets.json 的服务商级鉴权类请求头（Authorization / x-api-key 等） */
  secretHeaders?: Record<string, string>;
  /** 要写进 secrets.json 的模型级鉴权类请求头（按模型 id 分组） */
  secretModelHeaders?: Record<string, Record<string, string>>;
  /** 导入那一刻从本机复制的思考档，键是模型 ref（之后只看 Hob 设置） */
  thinking?: Record<string, ThinkingLevelMapSetting>;
}

export interface ListProviderImportsOptions {
  /** 本机引擎目录（HOB_LOCAL_PI_DIR） */
  source: string;
  /** 已经配置过的服务商 id（界面上标「将覆盖」） */
  existing: Set<string>;
  /** 引擎自带的服务商 id（auth.json 里的条目只有引擎认识才列出来） */
  builtinIds: ReadonlySet<string>;
  /** 引擎里支持 OAuth 鉴权的内置服务商 id（缺省时不额外限制） */
  builtinOAuthIds?: ReadonlySet<string>;
  /** 引擎自带的模型数（内置服务商那一项显示用） */
  builtinModelCount?: (id: string) => number;
  /** 已废弃的协议白名单参数（保留可选以兼容旧调用方；导入不再按白名单拦截协议，原样透传给 pi 引擎校验） */
  apis?: readonly ProviderApi[];
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

type OAuthEvaluation =
  | { kind: "invalid"; note: string }
  | { kind: "expired-no-refresh"; oauth: ProviderOAuthStatus; note: string }
  | { kind: "valid"; oauth: ProviderOAuthStatus; credential: OAuthCredential; note: string };

/** 按内置与自定义服务商统一口径校验 pi auth.json 中的 OAuth 凭据。 */
function evaluateOAuthCredential(raw: Record<string, unknown>, now: number): OAuthEvaluation {
  if (!isValidOAuthCredential(raw)) {
    return { kind: "invalid", note: "OAuth 凭据缺少必要字段，无法导入。" };
  }
  const oauth = oauthStatusFromCredential(raw, now);
  const hasRefresh = raw.refresh.trim() !== "";
  if (oauth.expired && !hasRefresh) {
    return {
      kind: "expired-no-refresh",
      oauth,
      note: "OAuth 凭据已过期且缺少刷新令牌，请先在本机 pi 重新登录。",
    };
  }
  const note = hasRefresh
    ? (oauth.expired ? OAUTH_EXPIRED_ROTATION_NOTE : OAUTH_ROTATION_NOTE)
    : OAUTH_STATIC_COPY_NOTE;
  return { kind: "valid", oauth, credential: structuredClone(raw), note };
}

function customCandidate(
  id: string,
  raw: unknown,
  options: ListProviderImportsOptions,
  authRaw?: unknown,
): ProviderImportCandidate | undefined {
  if (!isRecord(raw)) return undefined;
  const env = options.env ?? process.env;
  const baseUrl = text(raw.baseUrl).replace(/\/+$/, "");
  const mapped = Array.isArray(raw.models)
    ? raw.models.map((entry) => mapModel(entry, env)).filter((entry) => entry !== undefined)
    : [];
  const models = mapped.map((entry) => entry.model);
  const api = (text(raw.api) ||
    (models.length > 0 && models.every((model) => text(model.extra?.api)) ? text(models[0]!.extra?.api) : "")) as ProviderApi;
  const hasApi = api !== "";
  const thinking: Record<string, ThinkingLevelMapSetting> = {};
  const secretModelHeaders: Record<string, Record<string, string>> = {};
  const headerNotes: string[] = [];
  for (const entry of mapped) {
    if (entry.thinking) thinking[`${id}/${entry.model.id}`] = entry.thinking;
    if (entry.secretHeaders) secretModelHeaders[entry.model.id] = entry.secretHeaders;
    headerNotes.push(...entry.notes);
  }
  const extra: Record<string, unknown> = {};
  let secretHeaders: Record<string, string> | undefined;
  for (const [key, value] of Object.entries(raw)) {
    if (PROVIDER_OWNED_KEYS.has(key)) continue;
    if (key === "headers") {
      const split = splitAuthHeaders(value, { resolveEnv: env });
      if (split.plain) extra.headers = split.plain;
      if (split.secret) secretHeaders = split.secret;
      headerNotes.push(...split.notes);
      continue;
    }
    extra[key] = value;
  }
  const modelKey = resolveImportKey(raw.apiKey, env);
  const baseUsable = SLUG.test(id) && hasApi && baseUrl !== "" && models.length > 0;
  let key: ImportKey = modelKey;
  let oauthStatus: ProviderOAuthStatus | undefined;
  let oauthCredential: OAuthCredential | undefined;
  let authBlockNote: string | undefined;

  // models.json 已有可用 apiKey 时以它为准；缺失/解析为空或为命令时，尝试合并 auth.json 同 id 凭据
  if ((modelKey.kind === "none" || modelKey.kind === "command") && isRecord(authRaw)) {
    const credentialType = text(authRaw.type);
    if (credentialType === "oauth") {
      const evaluated = evaluateOAuthCredential(authRaw, options.now?.() ?? Date.now());
      if (evaluated.kind === "invalid") {
        key = { kind: "none" };
        authBlockNote = evaluated.note;
      } else if (evaluated.kind === "expired-no-refresh") {
        key = { kind: "oauth" };
        oauthStatus = evaluated.oauth;
        authBlockNote = evaluated.note;
      } else {
        key = { kind: "oauth", note: evaluated.note };
        oauthStatus = evaluated.oauth;
        oauthCredential = evaluated.credential;
      }
    } else if (credentialType === "api_key") {
      const authKey = resolveImportKey(authRaw.key, env);
      if (authKey.value) {
        key = authKey;
      } else if (modelKey.kind === "none" && !modelKey.note) {
        key = authKey;
      }
    }
  }

  const usable = baseUsable && !authBlockNote;
  const usableNotes = [key.note, ...headerNotes].filter((entry): entry is string => Boolean(entry));
  const note = !baseUsable
    ? !SLUG.test(id)
      ? "服务商标识不符合要求，无法导入。"
      : !hasApi
        ? "缺少协议，无法导入。"
        : baseUrl === ""
          ? "缺少服务地址，无法导入。"
          : "没有模型列表，无法导入。"
    : authBlockNote
      ? authBlockNote
      : (usableNotes.length ? usableNotes.join(" ") : undefined);
  const item: ProviderImportItem = {
    id,
    kind: "custom",
    ...(hasApi ? { api } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    models: models.length,
    key: key.kind,
    ...(oauthStatus ? { oauth: oauthStatus } : {}),
    exists: options.existing.has(id),
    selectable: usable,
    ...(note ? { note } : {}),
  };
  if (!usable) return { item };
  const provider: ProviderSettings = {
    kind: "custom",
    id,
    // 显示名就用 id：本机那份的 name 只是那边起的名字，换成 id 两边好对应
    name: id,
    api,
    baseUrl,
    models,
    ...(Object.keys(extra).length ? { extra } : {}),
  };
  return {
    item,
    provider,
    ...(key.value ? { key: key.value } : {}),
    ...(oauthCredential ? { oauth: oauthCredential } : {}),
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
  if (credentialType === "oauth") {
    if (options.builtinOAuthIds && !options.builtinOAuthIds.has(id)) {
      return {
        item: {
          id,
          kind: "builtin",
          models,
          key: "none",
          exists: options.existing.has(id),
          selectable: false,
          note: "该内置服务商不支持 OAuth 登录凭据。",
        },
      };
    }
    const evaluated = evaluateOAuthCredential(raw, options.now?.() ?? Date.now());
    if (evaluated.kind === "invalid") {
      return {
        item: {
          id,
          kind: "builtin",
          models,
          key: "none",
          exists: options.existing.has(id),
          selectable: false,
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
          oauth: evaluated.oauth,
          exists: options.existing.has(id),
          selectable: false,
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
        oauth: evaluated.oauth,
        exists: options.existing.has(id),
        selectable: true,
        note: evaluated.note,
      },
      provider: { kind: "builtin", id },
      oauth: evaluated.credential,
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
        note: "暂不支持导入该类型的凭据。",
      },
    };
  }
  const key = resolveImportKey(raw.key, options.env ?? process.env);
  return {
    item: {
      id,
      kind: "builtin",
      models,
      key: key.kind,
      exists: options.existing.has(id),
      selectable: true,
      ...(key.note ? { note: key.note } : {}),
    },
    provider: { kind: "builtin", id },
    ...(key.value ? { key: key.value } : {}),
  };
}

/**
 * 读本机的 models.json（兼容接口）和 auth.json（内置服务商或同 id 凭据），列出能导入的项。
 * 同一 id 只列一次，models.json 的先列并合并 auth.json 中同 id 的凭据。
 */
export function listProviderImports(options: ListProviderImportsOptions): ProviderImportCandidate[] {
  const modelsFile = readJson(join(options.source, "models.json"));
  const authFile = readJson(join(options.source, "auth.json"));
  const out: ProviderImportCandidate[] = [];
  const seen = new Set<string>();
  const push = (candidate: ProviderImportCandidate | undefined) => {
    if (!candidate || seen.has(candidate.item.id)) return;
    seen.add(candidate.item.id);
    out.push(candidate);
  };
  const providers = modelsFile?.providers;
  if (isRecord(providers)) {
    for (const [id, raw] of Object.entries(providers)) push(customCandidate(id, raw, options, authFile?.[id]));
  }
  if (authFile) {
    for (const [id, raw] of Object.entries(authFile)) push(builtinCandidate(id, raw, options));
  }
  return out;
}
