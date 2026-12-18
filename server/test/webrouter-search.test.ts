import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { normalizeSearch } from "../../shared/search.ts";
import {
  WEBROUTER_ERRORS,
  WebRouterSearchProvider,
  parseWebRouterOutput,
  webRouterArgs,
  webRouterEnv,
} from "../src/webrouter-search.ts";
import { WebSearch } from "../src/search.ts";

type Call = { file: string; args: string[]; options: Record<string, any> };

function fakeExec(result: { error?: Error & { code?: unknown }; stdout?: string }, calls: Call[] = []) {
  return (file: string, args: string[], options: Record<string, any>, callback: (error: any, stdout: string) => void) => {
    calls.push({ file, args, options });
    queueMicrotask(() => callback(result.error ?? null, result.stdout ?? ""));
  };
}

const OUTPUT = JSON.stringify({
  results: [
    { title: "Hob", url: "https://example.com/hob", description: "A personal assistant" },
    { title: "Relative", url: "/relative/link", description: "dropped" },
    { title: "", url: "http://example.org/b", content: "body text" },
    { title: "Script", url: "javascript:alert(1)" },
  ],
});

describe("WebRouter 免 Key 联网搜索", () => {
  it("normalizeSearch 包含 webrouter，默认不启用", () => {
    expect(normalizeSearch([]).find((p) => p.name === "webrouter")).toEqual({ name: "webrouter", enabled: false });
  });

  it("只把白名单里的环境变量传给子进程，API Key 不会传进去", () => {
    const env = webRouterEnv({
      PATH: "/usr/bin", HOME: "/home/u", HTTPS_PROXY: "http://proxy:8080", UV_CACHE_DIR: "/data/cache/tools/uv",
      NIMBLE_API_KEY: "secret-nimble", TAVILY_API_KEY: "secret-tavily", OPENAI_API_KEY: "secret-openai",
    });
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/u", HTTPS_PROXY: "http://proxy:8080", UV_CACHE_DIR: "/data/cache/tools/uv" });
  });

  it("参数固定，搜索词放在 -- 之后", () => {
    expect(webRouterArgs("--help me", 5)).toEqual([
      "--python", ">=3.11", "--from", "webrouter>=0.19,<0.20",
      "webrouter", "search", "-n", "5", "--no-data-apis", "--", "--help me",
    ]);
  });

  it("只保留 http(s) 链接，标题为空时用网址", () => {
    expect(parseWebRouterOutput(OUTPUT, 8)).toEqual([
      { title: "Hob", url: "https://example.com/hob", snippet: "A personal assistant" },
      { title: "http://example.org/b", url: "http://example.org/b", snippet: "body text" },
    ]);
  });

  it("通过 uvx 运行，在临时目录、不用 shell，环境里没有 Key", async () => {
    const calls: Call[] = [];
    const provider = new WebRouterSearchProvider(fakeExec({ stdout: OUTPUT }, calls) as any, { PATH: "/bin", NIMBLE_API_KEY: "secret" });
    const response = await provider.search("  hob assistant  ", 50);
    expect(response.results).toHaveLength(2);
    expect(calls[0].file).toBe("uvx");
    expect(calls[0].args).toContain("20");
    expect(calls[0].args.at(-1)).toBe("hob assistant");
    expect(calls[0].options.cwd).toBe(tmpdir());
    expect(calls[0].options.shell).toBeUndefined();
    expect(calls[0].options.env).toEqual({ PATH: "/bin" });
  });

  it("报错是固定文字，不带 stderr、错误详情或搜索词", async () => {
    const query = "private-query-1234";
    const failure = Object.assign(new Error(`Command failed: uvx ... ${query}\nTraceback secret-stderr`), { code: 1 });
    const cases: [Parameters<typeof fakeExec>[0], string][] = [
      [{ error: Object.assign(new Error("spawn uvx ENOENT"), { code: "ENOENT" }) }, WEBROUTER_ERRORS.missingUv],
      [{ error: failure }, WEBROUTER_ERRORS.failed],
      [{ error: Object.assign(new Error(`aborted ${query}`), { name: "AbortError" }) }, WEBROUTER_ERRORS.timeout],
      [{ stdout: `not json ${query}` }, WEBROUTER_ERRORS.invalidOutput],
    ];
    for (const [result, expected] of cases) {
      const error = await new WebRouterSearchProvider(fakeExec(result) as any, {}).search(query).catch((e: Error) => e);
      expect((error as Error).message).toBe(expected);
      expect((error as Error).message).not.toContain(query);
    }
  });

  it("WebSearch 启用 webrouter 时不需要 Key 就能搜索", async () => {
    const search = new WebSearch("/nonexistent-hob-home", () => [{ name: "webrouter", enabled: true }]);
    (search as any).client = () => new WebRouterSearchProvider(fakeExec({ stdout: OUTPUT }) as any, {});
    const result = await search.search("hob");
    expect(result.providers).toEqual(["webrouter"]);
    expect(result.results.map((r) => r.url)).toEqual(["https://example.com/hob", "http://example.org/b"]);
  });
});
