import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { DiscoveredModels, ModelsView, ProvidersView, SettingsFile } from "../../shared/types.ts";
import type { HobConfig } from "../src/config.ts";
import { createApp } from "../src/http.ts";
import { hashPassword } from "../src/password.ts";
import { PiHost } from "../src/pi.ts";
import { createRuntime } from "../src/runtime.ts";
import { makeHob } from "./helpers.ts";

const CUSTOM = {
  kind: "custom",
  name: "我的代理",
  api: "openai-completions",
  baseUrl: "http://127.0.0.1:8080/v1/",
  models: [{ id: "gpt-x", name: "GPT X", input: ["text", "image"], reasoning: true, contextWindow: 64_000 }],
};

async function signIn(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  expect(response.status).toBe(200);
  return response.headers.get("set-cookie")?.split(";")[0] ?? "";
}

describe("服务商", () => {
  it("一开始没有服务商，内置服务商目录来自引擎；Key 只报配没配、从不回显", async () => {
    const hob = makeHob();
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);
      const view = (await (await app.request("/api/providers", { headers: { cookie } })).json()) as ProvidersView;
      expect(view.providers).toEqual([]);
      expect(view.builtin.map((provider) => provider.id)).toContain("anthropic");
      expect(view.builtin.map((provider) => provider.id)).toContain("openai");

      // 内置服务商只填 Key：Key 落 secrets.json，响应和列表里都没有它
      const put = await app.request("/api/providers/deepseek", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ kind: "builtin", key: "sk-deepseek-secret" }),
      });
      expect(put.status).toBe(200);
      const raw = await put.text();
      expect(raw).not.toContain("sk-deepseek-secret");
      const saved = JSON.parse(raw) as ProvidersView;
      expect(saved.providers).toMatchObject([{ kind: "builtin", id: "deepseek", keyConfigured: true }]);

      const secrets = join(hob.home, "system", "secrets.json");
      expect(readFileSync(secrets, "utf8")).toContain("provider:deepseek");
      // Key 套进了引擎：这个服务商的模型现在可用
      const models = await hob.runtime.models.get();
      expect(models.some((model) => model.provider === "deepseek")).toBe(true);

      // 留空沿用已存的 Key
      const again = (await (
        await app.request("/api/providers/deepseek", {
          method: "PUT",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({ kind: "builtin" }),
        })
      ).json()) as ProvidersView;
      expect(again.providers[0].keyConfigured).toBe(true);
    } finally {
      hob.close();
    }
  });

  it("兼容接口：注册进引擎，模型能进名单；删掉之后名单里的模型标不可用、名单不连带删", async () => {
    const hob = makeHob();
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);
      const put = await app.request("/api/providers/my-proxy", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ ...CUSTOM, key: "sk-proxy" }),
      });
      expect(put.status).toBe(200);
      const view = (await put.json()) as ProvidersView;
      expect(view.providers).toMatchObject([
        {
          kind: "custom",
          id: "my-proxy",
          name: "我的代理",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:8080/v1",
          keyConfigured: true,
        },
      ]);

      // 引擎里已经有这个服务商和它的模型
      const runtime = await hob.runtime.pi.runtime();
      expect(runtime.getModels("my-proxy").map((model) => model.id)).toEqual(["gpt-x"]);
      expect(runtime.getModel("my-proxy", "gpt-x")).toMatchObject({ name: "GPT X", reasoning: true, contextWindow: 64_000 });

      const models = (await (await app.request("/api/models", { headers: { cookie } })).json()) as ModelsView;
      expect(models.models.map((model) => model.ref)).toContain("my-proxy/gpt-x");

      // 把它加进名单
      const { revision } = hob.runtime.settings.get();
      const patch = await app.request("/api/settings", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          revision,
          patch: { models: { roster: [...hob.runtime.settings.settings.models.roster, { ref: "my-proxy/gpt-x", note: "" }] } },
        }),
      });
      expect(patch.status).toBe(200);

      // 删掉服务商：Key 一起没了，名单里的模型变不可用但还在
      const removed = await app.request("/api/providers/my-proxy", { method: "DELETE", headers: { cookie } });
      expect(removed.status).toBe(200);
      expect(runtime.getModels("my-proxy")).toEqual([]);
      expect(readFileSync(join(hob.home, "system", "secrets.json"), "utf8")).not.toContain("sk-proxy");

      const after = (await (await app.request("/api/models", { headers: { cookie } })).json()) as ModelsView;
      expect(after.roster.map((entry) => entry.ref)).toEqual(["hob-faux/faux-1", "my-proxy/gpt-x"]);
      expect(after.roster[1]).toMatchObject({ ref: "my-proxy/gpt-x", unavailable: true });

      // 再删一次：没有这个服务商
      expect((await app.request("/api/providers/my-proxy", { method: "DELETE", headers: { cookie } })).status).toBe(404);
    } finally {
      hob.close();
    }
  });

  it("改已有的服务商原地替换，列表顺序不变", async () => {
    const hob = makeHob();
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);
      const put = (id: string, name: string) =>
        app.request(`/api/providers/${id}`, {
          method: "PUT",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({ ...CUSTOM, name }),
        });
      await put("a-proxy", "甲");
      await put("b-proxy", "乙");
      const view = (await (await put("a-proxy", "甲改")).json()) as ProvidersView;
      expect(view.providers.map((provider) => provider.id)).toEqual(["a-proxy", "b-proxy"]);
      expect(view.providers[0]).toMatchObject({ name: "甲改" });
    } finally {
      hob.close();
    }
  });

  it("没填 id / 地址 / 模型的服务商给出具体原因", async () => {
    const hob = makeHob();
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);
      const put = async (id: string, body: unknown) =>
        (await (
          await app.request(`/api/providers/${id}`, {
            method: "PUT",
            headers: { cookie, "content-type": "application/json" },
            body: JSON.stringify(body),
          })
        ).json()) as { error?: string };

      expect((await put("Bad Id", { kind: "builtin" })).error).toContain("服务商标识无效");
      expect((await put("x", { kind: "custom", name: "", api: "openai-completions", baseUrl: "http://a/v1", models: [] })).error).toContain(
        "兼容接口名称",
      );
      expect(
        (await put("x", { kind: "custom", name: "代理", api: "nope", baseUrl: "http://a/v1", models: [{ id: "m" }] })).error,
      ).toContain("协议");
      expect(
        (await put("x", { kind: "custom", name: "代理", api: "openai-completions", baseUrl: "不是地址", models: [{ id: "m" }] }))
          .error,
      ).toContain("服务地址");
      expect(
        (await put("x", { kind: "custom", name: "代理", api: "openai-completions", baseUrl: "http://a/v1", models: [] })).error,
      ).toContain("至少需要一个模型");
      expect(hob.runtime.settings.settings.providers).toEqual([]);
    } finally {
      hob.close();
    }
  });
});

describe("拉模型列表", () => {
  it("OpenAI 系打 /models，Anthropic 系打 /v1/models；没带 Key 就用已存的", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
      const body = url.includes("/v1/v1/models")
        ? { data: [{ id: "claude-x", display_name: "Claude X" }] }
        : { data: [{ id: "gpt-x" }, { id: "gpt-y", name: "GPT Y" }] };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const hob = makeHob({}, { fetchImpl });
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);
      await app.request("/api/providers/my-proxy", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ ...CUSTOM, key: "sk-proxy" }),
      });
      const discover = async (body: unknown) => {
        const response = await app.request("/api/providers/discover", {
          method: "POST",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        return { status: response.status, body: (await response.json()) as DiscoveredModels & { error?: string } };
      };

      const openai = await discover({ api: "openai-completions", baseUrl: "http://127.0.0.1:8080/v1", id: "my-proxy" });
      expect(openai.status).toBe(200);
      expect(openai.body.models).toEqual([{ id: "gpt-x" }, { id: "gpt-y", name: "GPT Y" }]);
      expect(calls[0].url).toBe("http://127.0.0.1:8080/v1/models");
      expect(calls[0].headers.authorization).toBe("Bearer sk-proxy");

      const anthropic = await discover({
        api: "anthropic-messages",
        baseUrl: "http://127.0.0.1:8080/v1",
        apiKey: "sk-ant",
      });
      expect(anthropic.body.models).toEqual([{ id: "claude-x", name: "Claude X" }]);
      expect(calls[1].url).toBe("http://127.0.0.1:8080/v1/v1/models");
      expect(calls[1].headers["x-api-key"]).toBe("sk-ant");
    } finally {
      hob.close();
    }
  });

  it("连不上 / Key 被拒 / 不支持获取模型列表：各给具体原因", async () => {
    const statuses: Record<string, number> = {
      "http://127.0.0.1:1/v1": 0,
      "http://deny.test/v1": 401,
      "http://old.test/v1": 404,
    };
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const status = statuses[`${url.protocol}//${url.host}${url.pathname.replace(/\/models$/, "")}`] ?? 500;
      if (status === 0) throw new Error("connect ECONNREFUSED 127.0.0.1:1");
      return new Response(JSON.stringify({ error: { message: "invalid api key" } }), { status });
    }) as typeof fetch;
    const hob = makeHob({}, { fetchImpl });
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);
      const discover = async (body: unknown) =>
        (await (
          await app.request("/api/providers/discover", {
            method: "POST",
            headers: { cookie, "content-type": "application/json" },
            body: JSON.stringify(body),
          })
        ).json()) as { error?: string };

      expect(
        (await discover({ api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", apiKey: "sk" })).error,
      ).toContain("无法连接 http://127.0.0.1:1/v1");
      expect(
        (await discover({ api: "openai-completions", baseUrl: "http://deny.test/v1", apiKey: "sk" })).error,
      ).toContain("拒绝该认证凭据（401）");
      expect(
        (await discover({ api: "openai-completions", baseUrl: "http://deny.test/v1", apiKey: "sk" })).error,
      ).not.toContain("invalid api key");
      expect((await discover({ api: "openai-completions", baseUrl: "http://old.test/v1", apiKey: "sk" })).error).toContain(
        "未提供模型列表接口（404）",
      );
      // 未填写 API Key 时直接尝试请求（不再强制拦截），服务端返回 401 时提示需要认证
      expect((await discover({ api: "openai-completions", baseUrl: "http://deny.test/v1" })).error).toContain(
        "需要认证（401）",
      );
    } finally {
      hob.close();
    }
  });

  it("回归：无 key 时 discover 和 testConnection 不带 Authorization 直接试", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, headers: { ...((init?.headers ?? {}) as Record<string, string>) } });
      if (url.includes("/v1beta/models")) {
        return new Response(JSON.stringify({ models: [{ name: "models/gemini-local" }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: [{ id: "local-llm" }] }), { status: 200 });
    }) as typeof fetch;
    const hob = makeHob({}, { fetchImpl });
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);

      // OpenAI 兼容：无 key 不带 authorization，直接拉通
      const openai = await app.request("/api/providers/discover", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ api: "openai-completions", baseUrl: "http://127.0.0.1:11434/v1" }),
      });
      expect(openai.status).toBe(200);
      expect((await openai.json()) as DiscoveredModels).toEqual({ models: [{ id: "local-llm" }] });
      expect(calls[0]).toEqual({ url: "http://127.0.0.1:11434/v1/models", headers: {} });

      // Anthropic 兼容：无 key 只带 anthropic-version，不带 x-api-key / authorization
      const anthropic = await app.request("/api/providers/discover", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ api: "anthropic-messages", baseUrl: "http://127.0.0.1:8080" }),
      });
      expect(anthropic.status).toBe(200);
      expect(calls[1]).toEqual({ url: "http://127.0.0.1:8080/v1/models", headers: { "anthropic-version": "2023-06-01" } });

      // Google 兼容：无 key 不带 x-goog-api-key / authorization
      const google = await app.request("/api/providers/discover", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ api: "google-generative-ai", baseUrl: "http://127.0.0.1:8080/v1beta" }),
      });
      expect(google.status).toBe(200);
      expect((await google.json()) as DiscoveredModels).toEqual({ models: [{ id: "gemini-local" }] });
      expect(calls[2]).toEqual({ url: "http://127.0.0.1:8080/v1beta/models", headers: {} });

      // testConnection (custom)：无 key 直接试并成功
      const testRes = await app.request("/api/providers/test", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ kind: "custom", api: "openai-completions", baseUrl: "http://127.0.0.1:11434/v1" }),
      });
      expect(testRes.status).toBe(200);
      expect(calls[3]).toEqual({ url: "http://127.0.0.1:11434/v1/models", headers: {} });
    } finally {
      hob.close();
    }
  });

  it("回归：无 key 自定义 provider、非白名单 api、PUT headers 鉴权分离与 discover 复用", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, headers: { ...((init?.headers ?? {}) as Record<string, string>) } });
      if (url.includes("fail.test")) {
        return new Response(JSON.stringify({ error: { message: "bad token sk-put-header-secret" } }), { status: 401 });
      }
      return new Response(JSON.stringify({ data: [{ id: "gw-model" }] }), { status: 200 });
    }) as typeof fetch;
    const hob = makeHob({}, { fetchImpl });
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);

      // 1. 非白名单 api（pi 引擎支持）注册成功
      const mistralRes = await app.request("/api/providers/mistral-custom", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "custom",
          name: "Mistral Custom",
          api: "mistral-conversations",
          baseUrl: "https://mistral.example/v1",
          models: [{ id: "mistral-large" }],
        }),
      });
      expect(mistralRes.status).toBe(200);
      const runtime = await hob.runtime.pi.runtime();
      expect(runtime.getModel("mistral-custom", "mistral-large")?.api).toBe("mistral-conversations");
      expect((await hob.runtime.models.get()).map((m) => m.ref)).toContain("mistral-custom/mistral-large");

      // 2. PUT 提交包含请求头的无 key provider：全部请求头入 secrets，compat 留 settings
      const gwRes = await app.request("/api/providers/gw-proxy", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "custom",
          name: "GW Proxy",
          api: "openai-completions",
          baseUrl: "http://gw.test/v1",
          extra: {
            compat: { supportsDeveloperRole: false },
            headers: { Authorization: "Bearer sk-put-header-secret", "x-tenant": "t1" },
          },
          models: [{ id: "gw-model" }],
        }),
      });
      expect(gwRes.status).toBe(200);
      const gwBody = await gwRes.text();
      expect(gwBody).not.toContain("sk-put-header-secret");
      expect(gwBody).not.toContain("x-tenant");
      const rawSettings = readFileSync(join(hob.home, "system", "settings.json"), "utf8");
      expect(rawSettings).not.toContain("sk-put-header-secret");
      expect(rawSettings).not.toContain("x-tenant");
      expect(rawSettings).toContain("supportsDeveloperRole");

      // discover 同源复用保存的全部请求头
      const discOk = await app.request("/api/providers/discover", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ id: "gw-proxy", api: "openai-completions", baseUrl: "http://gw.test/v1" }),
      });
      expect(discOk.status).toBe(200);
      expect(calls[0]?.headers).toEqual({ "x-tenant": "t1", Authorization: "Bearer sk-put-header-secret" });

      // 修改目标源后 discover 绝不携带旧凭据与旧请求头，且不透传上游原文
      const discChangedOrigin = await app.request("/api/providers/discover", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ id: "gw-proxy", api: "openai-completions", baseUrl: "http://fail.test/v1" }),
      });
      expect(discChangedOrigin.status).toBe(400);
      expect(calls[1]?.headers).toEqual({});
      const errText = await discChangedOrigin.text();
      expect(errText).toContain("需要认证（401）");
      expect(errText).not.toContain("sk-put-header-secret");
      expect(errText).not.toContain("bad token");
    } finally {
      hob.close();
    }
  });
});

describe("连接测试", () => {
  it("Google 使用专用认证获取模型，失败不保存凭据", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), headers: init?.headers as Record<string, string> });
      return new Response(JSON.stringify({ models: [{ name: "models/gemini-test", displayName: "Gemini" }] }), { status: 200 });
    }) as typeof fetch;
    const hob = makeHob({}, { fetchImpl });
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);
      const response = await app.request("/api/providers/test", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ kind: "custom", api: "google-generative-ai", baseUrl: "https://example.test/v1beta", apiKey: "secret" }) });
      expect(response.status).toBe(200);
      expect(calls[0]).toEqual({ url: "https://example.test/v1beta/models", headers: { "x-goog-api-key": "secret" } });
      expect(hob.runtime.settings.settings.providers).toEqual([]);
      expect(await response.text()).not.toContain("secret");
    } finally { hob.close(); }
  });
  it("本地服务填「1」这类短 Key：模型列表照常解析，报错地址不被打乱；长 Key 仍然遮住", async () => {
    const fetchImpl = (async (url: string | URL | Request) => {
      if (String(url).startsWith("http://10.0.0.7:8080")) return new Response(JSON.stringify({ object: "list", data: [{ id: "local-q4", created: 1765123451 }] }), { status: 200 });
      return new Response(JSON.stringify({ error: { message: "bad key sk-long-secret" } }), { status: 500 });
    }) as typeof fetch;
    const hob = makeHob({}, { fetchImpl });
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);
      const test = async (baseUrl: string, apiKey: string) => app.request("/api/providers/test", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ kind: "custom", api: "openai-completions", baseUrl, apiKey }) });
      expect((await test("http://10.0.0.7:8080/v1", "1")).status).toBe(200);
      expect(await (await test("http://down.test:8081/v1", "1")).text()).toContain("http://down.test:8081/v1 返回状态码 500");
      const hidden = await (await test("http://down.test/v1", "sk-long-secret")).text();
      expect(hidden).toContain("http://down.test/v1 返回状态码 500");
      expect(hidden).not.toContain("sk-long-secret");
      expect(hidden).not.toContain("bad key");
    } finally { hob.close(); }
  });
  it("内置服务商发起模型测试并隐藏失败中的密钥", async () => {
    const hob = makeHob();
    try {
      const runtime = await hob.runtime.pi.runtime();
      const complete = vi.spyOn(runtime, "completeSimple")
        .mockRejectedValueOnce(new Error("拒绝 sk-private"))
        .mockResolvedValueOnce({ stopReason: "stop" } as never);
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);
      const response = await app.request("/api/providers/test", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ kind: "builtin", id: "openai", apiKey: "sk-private" }) });
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain("sk-private");
      expect(complete).toHaveBeenCalledOnce();
      const success = await app.request("/api/providers/test", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ kind: "builtin", id: "openai", apiKey: "sk-private" }) });
      expect(success.status).toBe(200);
      expect(complete).toHaveBeenCalledTimes(2);
      expect(hob.runtime.settings.settings.providers).toEqual([]);

      // 内置服务商无 key 时不再强制提示「请填写 API Key」，直接发起测试请求
      complete.mockResolvedValueOnce({ stopReason: "stop" } as never);
      const keyless = await app.request("/api/providers/test", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ kind: "builtin", id: "openai" }) });
      expect(keyless.status).toBe(200);
      expect(complete).toHaveBeenCalledTimes(3);
      expect(complete.mock.calls[2]?.[2]).not.toHaveProperty("apiKey");
    } finally { hob.close(); }
  });
});

describe("没有服务商", () => {
  it("没有服务商时列表为空，助手回复时给出一条配置指引，不报错", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-nomodel-"));
    try {
      const config: HobConfig = { passwordHash: hashPassword("test"), cookieSecret: "y", host: "127.0.0.1", port: 0 };
      const runtime = createRuntime({ home, config, pi: new PiHost({ engineDir: join(home, "system", "engine") }) });
      try {
        const app = createApp(runtime, { home });
        const cookie = await signIn(app);
        const models = (await (await app.request("/api/models", { headers: { cookie } })).json()) as ModelsView;
        expect(models.models).toEqual([]);
        expect(models.roster).toEqual([]);

        const send = await app.request("/api/assistants/hob/messages", {
          method: "POST",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({ text: "在吗" }),
        });
        expect(send.status).toBe(202);
        const items = runtime.router.items("hob").items;
        expect(items.map((item) => item.kind)).toEqual(["user", "note"]);
        expect(items[1]).toMatchObject({
          kind: "note",
          icon: "info",
          text: "尚未配置模型。请在「设置 → 服务商」中添加服务商，再到「设置 → 模型」选择模型",
        });

        // 首次保存兼容接口时：表单里的模型自动加入可用模型，并设为默认对话和任务模型
        const first = await app.request("/api/providers/my-proxy", {
          method: "PUT",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({
            kind: "custom",
            name: "我的代理",
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:8080/v1",
            key: "sk-first",
            models: [{ id: "gpt-first", name: "GPT First" }, { id: "gpt-second", name: "GPT Second", reasoning: true }],
          }),
        });
        expect(first.status).toBe(200);
        const firstView = (await first.json()) as ProvidersView;
        expect(firstView.settings.settings.models.roster.map((entry) => entry.ref)).toEqual(["my-proxy/gpt-first", "my-proxy/gpt-second"]);
        expect(firstView.settings.settings.models.conversation).toEqual({ ref: "my-proxy/gpt-first", thinking: "low" });
        expect(firstView.settings.settings.models.work).toEqual({ ref: "my-proxy/gpt-first", thinking: "high" });

        // 已有可用模型和默认设置时，再加服务商不覆盖既有名单和默认模型
        const second = await app.request("/api/providers/other-proxy", {
          method: "PUT",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({
            kind: "custom",
            name: "第二个代理",
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:8081/v1",
            key: "sk-second",
            models: [{ id: "other-model", name: "Other Model" }],
          }),
        });
        expect(second.status).toBe(200);
        const secondView = (await second.json()) as ProvidersView;
        expect(secondView.settings.settings.models.roster.map((entry) => entry.ref)).toEqual(["my-proxy/gpt-first", "my-proxy/gpt-second"]);
        expect(secondView.settings.settings.models.conversation).toEqual({ ref: "my-proxy/gpt-first", thinking: "low" });
        expect(secondView.settings.settings.models.work).toEqual({ ref: "my-proxy/gpt-first", thinking: "high" });
      } finally {
        runtime.router.disposeAll();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("还没有可用模型时，保存内置服务商也会自动加入一个可用模型并设为默认", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-builtin-first-"));
    try {
      const config: HobConfig = { passwordHash: hashPassword("test"), cookieSecret: "y", host: "127.0.0.1", port: 0 };
      const runtime = createRuntime({ home, config, pi: new PiHost({ engineDir: join(home, "system", "engine") }) });
      try {
        const app = createApp(runtime, { home });
        const cookie = await signIn(app);
        const res = await app.request("/api/providers/deepseek", {
          method: "PUT",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({ kind: "builtin", key: "sk-deepseek-first" }),
        });
        expect(res.status).toBe(200);
        const view = (await res.json()) as ProvidersView;
        expect(view.settings.settings.models.roster).toHaveLength(1);
        const ref = view.settings.settings.models.roster[0]!.ref;
        expect(ref.startsWith("deepseek/")).toBe(true);
        expect(view.settings.settings.models.conversation.ref).toBe(ref);
        expect(view.settings.settings.models.work.ref).toBe(ref);
      } finally {
        runtime.router.disposeAll();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("引擎目录", () => {
  it("凭据和资源放 HOB_HOME/engine，本地记忆在 HOB_HOME/memory", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-engine-"));
    const saved = process.env.PI_MEMORY_DIR;
    delete process.env.PI_MEMORY_DIR;
    try {
      const config: HobConfig = { passwordHash: hashPassword("test"), cookieSecret: "y", host: "127.0.0.1", port: 0 };
      const pi = new PiHost({ engineDir: join(home, "system", "engine") });
      const runtime = createRuntime({ home, config, pi });
      expect(pi.engineDir).toBe(join(home, "system", "engine"));
      expect(process.env.PI_MEMORY_DIR).toBe(join(home, "system", "memory"));
      runtime.router.disposeAll();
      // 设置里的服务商套进引擎之后凭据也写在 engine 里
      expect(runtime.settings.get() as SettingsFile).toBeTruthy();
    } finally {
      if (saved === undefined) delete process.env.PI_MEMORY_DIR;
      else process.env.PI_MEMORY_DIR = saved;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("Blocker 7 + 8：google-ai-ultra 共享引用模式可用且不复制凭据、复制模式保持阻断；内置思考档 modelOverrides 串行刷新无竞态", async () => {
    const localDir = mkdtempSync(join(tmpdir(), "hob-local-pi-ultra-"));
    const beforeLocalDir = process.env.HOB_LOCAL_PI_DIR;
    process.env.HOB_LOCAL_PI_DIR = localDir;
    const ultraCred = {
      type: "oauth" as const,
      access: "ya29.ultra-access-token-secret",
      refresh: "1//ultra-refresh-token-secret",
      expires: Date.now() + 3600_000,
      dpopKey: { kty: "EC", crv: "P-256", x: "test-x", y: "test-y", d: "test-d" },
      dpopNonce: "nonce-123",
    };
    writeFileSync(join(localDir, "auth.json"), JSON.stringify({ "google-ai-ultra": ultraCred }, null, 2), { mode: 0o600 });
    const hob = makeHob();
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);

      // 1a. google-ai-ultra 在内置目录中标记为仅 OAuth（通过共享引用本机 pi 登录接入）
      const beforeView = (await (await app.request("/api/providers", { headers: { cookie } })).json()) as ProvidersView;
      expect(beforeView.builtin.find((p) => p.id === "google-ai-ultra")).toMatchObject({
        id: "google-ai-ultra",
        supportsApiKey: false,
        supportsOAuth: true,
      });

      // 1b. 复制模式依然硬阻断 google-ai-ultra
      const copyImportsRes = await app.request("/api/providers/import?oauthMode=copy", { headers: { cookie } });
      expect(copyImportsRes.status).toBe(200);
      const copyListing = (await copyImportsRes.json()) as {
        items: Array<{ id: string; kind: string; key: string; selectable: boolean; noteCode?: string }>;
      };
      expect(copyListing.items.find((item) => item.id === "google-ai-ultra")).toMatchObject({
        id: "google-ai-ultra",
        kind: "builtin",
        key: "oauth",
        selectable: false,
        noteCode: "oauth_blocked_subscription",
      });
      const blockedCopyImport = await app.request("/api/providers/import", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ ids: ["google-ai-ultra"], oauthMode: "copy" }),
      });
      expect(blockedCopyImport.status).toBe(400);

      // 1c. 默认共享引用模式可接入 google-ai-ultra，且绝不复制凭据到 Hob 引擎目录
      const sharedImport = await app.request("/api/providers/import", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ ids: ["google-ai-ultra"] }),
      });
      expect(sharedImport.status).toBe(200);
      expect(existsSync(hob.runtime.pi.authPath)).toBe(false);
      const afterShared = (await sharedImport.json()) as ProvidersView;
      expect(afterShared.providers.find((p) => p.id === "google-ai-ultra")).toMatchObject({
        id: "google-ai-ultra",
        authSource: "local-pi",
        oauth: { loggedIn: true, source: "shared", expired: false },
      });

      // 2. Blocker 8 竞态回归：内置服务商（如 openai）重复 apply 后 modelOverrides / thinkingLevelMap 稳定生效无短暂回滚
      const putOpenai = await app.request("/api/providers/openai", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ kind: "builtin", key: "sk-openai-race-test" }),
      });
      expect(putOpenai.status).toBe(200);
      const engineRuntime = await hob.runtime.pi.runtime();
      const reasoningModel = engineRuntime.getModels("openai").find((m) => m.reasoning);
      expect(reasoningModel).toBeTruthy();

      for (let i = 0; i < 10; i += 1) {
        const rev = hob.runtime.settings.get().revision;
        hob.runtime.settings.patch(rev, {
          models: {
            thinking: {
              [`openai/${reasoningModel!.id}`]: { max: i % 2 === 0 ? "high" : "max" },
            },
          },
        });
        await hob.runtime.providers.apply();
        const reloaded = engineRuntime.getModel("openai", reasoningModel!.id);
        expect(reloaded?.thinkingLevelMap?.max).toBe(i % 2 === 0 ? "high" : "max");
      }
    } finally {
      hob.close();
      if (beforeLocalDir === undefined) delete process.env.HOB_LOCAL_PI_DIR;
      else process.env.HOB_LOCAL_PI_DIR = beforeLocalDir;
      rmSync(localDir, { recursive: true, force: true });
    }
  });

  it("Blocker 2 + 3 + 非阻塞：拒绝跨域重定向与 HTTPS 降级、OAuth 头认证 401 识别为已带凭据、按模型级协议算思考档", async () => {
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("https://cross-redir.example/")) {
        return new Response(null, { status: 302, headers: { location: "https://attacker.example/v1/models" } });
      }
      if (url.startsWith("https://downgrade.example/")) {
        return new Response(null, { status: 301, headers: { location: "http://downgrade.example/v1/models" } });
      }
      if (url.startsWith("https://header-oauth.example/")) {
        return new Response(JSON.stringify({ error: { message: "secret-echo-body-xyz" } }), { status: 401 });
      }
      return new Response(JSON.stringify({ data: [{ id: "m1" }] }), { status: 200 });
    }) as typeof fetch;

    const hob = makeHob({}, { fetchImpl });
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);

      // 1. 跨域重定向被拒绝
      const crossRes = await app.request("/api/providers/discover", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ api: "openai-completions", baseUrl: "https://cross-redir.example/v1", apiKey: "sk-1" }),
      });
      expect(crossRes.status).toBe(400);
      expect(await crossRes.text()).toContain("跨域重定向");

      // 2. HTTPS 降级重定向被拒绝
      const downRes = await app.request("/api/providers/discover", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ api: "openai-completions", baseUrl: "https://downgrade.example/v1", apiKey: "sk-1" }),
      });
      expect(downRes.status).toBe(400);
      expect(await downRes.text()).toContain("降级重定向");

      // 3. 仅返回鉴权头（无 apiKey）的 OAuth 遇到 401 时 hasAuth 为 true（报拒绝凭据，而非缺 API Key），且不回传上游原文
      await app.request("/api/providers/hdr-oauth", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "custom",
          name: "hdr-oauth",
          api: "openai-completions",
          baseUrl: "https://header-oauth.example/v1",
          models: [{ id: "m1" }],
        }),
      });
      await hob.runtime.pi.writeOAuthCredential("hdr-oauth", {
        type: "oauth",
        access: "dpop-access-token",
        refresh: "",
        expires: Date.now() + 3600_000,
      });
      await hob.runtime.providers.apply();
      const rt = await hob.runtime.pi.runtime();
      const origGetAuth = rt.getAuth.bind(rt);
      vi.spyOn(rt, "getAuth").mockImplementation(async (target, overrides) => {
        if (target === "hdr-oauth") {
          return { auth: { headers: { Authorization: "DPoP dpop-access-token" } }, source: "OAuth" };
        }
        return origGetAuth(target, overrides);
      });
      const auth401 = await app.request("/api/providers/discover", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ id: "hdr-oauth", api: "openai-completions", baseUrl: "https://header-oauth.example/v1" }),
      });
      expect(auth401.status).toBe(400);
      const auth401Text = await auth401.text();
      expect(auth401Text).toContain("拒绝该认证凭据（401）");
      expect(auth401Text).not.toContain("secret-echo-body-xyz");
      expect(auth401Text).not.toContain("dpop-access-token");

      // 4. 非阻塞：按模型级协议算思考档（服务商为 openai-completions，单个模型覆写 api 为 google-interactions）
      const mixedPut = await app.request("/api/providers/mixed-proto", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "custom",
          name: "mixed-proto",
          api: "openai-completions",
          baseUrl: "https://mixed.example/v1",
          models: [
            { id: "gemini-4-neon", reasoning: true, extra: { api: "google-interactions" } },
          ],
        }),
      });
      expect(mixedPut.status).toBe(200);
      const neonModel = rt.getModel("mixed-proto", "gemini-4-neon");
      expect(neonModel?.thinkingLevelMap?.max).toBe("high");
    } finally {
      hob.close();
    }
  });
});
