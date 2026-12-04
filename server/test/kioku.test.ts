import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { setLocale } from "../../shared/i18n.ts";
import type {
  Assistant,
  KiokuDevicePollResult,
  KiokuDeviceStartResult,
  KiokuImportView,
  LocalMemoryMigrateResult,
  MemoryConfig,
} from "../../shared/types.ts";
import { browserShellEnv } from "../src/desktop-tools.ts";
import { createApp } from "../src/http.ts";
import {
  buildKiokuTools,
  clearKiokuEnvProfileCache,
  clip,
  formatKiokuBootStable,
  formatKiokuEpisodes,
  inspectLocalMemory,
  isTrivialPrompt,
  kiokuConnection,
  KiokuMemoryAdapter,
  KiokuService,
  parseLocalMemoryEntries,
  probeKioku,
  saveKiokuConnection,
} from "../src/memory/providers/kioku.ts";
import { activityLabel } from "../src/router-activity.ts";
import { toolTitle } from "../src/transcript.ts";
import { call, makeHob, text, waitFor } from "./helpers.ts";

const tempDirs: string[] = [];
function tempDir(prefix = "hob-kioku-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function kiokuConfigFile(home: string): string {
  return join(home, "system", "kioku", "config.json");
}

afterEach(() => {
  setLocale("zh-CN");
  clearKiokuEnvProfileCache();
  for (const key of ["HOB_KIOKU_URL", "HOB_KIOKU_API_KEY", "HOB_KIOKU_API_KEY_FILE", "HOB_LOCAL_KIOKU_CONFIG_DIR"]) {
    delete process.env[key];
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function signedIn(hob: ReturnType<typeof makeHob>) {
  const app = createApp(hob.runtime, { home: hob.home });
  const response = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
  return { app, cookie };
}

function makeWhoAmI(overrides: Partial<{
  name: string;
  prefix: string;
  canWrite: boolean;
  canResolveCredentials: boolean;
  allowedRealms: string[] | null;
  focusRealms: string[] | null;
  envs: string[];
  pendingDreamCount: number;
}> = {}) {
  return {
    accountName: "Owner",
    key: {
      id: "11111111-1111-4111-8111-111111111111",
      name: overrides.name ?? "Hob Main",
      prefix: overrides.prefix ?? "kk_abc",
      runtimeFamily: "hob",
      envs: overrides.envs ?? ["prod"],
      allowedRealms: overrides.allowedRealms === undefined ? ["personal", "work"] : overrides.allowedRealms,
      focusRealms: overrides.focusRealms === undefined ? ["work"] : overrides.focusRealms,
      canWrite: overrides.canWrite ?? true,
      canResolveCredentials: overrides.canResolveCredentials ?? false,
    },
    client: { slug: "hob", name: overrides.name ?? "Hob Main", runtimeFamily: "hob" },
    ...(overrides.pendingDreamCount !== undefined ? { pendingDreamCount: overrides.pendingDreamCount } : {}),
  };
}

describe("Kioku 配置安全与部署态", () => {
  it("0700 目录 / 0600 原子写、保留未知键、换地址清旧 Key、永不回显明文", () => {
    const home = tempDir();
    const dir = join(home, "system", "kioku");
    mkdirSync(dir, { recursive: true });
    writeFileSync(kiokuConfigFile(home), JSON.stringify({ custom_note: "keep-me" }));

    const saved = saveKiokuConnection(home, { baseUrl: "http://127.0.0.1:19001/", apiKey: "kk_secret_123" });
    expect(saved).toMatchObject({
      configured: true,
      baseUrl: "http://127.0.0.1:19001",
      source: "config",
      deployed: false,
      keyConfigured: true,
    });
    expect(JSON.stringify(saved)).not.toContain("kk_secret_123");
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(kiokuConfigFile(home)).mode & 0o777).toBe(0o600);

    // 同地址留空 apiKey 保留旧 Key 与未知键
    saveKiokuConnection(home, { baseUrl: "http://127.0.0.1:19001" });
    const sameDoc = JSON.parse(readFileSync(kiokuConfigFile(home), "utf8")) as Record<string, unknown>;
    expect(sameDoc).toMatchObject({ base_url: "http://127.0.0.1:19001", api_key: "kk_secret_123", custom_note: "keep-me" });

    // 换地址留空 apiKey 清掉旧 Key
    const changed = saveKiokuConnection(home, { baseUrl: "https://kioku.example.com" });
    expect(changed).toMatchObject({ configured: false, baseUrl: "https://kioku.example.com", keyConfigured: false });
    const changedDoc = JSON.parse(readFileSync(kiokuConfigFile(home), "utf8")) as Record<string, unknown>;
    expect(changedDoc.api_key).toBeUndefined();
    expect(changedDoc.custom_note).toBe("keep-me");
  });

  it("拒绝非法 URL（userinfo/query/hash/控制符/公网 http）、非法 Key 与符号链接", () => {
    const home = tempDir();
    expect(() => saveKiokuConnection(home, { baseUrl: "", apiKey: "kk_1" })).toThrow(/不能为空/);
    expect(() => saveKiokuConnection(home, { baseUrl: "http://kioku.example.com", apiKey: "kk_1" })).toThrow(/https/);
    expect(() => saveKiokuConnection(home, { baseUrl: "https://user:pass@kioku.example.com", apiKey: "kk_1" })).toThrow(/用户名/);
    expect(() => saveKiokuConnection(home, { baseUrl: "https://kioku.example.com?a=1", apiKey: "kk_1" })).toThrow(/查询参数/);
    expect(() => saveKiokuConnection(home, { baseUrl: "https://kioku.example.com#frag", apiKey: "kk_1" })).toThrow(/片段/);
    expect(() => saveKiokuConnection(home, { baseUrl: "https://kioku.example.com\n", apiKey: "kk_1" })).toThrow();
    expect(() => saveKiokuConnection(home, { baseUrl: "https://kioku.example.com", apiKey: "kk_坏密钥" })).toThrow(/ASCII/);
    expect(() => saveKiokuConnection(home, { baseUrl: "https://kioku.example.com", apiKey: "kk_with space" })).toThrow(/ASCII/);

    // 内网 / Tailscale / .local / .ts.net 允许明文 http
    expect(saveKiokuConnection(home, { baseUrl: "http://box.tail.ts.net:3000", apiKey: "kk_ok" }).configured).toBe(true);
    expect(saveKiokuConnection(home, { baseUrl: "http://nas.local:3000", apiKey: "kk_ok" }).configured).toBe(true);

    // 符号链接目录 / 文件必须拒绝
    const linkHome = tempDir();
    const realTarget = tempDir();
    mkdirSync(join(linkHome, "system"), { recursive: true });
    symlinkSync(realTarget, join(linkHome, "system", "kioku"));
    expect(() => saveKiokuConnection(linkHome, { baseUrl: "http://127.0.0.1:3000", apiKey: "kk_ok" })).toThrow(/符号链接/);
  });

  it("UTF-16 代理对安全 clip() 不会切开 emoji", () => {
    const sample = "ab🚀cd"; // "ab" (2) + "🚀" (2 UTF-16 code units) + "cd" (2)
    expect(clip(sample, 3)).toBe("ab");
    expect(clip(sample, 4)).toBe("ab🚀");
    expect(clip(sample, 10)).toBe(sample);
  });

  it("部署级环境变量（HOB_KIOKU_URL + HOB_KIOKU_API_KEY / _FILE）优先，且浏览器/UI 写入与 bash 均受保护", () => {
    const home = tempDir();
    const secretFile = join(tempDir(), "kioku.key");
    writeFileSync(secretFile, "kk_from_file\n", { mode: 0o600 });

    const envFile: NodeJS.ProcessEnv = {
      HOB_KIOKU_URL: "https://deploy.kioku.example/",
      HOB_KIOKU_API_KEY_FILE: secretFile,
    };
    const info = kiokuConnection(home, envFile);
    expect(info).toMatchObject({
      configured: true,
      baseUrl: "https://deploy.kioku.example",
      source: "env",
      deployed: true,
      keyConfigured: true,
    });
    expect(JSON.stringify(info)).not.toContain("kk_from_file");
    expect(() => saveKiokuConnection(home, { baseUrl: "http://127.0.0.1:3000", apiKey: "kk_new" }, envFile)).toThrow(/部署配置/);

    // bash 环境剥离 HOB_KIOKU_*
    const clean = browserShellEnv({
      PATH: "/usr/bin",
      HOB_KIOKU_URL: "https://deploy.kioku.example",
      HOB_KIOKU_API_KEY: "kk_secret",
      HOB_KIOKU_API_KEY_FILE: secretFile,
    });
    expect(clean.PATH).toBe("/usr/bin");
    expect(clean.HOB_KIOKU_URL).toBeUndefined();
    expect(clean.HOB_KIOKU_API_KEY).toBeUndefined();
    expect(clean.HOB_KIOKU_API_KEY_FILE).toBeUndefined();
  });
});

describe("Kioku 连接测试与权限探测（probeKioku）", () => {
  it("校验 health api===3、识别 503 database_unavailable、3xx redirect、401，并缓存 whoami 元数据", async () => {
    const home = tempDir();
    saveKiokuConnection(home, { baseUrl: "http://127.0.0.1:19002", apiKey: "kk_live_1" });

    // 503 database_unavailable
    const dbDown = async () =>
      new Response(JSON.stringify({ code: "database_unavailable", error: "db down" }), { status: 503 });
    expect(await probeKioku(home, {}, { fetchImpl: dbDown as typeof fetch })).toEqual({
      ok: false,
      reason: "database_unavailable",
    });

    // 3xx 重定向绝不跟随
    let redirectOpt: RequestRedirect | undefined;
    const redir = async (_url: string, init?: RequestInit) => {
      redirectOpt = init?.redirect;
      return new Response("", { status: 302, headers: { location: "https://evil.example" } });
    };
    expect(await probeKioku(home, {}, { fetchImpl: redir as typeof fetch })).toEqual({
      ok: false,
      reason: "redirect",
    });
    expect(redirectOpt).toBe("manual");

    // API 代际不兼容
    const oldApi = async () => new Response(JSON.stringify({ status: "ok", version: "0.9.0", api: 2 }), { status: 200 });
    expect(await probeKioku(home, {}, { fetchImpl: oldApi as typeof fetch })).toEqual({
      ok: false,
      reason: "incompatible_api",
    });

    // 保存的 Key 绝不发给另一个地址
    let leakedAuth: string | undefined;
    const probeOther = async (_url: string, init?: RequestInit) => {
      leakedAuth = (init?.headers as Record<string, string> | undefined)?.authorization;
      return new Response(JSON.stringify({ status: "ok", version: "1.1.0", api: 3 }), { status: 200 });
    };
    expect(await probeKioku(home, { baseUrl: "https://other.example" }, { fetchImpl: probeOther as typeof fetch })).toEqual({
      ok: false,
      reason: "missing_key",
    });
    expect(leakedAuth).toBeUndefined();

    // 正常通过：缓存 server_profile（含 pendingDreamCount、canWrite、canResolveCredentials、realms 等）
    const okFetch = async (url: string, init?: RequestInit) => {
      expect(init?.redirect).toBe("manual");
      if (url.endsWith("/v1/health")) {
        return new Response(JSON.stringify({ status: "ok", version: "1.2.3", api: 3 }), { status: 200 });
      }
      if (url.endsWith("/v1/whoami")) {
        expect((init?.headers as Record<string, string>).authorization).toBe("Bearer kk_live_1");
        return new Response(JSON.stringify(makeWhoAmI({ canWrite: false, canResolveCredentials: true, pendingDreamCount: 7 })), {
          status: 200,
        });
      }
      return new Response("not found", { status: 404 });
    };

    const res = await probeKioku(home, {}, { fetchImpl: okFetch as typeof fetch });
    expect(res).toEqual({
      ok: true,
      baseUrl: "http://127.0.0.1:19002",
      serverVersion: "1.2.3",
      keyName: "Hob Main",
      keyPrefix: "kk_abc",
      canWrite: false,
      canResolveCredentials: true,
      allowedRealms: ["personal", "work"],
      focusRealms: ["work"],
      envs: ["prod"],
      pendingDreamCount: 7,
    });

    // kiokuConnection 读取缓存的非敏感元数据，且不含明文 Key
    const conn = kiokuConnection(home);
    expect(conn).toMatchObject({
      configured: true,
      keyName: "Hob Main",
      keyPrefix: "kk_abc",
      canWrite: false,
      canResolveCredentials: true,
      allowedRealms: ["personal", "work"],
      focusRealms: ["work"],
      envs: ["prod"],
      serverVersion: "1.2.3",
      pendingDreamCount: 7,
    });
    expect(JSON.stringify(conn)).not.toContain("kk_live_1");
  });
});

describe("Kioku 设备授权代理", () => {
  it("优先传 runtimeFamily=hob，400 自动降级 generic；批准后服务端 0600 落盘并刷新 whoami，明文 Key 永不发给浏览器", async () => {
    const authRequests: Array<{ runtimeFamily?: string; clientName?: string }> = [];
    let pollCount = 0;

    const fakeFetch = async (url: string, init?: RequestInit) => {
      expect(init?.redirect).toBe("manual");
      if (url.endsWith("/v1/health")) {
        return new Response(JSON.stringify({ status: "ok", version: "1.1.0", api: 3 }), { status: 200 });
      }
      if (url.endsWith("/v1/device/authorize")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { runtimeFamily?: string; clientName?: string };
        authRequests.push(body);
        if (body.runtimeFamily === "hob") {
          return new Response(JSON.stringify({ error: "runtimeFamily: invalid enum value" }), { status: 400 });
        }
        return new Response(
          JSON.stringify({
            deviceCode: "dev_secret_code_999",
            userCode: "BCDF-GHJK",
            verificationPath: "/authorize",
            expiresIn: 600,
            interval: 3,
          }),
          { status: 201 },
        );
      }
      if (url.endsWith("/v1/device/token")) {
        pollCount += 1;
        if (pollCount === 1) return new Response(JSON.stringify({ error: "too frequent" }), { status: 429 });
        if (pollCount === 2) return new Response(JSON.stringify({ status: "pending" }), { status: 200 });
        return new Response(
          JSON.stringify({
            status: "approved",
            key: "kk_device_issued_secret",
            client: { slug: "generic", name: "Hob", runtimeFamily: "generic" },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1/whoami")) {
        return new Response(JSON.stringify(makeWhoAmI({ name: "Hob Device", pendingDreamCount: 3 })), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const hob = makeHob({}, { fetchImpl: fakeFetch as typeof fetch });
    try {
      const { app, cookie } = await signedIn(hob);
      const startRes = await app.request("/api/memory/kioku/device/start", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ baseUrl: "http://127.0.0.1:19003" }),
      });
      expect(startRes.status).toBe(200);
      const startText = await startRes.text();
      expect(startText).not.toContain("dev_secret_code_999");
      const started = JSON.parse(startText) as KiokuDeviceStartResult;
      expect(started).toMatchObject({
        baseUrl: "http://127.0.0.1:19003",
        userCode: "BCDF-GHJK",
        verificationUrl: "http://127.0.0.1:19003/authorize",
        interval: 3,
      });
      expect(authRequests.map((r) => r.runtimeFamily)).toEqual(["hob", "generic"]);

      // 第 1 次轮询遇到 429 保持 pending
      const poll1 = (await (await app.request(`/api/memory/kioku/device/${started.id}`, { headers: { cookie } })).json()) as KiokuDevicePollResult;
      expect(poll1).toEqual({ status: "pending" });

      // 第 2 次轮询 pending
      const poll2 = (await (await app.request(`/api/memory/kioku/device/${started.id}`, { headers: { cookie } })).json()) as KiokuDevicePollResult;
      expect(poll2).toEqual({ status: "pending" });

      // 第 3 次轮询 approved：不返回明文 key，服务端 0600 落盘并带 whoami 摘要
      const poll3Res = await app.request(`/api/memory/kioku/device/${started.id}`, { headers: { cookie } });
      expect(poll3Res.status).toBe(200);
      const poll3Text = await poll3Res.text();
      expect(poll3Text).not.toContain("kk_device_issued_secret");
      const poll3 = JSON.parse(poll3Text) as KiokuDevicePollResult;
      expect(poll3.status).toBe("approved");
      if (poll3.status === "approved") {
        expect(poll3.memory.kioku).toMatchObject({
          configured: true,
          baseUrl: "http://127.0.0.1:19003",
          keyName: "Hob Device",
          pendingDreamCount: 3,
          canResolveCredentials: false,
        });
      }
      expect(statSync(kiokuConfigFile(hob.home)).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(kiokuConfigFile(hob.home), "utf8"))).toMatchObject({
        base_url: "http://127.0.0.1:19003",
        api_key: "kk_device_issued_secret",
      });

      // 取消不存在/已完成的流程幂等返回 200
      const cancelRes = await app.request(`/api/memory/kioku/device/${started.id}/cancel`, { method: "POST", headers: { cookie } });
      expect(cancelRes.status).toBe(200);
      const missingRes = await app.request("/api/memory/kioku/device/kd-missing", { headers: { cookie } });
      expect(missingRes.status).toBe(404);
    } finally {
      hob.close();
    }
  });
});

describe("Kioku 生命周期：稳态 Boot、并行 Recall、串行 turn.end 与分离退避、MCP 权限裁剪", () => {
  it("Boot 稳态格式与 episodes 分离、无 kioku run、仅显式绑定外部 cwd 传 project", async () => {
    const home = tempDir();
    const projectDir = tempDir("my-external-proj-");
    saveKiokuConnection(home, { baseUrl: "http://127.0.0.1:19004", apiKey: "kk_boot_1" });

    const seenUrls: string[] = [];
    const fakeFetch = async (url: string) => {
      seenUrls.push(url);
      if (url.endsWith("/v1/health")) {
        return new Response(JSON.stringify({ status: "ok", version: "1.1.0", api: 3 }), { status: 200 });
      }
      if (url.endsWith("/v1/whoami")) {
        return new Response(JSON.stringify(makeWhoAmI({ canWrite: false, canResolveCredentials: false })), { status: 200 });
      }
      if (url.includes("/v1/boot")) {
        return new Response(
          JSON.stringify({
            entries: [
              {
                shortId: "e-1",
                title: "编码约定",
                content: "# 编码约定\n使用 TypeScript 严格模式。",
                updatedAt: "2026-11-01T12:34:56.789Z",
                version: 3,
              },
            ],
            episodes: [
              {
                shortId: "ep-9",
                title: "昨日排查",
                content: "定位了连接池泄漏问题。",
                createdAt: "2026-11-02T22:10:00.000Z",
              },
            ],
            omitted: ["e-2"],
            omittedItems: [
              { shortId: "e-2", title: "发布流程", summary: "双人复核", updatedAt: "2026-10-20T01:02:03Z", charCount: 2500 },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const service = new KiokuService({ home, fetchImpl: fakeFetch as typeof fetch });
    const bootDefault = await service.fetchBoot({ cwd: projectDir, boundExternalCwd: false });
    const bootUrl1 = new URL(seenUrls.find((u) => u.includes("/v1/boot"))!);
    expect(bootUrl1.searchParams.get("runtime")).toBe("hob");
    expect(bootUrl1.searchParams.get("project")).toBeNull();
    expect(bootDefault.stable).toContain("<kioku-boot>");
    expect(bootDefault.stable).toContain("只读权限");
    expect(bootDefault.stable).toContain("2026-11-01");
    expect(bootDefault.stable).not.toContain("12:34:56");
    expect(bootDefault.stable).not.toContain("昨日排查");
    expect(bootDefault.stable).not.toContain("kioku run");
    expect(bootDefault.episodes).toContain("<kioku-episodes>");
    expect(bootDefault.episodes).toContain("昨日排查");

    // 显式绑定外部 cwd 时传 project
    const bootBound = await service.fetchBoot({ cwd: projectDir, boundExternalCwd: true });
    expect(bootBound.fetched).toBe(true);
    const bootUrls = seenUrls.filter((u) => u.includes("/v1/boot")).map((u) => new URL(u));
    expect(bootUrls).toHaveLength(2);
    expect(bootUrls[1]!.searchParams.get("project")).toBeTruthy();

    // 验证纯格式化函数
    const formatted = formatKiokuBootStable(
      { entries: [], episodes: [{ shortId: "x", title: "t", content: "c", createdAt: "2026-11-01T00:00:00Z" }], omitted: [] },
      { canWrite: true, canResolveCredentials: true },
    );
    expect(formatted).toContain("kioku_create");
    expect(formatted).toContain("kioku_list_credentials");
    expect(formatted).not.toContain("kioku run");
    expect(formatKiokuEpisodes([])).toBe("");
  });

  it("isTrivialPrompt 跳过寒暄与斜杠命令；读写 60s 退避完全隔离；同 sessionId turn.end 严格串行", async () => {
    expect(isTrivialPrompt("")).toBe(true);
    expect(isTrivialPrompt("好的！")).toBe(true);
    expect(isTrivialPrompt("ok, thanks")).toBe(true);
    expect(isTrivialPrompt("/help")).toBe(true);
    expect(isTrivialPrompt("帮我查一下上周部署数据库的端口配置")).toBe(false);

    const home = tempDir();
    saveKiokuConnection(home, { baseUrl: "http://127.0.0.1:19005", apiKey: "kk_backoff_1" });

    let clock = 100_000;
    let failRecall = true;
    let failTurnEnd = false;
    const order: string[] = [];
    let releaseFirstReport!: () => void;
    const firstReportStarted = new Promise<void>((resolve) => {
      releaseFirstReport = resolve;
    });
    let unblockFirstReport!: () => void;
    const firstReportGate = new Promise<void>((resolve) => {
      unblockFirstReport = resolve;
    });
    let reportCount = 0;

    const fakeFetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v1/lifecycle/event")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { event: string; user?: string };
        if (body.event === "prompt.submit") {
          order.push("recall");
          if (failRecall) throw new Error("ECONNREFUSED");
          return new Response(
            JSON.stringify({ hostOutput: { mode: "return_value", value: { context: "召回结果 A" } }, shortIds: ["a"] }),
            { status: 200 },
          );
        }
        if (body.event === "turn.end") {
          reportCount += 1;
          const idx = reportCount;
          order.push(`turn.end:start:${idx}`);
          if (idx === 1) {
            releaseFirstReport();
            await firstReportGate;
          }
          if (failTurnEnd) return new Response("boom", { status: 500 });
          order.push(`turn.end:done:${idx}`);
          return new Response(JSON.stringify({ hostOutput: { mode: "none", value: null }, shortIds: [] }), { status: 200 });
        }
      }
      return new Response("not found", { status: 404 });
    };

    const service = new KiokuService({ home, fetchImpl: fakeFetch as typeof fetch, now: () => clock });

    // 读失败触发 readQuietUntil（60s），不影响 reportTurnEnd
    expect(await service.recallTurn({ sessionId: "s1", prompt: "请帮我查下数据库端口配置" })).toBe("");
    expect(service.backoffState().readQuietUntil).toBe(160_000);
    expect(service.backoffState().reportQuietUntil).toBe(0);

    // 读退避窗口内不再发请求
    expect(await service.recallTurn({ sessionId: "s1", prompt: "请再查下数据库端口配置" })).toBe("");
    expect(order.filter((x) => x === "recall")).toHaveLength(1);

    // 同 sessionId 连续上报两条 turn.end：第 2 条必须等第 1 条完成后才开始
    const p1 = service.reportTurnEnd({ sessionId: "hob:dm:hob:e0", user: "问题 1", reply: "回答 1" });
    const p2 = service.reportTurnEnd({ sessionId: "hob:dm:hob:e0", user: "问题 2", reply: "回答 2" });
    await firstReportStarted;
    await new Promise((r) => setTimeout(r, 25));
    expect(order).toEqual(["recall", "turn.end:start:1"]);
    unblockFirstReport();
    await Promise.all([p1, p2]);
    expect(order).toEqual(["recall", "turn.end:start:1", "turn.end:done:1", "turn.end:start:2", "turn.end:done:2"]);

    // 写失败触发 reportQuietUntil，不影响读恢复（resetState 立即清空双退避）
    failTurnEnd = true;
    await service.reportTurnEnd({ sessionId: "hob:dm:hob:e0", user: "问题 3", reply: "回答 3" });
    expect(service.backoffState().reportQuietUntil).toBe(160_000);

    failRecall = false;
    service.resetState();
    expect(service.backoffState()).toEqual({ readQuietUntil: 0, reportQuietUntil: 0 });
    expect(await service.recallTurn({ sessionId: "s1", prompt: "请查下数据库端口配置" })).toBe("召回结果 A");
  });

  it("MCP 无状态 JSON 与 SSE 兼容、1h 缓存、写成功失效 boot 缓存，且按权限双重裁剪工具", async () => {
    const home = tempDir();
    saveKiokuConnection(home, { baseUrl: "http://127.0.0.1:19006", apiKey: "kk_mcp_1" });

    let listCount = 0;
    let bootCount = 0;
    const fakeFetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v1/health")) {
        return new Response(JSON.stringify({ status: "ok", version: "1.1.0", api: 3 }), { status: 200 });
      }
      if (url.endsWith("/v1/whoami")) {
        return new Response(JSON.stringify(makeWhoAmI({ canWrite: true, canResolveCredentials: false })), { status: 200 });
      }
      if (url.includes("/v1/boot")) {
        bootCount += 1;
        return new Response(
          JSON.stringify({ entries: [{ shortId: `b-${bootCount}`, title: "记忆", content: `v${bootCount}` }], episodes: [], omitted: [] }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1/mcp")) {
        const rpc = JSON.parse(String(init?.body ?? "{}")) as { id: number; method: string; params?: { name?: string } };
        if (rpc.method === "tools/list") {
          listCount += 1;
          // 模拟 SSE 多行 data 响应（且故意返回全部 9 个工具，测试 Hob 客户端双重裁剪）
          const payload = JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                { name: "kioku_search", description: "search", inputSchema: { type: "object", properties: { query: { type: "string" } } } },
                { name: "kioku_create", description: "create", inputSchema: { type: "object", properties: { content: { type: "string" } } } },
                { name: "kioku_update", description: "update", inputSchema: { type: "object", properties: { id: { type: "string" } } } },
                { name: "kioku_delete", description: "delete", inputSchema: { type: "object", properties: { id: { type: "string" } } } },
                { name: "kioku_list_credentials", description: "creds", inputSchema: { type: "object", properties: {} } },
              ],
            },
          });
          return new Response(`event: message\ndata: ${payload}\n\n`, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        if (rpc.method === "tools/call") {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: `ok:${rpc.params?.name}` }] } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      return new Response("not found", { status: 404 });
    };

    const service = new KiokuService({ home, fetchImpl: fakeFetch as typeof fetch });
    await service.probe({});

    // 静态兜底同步可用
    const fallbackTools = buildKiokuTools(service, { warmup: false });
    expect(fallbackTools.map((t) => t.name)).toContain("kioku_search");
    expect(fallbackTools.map((t) => t.name)).toContain("kioku_create");
    expect(fallbackTools.map((t) => t.name)).not.toContain("kioku_list_credentials");

    // 拉取 SSE tools/list 并命中 1h 缓存
    const listed1 = await service.listMcpTools();
    const listed2 = await service.listMcpTools();
    expect(listed1).toHaveLength(5);
    expect(listed2).toHaveLength(5);
    expect(listCount).toBe(1);

    // 权限裁剪：canWrite=false & canResolveCredentials=false 隐藏全部写工具和凭据工具
    const readOnlyTools = buildKiokuTools(service, { permissions: { canWrite: false, canResolveCredentials: false }, warmup: false });
    expect(readOnlyTools.map((t) => t.name)).toEqual(["kioku_search"]);

    // 权限放开：canWrite=true & canResolveCredentials=true 显示全部工具
    const fullTools = buildKiokuTools(service, { permissions: { canWrite: true, canResolveCredentials: true }, warmup: false });
    expect(fullTools.map((t) => t.name)).toContain("kioku_list_credentials");
    expect(fullTools.map((t) => t.name)).toContain("kioku_create");

    // 写工具成功时立即失效稳态 Boot 缓存
    const b1 = await service.fetchBoot();
    const b2 = await service.fetchBoot();
    expect(bootCount).toBe(1);
    expect(b1.stable).toBe(b2.stable);

    const createRes = await service.callMcpTool("kioku_create", { content: "新偏好" });
    expect(createRes).toEqual({ text: "ok:kioku_create", isError: false });
    const b3 = await service.fetchBoot();
    expect(bootCount).toBe(2);
    expect(b3.stable).toContain("b-2");

    // 活动标签与 Worker 步骤标题
    expect(activityLabel("kioku_search")).toBe("搜索记忆");
    expect(activityLabel("kioku_create")).toBe("保存记忆");
    expect(toolTitle("kioku_search", { query: "端口" })).toBe("搜索记忆 `端口`");
    expect(toolTitle("kioku_get", { id: "pref-1" })).toBe("读取记忆 `pref-1`");
    expect(toolTitle("kioku_delete", { id: "pref-1" })).toBe("删除记忆 `pref-1`");
  });

  it("选了 Kioku 但配置丢失时 getCustomTools 不回退静态工具，提示词也不宣称可写入", async () => {
    const home = tempDir();
    const adapter = new KiokuMemoryAdapter({
      home,
      env: {},
      fetchImpl: (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
    });

    // 配置没了：没有远端工具可调，也不能拿静态兜底清单充数
    expect(adapter.isConfigured(home)).toBe(false);
    expect(await adapter.getCustomTools()).toEqual([]);
    const unconfigured = adapter.promptLines().join("\n");
    expect(unconfigured).toContain("还没配好");
    expect(unconfigured).not.toContain("kioku_create");
    expect(unconfigured).not.toContain("kioku_search");

    // 重新配好后（远端不可达）：工具回到静态兜底，提示词回到可写，只读选项仍然生效
    saveKiokuConnection(home, { baseUrl: "http://127.0.0.1:19007", apiKey: "kk_lost_config_1" }, {});
    expect(adapter.isConfigured(home)).toBe(true);
    expect((await adapter.getCustomTools()).map((tool) => tool.name)).toContain("kioku_search");
    expect(adapter.promptLines().join("\n")).toContain("kioku_create");
    expect(adapter.promptLines({ canWrite: false }).join("\n")).toContain("只读");
  });
});

describe("Router / Groups / Jobs 端到端闭环", () => {
  it("单聊并行召回（与知识库重叠）+ 首轮 episodes + 正常回合上报 hob:dm:<aid>:e0，群聊 Wave 合并单次上报 hob:group:<gid>，Worker 不报 turn.end", async () => {
    const events: Array<{ event: string; sessionId?: string; prompt?: string; user?: string; reply?: string; context?: { chatType?: string } }> = [];
    const bootProjects: Array<string | null> = [];
    let recallStartedAt = 0;
    let recallEndedAt = 0;

    const fakeFetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v1/health")) {
        return new Response(JSON.stringify({ status: "ok", version: "1.1.0", api: 3 }), { status: 200 });
      }
      if (url.endsWith("/v1/whoami")) {
        return new Response(JSON.stringify(makeWhoAmI({ canWrite: true, canResolveCredentials: false })), { status: 200 });
      }
      if (url.includes("/v1/boot")) {
        bootProjects.push(new URL(url).searchParams.get("project"));
        return new Response(
          JSON.stringify({
            entries: [{ shortId: "dm-1", title: "测试规则", content: "测试正文", updatedAt: "2026-11-10T00:00:00Z" }],
            episodes: [{ shortId: "ep-1", title: "上次讨论", content: "上次定好了端口", createdAt: "2026-11-09T00:00:00Z" }],
            omitted: [],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1/lifecycle/event")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as (typeof events)[number];
        if (body.event === "prompt.submit") {
          recallStartedAt = Date.now();
          await new Promise((r) => setTimeout(r, 60));
          recallEndedAt = Date.now();
          events.push(body);
          return new Response(
            JSON.stringify({ hostOutput: { mode: "return_value", value: { context: "<kioku-recall>命中端口记忆</kioku-recall>" } }, shortIds: ["dm-1"] }),
            { status: 200 },
          );
        }
        events.push(body);
        return new Response(JSON.stringify({ hostOutput: { mode: "none", value: null }, shortIds: [] }), { status: 200 });
      }
      if (url.endsWith("/v1/mcp")) {
        const rpc = JSON.parse(String(init?.body ?? "{}")) as { id: number; method: string };
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: rpc.method === "tools/list"
              ? { tools: [] }
              : { content: [{ type: "text", text: "找不到" }], isError: true },
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const hob = makeHob({}, { fetchImpl: fakeFetch as typeof fetch });
    try {
      saveKiokuConnection(hob.home, { baseUrl: "http://127.0.0.1:19007", apiKey: "kk_e2e_1" });
      await (hob.runtime.memory.get("kioku") as KiokuMemoryAdapter).service!.probe({});
      hob.runtime.settings.setMemoryProvider(hob.runtime.settings.get().revision, "kioku");

      // 给主助手绑定一个模拟知识库，验证 automaticKnowledge 与 Kioku recall 并行重叠执行
      let kbStartedAt = 0;
      let kbEndedAt = 0;
      const collection = hob.runtime.knowledge.createCollection("文档库");
      const primary = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...primary, knowledge: [collection.id] });
      hob.runtime.settings.setEmbedding(hob.runtime.settings.get().revision, {
        source: "openai",
        baseUrl: "http://127.0.0.1:9",
        model: "text-embedding-3-small",
      });
      hob.runtime.knowledge.search = async () => {
        kbStartedAt = Date.now();
        await new Promise((r) => setTimeout(r, 60));
        kbEndedAt = Date.now();
        return [];
      };

      // 单聊回合：同时测试只读工具 kioku_search 失败不产生聊天气泡提示行
      hob.faux.setResponses([call("kioku_search", { query: "端口" }), text("已核实端口为 5432。")]);
      await hob.runtime.router.send("hob", { text: "帮我查一下生产数据库端口" });
      await hob.runtime.router.waitIdle("hob");
      await hob.runtime.memory.flush();

      // 并行验证：两边启动时间间隔明显小于串行耗时（60ms）
      expect(kbStartedAt).toBeGreaterThan(0);
      expect(recallStartedAt).toBeGreaterThan(0);
      expect(Math.abs(kbStartedAt - recallStartedAt)).toBeLessThan(40);
      expect(Math.max(kbEndedAt, recallEndedAt) - Math.min(kbStartedAt, recallStartedAt)).toBeLessThan(115);

      // 只读工具 kioku_search 失败不写「执行失败」note
      const notes = hob.runtime.router.items("hob").items.filter((item) => item.kind === "note" && item.text.includes("执行失败"));
      expect(notes).toEqual([]);

      // 校验单聊 prompt.submit 与 turn.end 载荷（纯净用户原话，无 nowBlock）
      const dmRecall = events.find((e) => e.event === "prompt.submit" && e.sessionId === "hob:dm:hob:e0");
      expect(dmRecall?.prompt).toBe("帮我查一下生产数据库端口");
      const dmEnd = events.find((e) => e.event === "turn.end" && e.sessionId === "hob:dm:hob:e0");
      expect(dmEnd).toMatchObject({
        event: "turn.end",
        sessionId: "hob:dm:hob:e0",
        user: "帮我查一下生产数据库端口",
        reply: "已核实端口为 5432。",
        context: { chatType: "dm" },
      });

      // 群聊多成员接力波次：单次合并上报 hob:group:<gid>
      const ops: Assistant = {
        ...primary,
        id: "ops",
        name: "运维",
        duty: "服务器运维",
        primary: false,
        pinned: false,
        sprite: "server",
        knowledge: [],
      };
      hob.runtime.store.saveAssistant(ops);
      const group = hob.runtime.groups.create({
        name: "上线群",
        purpose: "上线协调",
        ownerId: "hob",
        members: ["hob", "ops"],
      });

      const beforeGroupEvents = events.length;
      hob.faux.setResponses([text("我先看发布单，@运维 请核对备份状态。"), text("备份校验通过，可以上线。")]);
      await hob.runtime.groups.send(group.id, { text: "准备今晚发布，请核对发布单和备份状态" });
      await waitFor(
        () =>
          hob.runtime.groups.timeline(group.id).filter((i) => i.kind === "assistant").length >= 2 &&
          hob.runtime.groups.summary(group.id).busy.length === 0,
        15_000,
      );
      await hob.runtime.memory.flush();

      const groupEvents = events.slice(beforeGroupEvents);
      const groupRecalls = groupEvents.filter((e) => e.event === "prompt.submit");
      expect(groupRecalls.length).toBeGreaterThanOrEqual(1);
      expect(groupRecalls[0]!.prompt).toBe("准备今晚发布，请核对发布单和备份状态");
      expect(groupRecalls[0]!.prompt).not.toContain("当前时间");

      const groupTurnEnds = groupEvents.filter((e) => e.event === "turn.end");
      expect(groupTurnEnds).toHaveLength(1);
      expect(groupTurnEnds[0]).toMatchObject({
        event: "turn.end",
        sessionId: `hob:group:${group.id}`,
        user: "准备今晚发布，请核对发布单和备份状态",
        context: { chatType: "group" },
      });
      expect(groupTurnEnds[0]!.reply).toContain("Hob：我先看发布单，@运维 请核对备份状态。");
      expect(groupTurnEnds[0]!.reply).toContain("运维：备份校验通过，可以上线。");

      // 群话题使用 hob:gtopic:<parentId>:<tid>
      const topic = hob.runtime.groups.createTopic(group.id, "磁盘扩容", "user");
      const beforeTopicEvents = events.length;
      hob.faux.setResponses([text("已完成扩容评估。")]);
      await hob.runtime.groups.send(topic.id, { text: "评估一下主库磁盘扩容窗口" });
      await waitFor(
        () =>
          hob.runtime.groups.timeline(topic.id).filter((i) => i.kind === "assistant").length >= 1 &&
          hob.runtime.groups.summary(topic.id).busy.length === 0,
        15_000,
      );
      await hob.runtime.memory.flush();
      const topicTurnEnds = events.slice(beforeTopicEvents).filter((e) => e.event === "turn.end");
      expect(topicTurnEnds).toHaveLength(1);
      expect(topicTurnEnds[0]!.sessionId).toBe(`hob:gtopic:${group.id}:${topic.id}`);

      // 助手话题使用 hob:topic:<aid>:<tid>（chatType: "topic"）；静默 / 定时 / 主动联系事件不上报 turn.end
      hob.runtime.store.saveAssistant({ ...ops, topics: true });
      const { topic: assistantTopic } = await hob.runtime.assistantTopics.create("ops", { title: "数据库迁移" });
      const beforeATopicEvents = events.length;
      hob.faux.setResponses([text("迁移计划已确认。")]);
      await hob.runtime.router.send("ops", { text: "确认主库迁移窗口和回滚方案" }, { topicId: assistantTopic.id });
      await hob.runtime.router.waitIdle("ops", 15_000, { topicId: assistantTopic.id });
      await hob.runtime.memory.flush();
      const aTopicEnds = events.slice(beforeATopicEvents).filter((e) => e.event === "turn.end");
      expect(aTopicEnds).toHaveLength(1);
      expect(aTopicEnds[0]).toMatchObject({
        sessionId: `hob:topic:ops:${assistantTopic.id}`,
        user: "确认主库迁移窗口和回滚方案",
        reply: "迁移计划已确认。",
        context: { chatType: "topic" },
      });

      // 静默 NO_REPLY 与定时/主动联系事件均跳过 turn.end
      const beforeSkipEvents = events.length;
      hob.faux.setResponses([text("NO_REPLY")]);
      await hob.runtime.router.send("hob", { text: "测试静默回合不报 turn.end" });
      await hob.runtime.router.waitIdle("hob");
      hob.faux.setResponses([text("定时巡检一切正常。")]);
      await hob.runtime.router.event("hob", "定时巡检到点", { routineTrigger: { id: "rt-1", name: "巡检" }, userInitiated: true });
      await hob.runtime.router.waitIdle("hob");
      hob.faux.setResponses([text("主动提醒：一切正常。")]);
      await hob.runtime.router.event("hob", "主动看一眼清单", { proactive: true, userInitiated: true });
      await hob.runtime.router.waitIdle("hob");
      await hob.runtime.memory.flush();
      expect(events.slice(beforeSkipEvents).filter((e) => e.event === "turn.end")).toEqual([]);

      // 压缩后 compactEpoch 递增（hob:dm:hob:e0 -> hob:dm:hob:e1）且重新拉取 boot
      const routers = (hob.runtime.router as unknown as {
        routers: Map<string, { compactEpoch: number; memoryBoot?: { initialInjected: boolean } }>;
        onSessionEvent: (state: unknown, assistantId: string, event: unknown) => void;
      });
      const hobState = routers.routers.get("hob")!;
      expect(hobState.compactEpoch).toBe(0);
      expect(hobState.memoryBoot?.initialInjected).toBe(true);
      const bootBeforeCompact = bootProjects.length;
      routers.onSessionEvent(hobState, "hob", { type: "compaction_end", aborted: false });
      await waitFor(() => bootProjects.length > bootBeforeCompact && hobState.memoryBoot?.initialInjected === false, 5_000);
      expect(hobState.compactEpoch).toBe(1);
      const beforeE1 = events.length;
      hob.faux.setResponses([text("压缩后的首轮回复。")]);
      await hob.runtime.router.send("hob", { text: "压缩后再核对一次发布计划" });
      await hob.runtime.router.waitIdle("hob");
      await hob.runtime.memory.flush();
      const e1End = events.slice(beforeE1).find((e) => e.event === "turn.end");
      expect(e1End?.sessionId).toBe("hob:dm:hob:e1");
      expect(hobState.memoryBoot?.initialInjected).toBe(true);

      // Worker 后台任务：注入 kiokuTools + 稳态 boot（外部 cwd 传 project），绝不上报 turn.end
      const externalProject = tempDir("ext-worker-proj-");
      const beforeJobEvents = events.length;
      hob.faux.setResponses([call("report", { outcome: "done", result: "任务跑完" }), text("收到任务结果")]);
      const job = await hob.runtime.jobs.start("hob", { title: "核查代码", instruction: "检查配置", cwd: externalProject });
      await hob.runtime.jobs.waitIdle();
      await hob.runtime.memory.flush();
      expect(hob.runtime.store.job(job.id)?.status).toBe("done");
      expect(bootProjects.some((p) => p !== null && p.includes("ext-worker-proj-"))).toBe(true);
      const jobTurnEnds = events.slice(beforeJobEvents).filter((e) => e.event === "turn.end");
      expect(jobTurnEnds).toEqual([]);
    } finally {
      hob.close();
    }
  }, 20_000);
});

describe("本机 ~/.config/kioku 导入与本地 MEMORY.md 幂等迁移", () => {
  it("GET/POST /api/memory/kioku/import 只读扫描 *.json、排除 *-tools.json 与符号链接、不回显 Key", async () => {
    const localDir = tempDir("local-kioku-");
    writeFileSync(join(localDir, "claudecode.json"), JSON.stringify({ serverUrl: "http://127.0.0.1:19010/", apiKey: "kk_cc_secret" }));
    writeFileSync(join(localDir, "hob.json"), JSON.stringify({ serverUrl: "http://127.0.0.1:19011", apiKey: "kk_hob_secret" }));
    writeFileSync(join(localDir, "hob-tools.json"), JSON.stringify({ url: "http://127.0.0.1:19011", tools: [] }));
    const linkTarget = join(tempDir(), "linked.json");
    writeFileSync(linkTarget, JSON.stringify({ serverUrl: "http://127.0.0.1:19012", apiKey: "kk_link_secret" }));
    symlinkSync(linkTarget, join(localDir, "linked.json"));

    const fakeFetch = async (url: string) => {
      if (url.endsWith("/v1/health")) return new Response(JSON.stringify({ status: "ok", version: "1.1.0", api: 3 }), { status: 200 });
      if (url.endsWith("/v1/whoami")) return new Response(JSON.stringify(makeWhoAmI({ name: "Imported" })), { status: 200 });
      return new Response("not found", { status: 404 });
    };

    process.env.HOB_LOCAL_KIOKU_CONFIG_DIR = localDir;
    const hob = makeHob({}, { fetchImpl: fakeFetch as typeof fetch });
    try {
      const { app, cookie } = await signedIn(hob);
      const getRes = await app.request("/api/memory/kioku/import", { headers: { cookie } });
      expect(getRes.status).toBe(200);
      const getText = await getRes.text();
      expect(getText).not.toContain("kk_cc_secret");
      expect(getText).not.toContain("kk_hob_secret");
      const view = JSON.parse(getText) as KiokuImportView;
      expect(view.found).toBe(true);
      expect(view.items.map((item) => item.profile)).toEqual(["hob", "claudecode"]);

      const postRes = await app.request("/api/memory/kioku/import", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ profile: "claudecode" }),
      });
      expect(postRes.status).toBe(200);
      const postText = await postRes.text();
      expect(postText).not.toContain("kk_cc_secret");
      const mem = JSON.parse(postText) as MemoryConfig;
      expect(mem.kioku).toMatchObject({ configured: true, baseUrl: "http://127.0.0.1:19010", keyName: "Imported" });
      expect(statSync(kiokuConfigFile(hob.home)).mode & 0o777).toBe(0o600);
    } finally {
      hob.close();
    }
  });

  it("仅读取 MEMORY.md（显式排除 SCRATCHPAD.md / recovery/*.json / daily/*.md），按时间戳拆条并幂等迁入，永久保留原本地目录", async () => {
    const createdCalls: Array<{ title?: string; content?: string; change_summary?: string }> = [];
    const fakeFetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v1/health")) return new Response(JSON.stringify({ status: "ok", version: "1.1.0", api: 3 }), { status: 200 });
      if (url.endsWith("/v1/whoami")) return new Response(JSON.stringify(makeWhoAmI()), { status: 200 });
      if (url.endsWith("/v1/mcp")) {
        const rpc = JSON.parse(String(init?.body ?? "{}")) as {
          id: number;
          method: string;
          params?: { name?: string; arguments?: { title?: string; content?: string; change_summary?: string } };
        };
        if (rpc.method === "tools/call" && rpc.params?.name === "kioku_create") {
          createdCalls.push(rpc.params.arguments ?? {});
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "created" }] } }),
            { status: 200 },
          );
        }
      }
      return new Response("not found", { status: 404 });
    };

    const hob = makeHob({}, { fetchImpl: fakeFetch as typeof fetch });
    try {
      const memRoot = join(hob.home, "system", "memory");
      mkdirSync(join(memRoot, "daily"), { recursive: true });
      mkdirSync(join(memRoot, "recovery"), { recursive: true });

      const memoryContent = [
        "<!-- 2026-11-24 06:02:18 [01a20d38] -->",
        "用户偏好喝乌龙茶，不喜欢加糖。",
        "",
        "<!-- 2026-11-25 14:15:00 [99bb11cc] -->",
        "## 部署规范",
        "生产发布必须先跑全量单测并留回滚点。",
      ].join("\n");
      writeFileSync(join(memRoot, "MEMORY.md"), `${memoryContent}\n`);
      // 干扰文件：必须被显式排除
      writeFileSync(join(memRoot, "SCRATCHPAD.md"), "- [ ] 临时待办，不能迁入\n");
      writeFileSync(join(memRoot, "daily", "2026-11-25.md"), "今日流水账，不能迁入\n");
      writeFileSync(join(memRoot, "recovery", "11111111-1111-4111-8111-111111111111.json"), JSON.stringify({ removedContent: ["已删记录，不能迁入"] }));

      // 解析兜底：无时间戳时按 ## 分条
      expect(parseLocalMemoryEntries("# Memory\n\n## A\n内容 A\n\n## B\n内容 B")).toHaveLength(2);
      expect(inspectLocalMemory(hob.home)).toEqual({
        hasEntries: true,
        entryCount: 2,
        migratedCount: 0,
        remainingCount: 2,
      });

      saveKiokuConnection(hob.home, { baseUrl: "http://127.0.0.1:19015", apiKey: "kk_mig_1" });
      await (hob.runtime.memory.get("kioku") as KiokuMemoryAdapter).service!.probe({});

      const { app, cookie } = await signedIn(hob);
      const first = (await (await app.request("/api/memory/kioku/migrate-local", { method: "POST", headers: { cookie } })).json()) as LocalMemoryMigrateResult;
      expect(first).toEqual({
        total: 2,
        imported: 2,
        skipped: 0,
        failed: 0,
        errors: [],
        localMemory: { hasEntries: true, entryCount: 2, migratedCount: 2, remainingCount: 0 },
      });
      expect(createdCalls).toHaveLength(2);
      expect(JSON.stringify(createdCalls)).not.toContain("临时待办");
      expect(JSON.stringify(createdCalls)).not.toContain("今日流水账");
      expect(JSON.stringify(createdCalls)).not.toContain("已删记录");
      expect(createdCalls[0]!.content).toBe("用户偏好喝乌龙茶，不喜欢加糖。");
      expect(createdCalls[1]!.title).toBe("部署规范");

      // 二次执行完全幂等跳过
      const second = (await (await app.request("/api/memory/kioku/migrate-local", { method: "POST", headers: { cookie } })).json()) as LocalMemoryMigrateResult;
      expect(second).toMatchObject({ total: 2, imported: 0, skipped: 2, failed: 0 });
      expect(createdCalls).toHaveLength(2);

      // 追加第 3 条后只迁入新增那条
      writeFileSync(join(memRoot, "MEMORY.md"), `${memoryContent}\n\n<!-- 2026-11-26 09:00:00 [aabbccdd] -->\n新增偏好：周报用表格呈现。\n`);
      const third = (await (await app.request("/api/memory/kioku/migrate-local", { method: "POST", headers: { cookie } })).json()) as LocalMemoryMigrateResult;
      expect(third).toMatchObject({ total: 3, imported: 1, skipped: 2, failed: 0 });
      expect(createdCalls).toHaveLength(3);

      // 原本地目录永久保留不删
      expect(existsSync(join(memRoot, "MEMORY.md"))).toBe(true);
      expect(existsSync(join(memRoot, "SCRATCHPAD.md"))).toBe(true);
      expect(existsSync(join(memRoot, "daily", "2026-11-25.md"))).toBe(true);
      expect(existsSync(join(memRoot, "recovery", "11111111-1111-4111-8111-111111111111.json"))).toBe(true);
    } finally {
      hob.close();
    }
  });
});

describe("HTTP 接口：fail-closed、409 CAS、部署态拒绝与英文翻译", () => {
  it("PUT /api/memory 校验 fail-closed 与 409；部署态拒绝 PUT /api/memory/kioku 与 device/start；英文界面正确翻译错误", async () => {
    const hob = makeHob({}, { settings: { general: { locale: "en" } } });
    try {
      const { app, cookie } = await signedIn(hob);
      const revision = hob.runtime.settings.get().revision;

      // 未配好 Kioku -> 400 fail-closed（英文翻译）
      const failClosed = await app.request("/api/memory", {
        method: "PUT",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ revision, provider: "kioku" }),
      });
      expect(failClosed.status).toBe(400);
      expect(await failClosed.json()).toEqual({
        error: "Kioku is not set up yet. Sign in with browser authorization or enter its address and API key first.",
      });

      // revision 过期 -> 409
      const stale = await app.request("/api/memory", {
        method: "PUT",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ revision: revision + 99, provider: "off" }),
      });
      expect(stale.status).toBe(409);

      // 部署态环境变量生效时：GET /api/memory 反映 deployed=true，PUT/device/import 均返回 400
      process.env.HOB_KIOKU_URL = "https://deploy.kioku.example";
      process.env.HOB_KIOKU_API_KEY = "kk_env_only";
      const memView = (await (await app.request("/api/memory", { headers: { cookie } })).json()) as MemoryConfig;
      expect(memView.provider).toBe("kioku");
      expect(memView.kioku).toMatchObject({ deployed: true, source: "env", configured: true, keyConfigured: true });

      const putBlocked = await app.request("/api/memory/kioku", {
        method: "PUT",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ baseUrl: "http://127.0.0.1:3000", apiKey: "kk_override" }),
      });
      expect(putBlocked.status).toBe(400);
      expect(await putBlocked.json()).toEqual({
        error: "Kioku is managed by the deployment and cannot be changed here.",
      });

      const deviceBlocked = await app.request("/api/memory/kioku/device/start", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ baseUrl: "http://127.0.0.1:3000" }),
      });
      expect(deviceBlocked.status).toBe(400);

      const importBlocked = await app.request("/api/memory/kioku/import", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({}),
      });
      expect(importBlocked.status).toBe(400);

      // POST /api/memory/kioku-test 失败仍返 200
      const testRes = await app.request("/api/memory/kioku-test", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ baseUrl: "http://public.kioku.example", apiKey: "kk_1" }),
      });
      expect(testRes.status).toBe(200);
      expect(await testRes.json()).toEqual({ ok: false, reason: "insecure_http" });
    } finally {
      hob.close();
    }
  });
});
