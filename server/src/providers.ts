// 服务商：设置里只放不敏感的部分，Key 存 HOB_HOME/secrets.json（键名 provider:<id>），任何接口都不回显。
// 内置服务商（引擎自带模型目录）只填 Key；兼容接口带上地址、协议和模型列表，注册进引擎。
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { getApiProvider, getApiProviders } from "@earendil-works/pi-ai/compat";
import { radiusProvider } from "@earendil-works/pi-ai/providers/radius";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ProviderConfig, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type {
  CustomProviderSettings,
  DiscoveredModels,
  ModelInfo,
  ModelThinkingView,
  ProviderApi,
  ProviderImportView,
  ProviderModelSetting,
  ProviderSettings,
  ProviderView,
  ProvidersView,
  RosterEntry,
  ThinkingLevelMapSetting,
} from "../../shared/types.ts";
import {
  listProviderImports,
  localPiDir,
  oauthStatusFromCredential,
  splitAuthHeaders,
  type ProviderImportCandidate,
} from "./imports.ts";
import { guessModelScores } from "../../shared/model-note.ts";
import { thinkingPlan } from "../../shared/thinking.ts";
import { fitThinking, type ModelCatalog } from "./models.ts";
import type { PiHost } from "./pi.ts";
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

/** 兼容接口能列模型的协议：OpenAI 系打 /models，Anthropic 系打 /v1/models。 */
const LISTABLE: ProviderApi[] = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"];

const DISCOVER_TIMEOUT_MS = 15_000;
const SLUG = /^[a-z0-9][a-z0-9._-]*$/;
/** 兼容接口没填的元数据用这些值：引擎要求每个字段都有。 */
const DEFAULT_CONTEXT = 128_000;
const DEFAULT_MAX_TOKENS = 8_192;

/** secrets.json 里一个服务商的 Key 叫什么。 */
export function providerKeyName(id: string): string {
  return `provider:${id}`;
}

/** secrets.json 里一个服务商的鉴权类请求头叫什么（JSON 对象）。 */
export function providerHeadersSecretName(id: string): string {
  return `provider-headers:${id}`;
}

/** secrets.json 里一个服务商的模型级鉴权类请求头叫什么（按模型 id 分组的 JSON 对象）。 */
export function providerModelHeadersSecretName(id: string): string {
  return `provider-model-headers:${id}`;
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
    return stringRecord(JSON.parse(raw)) ?? {};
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
      if (headers) out[modelId] = headers;
    }
    return out;
  } catch {
    return {};
  }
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

/** 剥离 extra.headers 里的鉴权类头，保证 settings.json 绝不落明文凭据；compat 与普通头原样保留。 */
function sanitizeExtra(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, unknown> = { ...raw };
  if ("headers" in out) {
    const split = splitAuthHeaders(out.headers);
    if (split.plain) out.headers = split.plain;
    else delete out.headers;
  }
  return Object.keys(out).length ? out : undefined;
}

function extractSubmittedAuthHeaders(raw: unknown): {
  providerHeaders?: Record<string, string>;
  modelHeaders?: Record<string, Record<string, string>>;
} {
  if (!isRecord(raw)) return {};
  const providerHeaders = isRecord(raw.extra) ? splitAuthHeaders(raw.extra.headers).secret : undefined;
  const modelHeaders: Record<string, Record<string, string>> = {};
  if (Array.isArray(raw.models)) {
    for (const entry of raw.models) {
      if (!isRecord(entry)) continue;
      const modelId = trim(entry.id);
      if (!modelId || !isRecord(entry.extra)) continue;
      const secret = splitAuthHeaders(entry.extra.headers).secret;
      if (secret) modelHeaders[modelId] = secret;
    }
  }
  return {
    ...(providerHeaders ? { providerHeaders } : {}),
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
  const baseUrl = raw.replace(/\/+$/, "");
  if (!baseUrl) throw new Error("请填写服务地址，如 http://127.0.0.1:8080/v1。");
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error("服务地址无效：需以 http:// 或 https:// 开头。");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("服务地址协议无效：仅支持 http:// 或 https://。");
  }
  return baseUrl;
}

function checkModelList(raw: unknown): ProviderModelSetting[] {
  if (!Array.isArray(raw) || !raw.length) throw new Error("兼容接口至少需要一个模型。");
  const models: ProviderModelSetting[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const item = (entry ?? {}) as Record<string, unknown>;
    const id = trim(item.id);
    if (!id) throw new Error("存在未填写 ID 的模型。");
    if (seen.has(id)) throw new Error(`模型重复：${id}。`);
    seen.add(id);
    const name = trim(item.name);
    const input = Array.isArray(item.input)
      ? item.input.filter((kind): kind is "text" | "image" => kind === "text" || kind === "image")
      : [];
    const contextWindow = Number(item.contextWindow);
    const maxTokens = Number(item.maxTokens);
    const extra = sanitizeExtra(item.extra);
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

/** 一个服务商的设置：不合法就抛错，界面把原因原样显示。 */
export function checkProvider(id: string, raw: unknown): ProviderSettings {
  const slug = trim(id).toLowerCase();
  if (!SLUG.test(slug)) throw new Error("服务商标识无效：只能包含小写字母、数字、点和短横线，如 my-proxy。");
  const input = (raw ?? {}) as Record<string, unknown>;
  if (input.kind === "builtin") return { kind: "builtin", id: slug };
  if (input.kind !== "custom") throw new Error("服务商类型无效：可选值为内置服务商或兼容接口。");
  const name = trim(input.name);
  if (!name) throw new Error("请填写兼容接口名称，如「我的代理」。");
  const api = trim(input.api) as ProviderApi;
  if (!api) {
    throw new Error("请填写协议，如 openai-completions 或 anthropic-messages。");
  }
  const extra = sanitizeExtra(input.extra);
  const custom: CustomProviderSettings = {
    kind: "custom",
    id: slug,
    name,
    api,
    baseUrl: checkBaseUrl(trim(input.baseUrl)),
    models: checkModelList(input.models),
    ...(extra ? { extra } : {}),
  };
  return custom;
}

/** 兼容接口的模型 → 引擎要的模型配置：extra 原样透传，鉴权类 headers 从 secrets 合并回去，Hob 管的几项排在后面（包括思考档）。 */
export function engineModels(
  provider: CustomProviderSettings,
  thinking: Record<string, ThinkingLevelMapSetting> | undefined,
  secretModelHeaders?: Record<string, Record<string, string>>,
): ProviderModelConfig[] {
  return provider.models.map((model) => {
    const reasoning = model.reasoning === true;
    const plan = thinkingPlan(model.id, reasoning, thinking?.[`${provider.id}/${model.id}`], provider.api);
    const extra = isRecord(model.extra) ? { ...model.extra } : {};
    const plainHeaders = stringRecord(extra.headers);
    delete extra.headers;
    const mergedHeaders = mergeHeaders(plainHeaders, secretModelHeaders?.[model.id]);
    return {
      ...extra,
      ...(mergedHeaders ? { headers: mergedHeaders } : {}),
      id: model.id,
      name: model.name?.trim() || model.id,
      input: model.input?.length ? model.input : ["text"],
      reasoning,
      contextWindow: model.contextWindow ?? DEFAULT_CONTEXT,
      maxTokens: model.maxTokens ?? DEFAULT_MAX_TOKENS,
      cost: { input: 0, output: 0 },
      // 会推理的模型写 Hob 算好的稀疏档位表：改过的字符、要开的 xhigh/max、删掉的档写 null
      ...(reasoning ? { thinkingLevelMap: plan.map } : {}),
    } as ProviderModelConfig;
  });
}

function detailOf(body: string): string {
  const text = body.trim();
  if (!text) return "";
  try {
    const parsed = JSON.parse(text) as { error?: unknown; message?: unknown };
    const error = parsed.error;
    if (typeof error === "string") return `：${error}`;
    if (error && typeof error === "object") {
      const message = (error as { message?: unknown }).message;
      if (typeof message === "string") return `：${message}`;
    }
    if (typeof parsed.message === "string") return `：${parsed.message}`;
  } catch {
    // 不是 JSON：给一小段原话
  }
  const clean = text.replace(/\s+/g, " ");
  return `：${clean.length > 200 ? `${clean.slice(0, 199)}…` : clean}`;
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

export interface ProviderServiceOptions {
  home: string;
  settings: SettingsStore;
  pi: PiHost;
  catalog: ModelCatalog;
  /** 测试注入假服务器 */
  fetchImpl?: typeof fetch;
}

/**
 * 服务商的读写与引擎接线：设置里存不敏感的，Key 存 secrets.json；
 * 每次变动都套进引擎，并让模型名单缓存失效。
 */
export class ProviderService {
  /** 已经套进引擎的服务商（删掉的要清掉，不然 Key 和模型会留在引擎里）。 */
  private applied = new Map<string, ProviderSettings["kind"]>();
  /** 上次写给引擎的 modelOverrides（内置服务商的思考档），没变就不重写、不刷新引擎配置。 */
  private appliedOverrides?: string;
  /** 最近一次 OAuth 自动刷新失败的提示（按服务商 id，不含令牌明文；重新导入、删除或调用成功后清除）。 */
  private oauthRefreshErrors = new Map<string, string>();
  private providerPlugins?: ProviderPluginManager;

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

  private get settings(): SettingsStore {
    return this.options.settings;
  }

  private async views(): Promise<ProviderView[]> {
    const secrets = readSecrets(this.options.home);
    return Promise.all(
      this.settings.settings.providers.map(async (provider) => {
        const keyConfigured = Boolean(secrets[providerKeyName(provider.id)]?.trim());
        if (keyConfigured) {
          return { ...provider, keyConfigured };
        }
        const stored = await this.options.pi.readStoredCredential(provider.id);
        if (stored?.type !== "oauth") {
          return { ...provider, keyConfigured };
        }
        const status = oauthStatusFromCredential(stored);
        if (!status.expired) this.oauthRefreshErrors.delete(provider.id);
        const refreshError = this.oauthRefreshErrors.get(provider.id);
        return {
          ...provider,
          keyConfigured,
          oauth: {
            ...status,
            ...(refreshError ? { refreshFailed: true, error: refreshError } : {}),
          },
        };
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
        // 空串 = 没改过，按服务商协议的默认
        levels: plan.levels.map((level) => ({ level, text: plan.chars[level] ?? "" })),
        custom: custom !== undefined,
      };
    });
  }

  /** 一个服务商的模型（兼容接口用自己存的，内置服务商用引擎目录）。 */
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
        api: provider.api,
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
    const customIds = new Set(
      settings.providers.filter((provider) => provider.kind === "custom").map((provider) => provider.id),
    );
    const pluginIds = this.providerPlugins?.registeredHobProviderIds() ?? new Set<string>();
    const builtin = runtime
      .getProviders()
      .filter((provider) => provider.id !== "claude-bridge" && !customIds.has(provider.id) && !pluginIds.has(provider.id))
      .map((provider) => ({
        id: provider.id,
        name: provider.name,
        supportsApiKey: Boolean(provider.auth.apiKey),
        supportsOAuth: Boolean(provider.auth.oauth),
      }))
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
      providers: await this.views(),
      ...(pluginSummary?.summaries.length ? { pluginProviders: pluginSummary.summaries } : {}),
      builtin,
      settings: this.settings.get(),
      models,
    };
  }

  /** 把设置里的服务商套进引擎：内置的设/清 Key，兼容接口注册/注销。 */
  async applyTo(runtime: ModelRuntime): Promise<void> {
    const providers = this.settings.settings.providers;
    const current = new Map(providers.map((provider) => [provider.id, provider.kind]));
    for (const [id, kind] of this.applied) {
      if (current.has(id)) continue;
      if (kind === "custom") runtime.unregisterProvider(id);
      else await runtime.removeRuntimeApiKey(id);
    }
    this.applied = current;
    const thinking = this.settings.settings.models.thinking;
    const secrets = readSecrets(this.options.home);
    const customOAuthRefreshIds: string[] = [];
    for (const provider of providers) {
      const key = secrets[providerKeyName(provider.id)]?.trim() ?? "";
      if (provider.kind === "builtin") {
        if (key) await runtime.setRuntimeApiKey(provider.id, key);
        else await runtime.removeRuntimeApiKey(provider.id);
        continue;
      }
      assertEngineSupportsProvider(runtime, provider);
      const extra = isRecord(provider.extra) ? { ...provider.extra } : {};
      const extraOAuth = extra.oauth;
      delete extra.oauth;
      const plainHeaders = stringRecord(extra.headers);
      delete extra.headers;
      const secretHeaders = parseSecretHeaders(secrets[providerHeadersSecretName(provider.id)]);
      const secretModelHeaders = parseSecretModelHeaders(secrets[providerModelHeadersSecretName(provider.id)]);
      const mergedHeaders = mergeHeaders(plainHeaders, secretHeaders);
      const wasUsingOAuth = runtime.isUsingOAuth(provider.id);
      if (runtime.getRegisteredProviderConfig(provider.id)) {
        runtime.unregisterProvider(provider.id);
      }
      const stored = !key ? await this.options.pi.readStoredCredential(provider.id) : undefined;
      const useStoredOAuth = stored?.type === "oauth";
      let customOAuth: ProviderConfig["oauth"] | undefined;
      if (useStoredOAuth && !runtime.getProvider(provider.id)?.auth.oauth) {
        if (extraOAuth === "radius") {
          const radiusOAuth = radiusProvider({
            id: provider.id,
            name: provider.name,
            gateway: provider.baseUrl.replace(/\/v1\/?$/u, ""),
          }).auth.oauth;
          if (radiusOAuth) {
            customOAuth = {
              name: provider.name,
              login: async () => {
                throw new Error(oauthReloginHint(provider.id));
              },
              refreshToken: async (cred, signal) => radiusOAuth.refresh({ ...cred, type: "oauth" }, signal),
              getApiKey: (cred) => cred.access,
            };
          }
        }
        if (!customOAuth) {
          // 纯自定义服务商在引擎侧默认没有 provider.auth.oauth；挂载最小 OAuth 适配器，
          // 让 pi-ai 在令牌未过期时从 auth.json 注入 access token，过期需要刷新时给出明确的重登提示。
          customOAuth = {
            name: provider.name,
            login: async () => {
              throw new Error(oauthReloginHint(provider.id));
            },
            refreshToken: async () => {
              throw new Error(`OAuth refresh failed for ${provider.id}: custom provider has no refresh endpoint.`);
            },
            getApiKey: (cred) => cred.access,
          };
        }
      }
      const config: ProviderConfig = {
        // 服务商级字段（compat、headers、authHeader…）原样透传给引擎，鉴权头从 secrets 合并，Hob 管的几项排在后面
        ...extra,
        ...(mergedHeaders ? { headers: mergedHeaders } : {}),
        name: provider.name,
        baseUrl: provider.baseUrl,
        api: provider.api,
        ...(useStoredOAuth
          ? (customOAuth ? { oauth: customOAuth } : {})
          : key
            ? { apiKey: key }
            : extra.authHeader !== true
              ? { apiKey: "" }
              : {}),
        models: engineModels(provider, thinking, secretModelHeaders),
      } as ProviderConfig;
      runtime.registerProvider(provider.id, config);
      if (useStoredOAuth || wasUsingOAuth) customOAuthRefreshIds.push(provider.id);
    }
    if (customOAuthRefreshIds.length) {
      await runtime.refresh({ allowNetwork: false, providers: customOAuthRefreshIds });
    }
    await this.applyBuiltinThinking(runtime);
    await this.options.pi.configureClaude(runtime, this.options.home, this.settings.settings.claude);
    await this.providerPlugins?.applyTo(runtime);
  }

  /**
   * 内置服务商的思考档只能走引擎的 models.json（modelOverrides），写完刷新一次引擎配置。
   * 文件在 Hob 自己的引擎目录里（HOB_HOME/engine/models.json），不读也不写别的工具的配置。
   */
  private async applyBuiltinThinking(runtime: ModelRuntime): Promise<void> {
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
    if (text === this.appliedOverrides) return;
    const path = this.options.pi.modelsPath;
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, text);
    renameSync(tmp, path);
    this.appliedOverrides = text;
    await runtime.refresh();
  }

  /** 服务商变了：套进引擎、模型名单缓存失效。 */
  async apply(): Promise<void> {
    await this.applyTo(await this.options.pi.runtime());
    this.options.catalog.reset();
  }

  /** 新建或改一个服务商。Key 可选，留空就沿用已存的。 */
  async put(id: string, body: unknown): Promise<ProvidersView> {
    const submittedHeaders = extractSubmittedAuthHeaders(body);
    const next = checkProvider(id, body);
    if (next.kind === "custom") {
      assertEngineSupportsProvider(await this.options.pi.runtime(), next);
    }
    const key = trim((body as { key?: unknown } | undefined)?.key);
    this.settings.setProvider(next);
    if (key) {
      writeSecret(this.options.home, providerKeyName(next.id), key);
      // 显式写入 API Key 时清掉旧的 OAuth 凭据，避免残留过期令牌
      await this.options.pi.deleteStoredCredential(next.id);
      this.oauthRefreshErrors.delete(next.id);
    }
    if (submittedHeaders.providerHeaders) {
      const existing = providerSecretHeaders(this.options.home, next.id);
      writeProviderSecretHeaders(this.options.home, next.id, mergeHeaders(existing, submittedHeaders.providerHeaders));
    }
    if (submittedHeaders.modelHeaders) {
      const existing = parseSecretModelHeaders(readSecrets(this.options.home)[providerModelHeadersSecretName(next.id)]);
      const merged: Record<string, Record<string, string>> = { ...existing };
      for (const [modelId, headers] of Object.entries(submittedHeaders.modelHeaders)) {
        const nextHeaders = mergeHeaders(merged[modelId], headers);
        if (nextHeaders) merged[modelId] = nextHeaders;
      }
      writeProviderSecretModelHeaders(this.options.home, next.id, merged);
    }
    await this.apply();
    await this.seedInitialRoster(next);
    return this.view();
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

  /** 本机已有配置里能导入的服务商（只读来源文件，不带 Key 明文）。 */
  private async importCandidates(): Promise<{ source: string; candidates: ProviderImportCandidate[] }> {
    const runtime = await this.options.pi.runtime();
    const customIds = new Set(
      this.settings.settings.providers.filter((provider) => provider.kind === "custom").map((provider) => provider.id),
    );
    const builtin = new Map(
      runtime
        .getProviders()
        .filter((provider) => provider.id !== "claude-bridge" && !customIds.has(provider.id))
        .map((provider) => [provider.id, provider] as const),
    );
    const source = localPiDir();
    const builtinOAuthIds = new Set(
      [...builtin.values()].filter((provider) => Boolean(provider.auth.oauth)).map((provider) => provider.id),
    );
    return {
      source,
      candidates: listProviderImports({
        source,
        existing: new Set(this.settings.settings.providers.map((provider) => provider.id)),
        builtinIds: new Set(builtin.keys()),
        builtinOAuthIds,
        builtinModelCount: (id) => builtin.get(id)?.getModels().length ?? 0,
      }),
    };
  }

  /** 设置 → 服务商「从本机导入」的列表。 */
  async importView(): Promise<ProviderImportView> {
    const { source, candidates } = await this.importCandidates();
    return { source, items: candidates.map((candidate) => candidate.item) };
  }

  /** 导入所选的服务商：同 id 覆盖，Key 与鉴权头进 secrets.json，OAuth 凭据原样写进引擎 auth.json（0600），然后套进引擎。 */
  async importFromLocal(ids: string[]): Promise<ProvidersView> {
    const { candidates } = await this.importCandidates();
    const wanted = new Set(ids);
    const picked = candidates.filter(
      (candidate) => candidate.item.selectable && wanted.has(candidate.item.id) && candidate.provider !== undefined,
    );
    if (!picked.length) throw new Error("没有可导入的服务商：请选择状态为可导入的项目。");
    const runtime = await this.options.pi.runtime();
    for (const candidate of picked) {
      assertEngineSupportsProvider(runtime, candidate.provider!);
    }
    const thinking = { ...(this.settings.settings.models.thinking ?? {}) };
    for (const candidate of picked) {
      this.settings.setProvider(candidate.provider!);
      if (candidate.oauth) {
        // OAuth 凭据原样写入 Hob 引擎 auth.json（0600），绝不写进 settings.json 或 secrets.json；
        // 同时清理旧的同 id API Key，避免 runtime override 覆盖 auth.json 的 OAuth 凭据。
        await this.options.pi.writeOAuthCredential(candidate.item.id, candidate.oauth);
        writeSecret(this.options.home, providerKeyName(candidate.item.id), "");
        this.oauthRefreshErrors.delete(candidate.item.id);
      } else {
        if (candidate.key) writeSecret(this.options.home, providerKeyName(candidate.item.id), candidate.key);
        await this.options.pi.deleteStoredCredential(candidate.item.id);
        this.oauthRefreshErrors.delete(candidate.item.id);
      }
      writeProviderSecretHeaders(this.options.home, candidate.item.id, candidate.secretHeaders);
      writeProviderSecretModelHeaders(this.options.home, candidate.item.id, candidate.secretModelHeaders);
      Object.assign(thinking, candidate.thinking ?? {});
    }
    // 导入带过来的思考档只在这一次复制进 Hob 设置，之后和本机再无关系
    if (Object.keys(thinking).length) {
      this.settings.patch(this.settings.get().revision, { models: { thinking } });
    }
    await this.apply();
    return this.view();
  }

  /** 删服务商：Key、鉴权头与引擎 auth.json 中的 OAuth 凭据一起删，名单里用到它的模型变成不可用（不连带删名单）。 */
  async remove(id: string): Promise<ProvidersView | undefined> {
    if (!this.settings.removeProvider(id)) return undefined;
    writeSecret(this.options.home, providerKeyName(id), "");
    writeProviderSecretHeaders(this.options.home, id, undefined);
    writeProviderSecretModelHeaders(this.options.home, id, undefined);
    await this.options.pi.deleteStoredCredential(id);
    this.oauthRefreshErrors.delete(id);
    await this.apply();
    return this.view();
  }

  /** 测试内置服务商使用实际模型请求；兼容接口使用模型列表（无 Key 时不带 Authorization 直接试）。 */
  async testConnection(input: { kind?: unknown; id?: unknown; api?: unknown; baseUrl?: unknown; apiKey?: unknown }): Promise<void> {
    const id = trim(input.id).toLowerCase();
    if (input.kind === "custom") {
      const key = trim(input.apiKey) || (id ? providerKey(this.options.home, id) : "");
      const stored = !key && id ? await this.options.pi.readStoredCredential(id) : undefined;
      const secretValues = [
        key,
        ...(stored?.type === "oauth" ? [stored.access, stored.refresh] : []),
        ...(id ? Object.values(providerSecretHeaders(this.options.home, id)) : []),
      ];
      try {
        await this.discover(input);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(hideSecrets(reason, secretValues));
      }
      return;
    }
    if (input.kind !== "builtin" || !id) throw new Error("请选择内置服务商。");
    const key = trim(input.apiKey) || providerKey(this.options.home, id);
    const stored = !key ? await this.options.pi.readStoredCredential(id) : undefined;
    const isOAuth = stored?.type === "oauth";
    const secretValues = [
      key,
      ...(stored?.type === "oauth" ? [stored.access, stored.refresh] : []),
    ];
    const runtime = await this.options.pi.runtime();
    const provider = runtime.getProvider(id);
    const model = provider?.getModels().find((item) => item.id && item.baseUrl && !item.baseUrl.includes("{"));
    if (!model) throw new Error("该服务商没有可用的测试模型或需要额外配置。");
    try {
      const result = await runtime.completeSimple(
        model,
        { messages: [{ role: "user", content: "Hi", timestamp: Date.now() }] },
        { ...(key ? { apiKey: key } : {}), maxTokens: 16, signal: AbortSignal.timeout(DISCOVER_TIMEOUT_MS) },
      );
      if (result.stopReason === "error" || result.stopReason === "aborted") throw new Error(result.errorMessage || "请求未完成。");
      if (isOAuth) this.oauthRefreshErrors.delete(id);
    } catch (error) {
      const reason = hideSecrets(error instanceof Error ? error.message : String(error), secretValues);
      if (isOAuth && isOAuthRefreshError(reason)) {
        const hint = oauthReloginHint(id);
        this.recordOAuthRefreshFailure(id, hint);
        throw new Error(hint);
      }
      throw new Error(`连接测试失败：${reason}`);
    }
  }

  /** 从兼容接口拉模型列表：OpenAI、Google 为 /models，Anthropic 为 /v1/models；无 Key 时不带 Authorization 直接试。 */
  async discover(input: { api?: unknown; baseUrl?: unknown; apiKey?: unknown; id?: unknown }): Promise<DiscoveredModels> {
    const api = trim(input.api) as ProviderApi;
    if (!api) {
      throw new Error("请先选择协议：OpenAI 兼容、Anthropic 兼容或 Google 兼容。");
    }
    const baseUrl = checkBaseUrl(trim(input.baseUrl));
    if (!LISTABLE.includes(api)) {
      throw new Error("该协议不支持获取模型列表，请手动填写模型 ID。");
    }
    const id = trim(input.id).toLowerCase();
    let key = trim(input.apiKey) || (id ? providerKey(this.options.home, id) : "");
    const existing = id ? this.settings.settings.providers.find((provider) => provider.id === id && provider.kind === "custom") : undefined;
    const savedPlainHeaders = existing?.kind === "custom" ? stringRecord(existing.extra?.headers) : undefined;
    const savedSecretHeaders = id ? providerSecretHeaders(this.options.home, id) : {};
    const stored = !key && id ? await this.options.pi.readStoredCredential(id) : undefined;
    const isOAuth = stored?.type === "oauth";
    const secretValues = [
      key,
      ...(stored?.type === "oauth" ? [stored.access, stored.refresh] : []),
      ...Object.values(savedSecretHeaders),
    ];
    let oauthHeaders: Record<string, string> | undefined;
    if (isOAuth) {
      try {
        const runtime = await this.options.pi.runtime();
        const resolved = await runtime.getAuth(id);
        if (resolved?.auth.apiKey) {
          key = resolved.auth.apiKey;
          secretValues.push(resolved.auth.apiKey);
        }
        if (resolved?.auth.headers) {
          oauthHeaders = stringRecord(resolved.auth.headers);
          if (oauthHeaders) secretValues.push(...Object.values(oauthHeaders));
        }
        if (!key && !oauthHeaders) {
          key = stored.access.trim();
        }
      } catch (error) {
        const reason = hideSecrets(error instanceof Error ? error.message : String(error), secretValues);
        if (isOAuthRefreshError(reason)) {
          const hint = oauthReloginHint(id);
          this.recordOAuthRefreshFailure(id, hint);
          throw new Error(hint);
        }
        throw new Error(`连接测试失败：${reason}`);
      }
    }
    const url = api === "anthropic-messages" ? `${baseUrl}/v1/models` : `${baseUrl}/models`;
    let headers: Record<string, string> = mergeHeaders(mergeHeaders(savedPlainHeaders, savedSecretHeaders), oauthHeaders) ?? {};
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
    let response: Response;
    try {
      response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(DISCOVER_TIMEOUT_MS) });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (/timeout|timed out|abort/i.test(reason)) throw new Error(`无法连接 ${baseUrl}：15 秒内未响应。`);
      throw new Error(`无法连接 ${baseUrl}：${reason}`);
    }
    // 先解析原文再遮 Key：本地服务常用「1」这类短 Key，先替换会把 JSON 里的数字也换掉
    const text = await response.text().catch(() => "");
    if (response.status === 401 || response.status === 403) {
      const hasAuth = Boolean(key) || Object.keys(savedSecretHeaders).length > 0;
      if (!hasAuth) {
        throw new Error(`${baseUrl} 需要认证（${response.status}），请填写 API Key 后重试${detailOf(text)}`);
      }
      throw new Error(`${baseUrl} 拒绝该 API Key（${response.status}）${detailOf(hideSecrets(text, secretValues))}`);
    }
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      throw new Error(
        `${baseUrl} 未提供模型列表接口（${response.status}）：请手动填写模型 ID。`,
      );
    }
    if (!response.ok) throw new Error(`${baseUrl} 返回状态码 ${response.status}${detailOf(hideSecrets(text, secretValues))}`);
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

/** 报错里遮掉 Key。太短的 Key（本地服务随手填的「1」）遮了只会把地址和数字弄乱，跟供应商插件一样按 6 位起算。 */
function hideKey(text: string, key: string): string {
  return key.length >= 6 ? text.split(key).join("[已隐藏]") : text;
}

function hideSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret) continue;
    out = hideKey(out, secret);
    const bearer = secret.replace(/^Bearer\s+/i, "").trim();
    if (bearer && bearer !== secret) out = hideKey(out, bearer);
  }
  return out;
}
