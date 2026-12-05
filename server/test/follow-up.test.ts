import { describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import type { Model } from "@earendil-works/pi-ai";
import type { GroupItem } from "../../shared/types.ts";
import { backgroundSettings } from "../../shared/background.ts";
import { makeHob } from "./helpers.ts";
import { createApp } from "../src/http.ts";
async function signIn(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  expect(response.status).toBe(200);
  return response.headers.get("set-cookie")?.split(";")[0] ?? "";
}

import {
  FOLLOW_UP_SYSTEM_PROMPT,
  followUpContext,
  generateFollowUpSuggestions,
  groupHistory,
  groupLine,
  historyText,
  parseSuggestions,
  routerHistory,
  trimHistory,
} from "../src/follow-up.ts";

describe("follow-up suggestion history", () => {
  it("keeps router history stable and omits duplicate engine user messages and tool results", () => {
    const entries = [
      { type: "custom", customType: "hob.user", data: { text: "整理这份报告", files: ["u-a1b2c3-chart.png", "u-a1b2c3-notes.txt"] } },
      { type: "message", message: { role: "user", content: "整理这份报告" } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "我先看一下。" }, { type: "toolCall", name: "read" }] } },
      { type: "message", message: { role: "toolResult", content: [{ type: "text", text: "不应出现" }] } },
    ] as const;
    const first = routerHistory(entries);
    const second = routerHistory(entries);
    expect(first).toEqual(second);
    expect(historyText(first)).toBe("用户：整理这份报告\n（图片）\n（文件：notes.txt）\n助手：我先看一下。\n（调用了 read）");
  });

  it("preserves user vs assistant roles and explicit speakers in group history", () => {
    const user = { kind: "user", id: "g-0", at: "", speaker: "user", text: "帮我看一下清单" } as GroupItem;
    const item = { kind: "assistant", id: "g-1", at: "", speaker: "ops", text: "清单已经列好。" } as GroupItem;
    const file = { kind: "file", id: "g-2", at: "", speaker: "ops", path: "/tmp/list.md", name: "list.md" } as GroupItem;
    expect(groupLine(item, (speaker) => speaker === "ops" ? "服务器" : "用户")).toBe("服务器：清单已经列好。");
    const turns = groupHistory([user, item, file], (speaker) => speaker === "ops" ? "服务器" : "用户");
    expect(turns).toEqual([
      { role: "user", speaker: "用户", text: "帮我看一下清单" },
      { role: "assistant", speaker: "服务器", text: "清单已经列好。" },
      { role: "assistant", speaker: "服务器", text: "（调用了 send_file）" },
    ]);
    const model = { api: "openai-completions", provider: "fake", id: "mini", contextWindow: 1000 } as Model<any>;
    const ctx = followUpContext(FOLLOW_UP_SYSTEM_PROMPT, turns, model);
    expect(ctx.messages[0]).toMatchObject({ role: "user", content: "用户：帮我看一下清单" });
    expect(ctx.messages[1]).toMatchObject({ role: "assistant", content: [{ type: "text", text: "服务器：清单已经列好。" }] });
    expect(ctx.messages[2]).toMatchObject({ role: "assistant", content: [{ type: "text", text: "服务器：（调用了 send_file）" }] });
    expect(ctx.messages.at(-1)).toMatchObject({ role: "user", content: expect.stringContaining("用户最后说的是：「帮我看一下清单」") });
    // 普通单聊助手回复以「结论：」开头时，仍应带「助手：」前缀
    const singleCtx = followUpContext(FOLLOW_UP_SYSTEM_PROMPT, [
      { role: "user", text: "怎么看？" },
      { role: "assistant", text: "结论：可以上线。" },
    ], model);
    expect(singleCtx.messages[1]).toMatchObject({ role: "assistant", content: [{ type: "text", text: "助手：结论：可以上线。" }] });
  });

  it("drops the oldest half when the history is over half the model window", () => {
    const turns = Array.from({ length: 6 }, (_, i) => ({ role: "user" as const, text: `${i}`.repeat(80) }));
    expect(trimHistory(turns, 40).map((turn) => turn.text[0])).toEqual(["3", "4", "5"]);
    expect(trimHistory(turns, 1).map((turn) => turn.text[0])).toEqual(["3", "4", "5"]);
  });
});

describe("follow-up suggestion output", () => {
  it("takes the first JSON array and applies the shared filters", () => {
    expect(parseSuggestions('说明 ["  看看结果 ", "看看结果", "", 3, "这是一段超过四十个字的推荐提问，它应该被代码过滤掉而不是显示给用户"]')).toEqual([]);
    // 按显示宽度限长：12 个汉字刚好能过，13 个不行；英文按字母算，五个词左右
    expect(parseSuggestions('["十二个汉字刚好能够放得下", "十三个汉字就已经是放不下了", "Send me the file", "Make a version I can send to my colleagues"]')).toEqual(["十二个汉字刚好能够放得下", "Send me the file"]);
    expect(parseSuggestions("没有数组")).toEqual([]);
    expect(parseSuggestions('["保留"] 之后还有文字')).toEqual(["保留"]);
  });

  it("calls the model without thinking and parses its response", async () => {
    const model = { api: "openai-completions", provider: "fake", id: "mini", contextWindow: 1000 } as Model<any>;
    const completeSimple = vi.fn(async (_model: Model<any>, context: { systemPrompt?: string }, options?: Record<string, unknown>) => {
      expect(context.systemPrompt).toBe(FOLLOW_UP_SYSTEM_PROMPT);
      expect(options?.reasoning).toBe("off");
      expect(options?.maxTokens).toBe(256);
      return fauxAssistantMessage([fauxText('["继续整理", "继续整理"]')]);
    });
    const stableContext = followUpContext(FOLLOW_UP_SYSTEM_PROMPT, [{ role: "user", text: "完成一份旅行计划" }], model);
    expect(stableContext.messages.at(-1)).toMatchObject({ role: "user", content: "上面是到目前为止的对话。给出用户接下来可能说的话，用用户最后那句话的语言写。用户最后说的是：「完成一份旅行计划」" });
    await expect(generateFollowUpSuggestions({ completeSimple }, model, [{ role: "user", text: "完成一份旅行计划" }])).resolves.toEqual(["继续整理"]);
    expect(completeSimple).toHaveBeenCalledOnce();
  });

  it("旧设置的「推荐提问：关闭」（suggest 为 null）迁移成后台功能里的开关", () => {
    const follow = makeHob({}, { followUpSuggestions: true });
    const off = makeHob();
    const explicit = makeHob({}, { settings: { models: { suggest: { ref: "hob-faux/faux-1", thinking: "high" } } } });
    try {
      expect(follow.runtime.settings.settings.models.suggest).toBeUndefined();
      expect(backgroundSettings(follow.runtime.settings.settings.general).followUp).toBe(true);
      // 旧数据：suggest 为 null 当成关，模型不再兼做开关；当时跟着它一起停的首页推荐和话题起名也记成关
      expect(off.runtime.settings.settings.models.suggest).toBeUndefined();
      const migrated = backgroundSettings(off.runtime.settings.settings.general);
      expect(migrated).toMatchObject({ followUp: false, homeSuggestions: false, topicName: false });
      expect(explicit.runtime.settings.settings.models.suggest).toEqual({ ref: "hob-faux/faux-1", thinking: "high" });
      expect(backgroundSettings(explicit.runtime.settings.settings.general).followUp).toBe(true);
    } finally {
      follow.close();
      off.close();
      explicit.close();
    }
  });

  it("rejects an unavailable selected model", async () => {
    const hob = makeHob();
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);
      const response = await app.request("/api/settings", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          revision: hob.runtime.settings.get().revision,
          patch: { models: { suggest: { ref: "gone/model", thinking: "off" } } },
        }),
      });
      expect(response.status).toBe(400);
    } finally {
      hob.close();
    }
  });
});
