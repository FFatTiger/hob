import { describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import type { Model } from "@earendil-works/pi-ai";
import type { GroupItem } from "../../shared/types.ts";
import { backgroundSettings } from "../../shared/background.ts";
import { makeHob, text, waitFor } from "./helpers.ts";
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
  MAX_FOLLOW_UP_HISTORY_CHARS,
  followUpContext,
  generateFollowUpSuggestions,
  groupHistory,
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

  it("trims from the tail by character budget and handles long Chinese messages without underestimating", () => {
    const turns = Array.from({ length: 6 }, (_, i) => ({ role: "user" as const, text: `${i}`.repeat(80) }));
    // 每个格式化条目 83 字，contextWindow=600 -> 预算 300 字，只保留末尾 3 条（3*83+2=251 <= 300）
    expect(trimHistory(turns, 600).map((turn) => turn.text[0])).toEqual(["3", "4", "5"]);
    // 预算小于单条时截断最后一条而不超量
    const clipped = trimHistory(turns, 40);
    expect(clipped).toHaveLength(1);
    expect([...historyText(clipped)].length).toBeLessThanOrEqual(20);
    // 中文长消息：不再按 /4 估算，总字数严格不超过窗口上限的一半
    const longChinese = [
      { role: "user" as const, text: "甲".repeat(3_000) },
      { role: "assistant" as const, text: "乙".repeat(3_000) },
    ];
    const model = { api: "openai-completions", provider: "fake", id: "mini", contextWindow: 4_000 } as Model<any>;
    const ctx = followUpContext(FOLLOW_UP_SYSTEM_PROMPT, longChinese, model);
    const historyChars = ctx.messages.slice(0, -1).reduce((sum, m) => sum + [...(typeof m.content === "string" ? m.content : (m.content[0] as { text: string }).text)].length, 0);
    expect(historyChars).toBeLessThanOrEqual(2_000);
    expect(historyChars).toBeGreaterThan(0);
  });

  it("starts from the latest compaction with summary at front and omits hundreds of earlier turns", () => {
    const entries: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 300; i += 1) {
      entries.push({ id: `u-${i}`, type: "custom", customType: "hob.user", data: { text: `旧消息-${i}` } });
      entries.push({ id: `mu-${i}`, type: "message", message: { role: "user", content: `旧消息-${i}` } });
      entries.push({ id: `a-${i}`, type: "message", message: { role: "assistant", content: [{ type: "text", text: `旧回复-${i}` }] } });
    }
    entries.push({ id: "u-kept", type: "custom", customType: "hob.user", data: { text: "压缩前保留的问题" } });
    entries.push({ id: "mu-kept", type: "message", message: { role: "user", content: "压缩前保留的问题" } });
    entries.push({ id: "a-kept", type: "message", message: { role: "assistant", content: [{ type: "text", text: "压缩前保留的回答" }] } });
    entries.push({ id: "c-1", type: "compaction", summary: "之前讨论了旅行路线和预算方案", firstKeptEntryId: "mu-kept" });
    entries.push({ id: "u-after", type: "custom", customType: "hob.user", data: { text: "那第三天改去奈良" } });
    entries.push({ id: "mu-after", type: "message", message: { role: "user", content: "那第三天改去奈良" } });
    entries.push({ id: "a-after", type: "message", message: { role: "assistant", content: [{ type: "text", text: "好的，已把第三天改成奈良。" }] } });

    const history = routerHistory(entries as never);
    expect(history[0]).toEqual({ role: "assistant", speaker: "前情摘要", summary: true, text: "之前讨论了旅行路线和预算方案" });
    expect(history.map((turn) => turn.text)).toEqual([
      "之前讨论了旅行路线和预算方案",
      "压缩前保留的问题",
      "压缩前保留的回答",
      "那第三天改去奈良",
      "好的，已把第三天改成奈良。",
    ]);
    const joined = historyText(history);
    expect(joined).not.toContain("旧消息-0");
    expect(joined).not.toContain("旧消息-299");
  });

  it("keeps only the tail of a long group timeline", () => {
    const items = Array.from({ length: 120 }, (_, i) => ({
      kind: i % 2 === 0 ? "user" : "assistant",
      id: `g-${i}`,
      at: "",
      speaker: i % 2 === 0 ? "user" : "ops",
      text: `群消息-${String(i).padStart(3, "0")}-${"文".repeat(180)}`,
    })) as GroupItem[];
    const model = { api: "openai-completions", provider: "fake", id: "mini", contextWindow: 200_000 } as Model<any>;
    const turns = groupHistory(items, (s) => s === "user" ? "用户" : "运维", MAX_FOLLOW_UP_HISTORY_CHARS);
    const ctx = followUpContext(FOLLOW_UP_SYSTEM_PROMPT, turns, model);
    const sent = ctx.messages.slice(0, -1).map((m) => (typeof m.content === "string" ? m.content : (m.content[0] as { text: string }).text));
    expect(sent.join("\n").length).toBeLessThanOrEqual(MAX_FOLLOW_UP_HISTORY_CHARS);
    expect(sent.join("\n")).not.toContain("群消息-000");
    expect(sent.at(-1)).toContain("群消息-119");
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

describe("follow-up suggestion trigger", () => {
  it("single chat: generates after a user-initiated turn, not after a routine turn", async () => {
    const hob = makeHob({}, { followUpSuggestions: true, memory: "off" });
    try {
      const spy = vi.spyOn(hob.runtime.router, "generateSuggestionsFor");

      hob.faux.setResponses([text("已帮你列好提纲。"), text('["展开第二点", "发我文档"]')]);
      await hob.runtime.router.send("hob", { text: "帮我列个季度总结提纲" });
      await waitFor(() => (hob.runtime.router.suggestionsFor("hob")?.length ?? 0) > 0);
      expect(hob.runtime.router.suggestionsFor("hob")).toEqual(["展开第二点", "发我文档"]);
      expect(spy).toHaveBeenCalledTimes(1);

      const routine = hob.runtime.routines.create({
        assistantId: "hob",
        name: "晨间巡检",
        instruction: "汇总今日安排",
        schedules: ["0 9 * * *"],
      });
      hob.faux.setResponses([text("今天有 2 项日程。"), text('["不该出现的推荐"]')]);
      await hob.runtime.routines.runNow(routine.id);
      await hob.runtime.router.waitIdle("hob");
      expect(spy).toHaveBeenCalledTimes(1);
      expect(hob.runtime.router.suggestionsFor("hob")).toBeUndefined();
    } finally {
      hob.close();
    }
  });

  it("group chat: generates after a user-initiated turn, not after a routine turn", async () => {
    const hob = makeHob({}, { followUpSuggestions: true, memory: "off" });
    try {
      const spy = vi.spyOn(hob.runtime.router, "generateSuggestionsFor");
      const group = hob.runtime.groups.create({ name: "项目讨论群", purpose: "推进发布", ownerId: "hob", members: ["hob"] });

      hob.faux.setResponses([text("发布清单已经核对完毕。"), text('["开始灰度", "看回滚步骤"]')]);
      await hob.runtime.groups.send(group.id, { text: "帮我核对一下发布清单" });
      await waitFor(() => (hob.runtime.router.suggestionsFor("hob", { groupId: group.id })?.length ?? 0) > 0);
      expect(hob.runtime.router.suggestionsFor("hob", { groupId: group.id })).toEqual(["开始灰度", "看回滚步骤"]);
      expect(spy).toHaveBeenCalledTimes(1);

      const routine = hob.runtime.routines.create({
        assistantId: "hob",
        groupId: group.id,
        name: "群巡检",
        instruction: "汇报服务状态",
        schedules: ["0 10 * * *"],
      });
      hob.faux.setResponses([text("所有节点运行正常。"), text('["不该出现的群推荐"]')]);
      await hob.runtime.routines.runNow(routine.id);
      await waitFor(() => hob.runtime.store.groupItems(group.id).some((item) => item.kind === "assistant" && item.text.includes("所有节点运行正常")));
      await hob.runtime.router.waitIdle("hob", { groupId: group.id });
      await waitFor(() => hob.runtime.groups.summary(group.id).busy.length === 0);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(hob.runtime.router.suggestionsFor("hob", { groupId: group.id })).toBeUndefined();
    } finally {
      hob.close();
    }
  });
});
