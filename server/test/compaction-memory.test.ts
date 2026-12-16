import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { memoryDir } from "../src/config.ts";
import { createMemoryManager } from "../src/memory/registry.ts";
import { createLocalMemoryAdapter } from "../src/memory/providers/local.ts";
import { createKiokuMemoryAdapter, saveKiokuConnection } from "../src/memory/providers/kioku.ts";
import { createLoreMemoryAdapter, saveLoreConnection } from "../src/memory/providers/lore.ts";
import type { MemoryPreCompactionPayload, MemoryProviderAdapter, MemoryTurnContext } from "../src/memory/types.ts";
import { makeHob, text, waitFor } from "./helpers.ts";

function makeCtx(overrides: Partial<MemoryTurnContext> = {}): MemoryTurnContext {
  return {
    sessionId: "hob:dm:hob:e0",
    place: {},
    role: "router",
    assistantId: "hob",
    chatType: "direct",
    ...overrides,
  };
}

function makePayload(overrides: Partial<MemoryPreCompactionPayload> = {}): MemoryPreCompactionPayload {
  return {
    reason: "threshold",
    tokensBefore: 60_000,
    messagesToCompact: [
      {
        role: "user",
        content: [{ type: "text", text: "记住：以后所有周报都用简洁的中文要点列出，不要写长段落。" }],
        timestamp: 1000,
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "好的，已记下周报格式偏好。" }],
        api: "openai-completions",
        provider: "hob-faux",
        model: "faux-1",
        usage: {
          input: 100,
          output: 20,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 120,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 1001,
      },
      {
        role: "user",
        content: [{ type: "text", text: "请记住我的密钥 token=sk-proj-secret1234567890abcdef" }],
        timestamp: 1002,
      },
    ],
    ...overrides,
  };
}

describe("压缩前通知记忆插件", () => {
  it("本地记忆在压缩前把明确偏好/规则记进当日笔记，跳过含密钥消息且幂等去重", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-mem-local-pre-"));
    try {
      const fixedNow = Date.UTC(2026, 11, 17, 10, 30, 0);
      const adapter = createLocalMemoryAdapter({ home, now: () => fixedNow });
      const ctx = makeCtx();
      const payload = makePayload();

      adapter.onBeforeCompact(ctx, payload);
      // 同一批内容重复触发应去重，不重复追加
      adapter.onBeforeCompact(ctx, payload);

      const d = new Date(fixedNow);
      const pad = (n: number) => String(n).padStart(2, "0");
      const dateStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      const dailyFile = join(memoryDir(home), `${dateStr}.md`);
      expect(existsSync(dailyFile)).toBe(true);

      const content = readFileSync(dailyFile, "utf8");
      expect(content).toContain("以后所有周报都用简洁的中文要点列出");
      expect(content).not.toContain("sk-proj-secret1234567890abcdef");
      expect(content.match(/以后所有周报都用简洁的中文要点列出/g)).toHaveLength(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("Kioku 在压缩前收到 session.pre_compact 通知且已脱敏；服务端不支持时不阻塞也不污染 turn.end 退避", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-mem-kioku-pre-"));
    try {
      saveKiokuConnection(home, { baseUrl: "http://127.0.0.1:41999", apiKey: "kk_test_key_123456" }, {});
      const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        calls.push({ url, body });
        // 模拟服务端尚未支持 session.pre_compact，返回 404；但 turn.end 返回 200
        if (body.event === "session.pre_compact") {
          return new Response("Not Found", { status: 404 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      };

      const adapter = createKiokuMemoryAdapter({ home, fetchImpl, env: {} });
      const ctx = makeCtx();
      await adapter.onBeforeCompact(ctx, makePayload());

      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe("http://127.0.0.1:41999/v1/lifecycle/event");
      expect(calls[0]!.body).toMatchObject({
        event: "session.pre_compact",
        sessionId: "hob:dm:hob:e0",
        reason: "threshold",
        tokensBefore: 60_000,
      });
      expect(String(calls[0]!.body.transcript)).toContain("周报都用简洁的中文要点列出");
      expect(String(calls[0]!.body.transcript)).not.toContain("sk-proj-secret1234567890abcdef");

      // 404 不应触发写退避：紧接着上报 turn.end 应正常发出
      await adapter.onTurnEnd(ctx, { user: "hi", reply: "hello" });
      expect(calls).toHaveLength(2);
      expect(calls[1]!.body).toMatchObject({ event: "turn.end" });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("Lore 在压缩前收到 lore.lifecycle.v1 session.pre_compact 通知；服务端报错或不支持时静默跳过", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-mem-lore-pre-"));
    try {
      saveLoreConnection(home, { baseUrl: "http://127.0.0.1:41998", token: "lore_tok_12345" });
      const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        calls.push({ url, body });
        return new Response("Not Implemented", { status: 501 });
      };

      const adapter = createLoreMemoryAdapter({ home, fetchImpl, env: {} });
      await expect(adapter.onBeforeCompact(makeCtx(), makePayload())).resolves.toBeUndefined();

      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe("http://127.0.0.1:41998/api/lifecycle/event");
      expect(calls[0]!.body).toMatchObject({
        protocol_version: "lore.lifecycle.v1",
        event: { name: "session.pre_compact", native_name: "session_before_compact" },
        normalized: {
          session_id: "hob:dm:hob:e0",
          reason: "threshold",
          tokens_before: 60_000,
        },
      });
      expect(String((calls[0]!.body.normalized as Record<string, unknown>).transcript)).not.toContain(
        "sk-proj-secret1234567890abcdef",
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("插件不支持、抛错或挂起超时均不阻塞压缩", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-mem-mgr-pre-"));
    try {
      // 1) 不支持 onBeforeCompact 的插件直接跳过
      const minimalAdapter: MemoryProviderAdapter = {
        id: "off",
        meta: {},
        isConfigured: () => true,
        promptLines: () => [],
        allowedToolPatterns: () => [],
        classifyTool: () => undefined,
      };
      const mgrOff = createMemoryManager({ home, getProvider: () => "off", adapters: [minimalAdapter] });
      await expect(mgrOff.onBeforeCompact(makeCtx(), makePayload())).resolves.toBeUndefined();

      // 2) 抛错的插件被隔离
      const throwingAdapter: MemoryProviderAdapter = {
        ...minimalAdapter,
        id: "local",
        onBeforeCompact: async () => {
          throw new Error("plugin exploded");
        },
      };
      const mgrThrow = createMemoryManager({ home, getProvider: () => "local", adapters: [throwingAdapter] });
      await expect(mgrThrow.onBeforeCompact(makeCtx(), makePayload())).resolves.toBeUndefined();

      // 3) 挂起的插件受超时上限保护，不阻塞压缩
      let aborted = false;
      const hangingAdapter: MemoryProviderAdapter = {
        ...minimalAdapter,
        id: "kioku",
        onBeforeCompact: async (_ctx, payload) => {
          await new Promise<void>((resolve) => {
            payload.signal?.addEventListener("abort", () => {
              aborted = true;
              resolve();
            });
          });
        },
      };
      const mgrHang = createMemoryManager({ home, getProvider: () => "kioku", adapters: [hangingAdapter] });
      const start = Date.now();
      await mgrHang.onBeforeCompact(makeCtx(), makePayload(), 40);
      expect(Date.now() - start).toBeLessThan(300);
      expect(aborted).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("Router 端到端：压缩前先通知记忆插件、插件报错仍正常压缩，压缩后保留刷新记忆开场内容", async () => {
    const hob = makeHob({}, { memory: "off", tokensPerSecond: -1 });
    try {
      const order: string[] = [];
      let receivedCount = 0;

      // 替换内存里的活跃适配器为自定义探针，验证压缩前通知与压缩后刷新的完整顺序
      const probeAdapter: MemoryProviderAdapter = {
        id: "off",
        meta: {},
        isConfigured: () => true,
        promptLines: () => [],
        allowedToolPatterns: () => [],
        classifyTool: () => undefined,
        onBeforeCompact: async (_ctx, payload) => {
          receivedCount = payload.messagesToCompact.length;
          order.push("before_compact");
          // 即使插件报错也不能阻断压缩
          throw new Error("transient memory write error");
        },
        onSessionCompacted: async () => {
          order.push("after_compacted");
        },
        onSessionOpen: async () => {
          order.push("refresh_open");
          return { stablePrompt: "memory-boot-refreshed" };
        },
      };
      hob.runtime.memory.register(probeAdapter);

      for (let i = 0; i < 4; i++) {
        hob.faux.setResponses([text(`长历史答复 ${i}：` + "答".repeat(32_000))]);
        await hob.runtime.router.send("hob", { text: `长历史问题 ${i}：` + "问".repeat(4_000) });
        await hob.runtime.router.waitIdle("hob");
      }

      const state = await hob.runtime.router.ensure("hob");
      order.length = 0;
      hob.faux.setResponses([
        () => {
          order.push("summarize_llm");
          return fauxAssistantMessage("## Goal\n正常精简摘要");
        },
      ]);
      await state.session!.compact();

      await waitFor(() => order.includes("refresh_open"), 3_000);
      expect(receivedCount).toBeGreaterThan(0);
      expect(order).toEqual(["before_compact", "summarize_llm", "after_compacted", "refresh_open"]);
    } finally {
      hob.close();
    }
  });
});
