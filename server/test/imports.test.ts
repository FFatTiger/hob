import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider, type OAuthCredential, type Provider } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/http.ts";
import { listProviderImports } from "../src/imports.ts";
import { PROVIDER_APIS } from "../src/providers.ts";
import type { ProviderImportView, ProvidersView } from "../../shared/types.ts";
import { makeHob } from "./helpers.ts";

/** 假的「本机配置」里用到的环境变量：值是 Key，名字写进 models.json 的 apiKey。 */
const KEY_ENV_NAME = "HOB_IMPORT_TEST_KEY";
const KEY_ENV_VALUE = "sk-env-value";

/** 假的「本机配置」：一个引擎目录 + 一个 Lore 目录，内容都是测试造的。 */
function fixture() {
  const piDir = mkdtempSync(join(tmpdir(), "hob-local-pi-"));
  const loreHome = mkdtempSync(join(tmpdir(), "hob-local-lore-"));
  writeFileSync(
    join(piDir, "models.json"),
    JSON.stringify({
      providers: {
        "my-proxy": {
          name: "我的代理",
          api: "openai-completions",
          baseUrl: "https://proxy.example/v1",
          apiKey: "sk-literal",
          compat: { supportsDeveloperRole: false },
          headers: { "x-org": "hob" },
          authHeader: true,
          models: [
            {
              id: "gpt-x",
              name: "GPT X",
              input: ["text", "image"],
              reasoning: true,
              contextWindow: 200_000,
              maxTokens: 32_000,
              compat: { supportsReasoningEffort: false },
              thinkingLevelMap: { medium: "high", xhigh: "xhigh", max: "max" },
              cost: { input: 1, output: 2 },
            },
          ],
        },
        "env-proxy": {
          api: "anthropic-messages",
          baseUrl: "http://127.0.0.1:8080",
          apiKey: `$${KEY_ENV_NAME}`,
          models: [{ id: "claude-x" }],
        },
        "cmd-proxy": {
          api: "openai-completions",
          baseUrl: "https://cmd.example/v1",
          apiKey: "!op read op://hob/key",
          models: [{ id: "m1" }],
        },
        "broken-proxy": {
          api: "openai-completions",
          baseUrl: "https://broken.example/v1",
          models: [],
        },
      },
    }),
  );
  writeFileSync(
    join(piDir, "auth.json"),
    JSON.stringify({
      anthropic: { type: "api_key", key: "sk-ant-literal" },
      openai: { type: "oauth", access: "oauth-access-secret-1", refresh: "oauth-refresh-secret-1", expires: 1 },
      deepseek: { type: "oauth", access: "ds-access", refresh: "ds-refresh", expires: Date.now() + 3600_000 },
      "not-a-provider": { type: "api_key", key: "sk-nope" },
    }),
  );
  writeFileSync(join(loreHome, "config.json"), JSON.stringify({ base_url: "http://127.0.0.1:18901", api_token: "lm_local" }));
  return { piDir, loreHome };
}

async function withLocalConfig<T>(dirs: { piDir: string; loreHome: string }, run: () => Promise<T>): Promise<T> {
  const before = { piDir: process.env.HOB_LOCAL_PI_DIR, loreHome: process.env.HOB_LOCAL_LORE_HOME };
  process.env.HOB_LOCAL_PI_DIR = dirs.piDir;
  process.env.HOB_LOCAL_LORE_HOME = dirs.loreHome;
  process.env[KEY_ENV_NAME] = KEY_ENV_VALUE;
  try {
    return await run();
  } finally {
    for (const [key, value] of [
      ["HOB_LOCAL_PI_DIR", before.piDir],
      ["HOB_LOCAL_LORE_HOME", before.loreHome],
      [KEY_ENV_NAME, undefined],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function signedIn(hob: ReturnType<typeof makeHob>) {
  const app = createApp(hob.runtime, { home: hob.home });
  const response = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  expect(response.status).toBe(200);
  return { app, cookie: response.headers.get("set-cookie")?.split(";")[0] ?? "" };
}

describe("服务商：列出本机能导入的配置", () => {
  it("字段映射、三种 Key、支持 OAuth 的内置服务商可选、不支持 OAuth 或未知内置服务商不可选/不列出", async () => {
    const dirs = fixture();
    const hob = makeHob();
    try {
      const view = await withLocalConfig(dirs, async () => {
        const { app, cookie } = await signedIn(hob);
        const response = await app.request("/api/providers/import", { headers: { cookie } });
        expect(response.status).toBe(200);
        const text = await response.text();
        // 接口返回值里没有 Key 或 OAuth 令牌明文
        expect(text).not.toContain("sk-literal");
        expect(text).not.toContain(KEY_ENV_VALUE);
        expect(text).not.toContain("sk-ant-literal");
        expect(text).not.toContain("oauth-access-secret-1");
        expect(text).not.toContain("oauth-refresh-secret-1");
        return JSON.parse(text) as ProviderImportView;
      });

      expect(view.source).toBe(dirs.piDir);
      const byId = new Map(view.items.map((item) => [item.id, item]));
      expect(byId.get("my-proxy")).toMatchObject({
        kind: "custom",
        api: "openai-completions",
        baseUrl: "https://proxy.example/v1",
        models: 1,
        key: "literal",
        exists: false,
        selectable: true,
      });
      expect(byId.get("my-proxy")?.note).toBeUndefined();
      expect(byId.get("env-proxy")).toMatchObject({ kind: "custom", key: "env", selectable: true });
      // 命令不执行，导入后自己填
      expect(byId.get("cmd-proxy")).toMatchObject({ kind: "custom", key: "command", selectable: true });
      expect(byId.get("cmd-proxy")?.note).toContain("命令");
      // 没有模型列表：列出来但不可选
      expect(byId.get("broken-proxy")).toMatchObject({ models: 0, selectable: false });
      expect(byId.get("broken-proxy")?.note).toContain("模型");
      // auth.json：api_key 和支持 OAuth 的内置服务商都可导入；不支持 OAuth 的内置服务商不可选
      expect(byId.get("anthropic")).toMatchObject({ kind: "builtin", key: "literal", selectable: true });
      expect(byId.get("openai")).toMatchObject({
        kind: "builtin",
        key: "oauth",
        selectable: true,
        oauth: { loggedIn: true, expired: true, expiresAt: "1970-01-01T00:00:00.001Z" },
      });
      expect(byId.get("openai")?.note).toContain("刷新");
      expect(byId.get("deepseek")).toMatchObject({ kind: "builtin", key: "none", selectable: false });
      expect(byId.get("deepseek")?.note).toContain("不支持 OAuth");
      // 引擎不认识的服务商 id 不列
      expect(byId.has("not-a-provider")).toBe(false);
    } finally {
      hob.close();
    }
  });

  it("没有 models.json / auth.json 就是空列表，来源目录照给", async () => {
    const empty = mkdtempSync(join(tmpdir(), "hob-local-empty-"));
    const hob = makeHob();
    try {
      const view = await withLocalConfig({ piDir: empty, loreHome: empty }, async () => {
        const { app, cookie } = await signedIn(hob);
        return (await (await app.request("/api/providers/import", { headers: { cookie } })).json()) as ProviderImportView;
      });
      expect(view).toEqual({ source: empty, items: [] });
    } finally {
      hob.close();
    }
  });
});

describe("服务商：导入", () => {
  it("本机的思考档：写明的键原样进来，没写的不补字符串", () => {
    const piDir = mkdtempSync(join(tmpdir(), "hob-local-thinking-"));
    writeFileSync(
      join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          p: {
            api: "openai-responses",
            baseUrl: "https://p.example/v1",
            models: [{ id: "gpt-x", reasoning: true, thinkingLevelMap: { minimal: null, max: "max" } }],
          },
        },
      }),
    );
    try {
      const candidates = listProviderImports({
        source: piDir,
        existing: new Set(),
        builtinIds: new Set(),
        apis: PROVIDER_APIS,
      });
      expect(candidates[0]?.thinking?.["p/gpt-x"]).toEqual({ minimal: null, max: "max" });
    } finally {
      rmSync(piDir, { recursive: true, force: true });
    }
  });

  it("服务商级和模型级字段原样透传给引擎，Key 进 secrets.json", async () => {
    const dirs = fixture();
    const hob = makeHob();
    try {
      const view = await withLocalConfig(dirs, async () => {
        const { app, cookie } = await signedIn(hob);
        const response = await app.request("/api/providers/import", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ ids: ["my-proxy", "env-proxy", "cmd-proxy", "anthropic"] }),
        });
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(text).not.toContain("sk-literal");
        expect(text).not.toContain("sk-ant-literal");
        return JSON.parse(text) as ProvidersView;
      });

      const mine = view.providers.find((provider) => provider.id === "my-proxy");
      // 服务商用 id 作显示名（和本机那份的 name 无关）
      expect(mine).toMatchObject({ kind: "custom", name: "my-proxy", keyConfigured: true });
      if (mine?.kind !== "custom") throw new Error("导入的不是兼容接口");
      // 服务商级字段进 extra，模型级字段进模型的 extra
      expect(mine.extra).toEqual({ compat: { supportsDeveloperRole: false }, headers: { "x-org": "hob" }, authHeader: true });
      expect(mine.models[0]).toMatchObject({
        id: "gpt-x",
        name: "GPT X",
        input: ["text", "image"],
        reasoning: true,
        contextWindow: 200_000,
        maxTokens: 32_000,
      });
      expect(mine.models[0]?.extra).toEqual({
        compat: { supportsReasoningEffort: false },
        cost: { input: 1, output: 2 },
      });
      // 本机那份的 thinkingLevelMap 在导入那一刻复制进 Hob 的自定义思考档，不进 extra
      // （只带本机写明的键；没写的档按 Hob 的默认规则算，不拿档名去补）
      expect(view.settings.settings.models.thinking?.["my-proxy/gpt-x"]).toEqual({
        medium: "high",
        xhigh: "xhigh",
        max: "max",
      });
      // 本机写了 max，gpt 模型这一档也就有了；没写的 off…high 按默认范围
      expect((await hob.runtime.models.get()).find((model) => model.ref === "my-proxy/gpt-x")?.thinkingLevels).toEqual([
        "off",
        "minimal",
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ]);
      // 引擎拿到的是稀疏映射：没改的 off…high 都不写
      expect((await hob.runtime.pi.model("my-proxy/gpt-x")).thinkingLevelMap).toEqual({
        medium: "high",
        xhigh: "xhigh",
        max: "max",
      });

      const secrets = JSON.parse(readFileSync(join(hob.home, "system", "secrets.json"), "utf8")) as Record<string, string>;
      expect(secrets["provider:my-proxy"]).toBe("sk-literal");
      expect(secrets["provider:env-proxy"]).toBe(KEY_ENV_VALUE);
      expect(secrets["provider:anthropic"]).toBe("sk-ant-literal");
      // 命令形式的 Key 不执行、也不写
      expect(secrets["provider:cmd-proxy"]).toBeUndefined();

      // 套进引擎：导入的模型能用了
      const models = await hob.runtime.models.get();
      expect(models.map((model) => model.ref)).toContain("my-proxy/gpt-x");
    } finally {
      hob.close();
    }
  });

  it("同 id 覆盖已有的服务商；来源文件的内容和时间戳不变", async () => {
    const dirs = fixture();
    const modelsPath = join(dirs.piDir, "models.json");
    const authPath = join(dirs.piDir, "auth.json");
    const modelsBefore = readFileSync(modelsPath, "utf8");
    const authBefore = readFileSync(authPath, "utf8");
    const modelsStat = statSync(modelsPath);
    const authStat = statSync(authPath);
    const hob = makeHob();
    try {
      const { app, cookie } = await signedIn(hob);
      // 先自己配一个同 id 的服务商
      const put = await app.request("/api/providers/my-proxy", {
        method: "PUT",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          kind: "custom",
          name: "旧代理",
          api: "openai-completions",
          baseUrl: "https://old.example/v1",
          models: [{ id: "old-model" }],
          key: "sk-old",
        }),
      });
      expect(put.status).toBe(200);

      await withLocalConfig(dirs, async () => {
        const listing = (await (
          await app.request("/api/providers/import", { headers: { cookie } })
        ).json()) as ProviderImportView;
        expect(listing.items.find((item) => item.id === "my-proxy")?.exists).toBe(true);
        const response = await app.request("/api/providers/import", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ ids: ["my-proxy"] }),
        });
        expect(response.status).toBe(200);
      });

      const settings = hob.runtime.settings.settings.providers;
      expect(settings).toHaveLength(1);
      const mine = settings[0];
      if (mine?.kind !== "custom") throw new Error("导入的不是兼容接口");
      expect(mine.name).toBe("my-proxy");
      expect(mine.baseUrl).toBe("https://proxy.example/v1");
      expect(mine.models.map((model) => model.id)).toEqual(["gpt-x"]);
      const secrets = JSON.parse(readFileSync(join(hob.home, "system", "secrets.json"), "utf8")) as Record<string, string>;
      expect(secrets["provider:my-proxy"]).toBe("sk-literal");

      // 只读来源：内容和 mtime 都没变
      expect(readFileSync(modelsPath, "utf8")).toBe(modelsBefore);
      expect(readFileSync(authPath, "utf8")).toBe(authBefore);
      expect(statSync(modelsPath).mtimeMs).toBe(modelsStat.mtimeMs);
      expect(statSync(authPath).mtimeMs).toBe(authStat.mtimeMs);
    } finally {
      hob.close();
    }
  });

  it("没选或者选中的都不可导入 → 400", async () => {
    const dirs = fixture();
    const hob = makeHob();
    try {
      const { app, cookie } = await signedIn(hob);
      const post = (body: unknown) =>
        app.request("/api/providers/import", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify(body),
        });
      expect((await post({ ids: [] })).status).toBe(400);
      await withLocalConfig(dirs, async () => {
        const empty = await post({ ids: [] });
        expect(empty.status).toBe(400);
        const blocked = await post({ ids: ["broken-proxy", "deepseek"] });
        expect(blocked.status).toBe(400);
        expect(((await blocked.json()) as { error: string }).error).toContain("没有可导入");
      });
    } finally {
      hob.close();
    }
  });

  it("回归：无 key 自定义 provider 可直接导入并注册进引擎", async () => {
    const piDir = mkdtempSync(join(tmpdir(), "hob-local-keyless-"));
    const loreHome = mkdtempSync(join(tmpdir(), "hob-local-lore-"));
    writeFileSync(
      join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          "local-ollama": {
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:11434/v1",
            compat: { supportsDeveloperRole: false },
            models: [{ id: "qwen2.5:14b", name: "Qwen 2.5 14B" }],
          },
        },
      }),
    );
    const hob = makeHob();
    try {
      await withLocalConfig({ piDir, loreHome }, async () => {
        const { app, cookie } = await signedIn(hob);
        const listing = (await (
          await app.request("/api/providers/import", { headers: { cookie } })
        ).json()) as ProviderImportView;
        expect(listing.items).toEqual([
          {
            id: "local-ollama",
            kind: "custom",
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:11434/v1",
            models: 1,
            key: "none",
            exists: false,
            selectable: true,
          },
        ]);

        const res = await app.request("/api/providers/import", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ ids: ["local-ollama"] }),
        });
        expect(res.status).toBe(200);
        const view = (await res.json()) as ProvidersView;
        expect(view.providers.find((p) => p.id === "local-ollama")).toMatchObject({
          kind: "custom",
          id: "local-ollama",
          api: "openai-completions",
          keyConfigured: false,
          extra: { compat: { supportsDeveloperRole: false } },
        });
      });

      const runtime = await hob.runtime.pi.runtime();
      expect(runtime.getModels("local-ollama").map((m) => m.id)).toEqual(["qwen2.5:14b"]);
      expect((await hob.runtime.models.get()).map((m) => m.ref)).toContain("local-ollama/qwen2.5:14b");
      const secretsPath = join(hob.home, "system", "secrets.json");
      const secrets = readFileSync(secretsPath, "utf8");
      expect(secrets).not.toContain("provider:local-ollama");
    } finally {
      hob.close();
      rmSync(piDir, { recursive: true, force: true });
      rmSync(loreHome, { recursive: true, force: true });
    }
  });

  it("回归：非白名单 api 透传（pi 引擎支持则导入成功；引擎不认识时注册报错并给可执行提示）", async () => {
    const piDir = mkdtempSync(join(tmpdir(), "hob-local-nonwhitelist-"));
    const loreHome = mkdtempSync(join(tmpdir(), "hob-local-lore-"));
    writeFileSync(
      join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          "mistral-gw": {
            api: "mistral-conversations",
            baseUrl: "https://mistral.example/v1",
            apiKey: "sk-mistral-secret",
            models: [{ id: "mistral-large-latest", name: "Mistral Large" }],
          },
          "unknown-proto": {
            api: "acme-custom-v9",
            baseUrl: "https://acme.example/v1",
            models: [{ id: "acme-1" }],
          },
        },
      }),
    );
    const hob = makeHob();
    try {
      await withLocalConfig({ piDir, loreHome }, async () => {
        const { app, cookie } = await signedIn(hob);
        const listing = (await (
          await app.request("/api/providers/import", { headers: { cookie } })
        ).json()) as ProviderImportView;
        const byId = new Map(listing.items.map((item) => [item.id, item]));
        expect(byId.get("mistral-gw")).toMatchObject({
          kind: "custom",
          api: "mistral-conversations",
          selectable: true,
        });
        expect(byId.get("unknown-proto")).toMatchObject({
          kind: "custom",
          api: "acme-custom-v9",
          selectable: true,
        });

        // 引擎认识的非白名单协议：导入并注册成功
        const ok = await app.request("/api/providers/import", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ ids: ["mistral-gw"] }),
        });
        expect(ok.status).toBe(200);
        const runtime = await hob.runtime.pi.runtime();
        expect(runtime.getModel("mistral-gw", "mistral-large-latest")?.api).toBe("mistral-conversations");
        expect((await hob.runtime.models.get()).map((m) => m.ref)).toContain("mistral-gw/mistral-large-latest");

        // 引擎不认识的协议：注册报错并给出可执行提示，且不污染 settings
        const bad = await app.request("/api/providers/import", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ ids: ["unknown-proto"] }),
        });
        expect(bad.status).toBe(400);
        const err = ((await bad.json()) as { error: string }).error;
        expect(err).toContain("acme-custom-v9");
        expect(err).toContain("openai-completions");
        expect(err).toContain("修改服务商");
        expect(hob.runtime.settings.settings.providers.some((p) => p.id === "unknown-proto")).toBe(false);
      });
    } finally {
      hob.close();
      rmSync(piDir, { recursive: true, force: true });
      rmSync(loreHome, { recursive: true, force: true });
    }
  });

  it("回归：headers/compat 原样保留，鉴权类 header 移入 secrets 不明文进 settings，且运行时合并传给引擎", async () => {
    const piDir = mkdtempSync(join(tmpdir(), "hob-local-headers-"));
    const loreHome = mkdtempSync(join(tmpdir(), "hob-local-lore-"));
    writeFileSync(
      join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          "corp-gw": {
            api: "anthropic-messages",
            baseUrl: "https://gw.corp.example",
            compat: { supportsDeveloperRole: false, maxTokensField: "max_tokens" },
            headers: {
              Authorization: "Bearer sk-bearer-header-secret",
              "X-API-Key": `$${KEY_ENV_NAME}`,
              "x-auth-token": "tok-custom-header-secret",
              "x-org": "hob-team",
              "anthropic-beta": "prompt-caching-2024-07-31",
            },
            models: [
              {
                id: "claude-gw",
                name: "Claude GW",
                compat: { supportsReasoningEffort: false },
                headers: {
                  "x-api-key": "sk-model-header-secret",
                  "x-route": "fast",
                },
              },
            ],
          },
        },
      }),
    );
    const hob = makeHob();
    try {
      await withLocalConfig({ piDir, loreHome }, async () => {
        const { app, cookie } = await signedIn(hob);
        const listRes = await app.request("/api/providers/import", { headers: { cookie } });
        expect(listRes.status).toBe(200);
        const listText = await listRes.text();
        expect(listText).not.toContain("sk-bearer-header-secret");
        expect(listText).not.toContain(KEY_ENV_VALUE);
        expect(listText).not.toContain("tok-custom-header-secret");
        expect(listText).not.toContain("sk-model-header-secret");

        const importRes = await app.request("/api/providers/import", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ ids: ["corp-gw"] }),
        });
        expect(importRes.status).toBe(200);
        const importText = await importRes.text();
        expect(importText).not.toContain("sk-bearer-header-secret");
        expect(importText).not.toContain(KEY_ENV_VALUE);
        expect(importText).not.toContain("tok-custom-header-secret");
        expect(importText).not.toContain("sk-model-header-secret");

        // settings.json：compat 与普通 headers 原样保留，鉴权类 header 绝不落明文
        const rawSettings = readFileSync(join(hob.home, "system", "settings.json"), "utf8");
        expect(rawSettings).not.toContain("sk-bearer-header-secret");
        expect(rawSettings).not.toContain(KEY_ENV_VALUE);
        expect(rawSettings).not.toContain("tok-custom-header-secret");
        expect(rawSettings).not.toContain("sk-model-header-secret");
        expect(rawSettings).not.toContain("Authorization");
        expect(rawSettings).not.toContain("X-API-Key");
        expect(rawSettings).not.toContain("x-auth-token");

        const saved = hob.runtime.settings.settings.providers.find((p) => p.id === "corp-gw");
        if (saved?.kind !== "custom") throw new Error("未找到导入的 corp-gw");
        expect(saved.extra).toEqual({
          compat: { supportsDeveloperRole: false, maxTokensField: "max_tokens" },
          headers: { "x-org": "hob-team", "anthropic-beta": "prompt-caching-2024-07-31" },
        });
        expect(saved.models[0]?.extra).toEqual({
          compat: { supportsReasoningEffort: false },
          headers: { "x-route": "fast" },
        });

        // secrets.json：鉴权类 header 分离存储
        const secrets = JSON.parse(readFileSync(join(hob.home, "system", "secrets.json"), "utf8")) as Record<string, string>;
        expect(JSON.parse(secrets["provider-headers:corp-gw"]!)).toEqual({
          Authorization: "Bearer sk-bearer-header-secret",
          "X-API-Key": KEY_ENV_VALUE,
          "x-auth-token": "tok-custom-header-secret",
        });
        expect(JSON.parse(secrets["provider-model-headers:corp-gw"]!)).toEqual({
          "claude-gw": { "x-api-key": "sk-model-header-secret" },
        });

        // pi 引擎注册时合并回完整 headers 与 compat，且模型可用
        const runtime = await hob.runtime.pi.runtime();
        const registered = runtime.getRegisteredProviderConfig("corp-gw");
        expect(registered?.compat).toEqual({ supportsDeveloperRole: false, maxTokensField: "max_tokens" });
        expect(registered?.headers).toEqual({
          "x-org": "hob-team",
          "anthropic-beta": "prompt-caching-2024-07-31",
          Authorization: "Bearer sk-bearer-header-secret",
          "X-API-Key": KEY_ENV_VALUE,
          "x-auth-token": "tok-custom-header-secret",
        });
        const model = runtime.getModel("corp-gw", "claude-gw");
        expect(model).toBeTruthy();
        const auth = await runtime.getAuth(model!);
        expect(auth?.auth.headers).toMatchObject({
          "x-org": "hob-team",
          "anthropic-beta": "prompt-caching-2024-07-31",
          Authorization: "Bearer sk-bearer-header-secret",
          "x-auth-token": "tok-custom-header-secret",
          "x-route": "fast",
          "x-api-key": "sk-model-header-secret",
        });
        expect((await hob.runtime.models.get()).map((m) => m.ref)).toContain("corp-gw/claude-gw");

        // 删除服务商时一并清理鉴权 header secrets
        const del = await app.request("/api/providers/corp-gw", { method: "DELETE", headers: { cookie } });
        expect(del.status).toBe(200);
        const afterSecrets = JSON.parse(readFileSync(join(hob.home, "system", "secrets.json"), "utf8")) as Record<string, string>;
        expect(afterSecrets["provider-headers:corp-gw"]).toBeUndefined();
        expect(afterSecrets["provider-model-headers:corp-gw"]).toBeUndefined();
      });
    } finally {
      hob.close();
      rmSync(piDir, { recursive: true, force: true });
      rmSync(loreHome, { recursive: true, force: true });
    }
  });

  it("导入 pi 内置 OAuth provider（openai-codex）：原样写入引擎 auth.json(0600)，不进 settings/secrets，模型可选可用", async () => {
    const piDir = mkdtempSync(join(tmpdir(), "hob-local-oauth-"));
    const loreHome = mkdtempSync(join(tmpdir(), "hob-local-lore-"));
    const expires = Date.now() + 2 * 60 * 60 * 1000;
    const codexCred: OAuthCredential = {
      type: "oauth",
      access: "eyJ-fake-codex-access-token-secret",
      refresh: "rt-fake-codex-refresh-token-secret",
      expires,
      accountId: "acct_codex_12345",
    };
    const localAuthPath = join(piDir, "auth.json");
    writeFileSync(localAuthPath, JSON.stringify({ "openai-codex": codexCred }, null, 2));
    const localAuthBefore = readFileSync(localAuthPath, "utf8");
    const localAuthMtime = statSync(localAuthPath).mtimeMs;
    const hob = makeHob();
    try {
      await withLocalConfig({ piDir, loreHome }, async () => {
        const { app, cookie } = await signedIn(hob);

        // 1. 列出可导入项：selectable:true，带登录状态与过期时间及轮换提示，绝不含令牌明文
        const listRes = await app.request("/api/providers/import", { headers: { cookie } });
        expect(listRes.status).toBe(200);
        const listText = await listRes.text();
        expect(listText).not.toContain(codexCred.access);
        expect(listText).not.toContain(codexCred.refresh);
        expect(listText).not.toContain("acct_codex_12345");
        const listing = JSON.parse(listText) as ProviderImportView;
        const codexItem = listing.items.find((item) => item.id === "openai-codex");
        expect(codexItem).toMatchObject({
          id: "openai-codex",
          kind: "builtin",
          key: "oauth",
          exists: false,
          selectable: true,
          oauth: {
            loggedIn: true,
            expired: false,
            expiresAt: new Date(expires).toISOString(),
          },
        });
        expect(codexItem!.models).toBeGreaterThan(0);
        expect(codexItem?.note).toContain("0600");
        expect(codexItem?.note).toContain("刷新令牌");

        // 2. 执行导入：返回视图只显示登录状态与过期时间，绝不含明文令牌
        const importRes = await app.request("/api/providers/import", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ ids: ["openai-codex"] }),
        });
        expect(importRes.status).toBe(200);
        const importText = await importRes.text();
        expect(importText).not.toContain(codexCred.access);
        expect(importText).not.toContain(codexCred.refresh);
        const providersView = JSON.parse(importText) as ProvidersView;
        const codexProvider = providersView.providers.find((p) => p.id === "openai-codex");
        expect(codexProvider).toEqual({
          kind: "builtin",
          id: "openai-codex",
          keyConfigured: false,
          oauth: {
            loggedIn: true,
            expired: false,
            expiresAt: new Date(expires).toISOString(),
          },
        });
        expect(providersView.models["openai-codex"]?.length).toBeGreaterThan(0);
        expect(providersView.builtin.find((b) => b.id === "openai-codex")).toMatchObject({
          id: "openai-codex",
          supportsApiKey: false,
          supportsOAuth: true,
        });

        // 3. 凭据原样写入 Hob 引擎 auth.json 且权限为 0600，不进 settings.json / secrets.json
        const engineAuthPath = join(hob.home, "system", "engine", "auth.json");
        expect(statSync(engineAuthPath).mode & 0o777).toBe(0o600);
        const engineAuth = JSON.parse(readFileSync(engineAuthPath, "utf8")) as Record<string, unknown>;
        expect(engineAuth["openai-codex"]).toEqual(codexCred);

        const rawSettings = readFileSync(join(hob.home, "system", "settings.json"), "utf8");
        expect(rawSettings).not.toContain(codexCred.access);
        expect(rawSettings).not.toContain(codexCred.refresh);
        const secretsPath = join(hob.home, "system", "secrets.json");
        const rawSecrets = readFileSync(secretsPath, "utf8");
        expect(rawSecrets).not.toContain(codexCred.access);
        expect(rawSecrets).not.toContain(codexCred.refresh);
        expect(rawSecrets).not.toContain("provider:openai-codex");

        // 4. 来源 auth.json 只读：内容和时间戳均未变动
        expect(readFileSync(localAuthPath, "utf8")).toBe(localAuthBefore);
        expect(statSync(localAuthPath).mtimeMs).toBe(localAuthMtime);

        // 5. 模型已注册且可选可用，且引擎解析鉴权能拿到 access token
        const catalogModels = await hob.runtime.models.get();
        const codexCatalogModels = catalogModels.filter((m) => m.provider === "openai-codex");
        expect(codexCatalogModels.length).toBeGreaterThan(0);
        const runtime = await hob.runtime.pi.runtime();
        expect(runtime.isUsingOAuth("openai-codex")).toBe(true);
        const sampleModel = runtime.getModels("openai-codex")[0]!;
        expect(sampleModel.api).toBe("openai-codex-responses");
        expect(sampleModel.baseUrl).toBe("https://chatgpt.com/backend-api");
        const resolvedAuth = await runtime.getAuth(sampleModel);
        expect(resolvedAuth?.source).toBe("OAuth");
        expect(resolvedAuth?.auth.apiKey).toBe(codexCred.access);

        // 6. 删除服务商时一并清理引擎 auth.json，且模型变为不可用
        const delRes = await app.request("/api/providers/openai-codex", { method: "DELETE", headers: { cookie } });
        expect(delRes.status).toBe(200);
        const afterEngineAuth = JSON.parse(readFileSync(engineAuthPath, "utf8")) as Record<string, unknown>;
        expect(afterEngineAuth["openai-codex"]).toBeUndefined();
        expect((await hob.runtime.models.get()).some((m) => m.provider === "openai-codex")).toBe(false);
      });
    } finally {
      hob.close();
      rmSync(piDir, { recursive: true, force: true });
      rmSync(loreHome, { recursive: true, force: true });
    }
  });

  it("过期 OAuth 凭据自动 refresh 成功时写回 0600 auth.json；refresh 失败时给出重新登录提示且不泄密", async () => {
    const piDir = mkdtempSync(join(tmpdir(), "hob-local-oauth-refresh-"));
    const loreHome = mkdtempSync(join(tmpdir(), "hob-local-lore-"));
    const expiredAccess = "eyJ-expired-access-secret-999";
    const expiredRefresh = "rt-expired-refresh-secret-999";
    const rotatedAccess = "eyJ-rotated-access-secret-888";
    const rotatedRefresh = "rt-rotated-refresh-secret-888";
    const futureExpires = Date.now() + 3600_000;
    let shouldFailRefresh = true;

    const fakeOAuthProvider: Provider = createProvider({
      id: "fake-oauth-plan",
      name: "Fake OAuth Plan",
      baseUrl: "https://oauth.example/v1",
      auth: {
        oauth: {
          name: "Fake OAuth",
          isSubscription: true,
          async login() {
            throw new Error("not used");
          },
          async refresh(cred) {
            if (shouldFailRefresh) {
              throw new Error(`token refresh failed (400): invalid_grant for ${cred.refresh}`);
            }
            return {
              ...cred,
              access: rotatedAccess,
              refresh: rotatedRefresh,
              expires: futureExpires,
            };
          },
          async toAuth(cred) {
            return { apiKey: cred.access };
          },
        },
      },
      models: [
        {
          id: "plan-1",
          name: "Plan 1",
          api: "openai-responses",
          provider: "fake-oauth-plan",
          baseUrl: "https://oauth.example/v1",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 8_192,
        },
      ],
      api: {
        stream(model) {
          const stream = createAssistantMessageEventStream();
          const msg = {
            role: "assistant" as const,
            content: [{ type: "text" as const, text: "ok" }],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "stop" as const,
            timestamp: Date.now(),
          };
          queueMicrotask(() => {
            stream.push({ type: "done", reason: "stop", message: msg });
            stream.end(msg);
          });
          return stream;
        },
        streamSimple(model) {
          return this.stream(model, { messages: [] });
        },
      },
    });

    writeFileSync(
      join(piDir, "auth.json"),
      JSON.stringify({
        "fake-oauth-plan": {
          type: "oauth",
          access: expiredAccess,
          refresh: expiredRefresh,
          expires: Date.now() - 60_000,
          accountId: "acct_test",
        },
      }),
    );

    const hob = makeHob();
    try {
      const runtime = await hob.runtime.pi.runtime();
      runtime.registerNativeProvider(fakeOAuthProvider);

      await withLocalConfig({ piDir, loreHome }, async () => {
        const { app, cookie } = await signedIn(hob);
        const importRes = await app.request("/api/providers/import", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ ids: ["fake-oauth-plan"] }),
        });
        expect(importRes.status).toBe(200);

        // 1. 过期且 refresh 失败：testConnection 返回重新登录提示，绝不暴露 access/refresh 明文
        const testFail = await app.request("/api/providers/test", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ kind: "builtin", id: "fake-oauth-plan" }),
        });
        expect(testFail.status).toBe(400);
        const failText = await testFail.text();
        expect(failText).toContain("重新登录");
        expect(failText).toContain("从本机导入");
        expect(failText).not.toContain(expiredAccess);
        expect(failText).not.toContain(expiredRefresh);

        // 2. GET /api/providers 反映 refreshFailed 状态与重新登录提示
        const afterFailView = (await (await app.request("/api/providers", { headers: { cookie } })).json()) as ProvidersView;
        const failedProv = afterFailView.providers.find((p) => p.id === "fake-oauth-plan");
        expect(failedProv?.oauth).toMatchObject({
          loggedIn: true,
          expired: true,
          refreshFailed: true,
        });
        expect(failedProv?.oauth?.error).toContain("重新登录");

        // 3. 当 refresh 恢复成功时：自动 refresh 并把轮换后的新凭据写回引擎 auth.json（0600），清除失败状态
        shouldFailRefresh = false;
        const testOk = await app.request("/api/providers/test", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ kind: "builtin", id: "fake-oauth-plan" }),
        });
        expect(testOk.status).toBe(200);

        const engineAuthPath = join(hob.home, "system", "engine", "auth.json");
        expect(statSync(engineAuthPath).mode & 0o777).toBe(0o600);
        const engineAuth = JSON.parse(readFileSync(engineAuthPath, "utf8")) as Record<string, OAuthCredential>;
        expect(engineAuth["fake-oauth-plan"]).toMatchObject({
          type: "oauth",
          access: rotatedAccess,
          refresh: rotatedRefresh,
          expires: futureExpires,
          accountId: "acct_test",
        });

        const afterOkView = (await (await app.request("/api/providers", { headers: { cookie } })).json()) as ProvidersView;
        const okProv = afterOkView.providers.find((p) => p.id === "fake-oauth-plan");
        expect(okProv?.oauth).toEqual({
          loggedIn: true,
          expired: false,
          expiresAt: new Date(futureExpires).toISOString(),
        });
      });
    } finally {
      hob.close();
      rmSync(piDir, { recursive: true, force: true });
      rmSync(loreHome, { recursive: true, force: true });
    }
  });

  it("自定义 provider 合并 auth.json 的 OAuth 凭据（有效 / 过期有 refresh / 过期无 refresh / 字段不全），views 返回 oauth 状态且引擎运行时可用", async () => {
    const piDir = mkdtempSync(join(tmpdir(), "hob-local-custom-oauth-"));
    const loreHome = mkdtempSync(join(tmpdir(), "hob-local-lore-"));
    const validExpires = Date.now() + 2 * 60 * 60 * 1000;
    const expiredAt = Date.now() - 60_000;
    const validAccess = "eyJ-fake-wizard-valid-access-secret";
    const validRefresh = "rt-fake-wizard-valid-refresh-secret";
    const expAccess = "eyJ-fake-wizard-expired-access-secret";
    const expRefresh = "rt-fake-wizard-expired-refresh-secret";
    const noRefreshAccess = "eyJ-fake-wizard-norefresh-access-secret";

    const localModelsPath = join(piDir, "models.json");
    const localAuthPath = join(piDir, "auth.json");
    writeFileSync(
      localModelsPath,
      JSON.stringify({
        providers: {
          "wizard-local": {
            name: "Wizard Local",
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:9000/v1",
            models: [{ id: "wizard-gpt", name: "Wizard GPT" }],
          },
          "wizard-expired-refresh": {
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:9001/v1",
            apiKey: "!op read op://corp/wizard-key",
            models: [{ id: "wizard-exp" }],
          },
          "wizard-expired-norefresh": {
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:9002/v1",
            models: [{ id: "wizard-dead" }],
          },
          "wizard-bad-oauth": {
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:9003/v1",
            models: [{ id: "wizard-bad" }],
          },
        },
      }),
    );
    writeFileSync(
      localAuthPath,
      JSON.stringify({
        "wizard-local": {
          type: "oauth",
          access: validAccess,
          refresh: validRefresh,
          expires: validExpires,
        },
        "wizard-expired-refresh": {
          type: "oauth",
          access: expAccess,
          refresh: expRefresh,
          expires: expiredAt,
        },
        "wizard-expired-norefresh": {
          type: "oauth",
          access: noRefreshAccess,
          refresh: "",
          expires: expiredAt,
        },
        "wizard-bad-oauth": {
          type: "oauth",
          access: "",
          expires: validExpires,
        },
      }),
    );
    const modelsBefore = readFileSync(localModelsPath, "utf8");
    const authBefore = readFileSync(localAuthPath, "utf8");
    const modelsMtime = statSync(localModelsPath).mtimeMs;
    const authMtime = statSync(localAuthPath).mtimeMs;

    const testFetchCalls: { url: string; headers: Record<string, string> }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      testFetchCalls.push({
        url: String(input),
        headers: { ...((init?.headers ?? {}) as Record<string, string>) },
      });
      return new Response(JSON.stringify({ data: [{ id: "wizard-gpt" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const hob = makeHob({}, { fetchImpl });
    try {
      await withLocalConfig({ piDir, loreHome }, async () => {
        const { app, cookie } = await signedIn(hob);

        // 1. 列表接口合并 auth.json 同 id OAuth，并按 builtin OAuth 同口径校验，绝不回显令牌明文
        const listRes = await app.request("/api/providers/import", { headers: { cookie } });
        expect(listRes.status).toBe(200);
        const listText = await listRes.text();
        expect(listText).not.toContain(validAccess);
        expect(listText).not.toContain(validRefresh);
        expect(listText).not.toContain(expAccess);
        expect(listText).not.toContain(expRefresh);
        expect(listText).not.toContain(noRefreshAccess);
        const listing = JSON.parse(listText) as ProviderImportView;
        const byId = new Map(listing.items.map((item) => [item.id, item]));

        expect(byId.get("wizard-local")).toMatchObject({
          id: "wizard-local",
          kind: "custom",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:9000/v1",
          models: 1,
          key: "oauth",
          selectable: true,
          oauth: { loggedIn: true, expired: false, expiresAt: new Date(validExpires).toISOString() },
        });
        expect(byId.get("wizard-local")?.note).toContain("0600");
        expect(byId.get("wizard-local")?.note).toContain("刷新令牌");

        expect(byId.get("wizard-expired-refresh")).toMatchObject({
          id: "wizard-expired-refresh",
          kind: "custom",
          key: "oauth",
          selectable: true,
          oauth: { loggedIn: true, expired: true, expiresAt: new Date(expiredAt).toISOString() },
        });
        expect(byId.get("wizard-expired-refresh")?.note).toContain("自动刷新");
        expect(byId.get("wizard-expired-refresh")?.note).not.toContain("命令");

        expect(byId.get("wizard-expired-norefresh")).toMatchObject({
          id: "wizard-expired-norefresh",
          kind: "custom",
          key: "oauth",
          selectable: false,
          oauth: { loggedIn: true, expired: true, expiresAt: new Date(expiredAt).toISOString() },
        });
        expect(byId.get("wizard-expired-norefresh")?.note).toContain("缺少刷新令牌");

        expect(byId.get("wizard-bad-oauth")).toMatchObject({
          id: "wizard-bad-oauth",
          kind: "custom",
          key: "none",
          selectable: false,
        });
        expect(byId.get("wizard-bad-oauth")?.note).toContain("缺少必要字段");

        // 不可选的过期无 refresh / 字段不全项提交导入应返回 400
        const blockedRes = await app.request("/api/providers/import", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ ids: ["wizard-expired-norefresh", "wizard-bad-oauth"] }),
        });
        expect(blockedRes.status).toBe(400);

        // 2. 导入有效和过期有 refresh 的自定义 OAuth provider
        const importRes = await app.request("/api/providers/import", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ ids: ["wizard-local", "wizard-expired-refresh"] }),
        });
        expect(importRes.status).toBe(200);
        const importText = await importRes.text();
        expect(importText).not.toContain(validAccess);
        expect(importText).not.toContain(validRefresh);
        expect(importText).not.toContain(expAccess);
        expect(importText).not.toContain(expRefresh);

        // 3. views() 对 custom 返回 oauth 状态，而非仅 keyConfigured: false
        const view = JSON.parse(importText) as ProvidersView;
        const wizardValid = view.providers.find((p) => p.id === "wizard-local");
        expect(wizardValid).toMatchObject({
          kind: "custom",
          id: "wizard-local",
          keyConfigured: false,
          oauth: {
            loggedIn: true,
            expired: false,
            expiresAt: new Date(validExpires).toISOString(),
          },
        });
        const wizardExp = view.providers.find((p) => p.id === "wizard-expired-refresh");
        expect(wizardExp).toMatchObject({
          kind: "custom",
          id: "wizard-expired-refresh",
          keyConfigured: false,
          oauth: {
            loggedIn: true,
            expired: true,
            expiresAt: new Date(expiredAt).toISOString(),
          },
        });

        // GET /api/providers 同样返回 custom 的 oauth 状态且不含敏感明文
        const getProvidersRes = await app.request("/api/providers", { headers: { cookie } });
        expect(getProvidersRes.status).toBe(200);
        const getProvidersText = await getProvidersRes.text();
        expect(getProvidersText).not.toContain(validAccess);
        expect(getProvidersText).not.toContain(validRefresh);
        const fetchedView = JSON.parse(getProvidersText) as ProvidersView;
        expect(fetchedView.providers.find((p) => p.id === "wizard-local")?.oauth).toEqual({
          loggedIn: true,
          expired: false,
          expiresAt: new Date(validExpires).toISOString(),
        });

        // 4. 凭据只写引擎 auth.json（0600），不进 settings.json / secrets.json
        const engineAuthPath = join(hob.home, "system", "engine", "auth.json");
        expect(statSync(engineAuthPath).mode & 0o777).toBe(0o600);
        const engineAuth = JSON.parse(readFileSync(engineAuthPath, "utf8")) as Record<string, unknown>;
        expect(engineAuth["wizard-local"]).toEqual({
          type: "oauth",
          access: validAccess,
          refresh: validRefresh,
          expires: validExpires,
        });
        expect(engineAuth["wizard-expired-refresh"]).toEqual({
          type: "oauth",
          access: expAccess,
          refresh: expRefresh,
          expires: expiredAt,
        });
        const rawSettings = readFileSync(join(hob.home, "system", "settings.json"), "utf8");
        expect(rawSettings).not.toContain(validAccess);
        expect(rawSettings).not.toContain(validRefresh);
        const rawSecrets = readFileSync(join(hob.home, "system", "secrets.json"), "utf8");
        expect(rawSecrets).not.toContain(validAccess);
        expect(rawSecrets).not.toContain(validRefresh);
        expect(rawSecrets).not.toContain("provider:wizard-local");

        // 5. 来源文件只读不变
        expect(readFileSync(localModelsPath, "utf8")).toBe(modelsBefore);
        expect(readFileSync(localAuthPath, "utf8")).toBe(authBefore);
        expect(statSync(localModelsPath).mtimeMs).toBe(modelsMtime);
        expect(statSync(localAuthPath).mtimeMs).toBe(authMtime);

        // 6. 引擎运行时确认：模型可用、isUsingOAuth 为 true、getAuth 注入 access token
        const runtime = await hob.runtime.pi.runtime();
        expect(runtime.isUsingOAuth("wizard-local")).toBe(true);
        const catalogRefs = (await hob.runtime.models.get()).map((m) => m.ref);
        expect(catalogRefs).toContain("wizard-local/wizard-gpt");
        const model = runtime.getModel("wizard-local", "wizard-gpt");
        expect(model).toBeTruthy();
        const resolvedAuth = await runtime.getAuth(model!);
        expect(resolvedAuth?.source).toBe("OAuth");
        expect(resolvedAuth?.auth.apiKey).toBe(validAccess);

        // 连接测试使用 auth.json 的 OAuth access token
        const testOk = await app.request("/api/providers/test", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({
            kind: "custom",
            id: "wizard-local",
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:9000/v1",
          }),
        });
        expect(testOk.status).toBe(200);
        expect(testFetchCalls[0]?.headers.authorization).toBe(`Bearer ${validAccess}`);

        // 过期的纯自定义 OAuth provider 触发连接测试时给出重新登录提示，不泄密，并更新 refreshFailed 状态
        const testExpired = await app.request("/api/providers/test", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({
            kind: "custom",
            id: "wizard-expired-refresh",
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:9001/v1",
          }),
        });
        expect(testExpired.status).toBe(400);
        const expFailText = await testExpired.text();
        expect(expFailText).toContain("重新登录");
        expect(expFailText).not.toContain(expAccess);
        expect(expFailText).not.toContain(expRefresh);
        const afterExpFail = (await (await app.request("/api/providers", { headers: { cookie } })).json()) as ProvidersView;
        expect(afterExpFail.providers.find((p) => p.id === "wizard-expired-refresh")?.oauth).toMatchObject({
          loggedIn: true,
          expired: true,
          refreshFailed: true,
        });

        // 7. 自定义 provider 改用显式 API Key 时清除旧 OAuth 凭据
        const switchToKey = await app.request("/api/providers/wizard-local", {
          method: "PUT",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({
            kind: "custom",
            name: "wizard-local",
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:9000/v1",
            models: [{ id: "wizard-gpt", name: "Wizard GPT" }],
            key: "sk-switched-to-key",
          }),
        });
        expect(switchToKey.status).toBe(200);
        const switchedView = (await switchToKey.json()) as ProvidersView;
        const switchedProv = switchedView.providers.find((p) => p.id === "wizard-local");
        expect(switchedProv?.keyConfigured).toBe(true);
        expect(switchedProv?.oauth).toBeUndefined();
        expect(runtime.isUsingOAuth("wizard-local")).toBe(false);
        const afterSwitchAuth = JSON.parse(readFileSync(engineAuthPath, "utf8")) as Record<string, unknown>;
        expect(afterSwitchAuth["wizard-local"]).toBeUndefined();
      });
    } finally {
      hob.close();
      rmSync(piDir, { recursive: true, force: true });
      rmSync(loreHome, { recursive: true, force: true });
    }
  });

  it("自定义 provider 合并 auth.json 的 api_key；models.json 已有可用 apiKey 时不被覆盖；纯 auth.json 维持 builtin 路径", async () => {
    const piDir = mkdtempSync(join(tmpdir(), "hob-local-custom-apikey-"));
    const loreHome = mkdtempSync(join(tmpdir(), "hob-local-lore-"));
    const futureExpires = Date.now() + 3600_000;
    writeFileSync(
      join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          "auth-literal-custom": {
            api: "openai-completions",
            baseUrl: "https://auth-lit.example/v1",
            models: [{ id: "m-lit" }],
          },
          "auth-env-custom": {
            api: "openai-completions",
            baseUrl: "https://auth-env.example/v1",
            apiKey: "!op read op://corp/fallback",
            models: [{ id: "m-env" }],
          },
          "model-wins-over-oauth": {
            api: "openai-completions",
            baseUrl: "https://model-lit.example/v1",
            apiKey: "sk-model-literal-wins",
            models: [{ id: "m-win1" }],
          },
          "model-env-wins-over-apikey": {
            api: "openai-completions",
            baseUrl: "https://model-env.example/v1",
            apiKey: `$${KEY_ENV_NAME}`,
            models: [{ id: "m-win2" }],
          },
        },
      }),
    );
    writeFileSync(
      join(piDir, "auth.json"),
      JSON.stringify({
        "auth-literal-custom": { type: "api_key", key: "sk-from-auth-literal" },
        "auth-env-custom": { type: "api_key", key: `$${KEY_ENV_NAME}` },
        "model-wins-over-oauth": {
          type: "oauth",
          access: "eyJ-should-not-override-model-key",
          refresh: "rt-should-not-override",
          expires: futureExpires,
        },
        "model-env-wins-over-apikey": { type: "api_key", key: "sk-auth-should-not-win" },
        anthropic: { type: "api_key", key: "sk-ant-builtin-only" },
      }),
    );

    const hob = makeHob();
    try {
      await withLocalConfig({ piDir, loreHome }, async () => {
        const { app, cookie } = await signedIn(hob);
        const listRes = await app.request("/api/providers/import", { headers: { cookie } });
        expect(listRes.status).toBe(200);
        const listText = await listRes.text();
        expect(listText).not.toContain("sk-from-auth-literal");
        expect(listText).not.toContain(KEY_ENV_VALUE);
        expect(listText).not.toContain("sk-model-literal-wins");
        expect(listText).not.toContain("eyJ-should-not-override-model-key");
        expect(listText).not.toContain("sk-auth-should-not-win");
        expect(listText).not.toContain("sk-ant-builtin-only");

        const listing = JSON.parse(listText) as ProviderImportView;
        const byId = new Map(listing.items.map((item) => [item.id, item]));

        expect(byId.get("auth-literal-custom")).toMatchObject({
          kind: "custom",
          key: "literal",
          selectable: true,
        });
        expect(byId.get("auth-env-custom")).toMatchObject({
          kind: "custom",
          key: "env",
          selectable: true,
        });
        expect(byId.get("auth-env-custom")?.note).toBeUndefined();
        expect(byId.get("model-wins-over-oauth")).toMatchObject({
          kind: "custom",
          key: "literal",
          selectable: true,
        });
        expect(byId.get("model-wins-over-oauth")?.oauth).toBeUndefined();
        expect(byId.get("model-env-wins-over-apikey")).toMatchObject({
          kind: "custom",
          key: "env",
          selectable: true,
        });
        // auth.json 里没有对应 models.json 定义的条目维持现有 builtin 路径不变
        expect(byId.get("anthropic")).toMatchObject({
          kind: "builtin",
          key: "literal",
          selectable: true,
        });

        const importRes = await app.request("/api/providers/import", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({
            ids: [
              "auth-literal-custom",
              "auth-env-custom",
              "model-wins-over-oauth",
              "model-env-wins-over-apikey",
              "anthropic",
            ],
          }),
        });
        expect(importRes.status).toBe(200);
        const view = (await importRes.json()) as ProvidersView;
        expect(view.providers.find((p) => p.id === "auth-literal-custom")).toMatchObject({
          kind: "custom",
          keyConfigured: true,
        });
        expect(view.providers.find((p) => p.id === "model-wins-over-oauth")?.oauth).toBeUndefined();
        expect(view.providers.find((p) => p.id === "anthropic")).toMatchObject({
          kind: "builtin",
          keyConfigured: true,
        });

        const secrets = JSON.parse(readFileSync(join(hob.home, "system", "secrets.json"), "utf8")) as Record<string, string>;
        expect(secrets["provider:auth-literal-custom"]).toBe("sk-from-auth-literal");
        expect(secrets["provider:auth-env-custom"]).toBe(KEY_ENV_VALUE);
        expect(secrets["provider:model-wins-over-oauth"]).toBe("sk-model-literal-wins");
        expect(secrets["provider:model-env-wins-over-apikey"]).toBe(KEY_ENV_VALUE);
        expect(secrets["provider:anthropic"]).toBe("sk-ant-builtin-only");

        // model-wins-over-oauth 不应写入引擎 auth.json
        expect(await hob.runtime.pi.readStoredCredential("model-wins-over-oauth")).toBeUndefined();
      });
    } finally {
      hob.close();
      rmSync(piDir, { recursive: true, force: true });
      rmSync(loreHome, { recursive: true, force: true });
    }
  });
});

describe("Lore 连接：从本机导入", () => {
  it("GET 只报来源和有没有 Token；POST 写进 HOB_HOME/lore/config.json", async () => {
    const dirs = fixture();
    const localPath = join(dirs.loreHome, "config.json");
    const before = readFileSync(localPath, "utf8");
    const stat = statSync(localPath);
    const hob = makeHob();
    try {
      const { app, cookie } = await signedIn(hob);
      const listed = await withLocalConfig(dirs, async () => {
        const response = await app.request("/api/memory/lore/import", { headers: { cookie } });
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(text).not.toContain("lm_local");
        return JSON.parse(text) as Record<string, unknown>;
      });
      expect(listed).toEqual({
        source: dirs.loreHome,
        found: true,
        baseUrl: "http://127.0.0.1:18901",
        tokenPresent: true,
      });

      const saved = await withLocalConfig(dirs, async () => {
        const response = await app.request("/api/memory/lore/import", {
          method: "POST",
          headers: { cookie },
        });
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(text).not.toContain("lm_local");
        return JSON.parse(text) as { lore: Record<string, unknown> };
      });
      expect(saved.lore).toMatchObject({ configured: true, baseUrl: "http://127.0.0.1:18901", tokenConfigured: true });

      const own = JSON.parse(readFileSync(join(hob.home, "system", "lore", "config.json"), "utf8")) as Record<string, unknown>;
      expect(own).toEqual({ base_url: "http://127.0.0.1:18901", api_token: "lm_local" });
      expect(statSync(join(hob.home, "system", "lore", "config.json")).mode & 0o777).toBe(0o600);

      // 本机那份不动
      expect(readFileSync(localPath, "utf8")).toBe(before);
      expect(statSync(localPath).mtimeMs).toBe(stat.mtimeMs);
    } finally {
      hob.close();
    }
  });

  it("本机没有 Lore 配置 → found=false，导入 400", async () => {
    const empty = mkdtempSync(join(tmpdir(), "hob-local-empty-"));
    const hob = makeHob();
    try {
      const { app, cookie } = await signedIn(hob);
      await withLocalConfig({ piDir: empty, loreHome: empty }, async () => {
        const listed = (await (await app.request("/api/memory/lore/import", { headers: { cookie } })).json()) as Record<
          string,
          unknown
        >;
        expect(listed).toEqual({ source: empty, found: false, tokenPresent: false });
        const response = await app.request("/api/memory/lore/import", { method: "POST", headers: { cookie } });
        expect(response.status).toBe(400);
        expect(((await response.json()) as { error: string }).error).toContain("未找到可导入的配置");
      });
    } finally {
      hob.close();
    }
  });
});
