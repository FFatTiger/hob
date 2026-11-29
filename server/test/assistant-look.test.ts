import { describe, expect, it } from "vitest";
import { clampLookText, lookOf, propEmblem } from "../../shared/look.ts";
import { PROP_IDS, PROPS } from "../../shared/sprites.ts";
import type { Assistant, HobEvent } from "../../shared/types.ts";
import { createFromDraft } from "../src/actions.ts";
import { lookPrompt, LOOK_PROMPT_FULL, LOOK_PROMPT_VIBE, parseLookAnswer } from "../src/assistant-look.ts";
import { createApp } from "../src/http.ts";
import { buildSystemPrompt, buildWorkerPrompt } from "../src/prompt.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { fauxAssistantMessage, type AssistantMessage } from "@earendil-works/pi-ai";
import { makeHob, text, waitFor, type TestHob } from "./helpers.ts";

function assistant(patch: Partial<Assistant>): Assistant {
  return { id: "a", name: "A", duty: "", sprite: "hob", primary: false, pinned: false, hidden: false, notify: true, createdAt: "", ...patch };
}

describe("lookOf：助手的形象定义", () => {
  it("单独写过的标志物优先，没写时从火苗的内置道具推，代表色来自 sprite", () => {
    expect(lookOf(assistant({ sprite: "page" }))).toEqual({ emblem: "一页纸", color: "purple" });
    expect(lookOf(assistant({ sprite: "page:green", look: { emblem: "小钢笔", vibe: "利落，少说多做" } }))).toEqual({ emblem: "小钢笔", color: "green", vibe: "利落，少说多做" });
    expect(lookOf(assistant({ sprite: "server", look: { vibe: "沉着" } }))).toEqual({ emblem: "小机箱", color: "slate", vibe: "沉着" });
    // 只写了气质：标志物照样从道具推
    expect(lookOf(assistant({ sprite: "coin", look: { vibe: "细心" } }))).toEqual({ emblem: "小金币", color: "green", vibe: "细心" });
  });

  it("自画道具、主助手没有标志物；主助手只有代表色和气质", () => {
    expect(lookOf(assistant({ sprite: "custom" }))).toEqual({ color: "orange" });
    expect(lookOf(assistant({ sprite: "custom:pink" }))).toEqual({ color: "pink" });
    expect(lookOf(assistant({ primary: true, sprite: "hob" }))).toEqual({ color: "orange" });
    expect(lookOf(assistant({ primary: true, sprite: "hob", look: { vibe: "稳重" } }))).toEqual({ color: "orange", vibe: "稳重" });
    // 主助手即使存了标志物也不算：它是整套头像的基准
    expect(lookOf(assistant({ primary: true, sprite: "page", look: { emblem: "小铲子" } }))).toEqual({ color: "purple" });
    // 认不出的 sprite：灰蓝的空手火苗
    expect(lookOf(assistant({ sprite: "img:old" }))).toEqual({ color: "slate" });
  });

  it("写过的内容去首尾空白、按字数截断；空字符串算没写", () => {
    expect(lookOf(assistant({ sprite: "page", look: { emblem: "  小铲子  ", vibe: "  " } }))).toEqual({ emblem: "小铲子", color: "purple" });
    expect(lookOf(assistant({ sprite: "custom", look: { emblem: "一二三四五六七八九" } })).emblem).toBe("一二三四五六");
    expect(lookOf(assistant({ sprite: "custom", look: { vibe: "气".repeat(40) } })).vibe).toBe("气".repeat(30));
    expect(clampLookText(undefined, 6)).toBeUndefined();
    expect(clampLookText("🔥🚀✨🎉🌟💡🎯🛠️⚡", 6)).toBe("🔥🚀✨🎉🌟💡");
  });

  it("每件内置道具都有 2 到 6 个字的物件名，主助手那件没有", () => {
    for (const id of PROP_IDS) {
      const emblem = PROPS[id].emblem;
      if (id === "hob") {
        expect(emblem).toBeUndefined();
        continue;
      }
      expect(emblem, id).toBeTruthy();
      const length = [...emblem!].length;
      expect(length, `${id}: ${emblem}`).toBeGreaterThanOrEqual(2);
      expect(length, `${id}: ${emblem}`).toBeLessThanOrEqual(6);
      expect(propEmblem(id)).toBe(emblem);
    }
    expect(propEmblem("custom")).toBeUndefined();
    expect(propEmblem("nope")).toBeUndefined();
  });
});

describe("形象定义的两段提示词", () => {
  const base = { name: "园艺", duty: "阳台种菜" };

  it("原文不改字；名字、职责填进去，没有详细职责时那一段留空", () => {
    expect(lookPrompt(base, undefined, "full")).toBe(
      `为一个助手写它的形象定义。这份定义只在给它画头像时用：以后不管把它画成什么角色、什么画风，都带着同一个标志物，让人认得出是它。\n助手叫「园艺」，职责：阳台种菜。\n输出两行，只输出这两行：\n第一行：标志物的中文名，2 到 6 个字。选一个让人一眼联想到这份职责的小物件，形状简单，缩得很小也认得出。\n第二行：用中文一句话写这个助手的气质：性格和给人的感觉，不超过 30 个字。`,
    );
    expect(lookPrompt(base, undefined, "full")).not.toContain("{");
    expect(LOOK_PROMPT_FULL).toContain("{有详细职责时：详细职责：{dutyLong}}");
    expect(LOOK_PROMPT_VIBE).toContain("{有标志物时：它的标志物是「{emblem}」。}");
  });

  it("有详细职责时带上；只写气质时有标志物就带一句，主助手（没有标志物）不带", () => {
    const withLong = { ...base, dutyLong: " 阳台种菜和花草养护，按季节提醒。 " };
    expect(lookPrompt(withLong, undefined, "full")).toContain("助手叫「园艺」，职责：阳台种菜。详细职责：阳台种菜和花草养护，按季节提醒。\n");
    const vibe = lookPrompt(withLong, "小铲子", "vibe");
    expect(vibe.startsWith("为一个助手写它的气质。")).toBe(true);
    expect(vibe).toContain("职责：阳台种菜。详细职责：阳台种菜和花草养护，按季节提醒。它的标志物是「小铲子」。\n");
    expect(vibe.endsWith("输出一行，只输出这一行：用中文一句话写这个助手的气质：性格和给人的感觉，不超过 30 个字。")).toBe(true);
    const primary = lookPrompt({ name: "Hob", duty: "主助手" }, undefined, "vibe");
    expect(primary).toContain("职责：主助手。\n输出一行");
    expect(primary).not.toContain("标志物是");
    expect(primary).not.toContain("详细职责");
  });
});

describe("解析模型写的形象定义", () => {
  it("两行：按行取标志物和气质，去掉「第一行：」前缀、引号和首尾标点", () => {
    expect(parseLookAnswer("小铲子\n耐心细致，说话温和。", "full")).toEqual({ ok: true, emblem: "小铲子", vibe: "耐心细致，说话温和" });
    expect(parseLookAnswer("第一行：标志物：「小铲子」。\n第二行：气质：\"温和有耐心，像邻居家的园丁\"", "full")).toEqual({ ok: true, emblem: "小铲子", vibe: "温和有耐心，像邻居家的园丁" });
    expect(parseLookAnswer("1. 小铲子\n2. 温和有耐心", "full")).toEqual({ ok: true, emblem: "小铲子", vibe: "温和有耐心" });
    // 带了标签就按标签认，顺序反了也对
    expect(parseLookAnswer("气质：沉着\n标志物：扳手", "full")).toEqual({ ok: true, emblem: "扳手", vibe: "沉着" });
    // 名字后面加的说明不要
    expect(parseLookAnswer("小铲子（花盆里那种小号的）\n温和", "full")).toEqual({ ok: true, emblem: "小铲子", vibe: "温和" });
  });

  it("超长截断不算失败：标志物 6 个字、气质 30 个字；多余的前后空行不算", () => {
    const parsed = parseLookAnswer(`\n一二三四五六七八九十\n${"气".repeat(45)}\n\n`, "full");
    expect(parsed).toEqual({ ok: true, emblem: "一二三四五六", vibe: "气".repeat(30) });
  });

  it("该有的行是空的算失败，原因说清缺的是哪一行并带上回答；不编默认值", () => {
    const noVibe = parseLookAnswer("小铲子\n", "full");
    expect(noVibe.ok).toBe(false);
    if (!noVibe.ok) {
      expect(noVibe.error).toContain("没有给气质");
      expect(noVibe.error).toContain("小铲子");
    }
    const empty = parseLookAnswer("   \n\n", "full");
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.error).toContain("没有给标志物");
    expect(parseLookAnswer("", "vibe")).toMatchObject({ ok: false });
  });

  it("一行：只要气质，去前缀、引号、标点；几行里带「气质」标签的那行是气质", () => {
    expect(parseLookAnswer("气质：温和有耐心。", "vibe")).toEqual({ ok: true, vibe: "温和有耐心" });
    expect(parseLookAnswer("「小铲子」\n第二行：气质：温和有耐心", "vibe")).toEqual({ ok: true, vibe: "温和有耐心" });
    expect(parseLookAnswer("   ", "vibe")).toMatchObject({ ok: false });
  });
});

/** 配好登录的 app 和一个干净的普通助手（没有详细职责、说明）；记录模型收到的提示词。 */
async function setup(options: Parameters<typeof makeHob>[1] = {}) {
  const hob = makeHob({}, options);
  const app = createApp(hob.runtime, { home: hob.home });
  const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
  const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
  const post = (path: string, body?: unknown) => app.request(path, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const patch = (path: string, body: unknown) => app.request(path, { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
  const events: HobEvent[] = [];
  hob.runtime.bus.subscribe((event) => events.push(event));
  const prompts: string[] = [];
  const answers: ((prompt: string) => string | AssistantMessage)[] = [];
  hob.faux.setResponses(Array.from({ length: 40 }, () => (context: { messages: { content: unknown }[] }) => {
    const prompt = String(context.messages.at(-1)?.content ?? "");
    prompts.push(prompt);
    const answer = answers.shift()?.(prompt) ?? "小徽章\n认真可靠";
    return typeof answer === "string" ? text(answer) : answer;
  }));
  const assistant: Assistant = { id: "look-test", name: "园艺", duty: "阳台种菜", sprite: "leaf", primary: false, pinned: false, hidden: false, notify: false, createdAt: new Date().toISOString() };
  hob.runtime.store.saveAssistant(assistant);
  return { hob, post, patch, events, prompts, answers, assistant };
}

describe("让模型写形象定义", () => {
  it("标志物和气质都缺：用两行的提示词（全局的对话模型），写完存进 look；再点一次没缺的项就不调模型", async () => {
    const ctx = await setup();
    try {
      const sprite = ctx.assistant.sprite;
      // 内置道具推得出标志物的不算缺：换成自画的，两样都缺
      ctx.hob.runtime.store.saveAssistant({ ...ctx.assistant, sprite: "custom" });
      ctx.answers.push(() => "第一行：小铲子。\n第二行：耐心，话不多");
      const response = await ctx.post(`/api/assistants/${ctx.assistant.id}/look`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { assistant: Assistant; error?: string };
      expect(body.error).toBeUndefined();
      expect(body.assistant.look).toEqual({ emblem: "小铲子", vibe: "耐心，话不多" });
      expect(ctx.hob.runtime.store.assistant(ctx.assistant.id)!.look).toEqual({ emblem: "小铲子", vibe: "耐心，话不多" });
      expect(lookOf(body.assistant)).toEqual({ emblem: "小铲子", color: "orange", vibe: "耐心，话不多" });
      // 提示词：原文，名字和职责填进去，没有详细职责那一段留空
      expect(ctx.prompts).toHaveLength(1);
      expect(ctx.prompts[0]).toContain("为一个助手写它的形象定义。");
      expect(ctx.prompts[0]).toContain(`助手叫「${ctx.assistant.name}」，职责：${ctx.assistant.duty}。\n`);
      expect(ctx.prompts[0]).not.toContain("职责：" + ctx.assistant.duty + "。详细职责");
      // 事件：正在写 → 写完
      expect(ctx.events.filter((e) => e.type === "assistant-look").map((e) => (e as { writing: boolean }).writing)).toEqual([true, false]);
      expect(ctx.hob.runtime.assistantLook.isWriting(ctx.assistant.id)).toBe(false);
      // 没缺的项了：不调模型
      const again = (await (await ctx.post(`/api/assistants/${ctx.assistant.id}/look`)).json()) as { written: boolean };
      expect(again.written).toBe(false);
      expect(ctx.prompts).toHaveLength(1);
      // 换回内置道具不影响单独写过的标志物
      const restored = { ...ctx.hob.runtime.store.assistant(ctx.assistant.id)!, sprite };
      expect(lookOf(restored).emblem).toBe("小铲子");
    } finally {
      ctx.hob.close();
    }
  });

  it("只缺气质：用一行的提示词，带上从道具推出来的标志物；用户写过的标志物不动", async () => {
    const ctx = await setup();
    try {
      const sprite = ctx.assistant.sprite;
      const emblem = propEmblem(sprite)!;
      expect(emblem).toBeTruthy();
      ctx.answers.push(() => "\n温和有耐心，像邻居家的园丁。\n");
      const body = (await (await ctx.post(`/api/assistants/${ctx.assistant.id}/look`)).json()) as { assistant: Assistant };
      expect(body.assistant.look).toEqual({ vibe: "温和有耐心，像邻居家的园丁" });
      expect(lookOf(body.assistant).emblem).toBe(emblem);
      expect(ctx.prompts[0]!.startsWith("为一个助手写它的气质。")).toBe(true);
      expect(ctx.prompts[0]!).toContain(`它的标志物是「${emblem}」。`);
      // 用户写了标志物和气质：「让模型写」没缺的项，不动；「重新写」整份换成模型的
      ctx.hob.runtime.store.saveAssistant({ ...ctx.hob.runtime.store.assistant(ctx.assistant.id)!, look: { emblem: "用户写的小锄头", vibe: "用户写的" } });
      const nothing = (await (await ctx.post(`/api/assistants/${ctx.assistant.id}/look`)).json()) as { written: boolean };
      expect(nothing.written).toBe(false);
      expect(ctx.prompts).toHaveLength(1);
      ctx.answers.push(() => "小锄头\n沉稳");
      const rewritten = (await (await ctx.post(`/api/assistants/${ctx.assistant.id}/look`, { rewrite: true })).json()) as { assistant: Assistant; written: boolean };
      expect(rewritten.written).toBe(true);
      expect(rewritten.assistant.look).toEqual({ emblem: "小锄头", vibe: "沉稳" });
      expect(ctx.prompts[1]!.startsWith("为一个助手写它的形象定义。")).toBe(true);
      expect(ctx.prompts[1]).toContain(`助手叫「${ctx.assistant.name}」`);
    } finally {
      ctx.hob.close();
    }
  });

  it("用户写了气质、只缺标志物：还是两行的提示词，只存标志物，气质还是用户写的", async () => {
    const ctx = await setup();
    try {
      ctx.hob.runtime.store.saveAssistant({ ...ctx.assistant, sprite: "custom", look: { vibe: "用户写的气质" } });
      ctx.answers.push(() => "小台灯\n模型写的气质");
      const body = (await (await ctx.post(`/api/assistants/${ctx.assistant.id}/look`)).json()) as { assistant: Assistant };
      expect(body.assistant.look).toEqual({ emblem: "小台灯", vibe: "用户写的气质" });
      expect(ctx.prompts[0]!.startsWith("为一个助手写它的形象定义。")).toBe(true);
    } finally {
      ctx.hob.close();
    }
  });

  it("主助手只写气质，提示词里没有标志物那一句，也不会给它存标志物", async () => {
    const ctx = await setup();
    try {
      ctx.answers.push(() => "稳重，什么都知道一点");
      const body = (await (await ctx.post("/api/assistants/hob/look")).json()) as { assistant: Assistant };
      expect(body.assistant.look).toEqual({ vibe: "稳重，什么都知道一点" });
      expect(ctx.prompts[0]).not.toContain("标志物是");
      expect(ctx.prompts[0]).toContain("职责：主助手。\n");
    } finally {
      ctx.hob.close();
    }
  });

  it("模型写得不对或出错：助手和已写的内容不动，原因记在 look.error，接口照实返回；重写成功才清掉原因", async () => {
    const ctx = await setup();
    try {
      ctx.hob.runtime.store.saveAssistant({ ...ctx.assistant, sprite: "custom", look: { vibe: "原来写的气质" } });
      ctx.answers.push(() => "   \n");
      const first = (await (await ctx.post(`/api/assistants/${ctx.assistant.id}/look`)).json()) as { assistant: Assistant; error?: string };
      expect(first.error).toContain("没有给标志物");
      expect(first.assistant.look).toEqual({ vibe: "原来写的气质", error: first.error });
      expect(ctx.hob.runtime.store.assistant(ctx.assistant.id)!.look?.vibe).toBe("原来写的气质");
      // 模型请求出错
      ctx.answers.push(() => fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider down" }));
      const second = (await (await ctx.post(`/api/assistants/${ctx.assistant.id}/look`)).json()) as { assistant: Assistant; error?: string };
      expect(second.error).toContain("写形象定义失败");
      expect(second.error).toContain("provider down");
      // 再写成功：原因清掉，只补缺的标志物，气质还是用户写的
      ctx.answers.push(() => "小台灯\n模型写的气质");
      const third = (await (await ctx.post(`/api/assistants/${ctx.assistant.id}/look`)).json()) as { assistant: Assistant; error?: string };
      expect(third.error).toBeUndefined();
      expect(third.assistant.look).toEqual({ emblem: "小台灯", vibe: "原来写的气质" });
      expect(ctx.hob.runtime.assistantLook.isWriting(ctx.assistant.id)).toBe(false);
    } finally {
      ctx.hob.close();
    }
  });

  it("正在写时再点：409 说清在写", async () => {
    const ctx = await setup({ tokensPerSecond: 4 });
    try {
      ctx.hob.runtime.store.saveAssistant({ ...ctx.assistant, sprite: "custom" });
      ctx.answers.push(() => "小台灯\n一个很长很长的气质，让模型慢慢说，写得够慢才看得见正在写的状态");
      const first = ctx.post(`/api/assistants/${ctx.assistant.id}/look`);
      await waitFor(() => ctx.hob.runtime.assistantLook.isWriting(ctx.assistant.id));
      const second = await ctx.post(`/api/assistants/${ctx.assistant.id}/look`);
      expect(second.status).toBe(409);
      expect(((await second.json()) as { error: string }).error).toContain("正在写");
      expect((await first).status).toBe(200);
    } finally {
      ctx.hob.close();
    }
  });

  it("没配对话模型：设置页上点的回 400 说清去哪里配，不记原因；后台的那次不写、不报错", async () => {
    const ctx = await setup();
    try {
      const settings = ctx.hob.runtime.settings;
      settings.patch(settings.get().revision, { models: { roster: [] } });
      const response = await ctx.post(`/api/assistants/${ctx.assistant.id}/look`);
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toContain("尚未配置模型");
      expect(ctx.hob.runtime.store.assistant(ctx.assistant.id)!.look).toBeUndefined();
      await ctx.hob.runtime.assistantLook.writeInBackground(ctx.assistant.id);
      expect(ctx.hob.runtime.store.assistant(ctx.assistant.id)!.look).toBeUndefined();
      expect(ctx.prompts).toHaveLength(0);
      expect((await ctx.post("/api/assistants/nope/look")).status).toBe(404);
    } finally {
      ctx.hob.close();
    }
  });
});

describe("新建助手以后后台写一次", () => {
  function draft(hob: TestHob, name: string) {
    const value = {
      id: `d-${name}`, assistantId: "hob", status: "pending" as const, name, sprite: "custom", duty: `${name}的职责`, dutyLong: `${name}的详细职责`,
      routines: [], routinesText: "", askFirst: [], createdAt: new Date().toISOString(),
    };
    hob.runtime.store.saveDraft(value);
    return value;
  }

  it("不挡建助手：助手先建好，写完定义补上；提示词带着详细职责", async () => {
    const ctx = await setup({ assistantLook: true });
    try {
      ctx.answers.push(() => "小扳手\n手脚麻利");
      const created = await createFromDraft(ctx.hob.runtime, draft(ctx.hob, "维修").id);
      expect(created.status).toBe(200);
      const id = (created.body as { assistant: { id: string } }).assistant.id;
      expect(ctx.hob.runtime.store.assistant(id)).toMatchObject({ name: "维修" });
      expect(ctx.hob.runtime.store.assistant(id)!.look).toBeUndefined();
      await waitFor(() => Boolean(ctx.hob.runtime.store.assistant(id)!.look));
      expect(ctx.hob.runtime.store.assistant(id)!.look).toEqual({ emblem: "小扳手", vibe: "手脚麻利" });
      expect(ctx.prompts[0]).toContain(`职责：维修的职责。详细职责：维修的详细职责\n`);
      expect(ctx.events.some((e) => e.type === "assistant-look" && e.assistantId === id)).toBe(true);
    } finally {
      ctx.hob.close();
    }
  });

  it("写失败助手照样建好，原因记下；测试默认关着后台写", async () => {
    const ctx = await setup({ assistantLook: true });
    try {
      ctx.answers.push(() => "");
      const created = await createFromDraft(ctx.hob.runtime, draft(ctx.hob, "做饭").id);
      expect(created.status).toBe(200);
      const id = (created.body as { assistant: { id: string } }).assistant.id;
      await waitFor(() => Boolean(ctx.hob.runtime.store.assistant(id)!.look?.error));
      expect(ctx.hob.runtime.store.assistant(id)!.look?.error).toContain("没有给标志物");
      expect(ctx.hob.runtime.store.assistant(id)!.name).toBe("做饭");
    } finally {
      ctx.hob.close();
    }
    const off = await setup();
    try {
      await createFromDraft(off.hob.runtime, draft(off.hob, "园艺").id);
      const before = off.prompts.length;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(off.prompts.length).toBe(before);
      expect(off.hob.runtime.store.assistants().every((a) => !a.look)).toBe(true);
    } finally {
      off.hob.close();
    }
  });
});

describe("网页改形象定义", () => {
  it("PATCH 整份换：去空白、截断，空字符串算清掉，上一次写失败的原因跟着清掉；不合法的 400", async () => {
    const ctx = await setup();
    try {
      const id = ctx.assistant.id;
      ctx.hob.runtime.store.saveAssistant({ ...ctx.assistant, look: { emblem: "旧的", vibe: "旧的气质", error: "上次写失败" } });
      const saved = await ctx.patch(`/api/assistants/${id}`, { look: { emblem: "  小铲子 ", vibe: "气".repeat(40) } });
      expect(saved.status).toBe(200);
      expect(((await saved.json()) as { assistant: Assistant }).assistant.look).toEqual({ emblem: "小铲子", vibe: "气".repeat(30) });
      const cleared = await ctx.patch(`/api/assistants/${id}`, { look: { emblem: "", vibe: "   " } });
      expect(cleared.status).toBe(200);
      expect(((await cleared.json()) as { assistant: Assistant }).assistant.look).toBeUndefined();
      expect((await ctx.patch(`/api/assistants/${id}`, { look: "小铲子" })).status).toBe(400);
      expect((await ctx.patch(`/api/assistants/${id}`, { look: { emblem: 1 } })).status).toBe(400);
      // 主助手不存标志物
      const primary = await ctx.patch("/api/assistants/hob", { look: { emblem: "小铲子", vibe: "稳重" } });
      expect(((await primary.json()) as { assistant: Assistant }).assistant.look).toEqual({ vibe: "稳重" });
    } finally {
      ctx.hob.close();
    }
  });
});

describe("形象定义不进任何给模型的上下文", () => {
  const settings = { timezone: "Asia/Shanghai", aboutYou: { name: "", language: "", notes: "" }, memory: "off" as const };
  const LOOK = { emblem: "独一无二的小扳手", vibe: "独一无二沉稳气质，先查再说", error: "上次写失败的原因" };

  it("自己的提示词、主助手看到的名单、群里的成员说明、任务提示词：写了定义前后一字不差", () => {
    const ctx = makeHob();
    try {
      const store = ctx.runtime.store;
      const group = ctx.runtime.groups.create({ name: "交付小组", purpose: "一起做软件", ownerId: "hob", members: ["hob", "hob"] });
      const ops: Assistant = { ...store.assistant("hob")!, id: "ops", name: "服务器", duty: "机器", primary: false, sprite: "wrench" };
      store.saveAssistant(ops);
      store.saveJob({ id: "t-look", assistantId: "ops", title: "测试", instruction: "", status: "done", createdAt: "", stats: { reads: 0, commands: 0, edits: 0 }, activity: [] });
      ctx.runtime.groups.appendItem(group.id, "user", { kind: "user", text: "开始" });
      const snapshots = () => [
        buildSystemPrompt(store, "ops", settings),
        buildSystemPrompt(store, "hob", settings),
        buildSystemPrompt(store, "hob", { ...settings, group }),
        buildWorkerPrompt(store, "t-look", settings),
      ];
      const before = snapshots();
      // 之前就带不上（道具推出来的标志物也带不上）
      expect(before.join("\n")).not.toContain("扳手");
      store.saveAssistant({ ...ops, look: LOOK });
      expect(snapshots()).toEqual(before);
      expect(snapshots().join("\n")).not.toContain("小扳手");
      expect(snapshots().join("\n")).not.toContain("沉稳气质");
      expect(snapshots().join("\n")).not.toContain("写失败的原因");
      // 对照：职责是带进去的，说明拼出来的确实是这些文字
      expect(buildSystemPrompt(store, "hob", settings)).toContain("服务器（ops）：机器");
      expect(buildWorkerPrompt(store, "t-look", settings)).toContain("「服务器」");
    } finally {
      ctx.close();
    }
  });

  it("show_assistant / show_group 的返回里没有定义；建助手、改助手的工具没有这两项参数，传了也不改", async () => {
    const ctx = makeHob();
    try {
      const store = ctx.runtime.store;
      const group = ctx.runtime.groups.create({ name: "交付小组", purpose: "一起做软件", ownerId: "hob", members: ["hob"] });
      const ops: Assistant = { ...store.assistant("hob")!, id: "ops", name: "服务器", duty: "机器", primary: false, sprite: "wrench" };
      store.saveAssistant(ops);
      const tool = (id: string, name: string) => buildRouterTools(ctx.runtime, id).find((item) => item.name === name)!;
      const said = async (id: string, name: string, args: Record<string, unknown> = {}) =>
        ((await tool(id, name).execute("call", args)) as { content: { text: string }[] }).content.map((block) => block.text).join("\n");
      const before = [await said("hob", "show_assistant", { assistantId: "ops" }), await said("hob", "show_assistant"), await said("hob", "show_group", { groupId: group.id }), await said("ops", "show_assistant", { assistantId: "ops" })];
      expect(before.join("\n")).toContain("服务器（ops）：机器");
      expect(before.join("\n")).not.toContain("扳手");
      store.saveAssistant({ ...ops, look: LOOK });
      const after = [await said("hob", "show_assistant", { assistantId: "ops" }), await said("hob", "show_assistant"), await said("hob", "show_group", { groupId: group.id }), await said("ops", "show_assistant", { assistantId: "ops" })];
      expect(after).toEqual(before);
      // 工具说明和参数里没有标志物、气质（道具的物件名也不进说明）
      for (const name of ["create_assistant", "update_assistant", "show_assistant"]) {
        const definition = tool("hob", name).parameters as unknown as { properties: Record<string, unknown> };
        expect(Object.keys(definition.properties), name).not.toContain("look");
        expect(Object.keys(definition.properties), name).not.toContain("emblem");
        expect(Object.keys(definition.properties), name).not.toContain("vibe");
        expect(tool("hob", name).description, name).not.toMatch(/标志物|气质|一页纸/);
      }
      // 模型给工具传了 look 也不改
      await tool("hob", "update_assistant").execute("call", { assistantId: "ops", look: { emblem: "改掉的", vibe: "改掉的" } });
      expect(store.assistant("ops")!.look).toEqual(LOOK);
    } finally {
      ctx.close();
    }
  });
});
