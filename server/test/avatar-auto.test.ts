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
      hob.faux.setResponses([text("书虫猫头鹰\na brown owl with a tiny book")]);
      const tool = buildAdminTools(hob.runtime, "hob", undefined, { primary: true }).find((item) => item.name === "create_assistant")!;
      const result = await run(tool, { ...NEW_ASSISTANT, sprite: "custom", prop_art: { art: ["................", "......kkkk......", "......khhk......", "......khhk......", "......kkkk......"], pal: { h: "#ffc21a" }, dx: 2 } });
      expect(result.ok).toBe(true);
      expect(result.text).toContain("头像：这套系列里没有合适的角色，已开始生成。");
      const run_ = hob.runtime.avatarGen.view().runs[0]!;
      expect(run_).toMatchObject({ seriesId: "animals-pixel", status: "running", auto: true });
      await waitFor(() => hob.runtime.avatarGen.run(run_.id)!.status !== "running", 20_000);
      const assistant = hob.runtime.store.assistants().find((a) => a.name === NEW_ASSISTANT.name)!;
      expect(hob.runtime.avatarGen.run(run_.id)!.status).toBe("done");
      // 生成好自动换上
      expect(assistant.avatarPicks).toEqual({ "animals-pixel": run_.id });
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
      hob.faux.setResponses([text("蓝雀\na blue sparrow with a tiny calendar")]);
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

  it("默认开关是开的：旧设置文件没有这个字段按开", () => {
    const hob = makeHob();
    try {
      expect(hob.runtime.settings.get().settings.general.avatarAutoGenerate).toBe(true);
    } finally {
      hob.close();
    }
  });
});
