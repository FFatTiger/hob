import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AssistantSummary } from "../../shared/types.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { buildAdminTools } from "../src/admin-tools.ts";
import { createApp } from "../src/http.ts";
import { IMAGE_KEY_SECRET } from "../src/image.ts";
import { writeSecret } from "../src/secrets.ts";
import { fakeImageServer, makeHob, text, waitFor, type TestHob } from "./helpers.ts";

interface ToolResult { content: { type: string; text: string }[]; isError?: boolean; terminate?: boolean }

async function run(tool: { execute: (id: string, params: unknown) => Promise<ToolResult> }, args: unknown): Promise<ToolResult & { ok: boolean; text: string }> {
  const result = await tool.execute("call", args);
  return { ...result, ok: !result.isError, text: result.content.map((block) => block.text).join("\n") };
}

function imageOn(hob: TestHob, baseUrl: string): void {
  hob.runtime.settings.setImage(hob.runtime.settings.get().revision, { source: "openai", baseUrl, model: "test-image" });
  writeSecret(hob.home, IMAGE_KEY_SECRET, "test-key");
}

/** 通过工具建一个助手（create_assistant 的参数照模型会填的样子）。 */
const NEW_ASSISTANT = { name: "读书搭子", duty: "读书和笔记", dutyLong: "整理读书笔记，推荐书。", sprite: "page" };

describe("新建助手自动配头像", () => {
  it("能映射上：按职责配一个角色，工具返回里加一句事实，不开生成", async () => {
    const hob = makeHob();
    try {
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, { general: { avatarSeries: "animals-pixel" } });
      const tool = buildAdminTools(hob.runtime, "hob", undefined, { primary: true }).find((item) => item.name === "create_assistant")!;
      const result = await run(tool, NEW_ASSISTANT);
      expect(result.ok).toBe(true);
      expect(result.text).toMatch(/头像：按职责配了「.+」。，?$/);
      expect(hob.runtime.avatarGen.view().runs).toEqual([]);
    } finally {
      hob.close();
    }
  });

  it("挑不到（原来是自画头像）：开关开着、图像生成配了 → 自动排一次生成，生成好自动换上", async () => {
    const server = await fakeImageServer(["pixel-pass.png"]);
    const hob = makeHob();
    try {
      imageOn(hob, server.base);
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, { general: { avatarSeries: "animals-pixel" } });
      // 动物这几套也走新流程：先给这个助手写一个标志物（自画道具推不出来），再选角，然后带着基准的狮子画
      hob.faux.setResponses([text("小书签"), text("1|书虫猫头鹰|a brown owl with a tiny book|holding a tiny book")]);
      const tool = buildAdminTools(hob.runtime, "hob", undefined, { primary: true }).find((item) => item.name === "create_assistant")!;
      const result = await run(tool, { ...NEW_ASSISTANT, sprite: "custom", prop_art: { art: ["................", "......kkkk......", "......khhk......", "......khhk......", "......kkkk......"], pal: { h: "#ffc21a" }, dx: 2 } });
      expect(result.ok).toBe(true);
      expect(result.text).toContain("头像：这套系列里没有合适的角色，已开始生成。");
      const assistant = hob.runtime.store.assistants().find((a) => a.name === NEW_ASSISTANT.name)!;
      await waitFor(() => hob.runtime.avatarGen.view().runs.some((run) => run.seriesId === "animals-pixel" && run.assistantId === assistant.id), 20_000);
      const run_ = hob.runtime.avatarGen.view().runs.find((run) => run.seriesId === "animals-pixel" && run.assistantId === assistant.id)!;
      expect(run_).toMatchObject({ seriesId: "animals-pixel", status: "running", auto: true });
      await waitFor(() => hob.runtime.avatarGen.run(run_.id)!.status !== "running", 20_000);
      expect(hob.runtime.avatarGen.run(run_.id)!.status).toBe("done");
      // 生成好自动换上
      expect(hob.runtime.store.assistant(assistant.id)!.avatarPicks).toEqual({ "animals-pixel": run_.id });
    } finally {
      await server.close();
      hob.close();
    }
  });

  it("开关关着：不生成，原因说清去哪里开；图像生成没配：不生成，原因说清去哪里配置", async () => {
    const server = await fakeImageServer([]);
    const hob = makeHob();
    try {
      imageOn(hob, server.base);
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, { general: { avatarSeries: "animals-pixel", avatarAutoGenerate: false } });
      const tool = buildAdminTools(hob.runtime, "hob", undefined, { primary: true }).find((item) => item.name === "create_assistant")!;
      const off = await run(tool, { ...NEW_ASSISTANT, name: "关着的", sprite: "custom", prop_art: { art: ["................", "......kkkk......", "......khhk......", "......khhk......", "......kkkk......"], pal: { h: "#ffc21a" }, dx: 2 } });
      expect(off.text).toContain("头像：这套系列里没有合适的角色；设置里关着「新助手挑不到角色时自动生成头像」。");
      expect(hob.runtime.avatarGen.view().runs).toEqual([]);
      // 开关打开但图像生成没配
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, { general: { avatarAutoGenerate: true, avatarSeries: "animals-pixel" } });
      hob.runtime.settings.setImage(hob.runtime.settings.get().revision, { source: "off" });
      const noImage = await run(tool, { ...NEW_ASSISTANT, name: "没配图", sprite: "custom", prop_art: { art: ["................", "......kkkk......", "......khhk......", "......khhk......", "......kkkk......"], pal: { h: "#ffc21a" }, dx: 2 } });
      expect(noImage.text).toContain("头像：这套系列里没有合适的角色；图像生成还没配置，去 设置 → 图像生成 配置。");
      expect(hob.runtime.avatarGen.view().runs).toEqual([]);
      // 详情页照旧标「映射不上」：助手没有选择
      expect(hob.runtime.store.assistants().find((a) => a.name === "没配图")!.avatarPicks).toBeUndefined();
    } finally {
      await server.close();
      hob.close();
    }
  });

  it("火苗系列：不配头像，工具返回里没有头像那一句", async () => {
    const hob = makeHob();
    try {
      const tool = buildAdminTools(hob.runtime, "hob", undefined, { primary: true }).find((item) => item.name === "create_assistant")!;
      const result = await run(tool, NEW_ASSISTANT);
      expect(result.ok).toBe(true);
      expect(result.text).not.toContain("头像：");
      expect(hob.runtime.avatarGen.view().runs).toEqual([]);
    } finally {
      hob.close();
    }
  });

  it("界面上点草稿卡的「创建」也走同一处：接口返回里带头像那一句，映射不上时开始生成", async () => {
    const server = await fakeImageServer(["pixel-pass.png"]);
    const hob = makeHob();
    const app = createApp(hob.runtime, { home: hob.home });
    try {
      imageOn(hob, server.base);
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, { general: { avatarSeries: "animals-pixel" } });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
      // 界面上新建 = 主助手存了草稿（这里直接写一个草稿，像 create_assistant 存的那样）
      const { newId } = await import("../src/ids.ts");
      const draft = { id: newId("d-"), assistantId: "hob", status: "pending", name: "界面建的", duty: "日程和提醒", sprite: "custom", prop: { art: ["................", "......kkkk......", "......khhk......", "......khhk......", "......kkkk......"], pal: { h: "#ffc21a" }, dx: 2 }, dutyLong: "管日程", routines: [], routinesText: "", askFirst: [], createdAt: new Date().toISOString() };
      hob.runtime.store.saveDraft(draft as never);
      hob.faux.setResponses([text("小日历"), text("1|蓝雀|a blue sparrow with a tiny calendar|holding a tiny calendar")]);
      const created = await app.request(`/api/drafts/${draft.id}/create`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: "{}" });
      expect(created.status).toBe(200);
      const body = (await created.json()) as { assistant: AssistantSummary; avatar: { kind: string } };
      expect(body.avatar.kind).toBe("generating");
      await waitFor(() => hob.runtime.store.assistant(body.assistant.id)!.avatarPicks?.["animals-pixel"], 20_000);
      expect(existsSync(join(hob.home, "avatars", "animals-pixel", `${hob.runtime.store.assistant(body.assistant.id)!.avatarPicks!["animals-pixel"]}.json`))).toBe(true);
    } finally {
      await server.close();
      hob.close();
    }
  });

  it("新流程做的系列（有选角表、定了基准）：新助手先单独选角，再带着基准画一张", async () => {
    const server = await fakeImageServer(["image-flat-raw.png"]);
    const hob = makeHob();
    try {
      imageOn(hob, server.base);
      // 一套做完了的新流程系列：只有一个已有角色，主助手那张是基准
      const id = "user-cast002";
      const dir = join(hob.home, "avatars", id);
      const { mkdirSync, writeFileSync } = await import("node:fs");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "gen-auto001.webp"), Buffer.from("RIFF-webp-auto"));
      writeFileSync(join(dir, "gen-auto001.json"), JSON.stringify({ id: "gen-auto001", seriesId: id, owner: "hob", createdAt: "", subject: "a rounded tin robot captain", character: { id: "gen-auto001", name: "铁皮队长", keywords: [], src: `/api/avatars/${id}/gen-auto001.webp` } }));
      writeFileSync(join(dir, "series.json"), JSON.stringify({
        id, name: "旧收音机", kind: "image", style: "flat", hob: "gen-auto001", supportsProps: false, origin: { source: "user" }, characters: [],
        design: { status: "ready", description: "一群住在旧收音机里的小机器人", refs: [], style: "flat", styleText: "Flat vector-style illustration.", roles: [{ assistantId: "hob", name: "铁皮队长", subject: "a rounded tin robot captain", action: "standing straight", emblem: false }], base: "gen-auto001", createdAt: "" },
        generation: { style: "扁平", prompt: "A flat illustration of {subject}.", refs: [], background: "#ff00ff" },
      }));
      hob.runtime.avatars.load();
      hob.runtime.avatarSeries.refresh();
      expect(hob.runtime.avatarSeries.errorsList()).toEqual([]);
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, { general: { avatarSeries: id } });
      // 第一个回答是给新助手写标志物（自画道具推不出标志物），第二个是选角
      hob.faux.setResponses([text("小日历"), text("1|天线小哨兵|a small robot with a dish antenna|holding a tiny calendar")]);
      const tool = buildAdminTools(hob.runtime, "hob", undefined, { primary: true }).find((item) => item.name === "create_assistant")!;
      const result = await run(tool, { ...NEW_ASSISTANT, name: "排日程的", sprite: "custom", prop_art: { art: ["................", "......kkkk......", "......khhk......", "......khhk......", "......kkkk......"], pal: { h: "#ffc21a" }, dx: 2 } });
      expect(result.ok).toBe(true);
      expect(result.text).toContain("头像：这套系列里没有合适的角色，已开始生成。");
      const assistant = hob.runtime.store.assistants().find((entry) => entry.name === "排日程的")!;
      await waitFor(() => hob.runtime.avatarGen.view().runs.some((run_) => run_.seriesId === id && run_.assistantId === assistant.id), 20_000);
      const run_ = hob.runtime.avatarGen.view().runs.find((entry) => entry.seriesId === id && entry.assistantId === assistant.id)!;
      expect(run_.role).toMatchObject({ assistantId: assistant.id, name: "天线小哨兵" });
      await waitFor(() => hob.runtime.avatarGen.run(run_.id)!.status === "done", 20_000);
      expect(hob.runtime.avatarGen.run(run_.id)!.status).toBe("done");
      expect(server.requests[0]!.refs).toBe(1); // 带着基准画
      expect(hob.runtime.store.assistant(assistant.id)!.avatarPicks).toEqual({ [id]: run_.id });
    } finally {
      await server.close();
      hob.close();
    }
  });

  it("默认开关是开的：旧设置文件没有这个字段按开", () => {
    const hob = makeHob();
    try {
      expect(hob.runtime.settings.get().settings.general.avatarAutoGenerate).toBe(true);
    } finally {
      hob.close();
    }
  });
});
