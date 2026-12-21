import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { makeHob } from "./helpers.ts";

describe("Claude 订阅模型", () => {
  it("只在启用且本机已登录时注册桥的模型，停用后移除", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const executable = join(hob.home, "claude");
      writeFileSync(executable, `#!${process.execPath}\nif (process.argv.includes('--version')) console.log('2.1.296'); else console.log(JSON.stringify({loggedIn:true, subscriptionType:'max'}));\n`);
      chmodSync(executable, 0o755);
      expect((await hob.runtime.models.get()).some((m) => m.provider === "claude-bridge")).toBe(false);
      expect(existsSync(join(hob.home, "system", "engine", "claude-bridge.json"))).toBe(false);
      hob.runtime.settings.setClaude(hob.runtime.settings.get().revision, { enabled: true, plan: "max", executable });
      await hob.runtime.providers.apply();
      expect((await hob.runtime.models.get()).some((m) => m.provider === "claude-bridge" && m.id.includes("sonnet"))).toBe(true);
      const config = JSON.parse(readFileSync(join(hob.home, "system", "engine", "claude-bridge.json"), "utf8"));
      expect(config).toEqual({ provider: { plan: "max", strictMcpConfig: true, autoMemoryEnabled: false, systemPromptPreset: "claude_code", pathToClaudeCodeExecutable: executable }, askClaude: { enabled: false } });
      mkdirSync(join(hob.home, ".pi"));
      writeFileSync(join(hob.home, ".pi", "claude-bridge.json"), JSON.stringify({ provider: { strictMcpConfig: false }, askClaude: { enabled: true } }));
      const path = new URL("../../vendor/claude-bridge/src/config.ts", import.meta.url).href;
      const bridgeConfig = await import(path);
      expect(bridgeConfig.loadConfig(hob.home)).toEqual(config);
      hob.runtime.settings.setClaude(hob.runtime.settings.get().revision, { enabled: false, plan: "max", executable });
      await hob.runtime.providers.apply();
      expect((await hob.runtime.models.get()).some((m) => m.provider === "claude-bridge")).toBe(false);
    } finally { hob.close(); }
  });

  it("开着订阅时再改服务商，桥照样重新注册模型", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const executable = join(hob.home, "claude");
      writeFileSync(executable, `#!${process.execPath}\nif (process.argv.includes('--version')) console.log('2.1.296'); else console.log(JSON.stringify({loggedIn:true, subscriptionType:'max'}));\n`);
      chmodSync(executable, 0o755);
      hob.runtime.settings.setClaude(hob.runtime.settings.get().revision, { enabled: true, plan: "max", executable });
      await hob.runtime.providers.apply();
      await hob.runtime.providers.apply();
      expect((await hob.runtime.models.get()).some((m) => m.provider === "claude-bridge" && m.id.includes("sonnet"))).toBe(true);
    } finally { hob.close(); }
  });

  it("回放历史不发历史图片，只留文字占位；当前消息纯文字时整条没有 image 块", async () => {
    const hob = makeHob({}, { memory: "off" });
    vi.stubEnv("HOME", hob.home);
    try {
      const path = new URL("../../vendor/claude-bridge/src/index.ts", import.meta.url).href;
      const bridge = await import(path);
      bridge.__test.resetSharedSession();
      const img = (data: string) => ({ type: "image", data, mimeType: "image/png" });
      const messages = [
        { role: "user", content: [{ type: "text", text: "第一句" }, img("aGkx"), img("aGky")], timestamp: 1 },
        { role: "assistant", content: [{ type: "text", text: "第一答" }], timestamp: 2 },
        { role: "user", content: [{ type: "text", text: "第二句" }, img("aGkz")], timestamp: 3 },
        { role: "assistant", content: [{ type: "text", text: "第二答" }], timestamp: 4 },
        { role: "user", content: "当前这句没有图", timestamp: 5 },
      ];
      const sync = bridge.__test.syncSharedSession(messages, hob.home, undefined, "sonnet", "test-session");
      expect(sync.sessionId).toBeNull();
      expect(sync.replay).toEqual(messages.slice(0, 4));
      const replay = bridge.__test.replayBlocks(sync.replay);
      const current = bridge.__test.extractUserPromptBlocks(messages) ?? [{ type: "text", text: "" }];
      const all = [...replay, ...current];
      // 整条（历史 + 当前）没有任何 image 块，历史图片的 base64 也不在里面
      expect(all.filter((block: { type: string }) => block.type === "image")).toHaveLength(0);
      expect(JSON.stringify(all)).not.toContain("aGk");
      // 三张历史图片 → 三处占位
      const joined = all.map((block: { type: string; text?: string }) => (block.type === "text" ? block.text : "")).join("\n");
      expect(joined.split("[图片：这条历史消息当时带了一张图片，不在当前消息里]").length - 1).toBe(3);
      expect(joined).toContain("第一句");
      expect(joined).toContain("第二答");
      expect(existsSync(join(hob.home, ".claude"))).toBe(false);
    } finally { vi.unstubAllEnvs(); hob.close(); }
  });

  it("当前消息带图时，唯一的 image 块在「以下是当前消息：」之后", async () => {
    const hob = makeHob({}, { memory: "off" });
    vi.stubEnv("HOME", hob.home);
    try {
      const path = new URL("../../vendor/claude-bridge/src/index.ts", import.meta.url).href;
      const bridge = await import(path);
      bridge.__test.resetSharedSession();
      const messages = [
        { role: "user", content: [{ type: "text", text: "第一句" }, { type: "image", data: "b2xk", mimeType: "image/png" }], timestamp: 1 },
        { role: "assistant", content: [{ type: "text", text: "第一答" }], timestamp: 2 },
        { role: "user", content: [{ type: "text", text: "看这张" }, { type: "image", data: "Y3Vy", mimeType: "image/png" }], timestamp: 3 },
      ];
      const sync = bridge.__test.syncSharedSession(messages, hob.home, undefined, "sonnet", "test-session");
      expect(sync.sessionId).toBeNull();
      const replay = bridge.__test.replayBlocks(sync.replay);
      const current = bridge.__test.extractUserPromptBlocks(messages);
      expect(current).not.toBeNull();
      const all = [...replay, ...current!];
      const imageIdxs = all.map((block: { type: string }, i: number) => (block.type === "image" ? i : -1)).filter((i: number) => i >= 0);
      expect(imageIdxs).toHaveLength(1);
      const markerIdx = all.findIndex((block: { type: string; text?: string }) => block.type === "text" && block.text === "以下是当前消息：");
      expect(markerIdx).toBeGreaterThan(-1);
      expect(imageIdxs[0]).toBeGreaterThan(markerIdx);
      // 这张图就是当前那张，不是历史那张
      const image = all[imageIdxs[0]] as { type: "image"; source: { data: string } };
      expect(image.source.data).toBe("Y3Vy");
      expect(JSON.stringify(all)).not.toContain("b2xk");
    } finally { vi.unstubAllEnvs(); hob.close(); }
  });

  it("未登录时即使开启也不显示模型", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const executable = join(hob.home, "claude");
      writeFileSync(executable, `#!${process.execPath}\nif (process.argv.includes('--version')) console.log('2.1.296'); else { console.log(JSON.stringify({loggedIn:false, token:'do-not-expose'})); process.exitCode=1; }\n`);
      chmodSync(executable, 0o755);
      hob.runtime.settings.setClaude(hob.runtime.settings.get().revision, { enabled: true, plan: "pro", executable });
      await hob.runtime.providers.apply();
      expect((await hob.runtime.models.get()).some((m) => m.provider === "claude-bridge")).toBe(false);
    } finally { hob.close(); }
  });

  it("找不到程序时即使开启也不显示模型", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      hob.runtime.settings.setClaude(hob.runtime.settings.get().revision, { enabled: true, plan: "pro", executable: join(hob.home, "missing") });
      await hob.runtime.providers.apply();
      expect((await hob.runtime.models.get()).some((m) => m.provider === "claude-bridge")).toBe(false);
    } finally { hob.close(); }
  });
});

/** 假的 Claude Agent SDK query：记下每次调用的参数，回一段固定消息后结束。 */
type RecordedCall = { options: Record<string, any>; promptMessages: any[] };

function fakeQueryRecorder(calls: RecordedCall[], sessionId: string, reply: string) {
  return (({ prompt, options }: { prompt: AsyncIterable<any>; options: Record<string, any> }) => {
    const call: RecordedCall = { options, promptMessages: [] };
    calls.push(call);
    void (async () => {
      try { for await (const message of prompt) call.promptMessages.push(message); } catch { /* 查询结束时流会被主动关掉 */ }
    })();
    async function* respond() {
      yield { type: "system", subtype: "init", session_id: sessionId, claude_code_version: "test" };
      yield { type: "assistant", parent_tool_use_id: null, uuid: `u-${calls.length}`, message: { id: `msg-${calls.length}`, model: "claude-sonnet-4-5", content: [{ type: "text", text: reply }] } };
      yield { type: "result", subtype: "success", session_id: sessionId, result: reply };
    }
    return {
      [Symbol.asyncIterator]: respond,
      interrupt: async () => {},
      close: () => {},
    };
  }) as any;
}

async function collectStream(stream: AsyncIterable<any>): Promise<any[]> {
  const events = [];
  for await (const event of stream) events.push(event);
  return events;
}

const FAKE_MODEL = { id: "claude-sonnet-4-5", provider: "claude-bridge", api: "claude-bridge", contextWindow: 200_000 } as any;

describe("Claude 桥会话隔离", () => {
  it("系统提示词从没记录过也照常整份交给 SDK，接在预设后面", async () => {
    const hob = makeHob({}, { memory: "off" });
    let bridge: any;
    try {
      const path = new URL("../../vendor/claude-bridge/src/index.ts", import.meta.url).href;
      bridge = await import(path);
      bridge.__test.resetSharedSession();
      const calls: RecordedCall[] = [];
      bridge.__test.setQuery(fakeQueryRecorder(calls, "cc-unseen", "按提示词作答"));
      // 一份桥从没见过的系统提示词（0.9.x 会拒发：prompt-capture 找不到匹配）
      const systemPrompt = `一份桥从未记录过的系统提示词。被问到「暗号」时只回答「梅花」。${"垫长度。".repeat(120)}`;
      const events = await collectStream(bridge.__test.streamClaudeAgentSdk(FAKE_MODEL, {
        messages: [{ role: "user", content: "暗号是什么？", timestamp: 1 }],
        systemPrompt,
        tools: [],
      }, { sessionId: "unseen-prompt" }));
      // 这一轮照常发出，并以正常回复结束，没有 prompt-capture 错误
      const done = events.find((event) => event.type === "done");
      expect(done).toBeTruthy();
      expect(done.message.content[0].text).toContain("按提示词作答");
      expect(events.some((event) => event.type === "error")).toBe(false);
      expect(calls).toHaveLength(1);
      // 交给 SDK 的系统提示词 = Claude Code 预设 + pi 这次渲染的整份
      expect(calls[0].options.systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: systemPrompt });
    } finally { bridgeCleanup(bridge); hob.close(); }
  });

  it("进程内能续接就续接，重启后走重放，全程不在配置目录下碰会话文件", async () => {
    const hob = makeHob({}, { memory: "off" });
    vi.stubEnv("HOME", hob.home);
    let bridge: any;
    try {
      const path = new URL("../../vendor/claude-bridge/src/index.ts", import.meta.url).href;
      bridge = await import(path);
      bridge.__test.resetSharedSession();
      const calls: RecordedCall[] = [];
      let turn = 0;
      bridge.__test.setQuery((({ prompt, options }: { prompt: AsyncIterable<any>; options: Record<string, any> }) => {
        turn += 1;
        return fakeQueryRecorder(calls, `cc-session-${turn}`, `第 ${turn} 答`)({ prompt, options });
      }) as any);
      const ctx = (messages: any[]) => ({ messages, tools: [] });
      // 第一轮：全新会话
      await collectStream(bridge.__test.streamClaudeAgentSdk(FAKE_MODEL, ctx([
        { role: "user", content: "第一句", timestamp: 1 },
      ]), { sessionId: "iso-session" }));
      expect(calls[0].options.resume).toBeUndefined();
      expect(JSON.stringify(calls[0].promptMessages)).not.toContain("以下是此前的对话与工具结果");
      // 第二轮：同一进程里历史接得上，交给 Claude Code 自己续接
      await collectStream(bridge.__test.streamClaudeAgentSdk(FAKE_MODEL, ctx([
        { role: "user", content: "第一句", timestamp: 1 },
        { role: "assistant", content: [{ type: "text", text: "第一答" }], timestamp: 2 },
        { role: "user", content: "第二句", timestamp: 3 },
      ]), { sessionId: "iso-session" }));
      expect(calls[1].options.resume).toBe("cc-session-1");
      expect(JSON.stringify(calls[1].promptMessages)).not.toContain("以下是此前的对话与工具结果");
      // 模拟重启（内存镜像没了）：续不上，用 SDK 重放 Hob 自己的历史
      bridge.__test.forgetSessionMemory();
      await collectStream(bridge.__test.streamClaudeAgentSdk(FAKE_MODEL, ctx([
        { role: "user", content: "第一句", timestamp: 1 },
        { role: "assistant", content: [{ type: "text", text: "第一答" }], timestamp: 2 },
        { role: "user", content: "第二句", timestamp: 3 },
      ]), { sessionId: "iso-session" }));
      expect(calls[2].options.resume).toBeUndefined();
      const blocks = calls[2].promptMessages[0].message.content;
      const joined = blocks.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
      expect(joined).toContain("以下是此前的对话与工具结果");
      expect(joined).toContain("第一句");
      expect(joined).toContain("第一答");
      expect(joined).toContain("以下是当前消息：");
      expect(joined).toContain("第二句");
      // 整个过程桥没有在 HOME / Claude 配置目录下创建、读取或删除任何会话文件
      expect(existsSync(join(hob.home, ".claude"))).toBe(false);
    } finally { vi.unstubAllEnvs(); bridgeCleanup(bridge); hob.close(); }
  });

  it("普通请求和一次性调用（压缩摘要）都带 --safe-mode", async () => {
    const hob = makeHob({}, { memory: "off" });
    let bridge: any;
    try {
      const path = new URL("../../vendor/claude-bridge/src/index.ts", import.meta.url).href;
      bridge = await import(path);
      bridge.__test.resetSharedSession();
      const calls: RecordedCall[] = [];
      bridge.__test.setQuery(fakeQueryRecorder(calls, "cc-safe", "安全模式"));
      // 普通请求
      await collectStream(bridge.__test.streamClaudeAgentSdk(FAKE_MODEL, {
        messages: [{ role: "user", content: "你好", timestamp: 1 }],
        systemPrompt: "普通请求的提示词",
        tools: [],
      }, { sessionId: "safe-session" }));
      expect(calls[0].options.extraArgs["safe-mode"]).toBeNull();
      // 一次性调用（压缩摘要、分支摘要这类）
      const events = await collectStream(bridge.__test.isolatedStreamFn(FAKE_MODEL, {
        messages: [{ role: "user", content: "把上面的对话写成摘要", timestamp: 1 }],
        systemPrompt: "摘要提示词",
      }, { cacheRetention: "none" }));
      expect(events.find((event) => event.type === "done")).toBeTruthy();
      expect(calls[1].options.extraArgs).toMatchObject({ "safe-mode": null, "disable-slash-commands": null });
      expect(calls[1].options.persistSession).toBe(false);
      expect(calls[1].options.systemPrompt).toBe("摘要提示词");
    } finally { bridgeCleanup(bridge); hob.close(); }
  });
});

/** 每个用例结束后把桥的内部状态清干净（也在测试进程里卸掉假 query）。 */
function bridgeCleanup(bridge: any) {
  if (!bridge) return;
  bridge.__test.setQuery(null);
  bridge.__test.resetSharedSession();
}
