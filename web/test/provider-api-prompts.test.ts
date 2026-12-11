import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser } from "./chrome.ts";

let server: ViteDevServer;
let cacheDir: string;
let browser: Browser;
let page: Page;
let baseUrl: string;
const TIMEOUT = 90_000;

beforeAll(async () => {
  cacheDir = mkdtempSync(join(tmpdir(), "hob-api-prompts-vite-"));
  server = await createServer({ cacheDir, server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  const address = server.httpServer?.address();
  if (!address || typeof address === "string") throw new Error("测试服务器没有端口");
  baseUrl = `http://127.0.0.1:${address.port}`;
  browser = await launchTestBrowser();
  page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: "zh-CN" });
  page.setDefaultTimeout(30_000);
});

afterAll(async () => {
  await page?.close().catch(() => undefined);
  await browser?.close();
  await server?.close();
  if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
});

async function openScenario(scenario: string) {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.goto(`${baseUrl}/test/provider-api-prompts-fixture.html?scenario=${scenario}`, { waitUntil: "load" });
  await page.waitForSelector(".plugin-login-card");
}

describe("供应商插件 API + prompts 登录交互", () => {
  it("api + hasPrompts + hasAuthorize（Cloudflare 形态）：密码遮罩、校验报错、上一步回退与仅凭 inputs 完成登录", async () => {
    const apiKeyCalls: Record<string, unknown>[] = [];
    await openScenario("cf-prompts");

    await page.route("**/api/plugins/cloudflare-workers-ai/providers/cloudflare-workers-ai/auth/prompt", async (route) => {
      const body = route.request().postDataJSON() as {
        methodIndex: number;
        inputs?: Record<string, string>;
        validateKey?: string;
        validateValue?: string;
      };
      if (body.validateKey === "token") {
        const err = body.validateValue?.trim() ? null : "API Token required";
        await route.fulfill({ json: { error: err } });
        return;
      }
      if (body.validateKey === "accountId") {
        const v = (body.validateValue ?? "").trim();
        const err = !v || /^[0-9a-f]{32}$/i.test(v) ? null : "Account ID must be 32 hex characters";
        await route.fulfill({ json: { error: err } });
        return;
      }
      const inputs = body.inputs ?? {};
      if (!("token" in inputs)) {
        await route.fulfill({
          json: {
            prompt: {
              type: "password",
              key: "token",
              message: "API Token",
              placeholder: "Cloudflare API token with Workers AI:Edit permission",
            },
            hasAuthorize: true,
          },
        });
        return;
      }
      if (!("accountId" in inputs)) {
        await route.fulfill({
          json: {
            prompt: {
              type: "text",
              key: "accountId",
              message: "Account ID (optional; falls back to the plugin's accountId option)",
              placeholder: "32 hex characters",
            },
            hasAuthorize: true,
          },
        });
        return;
      }
      await route.fulfill({ json: { prompt: null, hasAuthorize: true } });
    });

    await page.route("**/api/plugins/cloudflare-workers-ai/providers/cloudflare-workers-ai/auth/api-key", async (route) => {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      apiKeyCalls.push(body);
      await route.fulfill({ json: { accountId: "acc-1", models: [], plugin: {} } });
    });

    // 初始页：引导入口，不出通用 API 密钥输入框
    expect(await page.locator(".plugin-login-title").textContent()).toContain("Cloudflare API Token");
    expect(await page.locator("input").count()).toBe(0);

    // 点开始登录 -> 第 1 步密码框（默认 type=password）
    await page.getByRole("button", { name: "开始登录" }).click();
    const pwInput = page.locator(".plugin-pw input");
    await expect.poll(() => pwInput.getAttribute("type")).toBe("password");

    // 空提交触发校验错误
    await page.getByRole("button", { name: "继续" }).click();
    await expect.poll(() => page.getByRole("alert").textContent()).toBe("API Token required");

    // 明文切换与重新遮罩
    await pwInput.fill("cf_tok_demo_secret");
    await page.getByRole("button", { name: "显示密钥" }).click();
    expect(await pwInput.getAttribute("type")).toBe("text");
    await page.getByRole("button", { name: "隐藏密钥" }).click();
    expect(await pwInput.getAttribute("type")).toBe("password");

    // 进入第 2 步：显示「第 2 步」和「上一步」按钮
    await page.getByRole("button", { name: "继续" }).click();
    await expect.poll(() => page.locator(".plugin-login-head .plugin-state").textContent()).toBe("第 2 步");
    const acctInput = page.locator("input.field");
    expect(await acctInput.getAttribute("placeholder")).toBe("32 hex characters");

    // 校验非法 Account ID
    await acctInput.fill("not-hex");
    await page.getByRole("button", { name: "继续" }).click();
    await expect.poll(() => page.getByRole("alert").textContent()).toBe("Account ID must be 32 hex characters");

    // 点击「上一步」回到第 1 步，保留已填 token 且恢复密码遮罩
    await page.getByRole("button", { name: "上一步" }).click();
    await expect.poll(() => page.locator(".plugin-pw input").inputValue()).toBe("cf_tok_demo_secret");
    expect(await page.locator(".plugin-pw input").getAttribute("type")).toBe("password");

    // 重新进入第 2 步并提交合法 32 位十六进制 Account ID
    await page.getByRole("button", { name: "继续" }).click();
    const validAccountId = "0123456789abcdef0123456789abcdef";
    await page.locator("input.field").fill(validAccountId);
    await page.getByRole("button", { name: "继续" }).click();

    await expect.poll(() => page.locator("#events").textContent()).toBe("done");
    expect(apiKeyCalls).toEqual([
      {
        methodIndex: 0,
        inputs: { token: "cf_tok_demo_secret", accountId: validAccountId },
      },
    ]);
    expect("key" in (apiKeyCalls[0] ?? {})).toBe(false);
  }, TIMEOUT);

  it("api + keyless + hasPrompts + hasAuthorize（SAP 形态）：提交失败留在提问框改值，重试后成功", async () => {
    const apiKeyCalls: Record<string, unknown>[] = [];
    await openScenario("sap-keyless-prompts");

    await page.route("**/api/plugins/sap-aicore/providers/sap-aicore/auth/prompt", async (route) => {
      const body = route.request().postDataJSON() as { inputs?: Record<string, string>; validateKey?: string };
      if (body.validateKey) {
        await route.fulfill({ json: { error: null } });
        return;
      }
      if (!("credentialFile" in (body.inputs ?? {}))) {
        await route.fulfill({
          json: {
            prompt: {
              type: "text",
              key: "credentialFile",
              message: "Absolute path to your SAP AI Core credential file",
            },
            hasAuthorize: true,
          },
        });
        return;
      }
      await route.fulfill({ json: { prompt: null, hasAuthorize: true } });
    });

    await page.route("**/api/plugins/sap-aicore/providers/sap-aicore/auth/api-key", async (route) => {
      const body = route.request().postDataJSON() as { inputs?: Record<string, string> };
      apiKeyCalls.push(body);
      if (body.inputs?.credentialFile !== "/etc/demo/sap-key.json") {
        await route.fulfill({ status: 400, json: { error: "credential file could not be read" } });
        return;
      }
      await route.fulfill({ json: { accountId: "acc-sap", models: [], plugin: {} } });
    });

    // keyless + prompts 走提问入口，不显示「立即启用」
    expect(await page.getByRole("button", { name: "立即启用" }).count()).toBe(0);
    await page.getByRole("button", { name: "开始登录" }).click();

    const fileInput = page.locator("input.field");
    await fileInput.fill("/bad/path.json");
    await page.getByRole("button", { name: "继续" }).click();

    // 后端报错后留在当前提问页，不丢失输入
    await expect.poll(() => page.getByRole("alert").textContent()).toBe("credential file could not be read");
    expect(await fileInput.inputValue()).toBe("/bad/path.json");

    // 修改后重试成功
    await fileInput.fill("/etc/demo/sap-key.json");
    await page.getByRole("button", { name: "继续" }).click();
    await expect.poll(() => page.locator("#events").textContent()).toBe("done");
    expect(apiKeyCalls).toEqual([
      { methodIndex: 0, inputs: { credentialFile: "/bad/path.json" } },
      { methodIndex: 0, inputs: { credentialFile: "/etc/demo/sap-key.json" } },
    ]);
  }, TIMEOUT);

  it("api + hasPrompts + 无 authorize（LiteLLM 形态）：先提问再进 API 密钥框，合并提交 key 与 inputs", async () => {
    const apiKeyCalls: Record<string, unknown>[] = [];
    await openScenario("litellm-prompts-and-key");

    await page.route("**/api/plugins/litellm/providers/litellm/auth/prompt", async (route) => {
      const body = route.request().postDataJSON() as { inputs?: Record<string, string>; validateKey?: string };
      if (body.validateKey) {
        await route.fulfill({ json: { error: null } });
        return;
      }
      if (!("baseURL" in (body.inputs ?? {}))) {
        await route.fulfill({
          json: {
            prompt: {
              type: "text",
              key: "baseURL",
              message: "LiteLLM Base URL",
              placeholder: "http://127.0.0.1:4000",
            },
            hasAuthorize: false,
          },
        });
        return;
      }
      await route.fulfill({ json: { prompt: null, hasAuthorize: false } });
    });

    await page.route("**/api/plugins/litellm/providers/litellm/auth/api-key", async (route) => {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      apiKeyCalls.push(body);
      await route.fulfill({ json: { accountId: "acc-lite", models: [], plugin: {} } });
    });

    await page.getByRole("button", { name: "开始登录" }).click();
    await page.locator("input.field").fill("https://proxy.example.test");
    await page.getByRole("button", { name: "继续" }).click();

    // 进入第 2 步 API 密钥表单
    await expect.poll(() => page.locator(".plugin-login-title").textContent()).toBe("使用 API 密钥登录");
    expect(await page.locator(".plugin-login-head .plugin-state").textContent()).toBe("第 2 步");

    // 密钥为空会被拦截，不发请求
    await page.getByRole("button", { name: "保存并登录" }).click();
    await expect.poll(() => page.getByRole("alert").textContent()).toBe("请填写 API 密钥");
    expect(apiKeyCalls).toHaveLength(0);

    // 点上一步可改 Base URL，再回到密钥表单
    await page.getByRole("button", { name: "上一步" }).click();
    await expect.poll(() => page.locator("input.field").inputValue()).toBe("https://proxy.example.test");
    await page.locator("input.field").fill("https://proxy-v2.example.test");
    await page.getByRole("button", { name: "继续" }).click();

    await page.locator(".plugin-pw input").fill("sk-litellm-demo");
    await page.getByRole("button", { name: "保存并登录" }).click();
    await expect.poll(() => page.locator("#events").textContent()).toBe("done");
    expect(apiKeyCalls).toEqual([
      {
        methodIndex: 0,
        key: "sk-litellm-demo",
        inputs: { baseURL: "https://proxy-v2.example.test" },
      },
    ]);
  }, TIMEOUT);

  it("多方式切换：普通 API Key、带提问 API、普通 keyless 与带密码提问的 OAuth 均正常", async () => {
    const apiKeyCalls: Record<string, unknown>[] = [];
    const oauthStartCalls: Record<string, unknown>[] = [];
    let promptCalls = 0;
    await openScenario("multi-methods");

    await page.route("**/api/plugins/demo-multi/providers/demo-multi/auth/prompt", async (route) => {
      promptCalls++;
      const body = route.request().postDataJSON() as { methodIndex: number; inputs?: Record<string, string>; validateKey?: string };
      if (body.validateKey) {
        await route.fulfill({ json: { error: null } });
        return;
      }
      if (body.methodIndex === 1) {
        if (!("refresh" in (body.inputs ?? {}))) {
          await route.fulfill({
            json: { prompt: { type: "password", key: "refresh", message: "Refresh token" }, hasAuthorize: true },
          });
          return;
        }
        await route.fulfill({ json: { prompt: null, hasAuthorize: true } });
        return;
      }
      if (body.methodIndex === 3) {
        if (!("pat" in (body.inputs ?? {}))) {
          await route.fulfill({
            json: { prompt: { type: "password", key: "pat", message: "Personal Access Token", placeholder: "pt-..." }, hasAuthorize: true },
          });
          return;
        }
        await route.fulfill({ json: { prompt: null, hasAuthorize: true } });
        return;
      }
      await route.fulfill({ json: { prompt: null } });
    });

    await page.route("**/api/plugins/demo-multi/providers/demo-multi/auth/api-key", async (route) => {
      apiKeyCalls.push(route.request().postDataJSON() as Record<string, unknown>);
      await route.fulfill({ json: { accountId: "acc-1", models: [], plugin: {} } });
    });

    await page.route("**/api/plugins/demo-multi/providers/demo-multi/auth/start", async (route) => {
      oauthStartCalls.push(route.request().postDataJSON() as Record<string, unknown>);
      await route.fulfill({
        json: {
          sessionId: "s-oauth-1",
          pluginId: "demo-multi",
          providerId: "demo-multi",
          methodIndex: 3,
          kind: "server_poll",
          status: "completed",
          createdAt: "2026-12-11T00:00:00.000Z",
          expiresAt: "2026-12-11T00:10:00.000Z",
        },
      });
    });

    const methodSelect = page.locator("label", { hasText: "登录方式" }).locator("select");

    // 1. 方式 0：普通 API Key 直接显示表单并提交
    expect(await page.locator(".plugin-login-title").textContent()).toBe("使用 API 密钥登录");
    await page.locator(".plugin-pw input").fill("perm-demo-key");
    await page.getByRole("button", { name: "保存并登录" }).click();
    await expect.poll(() => apiKeyCalls.length).toBe(1);
    expect(apiKeyCalls[0]).toEqual({ methodIndex: 0, key: "perm-demo-key" });
    expect(promptCalls).toBe(0);

    // 2. 方式 2：普通 keyless 直接显示「立即启用」且不调 prompt
    await methodSelect.selectOption("2");
    await expect.poll(() => page.getByRole("button", { name: "立即启用" }).isVisible()).toBe(true);
    await page.getByRole("button", { name: "立即启用" }).click();
    await expect.poll(() => apiKeyCalls.length).toBe(2);
    expect(apiKeyCalls[1]).toEqual({ methodIndex: 2 });
    expect(promptCalls).toBe(0);

    // 3. 方式 1：Refresh token（api + hasPrompts）走 password 提问框并提交 inputs
    await methodSelect.selectOption("1");
    await page.getByRole("button", { name: "开始登录" }).click();
    await expect.poll(() => page.locator(".plugin-pw input").getAttribute("type")).toBe("password");
    await page.locator(".plugin-pw input").fill("rt_demo_value");
    await page.getByRole("button", { name: "继续" }).click();
    await expect.poll(() => apiKeyCalls.length).toBe(3);
    expect(apiKeyCalls[2]).toEqual({ methodIndex: 1, inputs: { refresh: "rt_demo_value" } });

    // 4. 方式 3：OAuth PAT 提问框同样以 password 遮罩并走 /auth/start
    await methodSelect.selectOption("3");
    await page.getByRole("button", { name: "开始登录" }).click();
    await expect.poll(() => page.locator(".plugin-pw input").getAttribute("type")).toBe("password");
    await page.locator(".plugin-pw input").fill("pt-demo-secret");
    await page.getByRole("button", { name: "继续" }).click();
    await expect.poll(() => oauthStartCalls.length).toBe(1);
    expect(oauthStartCalls[0]).toEqual({ methodIndex: 3, inputs: { pat: "pt-demo-secret" } });
  }, TIMEOUT);
});
