import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { forwardedPrefix, type AppRecord } from "../src/apps.ts";
import { appsResponse } from "../src/apps-serve.ts";
import { createApp } from "../src/http.ts";
import { makeHob, type TestHob } from "./helpers.ts";

describe("forwardedPrefix 解析与安全校验", () => {
  it("提取合法的子路径前缀并去掉末尾斜杠", () => {
    expect(forwardedPrefix("/assistant-app")).toBe("/assistant-app");
    expect(forwardedPrefix("/assistant-app/")).toBe("/assistant-app");
    expect(forwardedPrefix("/a/b/c///")).toBe("/a/b/c");
    expect(forwardedPrefix("/assistant-app, /other")).toBe("/assistant-app");
  });

  it("根路径、空值或非法值返回空字符串", () => {
    expect(forwardedPrefix(undefined)).toBe("");
    expect(forwardedPrefix(null)).toBe("");
    expect(forwardedPrefix("")).toBe("");
    expect(forwardedPrefix("/")).toBe("");
    expect(forwardedPrefix("//evil.example")).toBe("");
    expect(forwardedPrefix("/../etc")).toBe("");
    expect(forwardedPrefix("https://evil.example/app")).toBe("");
    expect(forwardedPrefix("/app?x=1")).toBe("");
    expect(forwardedPrefix("/app#frag")).toBe("");
  });
});

describe("服务端反代子路径（X-Forwarded-Prefix）支持", () => {
  let hob: TestHob;
  let app: ReturnType<typeof createApp>;
  let cookie: string;

  beforeEach(async () => {
    hob = makeHob();
    app = createApp(hob.runtime, { home: hob.home });
    const login = await app.request("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "test" }),
    });
    cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
  });

  afterEach(async () => {
    await hob.runtime.apps.close();
    hob.close();
  });

  it("插件 OAuth 的预览和授权请求使用同一个公开回调，仍然校验 Origin", async () => {
    const server = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      const metadata = req.url?.startsWith("/.well-known/oauth-protected-resource")
        ? { resource: `${issuer}/mcp`, authorization_servers: [issuer] }
        : { issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, response_types_supported: ["code"], code_challenge_methods_supported: ["S256"] };
      res.end(JSON.stringify(metadata));
    });
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      hob.runtime.plugins.oauthTarget = (id, service) => ({ home: hob.home, id, service, url: `${issuer}/mcp`, config: { clientId: "demo" } });
      const path = "/api/plugins/demo/services/demo/oauth";
      const origin = "https://console.example:8443";
      const headers = { cookie, host: "internal", "x-forwarded-host": "console.example:8443" };
      for (const [prefix, expected] of [["/a/b/", "/a/b"], ["//invalid", ""], ["", ""]] as const) {
        const common = { ...headers, ...(prefix && { "x-forwarded-prefix": prefix }) };
        const callback = `${origin}${expected}/api/plugins/oauth/callback`;
        const info = await app.request(path, { headers: { ...common, referer: `${origin}/a/b/?a=hob` } });
        expect.soft((await info.json()).callbackUrl).toBe(callback);
        const start = await app.request(path, { method: "POST", headers: { ...common, origin } });
        expect(start.status).toBe(200);
        const result = await start.json();
        expect.soft(result.callbackUrl).toBe(callback);
        expect.soft(new URL(result.authorizationUrl).searchParams.get("redirect_uri")).toBe(callback);
      }
      for (const [value, status] of [["", 400], [`${origin}/a/b`, 400], ["https://other.example", 403]] as const) {
        expect((await app.request(path, { method: "POST", headers: { ...headers, origin: value } })).status).toBe(status);
      }
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  it("GET /api/webhooks 自动拼接 X-Forwarded-Prefix；不带该头时保持根路径行为", async () => {
    const withPrefix = await app.request("http://127.0.0.1:30148/api/webhooks", {
      headers: {
        cookie,
        "x-forwarded-proto": "https",
        "x-forwarded-host": "hob.example",
        "x-forwarded-prefix": "/assistant-app/",
      },
    });
    expect(withPrefix.status).toBe(200);
    const bodyWith = (await withPrefix.json()) as { baseUrl: string };
    expect(bodyWith.baseUrl).toBe("https://hob.example/assistant-app");

    const withoutPrefix = await app.request("http://127.0.0.1:30148/api/webhooks", {
      headers: {
        cookie,
        "x-forwarded-proto": "https",
        "x-forwarded-host": "hob.example",
      },
    });
    expect(withoutPrefix.status).toBe(200);
    const bodyWithout = (await withoutPrefix.json()) as { baseUrl: string };
    expect(bodyWithout.baseUrl).toBe("https://hob.example");
  });

  it("Webhook 以本次请求生成地址，工具跟随已登录的路径，指定公开基址时两边一致", async () => {
    const headers = { cookie, host: "internal", "x-forwarded-host": "console.example:8443", "x-forwarded-proto": "https", "x-forwarded-prefix": "/a/b" };
    await appsResponse(hob.runtime, new Request("http://internal/api/webhooks", { headers }), "hob");
    expect.soft(hob.runtime.webhooks.baseUrl()).toBe("https://console.example:8443/a/b");
    const response = await app.request("/api/webhooks", { method: "POST", headers: { ...headers, "content-type": "application/json", "x-forwarded-prefix": "/sibling" }, body: JSON.stringify({ name: "demo", assistantId: "hob" }) });
    expect(response.status).toBe(201);
    const created = await response.json();
    expect(created.url).toBe(`https://console.example:8443/sibling${created.webhook.endpointPath}`);
    const explicit = makeHob({}, { env: { HOB_WEBHOOK_BASE_URL: "https://public.example/hook/" } });
    try {
      const other = createApp(explicit.runtime, { home: explicit.home });
      const login = await other.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const own = login.headers.get("set-cookie")!.split(";")[0]!;
      const list = await other.request("/api/webhooks", { headers: { ...headers, cookie: own } });
      expect.soft((await list.json()).baseUrl).toBe("https://public.example/hook");
      expect.soft(explicit.runtime.webhooks.baseUrl()).toBe("https://public.example/hook");
    } finally { explicit.close(); }
  });

  it("sameOrigin 应用地址、登录跳转、密钥 cookie Path 与 CORS Origin 均兼容 X-Forwarded-Prefix", async () => {
    hob.runtime.config.apps.sameOrigin = true;
    const dir = join(hob.home, "site-app");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.html"), "<h1>ok</h1>");
    const rec: AppRecord = {
      id: "site",
      name: "Site",
      summary: "demo",
      assistantId: "hob",
      dir,
      web: true,
      access: "private",
      running: false,
      status: "stopped",
      since: new Date().toISOString(),
      autostart: true,
      createdAt: new Date().toISOString(),
    };
    hob.runtime.apps.save(rec);
    await hob.runtime.apps.run(rec);

    // 模拟已登录请求经过子路径反代，触发 recordOrigin
    await appsResponse(
      hob.runtime,
      new Request("http://127.0.0.1:30148/api/apps", {
        headers: {
          cookie,
          "x-forwarded-proto": "https",
          "x-forwarded-host": "hob.example",
          "x-forwarded-prefix": "/assistant-app",
        },
      }),
      "hob",
    );

    expect(hob.runtime.apps.hobOriginUrl()).toBe("https://hob.example");
    expect(hob.runtime.apps.hobBase()).toBe("https://hob.example/assistant-app");
    expect(hob.runtime.apps.address(rec)).toEqual({ url: "https://hob.example/assistant-app/apps/site/" });
    expect(hob.runtime.apps.settings()).toMatchObject({
      mode: "same",
      url: "https://hob.example/assistant-app/apps/site/",
      probe: "https://hob.example/assistant-app/apps/site/.hob/ping",
    });

    // CORS 探测仍用纯 origin（不含子路径）匹配浏览器 Origin 头
    const ping = await appsResponse(
      hob.runtime,
      new Request("http://127.0.0.1:30148/apps/site/.hob/ping", {
        headers: { origin: "https://hob.example", "x-forwarded-prefix": "/assistant-app" },
      }),
      "hob",
    );
    expect(ping?.status).toBe(200);
    expect(ping?.headers.get("access-control-allow-origin")).toBe("https://hob.example");

    // 未登录访问同源私有应用时跳回子路径登录首页
    const loggedOut = await appsResponse(
      hob.runtime,
      new Request("http://127.0.0.1:30148/apps/site/", {
        headers: { "x-forwarded-prefix": "/assistant-app" },
      }),
      "hob",
    );
    expect(loggedOut?.status).toBe(302);
    expect(loggedOut?.headers.get("location")).toBe("/assistant-app/");

    // key 档位应用的访问密钥 cookie Path 带子路径前缀
    hob.runtime.apps.setAccess(rec, "key");
    const keyRes = await appsResponse(
      hob.runtime,
      new Request(`http://127.0.0.1:30148/apps/site/?hob_key=${rec.key}`, {
        headers: {
          host: "hob.example",
          "x-forwarded-proto": "https",
          "x-forwarded-prefix": "/assistant-app",
        },
      }),
      "hob",
    );
    expect(keyRes?.status).toBe(302);
    expect(keyRes?.headers.get("location")).toBe("/assistant-app/apps/site/");
    expect(keyRes?.headers.get("set-cookie")).toContain("Path=/assistant-app/apps/site/; HttpOnly");
  });
});
