import { describe, expect, it } from "vitest";
import { clampLookText, lookOf } from "../../shared/look.ts";
import { faceById, setCustomFaces } from "../../shared/faces.ts";
import { PROP_IDS, PROPS, parseSprite } from "../../shared/sprites.ts";
import type { Assistant, HobEvent } from "../../shared/types.ts";
import { createFromDraft } from "../src/actions.ts";
import { LOOK_PROMPT, lookPrompt, parseLookAnswer } from "../src/assistant-look.ts";
import { createApp } from "../src/http.ts";
import { buildSystemPrompt, buildWorkerPrompt } from "../src/prompt.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { fauxAssistantMessage, type AssistantMessage } from "@earendil-works/pi-ai";
import { makeHob, text, waitFor } from "./helpers.ts";

function assistant(patch: Partial<Assistant>): Assistant {
  return { id: "a", name: "A", duty: "", sprite: "hob", primary: false, pinned: false, hidden: false, notify: true, createdAt: "", ...patch };
}

describe("lookOf：助手的形象定义", () => {
  it("标志物从助手指向的头像来：预设头像自带一个，自定义头像看上面写的，代表色来自 sprite", () => {
    expect(lookOf(assistant({ sprite: "page" }))).toEqual({ emblem: "一页纸", emblemSource: "prop", color: "purple" });
    expect(lookOf(assistant({ sprite: "server" }))).toEqual({ emblem: "小机箱", emblemSource: "prop", color: "slate" });
    setCustomFaces([
      { id: "f-look01", name: "小台灯", preset: false, emblem: "小台灯", emblemBy: "model" },
      { id: "f-look02", name: "小台灯", preset: false, emblem: "小台灯", emblemBy: "user" },
      { id: "f-look03", name: "小台灯", preset: false, emblem: "小台灯" },
      { id: "f-look04", name: "空手", preset: false },
    ]);
    try {
      expect(lookOf(assistant({ sprite: "f-look01" }))).toEqual({ emblem: "小台灯", emblemSource: "model", color: "orange" });
      expect(lookOf(assistant({ sprite: "f-look02:green" }))).toEqual({ emblem: "小台灯", emblemSource: "user", color: "green" });
      // 老数据（头像上只写了标志物、没记来源）：当成用户写的，不自动重写
      expect(lookOf(assistant({ sprite: "f-look03" }))).toEqual({ emblem: "小台灯", emblemSource: "user", color: "orange" });
      // 没写标志物的自定义头像没有可取的
      expect(lookOf(assistant({ sprite: "f-look04:pink" }))).toEqual({ color: "pink" });
    } finally {
      setCustomFaces([]);
    }
  });

  it("主助手只有代表色；认不出的头像灰蓝空手火苗", () => {
    expect(lookOf(assistant({ primary: true, sprite: "hob" }))).toEqual({ color: "orange" });
    // 主助手即使指向一个带标志物的头像也不算：它是整套头像的基准
    expect(lookOf(assistant({ primary: true, sprite: "page" }))).toEqual({ color: "purple" });
    expect(lookOf(assistant({ sprite: "img:old" }))).toEqual({ color: "slate" });
    expect(lookOf(assistant({ sprite: "custom" }))).toEqual({ color: "orange" });
  });

  it("写过的内容去首尾空白、按字数截断；空字符串算没写", () => {
    setCustomFaces([{ id: "f-look05", name: "长", preset: false, emblem: " 一二三四五六七八九 " }]);
    try {
      expect(lookOf(assistant({ sprite: "f-look05" })).emblem).toBe("一二三四五六");
    } finally {
      setCustomFaces([]);
    }
    expect(clampLookText(undefined, 6)).toBeUndefined();
    expect(clampLookText("🔥🚀✨🎉🌟💡🎯🛠️⚡", 6)).toBe("🔥🚀✨🎉🌟💡");
  });

  it("每个预设头像都有 2 到 6 个字的标志物，主助手没有", () => {
    for (const id of PROP_IDS) {
      const emblem = PROPS[id].emblem;
      if (id === "hob") {
        expect(emblem).toBeUndefined();
        expect(faceById(id)!.emblem).toBeUndefined();
        continue;
      }
      expect(emblem, id).toBeTruthy();
      const length = [...emblem!].length;
      expect(length, `${id}: ${emblem}`).toBeGreaterThanOrEqual(2);
      expect(length, `${id}: ${emblem}`).toBeLessThanOrEqual(6);
      expect(faceById(id)!.emblem).toBe(emblem);
      expect(lookOf(assistant({ sprite: id })).emblem).toBe(emblem);
    }
  });
});

describe("选标志物的提示词", () => {
  it("原文不改字：五行，名字和职责填进去，没有详细职责时那一段留空", () => {
    expect(LOOK_PROMPT).toBe(
      "为一个助手选一个标志物。它只在给这个助手画头像时用：以后不管把它画成什么角色、什么画风，都带着同一个标志物，让人认得出是它。\n助手叫「{name}」，职责：{duty}。{有详细职责时：详细职责：{dutyLong}}\n选一个让人一眼联想到这份职责的小物件：一件单独的、常见的实物，形状简单，缩得很小也认得出。\n标志物代表的是整份职责。详细职责里常会列出好几项具体的事（某个读数、某个步骤、某件工具），其中任何一项都只是一部分，别人看到它联想不到这个助手。先想这个助手照看的是什么、替人做成的是什么，再从这样东西本身或它最典型的产出里选。\n输出一行，只输出这一行：标志物的中文名，2 到 6 个字。",
    );
    expect(lookPrompt({ name: "园艺", duty: "阳台种菜" })).toBe(
      "为一个助手选一个标志物。它只在给这个助手画头像时用：以后不管把它画成什么角色、什么画风，都带着同一个标志物，让人认得出是它。\n助手叫「园艺」，职责：阳台种菜。\n选一个让人一眼联想到这份职责的小物件：一件单独的、常见的实物，形状简单，缩得很小也认得出。\n标志物代表的是整份职责。详细职责里常会列出好几项具体的事（某个读数、某个步骤、某件工具），其中任何一项都只是一部分，别人看到它联想不到这个助手。先想这个助手照看的是什么、替人做成的是什么，再从这样东西本身或它最典型的产出里选。\n输出一行，只输出这一行：标志物的中文名，2 到 6 个字。",
    );
  });

  it("有详细职责时带上，前后空白去掉；主助手也照同一段拼（只是不会调它）", () => {
    const prompt = lookPrompt({ name: "园艺", duty: "阳台种菜", dutyLong: " 阳台种菜和花草养护，按季节提醒。 " });
    expect(prompt).toContain("助手叫「园艺」，职责：阳台种菜。详细职责：阳台种菜和花草养护，按季节提醒。\n");
    expect(prompt).not.toContain("{");
    expect(lookPrompt({ name: "Hob", duty: "主助手", dutyLong: "  " })).toContain("职责：主助手。\n");
  });
});

describe("解析模型选的标志物", () => {
  it("取第一个非空行，去掉「标志物：」「第一行：」这类前缀和首尾的引号、标点", () => {
    expect(parseLookAnswer("小铲子")).toEqual({ ok: true, emblem: "小铲子" });
    expect(parseLookAnswer("\n\n小铲子\n")).toEqual({ ok: true, emblem: "小铲子" });
    expect(parseLookAnswer("标志物：「小铲子」。")).toEqual({ ok: true, emblem: "小铲子" });
    expect(parseLookAnswer("第一行：小铲子。")).toEqual({ ok: true, emblem: "小铲子" });
    expect(parseLookAnswer("1. 小铲子")).toEqual({ ok: true, emblem: "小铲子" });
    expect(parseLookAnswer("**小铲子**")).toEqual({ ok: true, emblem: "小铲子" });
    // 名字后面加的说明不要
    expect(parseLookAnswer("小铲子（花盆里那种小号的）")).toEqual({ ok: true, emblem: "小铲子" });
    // 第一行就是答案，后面再说什么不看
    expect(parseLookAnswer("小铲子\n希望有帮助！")).toEqual({ ok: true, emblem: "小铲子" });
  });

  it("超过 6 个字截断，不算失败", () => {
    expect(parseLookAnswer("一二三四五六七八九十")).toEqual({ ok: true, emblem: "一二三四五六" });
  });

  it("空的算失败，原因说清缺的是标志物并带上回答", () => {
    for (const empty of ["", "   ", "\n\n", "标志物：\n"]) {
      const parsed = parseLookAnswer(empty);
      expect(parsed.ok, empty).toBe(false);
      if (!parsed.ok) expect(parsed.error).toContain("没有给标志物");
    }
    const emptyAnswer = parseLookAnswer("\n\n");
    expect(emptyAnswer.ok).toBe(false);
    if (!emptyAnswer.ok) expect(emptyAnswer.error).toContain("（回答：空）");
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
    const answer = answers.shift()?.(prompt) ?? "小徽章";
    return typeof answer === "string" ? text(answer) : answer;
  }));
  const assistant: Assistant = { id: "look-test", name: "园艺", duty: "阳台种菜", sprite: "leaf", primary: false, pinned: false, hidden: false, notify: false, createdAt: new Date().toISOString() };
  hob.runtime.store.saveAssistant(assistant);
  return { hob, post, patch, events, prompts, answers, assistant };
}

describe("让模型选标志物", () => {
  it("自定义头像上没标志物：用提示词原文选一个，写在这个头像上；再点一次没缺的不调模型", async () => {
    const ctx = await setup();
    try {
      const face = ctx.hob.runtime.faces.create({ name: "园艺手上", createdBy: ctx.assistant.id });
      ctx.hob.runtime.store.saveAssistant({ ...ctx.assistant, sprite: `${face.id}:orange` });
      ctx.answers.push(() => "标志物：小铲子。");
      const response = await ctx.post(`/api/assistants/${ctx.assistant.id}/look`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { assistant: Assistant; written: boolean; error?: string };
      expect(body.error).toBeUndefined();
      expect(body.written).toBe(true);
      // 写的是头像：同一个头像原地改，助手的 sprite 不变
      expect(faceById(face.id)).toMatchObject({ emblem: "小铲子", emblemBy: "model" });
      expect(body.assistant.sprite).toBe(`${face.id}:orange`);
      expect(lookOf(body.assistant)).toEqual({ emblem: "小铲子", emblemSource: "model", color: "orange" });
      // 提示词：原文，名字和职责填进去，没有详细职责那一段留空
      expect(ctx.prompts).toHaveLength(1);
      expect(ctx.prompts[0]).toBe(lookPrompt(ctx.assistant));
      expect(ctx.prompts[0]).toContain("为一个助手选一个标志物。");
      expect(ctx.prompts[0]).toContain("助手叫「园艺」，职责：阳台种菜。\n");
      expect(ctx.prompts[0]).not.toContain("详细职责：");
      // 事件：正在写 → 写完
      expect(ctx.events.filter((e) => e.type === "assistant-look").map((e) => (e as { writing: boolean }).writing)).toEqual([true, false]);
      expect(ctx.hob.runtime.assistantLook.isWriting(ctx.assistant.id)).toBe(false);
      // 有了标志物：不调模型
      const again = (await (await ctx.post(`/api/assistants/${ctx.assistant.id}/look`)).json()) as { written: boolean };
      expect(again.written).toBe(false);
      expect(ctx.prompts).toHaveLength(1);
    } finally {
      ctx.hob.close();
    }
  });

  it("预设头像自带标志物就不调模型；用户改了以后写在新的自定义头像上；「重新写」原地换掉", async () => {
    const ctx = await setup();
    try {
      // 叶子的预设头像自带「小嫩芽」：没有缺的，不调模型
      const nothing = (await (await ctx.post(`/api/assistants/${ctx.assistant.id}/look`)).json()) as { written: boolean };
      expect(nothing.written).toBe(false);
      expect(ctx.prompts).toHaveLength(0);
      // 用户写了标志物：换成一个新的自定义头像，预设不变；有标志物就不调模型
      const saved = (await (await ctx.patch(`/api/assistants/${ctx.assistant.id}`, { look: { emblem: "用户写的锄头" } })).json()) as { assistant: Assistant };
      const parsed = parseSprite(saved.assistant.sprite)!;
      expect(faceById(parsed.face)).toMatchObject({ emblem: "用户写的锄头", emblemBy: "user", flame: "leaf", preset: false });
      expect(faceById("leaf")!.emblem).toBe("小嫩芽");
      expect(((await (await ctx.post(`/api/assistants/${ctx.assistant.id}/look`)).json()) as { written: boolean }).written).toBe(false);
      expect(ctx.prompts).toHaveLength(0);
      // 「重新写」换掉它：就在这个自定义头像上改
      ctx.answers.push(() => "小铲子");
      const rewritten = (await (await ctx.post(`/api/assistants/${ctx.assistant.id}/look`, { rewrite: true })).json()) as { assistant: Assistant; written: boolean };
      expect(rewritten.written).toBe(true);
      expect(faceById(parsed.face)).toMatchObject({ emblem: "小铲子", emblemBy: "model" });
      expect(ctx.prompts).toHaveLength(1);
      expect(ctx.prompts[0]).toBe(lookPrompt(ctx.assistant));
    } finally {
      ctx.hob.close();
    }
  });

  it("主助手没有标志物：不调模型，返回没写", async () => {
    const ctx = await setup();
    try {
      const response = await ctx.post("/api/assistants/hob/look");
      expect(response.status).toBe(200);
      const body = (await response.json()) as { assistant: Assistant; written: boolean };
      expect(body.written).toBe(false);
      expect(ctx.prompts).toHaveLength(0);
      expect(ctx.hob.runtime.store.assistant("hob")!.faceError).toBeUndefined();
      // 即使带上 rewrite 也不调
      const rewrite = (await (await ctx.post("/api/assistants/hob/look", { rewrite: true })).json()) as { written: boolean };
      expect(rewrite.written).toBe(false);
      expect(ctx.prompts).toHaveLength(0);
    } finally {
      ctx.hob.close();
    }
  });

  it("模型写得不对或出错：头像和已写的标志物不动，原因记在 faceError，接口照实返回；写成功才清掉原因", async () => {
    const ctx = await setup();
    try {
      const face = ctx.hob.runtime.faces.create({ name: "原来写的", emblem: "原来写的", emblemBy: "model", createdBy: ctx.assistant.id });
      ctx.hob.runtime.store.saveAssistant({ ...ctx.assistant, sprite: `${face.id}:orange` });
      ctx.answers.push(() => "   \n");
      const first = (await (await ctx.post(`/api/assistants/${ctx.assistant.id}/look`, { rewrite: true })).json()) as { assistant: Assistant; written: boolean; error?: string };
      expect(first.written).toBe(false);
      expect(first.error).toContain("没有给标志物");
      expect(first.assistant.faceError).toBe(first.error);
      expect(faceById(face.id)!.emblem).toBe("原来写的");
      // 模型请求出错
      ctx.answers.push(() => fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider down" }));
      const second = (await (await ctx.post(`/api/assistants/${ctx.assistant.id}/look`, { rewrite: true })).json()) as { assistant: Assistant; error?: string };
      expect(second.error).toContain("写头像特征失败");
      expect(second.error).toContain("provider down");
      expect(faceById(face.id)!.emblem).toBe("原来写的");
      // 再写成功：原因清掉
      ctx.answers.push(() => "小台灯");
      const third = (await (await ctx.post(`/api/assistants/${ctx.assistant.id}/look`, { rewrite: true })).json()) as { assistant: Assistant; error?: string };
      expect(third.error).toBeUndefined();
      expect(third.assistant.faceError).toBeUndefined();
      expect(faceById(face.id)).toMatchObject({ emblem: "小台灯", emblemBy: "model" });
      expect(ctx.hob.runtime.assistantLook.isWriting(ctx.assistant.id)).toBe(false);
    } finally {
      ctx.hob.close();
    }
  });

  it("正在写时再点：409 说清在写", async () => {
    const ctx = await setup({ tokensPerSecond: 4 });
    try {
      ctx.hob.runtime.store.saveAssistant({ ...ctx.assistant, sprite: ctx.hob.runtime.faces.create({ name: "空手", createdBy: ctx.assistant.id }).id });
      ctx.answers.push(() => "一个很长很长很长很长的标志物名字，让模型慢慢说，写得够慢才看得见正在写的状态");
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
      ctx.hob.runtime.store.saveAssistant({ ...ctx.assistant, sprite: ctx.hob.runtime.faces.create({ name: "空手", createdBy: ctx.assistant.id }).id });
      const settings = ctx.hob.runtime.settings;
      settings.patch(settings.get().revision, { models: { roster: [] } });
      const response = await ctx.post(`/api/assistants/${ctx.assistant.id}/look`);
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toContain("尚未配置模型");
      expect(ctx.hob.runtime.store.assistant(ctx.assistant.id)!.faceError).toBeUndefined();
      await ctx.hob.runtime.assistantLook.writeInBackground(ctx.assistant.id);
      expect(ctx.hob.runtime.store.assistant(ctx.assistant.id)!.faceError).toBeUndefined();
      expect(ctx.prompts).toHaveLength(0);
      expect((await ctx.post("/api/assistants/nope/look")).status).toBe(404);
    } finally {
      ctx.hob.close();
    }
  });
});

describe("新建助手以后后台选一次", () => {
  function draft(name: string, sprite: string) {
    return {
      id: `d-${name}`, assistantId: "hob", status: "pending" as const, name, sprite, duty: `${name}的职责`, dutyLong: `${name}的详细职责`,
      routines: [], routinesText: "", askFirst: [], createdAt: new Date().toISOString(),
    };
  }

  it("不挡建助手：助手先建好，写完的标志物补在头像上；提示词带着详细职责", async () => {
    const ctx = await setup({ assistantLook: true });
    try {
      const face = ctx.hob.runtime.faces.create({ name: "维修手上", createdBy: "hob" });
      const value = draft("维修", `${face.id}:slate`);
      ctx.hob.runtime.store.saveDraft(value);
      ctx.answers.push(() => "小扳手");
      const created = await createFromDraft(ctx.hob.runtime, value.id);
      expect(created.status).toBe(200);
      const id = (created.body as { assistant: { id: string } }).assistant.id;
      expect(ctx.hob.runtime.store.assistant(id)).toMatchObject({ name: "维修" });
      await waitFor(() => Boolean(faceById(face.id)!.emblem));
      expect(faceById(face.id)).toMatchObject({ emblem: "小扳手", emblemBy: "model" });
      expect(ctx.hob.runtime.store.assistant(id)!.sprite).toBe(`${face.id}:slate`);
      expect(ctx.prompts[0]).toContain("职责：维修的职责。详细职责：维修的详细职责\n");
      expect(ctx.events.some((e) => e.type === "assistant-look" && e.assistantId === id)).toBe(true);
    } finally {
      ctx.hob.close();
    }
  });

  it("预设头像自带标志物：建好以后不调模型；写失败助手照样建好，原因记下", async () => {
    const ctx = await setup({ assistantLook: true });
    try {
      const fromProp = draft("写作", "page");
      ctx.hob.runtime.store.saveDraft(fromProp);
      const first = await createFromDraft(ctx.hob.runtime, fromProp.id);
      const propId = (first.body as { assistant: { id: string } }).assistant.id;
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(ctx.prompts).toHaveLength(0);
      expect(ctx.hob.runtime.store.assistant(propId)!.faceError).toBeUndefined();
      expect(lookOf(ctx.hob.runtime.store.assistant(propId)!).emblem).toBe("一页纸");
      // 标志物缺、模型写不出来：助手照样建好，原因记下
      const face = ctx.hob.runtime.faces.create({ name: "做饭手上", createdBy: "hob" });
      const custom = draft("做饭", `${face.id}:red`);
      ctx.hob.runtime.store.saveDraft(custom);
      ctx.answers.push(() => "");
      const second = await createFromDraft(ctx.hob.runtime, custom.id);
      const id = (second.body as { assistant: { id: string } }).assistant.id;
      await waitFor(() => Boolean(ctx.hob.runtime.store.assistant(id)!.faceError));
      expect(ctx.hob.runtime.store.assistant(id)!.faceError).toContain("没有给标志物");
      expect(ctx.hob.runtime.store.assistant(id)!.name).toBe("做饭");
    } finally {
      ctx.hob.close();
    }
  });

  it("测试默认关着后台选：建完不调模型", async () => {
    const ctx = await setup();
    try {
      const face = ctx.hob.runtime.faces.create({ name: "园艺手上", createdBy: "hob" });
      const value = draft("园艺", `${face.id}:green`);
      ctx.hob.runtime.store.saveDraft(value);
      await createFromDraft(ctx.hob.runtime, value.id);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(ctx.prompts).toHaveLength(0);
      expect(faceById(face.id)!.emblem).toBeUndefined();
      expect(ctx.hob.runtime.store.assistants().every((a) => !a.faceError)).toBe(true);
    } finally {
      ctx.hob.close();
    }
  });
});

describe("网页改形象定义", () => {
  it("PATCH 整份换：去空白、截断，空字符串算清掉，上一次写失败的原因跟着清掉；改成用户写的；不合法的 400", async () => {
    const ctx = await setup();
    try {
      const id = ctx.assistant.id;
      // 模型在头像上写过的：用户一改就记成用户写的，重新生成时不会重写
      const firstFace = ctx.hob.runtime.faces.create({ name: "旧的", emblem: "旧的", emblemBy: "model", createdBy: id });
      ctx.hob.runtime.store.saveAssistant({ ...ctx.assistant, sprite: `${firstFace.id}:purple`, faceError: "上次写失败" });
      const saved = await ctx.patch(`/api/assistants/${id}`, { look: { emblem: "  小铲子 " } });
      expect(saved.status).toBe(200);
      expect(faceById(firstFace.id)).toMatchObject({ emblem: "小铲子", emblemBy: "user" });
      expect(ctx.hob.runtime.store.assistant(id)!.faceError).toBeUndefined();
      const truncated = await ctx.patch(`/api/assistants/${id}`, { look: { emblem: "一二三四五六七八" } });
      expect(truncated.status).toBe(200);
      expect(faceById(firstFace.id)!.emblem).toBe("一二三四五六");
      // 清掉标志物，来源也跟着没有
      const cleared = await ctx.patch(`/api/assistants/${id}`, { look: { emblem: "   " } });
      expect(cleared.status).toBe(200);
      expect(faceById(firstFace.id)!.emblem).toBeUndefined();
      expect(faceById(firstFace.id)!.emblemBy).toBeUndefined();
      expect((await ctx.patch(`/api/assistants/${id}`, { look: "小铲子" })).status).toBe(400);
      expect((await ctx.patch(`/api/assistants/${id}`, { look: { emblem: 1 } })).status).toBe(400);
      expect((await ctx.patch(`/api/assistants/${id}`, { look: { emblem: "小铲子", emblemBy: "nobody" } })).status).toBe(400);
      // 主助手不存标志物：指向的头像不变
      const primary = await ctx.patch("/api/assistants/hob", { look: { emblem: "小铲子" } });
      expect(primary.status).toBe(200);
      expect((await primary.json()) as { assistant: Assistant }).toMatchObject({ assistant: { primary: true, sprite: "hob" } });
    } finally {
      ctx.hob.close();
    }
  });
});

describe("形象定义不进任何给模型的上下文", () => {
  const settings = { timezone: "Asia/Shanghai", aboutYou: { name: "", language: "", notes: "" }, memory: "off" as const };

  it("自己的提示词、主助手看到的名单、群里的成员说明、任务提示词：写了定义前后一字不差", () => {
    const ctx = makeHob();
    try {
      const store = ctx.runtime.store;
      const group = ctx.runtime.groups.create({ name: "交付小组", purpose: "一起做软件", ownerId: "hob", members: ["hob", "hob"] });
      const ops: Assistant = { ...store.assistant("hob")!, id: "ops", name: "服务器", duty: "机器", primary: false, sprite: "page" };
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
      // 之前就带不上（预设头像自带的标志物也带不上）
      expect(before.join("\n")).not.toContain("一页纸");
      // 改成一个带标志物的自定义头像
      const face = ctx.runtime.faces.create({ name: "小扳手", emblem: "独一无二的小扳手", emblemBy: "model", createdBy: "ops" });
      store.saveAssistant({ ...ops, sprite: `${face.id}:orange`, faceError: "上次写失败的原因" });
      expect(snapshots()).toEqual(before);
      expect(snapshots().join("\n")).not.toContain("小扳手");
      expect(snapshots().join("\n")).not.toContain("写失败的原因");
      // 对照：职责是带进去的，说明拼出来的确实是这些文字
      expect(buildSystemPrompt(store, "hob", settings)).toContain("服务器（ops）：机器");
      expect(buildWorkerPrompt(store, "t-look", settings)).toContain("「服务器」");
    } finally {
      ctx.close();
    }
  });

  it("show_assistant / show_group 的返回里没有定义；建助手、改助手的工具没有这项参数，传了也不改", async () => {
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
      const face = ctx.runtime.faces.create({ name: "小扳手", emblem: "独一无二的小扳手", emblemBy: "model", createdBy: "ops" });
      store.saveAssistant({ ...ops, sprite: `${face.id}:orange` });
      const after = [await said("hob", "show_assistant", { assistantId: "ops" }), await said("hob", "show_assistant"), await said("hob", "show_group", { groupId: group.id }), await said("ops", "show_assistant", { assistantId: "ops" })];
      expect(after).toEqual(before);
      // 工具说明和参数里没有标志物（预设头像自带的物件名也不进说明）
      for (const name of ["create_assistant", "update_assistant", "show_assistant"]) {
        const definition = tool("hob", name).parameters as unknown as { properties: Record<string, unknown> };
        expect(Object.keys(definition.properties), name).not.toContain("look");
        expect(Object.keys(definition.properties), name).not.toContain("emblem");
        expect(tool("hob", name).description, name).not.toMatch(/标志物|一页纸/);
      }
      // 模型给工具传了 look 也不改
      await tool("hob", "update_assistant").execute("call", { assistantId: "ops", look: { emblem: "改掉的" } });
      expect(store.assistant("ops")!.sprite).toBe(`${face.id}:orange`);
      expect(faceById(face.id)!.emblem).toBe("独一无二的小扳手");
    } finally {
      ctx.close();
    }
  });
});
