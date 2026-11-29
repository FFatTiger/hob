import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ANIMALS_FLAT_SERIES, ANIMALS_PIXEL_SERIES, getAvatarSeries, isAvatarSeriesId, type AvatarSeries } from "../../shared/avatar-series.ts";
import type { AvatarGenView } from "../../shared/types.ts";
import { designTemplate, parseStyleAnswer, STYLE_PROMPT } from "../src/avatar-design.ts";
import { createApp } from "../src/http.ts";
import { IMAGE_KEY_SECRET } from "../src/image.ts";
import { writeSecret } from "../src/secrets.ts";
import { fakeImageServer, makeHob, text, waitFor, type TestHob } from "./helpers.ts";

async function signIn(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
  return response.headers.get("set-cookie")?.split(";")[0] ?? "";
}

async function setup(files: string[], options: { image?: "off" } = {}) {
  const server = await fakeImageServer(files);
  const hob = makeHob();
  if (options.image !== "off") {
    hob.runtime.settings.setImage(hob.runtime.settings.get().revision, { source: "openai", baseUrl: server.base, model: "test-image" });
    writeSecret(hob.home, IMAGE_KEY_SECRET, "test-key");
  }
  const app = createApp(hob.runtime, { home: hob.home });
  const cookie = await signIn(app);
  const post = (path: string, body?: unknown) => app.request(path, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const get = (path: string) => app.request(path, { headers: { cookie } });
  const view = async () => (await (await get("/api/avatar-gen")).json()) as AvatarGenView;
  const seriesOf = async (id: string) => (await view()).series.find((series) => series.id === id);
  return { hob, app, cookie, post, get, server, view, seriesOf };
}

const STYLE_ANSWER = "小怪兽\n圆滚滚的像素小怪兽，柔和的糖果色，粗描边\nchubby pixel monsters, soft candy colors, thick dark outlines, flat shading, no gradients";

/** 等这套系列里在跑的生成都没了。 */
async function idle(hob: TestHob, seriesId: string): Promise<void> {
  await waitFor(() => hob.runtime.avatarGen.runningCount(seriesId) === 0, 30_000);
}

describe("写画风的三行解析", () => {
  it("三行各取所需：短的中文是类别、长的中文是画风、英文是出图用的画风；标签、引号、序号不影响", () => {
    expect(parseStyleAnswer(STYLE_ANSWER)).toEqual({ ok: true, subjectClass: "小怪兽", style: "圆滚滚的像素小怪兽，柔和的糖果色，粗描边", styleEn: "chubby pixel monsters, soft candy colors, thick dark outlines, flat shading, no gradients" });
    expect(parseStyleAnswer("第一行：动物。\n第二行：扁平矢量风，大色块。\n第三行：Flat vector, bold shapes.")).toEqual({ ok: true, subjectClass: "动物", style: "扁平矢量风，大色块", styleEn: "Flat vector, bold shapes" });
    expect(parseStyleAnswer("「机器人」\n“圆脸机器人，金属质感”。\n*Round-faced robots, brushed metal*\n\n希望有帮助！")).toEqual({ ok: true, subjectClass: "机器人", style: "圆脸机器人，金属质感", styleEn: "Round-faced robots, brushed metal" });
  });
  it("缺了算失败并说清原因：没有中文、没有英文、空回答；只有一行中文时类别留空；英文超长截到 40 个词", () => {
    expect(parseStyleAnswer("chubby monsters, candy colors")).toMatchObject({ ok: false });
    expect(parseStyleAnswer("小怪兽\n圆滚滚的小怪兽")).toMatchObject({ ok: false });
    expect(parseStyleAnswer("")).toMatchObject({ ok: false });
    expect(parseStyleAnswer("   ")).toMatchObject({ ok: false });
    expect(parseStyleAnswer("圆滚滚的小怪兽，糖果色\nround monsters, candy colors")).toEqual({ ok: true, subjectClass: "", style: "圆滚滚的小怪兽，糖果色", styleEn: "round monsters, candy colors" });
    const long = parseStyleAnswer(`小怪兽\n圆滚滚\n${Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ")}`);
    expect(long.ok && long.styleEn.split(" ").length).toBe(40);
    expect(parseStyleAnswer("小怪兽\n圆滚滚")).toMatchObject({ ok: false, error: expect.stringContaining("没有英文") });
    expect(parseStyleAnswer("round monsters")).toMatchObject({ ok: false, error: expect.stringContaining("没有中文") });
  });
});

describe("拼生成模板", () => {
  it("像素模板保留骨架里的固定要求（32×32 网格、2×2 眼睛、眼睛四周留 3 格、描边、颜色上限、品红背景、不要文字），只换了画风那一句", () => {
    const template = designTemplate("pixel", "chubby pixel monsters, candy colors", "小怪兽")!;
    expect(template.background).toBe("#ff00ff");
    expect(template.subjectClass).toBe("小怪兽");
    expect(template.refs).toEqual([]);
    for (const kept of ["32x32 pixel-art head portrait of {subject}", "each exactly a 2x2 pixel block", "at least 3 pixels of plain face color on its left, right and above", "one-pixel very dark brown outline", "at most 7 colors total", "pure magenta #FF00FF", "no text, no border, no shadow, no frame"]) {
      expect(template.prompt).toContain(kept);
    }
    expect(template.prompt).toContain("Style: chubby pixel monsters, candy colors.");
    expect(template.prompt).not.toContain("classic clean pixel art");
    // 骨架本身没被改掉
    expect(ANIMALS_PIXEL_SERIES.generation!.prompt).toContain("classic clean pixel art");
  });
  it("插画模板用 animals-flat 那份骨架，画风换成模型写的；主体类别带在模板上", () => {
    const template = designTemplate("image", "soft watercolor, paper texture", "小怪兽")!;
    expect(template.prompt).toContain("Style: soft watercolor, paper texture, consistent with the reference images.");
    expect(template.prompt).toContain("an illustration of {subject}");
    expect(template.prompt).not.toContain("flat vector-style");
    expect(template.prompt).not.toContain("bold simple shapes");
    expect(template.prompt).toContain("pure magenta #FF00FF");
    expect(template.subjectClass).toBe("小怪兽");
    expect(template.prompt).not.toBe(ANIMALS_FLAT_SERIES.generation!.prompt);
  });
});

describe("自己设计一整套系列", () => {
  it("填表 → 写画风（提示词照原文，系列名、类型、描述填进去）→ 拼模板 → 先 Hob 后 3 个样图（后面的带 Hob 当参考）→ 给所有助手生成 → 进画廊", async () => {
    const ctx = await setup(["pixel-pass.png", "pixel-pass.png", "pixel-pass.png", "pixel-pass.png", "pixel-pass.png", "pixel-pass.png", "pixel-pass.png", "pixel-pass.png"]);
    const { hob } = ctx;
    const prompts: string[] = [];
    try {
      // 图像生成没配的话先验证错误（下面再配回去）
      hob.runtime.settings.setImage(hob.runtime.settings.get().revision, { source: "off" });
      const off = await ctx.post("/api/avatar-series/design", { name: "小怪兽", kind: "pixel", description: "圆滚滚的小怪兽，柔和的糖果色" });
      expect(off.status).toBe(400);
      expect(((await off.json()) as { error: string }).error).toContain("图像生成");
      const noName = await ctx.post("/api/avatar-series/design", { kind: "pixel", description: "x" });
      expect(noName.status).toBe(400);
      const server = ctx.server;
      hob.runtime.settings.setImage(hob.runtime.settings.get().revision, { source: "openai", baseUrl: server.base, model: "test-image" });

      // 参考图：先走上传接口传一张，再把路径给设计接口
      const uploadDir = join(hob.home, "assistants", "hob", "files", "uploads");
      mkdirSync(uploadDir, { recursive: true });
      writeFileSync(join(uploadDir, "u-ref1.png"), readFileSync(join(import.meta.dirname, "fixtures", "avatar-gen", "pixel-pass.png")));
      const refPath = join(uploadDir, "u-ref1.png");

      const capture = (reply: string) => (context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text(reply); };
      hob.faux.setResponses([capture(STYLE_ANSWER), ...Array.from({ length: 8 }, (_, i) => capture(`monster number ${i} with a tiny badge`))]);
      const started = await ctx.post("/api/avatar-series/design", { name: "小怪兽", kind: "pixel", description: "圆滚滚的小怪兽，柔和的糖果色", refs: [refPath] });
      expect(started.status).toBe(200);
      const afterStart = (await started.json()) as AvatarGenView;
      const series = afterStart.series.find((item) => item.origin?.source === "user")!;
      expect(series.id).toMatch(/^user-[a-z0-9]{6}$/);
      expect(series).toMatchObject({ name: "小怪兽", kind: "pixel", hob: "", characters: [], origin: { source: "user" }, design: { status: "draft", description: "圆滚滚的小怪兽，柔和的糖果色", refs: [`/api/avatars/${series.id}/ref-1.png`], step: "style" } });
      expect((series as unknown as { size: number; ink: string }).size).toBe(ANIMALS_PIXEL_SERIES.size);
      // 参考图拷进了系列目录，页面读得到
      const ref = await ctx.get(`/api/avatars/${series.id}/ref-1.png`);
      expect(ref.status).toBe(200);
      // 写画风的提示词是票里原文，填了系列名、类型、描述，附了参考图那句
      await waitFor(() => prompts.length >= 1, 10_000);
      expect(prompts[0]).toBe(STYLE_PROMPT.replace("{refs}", "，还附了参考图").replace("{name}", "小怪兽").replace("{kind}", "像素头像").replace("{description}", "圆滚滚的小怪兽，柔和的糖果色"));

      // 画风写出来 → 模板拼好 → Hob 的样图开始
      await waitFor(() => Boolean(ctx.hob.runtime.avatarDesign.draft()?.generation), 10_000);
      const styled = (await ctx.seriesOf(series.id))!;
      expect(styled.generation).toMatchObject({ style: "圆滚滚的像素小怪兽，柔和的糖果色，粗描边", subjectClass: "小怪兽", refs: [] });
      expect(styled.generation!.prompt).toContain("chubby pixel monsters, soft candy colors, thick dark outlines, flat shading, no gradients");
      expect(styled.design?.status).toBe("draft");
      expect(styled.design?.step).toBeUndefined();
      expect(styled.design?.error).toBeUndefined();
      // Hob 先出，带用户上传的参考图
      await waitFor(() => ctx.server.requests.length >= 1, 10_000);
      expect(ctx.server.requests[0]!.refs).toBe(1);
      expect(ctx.server.requests[0]!.prompt).toContain("monster number 0");
      // Hob 通过 → 定成主角，后面的样图带 Hob 当参考；另外 3 个助手开始
      await waitFor(() => ctx.server.requests.length >= 2, 20_000);
      expect(ctx.server.requests[1]!.refs).toBe(2);
      const withHob = (await ctx.seriesOf(series.id))!;
      expect(withHob.hob).not.toBe("");
      expect(withHob.generation!.refs).toEqual([withHob.hob]);
      expect(withHob.design!.status).toBe("draft");
      await idle(hob, series.id);
      const sampled = (await ctx.seriesOf(series.id))!;
      // Hob + 3 个样图 = 4 个角色，都记成了各自助手的选择
      expect(sampled.characters.length).toBe(4);
      const hobPick = hob.runtime.store.assistant("hob")!.avatarPicks?.[series.id];
      expect(hobPick).toBe(withHob.hob);
      expect(isAvatarSeriesId(series.id)).toBe(true);
      // 样图阶段的主体提示词里带着主体类别那句
      expect(prompts[1]).toContain("画风：圆滚滚的像素小怪兽，柔和的糖果色，粗描边（这套是小怪兽系列）。");
      // 还没进画廊（draft），但详情页已经认得它
      expect(sampled.design!.status).toBe("draft");

      // 给所有助手生成：剩下的助手都排队，跑完进画廊
      const before = ctx.server.requests.length;
      const rest = hob.runtime.store.assistants().filter((a) => !sampled.characters.some((c) => (c as { owner?: string }).owner === a.id));
      const all = await ctx.post(`/api/avatar-series/design/${series.id}/generate-all`);
      expect(all.status).toBe(200);
      expect(((await all.json()) as AvatarGenView).series.find((item) => item.id === series.id)!.design!.generateAll).toBe(true);
      await waitFor(() => hob.runtime.avatarDesign.draft()?.id !== series.id, 60_000);
      const readyView = await ctx.view();
      expect(readyView.seriesErrors, JSON.stringify(readyView.seriesErrors)).toEqual([]);
      const ready = readyView.series.find((item) => item.id === series.id)!;
      expect(ready.design?.status).toBe("ready");
      expect(ready.design?.generateAll).toBeUndefined();
      expect(ready.characters.length).toBe(rest.length + 4);
      expect(ctx.server.requests.length).toBe(before + rest.length);
      // 每个助手在这个系列里都有了角色
      for (const a of hob.runtime.store.assistants()) {
        expect(typeof hob.runtime.store.assistant(a.id)!.avatarPicks?.[series.id]).toBe("string");
      }
      expect(getAvatarSeries(series.id).characters.length).toBe(rest.length + 4);
      // 详情页能用它
      const settings = hob.runtime.settings;
      expect(settings.patch(settings.get().revision, { general: { avatarSeries: series.id } })?.settings.general.avatarSeries).toBe(series.id);
    } finally {
      await ctx.server.close();
      hob.close();
    }
  });

  it("写画风的模型答得不对：原因记在设计上，重试后接着做； Hob 的样图失败可以重画", async () => {
    const ctx = await setup(["pixel-not-pixel.png", "pixel-not-pixel.png", "pixel-not-pixel.png", "pixel-pass.png", "pixel-pass.png", "pixel-pass.png", "pixel-pass.png"]);
    const { hob } = ctx;
    try {
      hob.faux.setResponses([() => text("round monsters, candy colors"), () => text(STYLE_ANSWER), ...Array.from({ length: 8 }, () => () => text("a round blue monster with a tiny badge"))]);
      const started = (await (await ctx.post("/api/avatar-series/design", { name: "小怪兽", kind: "pixel", description: "圆滚滚的小怪兽" })).json()) as AvatarGenView;
      const id = started.series.find((item) => item.origin?.source === "user")!.id;
      await waitFor(() => Boolean(hob.runtime.avatarDesign.draft()?.design?.error), 10_000);
      const failed = (await ctx.seriesOf(id))!;
      expect(failed.design!.error).toContain("没有中文");
      expect(failed.generation).toBeUndefined();
      // 重试：第二次答对了，接着往下走；Hob 的样图前 3 次都没过：标成失败，角色没有
      const retried = await ctx.post(`/api/avatar-series/design/${id}/style`);
      expect(retried.status).toBe(200);
      await waitFor(() => hob.runtime.avatarGen.view().runs.some((run) => run.seriesId === id && run.assistantId === "hob" && run.status === "failed"), 30_000);
      await idle(hob, id);
      const hobRun = hob.runtime.avatarGen.view().runs.find((run) => run.seriesId === id && run.assistantId === "hob")!;
      expect(hobRun.attempts).toHaveLength(3);
      expect(hob.runtime.avatarSeries.list().find((series) => series.id === id)?.hob).toBe("");
      // 没有主助手的样图时不能给所有助手生成
      const early = await ctx.post(`/api/avatar-series/design/${id}/generate-all`);
      expect(early.status).toBe(400);
      // 重画一次出一个新的 run，通过了就定成主角，接着出另外 3 个样图
      const redrawn = await ctx.post(`/api/avatar-series/design/${id}/redraw`, { assistantId: "hob" });
      expect(redrawn.status).toBe(200);
      await waitFor(() => Boolean(hob.runtime.avatarSeries.list().find((series) => series.id === id)?.hob), 30_000);
      await idle(hob, id);
      const again = hob.runtime.avatarGen.view().runs.filter((run) => run.seriesId === id && run.assistantId === "hob");
      expect(again).toHaveLength(2);
      expect(hob.runtime.avatarSeries.list().find((series) => series.id === id)!.characters.length).toBe(4);
    } finally {
      await ctx.server.close();
      hob.close();
    }
  });

  it("改描述重来：丢掉旧样图（角色、过程、选择），回到写画风；删掉整套系列目录也没了", async () => {
    const ctx = await setup(["pixel-pass.png", "pixel-pass.png", "pixel-pass.png", "pixel-pass.png", "pixel-pass.png"]);
    const { hob } = ctx;
    try {
      hob.faux.setResponses([() => text(STYLE_ANSWER), ...Array.from({ length: 8 }, (_, i) => () => text(`monster number ${i} with a tiny badge`))]);
      const started = (await (await ctx.post("/api/avatar-series/design", { name: "小怪兽", kind: "pixel", description: "圆滚滚的小怪兽" })).json()) as AvatarGenView;
      const id = started.series.find((item) => item.origin?.source === "user")!.id;
      await waitFor(() => Boolean(hob.runtime.avatarSeries.list().find((series) => series.id === id)?.hob), 30_000);
      await idle(hob, id);
      expect(existsSync(join(hob.home, "avatars", id, "runs"))).toBe(true);
      expect(hob.runtime.avatars.list().filter((entry) => entry.seriesId === id).length).toBeGreaterThan(0);
      const restart = await ctx.post(`/api/avatar-series/design/${id}`, { name: "小怪兽", kind: "pixel", description: "换一种：扁扁的小怪兽，荧光色" });
      expect(restart.status).toBe(200);
      const after = (await ctx.seriesOf(id))!;
      expect(after).toMatchObject({ hob: "", characters: [], design: { status: "draft", description: "换一种：扁扁的小怪兽，荧光色", step: "style" } });
      expect(after.generation).toBeUndefined();
      expect(hob.runtime.avatars.list().filter((entry) => entry.seriesId === id)).toEqual([]);
      expect(existsSync(join(hob.home, "avatars", id, "runs"))).toBe(false);
      expect(hob.runtime.store.assistant("hob")!.avatarPicks?.[id]).toBeUndefined();
      await idle(hob, id);
      // 删掉整套
      const removed = await ctx.app.request(`/api/avatar-series/${id}`, { method: "DELETE", headers: { cookie: ctx.cookie } });
      expect(removed.status).toBe(200);
      expect(existsSync(join(hob.home, "avatars", id))).toBe(false);
      expect(isAvatarSeriesId(id)).toBe(false);
    } finally {
      await ctx.server.close();
      hob.close();
    }
  });

  it("重启后：设计中的系列按磁盘状态接着走（写画风被中断的说清；给所有助手生成排完的进画廊）", async () => {
    const ctx = await setup([]);
    const { hob } = ctx;
    try {
      const id = "user-recov1";
      const base = { ...ANIMALS_PIXEL_SERIES, id, name: "接上的", origin: { source: "user" }, generation: { ...ANIMALS_PIXEL_SERIES.generation!, refs: ["lion"] } } as unknown as AvatarSeries;
      mkdirSync(join(hob.home, "avatars", id), { recursive: true });
      writeFileSync(join(hob.home, "avatars", id, "series.json"), JSON.stringify({ ...base, hob: "lion", characters: [ANIMALS_PIXEL_SERIES.characters[0]], design: { status: "draft", description: "x", refs: [], createdAt: "", generateAll: true } }));
      hob.runtime.avatarSeries.refresh();
      hob.runtime.avatarDesign.recover();
      expect(hob.runtime.avatarSeries.list().find((series) => series.id === id)?.design?.status).toBe("ready");
      // 写画风中途中断
      const id2 = "user-recov2";
      mkdirSync(join(hob.home, "avatars", id2), { recursive: true });
      writeFileSync(join(hob.home, "avatars", id2, "series.json"), JSON.stringify({ ...base, id: id2, name: "中断的", hob: "", characters: [], design: { status: "draft", description: "x", refs: [], createdAt: "", step: "style" } }));
      hob.runtime.avatarSeries.refresh();
      hob.runtime.avatarDesign.recover();
      const interrupted = hob.runtime.avatarSeries.list().find((series) => series.id === id2);
      expect(interrupted?.design?.status).toBe("draft");
      expect(interrupted?.design?.step).toBeUndefined();
      expect(interrupted?.design?.error).toContain("重启");
    } finally {
      await ctx.server.close();
      hob.close();
    }
  });
});
