import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { ANIMALS_CAST, castOf } from "../../shared/avatar-cast.ts";
import { getAvatarSeries, isAvatarSeriesId, renderAvatar, resolveSeriesPicks, seriesMappings, validateAvatarSeries, type AvatarSeries } from "../../shared/avatar-series.ts";
import { SPRITE_SIZE } from "../../shared/sprites.ts";
import type { AvatarGenRun, AvatarGenView, PluginView } from "../../shared/types.ts";
import { createApp } from "../src/http.ts";
import { IMAGE_KEY_SECRET } from "../src/image.ts";
import { exportSeriesPlugin } from "../src/avatar-series-plugin.ts";
import { readZip } from "../src/zip.ts";
import { writeSecret } from "../src/secrets.ts";
import { CAST_STYLE_PROMPT, checkDesignInput, parseCastStyleAnswer } from "../src/avatar-design.ts";
import { fakeImageServer, makeHob, text, waitFor, type TestHob } from "./helpers.ts";

async function signIn(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
  return response.headers.get("set-cookie")?.split(";")[0] ?? "";
}

async function setup(files: string[]) {
  const server = await fakeImageServer(files);
  const hob = makeHob();
  hob.runtime.settings.setImage(hob.runtime.settings.get().revision, { source: "openai", baseUrl: server.base, model: "test-image" });
  writeSecret(hob.home, IMAGE_KEY_SECRET, "test-key");
  const app = createApp(hob.runtime, { home: hob.home });
  const cookie = await signIn(app);
  const post = (path: string, body?: unknown) => app.request(path, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const get = (path: string) => app.request(path, { headers: { cookie } });
  const view = async () => (await (await get("/api/avatar-gen")).json()) as AvatarGenView;
  const seriesOf = async (id: string) => (await view()).series.find((series) => series.id === id);
  return { hob, app, post, get, server, view, seriesOf };
}

/** 等这套系列里在跑的生成都没了。 */
async function idle(hob: TestHob, seriesId: string): Promise<void> {
  await waitFor(() => hob.runtime.avatarGen.runningCount(seriesId) === 0, 60_000);
}

const CAST_ANSWER = "水彩绘本风：柔和的水彩晕染、淡淡的铅笔轮廓、纸张纹理\nsoft watercolor washes, faint pencil outlines, paper texture, gentle warm light";
const pass = (n: number) => Array.from({ length: n }, () => "pixel-pass.png");

describe("沿用角色表时写画风的两行解析", () => {
  it("中文一行是画风、英文一行是出图用的画风；标签、序号、引号不影响；英文超长截到 40 个词", () => {
    expect(parseCastStyleAnswer(CAST_ANSWER)).toEqual({ ok: true, style: "水彩绘本风：柔和的水彩晕染、淡淡的铅笔轮廓、纸张纹理", styleEn: "soft watercolor washes, faint pencil outlines, paper texture, gentle warm light" });
    expect(parseCastStyleAnswer("第一行：黏土定格动画风。\n第二行：*Clay stop-motion, fingerprint texture*\n希望有帮助！")).toEqual({ ok: true, style: "黏土定格动画风", styleEn: "Clay stop-motion, fingerprint texture" });
    // 顺序反了也认
    expect(parseCastStyleAnswer("Flat vector, bold shapes\n扁平矢量风")).toEqual({ ok: true, style: "扁平矢量风", styleEn: "Flat vector, bold shapes" });
    const long = parseCastStyleAnswer(`水彩风\n${Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ")}`);
    expect(long.ok && long.styleEn.split(" ").length).toBe(40);
  });
  it("缺了算失败并说清原因：没有中文、没有英文、中文不止一行、空回答", () => {
    expect(parseCastStyleAnswer("soft watercolor, paper texture")).toMatchObject({ ok: false, error: expect.stringContaining("没有中文的画风") });
    expect(parseCastStyleAnswer("水彩绘本风")).toMatchObject({ ok: false, error: expect.stringContaining("没有英文的画风描述") });
    expect(parseCastStyleAnswer("动物\n水彩绘本风\nsoft watercolor")).toMatchObject({ ok: false, error: expect.stringContaining("不止一行") });
    expect(parseCastStyleAnswer("")).toMatchObject({ ok: false });
  });
  it("表单的角色表：animals 认，别的报不存在；null 是新想一类角色", () => {
    expect(checkDesignInput({ name: "x", kind: "pixel", description: "d", cast: "animals" })).toMatchObject({ ok: true, cast: ANIMALS_CAST });
    const none = checkDesignInput({ name: "x", kind: "pixel", description: "d", cast: null });
    expect(none.ok && none.cast).toBeUndefined();
    expect(checkDesignInput({ name: "x", kind: "pixel", description: "d" })).toMatchObject({ ok: true });
    expect(checkDesignInput({ name: "x", kind: "pixel", description: "d", cast: "robots" })).toMatchObject({ ok: false, error: "角色表不存在。" });
  });
});

describe("设计新系列：沿用「动物」", () => {
  it("写画风的提示词带角色表的类别、个数和前 4 个例子；样图先 Hob 后 3 个，主体来自角色表、不调写主体的模型；画完整套以后助手按职责分到角色", async () => {
    const ctx = await setup(pass(20));
    const { hob } = ctx;
    const prompts: string[] = [];
    try {
      hob.faux.setResponses([(context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text(CAST_ANSWER); }]);
      const started = await ctx.post("/api/avatar-series/design", { name: "水彩动物", kind: "pixel", description: "水彩绘本的感觉，柔和一点", cast: "animals" });
      expect(started.status).toBe(200);
      const created = ((await started.json()) as AvatarGenView).series.find((item) => item.origin?.source === "user")!;
      const id = created.id;
      expect(id).toMatch(/^user-[a-z0-9]{6}$/);
      expect(created).toMatchObject({ name: "水彩动物", kind: "pixel", hob: "lion", cast: "animals", characters: [], design: { status: "draft", step: "style" } });

      // 写画风：两行的提示词，带类别「动物」、16 个、前 4 个例子
      await waitFor(() => prompts.length >= 1, 10_000);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toBe(CAST_STYLE_PROMPT.replace("{name}", "水彩动物").replace("{kind}", "像素头像").replace("{description}", "水彩绘本的感觉，柔和一点").replace("{cast}", "动物").replace("{count}", "16").replace("{examples}", "狮子、猫、狗、狐狸").replace("{refs}", ""));
      await waitFor(() => Boolean(hob.runtime.avatarDesign.draft()?.generation), 10_000);
      const styled = (await ctx.seriesOf(id))!;
      expect(styled.generation).toMatchObject({ style: "水彩绘本风：柔和的水彩晕染、淡淡的铅笔轮廓、纸张纹理", subjectClass: "动物", refs: [] });
      expect(styled.generation!.prompt).toContain("Style: soft watercolor washes, faint pencil outlines, paper texture, gentle warm light.");
      expect(styled.hob).toBe("lion");

      // 样图：先画主助手那个角色（狮子），run 上是 castCharacter、没有助手，主体就是角色表的英文描述；没有再调模型
      await waitFor(() => ctx.server.requests.length >= 1, 10_000);
      const lionRun = hob.runtime.avatarGen.view().runs.find((run) => run.seriesId === id)!;
      expect(lionRun).toMatchObject({ castCharacter: "lion", assistantId: "", subject: "a friendly lion with a big golden mane", shortName: "狮子", step: "image" });
      expect(ctx.server.requests[0]!.prompt).toContain("a friendly lion with a big golden mane");
      expect(prompts).toHaveLength(1);
      // 狮子过了 → 进系列定义（不带 owner），后面的样图带它当参考；接着按角色表顺序画猫、狗、狐狸
      await waitFor(() => ctx.server.requests.length >= 2, 20_000);
      const withLion = (await ctx.seriesOf(id))!;
      expect(withLion.characters.map((c) => [c.id, c.name, c.nameEn, c.keywords])).toEqual([["lion", "狮子", "Lion", ANIMALS_CAST.characters[0]!.keywords]]);
      expect(withLion.characters.every((c) => !("owner" in c))).toBe(true);
      expect(withLion.generation!.refs).toEqual(["lion"]);
      expect(withLion.design!.sampled).toBe(true);
      expect(ctx.server.requests[1]!.refs).toBe(1);
      await idle(hob, id);
      const sampled = (await ctx.seriesOf(id))!;
      expect(sampled.characters.map((c) => c.id)).toEqual(["lion", "cat", "dog", "fox"]);
      expect(prompts).toHaveLength(1);
      // 没有给任何助手记选择：角色按职责分
      for (const a of hob.runtime.store.assistants()) expect(a.avatarPicks?.[id]).toBeUndefined();
      const assistants = hob.runtime.store.assistants();
      expect(resolveSeriesPicks(getAvatarSeries(id), assistants).hob).toBe("lion");
      expect(existsSync(join(hob.home, "avatars", id, `${lionRun.id}.png`))).toBe(true);
      expect((await ctx.get(`/api/avatars/${id}/${lionRun.id}.png`)).status).toBe(200);
      // 进画廊前详情页认得它，格式校验能过（主助手角色在、refs 指向已有角色）
      expect(validateAvatarSeries(getAvatarSeries(id)).ok).toBe(true);

      // 画完整套：角色表里剩下的 12 个都排上，跑完进画廊
      const before = ctx.server.requests.length;
      const all = await ctx.post(`/api/avatar-series/design/${id}/generate-all`);
      expect(all.status).toBe(200);
      expect(((await all.json()) as AvatarGenView).series.find((item) => item.id === id)!.design!.generateAll).toBe(true);
      await waitFor(() => hob.runtime.avatarDesign.draft()?.id !== id, 90_000);
      const ready = (await ctx.seriesOf(id))!;
      expect(ready.design).toMatchObject({ status: "ready", sampled: true });
      expect(ready.design?.generateAll).toBeUndefined();
      expect(ready.characters.map((c) => c.id)).toEqual(ANIMALS_CAST.characters.map((c) => c.id));
      expect(ctx.server.requests.length).toBe(before + 12);
      expect(prompts).toHaveLength(1);
      expect((await ctx.view()).seriesErrors).toEqual([]);
      for (const character of ready.characters) {
        expect(character, character.id).not.toHaveProperty("owner");
        expect(character.keywords).toEqual(ANIMALS_CAST.characters.find((c) => c.id === character.id)!.keywords);
      }
      // 助手按职责分到角色，和自带动物系列一样
      const picks = resolveSeriesPicks(getAvatarSeries(id), assistants);
      const builtinPicks = resolveSeriesPicks(getAvatarSeries("animals-pixel"), assistants);
      expect(picks).toEqual(builtinPicks);
      expect(seriesMappings(getAvatarSeries(id), assistants).every((m) => !m.pending)).toBe(true);
      expect(validateAvatarSeries(getAvatarSeries(id)).ok).toBe(true);
      // 整套进画廊以后还能按角色重画（换一张），走 /api/avatar-gen 的 castCharacters
      const redraw = await ctx.post("/api/avatar-gen", { seriesId: id, castCharacters: ["owl"] });
      expect(redraw.status).toBe(200);
      expect(((await redraw.json()) as { runs: AvatarGenRun[] }).runs[0]).toMatchObject({ seriesId: id, castCharacter: "owl", assistantId: "", status: "running" });
      await idle(hob, id);
      expect(hob.runtime.avatarGen.view().runs.find((run) => run.seriesId === id && run.castCharacter === "owl")!.status).toBe("done");
      expect(getAvatarSeries(id).characters.filter((c) => c.id === "owl")).toHaveLength(1);
      const unknown = await ctx.post("/api/avatar-gen", { seriesId: id, castCharacters: ["nope"] });
      expect(unknown.status).toBe(400);
      // 自带的动物系列也写着角色表，但它只读：不能按角色表画
      const notCast = await ctx.post("/api/avatar-gen", { seriesId: "animals-pixel", castCharacters: ["owl"] });
      expect(notCast.status).toBe(400);
      expect(((await notCast.json()) as { error: string }).error).toContain("自己设计");
    } finally {
      await ctx.server.close();
      hob.close();
    }
  });

  it("主助手那个角色三次都没过：不换主体、不调模型，记失败；另外 3 个照样排上；Hob 先退回火苗并标出没画好；整套照样能画完，也能单独重画", async () => {
    const ctx = await setup([...Array.from({ length: 3 }, () => "pixel-not-pixel.png"), ...pass(20)]);
    const { hob } = ctx;
    const prompts: string[] = [];
    try {
      hob.faux.setResponses([(context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text(CAST_ANSWER); }]);
      const started = (await (await ctx.post("/api/avatar-series/design", { name: "水彩动物", kind: "pixel", description: "水彩", cast: "animals" })).json()) as AvatarGenView;
      const id = started.series.find((item) => item.origin?.source === "user")!.id;
      await waitFor(() => hob.runtime.avatarGen.view().runs.some((run) => run.seriesId === id && run.castCharacter === "lion" && run.status === "failed"), 60_000);
      const lion = hob.runtime.avatarGen.view().runs.find((run) => run.seriesId === id && run.castCharacter === "lion")!;
      expect(lion.attempts).toHaveLength(3);
      expect(lion.attempts.every((attempt) => attempt.subjectSwitch === undefined)).toBe(true);
      expect(lion.error).toContain("3 次都没通过检查");
      expect(prompts).toHaveLength(1);
      // 狮子没画好：hob 还是狮子（角色表里主助手的角色），系列里没有它，校验照样过；Hob 的映射标 pending、渲染退回火苗
      const afterFail = (await ctx.seriesOf(id))!;
      expect(afterFail.hob).toBe("lion");
      expect(afterFail.characters).toEqual([]);
      expect(afterFail.design!.sampled).toBe(true);
      expect(afterFail.design!.status).toBe("draft");
      const assistants = hob.runtime.store.assistants();
      const hobMapping = seriesMappings(getAvatarSeries(id), assistants).find((m) => m.assistantId === "hob")!;
      expect(hobMapping).toMatchObject({ characterId: "lion", pending: true });
      expect(renderAvatar({ series: getAvatarSeries(id), characterId: "lion", sprite: "hob" })).toMatchObject({ kind: "pixel", size: SPRITE_SIZE });
      // 另外 3 个照样排上并画好
      await idle(hob, id);
      const sampled = (await ctx.seriesOf(id))!;
      expect(sampled.characters.map((c) => c.id)).toEqual(["cat", "dog", "fox"]);
      // 整套照样能画完：剩下的 13 个（含狮子）都排上
      const all = await ctx.post(`/api/avatar-series/design/${id}/generate-all`);
      expect(all.status).toBe(200);
      await waitFor(() => hob.runtime.avatarDesign.draft()?.id !== id, 90_000);
      const ready = (await ctx.seriesOf(id))!;
      expect(ready.design?.status).toBe("ready");
      expect(ready.characters).toHaveLength(16);
      expect(prompts).toHaveLength(1);
    } finally {
      await ctx.server.close();
      hob.close();
    }
  });

  it("样图阶段某个角色失败可以单独重画；改描述重来丢掉画好的角色，角色那项没重填照旧、填 null 换成新想一类角色", async () => {
    // 狐狸那张图总不过（按提示词挑图，并发时顺序不定），别的都过；重画时换成能过的图。狐狸给产品负责人留着（「需求」）：它没画好时看得出谁退回火苗
    let foxFails = true;
    const ctx = await setup((prompt) => (foxFails && prompt.includes("orange fox") ? "pixel-not-pixel.png" : "pixel-pass.png"));
    const { hob } = ctx;
    try {
      // 三次写画风：开始、改描述重来、换成新想一类角色
      hob.faux.setResponses([() => text(CAST_ANSWER), () => text(CAST_ANSWER), () => text(CAST_ANSWER)]);
      const started = (await (await ctx.post("/api/avatar-series/design", { name: "水彩动物", kind: "pixel", description: "水彩", cast: "animals" })).json()) as AvatarGenView;
      const id = started.series.find((item) => item.origin?.source === "user")!.id;
      await waitFor(() => hob.runtime.avatarGen.view().runs.some((run) => run.seriesId === id && run.castCharacter === "fox" && run.status === "failed"), 60_000);
      await idle(hob, id);
      // 狮子、猫、狗画好，狐狸没画好：分到狐狸的助手（产品负责人）退回火苗、标 pending；别的照常
      expect(getAvatarSeries(id).characters.map((c) => c.id)).toEqual(["lion", "cat", "dog"]);
      const assistants = hob.runtime.store.assistants();
      const po = seriesMappings(getAvatarSeries(id), assistants).find((m) => m.assistantId === "po")!;
      expect(po).toMatchObject({ characterId: "fox", pending: true });
      expect(renderAvatar({ series: getAvatarSeries(id), characterId: "fox", sprite: "page" })).toMatchObject({ kind: "pixel", size: SPRITE_SIZE });
      // 重画那个角色：走设计的 redraw 接口按 character 重画，画好以后分到它的助手自动换上
      foxFails = false;
      const redraw = await ctx.post(`/api/avatar-series/design/${id}/redraw`, { character: "fox" });
      expect(redraw.status).toBe(200);
      expect(((await redraw.json()) as AvatarGenView).runs.filter((run) => run.seriesId === id && run.status === "running").map((run) => run.castCharacter)).toEqual(["fox"]);
      const bad = await ctx.post(`/api/avatar-series/design/${id}/redraw`, { character: "nope" });
      expect(bad.status).toBe(400);
      await idle(hob, id);
      expect(getAvatarSeries(id).characters.map((c) => c.id)).toEqual(["lion", "cat", "dog", "fox"]);
      expect(seriesMappings(getAvatarSeries(id), assistants).find((m) => m.assistantId === "po")!.pending).toBeUndefined();
      // 改描述重来：角色丢掉，角色表照旧
      const restart = await ctx.post(`/api/avatar-series/design/${id}`, { name: "水彩动物", kind: "pixel", description: "再柔和一点" });
      expect(restart.status).toBe(200);
      const again = (await ctx.seriesOf(id))!;
      expect(again).toMatchObject({ cast: "animals", hob: "lion", characters: [], design: { status: "draft", step: "style" } });
      expect(isAvatarSeriesId(id)).toBe(true);
      await waitFor(() => hob.runtime.avatarDesign.draft()?.id === id && Boolean(hob.runtime.avatarDesign.draft()?.generation), 10_000);
      // 换成新想一类角色：cast 没了，hob 等样图出来才有
      const switched = await ctx.post(`/api/avatar-series/design/${id}`, { name: "小怪兽", kind: "pixel", description: "圆滚滚", cast: null });
      expect(switched.status).toBe(200);
      const fresh = (await ctx.seriesOf(id))!;
      expect(fresh).toMatchObject({ name: "小怪兽", hob: "", characters: [] });
      expect(castOf(fresh)).toBeUndefined();
    } finally {
      await ctx.server.close();
      hob.close();
    }
  });

  it("插画系列：按角色表画出来的角色是 webp，id、名字、关键词照角色表；导出成插件再装回来，角色和关键词一致，带着角色表", async () => {
    const ctx = await setup(Array.from({ length: 20 }, () => "image-flat-raw.png"));
    const { hob } = ctx;
    try {
      hob.faux.setResponses([() => text(CAST_ANSWER)]);
      const started = (await (await ctx.post("/api/avatar-series/design", { name: "水彩动物", kind: "image", description: "水彩", cast: "animals" })).json()) as AvatarGenView;
      const id = started.series.find((item) => item.origin?.source === "user")!.id;
      await waitFor(() => hob.runtime.avatarDesign.draft()?.id === id && Boolean(hob.runtime.avatarDesign.draft()?.generation), 10_000);
      const all = await ctx.post(`/api/avatar-series/design/${id}/generate-all`);
      expect(all.status).toBe(200);
      await waitFor(() => hob.runtime.avatarDesign.draft()?.id !== id, 90_000);
      const ready = getAvatarSeries(id);
      expect(ready.kind).toBe("image");
      expect(ready.cast).toBe("animals");
      expect(ready.characters).toHaveLength(16);
      const cat = ready.characters.find((c) => c.id === "cat")!;
      expect(cat).toMatchObject({ id: "cat", name: "猫", nameEn: "Cat", keywords: ANIMALS_CAST.characters[1]!.keywords });
      expect(cat).not.toHaveProperty("owner");
      expect((cat as { src: string }).src).toMatch(new RegExp(`^/api/avatars/${id}/gen-[a-z0-9]+\\.webp$`));
      expect((await ctx.get((cat as { src: string }).src)).status).toBe(200);
      expect(validateAvatarSeries(ready).ok).toBe(true);

      // 导出：不带 owner 和本机路径，角色和关键词照角色表，cast 带着
      const { filename, zip } = exportSeriesPlugin(ready, {
        // 和导出接口一样：按 src 的文件名在系列目录里找
        imageOf: (characterId) => {
          const character = ready.characters.find((c) => c.id === characterId) as { src: string } | undefined;
          const file = character ? join(hob.runtime.avatars.seriesDir(id), basename(character.src)) : undefined;
          return file && existsSync(file) ? readFileSync(file) : undefined;
        },
        subjectOf: (characterId) => { const run = hob.runtime.avatarGen.view().runs.find((r) => r.seriesId === id && r.characterId === characterId); return run?.subject; },
      });
      expect(filename).toBe(`avatar-series-${id.slice(5)}.zip`);
      const zipText = zip.toString("latin1");
      expect(zipText).not.toContain("owner");
      expect(zipText).not.toContain(hob.home);
      const entries = readZip(zip, { maxFileBytes: 1 << 20, maxTotalBytes: 20 << 20 });
      const exported = JSON.parse(entries.find((e) => e.name.endsWith("series.json"))!.data.toString()) as AvatarSeries;
      expect(exported.cast).toBe("animals");
      expect(exported.hob).toBe("lion");
      expect(exported.characters.map((c) => [c.id, c.keywords])).toEqual(ANIMALS_CAST.characters.map((c) => [c.id, c.keywords]));
      expect(entries.filter((e) => e.name.endsWith(".webp"))).toHaveLength(16);
      // 装回来：角色和关键词一致，详情页认得出角色表
      const form = new FormData();
      form.append("file", new Blob([zip]), filename);
      const uploaded = await ctx.app.request("/api/plugins/upload", { method: "POST", headers: { cookie: await signIn(ctx.app) }, body: form });
      expect(uploaded.status).toBe(200);
      const pluginId = `avatar-series-${id.slice(5)}`;
      const installed = getAvatarSeries(`${pluginId}/${id.slice(5)}`) as AvatarSeries;
      expect(installed.cast).toBe("animals");
      expect(installed.characters.map((c) => [c.id, c.name, c.keywords])).toEqual(ANIMALS_CAST.characters.map((c) => [c.id, c.name, c.keywords]));
      expect(((await uploaded.json()) as PluginView).avatarSeries).toEqual([{ id: `${pluginId}/${id.slice(5)}`, name: "水彩动物", errors: [] }]);
    } finally {
      await ctx.server.close();
      hob.close();
    }
  });
});
