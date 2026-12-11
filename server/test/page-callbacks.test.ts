import { describe, expect, it, vi } from "vitest";
import { transformSync } from "esbuild";
import type { Frame, Page } from "playwright-core";
import { currentPage, DesktopToolSession } from "../src/desktop-tools.ts";
import { fillLoginPage, pageInfo } from "../src/login.ts";
import { scanTotpSecret } from "../src/totp-setup.ts";

/**
 * 送进网页里执行的回调（page.evaluate / locator.evaluateAll / frame.evaluate）是按源码序列化的。
 * Hob 用 tsx 跑（node --import tsx），tsx 的 esbuild 开着 keepNames：函数体里 `const x = () => …` 这种带名字的函数表达式
 * 会被塞一个 __name(...) 调用，页面里没有这个函数，就是 ReferenceError（vitest 这边 keepNames 是关的，所以别的测试发现不了）。
 * 这里把每个回调按 tsx 的方式再转一遍，看里面有没有 __name。
 */
describe("送进页面执行的回调", () => {
  it("按 tsx 的方式转（keepNames）以后，回调里没有 __name", async () => {
    const captured: Record<string, string> = {};
    const store = (name: string, fn: unknown) => { captured[name] = String(fn); };
    const fakePage = {
      url: () => "https://registry.example.test/login",
      mainFrame: () => fakePage,
      frames: () => [fakePage],
      evaluate: async (fn: unknown) => { store("currentPage", fn); return { focus: false, visible: true }; },
      locator: () => ({
        evaluateAll: async (fn: unknown, arg?: unknown) => {
          store(arg ? "verifyLoginFill" : "pageInfo", fn);
          if (arg) return { username: "u", passwordLength: "secret-value".length, submitDisabled: false };
          return [
            { type: "text", autocomplete: "username", name: "user", id: "user", value: "", index: 0 },
            { type: "password", autocomplete: "current-password", name: "pass", id: "pass", value: "", index: 1 },
          ];
        },
        nth: () => ({ fill: async () => {} }),
      }),
    } as unknown as Page;
    const fakeFrame = { evaluate: async (fn: unknown) => { store("collectInPage", fn); return []; } } as unknown as Frame;
    await pageInfo(fakePage);
    await currentPage([fakePage]);
    await scanTotpSecret(fakeFrame);
    vi.spyOn(DesktopToolSession.prototype, "openCurrentPage").mockImplementation(async () => ({ page: fakePage, browser: {} as never, close: async () => {} }) as never);
    vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
    try {
      await fillLoginPage({ home: "/tmp", plugins: { credentialProviders: () => [{ pluginId: "vault", providerName: "密码库" }], callCredential: async () => ({ username: "u", password: "secret-value" }) } } as never, "hob", { provider: "vault", providerName: "密码库", id: "1", name: "n", username: "u", uris: ["https://registry.example.test/"] }, "registry.example.test", async () => ({ username: "u", password: "secret-value" }));
    } finally { vi.restoreAllMocks(); }
    expect(Object.keys(captured).sort()).toEqual(["collectInPage", "currentPage", "pageInfo", "verifyLoginFill"]);
    for (const [name, source] of Object.entries(captured)) {
      // 转（keepNames）完在 Node 里真跑一遍拿到函数，再看 Playwright 将来序列化的那个源码（String(fn)）：外层函数自己带不带 __name 不要紧，页面里跑的是函数体
      const { code } = transformSync(`const fn = ${source};`, { loader: "ts", format: "esm", keepNames: true, target: "es2022" });
      const fn = new Function(`${code}; return fn;`)() as () => unknown;
      expect(String(fn), `${name} 的回调里有 __name`).not.toContain("__name(");
    }
  });
});
