// 服务商：设置里只放不敏感的白名单字段，Key 与全部请求头存 HOB_HOME/system/secrets.json，OAuth 存 engine/auth.json（0600），任何接口都不回显明文。
// 内置服务商（引擎自带模型目录）只填 Key 或准入 OAuth；兼容接口带上地址、协议和模型列表，严格分区注册进引擎。
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Credential } from "@earendil-works/pi-ai";
import { getApiProvider, getApiProviders } from "@earendil-works/pi-ai/compat";
import * as builtinProviderCatalog from "@earendil-works/pi-ai/providers/all";
import type { ModelRuntime, ProviderConfig, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type {
  CustomProviderSettings,
  DiscoveredModels,
  ModelInfo,
  ModelThinkingView,
  ProviderApi,
  ProviderImportResultItem,
  ProviderImportView,
  ProviderModelSetting,
  ProviderOAuthErrorCode,
  ProviderOAuthMode,
  ProviderOAuthStatus,
  ProviderSettings,
  ProviderView,
  ProvidersView,
  RosterEntry,
  ThinkingLevelMapSetting,
} from "../../shared/types.ts";
import { t } from "../../shared/i18n.ts";
import {
  listProviderImports,
  localPiDir,
  oauthStatusFromCredential,
  sanitizeModelPublicExtra,
  sanitizeProviderPublicExtra,
  splitAuthHeaders,
  type ProviderImportCandidate,
} from "./imports.ts";
import { guessModelScores } from "../../shared/model-note.ts";
import { thinkingPlan } from "../../shared/thinking.ts";
import { fitThinking, type ModelCatalog } from "./models.ts";
import {
  BLOCKED_SUBSCRIPTION_OAUTH_PROVIDERS,
  RESERVED_PROVIDER_IDS,
  assertNotSymlink,
  checkOAuthAdmission,
  escapeSdkConfigLiteral,
  escapeSdkHeaders,
  isAllowedImportEnvVar,
  isCommandConfigString,
  normalizedOriginOf,
  validateProviderBaseUrl,
} from "./oauth-policy.ts";
import type { PiHost } from "./pi.ts";
import type { SharedPiAuthSnapshot } from "./shared-pi-auth.ts";
import type { ProviderPluginManager } from "./provider-plugins.ts";
import { readSecrets, writeSecret } from "./secrets.ts";
import type { SettingsStore } from "./settings.ts";
import { isOAuthRefreshError, oauthReloginHint } from "./text.ts";

export const PROVIDER_APIS: ProviderApi[] = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
];

/** 兼容接口能列模型的协议：OpenAI 系打 /models，Anthropic 系打 /v1/models，Google 打 /models。 */
const LISTABLE: ProviderApi[] = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"];

export function isListableProviderApi(api: string): boolean {
  return LISTABLE.includes(api as ProviderApi);
}

const DISCOVER_TIMEOUT_MS = 15_000;
const MAX_REDIRECT_HOPS = 3;
const SLUG = /^[a-z0-9][a-z0-9._-]*$/;
/** 兼容接口没填的元数据用这些值：引擎要求每个字段都有。 */
const DEFAULT_CONTEXT = 128_000;
const DEFAULT_MAX_TOKENS = 8_192;

/** pi-ai / pi-coding-agent 静态内置服务商 ID 全集（含阻断的 google-ai-ultra）。 */
const STATIC_SDK_BUILTIN_IDS: ReadonlySet<string> = new Set([
  ...builtinProviderCatalog.builtinProviders().map((p) => p.id.toLowerCase()),
  "google-ai-ultra",
]);

/** secrets.json 里一个服务商的 Key 叫什么。 */
export function providerKeyName(id: string): string {
  return `provider:${id}`;
}

/** secrets.json 里一个服务商的全部请求头叫什么（JSON 对象）。 */
export function providerHeadersSecretName(id: string): string {
  return `provider-headers:${id}`;
}

/** secrets.json 里一个服务商的模型级全部请求头叫什么（按模型 id 分组的 JSON 对象）。 */
export function providerModelHeadersSecretName(id: string): string {
  return `provider-model-headers:${id}`;
}

/** secrets.json 里一个服务商的凭据绑定元数据（kind / protocol / normalized origin）。 */
export function providerBindingSecretName(id: string): string {
  return `provider-binding:${id}`;
}

export interface ProviderCredentialBinding {
  kind: "builtin" | "custom";
  api?: string;
  origin?: string;
}

export function providerKey(home: string, id: string): string {
  return readSecrets(home)[providerKeyName(id)]?.trim() ?? "";
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

function parseSecretHeaders(raw: string | undefined): Record<string, string> {
  if (!raw?.trim()) return {};
  try {
    const record = stringRecord(JSON.parse(raw)) ?? {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(record)) {
      if (!isCommandConfigString(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function parseSecretModelHeaders(raw: string | undefined): Record<string, Record<string, string>> {
  if (!raw?.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return {};
    const out: Record<string, Record<string, string>> = {};
    for (const [modelId, value] of Object.entries(parsed)) {
      const headers = stringRecord(value);
      if (!headers) continue;
      const safe: Record<string, string> = {};
      for (const [k, v] of Object.entries(headers)) {
        if (!isCommandConfigString(v)) safe[k] = v;
      }
      if (Object.keys(safe).length) out[modelId] = safe;
    }
    return out;
  } catch {
    return {};
  }
}

function parseCredentialBinding(raw: string | undefined): ProviderCredentialBinding | undefined {
  if (!raw?.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return undefined;
    if (parsed.kind !== "builtin" && parsed.kind !== "custom") return undefined;
    const api = typeof parsed.api === "string" && parsed.api.trim() ? parsed.api.trim() : undefined;
    const origin = typeof parsed.origin === "string" && parsed.origin.trim() ? parsed.origin.trim() : undefined;
    return { kind: parsed.kind, ...(api ? { api } : {}), ...(origin ? { origin } : {}) };
  } catch {
    return undefined;
  }
}

function writeCredentialBinding(home: string, id: string, binding: ProviderCredentialBinding | undefined): void {
  writeSecret(home, providerBindingSecretName(id), binding ? JSON.stringify(binding) : "");
}

function bindingForProvider(provider: ProviderSettings): ProviderCredentialBinding {
  if (provider.kind === "builtin") return { kind: "builtin" };
  return {
    kind: "custom",
    api: provider.api,
    origin: normalizedOriginOf(provider.baseUrl),
  };
}

function bindingMatchesProvider(binding: ProviderCredentialBinding | undefined, provider: ProviderSettings): boolean {
  if (!binding) return true;
  if (binding.kind !== provider.kind) return false;
  if (provider.kind === "custom") {
    const origin = normalizedOriginOf(provider.baseUrl);
    if (binding.origin && binding.origin !== origin) return false;
    if (binding.api && binding.api !== provider.api) {
      const hasModelApi = provider.models.some((m) => trim(m.extra?.api) === binding.api);
      if (!hasModelApi) return false;
    }
  }
  return true;
}

export function providerSecretHeaders(home: string, id: string): Record<string, string> {
  return parseSecretHeaders(readSecrets(home)[providerHeadersSecretName(id)]);
}

function writeProviderSecretHeaders(home: string, id: string, headers: Record<string, string> | undefined): void {
  const clean = stringRecord(headers);
  writeSecret(home, providerHeadersSecretName(id), clean ? JSON.stringify(clean) : "");
}

function writeProviderSecretModelHeaders(
  home: string,
  id: string,
  modelHeaders: Record<string, Record<string, string>> | undefined,
): void {
  const clean: Record<string, Record<string, string>> = {};
  for (const [modelId, headers] of Object.entries(modelHeaders ?? {})) {
    const valid = stringRecord(headers);
    if (valid) clean[modelId] = valid;
  }
  writeSecret(home, providerModelHeadersSecretName(id), Object.keys(clean).length ? JSON.stringify(clean) : "");
}

function mergeHeaders(
  base: Record<string, string> | undefined,
  override: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!base && !override) return undefined;
  const merged: Record<string, string> = { ...(base ?? {}) };
  for (const [name, value] of Object.entries(override ?? {})) {
    const lower = name.toLowerCase();
    for (const existing of Object.keys(merged)) {
      if (existing.toLowerCase() === lower) delete merged[existing];
    }
    merged[name] = value;
  }
  return Object.keys(merged).length ? merged : undefined;
}

function hasHeaderCaseInsensitive(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

/** 当前 pi 引擎已注册的协议列表。 */
export function supportedEngineApis(): string[] {
  return getApiProviders().map((provider) => provider.api);
}

/** 校验 pi 引擎是否认识该协议；不认识时给出可执行提示。 */
function assertEngineSupportsApi(runtime: ModelRuntime, providerId: string, api: string): void {
  if (getApiProvider(api)) return;
  const existing = runtime.getProvider(providerId);
  if (existing?.getModels().some((model) => model.api === api)) return;
  const supported = supportedEngineApis();
  const hint = supported.length
    ? `当前 pi 引擎支持的协议：${supported.join("、")}。请修改服务商「${providerId}」的协议，或先安装/启用提供该协议的 pi 扩展。`
    : `请检查服务商「${providerId}」的协议配置，或先安装/启用提供该协议的 pi 扩展。`;
  throw new Error(`注册服务商「${providerId}」失败：pi 引擎不支持协议「${api}」。${hint}`);
}

function assertEngineSupportsProvider(runtime: ModelRuntime, provider: ProviderSettings): void {
  if (provider.kind !== "custom") return;
  assertEngineSupportsApi(runtime, provider.id, provider.api);
  for (const model of provider.models) {
    const modelApi = trim(model.extra?.api);
    if (modelApi) assertEngineSupportsApi(runtime, provider.id, modelApi);
  }
}

/** 从提交的 body 中提取全部请求头（所有请求头默认按秘密存储），并禁止命令型请求头。 */
function extractSubmittedHeaders(raw: unknown): {
  providerHeadersSubmitted: boolean;
  providerHeaders?: Record<string, string>;
  modelHeadersSubmitted: boolean;
  modelHeaders?: Record<string, Record<string, string>>;
} {
  if (!isRecord(raw)) return { providerHeadersSubmitted: false, modelHeadersSubmitted: false };
  let providerHeadersSubmitted = false;
  let providerHeaders: Record<string, string> | undefined;
  const rawProviderHeaders = isRecord(raw.extra) && "headers" in raw.extra
    ? raw.extra.headers
    : ("headers" in raw ? raw.headers : undefined);
  if (rawProviderHeaders !== undefined) {
    providerHeadersSubmitted = true;
    const split = splitAuthHeaders(rawProviderHeaders, { literalOnly: true });
    if (split.hasCommandHeader) {
      throw new Error("请求头不支持命令型配置（!command）。");
    }
    providerHeaders = split.secret;
  }

  let modelHeadersSubmitted = false;
  const modelHeaders: Record<string, Record<string, string>> = {};
  if (Array.isArray(raw.models)) {
    for (const entry of raw.models) {
      if (!isRecord(entry)) continue;
      const modelId = trim(entry.id);
      if (!modelId) continue;
      const rawModelHeaders = isRecord(entry.extra) && "headers" in entry.extra
        ? entry.extra.headers
        : ("headers" in entry ? entry.headers : undefined);
      if (rawModelHeaders === undefined) continue;
      modelHeadersSubmitted = true;
      const split = splitAuthHeaders(rawModelHeaders, { literalOnly: true });
      if (split.hasCommandHeader) {
        throw new Error(`模型「${modelId}」的请求头不支持命令型配置（!command）。`);
      }
      if (split.secret) modelHeaders[modelId] = split.secret;
    }
  }
  return {
    providerHeadersSubmitted,
    ...(providerHeaders ? { providerHeaders } : {}),
    modelHeadersSubmitted,
    ...(Object.keys(modelHeaders).length ? { modelHeaders } : {}),
  };
}

function trim(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function checkBaseUrl(raw: string): string {
  return validateProviderBaseUrl(raw).baseUrl;
}

function checkModelList(raw: unknown, providerOrigin: string): ProviderModelSetting[] {
  if (!Array.isArray(raw) || !raw.length) throw new Error("兼容接口至少需要一个模型。");
  const models: ProviderModelSetting[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const item = (entry ?? {}) as Record<string, unknown>;
    const id = trim(item.id);
    if (!id) throw new Error("存在未填写 ID 的模型。");
    if (isCommandConfigString(id)) throw new Error("模型 ID 不支持命令型配置。");
    if (seen.has(id)) throw new Error(`模型重复：${id}。`);
    seen.add(id);

    // 禁止模型级 apiKey 混入公开配置或命令型值
    const rawModelApiKey = typeof item.apiKey === "string"
      ? item.apiKey
      : (isRecord(item.extra) && typeof item.extra.apiKey === "string" ? item.extra.apiKey : "");
    if (rawModelApiKey.trim()) {
      throw new Error(`模型「${id}」不允许在公开配置中携带 apiKey。`);
    }

    // 禁止模型级 baseUrl 指向不同源或包含认证信息
    const rawModelBaseUrl = typeof item.baseUrl === "string"
      ? item.baseUrl.trim()
      : (isRecord(item.extra) && typeof item.extra.baseUrl === "string" ? item.extra.baseUrl.trim() : "");
    if (rawModelBaseUrl) {
      const checkedModelUrl = validateProviderBaseUrl(rawModelBaseUrl);
      if (checkedModelUrl.origin !== providerOrigin) {
        throw new Error(`模型「${id}」的服务地址不能跨源覆盖服务商地址。`);
      }
    }

    // 禁止模型级命令型请求头
    const rawModelHeaders = isRecord(item.extra) && "headers" in item.extra
      ? item.extra.headers
      : ("headers" in item ? item.headers : undefined);
    if (rawModelHeaders !== undefined) {
      const split = splitAuthHeaders(rawModelHeaders, { literalOnly: true });
      if (split.hasCommandHeader) {
        throw new Error(`模型「${id}」的请求头不支持命令型配置（!command）。`);
      }
    }

    const name = trim(item.name);
    const input = Array.isArray(item.input)
      ? item.input.filter((kind): kind is "text" | "image" => kind === "text" || kind === "image")
      : [];
    const contextWindow = Number(item.contextWindow);
    const maxTokens = Number(item.maxTokens);
    const extra = sanitizeModelPublicExtra(item.extra);
    models.push({
      id,
      ...(name ? { name } : {}),
      ...(input.length ? { input } : {}),
      ...(typeof item.reasoning === "boolean" ? { reasoning: item.reasoning } : {}),
      ...(Number.isFinite(contextWindow) && contextWindow > 0 ? { contextWindow: Math.round(contextWindow) } : {}),
      ...(Number.isFinite(maxTokens) && maxTokens > 0 ? { maxTokens: Math.round(maxTokens) } : {}),
      ...(extra ? { extra } : {}),
    });
  }
  return models;
}

/** 一个服务商的设置：白名单清洗公开字段、禁止命令型配置与带凭据 URL；不合法就抛错。 */
export function checkProvider(id: string, raw: unknown): ProviderSettings {
  const slug = trim(id).toLowerCase();
  if (!SLUG.test(slug)) throw new Error("服务商标识无效：只能包含小写字母、数字、点和短横线，如 my-proxy。");
  const input = (raw ?? {}) as Record<string, unknown>;
  const authSource = input.authSource === "local-pi" ? ("local-pi" as const) : undefined;
  if (input.kind === "builtin") {
    return { kind: "builtin", id: slug, ...(authSource ? { authSource } : {}) };
  }
  if (input.kind !== "custom") throw new Error("服务商类型无效：可选值为内置服务商或兼容接口。");
  const name = trim(input.name);
  if (!name) throw new Error("请填写兼容接口名称，如「我的代理」。");
  const api = trim(input.api) as ProviderApi;
  if (!api) {
    throw new Error("请填写协议，如 openai-completions 或 anthropic-messages。");
  }
  if (isCommandConfigString(api)) {
    throw new Error("协议不支持命令型配置。");
  }
  const checkedUrl = validateProviderBaseUrl(trim(input.baseUrl));
  // 校验服务商级请求头不含命令型值（头值本身随后统一移入 secrets.json，绝不留在公开 extra 中）
  const rawHeaders = isRecord(input.extra) && "headers" in input.extra
    ? input.extra.headers
    : ("headers" in input ? input.headers : undefined);
  if (rawHeaders !== undefined) {
    const split = splitAuthHeaders(rawHeaders, { literalOnly: true });
    if (split.hasCommandHeader) {
      throw new Error("请求头不支持命令型配置（!command）。");
    }
  }
  const extra = sanitizeProviderPublicExtra(input.extra);
  const custom: CustomProviderSettings = {
    kind: "custom",
    id: slug,
    name,
    api,
    baseUrl: checkedUrl.baseUrl,
    models: checkModelList(input.models, checkedUrl.origin),
    ...(extra ? { extra } : {}),
    ...(authSource ? { authSource } : {}),
  };
  return custom;
}

/** 按公开 DTO 字段白名单构造 ProviderView，绝不透传未声明字段或明文凭据。 */
function toPublicProviderView(
  provider: ProviderSettings,
  keyConfigured: boolean,
  oauth?: ProviderOAuthStatus,
): ProviderView {
  if (provider.kind === "builtin") {
    return {
      kind: "builtin",
      id: provider.id,
      ...(provider.authSource ? { authSource: provider.authSource } : {}),
      keyConfigured,
      ...(oauth ? { oauth } : {}),
    };
  }
  const safeExtra = sanitizeProviderPublicExtra(provider.extra);
  const safeModels: ProviderModelSetting[] = provider.models.map((model) => {
    const safeModelExtra = sanitizeModelPublicExtra(model.extra);
    return {
      id: model.id,
      ...(model.name ? { name: model.name } : {}),
      ...(model.input?.length ? { input: [...model.input] } : {}),
      ...(typeof model.reasoning === "boolean" ? { reasoning: model.reasoning } : {}),
      ...(typeof model.contextWindow === "number" ? { contextWindow: model.contextWindow } : {}),
      ...(typeof model.maxTokens === "number" ? { maxTokens: model.maxTokens } : {}),
      ...(safeModelExtra ? { extra: safeModelExtra } : {}),
    };
  });
  return {
    kind: "custom",
    id: provider.id,
    name: provider.name,
    api: provider.api,
    baseUrl: provider.baseUrl,
    models: safeModels,
    ...(safeExtra ? { extra: safeExtra } : {}),
    ...(provider.authSource ? { authSource: provider.authSource } : {}),
    keyConfigured,
    ...(oauth ? { oauth } : {}),
  };
}

/** 兼容接口的模型 → 引擎要的模型配置：公开白名单字段透传，全部模型头从 secrets 合并并转义为 SDK 字面量，按模型级协议算思考档。 */
export function engineModels(
  provider: CustomProviderSettings,
  thinking: Record<string, ThinkingLevelMapSetting> | undefined,
  secretModelHeaders?: Record<string, Record<string, string>>,
): ProviderModelConfig[] {
  return provider.models.map((model) => {
    const reasoning = model.reasoning === true;
    const modelApi = trim(model.extra?.api) || provider.api;
    const plan = thinkingPlan(model.id, reasoning, thinking?.[`${provider.id}/${model.id}`], modelApi);
    const extra = sanitizeModelPublicExtra(model.extra) ?? {};
    const escapedHeaders = escapeSdkHeaders(secretModelHeaders?.[model.id]);
    return {
      ...extra,
      ...(escapedHeaders ? { headers: escapedHeaders } : {}),
      id: model.id,
      name: model.name?.trim() || model.id,
      input: model.input?.length ? model.input : ["text"],
      reasoning,
      contextWindow: model.contextWindow ?? DEFAULT_CONTEXT,
      maxTokens: model.maxTokens ?? DEFAULT_MAX_TOKENS,
      cost: { input: 0, output: 0 },
      ...(reasoning ? { thinkingLevelMap: plan.map } : {}),
    } as ProviderModelConfig;
  });
}

/** 从接口返回里挑出模型列表（OpenAI 和 Anthropic 都是 data[]，也认 models[]）。 */
export function discoveredModels(body: unknown): { id: string; name?: string }[] {
  const record = (body ?? {}) as Record<string, unknown>;
  const list = Array.isArray(record.data) ? record.data : Array.isArray(record.models) ? record.models : [];
  const out: { id: string; name?: string }[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    if (typeof entry === "string") {
      if (entry.trim() && !seen.has(entry.trim())) {
        seen.add(entry.trim());
        out.push({ id: entry.trim() });
      }
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const id = trim(item.id) || trim(item.name) || trim(item.model);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = trim(item.display_name) || trim(item.displayName) || trim(item.name);
    out.push({ id, ...(name && name !== id ? { name } : {}) });
  }
  return out;
}

/** 把网络/上游异常映射为安全本地化摘要，绝不透传上游原文或凭据。 */
function mapNetworkError(baseUrl: string, error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  if (/timeout|timed out|abort/i.test(raw)) {
    return `无法连接 ${baseUrl}：15 秒内未响应。`;
  }
  if (/ECONNREFUSED|connection refused/i.test(raw)) {
    return `无法连接 ${baseUrl}：连接被拒绝。`;
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(raw)) {
    return `无法连接 ${baseUrl}：无法解析主机地址。`;
  }
  if (/CERT|TLS|SSL|UNABLE_TO_VERIFY|SELF_SIGNED/i.test(raw)) {
    return `无法连接 ${baseUrl}：TLS 证书校验失败。`;
  }
  return `无法连接 ${baseUrl}：网络请求失败。`;
}

/** 把内置服务商模型测试异常映射为安全摘要（绝不透传上游原文或密钥）。 */
function mapBuiltinTestError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  if (/timeout|timed out|abort/i.test(raw)) return "请求超时：15 秒内未响应。";
  const status = /\b(401|403|404|429|500|502|503|504)\b/.exec(raw)?.[1];
  if (status === "401" || status === "403") return `认证失败（${status}），请检查 API Key 或凭据状态。`;
  if (status === "429") return "请求过于频繁（429），请稍后重试。";
  if (status) return `上游服务返回错误（${status}）。`;
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed|network/i.test(raw)) return "无法连接到服务商，请检查网络或代理设置。";
  return "请求未完成，请检查凭据或服务商状态。";
}

export interface ProviderServiceOptions {
  home: string;
  settings: SettingsStore;
  pi: PiHost;
  catalog: ModelCatalog;
  /** 测试注入假服务器 */
  fetchImpl?: typeof fetch;
}

export interface ImportFromLocalOptions {
  /** 用户逐项明确同意读取的白名单环境变量（按服务商 id 分组） */
  allowEnv?: Record<string, readonly string[]>;
  /** OAuth 接入方式：shared = 引用本机 pi auth.json（默认，不复制）；copy = 复制到 Hob 独立目录（受准入策略限制） */
  oauthMode?: ProviderOAuthMode;
  /** 仅供测试注入隔离的 env */
  env?: NodeJS.ProcessEnv;
}

/** 构造共享引用模式下本机 pi auth.json 缺失/不可读/不安全时的状态对象（绝不含敏感明文）。 */
function sharedOAuthUnavailableStatus(providerId: string, snapshot: SharedPiAuthSnapshot): ProviderOAuthStatus {
  let errorCode: ProviderOAuthErrorCode = "shared_missing";
  let error: string;
  if (snapshot.status === "missing") {
    errorCode = "shared_missing";
    error = t("未找到本机 pi 的 auth.json，请先在本机 pi 登录。");
  } else if (snapshot.status === "unreadable") {
    errorCode = "shared_unreadable";
    error = t("无法读取本机 pi 的 auth.json（权限不足），请检查文件权限或先在本机 pi 重新登录。");
  } else if (snapshot.status === "unsafe") {
    errorCode = "shared_unsafe";
    error = t("本机 pi 的 auth.json 未通过安全校验（符号链接、非普通文件或权限不安全），已拒绝读取。");
  } else if (snapshot.status === "corrupt") {
    errorCode = "shared_unreadable";
    error = t("本机 pi 的 auth.json 格式损坏或无法解析，请先在本机 pi 重新登录。");
  } else {
    errorCode = "shared_missing";
    error = t("本机 pi 的 auth.json 中未找到「{id}」的登录凭据，请先在本机 pi 登录。", { id: providerId });
  }
  return {
    loggedIn: false,
    source: "shared",
    sourcePath: snapshot.path,
    missing: true,
    expired: true,
    canRefresh: false,
    errorCode,
    error,
  };
}

/** 共享引用模式连接测试 / 模型拉取前校验本机 pi auth.json 可用性，失败抛出清晰提示。 */
function sharedOAuthMissingError(providerId: string, snapshot: SharedPiAuthSnapshot): string {
  if (snapshot.status === "missing") {
    return `未找到本机 pi 的 auth.json，请先在本机 pi 登录「${providerId}」后重试。`;
  }
  if (snapshot.status === "unreadable") {
    return "无法读取本机 pi 的 auth.json（权限不足），请检查文件权限或先在本机 pi 重新登录。";
  }
  if (snapshot.status === "unsafe") {
    return "本机 pi 的 auth.json 未通过安全校验（符号链接、非普通文件或权限不安全），已拒绝读取。";
  }
  if (snapshot.status === "corrupt") {
    return "本机 pi 的 auth.json 格式损坏或无法解析，请先在本机 pi 重新登录。";
  }
  return `本机 pi 的 auth.json 中未找到「${providerId}」的登录凭据，请先在本机 pi 登录后重试。`;
}

/**
 * 服务商的读写与引擎接线：设置里只存公开白名单字段，Key 与全部请求头存 secrets.json，
 * OAuth 默认引用本机 pi auth.json（只读不复制），复制模式受 oauth-policy 约束写入 engine/auth.json；
 * 每次变动串行套进引擎，并让模型名单缓存失效。
 */
export class ProviderService {
  /** 已经套进引擎的服务商（删掉或切换类型时先注销旧注册）。 */
  private applied = new Map<string, ProviderSettings["kind"]>();
  /** 上一次登记为共享引用本机 pi auth.json 的服务商集合。 */
  private appliedShared = new Set<string>();
  /** 上次写给引擎的 modelOverrides（内置服务商的思考档），没变就不重写、不刷新引擎配置。 */
  private appliedOverrides?: string;
  /** 最近一次 OAuth 自动刷新失败的提示（按服务商 id，不含令牌明文；仅在刷新成功、换凭据或删除后清除）。 */
  private oauthRefreshErrors = new Map<string, string>();
  private providerPlugins?: ProviderPluginManager;
  /** 串行化所有写操作，避免并发导入/编辑互相踩踏。 */
  private mutationChain: Promise<void> = Promise.resolve();
  private closing = false;

  constructor(private readonly options: ProviderServiceOptions) {}

  setProviderPlugins(manager: ProviderPluginManager): void {
    this.providerPlugins = manager;
  }

  recordOAuthRefreshFailure(providerId: string, message?: string): void {
    this.oauthRefreshErrors.set(providerId, message || oauthReloginHint(providerId));
  }

  clearOAuthRefreshFailure(providerId: string): void {
    this.oauthRefreshErrors.delete(providerId);
  }

  /** 停止接收新修改并排空进行中的服务商写入/应用操作。 */
  async beginShutdownAndDrain(): Promise<void> {
    this.closing = true;
    await this.mutationChain.catch(() => undefined);
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closing) {
      return Promise.reject(new Error("服务正在关闭，无法修改服务商配置。"));
    }
    const prev = this.mutationChain;
    const op = prev.catch(() => undefined).then(() => {
      if (this.closing) throw new Error("服务正在关闭，无法修改服务商配置。");
      return fn();
    });
    this.mutationChain = op.then(() => undefined, () => undefined);
    return op;
  }

  private get settings(): SettingsStore {
    return this.options.settings;
  }

  private pluginIds(): Set<string> {
    return new Set([
      ...RESERVED_PROVIDER_IDS,
      ...(this.providerPlugins?.registeredHobProviderIds() ?? []),
    ]);
  }

  /** 计算严格分区下的内置服务商目录（含 SDK 内置与测试注入的 nativeProviders，不含自定义扩展和插件）。 */
  private builtinCatalogMap(runtime: ModelRuntime): Map<string, ReturnType<ModelRuntime["getProviders"]>[number]> {
    const pluginIds = this.pluginIds();
    const out = new Map<string, ReturnType<ModelRuntime["getProviders"]>[number]>();
    for (const provider of runtime.getProviders()) {
      const id = provider.id.toLowerCase();
      if (pluginIds.has(id)) continue;
      // 仅由 custom extension 注册的非内置服务商不进入 builtin 分区
      if (runtime.getRegisteredProviderConfig(provider.id) && !STATIC_SDK_BUILTIN_IDS.has(id)) continue;
      out.set(provider.id, provider);
    }
    return out;
  }

  /** 校验 builtin / plugin / custom 严格 ID 分区。 */
  private assertValidPartition(runtime: ModelRuntime, provider: ProviderSettings): void {
    const id = provider.id.toLowerCase();
    const pluginIds = this.pluginIds();
    if (pluginIds.has(id)) {
      throw new Error(`服务商标识「${provider.id}」属于插件或系统保留标识，不可手动配置或覆盖。`);
    }
    const builtinMap = this.builtinCatalogMap(runtime);
    const isBuiltinId = builtinMap.has(provider.id) || STATIC_SDK_BUILTIN_IDS.has(id) || BLOCKED_SUBSCRIPTION_OAUTH_PROVIDERS.has(id);
    if (provider.kind === "custom" && isBuiltinId) {
      throw new Error(`服务商标识「${provider.id}」与内置服务商冲突，禁止作为兼容接口保存。`);
    }
    if (provider.kind === "builtin" && !builtinMap.has(provider.id)) {
      throw new Error(`未知的内置服务商「${provider.id}」。`);
    }
  }

  /** 判定某个内置服务商的 OAuth 是否获得准入。 */
  private isBuiltinOAuthAdmitted(
    runtime: ModelRuntime,
    providerId: string,
    mode: ProviderOAuthMode = "copy",
  ): boolean {
    const runtimeProvider = runtime.getProvider(providerId);
    if (!runtimeProvider?.auth.oauth) return false;
    return checkOAuthAdmission(providerId, {
      kind: "builtin",
      mode,
      isSubscriptionBuiltin: runtimeProvider.auth.oauth.isSubscription === true,
      allowedSubscriptionOAuth: this.options.pi.allowedSubscriptionOAuth,
    }).allowed;
  }

  private async views(runtime: ModelRuntime): Promise<ProviderView[]> {
    const secrets = readSecrets(this.options.home);
    const providers = this.settings.settings.providers;
    const hasShared = providers.some((p) => p.authSource === "local-pi");
    const sharedSnapshot = hasShared ? await this.options.pi.readSharedAuthSnapshot() : undefined;

    return Promise.all(
      providers.map(async (provider) => {
        const binding = parseCredentialBinding(secrets[providerBindingSecretName(provider.id)]);
        const bindingOk = bindingMatchesProvider(binding, provider);
        const keyConfigured = bindingOk && Boolean(secrets[providerKeyName(provider.id)]?.trim());
        if (keyConfigured) {
          return toPublicProviderView(provider, true);
        }
        if (!bindingOk) {
          return toPublicProviderView(provider, false);
        }
        if (provider.authSource === "local-pi") {
          const admission = checkOAuthAdmission(provider.id, {
            kind: provider.kind,
            mode: "shared",
            isSubscriptionBuiltin:
              provider.kind === "builtin" && runtime.getProvider(provider.id)?.auth.oauth?.isSubscription === true,
            allowedSubscriptionOAuth: this.options.pi.allowedSubscriptionOAuth,
          });
          if (!admission.allowed || !sharedSnapshot) {
            return toPublicProviderView(provider, false);
          }
          const readable = sharedSnapshot.status === "ok" || sharedSnapshot.status === "stale-fallback";
          const shared = readable ? sharedSnapshot.credentials[provider.id] : undefined;
          if (!shared) {
            return toPublicProviderView(provider, false, sharedOAuthUnavailableStatus(provider.id, sharedSnapshot));
          }
          const status = oauthStatusFromCredential(shared, {
            mode: "shared",
            sourcePath: sharedSnapshot.path,
          });
          if (!status.expired) this.oauthRefreshErrors.delete(provider.id);
          const refreshError = this.oauthRefreshErrors.get(provider.id);
          const oauth: ProviderOAuthStatus = {
            ...status,
            ...(refreshError
              ? { refreshFailed: true, errorCode: "shared_expired" as const, error: refreshError }
              : {}),
          };
          return toPublicProviderView(provider, false, oauth);
        }

        let stored: Credential | undefined;
        try {
          stored = await this.options.pi.readStoredCredential(provider.id);
        } catch {
          return toPublicProviderView(provider, false);
        }
        if (stored?.type !== "oauth") {
          return toPublicProviderView(provider, false);
        }
        // 复制模式二次核验准入边界（防止恢复或手工篡改 auth.json 绕过）
        const admission = checkOAuthAdmission(provider.id, {
          kind: provider.kind,
          mode: "copy",
          isSubscriptionBuiltin:
            provider.kind === "builtin" && runtime.getProvider(provider.id)?.auth.oauth?.isSubscription === true,
          allowedSubscriptionOAuth: this.options.pi.allowedSubscriptionOAuth,
        });
        if (!admission.allowed) {
          return toPublicProviderView(provider, false);
        }
        // 真实刷新能力：纯自定义永远为 false；内置仅当 SDK 声明 oauth 适配器且具备 refresh token 时为 true
        const canRefresh =
          provider.kind === "builtin" && Boolean(runtime.getProvider(provider.id)?.auth.oauth);
        const status = oauthStatusFromCredential(stored, { canRefresh, mode: "copy" });
        // 失败记录绝不在查询状态时自动清除；只在刷新成功、换凭据或删除后清除
        const refreshError = this.oauthRefreshErrors.get(provider.id);
        const oauth: ProviderOAuthStatus = {
          ...status,
          ...(refreshError
            ? { refreshFailed: true, errorCode: "refresh_failed", error: refreshError }
            : {}),
        };
        return toPublicProviderView(provider, false, oauth);
      }),
    );
  }

  /** 一个服务商的每个模型现在用什么思考档（自定义或 Hob 的默认规则）。 */
  private thinkingViews(
    provider: string,
    models: { id: string; name: string; reasoning: boolean; api?: string; input?: ("text" | "image")[]; contextWindow?: number }[],
    thinking: Record<string, ThinkingLevelMapSetting> | undefined,
  ): ModelThinkingView[] {
    return models.map((model) => {
      const ref = `${provider}/${model.id}`;
      const custom = thinking?.[ref];
      const plan = thinkingPlan(model.id, model.reasoning, custom, model.api);
      return {
        ref,
        id: model.id,
        name: model.name,
        reasoning: model.reasoning,
        ...(model.input ? { input: model.input } : {}),
        ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
        levels: plan.levels.map((level) => ({ level, text: plan.chars[level] ?? "" })),
        custom: custom !== undefined,
      };
    });
  }

  /** 一个服务商的模型（兼容接口按模型级协议处理思考档，内置服务商用引擎目录）。 */
  private modelsOf(
    provider: ProviderSettings,
    runtime: ModelRuntime,
  ): { id: string; name: string; reasoning: boolean; api?: string; input?: ("text" | "image")[]; contextWindow?: number }[] {
    if (provider.kind === "custom") {
      return provider.models.map((model) => ({
        id: model.id,
        name: model.name?.trim() || model.id,
        reasoning: model.reasoning === true,
        input: model.input ?? ["text"],
        contextWindow: model.contextWindow ?? DEFAULT_CONTEXT,
        api: trim(model.extra?.api) || provider.api,
      }));
    }
    return (runtime.getProvider(provider.id)?.getModels() ?? []).map((model) => ({
      id: model.id,
      name: model.name || model.id,
      reasoning: Boolean(model.reasoning),
      input: model.input,
      contextWindow: model.contextWindow,
      api: model.api,
    }));
  }

  /** 一个模型现在的思考档（保存后回显给界面）。 */
  async thinkingOf(ref: string): Promise<ModelThinkingView | undefined> {
    const pluginSummary = this.providerPlugins?.providerSummaries();
    if (pluginSummary) {
      for (const list of Object.values(pluginSummary.models)) {
        const hit = list.find((view) => view.ref === ref);
        if (hit) return hit;
      }
    }
    const provider = this.settings.settings.providers.find((item) => ref.startsWith(`${item.id}/`));
    if (!provider) return undefined;
    const runtime = await this.options.pi.runtime();
    return this.thinkingViews(
      provider.id,
      this.modelsOf(provider, runtime),
      this.settings.settings.models.thinking,
    ).find((view) => view.ref === ref);
  }

  /** 全部服务商 + 引擎自带的服务商目录 + 每个服务商的模型和思考档 + 整份设置（前端要新 revision）。 */
  async view(): Promise<ProvidersView> {
    const runtime = await this.options.pi.runtime();
    const settings = this.settings.settings;
    const configuredIds = new Set(settings.providers.map((p) => p.id));
    const builtinMap = this.builtinCatalogMap(runtime);
    const builtin = [...builtinMap.values()]
      .map((provider) => {
        const supportsApiKey = Boolean(provider.auth.apiKey);
        const supportsOAuth = this.isBuiltinOAuthAdmitted(runtime, provider.id, "shared");
        return {
          id: provider.id,
          name: provider.name,
          supportsApiKey,
          supportsOAuth,
        };
      })
      .filter((entry) => entry.supportsApiKey || entry.supportsOAuth || configuredIds.has(entry.id))
      .sort((a, b) => a.name.localeCompare(b.name));
    const models: Record<string, ModelThinkingView[]> = {};
    for (const provider of settings.providers) {
      models[provider.id] = this.thinkingViews(
        provider.id,
        this.modelsOf(provider, runtime),
        settings.models.thinking,
      );
    }
    const pluginSummary = this.providerPlugins?.providerSummaries();
    if (pluginSummary) {
      for (const [id, list] of Object.entries(pluginSummary.models)) {
        models[id] = list;
      }
    }
    return {
      providers: await this.views(runtime),
      ...(pluginSummary?.summaries.length ? { pluginProviders: pluginSummary.summaries } : {}),
      builtin,
      settings: this.settings.get(),
      models,
    };
  }

  /** 把设置里的服务商套进引擎：先注销旧注册与 bridge/插件，再写 models.json 并串行刷新（显式禁用后台联网）。 */
  async applyTo(runtime: ModelRuntime): Promise<void> {
    const providers = this.settings.settings.providers;
    const current = new Map(providers.map((provider) => [provider.id, provider.kind]));

    // 1. 先清理被删除或切换种类的旧注册与 runtime override
    for (const [id, oldKind] of this.applied) {
      const nextKind = current.get(id);
      if (nextKind === oldKind) continue;
      if (oldKind === "custom") {
        if (runtime.getRegisteredProviderConfig(id) || runtime.getRegisteredNativeProvider(id)) {
          runtime.unregisterProvider(id);
        }
      } else {
        await runtime.removeRuntimeApiKey(id);
      }
    }
    this.applied = current;

    const thinking = this.settings.settings.models.thinking;
    const secrets = readSecrets(this.options.home);
    const builtinMap = this.builtinCatalogMap(runtime);
    const pluginIds = this.pluginIds();
    const oauthRefreshIds = new Set<string>();

    // 1.5 先同步共享引用本机 pi auth.json 的服务商清单到引擎凭据存储
    const nextShared = new Set<string>();
    for (const provider of providers) {
      const idLower = provider.id.toLowerCase();
      if (pluginIds.has(idLower)) continue;
      if (provider.authSource !== "local-pi") continue;
      if (
        provider.kind === "custom" &&
        (builtinMap.has(provider.id) || STATIC_SDK_BUILTIN_IDS.has(idLower) || BLOCKED_SUBSCRIPTION_OAUTH_PROVIDERS.has(idLower))
      ) {
        continue;
      }
      const binding = parseCredentialBinding(secrets[providerBindingSecretName(provider.id)]);
      const bindingOk = bindingMatchesProvider(binding, provider);
      const rawKey = bindingOk ? (secrets[providerKeyName(provider.id)]?.trim() ?? "") : "";
      const key = isCommandConfigString(rawKey) ? "" : rawKey;
      if (key || !bindingOk) continue;
      const admission = checkOAuthAdmission(provider.id, {
        kind: provider.kind,
        mode: "shared",
        isSubscriptionBuiltin:
          provider.kind === "builtin" && runtime.getProvider(provider.id)?.auth.oauth?.isSubscription === true,
        allowedSubscriptionOAuth: this.options.pi.allowedSubscriptionOAuth,
      });
      if (admission.allowed) nextShared.add(provider.id);
    }
    this.options.pi.setSharedAuthProviders(nextShared);
    for (const id of nextShared) oauthRefreshIds.add(id);
    for (const id of this.appliedShared) {
      if (!nextShared.has(id)) oauthRefreshIds.add(id);
    }
    this.appliedShared = nextShared;

    // 2. 应用当前全部服务商
    for (const provider of providers) {
      const idLower = provider.id.toLowerCase();
      if (pluginIds.has(idLower)) continue;
      const binding = parseCredentialBinding(secrets[providerBindingSecretName(provider.id)]);
      const bindingOk = bindingMatchesProvider(binding, provider);
      const rawKey = bindingOk ? (secrets[providerKeyName(provider.id)]?.trim() ?? "") : "";
      const key = isCommandConfigString(rawKey) ? "" : rawKey;

      if (provider.kind === "builtin") {
        // 确保切换回内置时残留的自定义扩展已被注销
        if (runtime.getRegisteredProviderConfig(provider.id)) {
          runtime.unregisterProvider(provider.id);
        }
        if (key) await runtime.setRuntimeApiKey(provider.id, key);
        else await runtime.removeRuntimeApiKey(provider.id);
        continue;
      }

      // 严格 ID 分区：禁止自定义服务商覆盖任何内置/阻断服务商 ID
      if (builtinMap.has(provider.id) || STATIC_SDK_BUILTIN_IDS.has(idLower) || BLOCKED_SUBSCRIPTION_OAUTH_PROVIDERS.has(idLower)) {
        continue;
      }

      assertEngineSupportsProvider(runtime, provider);
      const extra = sanitizeProviderPublicExtra(provider.extra) ?? {};
      const secretHeaders = bindingOk ? parseSecretHeaders(secrets[providerHeadersSecretName(provider.id)]) : {};
      const secretModelHeaders = bindingOk
        ? parseSecretModelHeaders(secrets[providerModelHeadersSecretName(provider.id)])
        : {};
      const escapedProviderHeaders = escapeSdkHeaders(Object.keys(secretHeaders).length ? secretHeaders : undefined);

      const wasUsingOAuth = runtime.isUsingOAuth(provider.id);
      if (runtime.getRegisteredProviderConfig(provider.id)) {
        runtime.unregisterProvider(provider.id);
      }

      const isSharedOAuth = nextShared.has(provider.id);
      let stored: Credential | undefined;
      if (!key && bindingOk && !isSharedOAuth) {
        try {
          stored = await this.options.pi.readStoredCredential(provider.id);
        } catch {
          stored = undefined;
        }
      }
      const oauthAdmission = checkOAuthAdmission(provider.id, {
        kind: "custom",
        mode: isSharedOAuth ? "shared" : "copy",
        allowedSubscriptionOAuth: this.options.pi.allowedSubscriptionOAuth,
      });
      const useOAuth = (isSharedOAuth || stored?.type === "oauth") && oauthAdmission.allowed;
      let customOAuth: ProviderConfig["oauth"] | undefined;
      if (useOAuth) {
        // 纯自定义服务商不提供自动刷新端点，也绝不根据 extra.oauth 向任意地址发送 refresh token
        customOAuth = {
          name: provider.name,
          login: async () => {
            throw new Error(oauthReloginHint(provider.id, isSharedOAuth ? "shared" : "copy"));
          },
          refreshToken: async () => {
            throw new Error(
              isSharedOAuth
                ? `OAuth refresh failed for ${provider.id}: shared local pi credential is expired.`
                : `OAuth refresh failed for ${provider.id}: custom provider has no refresh endpoint.`,
            );
          },
          getApiKey: (cred) => cred.access,
        };
      }

      const escapedApiKey = key ? escapeSdkConfigLiteral(key) : "";
      const config: ProviderConfig = {
        ...extra,
        ...(escapedProviderHeaders ? { headers: escapedProviderHeaders } : {}),
        name: provider.name,
        baseUrl: provider.baseUrl,
        api: provider.api,
        ...(useOAuth
          ? (customOAuth ? { oauth: customOAuth } : {})
          : escapedApiKey
            ? { apiKey: escapedApiKey }
            : extra.authHeader !== true
              ? { apiKey: "" }
              : {}),
        models: engineModels(provider, thinking, secretModelHeaders),
      } as ProviderConfig;
      runtime.registerProvider(provider.id, config);
      if (useOAuth || wasUsingOAuth) oauthRefreshIds.add(provider.id);
    }

    // 3. 先完成 bridge 与插件的注册/注销，再写 models.json 并串行刷新，避免并发回滚 modelOverrides（Blocker 8）
    await this.options.pi.configureClaude(runtime, this.options.home, this.settings.settings.claude);
    await this.providerPlugins?.applyTo(runtime);

    const overridesUpdated = await this.applyBuiltinThinking(runtime);
    const refreshList = [...oauthRefreshIds];
    if (!overridesUpdated && refreshList.length) {
      await runtime.refresh({ allowNetwork: false, providers: refreshList });
    } else if (!overridesUpdated) {
      // 等待 registerProvider / unregisterProvider 触发的串行刷新队列排空（不发起网络请求）
      await runtime.refresh({ allowNetwork: false, providers: [] });
    }
  }

  /**
   * 内置服务商的思考档写进 HOB_HOME/system/engine/models.json（modelOverrides），写完显式非联网串行刷新。
   * 返回 true 表示刚执行了全量刷新。
   */
  private async applyBuiltinThinking(runtime: ModelRuntime): Promise<boolean> {
    const providers: Record<string, { modelOverrides: Record<string, { thinkingLevelMap: unknown }> }> = {};
    for (const provider of this.settings.settings.providers) {
      if (provider.kind !== "builtin") continue;
      const modelOverrides: Record<string, { thinkingLevelMap: unknown }> = {};
      for (const model of runtime.getProvider(provider.id)?.getModels() ?? []) {
        if (!model.reasoning) continue;
        const plan = thinkingPlan(
          model.id,
          true,
          this.settings.settings.models.thinking?.[`${provider.id}/${model.id}`],
          model.api,
        );
        modelOverrides[model.id] = { thinkingLevelMap: plan.map };
      }
      if (Object.keys(modelOverrides).length) providers[provider.id] = { modelOverrides };
    }
    const text = `${JSON.stringify({ providers }, null, 2)}\n`;
    if (text === this.appliedOverrides) return false;
    const path = this.options.pi.modelsPath;
    const dir = dirname(path);
    assertNotSymlink(dir, "引擎目录");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `.models.${randomBytes(12).toString("hex")}.tmp`);
    try {
      writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
      try {
        chmodSync(tmp, 0o600);
      } catch {
        // ignore on non-POSIX filesystems
      }
      renameSync(tmp, path);
    } catch (error) {
      try {
        unlinkSync(tmp);
      } catch {
        // ignore
      }
      throw error;
    }
    this.appliedOverrides = text;
    await runtime.refresh({ allowNetwork: false });
    return true;
  }

  /** 服务商变了：套进引擎、模型名单缓存失效。 */
  async apply(): Promise<void> {
    await this.applyTo(await this.options.pi.runtime());
    this.options.catalog.reset();
  }

  /**
   * 新建或改一个服务商。
   * - 显式区分保留 / 替换 / 清除：换类型或换目标源默认清理旧密钥与旧请求头；
   * - 所有请求头全部进 secrets.json，绝不落 settings.json；
   * - 禁止命令型 Key 与命令型请求头。
   */
  async put(id: string, body: unknown): Promise<ProvidersView> {
    return this.runSerialized(async () => {
      const bodyObj = isRecord(body) ? body : {};
      const rawKey = typeof bodyObj.key === "string" ? bodyObj.key : "";
      if (isCommandConfigString(rawKey)) {
        throw new Error("不支持命令型 API Key 配置（!command）。");
      }
      const key = rawKey.trim();
      const clearKey = bodyObj.clearKey === true;
      const clearHeaders = bodyObj.clearHeaders === true;
      const headersMode = bodyObj.headersMode === "replace" || bodyObj.headersMode === "clear" ? bodyObj.headersMode : undefined;

      const submittedHeaders = extractSubmittedHeaders(body);
      const next = checkProvider(id, body);
      const runtime = await this.options.pi.runtime();
      this.assertValidPartition(runtime, next);
      if (next.kind === "custom") {
        assertEngineSupportsProvider(runtime, next);
      }

      const existing = this.settings.settings.providers.find((provider) => provider.id === next.id);
      const kindChanged = Boolean(existing && existing.kind !== next.kind);
      const originChanged = Boolean(
        existing?.kind === "custom" &&
        next.kind === "custom" &&
        normalizedOriginOf(existing.baseUrl) !== normalizedOriginOf(next.baseUrl),
      );
      const identityChanged = kindChanged || originChanged;
      let savedNext: ProviderSettings = next;
      if (key || clearKey || identityChanged) {
        // 显式切到 API Key、清除 Key 或更换目标源/类型时，必须移除旧的共享本机 pi 引用
        const { authSource: _drop, ...withoutSource } = next;
        savedNext = withoutSource as ProviderSettings;
      } else if (existing?.authSource === "local-pi" && bodyObj.authSource === undefined) {
        // 未更改凭据来源的普通字段修改（如编辑模型列表）保留既有的共享本机 pi 引用
        savedNext = { ...next, authSource: "local-pi" };
      }

      this.settings.setProvider(savedNext);

      if (key) {
        writeSecret(this.options.home, providerKeyName(next.id), key);
        // 显式写入 API Key 时清掉旧的 OAuth 凭据与刷新失败记录
        await this.options.pi.deleteStoredCredential(next.id);
        this.oauthRefreshErrors.delete(next.id);
      } else if (clearKey || identityChanged) {
        // 换身份或换目标源且未提供新 Key：默认清掉旧 Key 与旧 OAuth，绝不把旧凭据接到新地址
        writeSecret(this.options.home, providerKeyName(next.id), "");
        await this.options.pi.deleteStoredCredential(next.id);
        this.oauthRefreshErrors.delete(next.id);
      }

      if (clearHeaders || headersMode === "clear" || identityChanged) {
        writeProviderSecretHeaders(this.options.home, next.id, submittedHeaders.providerHeaders);
        writeProviderSecretModelHeaders(this.options.home, next.id, submittedHeaders.modelHeaders);
      } else {
        if (submittedHeaders.providerHeadersSubmitted) {
          // 显式提交 headers 即替换而非残留合并
          writeProviderSecretHeaders(this.options.home, next.id, submittedHeaders.providerHeaders);
        }
        if (submittedHeaders.modelHeadersSubmitted || next.kind === "custom") {
          const existingModelHeaders = parseSecretModelHeaders(
            readSecrets(this.options.home)[providerModelHeadersSecretName(next.id)],
          );
          const nextModelIds = next.kind === "custom" ? new Set(next.models.map((m) => m.id)) : new Set<string>();
          const pruned: Record<string, Record<string, string>> = {};
          for (const [modelId, hdrs] of Object.entries(existingModelHeaders)) {
            if (nextModelIds.has(modelId)) pruned[modelId] = hdrs;
          }
          if (submittedHeaders.modelHeadersSubmitted) {
            for (const [modelId, hdrs] of Object.entries(submittedHeaders.modelHeaders ?? {})) {
              if (nextModelIds.has(modelId)) pruned[modelId] = hdrs;
            }
          }
          if (
            submittedHeaders.modelHeadersSubmitted ||
            Object.keys(pruned).length !== Object.keys(existingModelHeaders).length
          ) {
            writeProviderSecretModelHeaders(this.options.home, next.id, pruned);
          }
        }
      }

      writeCredentialBinding(this.options.home, next.id, bindingForProvider(next));
      await this.apply();
      await this.seedInitialRoster(next);
      return this.view();
    });
  }

  /** 还没有任何可用模型时，把刚保存的服务商模型自动加进可用模型，并补上未设置的默认对话/任务模型。 */
  private async seedInitialRoster(provider: ProviderSettings): Promise<void> {
    const current = this.settings.get();
    const prev = current.settings.models;
    const catalogModels = await this.options.catalog.get();
    const availableRefs = new Set(catalogModels.map((model) => model.ref));
    if (prev.roster.some((entry) => availableRefs.has(entry.ref))) return;
    const byId = new Map(catalogModels.filter((model) => model.provider === provider.id).map((model) => [model.id, model]));
    let picked: ModelInfo[] = [];
    if (provider.kind === "custom") {
      picked = provider.models.map((model) => byId.get(model.id)).filter((model): model is ModelInfo => Boolean(model));
    } else {
      const runtime = await this.options.pi.runtime();
      const first = this.modelsOf(provider, runtime)
        .map((model) => byId.get(model.id))
        .find((model): model is ModelInfo => Boolean(model));
      if (first) picked = [first];
    }
    if (!picked.length) return;
    const existingRefs = new Set(prev.roster.map((entry) => entry.ref));
    const added: RosterEntry[] = picked
      .filter((info) => !existingRefs.has(info.ref))
      .map((info) => ({
        ref: info.ref,
        note: "",
        scores: guessModelScores(info),
        scoresConfirmed: false,
        ...(info.reasoning ? { thinking: fitThinking(info.thinkingLevels, "medium") } : {}),
      }));
    if (!added.length) return;
    const roster = [...prev.roster, ...added];
    const firstRef = added[0]!.ref;
    const hasAvailable = (ref: string) => Boolean(ref) && availableRefs.has(ref);
    this.settings.patch(current.revision, {
      models: {
        roster,
        conversation: hasAvailable(prev.conversation.ref) ? prev.conversation : { ref: firstRef, thinking: prev.conversation.thinking },
        work: hasAvailable(prev.work.ref) ? prev.work : { ref: firstRef, thinking: prev.work.thinking },
      },
    });
  }

  /** 本机已有配置里能导入的服务商（只读来源文件，预览默认不读 process.env，不带 Key 明文）。 */
  private async importCandidates(
    options: {
      resolveEnvConsent?: Record<string, readonly string[]>;
      oauthMode?: ProviderOAuthMode;
      env?: NodeJS.ProcessEnv;
    } = {},
  ): Promise<{ source: string; candidates: ProviderImportCandidate[] }> {
    const runtime = await this.options.pi.runtime();
    const builtinMap = this.builtinCatalogMap(runtime);
    const pluginIds = this.pluginIds();
    const source = localPiDir(options.env ?? process.env);
    const oauthMode: ProviderOAuthMode = options.oauthMode === "copy" ? "copy" : "shared";
    const builtinOAuthIds = new Set(
      [...builtinMap.values()].filter((provider) => Boolean(provider.auth.oauth)).map((provider) => provider.id),
    );
    const builtinSubscriptionOAuthIds = new Set(
      [...builtinMap.values()]
        .filter((provider) => provider.auth.oauth?.isSubscription === true)
        .map((provider) => provider.id),
    );
    const allBuiltinIds = new Set<string>([...builtinMap.keys(), ...STATIC_SDK_BUILTIN_IDS]);
    return {
      source,
      candidates: listProviderImports({
        source,
        forbiddenDir: this.options.pi.engineDir,
        existing: new Set(this.settings.settings.providers.map((provider) => provider.id)),
        builtinIds: allBuiltinIds,
        pluginIds,
        builtinOAuthIds,
        builtinSubscriptionOAuthIds,
        allowedSubscriptionOAuth: this.options.pi.allowedSubscriptionOAuth,
        oauthMode,
        builtinModelCount: (id) => builtinMap.get(id)?.getModels().length ?? 0,
        ...(options.resolveEnvConsent ? { resolveEnvConsent: options.resolveEnvConsent } : {}),
        ...(options.env ? { env: options.env } : {}),
      }),
    };
  }

  /** 设置 → 服务商「从本机导入」的列表（预览模式：不求值宿主 process.env）。 */
  async importView(options: { oauthMode?: ProviderOAuthMode } = {}): Promise<ProviderImportView> {
    const { source, candidates } = await this.importCandidates({ oauthMode: options.oauthMode });
    return { source, items: candidates.map((candidate) => candidate.item) };
  }

  /**
   * 批量导入所选服务商：
   * 1. 全量预校验（auth.json 可读、环境变量白名单+同意、协议、分区、OAuth 准入）；
   * 2. 串行提交（OAuth 默认共享引用本机 pi auth.json、不复制凭据；复制模式受 oauth-policy 限制；清空旧 Key / 旧 OAuth / 旧请求头）；
   * 3. 任一步失败整体回滚设置、secrets 与 auth.json（CAS 保护不覆盖已轮换的新 OAuth 令牌）；
   * 4. 返回逐项导入结果（importResults）。
   */
  async importFromLocal(ids: string[], importOptions: ImportFromLocalOptions = {}): Promise<ProvidersView> {
    return this.runSerialized(async () => {
      const oauthMode: ProviderOAuthMode = importOptions.oauthMode === "copy" ? "copy" : "shared";
      // 预校验环境变量同意清单：拒绝非白名单变量
      if (importOptions.allowEnv) {
        for (const vars of Object.values(importOptions.allowEnv)) {
          for (const varName of vars) {
            if (!isAllowedImportEnvVar(varName)) {
              throw new Error(`环境变量 ${varName} 不在导入允许白名单内，已拒绝读取。`);
            }
          }
        }
      }

      // 预校验目标 auth.json 未损坏且非符号链接（文件不存在时直接通过，不会建文件）
      await this.options.pi.verifyAuthStoreReadable();

      const { candidates } = await this.importCandidates({
        resolveEnvConsent: importOptions.allowEnv,
        oauthMode,
        env: importOptions.env,
      });
      const candidateById = new Map(candidates.map((c) => [c.item.id, c]));
      const uniqueIds = [...new Set(ids)];
      const picked: ProviderImportCandidate[] = [];
      const skippedResults: ProviderImportResultItem[] = [];

      for (const reqId of uniqueIds) {
        const candidate = candidateById.get(reqId);
        if (!candidate || !candidate.item.selectable || !candidate.provider) {
          skippedResults.push({
            id: reqId,
            ok: false,
            status: "skipped",
            ...(candidate?.item.targetOrigin ? { targetOrigin: candidate.item.targetOrigin } : {}),
            error: candidate?.item.note ?? "该项目当前不可导入。",
          });
          continue;
        }
        picked.push(candidate);
      }

      if (!picked.length) {
        throw new Error("没有可导入的服务商：请选择状态为可导入的项目。");
      }

      const runtime = await this.options.pi.runtime();
      // Phase 1: 全量预校验（不改任何状态）
      for (const candidate of picked) {
        const validated = checkProvider(candidate.provider!.id, candidate.provider!);
        this.assertValidPartition(runtime, validated);
        assertEngineSupportsProvider(runtime, validated);
        if (candidate.sharedOAuth || candidate.oauth) {
          const admission = checkOAuthAdmission(validated.id, {
            kind: validated.kind,
            mode: candidate.sharedOAuth ? "shared" : "copy",
            isSubscriptionBuiltin:
              validated.kind === "builtin" && runtime.getProvider(validated.id)?.auth.oauth?.isSubscription === true,
            allowedSubscriptionOAuth: this.options.pi.allowedSubscriptionOAuth,
          });
          if (!admission.allowed) {
            throw new Error(`服务商「${validated.id}」的 OAuth 凭据未在允许名单内，已拒绝导入。`);
          }
        }
      }

      // Phase 2: 事务快照（仅针对受影响的 ID）
      const prevProviders = structuredClone(this.settings.settings.providers);
      const prevThinking = structuredClone(this.settings.settings.models.thinking);
      const prevSecrets = readSecrets(this.options.home);
      const prevAuth = new Map<string, Credential | undefined>();
      const writtenAuth = new Map<string, Credential | undefined>();
      const touchedAuthIds = new Set<string>();
      for (const candidate of picked) {
        const pid = candidate.item.id;
        prevAuth.set(pid, await this.options.pi.readRawStoredCredential(pid));
      }

      // Phase 3: 串行提交
      const thinking = { ...(this.settings.settings.models.thinking ?? {}) };
      try {
        for (const candidate of picked) {
          const pid = candidate.item.id;
          const provider = candidate.provider!;
          if (candidate.sharedOAuth) {
            // 共享引用本机 pi auth.json：只登记 authSource="local-pi"，绝不复制凭据到 Hob 引擎目录；
            // 同时清理旧复制副本（若有）和旧 API Key
            this.settings.setProvider({ ...provider, authSource: "local-pi" });
            if (prevAuth.get(pid) !== undefined) {
              await this.options.pi.deleteStoredCredential(pid);
              touchedAuthIds.add(pid);
              writtenAuth.set(pid, undefined);
            }
            if (prevSecrets[providerKeyName(pid)]) {
              writeSecret(this.options.home, providerKeyName(pid), "");
            }
            this.oauthRefreshErrors.delete(pid);
          } else if (candidate.oauth) {
            const { authSource: _drop, ...copyProvider } = provider;
            this.settings.setProvider(copyProvider as ProviderSettings);
            await this.options.pi.writeOAuthCredential(pid, candidate.oauth);
            touchedAuthIds.add(pid);
            writtenAuth.set(pid, structuredClone(candidate.oauth));
            writeSecret(this.options.home, providerKeyName(pid), "");
            this.oauthRefreshErrors.delete(pid);
          } else {
            // 非 OAuth 且新 Key 为空时必须清掉旧 Key（防止旧 Key 接到新地址）
            const { authSource: _drop, ...plainProvider } = provider;
            this.settings.setProvider(plainProvider as ProviderSettings);
            writeSecret(this.options.home, providerKeyName(pid), candidate.key ?? "");
            if (prevAuth.get(pid) !== undefined) {
              await this.options.pi.deleteStoredCredential(pid);
              touchedAuthIds.add(pid);
              writtenAuth.set(pid, undefined);
            }
            this.oauthRefreshErrors.delete(pid);
          }
          // 请求头全部覆写（不保留旧地址残留头）
          writeProviderSecretHeaders(this.options.home, pid, candidate.secretHeaders);
          writeProviderSecretModelHeaders(this.options.home, pid, candidate.secretModelHeaders);
          writeCredentialBinding(this.options.home, pid, bindingForProvider(provider));
          Object.assign(thinking, candidate.thinking ?? {});
        }
        if (Object.keys(thinking).length) {
          this.settings.patch(this.settings.get().revision, { models: { thinking } });
        }
        await this.apply();
      } catch (error) {
        // Phase 4: 回滚（绝不覆盖并发轮换出的新 OAuth 令牌）
        try {
          const currentIds = new Set(this.settings.settings.providers.map((p) => p.id));
          for (const cid of currentIds) {
            if (!prevProviders.some((p) => p.id === cid)) {
              this.settings.removeProvider(cid);
            }
          }
          for (const prev of prevProviders) {
            this.settings.setProvider(prev);
          }
          this.settings.patch(this.settings.get().revision, {
            models: { thinking: prevThinking ?? {} },
          });
        } catch {
          // best effort
        }
        for (const candidate of picked) {
          const pid = candidate.item.id;
          for (const secretKey of [
            providerKeyName(pid),
            providerHeadersSecretName(pid),
            providerModelHeadersSecretName(pid),
            providerBindingSecretName(pid),
          ]) {
            try {
              writeSecret(this.options.home, secretKey, prevSecrets[secretKey] ?? "");
            } catch {
              // best effort
            }
          }
          if (touchedAuthIds.has(pid)) {
            try {
              await this.options.pi.restoreStoredCredentialIfUnchanged(
                pid,
                writtenAuth.get(pid),
                prevAuth.get(pid),
              );
            } catch {
              // best effort
            }
          }
        }
        await this.apply().catch(() => undefined);
        throw error;
      }

      const importResults: ProviderImportResultItem[] = [
        ...picked.map((c) => ({
          id: c.item.id,
          ok: true,
          status: "imported" as const,
          ...(c.item.targetOrigin ? { targetOrigin: c.item.targetOrigin } : {}),
        })),
        ...skippedResults,
      ];
      const view = await this.view();
      return { ...view, importResults };
    });
  }

  /** 删服务商：Key、全部请求头、绑定元数据与引擎 auth.json 中的 OAuth 凭据一起删，名单里用到它的模型变成不可用。 */
  async remove(id: string): Promise<ProvidersView | undefined> {
    return this.runSerialized(async () => {
      if (!this.settings.removeProvider(id)) return undefined;
      writeSecret(this.options.home, providerKeyName(id), "");
      writeProviderSecretHeaders(this.options.home, id, undefined);
      writeProviderSecretModelHeaders(this.options.home, id, undefined);
      writeCredentialBinding(this.options.home, id, undefined);
      await this.options.pi.deleteStoredCredential(id);
      this.oauthRefreshErrors.delete(id);
      await this.apply();
      return this.view();
    });
  }

  /** 测试内置服务商使用实际模型请求；兼容接口使用模型列表（地址/协议变更后不携带旧凭据）。 */
  async testConnection(input: { kind?: unknown; id?: unknown; api?: unknown; baseUrl?: unknown; apiKey?: unknown }): Promise<void> {
    const id = trim(input.id).toLowerCase();
    const rawApiKey = typeof input.apiKey === "string" ? input.apiKey : "";
    if (isCommandConfigString(rawApiKey)) {
      throw new Error("不支持命令型 API Key 配置（!command）。");
    }
    if (input.kind === "custom") {
      await this.discover(input);
      return;
    }
    if (input.kind !== "builtin" || !id) throw new Error("请选择内置服务商。");
    const runtime = await this.options.pi.runtime();
    const builtinMap = this.builtinCatalogMap(runtime);
    if (!builtinMap.has(id)) throw new Error("请选择内置服务商。");

    const explicitKey = rawApiKey.trim();
    const existingBuiltin = this.settings.settings.providers.find(
      (provider) => provider.id === id && provider.kind === "builtin",
    );
    const savedKey = existingBuiltin ? providerKey(this.options.home, id) : "";
    const key = explicitKey || savedKey;
    const isSharedOAuth = !key && existingBuiltin?.authSource === "local-pi";

    let stored: Credential | undefined;
    if (!key) {
      if (isSharedOAuth) {
        const snapshot = await this.options.pi.readSharedAuthSnapshot({ strict: true });
        const readable = snapshot.status === "ok" || snapshot.status === "stale-fallback";
        stored = readable ? snapshot.credentials[id] : undefined;
        if (!stored) {
          throw new Error(sharedOAuthMissingError(id, snapshot));
        }
        if (!this.isBuiltinOAuthAdmitted(runtime, id, "shared")) {
          throw new Error(`服务商「${id}」的订阅 OAuth 凭据未在允许名单内，已禁止使用。`);
        }
      } else {
        stored = await this.options.pi.readStoredCredential(id);
        if (stored?.type === "oauth") {
          if (!this.isBuiltinOAuthAdmitted(runtime, id, "copy")) {
            throw new Error(`服务商「${id}」的订阅 OAuth 凭据未在允许名单内，已禁止使用。`);
          }
        }
      }
    }
    const isOAuth = isSharedOAuth || stored?.type === "oauth";
    const provider = runtime.getProvider(id);
    const model = provider?.getModels().find((item) => item.id && item.baseUrl && !item.baseUrl.includes("{"));
    if (!model) throw new Error("该服务商没有可用的测试模型或需要额外配置。");
    try {
      const result = await runtime.completeSimple(
        model,
        { messages: [{ role: "user", content: "Hi", timestamp: Date.now() }] },
        { ...(key ? { apiKey: key } : {}), maxTokens: 16, signal: AbortSignal.timeout(DISCOVER_TIMEOUT_MS) },
      );
      if (result.stopReason === "error" || result.stopReason === "aborted") {
        throw new Error(result.errorMessage || "请求未完成。");
      }
      if (isOAuth) this.oauthRefreshErrors.delete(id);
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      if (isOAuth && isOAuthRefreshError(raw)) {
        const hint = oauthReloginHint(id, isSharedOAuth ? "shared" : "copy");
        this.recordOAuthRefreshFailure(id, hint);
        throw new Error(hint);
      }
      throw new Error(`连接测试失败：${mapBuiltinTestError(error)}`);
    }
  }

  /**
   * 从兼容接口拉模型列表：
   * - 凭据严格绑定到已保存自定义服务商的 kind / protocol / normalized origin：改了地址或协议默认不携带旧凭据；
   * - 拒绝跨域重定向与 HTTPS 降级；
   * - 所有上游错误统一映射为安全错误摘要，不回传上游原文。
   */
  async discover(input: { api?: unknown; baseUrl?: unknown; apiKey?: unknown; id?: unknown }): Promise<DiscoveredModels> {
    const api = trim(input.api) as ProviderApi;
    if (!api) {
      throw new Error("请先选择协议：OpenAI 兼容、Anthropic 兼容或 Google 兼容。");
    }
    const checkedUrl = validateProviderBaseUrl(trim(input.baseUrl));
    const baseUrl = checkedUrl.baseUrl;
    if (!LISTABLE.includes(api)) {
      throw new Error("该协议不支持获取模型列表，请手动填写模型 ID。");
    }
    const rawInputKey = typeof input.apiKey === "string" ? input.apiKey : "";
    if (isCommandConfigString(rawInputKey)) {
      throw new Error("不支持命令型 API Key 配置（!command）。");
    }
    const explicitKey = rawInputKey.trim();
    const id = trim(input.id).toLowerCase();

    // 只有当 id 对应已保存的 custom 服务商，且规范化目标源 + 协议 + 绑定记录全部匹配时，才携带已存凭据
    const existing = id
      ? this.settings.settings.providers.find((provider) => provider.id === id && provider.kind === "custom")
      : undefined;
    const secrets = id ? readSecrets(this.options.home) : {};
    const binding = id ? parseCredentialBinding(secrets[providerBindingSecretName(id)]) : undefined;
    const canCarryStoredCredentials = Boolean(
      existing &&
      existing.kind === "custom" &&
      normalizedOriginOf(existing.baseUrl) === checkedUrl.origin &&
      (existing.api === api || existing.models.some((m) => trim(m.extra?.api) === api)) &&
      bindingMatchesProvider(binding, existing),
    );

    let key = explicitKey || (canCarryStoredCredentials ? (secrets[providerKeyName(id)]?.trim() ?? "") : "");
    const savedSecretHeaders = canCarryStoredCredentials ? parseSecretHeaders(secrets[providerHeadersSecretName(id)]) : {};
    const isSharedOAuth = !key && canCarryStoredCredentials && existing?.authSource === "local-pi";
    let stored: Credential | undefined;
    if (!key && canCarryStoredCredentials) {
      if (isSharedOAuth) {
        const snapshot = await this.options.pi.readSharedAuthSnapshot({ strict: true });
        const readable = snapshot.status === "ok" || snapshot.status === "stale-fallback";
        stored = readable ? snapshot.credentials[id] : undefined;
        if (!stored) {
          throw new Error(sharedOAuthMissingError(id, snapshot));
        }
      } else {
        stored = await this.options.pi.readStoredCredential(id);
      }
    }
    const storedOAuth = stored?.type === "oauth" ? stored : undefined;
    const isOAuth = isSharedOAuth || Boolean(storedOAuth);
    let oauthHeaders: Record<string, string> | undefined;
    if (storedOAuth) {
      const admission = checkOAuthAdmission(id, {
        kind: "custom",
        mode: isSharedOAuth ? "shared" : "copy",
        allowedSubscriptionOAuth: this.options.pi.allowedSubscriptionOAuth,
      });
      if (!admission.allowed) {
        throw new Error(`服务商「${id}」的 OAuth 凭据未在允许名单内，已禁止使用。`);
      }
      try {
        const runtime = await this.options.pi.runtime();
        const resolved = await runtime.getAuth(id);
        if (resolved?.auth.apiKey) {
          key = resolved.auth.apiKey;
        }
        if (resolved?.auth.headers) {
          oauthHeaders = stringRecord(resolved.auth.headers);
        }
        if (!key && !oauthHeaders) {
          key = storedOAuth.access.trim();
        }
      } catch (error) {
        const raw = error instanceof Error ? error.message : String(error);
        if (isOAuthRefreshError(raw)) {
          const hint = oauthReloginHint(id, isSharedOAuth ? "shared" : "copy");
          this.recordOAuthRefreshFailure(id, hint);
          throw new Error(hint);
        }
        throw new Error(`连接测试失败：${mapBuiltinTestError(error)}`);
      }
    }

    const startUrl = api === "anthropic-messages" ? `${baseUrl}/v1/models` : `${baseUrl}/models`;
    let headers: Record<string, string> = mergeHeaders(savedSecretHeaders, oauthHeaders) ?? {};
    if (api === "anthropic-messages") {
      if (!hasHeaderCaseInsensitive(headers, "anthropic-version")) {
        headers = { ...headers, "anthropic-version": "2023-06-01" };
      }
      if (key) headers = mergeHeaders(headers, { "x-api-key": key }) ?? {};
    } else if (api === "google-generative-ai") {
      if (key) headers = mergeHeaders(headers, { "x-goog-api-key": key }) ?? {};
    } else if (key) {
      headers = mergeHeaders(headers, { authorization: `Bearer ${key}` }) ?? {};
    }

    const fetchImpl = this.options.fetchImpl ?? fetch;
    let currentUrl = new URL(startUrl);
    let response: Response | undefined;
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      try {
        response = await fetchImpl(currentUrl.toString(), {
          headers,
          redirect: "manual",
          signal: AbortSignal.timeout(DISCOVER_TIMEOUT_MS),
        });
      } catch (error) {
        throw new Error(mapNetworkError(baseUrl, error));
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location")?.trim();
        if (!location) {
          throw new Error(`${baseUrl} 返回了无效重定向，已拒绝继续请求。`);
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          throw new Error(`${baseUrl} 返回了无效重定向，已拒绝继续请求。`);
        }
        if (currentUrl.protocol === "https:" && nextUrl.protocol !== "https:") {
          throw new Error(`${baseUrl} 返回了 HTTPS 降级重定向，已拒绝继续请求。`);
        }
        if (nextUrl.origin !== currentUrl.origin) {
          throw new Error(`${baseUrl} 返回了跨域重定向，已拒绝携带凭据继续请求。`);
        }
        if (hop === MAX_REDIRECT_HOPS) {
          throw new Error(`${baseUrl} 重定向次数过多，已拒绝继续请求。`);
        }
        currentUrl = nextUrl;
        continue;
      }
      break;
    }
    if (!response) {
      throw new Error(`无法连接 ${baseUrl}：网络请求失败。`);
    }

    // 读取响应体，但绝不在错误分支把上游原文直接透传给调用方
    const text = await response.text().catch(() => "");
    const hasAuth =
      Boolean(key) ||
      Object.keys(savedSecretHeaders).length > 0 ||
      Boolean(oauthHeaders && Object.keys(oauthHeaders).length > 0) ||
      isOAuth;

    if (response.status === 401 || response.status === 403) {
      if (!hasAuth) {
        throw new Error(`${baseUrl} 需要认证（${response.status}），请填写 API Key 后重试。`);
      }
      throw new Error(`${baseUrl} 拒绝该认证凭据（${response.status}），请检查 API Key 或重新导入凭据。`);
    }
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      throw new Error(
        `${baseUrl} 未提供模型列表接口（${response.status}）：请手动填写模型 ID。`,
      );
    }
    if (response.status === 429) {
      throw new Error(`${baseUrl} 请求过于频繁（429），请稍后重试。`);
    }
    if (!response.ok) {
      throw new Error(`${baseUrl} 返回状态码 ${response.status}。`);
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(`${baseUrl} 返回的内容不是模型列表：请检查服务地址是否需要包含 /v1。`);
    }
    const models = discoveredModels(body).map((model) => api === "google-generative-ai" ? { ...model, id: model.id.replace(/^models\//, "") } : model);
    if (!models.length) throw new Error(`${baseUrl} 未返回可用模型：请手动填写模型 ID。`);
    if (isOAuth) this.oauthRefreshErrors.delete(id);
    return { models };
  }
}
