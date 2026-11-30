import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { characterForFace, getAvatarSeries } from "../../shared/avatar-series.ts";
import { faceById } from "../../shared/faces.ts";
import { parseSprite } from "../../shared/sprites.ts";
import type { AssistantSummary } from "../../shared/types.ts";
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

const customArt = { art: ["................", "......kkkk......", "......khhk......", "......khhk......", "......kkkk......"], pal: { h: "#ffc21a" }, dx: 2 };
/** 通过工具建一个助手（create_assistant 的参数照模型会填的样子）。 */
const NEW_ASSISTANT = { name: "读书搭子", duty: "读书和笔记", dutyLong: "整理读书笔记，推荐书。", sprite: "page" };

describe("新建助手时头像有没有图", () => {
  it("这一套里已经有这个头像的图：不出头像那一句，不开生成", async () => {
    const hob = makeHob();
    try {
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, { general: { avatarSeries: "animals-pixel" } });
      const tool = buildAdminTools(hob.runtime, "hob", undefined, { primary: true }).find((item) => item.name === "create_assistant")!;
      const result = await run(tool, NEW_ASSISTANT);
      expect(result.ok).toBe(true);
      expect(result.text).not.toContain("头像：");
      expect(hob.runtime.avatarGen.view().runs).toEqual([]);
      const assistant = hob.runtime.store.assistants().find((a) => a.name === NEW_ASSISTANT.name)!;
      expect(parseSprite(assistant.sprite)?.face).toBe("page");
      expect(characterForFace(getAvatarSeries("animals-pixel"), "page")?.id).toBe("cat");
    } finally {
      hob.close();
    }
  });

  it("缺图、开关开着但图像生成没配：说清先显示火苗里的样子，为什么没画", async () => {
    const hob = makeHob();
    try {
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, { general: { avatarSeries: "animals-pixel" } });
      const tool = buildAdminTools(hob.runtime, "hob", undefined, { primary: true }).find((item) => item.name === "create_assistant")!;
      const result = await run(tool, { ...NEW_ASSISTANT, sprite: "custom", prop_art: customArt });
      expect(result.ok).toBe(true);
      expect(result.text).toContain("头像：当前这一套里还没有这个头像的图，先显示火苗里的样子；");
      expect(result.text).toContain("图像生成还没配置");
      expect(hob.runtime.avatarGen.view().runs).toEqual([]);
      const assistant = hob.runtime.store.assistants().find((a) => a.name === NEW_ASSISTANT.name)!;
      const face = parseSprite(assistant.sprite)?.face;
      expect(faceById(face)).toMatchObject({ preset: false, createdBy: "hob" });
      expect(characterForFace(getAvatarSeries("animals-pixel"), face)).toBeUndefined();
    } finally {
      hob.close();
    }
  });

  it("开关关着：不画，返回里说清是设置里关着", async () => {
    const hob = makeHob();
    try {
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, { general: { avatarSeries: "animals-pixel", avatarAutoGenerate: false } });
      const tool = buildAdminTools(hob.runtime, "hob", undefined, { primary: true }).find((item) => item.name === "create_assistant")!;
      const result = await run(tool, { ...NEW_ASSISTANT, sprite: "custom", prop_art: customArt });
      expect(result.ok).toBe(true);
      expect(result.text).toContain("设置里关着「缺头像时自动生成」");
      expect(hob.runtime.avatarGen.view().runs).toEqual([]);
    } finally {
      hob.close();
    }
  });

  it("火苗系列：每个头像都有图，工具返回里没有头像那一句", async () => {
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

  it("界面上点草稿卡的「创建」也走同一处：接口返回里带着缺图那一句", async () => {
    const hob = makeHob();
    const app = createApp(hob.runtime, { home: hob.home });
    try {
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, { general: { avatarSeries: "animals-pixel" } });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
      const { newId } = await import("../src/ids.ts");
      const face = hob.runtime.faces.create({ name: "日程和提醒", flame: customArt, createdBy: "hob" });
      const draft = { id: newId("d-"), assistantId: "hob", status: "pending", name: "界面建的", duty: "日程和提醒", sprite: `${face.id}:orange`, dutyLong: "管日程", routines: [], routinesText: "", askFirst: [], createdAt: new Date().toISOString() };
      hob.runtime.store.saveDraft(draft as never);
      const created = await app.request(`/api/drafts/${draft.id}/create`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: "{}" });
      expect(created.status).toBe(200);
      const body = (await created.json()) as { assistant: AssistantSummary; avatar: { kind: string; reason?: string } };
      expect(body.avatar).toMatchObject({ kind: "missing" });
      expect(body.avatar.reason).toContain("图像生成还没配置");
      expect(hob.runtime.avatarGen.view().runs).toEqual([]);
    } finally {
      hob.close();
    }
  });

  it("新流程做的系列（有选角表、定了基准）：缺图时给这个头像单独选角，再带着基准画一张", async () => {
    const server = await fakeImageServer(["image-flat-raw.png"]);
    const hob = makeHob();
    try {
      imageOn(hob, server.base);
      const id = "user-cast002";
      const dir = join(hob.home, "avatars", id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "gen-auto001.webp"), Buffer.from("RIFF-webp-auto"));
      writeFileSync(join(dir, "gen-auto001.json"), JSON.stringify({ id: "gen-auto001", seriesId: id, face: "hob", createdAt: "", subject: "a rounded tin robot captain", character: { id: "gen-auto001", name: "铁皮队长", keywords: [], face: "hob", src: `/api/avatars/${id}/gen-auto001.webp` } }));
      writeFileSync(join(dir, "series.json"), JSON.stringify({
        id, name: "旧收音机", kind: "image", style: "flat", hob: "gen-auto001", supportsProps: false, origin: { source: "user" }, characters: [],
        design: { status: "ready", description: "一群住在旧收音机里的小机器人", refs: [], style: "flat", styleText: "Flat vector-style illustration.", roles: [{ face: "hob", name: "铁皮队长", subject: "a rounded tin robot captain", action: "standing straight", emblem: false }], base: "gen-auto001", createdAt: "" },
        background: "#ff00ff",
        castDesign: { world: "一群住在旧收音机里的小机器人", style: "Flat vector-style illustration.", base: "gen-auto001", emblem: true },
      }));
      hob.runtime.avatars.load();
      hob.runtime.avatarSeries.refresh();
      expect(hob.runtime.avatarSeries.errorsList()).toEqual([]);
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, { general: { avatarSeries: id } });
      // 第一个回答是给新头像写标志物，第二个是选角
      hob.faux.setResponses([text("小日历"), text("1|天线小哨兵|a small robot with a dish antenna|holding a tiny calendar")]);
      const tool = buildAdminTools(hob.runtime, "hob", undefined, { primary: true }).find((item) => item.name === "create_assistant")!;
      const result = await run(tool, { ...NEW_ASSISTANT, name: "排日程的", sprite: "custom", prop_art: customArt });
      expect(result.ok).toBe(true);
      expect(result.text).toContain("头像：当前这一套里还没有这个头像的图，已开始生成。");
      const assistant = hob.runtime.store.assistants().find((entry) => entry.name === "排日程的")!;
      const face = parseSprite(assistant.sprite)?.face!;
      await waitFor(() => hob.runtime.avatarGen.view().runs.some((entry) => entry.seriesId === id && entry.face === face), 20_000);
      const created = hob.runtime.avatarGen.view().runs.find((entry) => entry.seriesId === id && entry.face === face)!;
      expect(created.role).toMatchObject({ face, name: "天线小哨兵" });
      await waitFor(() => hob.runtime.avatarGen.run(created.id)!.status === "done", 20_000);
      expect(server.requests[0]!.refs).toBe(1);
      expect(characterForFace(getAvatarSeries(id), face)?.id).toBe(created.id);
    } finally {
      await server.close();
      hob.close();
    }
  });

  it("挑头像面板最后一格「＋」：新建一个自定义头像、指过去、开始画；没配图像生成就拒", async () => {
    const server = await fakeImageServer(["pixel-pass.png"]);
    const hob = makeHob();
    try {
      hob.runtime.assistantLook.autoWrite = false;
      imageOn(hob, server.base);
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, { general: { avatarSeries: "animals-pixel" } });
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const session = login.headers.get("set-cookie")?.split(";")[0] ?? "";
      const assistant = hob.runtime.store.assistants().find((entry) => !entry.primary)!;
      hob.faux.setResponses([text("小旗子"), text("1|举旗小卫士|a small robot holding a flag|holding a huge flag")]);
      const created = await app.request("/api/faces", { method: "POST", headers: { cookie: session, "content-type": "application/json" }, body: JSON.stringify({ assistantId: assistant.id }) });
      expect(created.status).toBe(200);
      const body = (await created.json()) as { faces: { id: string }[]; assistant: { sprite: string }; error?: string };
      expect(body.error).toBeUndefined();
      const face = parseSprite(body.assistant.sprite)!.face;
      expect(faceById(face)).toMatchObject({ preset: false, createdBy: assistant.id, name: `${assistant.name}的头像` });
      expect(body.faces.some((entry) => entry.id === face)).toBe(true);
      await waitFor(() => hob.runtime.avatarGen.view().runs.some((entry) => entry.seriesId === "animals-pixel" && entry.face === face), 20_000);
      await waitFor(() => hob.runtime.avatarGen.runningCount("animals-pixel") === 0, 20_000);
      expect(hob.runtime.avatarGen.view().runs.find((entry) => entry.face === face)?.status).toBe("done");

      // 图像生成没配：拒，不建头像
      hob.runtime.settings.setImage(hob.runtime.settings.get().revision, { source: "off" });
      const before = hob.runtime.faces.list().length;
      const refused = await app.request("/api/faces", { method: "POST", headers: { cookie: session, "content-type": "application/json" }, body: JSON.stringify({ assistantId: assistant.id }) });
      expect(refused.status).toBe(400);
      expect(hob.runtime.faces.list().length).toBe(before);
    } finally {
      await server.close();
      hob.close();
    }
  }, 60_000);

  it("默认开关是开的：旧设置文件没有这个字段按开", () => {
    const hob = makeHob();
    try {
      expect(hob.runtime.settings.get().settings.general.avatarAutoGenerate).toBe(true);
    } finally {
      hob.close();
    }
  });
});
