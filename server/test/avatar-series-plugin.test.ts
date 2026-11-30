import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { deflateRawSync } from "node:zlib";
import { ANIMALS_FLAT_SERIES, ANIMALS_PIXEL_SERIES, characterForFace, getAvatarSeries, isAvatarSeriesId, type PixelAvatarSeries } from "../../shared/avatar-series.ts";
import { customFaces, faceById } from "../../shared/faces.ts";
import type { CustomProp } from "../../shared/types.ts";
import { parseSprite } from "../../shared/sprites.ts";
import { lookOf } from "../../shared/look.ts";
import type { AvatarGenView, GeneratedAvatarCharacter, PluginView } from "../../shared/types.ts";
import { createApp } from "../src/http.ts";
import { exportKeywords, exportSeriesPlugin, pluginRootOf } from "../src/avatar-series-plugin.ts";
import { buildZip, readZip } from "../src/zip.ts";
import { fakeImageServer, makeHob, text, waitFor, type TestHob } from "./helpers.ts";
import { IMAGE_KEY_SECRET } from "../src/image.ts";
import { writeSecret } from "../src/secrets.ts";
import { updateAssistant } from "../src/actions.ts";

/** 在数据目录里放一套做完了的自己设计的系列：两只生成出来的像素角色（Hob 和一位助手）。 */
function seedUserSeries(hob: TestHob, id = "user-exp001"): { poId: string } {
  const dir = join(hob.home, "avatars", id);
  mkdirSync(dir, { recursive: true });
  const base = ANIMALS_PIXEL_SERIES as PixelAvatarSeries;
  const lion = base.characters.find((c) => c.id === "lion")!;
  const cat = base.characters.find((c) => c.id === "cat")!;
  const po = hob.runtime.store.assistants().find((a) => a.id === "po") ?? hob.runtime.store.assistants().find((a) => !a.primary)!;
  const entry = (genId: string, face: string, subject: string, source: typeof lion): GeneratedAvatarCharacter => ({ id: genId, seriesId: id, face, createdAt: "2026-11-01T00:00:00.000Z", subject, character: { id: genId, name: source.name, keywords: [], face, defaultColor: source.defaultColor, art: source.art, pal: source.pal, eyeBg: source.eyeBg, ...(source.eyeColor ? { eyeColor: source.eyeColor } : {}) } });
  writeFileSync(join(dir, "gen-aaa001.json"), JSON.stringify(entry("gen-aaa001", "hob", "A round orange monster with a tiny crown", lion)));
  writeFileSync(join(dir, "gen-aaa002.json"), JSON.stringify(entry("gen-aaa002", "page", "A small gray monster holding a tiny wrench", cat)));
  writeFileSync(join(dir, "series.json"), JSON.stringify({ id, name: "小怪兽", kind: "pixel", size: base.size, ink: base.ink, hob: "gen-aaa001", supportsProps: false, colorSlots: {}, characters: [], origin: { source: "user" }, background: "#ff00ff", design: { status: "ready", description: "圆滚滚的小怪兽", refs: [], createdAt: "" }, castDesign: { world: "圆滚滚的小怪兽，每个助手一个", style: "Pixel-art-adjacent digital mascot with a chunky silhouette.", base: "gen-aaa001", emblem: true } }));
  hob.runtime.avatars.load();
  hob.runtime.avatarSeries.refresh();
  return { poId: po.id };
}

async function signIn(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
  return response.headers.get("set-cookie")?.split(";")[0] ?? "";
}

describe("zip 读写", () => {
  it("打出来的能读回来；越界路径、符号链接、校验不对的都不要", () => {
    const zip = buildZip([{ name: "plugin.json", data: Buffer.from("{}") }, { name: "avatars/x/a.webp", data: Buffer.from("RIFF") }]);
    const entries = readZip(zip, { maxFileBytes: 1024, maxTotalBytes: 4096 });
    expect(entries.map((e) => e.name).sort()).toEqual(["avatars/x/a.webp", "plugin.json"]);
    expect(entries.find((e) => e.name === "plugin.json")!.data.toString()).toBe("{}");
    expect(() => readZip(buildZip([{ name: "../evil.json", data: Buffer.from("x") }]), { maxFileBytes: 1024, maxTotalBytes: 4096 })).toThrow();
    expect(() => readZip(buildZip([{ name: "a/b.webp", data: Buffer.alloc(2048) }]), { maxFileBytes: 1024, maxTotalBytes: 4096 })).toThrow("超过上限");
    // 改数据区一个字节：解压报错或校验不过
    const payload = Buffer.alloc(100, 7);
    const single = buildZip([{ name: "a.bin", data: payload }]);
    const dataStart = 30 + "a.bin".length;
    const broken = Buffer.from(single);
    broken[dataStart + Math.floor(deflateRawSync(payload).length / 2)] = (broken[dataStart + Math.floor(deflateRawSync(payload).length / 2)]! + 1) & 0xff;
    expect(() => readZip(broken, { maxFileBytes: 1024, maxTotalBytes: 4096 })).toThrow();
    expect(pluginRootOf(["plugin.json", "x/a.json"])).toBe("");
    expect(pluginRootOf(["pack/plugin.json", "pack/x/a.json"])).toBe("pack/");
    expect(() => pluginRootOf(["a/plugin.json", "b/other.json"])).toThrow("plugin.json");
  });
});

describe("导出成插件、本地安装回来", () => {
  it("像素系列：zip 里没有本机路径、没有助手 id；关键词用角色名和主体描述；装上以后进画廊、插件详情里列出来；卸载一起删", async () => {
    const hob = makeHob();
    const app = createApp(hob.runtime, { home: hob.home });
    const cookie = await signIn(app);
    try {
      const { poId } = seedUserSeries(hob);
      const series = getAvatarSeries("user-exp001");
      expect(series.characters).toHaveLength(2);
      const { filename, zip } = exportSeriesPlugin(series, {
        imageOf: () => undefined,
        subjectOf: (cid) => hob.runtime.avatars.character("user-exp001", cid)?.subject,
      });
      expect(filename).toBe("avatar-series-exp001.zip");
      const text = zip.toString("latin1");
      expect(text).not.toContain(`"${poId}"`);
      expect(text).not.toContain(hob.home);
      expect(text).not.toContain("user-exp001");
      const entries = readZip(zip, { maxFileBytes: 1 << 20, maxTotalBytes: 20 << 20 });
      expect(entries.map((e) => e.name)).toEqual(["plugin.json", "avatars/exp001/series.json"]);
      const manifest = JSON.parse(entries[0]!.data.toString()) as { name: string; extensions: Record<string, { avatarSeries: { path: string }[] }> };
      expect(manifest.name).toBe("avatar-series-exp001");
      expect(manifest.extensions["com.hob.plugins"].avatarSeries).toEqual([{ path: "avatars/exp001/series.json" }]);
      const exported = JSON.parse(entries[1]!.data.toString()) as { id: string; hob: string; characters: { id: string; face: string; keywords: string[] }[]; castDesign: { base: string }; origin?: unknown; design?: unknown };
      expect(exported.id).toBe("exp001");
      expect(exported.origin).toBeUndefined();
      expect(exported.design).toMatchObject({ status: "ready", description: "圆滚滚的小怪兽" });
      expect(exported.hob).toBe("gen-aaa001");
      expect(exported.characters.map((c) => [c.id, c.face, c.keywords[0]])).toEqual([["gen-aaa001", "hob", "狮子"], ["gen-aaa002", "page", "猫"]]);
      expect(exported.characters[0]!.keywords).toContain("crown");
      expect(exported.castDesign.base).toBe("gen-aaa001");
      expect(exportKeywords("工具海狸", "A small brown beaver with a tiny tool belt and wrench")).toEqual(["工具海狸", "brown", "beaver", "tool", "belt", "wrench"]);

      // 导出的能装回来：zip 根上就是插件目录
      const form = new FormData();
      form.append("file", new Blob([zip]), filename);
      const uploaded = await app.request("/api/plugins/upload", { method: "POST", headers: { cookie }, body: form });
      expect(uploaded.status).toBe(200);
      const view = (await uploaded.json()) as PluginView;
      expect(view.plugin).toMatchObject({ id: "avatar-series-exp001", source: "local", enabled: true });
      expect(view.avatarSeries).toEqual([{ id: "avatar-series-exp001/exp001", name: "小怪兽", errors: [] }]);
      expect(isAvatarSeriesId("avatar-series-exp001/exp001")).toBe(true);
      const installed = getAvatarSeries("avatar-series-exp001/exp001");
      expect(installed.origin).toMatchObject({ source: "plugin", pluginId: "avatar-series-exp001", pluginName: "小怪兽" });
      // 系列内容和导出前一致（图、主角、模板）；图还带着 face，装回来按头像取
      expect(installed.hob).toBe("gen-aaa001");
      expect(installed.characters.map((c) => c.id)).toEqual(["gen-aaa001", "gen-aaa002"]);
      expect(installed.characters.map((c) => c.face)).toEqual(["hob", "page"]);
      expect(installed.castDesign?.base).toBe("gen-aaa001");
      expect(existsSync(join(hob.home, "plugins", "avatar-series-exp001", "avatars", "exp001", "series.json"))).toBe(true);
      const genView = (await (await app.request("/api/avatar-gen", { headers: { cookie } })).json()) as AvatarGenView;
      expect(genView.series.map((s) => s.id).sort()).toEqual(["avatar-series-exp001/exp001", "user-exp001"]);
      // 同一个再装一次：要先卸载
      const again = await app.request("/api/plugins/upload", { method: "POST", headers: { cookie }, body: (() => { const f = new FormData(); f.append("file", new Blob([zip]), filename); return f; })() });
      expect(again.status).toBe(400);
      expect(((await again.json()) as { error: string }).error).toContain("已安装");
      // 不是 zip 的、没有 plugin.json 的都说清
      const bad = await app.request("/api/plugins/upload", { method: "POST", headers: { cookie }, body: (() => { const f = new FormData(); f.append("file", new Blob([buildZip([{ name: "readme.txt", data: Buffer.from("x") }])]), "x.zip"); return f; })() });
      expect(bad.status).toBe(400);
      expect(((await bad.json()) as { error: string }).error).toContain("plugin.json");

      // 卸载：系列和它名下生成的角色目录一起删
      mkdirSync(join(hob.home, "avatars", "avatar-series-exp001__exp001"), { recursive: true });
      const removed = await app.request("/api/plugins/avatar-series-exp001", { method: "DELETE", headers: { cookie } });
      expect(removed.status).toBe(200);
      expect(isAvatarSeriesId("avatar-series-exp001/exp001")).toBe(false);
      expect(existsSync(join(hob.home, "avatars", "avatar-series-exp001__exp001"))).toBe(false);
      expect(existsSync(join(hob.home, "plugins", "avatar-series-exp001"))).toBe(false);
    } finally {
      hob.close();
    }
  });

  it("图片系列：带 webp；装上以后角色图走插件文件接口；插件里一个目录打成的 zip（多一层目录）也认", async () => {
    const hob = makeHob();
    const app = createApp(hob.runtime, { home: hob.home });
    const cookie = await signIn(app);
    try {
      const id = "user-img0001";
      const dir = join(hob.home, "avatars", id);
      mkdirSync(dir, { recursive: true });
      const webp = Buffer.from("RIFF-webp-bytes");
      writeFileSync(join(dir, "gen-bbb001.webp"), webp);
      writeFileSync(join(dir, "gen-bbb001.json"), JSON.stringify({ id: "gen-bbb001", seriesId: id, face: "hob", createdAt: "", subject: "A round orange monster with a tiny crown", character: { id: "gen-bbb001", name: "橙怪", keywords: [], face: "hob", src: `/api/avatars/${id}/gen-bbb001.webp` } }));
      writeFileSync(join(dir, "series.json"), JSON.stringify({ id, name: "插画小怪兽", kind: "image", hob: "gen-bbb001", supportsProps: false, characters: [], origin: { source: "user" }, background: "#ff00ff", design: { status: "ready", description: "", refs: [], createdAt: "" }, castDesign: { world: "插画小怪兽", style: "Flat vector-style illustration with simple geometric forms.", base: "gen-bbb001", emblem: true } }));
      hob.runtime.avatars.load();
      hob.runtime.avatarSeries.refresh();
      const { zip } = exportSeriesPlugin(getAvatarSeries(id), { imageOf: (cid) => (cid === "gen-bbb001" ? webp : undefined), subjectOf: () => undefined });
      const entries = readZip(zip, { maxFileBytes: 1 << 20, maxTotalBytes: 20 << 20 });
      expect(entries.map((e) => e.name)).toEqual(["plugin.json", "avatars/img0001/series.json", "avatars/img0001/gen-bbb001.webp"]);
      const exported = JSON.parse(entries[1]!.data.toString()) as { characters: { src: string }[] };
      expect(exported.characters[0]!.src).toBe("/avatars/img0001/gen-bbb001.webp");
      // 多包一层目录再装
      const wrapped = buildZip(entries.map((e) => ({ ...e, name: `pack/${e.name}` })));
      const form = new FormData();
      form.append("file", new Blob([wrapped]), "pack.zip");
      const uploaded = await app.request("/api/plugins/upload", { method: "POST", headers: { cookie }, body: form });
      expect(uploaded.status).toBe(200);
      const installed = getAvatarSeries("avatar-series-img0001/img0001");
      expect(installed.kind).toBe("image");
      expect(installed.characters[0]).toMatchObject({ id: "gen-bbb001", src: "/api/plugins/avatar-series-img0001/avatars/img0001/gen-bbb001.webp" });
      const image = await app.request("/api/plugins/avatar-series-img0001/avatars/img0001/gen-bbb001.webp", { headers: { cookie } });
      expect(image.status).toBe(200);
      expect(Buffer.from(await image.arrayBuffer()).equals(webp)).toBe(true);
      // 导出接口：只能导出自己设计的
      const exportOwn = await app.request(`/api/avatar-series/${id}/export`, { headers: { cookie } });
      expect(exportOwn.status).toBe(200);
      expect(exportOwn.headers.get("content-type")).toBe("application/zip");
      expect(readZip(Buffer.from(await exportOwn.arrayBuffer()), { maxFileBytes: 1 << 20, maxTotalBytes: 20 << 20 })).toHaveLength(3);
      expect((await app.request("/api/avatar-series/avatar-series-img0001/img0001/export", { headers: { cookie } })).status).toBe(404);
      expect((await app.request("/api/avatar-series/animals-flat/export", { headers: { cookie } })).status).toBe(404);
    } finally {
      hob.close();
    }
  });

  it("新流程做的系列：导出带上世界描述、画风、选角表和基准；装回来还能给新助手生成", async () => {
    const imageServer = await fakeImageServer(["image-flat-raw.png"]);
    const hob = makeHob();
    hob.runtime.settings.setImage(hob.runtime.settings.get().revision, { source: "openai", baseUrl: imageServer.base, model: "test-image" });
    writeSecret(hob.home, IMAGE_KEY_SECRET, "test-key");
    const app = createApp(hob.runtime, { home: hob.home });
    const cookie = await signIn(app);
    try {
      const id = "user-cast001";
      const dir = join(hob.home, "avatars", id);
      mkdirSync(dir, { recursive: true });
      const webp = Buffer.from("RIFF-webp-cast");
      writeFileSync(join(dir, "gen-cast001.webp"), webp);
      writeFileSync(join(dir, "gen-cast001.json"), JSON.stringify({ id: "gen-cast001", seriesId: id, face: "hob", createdAt: "", subject: "a rounded tin robot captain with one antenna", character: { id: "gen-cast001", name: "铁皮队长", keywords: [], face: "hob", src: `/api/avatars/${id}/gen-cast001.webp` } }));
      writeFileSync(join(dir, "series.json"), JSON.stringify({
        id,
        name: "旧收音机",
        kind: "image",
        style: "flat",
        hob: "gen-cast001",
        supportsProps: false,
        origin: { source: "user" },
        characters: [],
        design: {
          status: "ready",
          description: "一群住在旧收音机里的小机器人",
          refs: [],
          style: "flat",
          styleText: "Flat vector-style illustration with simple geometric forms.",
          roles: [
            { face: "hob", name: "铁皮队长", subject: "a rounded tin robot captain with one antenna", action: "standing straight", emblem: false },
            { face: "page", name: "纸卷打字机", subject: "a cream typewriter robot with a paper roll", action: "typing on brass keys", emblem: true },
          ],
          base: "gen-cast001",
          createdAt: "",
        },
        background: "#ff00ff",
        castDesign: {
          world: "一群住在旧收音机里的小机器人",
          style: "Flat vector-style illustration with simple geometric forms.",
          base: "gen-cast001",
          emblem: true,
        },
      }));
      hob.runtime.avatars.load();
      hob.runtime.avatarSeries.refresh();
      const series = getAvatarSeries(id);
      const { zip } = exportSeriesPlugin(series, { imageOf: (cid) => (cid === "gen-cast001" ? webp : undefined), subjectOf: () => undefined });
      const entries = readZip(zip, { maxFileBytes: 1 << 20, maxTotalBytes: 20 << 20 });
      const exported = JSON.parse(entries.find((entry) => entry.name === "avatars/cast001/series.json")!.data.toString()) as { design: { description: string; style: string; styleText: string; base: string; roles: { face: string; name: string }[] } };
      expect(exported.design).toMatchObject({ description: "一群住在旧收音机里的小机器人", style: "flat", styleText: "Flat vector-style illustration with simple geometric forms.", base: "gen-cast001" });
      expect(exported.design.roles.map((role) => [role.name, role.face])).toEqual([["铁皮队长", "hob"], ["纸卷打字机", "page"]]);
      // 装回来
      const form = new FormData();
      form.append("file", new Blob([zip]), "cast.zip");
      expect((await app.request("/api/plugins/upload", { method: "POST", headers: { cookie }, body: form })).status).toBe(200);
      const installedId = "avatar-series-cast001/cast001";
      const installed = getAvatarSeries(installedId);
      expect(installed.design).toMatchObject({ description: "一群住在旧收音机里的小机器人", style: "flat", styleText: "Flat vector-style illustration with simple geometric forms.", base: "gen-cast001" });
      expect(installed.design?.roles?.map((role) => role.name)).toEqual(["铁皮队长", "纸卷打字机"]);
      // 新助手：单独选角（提示词里带着已有角色的名字），再带着基准画一张
      const po = hob.runtime.store.assistants().find((assistant) => assistant.id === "po")!;
      await updateAssistant(hob.runtime, po.id, { look: { emblem: "小旗子" } });
      const poFace = parseSprite(hob.runtime.store.assistant(po.id)!.sprite)?.face!;
      const asks: string[] = [];
      hob.faux.setResponses([(context: { messages: { content: unknown }[] }) => { asks.push(String(context.messages.at(-1)?.content)); return text("1|天线小哨兵|a small robot with a dish antenna|holding a tiny flag"); }]);
      expect(hob.runtime.avatarDesign.generateForFace(installedId, poFace)).toEqual({});
      await waitFor(() => hob.runtime.avatarGen.view().runs.some((run) => run.seriesId === installedId), 20_000);
      expect(asks).toHaveLength(1);
      expect(asks[0]).toContain("这套里已有这些角色：铁皮队长、纸卷打字机");
      const run = hob.runtime.avatarGen.view().runs.find((entry) => entry.seriesId === installedId)!;
      expect(run.role).toMatchObject({ face: poFace, name: "天线小哨兵" });
      await waitFor(() => hob.runtime.avatarGen.run(run.id)!.status === "done", 20_000);
      expect(imageServer.requests[0]!.refs).toBe(1); // 基准
      expect(characterForFace(getAvatarSeries(installedId), poFace)?.id).toBe(run.id);
    } finally {
      await imageServer.close();
      hob.close();
    }
  });

  it("自带 / 插件系列的设计也跟包走：导出带 castDesign，装回来给新助手生成仍走新流程（基准图取插件目录里那张）", async () => {
    const imageServer = await fakeImageServer(["image-flat-raw.png"]);
    const hob = makeHob();
    hob.runtime.settings.setImage(hob.runtime.settings.get().revision, { source: "openai", baseUrl: imageServer.base, model: "test-image" });
    writeSecret(hob.home, IMAGE_KEY_SECRET, "test-key");
    const app = createApp(hob.runtime, { home: hob.home });
    const cookie = await signIn(app);
    try {
      const id = "user-cast004";
      const dir = join(hob.home, "avatars", id);
      mkdirSync(dir, { recursive: true });
      const webp = Buffer.from("RIFF-webp-cast4");
      writeFileSync(join(dir, "gen-ccc001.webp"), webp);
      writeFileSync(join(dir, "gen-ccc001.json"), JSON.stringify({ id: "gen-ccc001", seriesId: id, face: "hob", createdAt: "", subject: "a small round white ghost with a wavy tail", character: { id: "gen-ccc001", name: "守灯小幽灵", keywords: [], face: "hob", src: `/api/avatars/${id}/gen-ccc001.webp` } }));
      const castDesign = { world: "同一个 Q 版小幽灵，所有助手都是它，外观一模一样。", style: "Flat vector-style illustration with simple geometric forms.", character: "a small round white ghost with a wavy tail", base: "gen-ccc001", emblem: true };
      writeFileSync(join(dir, "series.json"), JSON.stringify({ id, name: "小幽灵", kind: "image", style: "flat", hob: "gen-ccc001", supportsProps: false, origin: { source: "user" }, characters: [], castDesign, generation: { ...ANIMALS_FLAT_SERIES.generation!, refs: ["gen-ccc001"] } }));
      hob.runtime.avatars.load();
      hob.runtime.avatarSeries.refresh();
      const { zip } = exportSeriesPlugin(getAvatarSeries(id), { imageOf: (cid) => (cid === "gen-ccc001" ? webp : undefined), subjectOf: () => undefined });
      const entries = readZip(zip, { maxFileBytes: 1 << 20, maxTotalBytes: 20 << 20 });
      const exported = JSON.parse(entries.find((entry) => entry.name === "avatars/cast004/series.json")!.data.toString()) as { castDesign?: unknown };
      expect(exported.castDesign).toEqual(castDesign);
      // 装回来：设计还在
      const form = new FormData();
      form.append("file", new Blob([zip]), "cast4.zip");
      expect((await app.request("/api/plugins/upload", { method: "POST", headers: { cookie }, body: form })).status).toBe(200);
      const installedId = "avatar-series-cast004/cast004";
      expect(getAvatarSeries(installedId).castDesign).toEqual(castDesign);
      // 新助手：走新流程（选角时带上世界描述），出图带着插件目录里的基准图
      const po = hob.runtime.store.assistants().find((assistant) => assistant.id === "po")!;
      await updateAssistant(hob.runtime, po.id, { look: { emblem: "小旗子" } });
      const poFace = parseSprite(hob.runtime.store.assistant(po.id)!.sprite)?.face!;
      const emblem = lookOf(hob.runtime.store.assistant(po.id)!).emblem!;
      const asks: string[] = [];
      hob.faux.setResponses([(context: { messages: { content: unknown }[] }) => { asks.push(String(context.messages.at(-1)?.content)); return text("1|望潮小幽灵|a small round ghost with a lantern|holding a huge paper lantern"); }]);
      expect(hob.runtime.avatarDesign.generateForFace(installedId, poFace)).toEqual({});
      await waitFor(() => hob.runtime.avatarGen.view().runs.some((run) => run.seriesId === installedId), 20_000);
      expect(asks).toHaveLength(1);
      expect(asks[0]).toContain("用户想要一套新的头像：");
      expect(asks[0]).toContain(castDesign.world);
      expect(asks[0]).toContain(emblem);
      expect(asks.some((prompt) => prompt.includes("你在为一套头像系列补一个角色。"))).toBe(false);
      const run = hob.runtime.avatarGen.view().runs.find((entry) => entry.seriesId === installedId)!;
      expect(run.role).toMatchObject({ face: poFace, name: "望潮小幽灵", subject: castDesign.character, emblem: true });
      await waitFor(() => hob.runtime.avatarGen.run(run.id)!.status === "done", 20_000);
      expect(hob.runtime.avatarGen.run(run.id)!.status).toBe("done");
      expect(imageServer.requests[0]!.refs).toBe(1);
      expect(imageServer.requests[0]!.prompt).toContain("Character: the same character as the reference image, same face and body shape.");
      expect(characterForFace(getAvatarSeries(installedId), poFace)?.id).toBe(run.id);
    } finally {
      await imageServer.close();
      hob.close();
    }
  });
});

const CUSTOM_ART: CustomProp = {
  art: ["....kkkk........", "...khhhhk.......", "....kkkk........"],
  pal: { h: "#ffc21a" },
  dx: 2,
};

/** 一套自己设计的像素系列：主助手那张是预设头像 hob，第二张是自定义头像（名字、标志物、火苗里那件）。 */
function seedUserSeriesWithCustomFace(hob: TestHob, id = "user-cus001"): { faceId: string } {
  const dir = join(hob.home, "avatars", id);
  mkdirSync(dir, { recursive: true });
  const base = ANIMALS_PIXEL_SERIES as PixelAvatarSeries;
  const lion = base.characters.find((c) => c.id === "lion")!;
  const cat = base.characters.find((c) => c.id === "cat")!;
  const face = hob.runtime.faces.create({ name: "翻跟斗的火苗", emblem: "小旗子", flame: CUSTOM_ART });
  const entry = (genId: string, faceId: string, source: typeof lion): GeneratedAvatarCharacter => ({ id: genId, seriesId: id, face: faceId, createdAt: "2026-11-01T00:00:00.000Z", subject: "", character: { id: genId, name: source.name, keywords: [], face: faceId, defaultColor: source.defaultColor, art: source.art, pal: source.pal, eyeBg: source.eyeBg } });
  writeFileSync(join(dir, "gen-cus001.json"), JSON.stringify(entry("gen-cus001", "hob", lion)));
  writeFileSync(join(dir, "gen-cus002.json"), JSON.stringify(entry("gen-cus002", face.id, cat)));
  writeFileSync(join(dir, "series.json"), JSON.stringify({
    id,
    name: "翻跟斗小队",
    kind: "pixel",
    size: base.size,
    ink: base.ink,
    hob: "gen-cus001",
    supportsProps: false,
    colorSlots: {},
    characters: [],
    origin: { source: "user" },
    background: "#ff00ff",
    design: {
      status: "ready",
      description: "一队翻跟斗的小火苗",
      refs: [],
      roles: [
        { face: "hob", name: "带头的火苗", subject: "a round orange flame", action: "standing", emblem: false },
        { face: face.id, name: "翻跟斗的那位", subject: "a round orange flame with a tiny flag", action: "doing a handstand", emblem: true },
      ],
      createdAt: "",
    },
    castDesign: { world: "一队翻跟斗的小火苗", style: "Pixel-art-adjacent digital mascot with a chunky silhouette.", base: "gen-cus001", emblem: true },
  }));
  hob.runtime.avatars.load();
  hob.runtime.avatarSeries.refresh();
  return { faceId: face.id };
}

describe("导出带上自定义头像", () => {
  it("导出包里有自定义头像的定义和它的图；装回来建成一样的头像、图改指本机那个；卸了不删头像，重装不重复建", async () => {
    const hob = makeHob();
    const app = createApp(hob.runtime, { home: hob.home });
    const cookie = await signIn(app);
    try {
      const { faceId } = seedUserSeriesWithCustomFace(hob);
      const series = getAvatarSeries("user-cus001");
      expect(series.characters.map((c) => c.face)).toEqual(["hob", faceId]);
      const { zip } = exportSeriesPlugin(series, { imageOf: () => undefined, subjectOf: () => undefined });
      const entries = readZip(zip, { maxFileBytes: 1 << 20, maxTotalBytes: 20 << 20 });
      const exported = JSON.parse(entries.find((entry) => entry.name === "avatars/cus001/series.json")!.data.toString()) as { faces: { id: string; name: string; emblem?: string; flame?: CustomProp }[]; characters: { face: string }[]; design: { roles: { face: string }[] } };
      // 有图的自定义头像的定义带上了；不带 createdBy、emblemBy
      expect(exported.faces).toEqual([{ id: faceId, name: "翻跟斗的火苗", emblem: "小旗子", flame: CUSTOM_ART }]);
      expect(zip.toString("latin1")).not.toContain("emblemBy");
      expect(zip.toString("latin1")).not.toContain("createdBy");
      // 自定义头像的图也跟着走
      expect(exported.characters.map((character) => character.face)).toEqual(["hob", faceId]);
      expect(exported.design.roles.map((role) => role.face)).toEqual(["hob", faceId]);

      const upload = async () => {
        const form = new FormData();
        form.append("file", new Blob([zip]), "cus.zip");
        return app.request("/api/plugins/upload", { method: "POST", headers: { cookie }, body: form });
      };
      expect((await upload()).status).toBe(200);
      const installedId = "avatar-series-cus001/cus001";
      const installed = getAvatarSeries(installedId);
      // 本机空着就用包里的 id：建成一样的自定义头像
      expect(faceById(faceId)).toMatchObject({ id: faceId, name: "翻跟斗的火苗", emblem: "小旗子", preset: false });
      expect(faceById(faceId)?.flame).toEqual(CUSTOM_ART);
      expect(installed.characters.map((c) => c.face)).toEqual(["hob", faceId]);
      expect(installed.design?.roles?.map((role) => role.face)).toEqual(["hob", faceId]);
      expect(characterForFace(installed, faceId)?.id).toBe("gen-cus002");
      expect(customFaces()).toHaveLength(1);

      // 更新、卸载都不删自建的头像；重装不重复建
      expect((await app.request("/api/plugins/avatar-series-cus001", { method: "DELETE", headers: { cookie } })).status).toBe(200);
      expect(faceById(faceId)).toMatchObject({ name: "翻跟斗的火苗" });
      expect(customFaces()).toHaveLength(1);
      expect((await upload()).status).toBe(200);
      expect(customFaces()).toHaveLength(1);
      expect(getAvatarSeries(installedId).characters.map((c) => c.face)).toEqual(["hob", faceId]);
    } finally {
      hob.close();
    }
  });

  it("本机已经有一模一样的就用它；包里的 id 撞上别的头像就换一个新的", async () => {
    const hob = makeHob();
    const app = createApp(hob.runtime, { home: hob.home });
    const cookie = await signIn(app);
    try {
      const { faceId } = seedUserSeriesWithCustomFace(hob);
      const { zip } = exportSeriesPlugin(getAvatarSeries("user-cus001"), { imageOf: () => undefined, subjectOf: () => undefined });
      // 把刚建的那个删掉，换成没有 importedFrom 的同样的头像（另一条路建的、内容一模一样），再加一个占着包里 id 的别的头像
      hob.runtime.faces.remove(faceId);
      const same = hob.runtime.faces.create({ name: "翻跟斗的火苗", emblem: "小旗子", flame: CUSTOM_ART });
      expect(same.id).not.toBe(faceId);
      const upload = async () => {
        const form = new FormData();
        form.append("file", new Blob([zip]), "cus.zip");
        return app.request("/api/plugins/upload", { method: "POST", headers: { cookie }, body: form });
      };
      // 先放一个内容一样、id 不同的：装的时候直接用这个，不新建
      expect((await upload()).status).toBe(200);
      expect(customFaces()).toHaveLength(1);
      expect(getAvatarSeries("avatar-series-cus001/cus001").characters.map((c) => c.face)).toEqual(["hob", same.id]);
      expect(faceById(same.id)?.importedFrom).toMatchObject({ pluginId: "avatar-series-cus001", faceId });
      expect((await app.request("/api/plugins/avatar-series-cus001", { method: "DELETE", headers: { cookie } })).status).toBe(200);

      // 换一个场景：包里那个 id 已被别的头像占了
      hob.runtime.faces.save({ ...hob.runtime.faces.face(same.id)!, id: faceId, name: "占位的另一个头像", importedFrom: undefined } as never);
      expect((await upload()).status).toBe(200);
      const installed = getAvatarSeries("avatar-series-cus001/cus001");
      const mapped = installed.characters[1]!.face!;
      expect(mapped).not.toBe(faceId);
      expect(faceById(mapped)).toMatchObject({ name: "翻跟斗的火苗", emblem: "小旗子" });
      expect(faceById(mapped)?.flame).toEqual(CUSTOM_ART);
      expect(faceById(faceId)).toMatchObject({ name: "占位的另一个头像" });
      expect(installed.design?.roles?.[1]?.face).toBe(mapped);
    } finally {
      hob.close();
    }
  });
});
