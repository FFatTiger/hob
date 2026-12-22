import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeSearch, type SearchSettings } from "../../shared/search.ts";
import {
  TINYFISH_FETCH_URL,
  TINYFISH_SEARCH_URL,
  createTinyFishSearchProvider,
  parseTinyFishSearchResults,
} from "../src/tinyfish-search.ts";
import { WebSearch } from "../src/search.ts";
import { writeSecret } from "../src/secrets.ts";

const homes: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function tempHome() {
  const home = mkdtempSync(join(tmpdir(), "hob-tinyfish-search-"));
  homes.push(home);
  return home;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("TinyFish 联网搜索与网页抓取", () => {
  it("normalizeSearch 包含 tinyfish，默认关闭", () => {
    expect(normalizeSearch([]).find((p) => p.name === "tinyfish")).toEqual({ name: "tinyfish", enabled: false });
  });

  it("parseTinyFishSearchResults 去重、过滤非 http 链接并按数量截取", () => {
    const parsed = parseTinyFishSearchResults({
      results: [
        { position: 1, title: "A", url: "https://a.example/", snippet: " first " },
        { title: "dup", url: "https://a.example/", snippet: "dup" },
        { title: "ftp", url: "ftp://files.example/x", snippet: "x" },
        null,
        { url: "https://b.example/page", snippet: "" },
        { title: "C", url: "https://c.example/", snippet: "third" },
      ],
    }, 2);
    expect(parsed).toEqual([
      { title: "A", url: "https://a.example/", snippet: "first" },
      { title: "b.example", url: "https://b.example/page", snippet: "" },
    ]);
    expect(() => parseTinyFishSearchResults({ message: "busy" }, 5)).toThrow("results");
  });

  it("通过 WebSearch 调用 TinySearch 与 TinyFetch，Key 只放在请求头", async () => {
    const seen: Array<{ url: string; method: string; headers: Record<string, string>; body: unknown; redirect?: string }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      seen.push({
        url,
        method: init?.method ?? "GET",
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        redirect: init?.redirect,
      });
      if (url.startsWith(TINYFISH_SEARCH_URL)) {
        return json({ query: "q", results: [{ title: "TinySearch", url: "https://docs.tinyfish.ai/tinysearch", snippet: "web search for agents" }], total_results: 1, page: 0 });
      }
      if (url === TINYFISH_FETCH_URL) {
        return json({ results: [{ url: "https://example.test/article", final_url: "https://example.test/article", title: "Article", text: "# Article\n\nBody" }], errors: [] });
      }
      return json({}, 404);
    });

    const home = tempHome();
    writeSecret(home, "search:tinyfish", "  tf-key  ");
    const settings: SearchSettings = [{ name: "tinyfish", enabled: true }];
    const service = new WebSearch(home, () => settings);

    const search = await service.search("agent search api", "fast", 5);
    expect(search.providers).toEqual(["tinyfish"]);
    expect(search.results).toEqual([
      { title: "TinySearch", url: "https://docs.tinyfish.ai/tinysearch", snippet: "web search for agents", sources: ["tinyfish"] },
    ]);
    const page = await service.fetch("https://example.test/article");
    expect(page).toMatchObject({ title: "Article", text: "# Article\n\nBody", contentType: "text/markdown", truncated: false });

    expect(seen.map((s) => [s.method, s.url])).toEqual([
      ["GET", `${TINYFISH_SEARCH_URL}?query=agent+search+api`],
      ["POST", TINYFISH_FETCH_URL],
    ]);
    for (const request of seen) {
      expect(request.headers["X-API-Key"]).toBe("tf-key");
      expect(request.headers["X-TF-Client-Name"]).toBe("hob");
      expect(request.redirect).toBe("error");
      expect(request.url).not.toContain("tf-key");
    }
    expect(seen[1]!.body).toEqual({ urls: ["https://example.test/article"], format: "markdown", ttl: 3600, per_url_timeout_ms: 12_000 });
  });

  it("把 HTTP 错误映射成中文提示并隐藏 Key", async () => {
    const provider = createTinyFishSearchProvider("tf-secret");
    const cases: Array<[number, string]> = [
      [400, "参数无效"],
      [401, "API Key 无效"],
      [402, "额度不足"],
      [403, "请求被拒绝"],
      [429, "速率限制"],
      [503, "暂时不可用"],
      [504, "超时"],
      [500, "请求失败"],
    ];
    for (const [status, text] of cases) {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(json({ error: { code: "X", message: "bad key tf-secret" } }, status));
      const error = await provider.search("q").catch((e: Error) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain(text);
      expect((error as Error).message).toContain(`HTTP ${status}`);
      expect((error as Error).message).not.toContain("tf-secret");
    }
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("<html>", { status: 200 }));
    await expect(provider.search("q")).rejects.toThrow("无效的 JSON");
  });

  it("单个网址抓取失败时给出错误码；空正文报错", async () => {
    const provider = createTinyFishSearchProvider("tf-key");
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(json({ results: [], errors: [{ url: "https://example.test/x", error: "target_http_error", status: 403 }] }))
      .mockResolvedValueOnce(json({ results: [{ url: "https://example.test/x", text: "  " }], errors: [] }));
    await expect(provider.fetch("https://example.test/x")).rejects.toThrow("target_http_error 403");
    await expect(provider.fetch("https://example.test/x")).rejects.toThrow("未返回正文");
  });

  it("请求前拦下空搜索词、超长搜索词、无效 Key、非法网址和内网地址", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    expect(() => createTinyFishSearchProvider(undefined)).toThrow("未配置");
    expect(() => createTinyFishSearchProvider("  ")).toThrow("未配置");
    for (const bad of ["bad\nkey", "bad key", "k\u00e9y"]) {
      expect(() => createTinyFishSearchProvider(bad)).toThrow("无效字符");
      try { createTinyFishSearchProvider(bad); } catch (e) { expect((e as Error).message).not.toContain(bad); }
    }
    const provider = createTinyFishSearchProvider("tf-key");
    await expect(provider.search("   ")).rejects.toThrow("不能为空");
    await expect(provider.search("x".repeat(2001))).rejects.toThrow("2000");
    await expect(provider.fetch("not-a-url")).rejects.toThrow("网址无效");
    await expect(provider.fetch("file:///etc/passwd")).rejects.toThrow("仅支持 http 和 https");
    await expect(provider.fetch("https://user:pass@example.test/")).rejects.toThrow("用户名或密码");
    for (const url of ["http://127.0.0.1/", "http://10.0.0.1/", "http://localhost:8080/", "http://[::1]/"]) {
      await expect(provider.fetch(url), url).rejects.toThrow("内网或本机");
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("未配置 Key 时 WebSearch 报告服务商错误而不是崩溃", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const service = new WebSearch(tempHome(), () => [{ name: "tinyfish", enabled: true }]);
    await expect(service.search("q")).rejects.toThrow("未配置 TinyFish");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
