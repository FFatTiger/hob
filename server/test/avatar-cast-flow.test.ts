// 自带系列 / 插件装的系列（有 castDesign）缺图时走新流程：先给这个头像选角（CAST_PROMPT），
// 再带着基准那张图出图；同一个角色的世界用那句共同外观，代表色只落小处；没有这份设计的系列照旧写主体。
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ANIMALS_PIXEL_SERIES, characterForFace, getAvatarSeries, setExtraAvatarSeries, type PixelAvatarSeries } from "../../shared/avatar-series.ts";
import { avatarStyleById } from "../../shared/avatar-styles.ts";
import { faceById } from "../../shared/faces.ts";
import { lookOf } from "../../shared/look.ts";
import { parseSprite } from "../../shared/sprites.ts";
import type { AvatarGenRun, Assistant } from "../../shared/types.ts";
import { cacheDir } from "../src/config.ts";
import { createApp } from "../src/http.ts";
import { IMAGE_KEY_SECRET } from "../src/image.ts";
import { writeSecret } from "../src/secrets.ts";
import { fakeImageServer, makeHob, text, useLegacySeries, waitFor, type TestHob } from "./helpers.ts";

const WORLD = "同一个 Q 版小幽灵，所有助手都是它，外观一模一样：圆圆的白色身子、一条波浪尾巴。每个助手只有三处不同：围巾用各自的代表色、手里拿着自己的工具、一个搞怪小动作。";
const APPEARANCE = "a small round white ghost with a wavy tail and a little scarf";
const STYLE = avatarStyleById("pixel")!.prompt;

/** 一套自带像素系列（有 castDesign）：图就是像素动物那 16 个，基准是狮子。 */
function builtinSeries(options: { character?: string } = {}): PixelAvatarSeries {
  const base = JSON.parse(JSON.stringify(ANIMALS_PIXEL_SERIES)) as PixelAvatarSeries;
  return {
    ...base,
    id: "tide-set",
    name: "潮汐小幽灵",
    cast: undefined,
    generation: { ...base.generation!, refs: [] },
    castDesign: {
      world: WORLD,
      style: STYLE,
      ...(options.character ? { character: options.character } : {}),
      base: "lion",
      emblem: true,
    },
  };
}

function imageOn(hob: TestHob, baseUrl: string): void {
  hob.runtime.settings.setImage(hob.runtime.settings.get().revision, { source: "openai", baseUrl, model: "test-image" });
  writeSecret(hob.home, IMAGE_KEY_SECRET, "test-key");
}

const faceOf = (assistant: Pick<Assistant, "sprite">) => parseSprite(assistant.sprite)?.face!;

/** 一个自画道具、标志物还得让模型写的头像（画不出道具名，face.emblem 没有）。 */
function customFace(hob: TestHob): { assistantId: string; face: string } {
  const assistant = hob.runtime.store.assistants().find((entry) => !entry.primary)!;
  const prop = { art: ["................", "......kkkk......", "......khhk......", "......khhk......", "......kkkk......"], pal: { h: "#ffc21a" }, dx: 2 };
  const face = hob.runtime.faces.create({ name: "自画", flame: prop, createdBy: assistant.id });
  hob.runtime.store.saveAssistant({ ...assistant, sprite: `${face.id}:blue` } as Assistant);
  expect(lookOf(hob.runtime.store.assistant(assistant.id)!)).toEqual({ color: "blue" });
  expect(faceById(face.id)?.emblem).toBeUndefined();
  return { assistantId: assistant.id, face: face.id };
}

async function settled(hob: TestHob, seriesId: string, face: string): Promise<AvatarGenRun> {
  await waitFor(() => hob.runtime.avatarGen.view().runs.some((run) => run.seriesId === seriesId && run.face === face), 20_000);
  const run = hob.runtime.avatarGen.view().runs.find((entry) => entry.seriesId === seriesId && entry.face === face)!;
  await waitFor(() => hob.runtime.avatarGen.run(run.id)!.status !== "running", 30_000);
  return hob.runtime.avatarGen.run(run.id)!;
}

describe("自带系列缺图时走新流程", () => {
  it("同一个角色的世界：先写标志物、再选角（提示词带世界描述和这个头像的标志物），不写主体；出图用共同外观、小处代表色、夸大标志物", async () => {
    const server = await fakeImageServer(["pixel-pass.png"]);
    const hob = makeHob();
    try {
      imageOn(hob, server.base);
      setExtraAvatarSeries([builtinSeries({ character: APPEARANCE })]);
      const { face } = customFace(hob);
      const prompts: string[] = [];
      hob.faux.setResponses([
        (context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text("小旗子"); },
        (context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text("1|守灯小幽灵|a totally different purple otter with a flat tail|holding a huge lantern"); },
      ]);
      const started = hob.runtime.avatarDesign.generateForFace("tide-set", face);
      expect(started.error).toBeUndefined();
      const run = await settled(hob, "tide-set", face);
      expect(run.status).toBe("done");
      expect(run.role).toMatchObject({ face, name: "守灯小幽灵", subject: APPEARANCE, emblem: true });
      // 第一次是给这个头像写标志物，第二次是选角：两段提示词都不是写主体那一套
      expect(prompts).toHaveLength(2);
      expect(prompts[0]).toContain("为一个助手选一个标志物。");
      expect(prompts[1]).toContain("用户想要一套新的头像：");
      expect(prompts[1]).toContain(WORLD);
      expect(prompts[1]).toContain("小旗子");
      expect(prompts[1]).toContain("画风：像素");
      expect(prompts.some((prompt) => prompt.includes("你在为一套头像系列补一个角色。"))).toBe(false);
      // 出图：基准那张当参考图（像素系列现画一张放大的 png），没有别的参考图
      expect(server.requests).toHaveLength(1);
      expect(server.requests[0]!.refs).toBe(1);
      expect(existsSync(join(cacheDir(hob.home), "avatar-refs", "tide-set", "lion.png"))).toBe(true);
      const prompt = server.requests[0]!.prompt;
      expect(prompt).toContain("Character: the same character as the reference image, same face and body shape.");
      expect(prompt).toContain("The reference image is the lead character of this set. Keep exactly the same art style, line quality, eye design and proportions.");
      expect(prompt).not.toContain("but draw the character described above");
      expect(prompt).not.toContain("purple otter");
      expect(prompt).toContain("The character's accent color is blue: use it only for small accent details such as a bow, ribbon or trim; the outfit and everything else keeps the character's own colors.");
      expect(prompt).toContain("Action: holding a huge lantern.");
      expect(prompt).toContain("Draw the held item oversized, about as big as the character, so it stays clear at a tiny size.");
      // 生成好按头像存：这个头像在这一套里有图了
      expect(characterForFace(getAvatarSeries("tide-set"), face)?.id).toBe(run.id);
    } finally {
      setExtraAvatarSeries([]);
      await server.close();
      hob.close();
    }
  }, 60_000);

  it("一群不同角色的系列：这个头像的外观就用模型选角写的那句；选角提示词里带上已有的角色（避重复）", async () => {
    const server = await fakeImageServer(["pixel-pass.png"]);
    const hob = makeHob();
    try {
      imageOn(hob, server.base);
      setExtraAvatarSeries([builtinSeries()]);
      const assistant = hob.runtime.store.assistants().find((entry) => !entry.primary && lookOf(entry).emblem)!;
      const face = faceOf(assistant);
      const prompts: string[] = [];
      hob.faux.setResponses([(context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text("1|铜壳小灯|a small brass robot holding a paper lantern|raising the paper lantern overhead"); }]);
      expect(hob.runtime.avatarDesign.generateForFace("tide-set", face).error).toBeUndefined();
      const run = await settled(hob, "tide-set", face);
      expect(run.status).toBe("done");
      expect(run.role).toMatchObject({ face, subject: "a small brass robot holding a paper lantern", emblem: true });
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("用户想要一套新的头像：");
      expect(prompts[0]).toContain("这套里已有这些角色：");
      expect(prompts.some((prompt) => prompt.includes("你在为一套头像系列补一个角色。"))).toBe(false);
      const prompt = server.requests[0]!.prompt;
      expect(prompt).toContain("Character: a small brass robot holding a paper lantern.");
      // 代表色跟着用这个头像的助手
      expect(prompt).toContain(`The character's main accent color is ${lookOf(assistant).color}: use it for the largest colored area that is not the face.`);
      expect(prompt).not.toContain("same character as the reference image");
    } finally {
      setExtraAvatarSeries([]);
      await server.close();
      hob.close();
    }
  }, 60_000);

  it("「重新生成」一个老路画过的：走新路（重新选角、带着基准画），不再写主体", async () => {
    const server = await fakeImageServer(["pixel-pass.png"]);
    const hob = makeHob();
    try {
      imageOn(hob, server.base);
      setExtraAvatarSeries([builtinSeries({ character: APPEARANCE })]);
      const assistant = hob.runtime.store.assistants().find((entry) => !entry.primary && lookOf(entry).emblem)!;
      const face = faceOf(assistant);
      const lion = ANIMALS_PIXEL_SERIES.characters.find((character) => character.id === "lion")!;
      hob.runtime.avatars.save({
        id: "gen-old001",
        seriesId: "tide-set",
        face,
        createdAt: "2026-01-01T00:00:00.000Z",
        subject: "a purple otter with a flat tail",
        character: { id: "gen-old001", name: "紫獭娘", keywords: [], face, art: lion.art, pal: lion.pal, eyeBg: lion.eyeBg },
      });
      const prompts: string[] = [];
      hob.faux.setResponses([(context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text("1|夜游小幽灵|a small purple otter|holding a tiny boat"); }]);
      expect(hob.runtime.avatarDesign.generateForFace("tide-set", face).error).toBeUndefined();
      const run = await settled(hob, "tide-set", face);
      expect(run.status).toBe("done");
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("用户想要一套新的头像：");
      expect(prompts.some((prompt) => prompt.includes("你在为一套头像系列补一个角色。"))).toBe(false);
      expect(run.role).toMatchObject({ subject: APPEARANCE, emblem: true });
      expect(server.requests[0]!.prompt).toContain("Character: the same character as the reference image, same face and body shape.");
      // 重画替换了同一个头像的旧图（一个头像在一套里只留一张）
      expect(characterForFace(getAvatarSeries("tide-set"), face)?.id).toBe(run.id);
    } finally {
      setExtraAvatarSeries([]);
      await server.close();
      hob.close();
    }
  }, 60_000);

  it("只读系列选角失败：记成这个头像的一次失败生成（接口里能拿到原因），重试照常能画", async () => {
    const server = await fakeImageServer(["pixel-pass.png"]);
    const hob = makeHob();
    try {
      imageOn(hob, server.base);
      setExtraAvatarSeries([builtinSeries({ character: APPEARANCE })]);
      const assistant = hob.runtime.store.assistants().find((entry) => !entry.primary && lookOf(entry).emblem)!;
      const face = faceOf(assistant);
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const generate = () => app.request("/api/avatar-series/design/tide-set/generate", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ face }) });
      // 模型答不上来：选角失败。只读的系列写不回 series.json，就记成这个头像的一次失败生成
      hob.faux.setResponses([text("我不知道。")]);
      expect((await generate()).status).toBe(200);
      await waitFor(() => hob.runtime.avatarGen.view().runs.some((run) => run.seriesId === "tide-set" && run.face === face && run.status === "failed"), 20_000);
      const view = (await (await app.request("/api/avatar-gen", { headers: { cookie } })).json()) as { runs: AvatarGenRun[] };
      const failed = view.runs.find((run) => run.seriesId === "tide-set" && run.face === face)!;
      expect(failed).toMatchObject({ status: "failed", face });
      expect(failed.error).toContain("选角失败");
      expect(failed.role).toBeUndefined();
      expect(failed.attempts).toEqual([]);
      expect(existsSync(join(hob.home, "avatars", "tide-set", "series.json"))).toBe(false);
      // 再点一次（失败卡片的「重试」走同一条路）：重新选角，带着基准画出来
      hob.faux.setResponses([text("1|守灯小幽灵|a small round ghost with a lantern|holding a huge lantern")]);
      expect((await generate()).status).toBe(200);
      await waitFor(() => hob.runtime.avatarGen.view().runs.some((run) => run.seriesId === "tide-set" && run.face === face && run.status === "done"), 30_000);
      expect(server.requests).toHaveLength(1);
      expect(server.requests[0]!.refs).toBe(1);
    } finally {
      setExtraAvatarSeries([]);
      await server.close();
      hob.close();
    }
  }, 60_000);

  it("小鲸鱼（自带、同一个角色）：给自画头像生成时用设计里的世界描述选角，出图拿前端静态目录里基准那张当参考", async () => {
    const server = await fakeImageServer(["image-flat-raw.png"]);
    const hob = makeHob();
    try {
      imageOn(hob, server.base);
      const series = getAvatarSeries("whale-girl");
      expect(series.castDesign).toMatchObject({ base: "main", emblem: true });
      const { face } = customFace(hob);
      const prompts: string[] = [];
      hob.faux.setResponses([
        (context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text("小旗子"); },
        (context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text("1|举旗鲸娘|a totally different purple otter with a flat tail|holding a huge flag over her head"); },
      ]);
      expect(hob.runtime.avatarDesign.generateForFace("whale-girl", face).error).toBeUndefined();
      const run = await settled(hob, "whale-girl", face);
      expect(run.status).toBe("done");
      expect(run.role).toMatchObject({ subject: series.castDesign!.character, emblem: true });
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain(series.castDesign!.world);
      expect(prompts[1]).toContain("小旗子");
      expect(prompts[1]).toContain("画风：二次元 Q 版");
      expect(prompts.some((prompt) => prompt.includes("你在为一套头像系列补一个角色。"))).toBe(false);
      expect(server.requests[0]!.refs).toBe(1);
      const prompt = server.requests[0]!.prompt;
      expect(prompt).toContain(`Style: ${series.castDesign!.style}`);
      expect(prompt).toContain("Character: the same character as the reference image, same face and body shape.");
      expect(prompt).toContain("use it only for small accent details such as a bow, ribbon or trim");
      expect(prompt).toContain("Action: holding a huge flag over her head.");
      expect(prompt).toContain("Draw the held item oversized, about as big as the character");
      expect(prompt).not.toContain("purple otter");
      expect(prompt).not.toContain("#FF00FF");
    } finally {
      await server.close();
      hob.close();
    }
  }, 60_000);

  it("动物这套也有设计：详情页生成先选角（世界描述里写明是一群不同的动物），出图带着基准的狮子", async () => {
    const server = await fakeImageServer(["pixel-pass.png"]);
    const hob = makeHob();
    try {
      imageOn(hob, server.base);
      const assistant = hob.runtime.store.assistants().find((entry) => !entry.primary && lookOf(entry).emblem)!;
      const face = faceOf(assistant);
      const emblem = lookOf(assistant).emblem!;
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const prompts: string[] = [];
      hob.faux.setResponses([(context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text("1|搬砖鹅|a gray goose with a flat beak|holding a huge building block"); }]);
      const generated = await app.request("/api/avatar-series/design/animals-pixel/generate", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ face }) });
      expect(generated.status).toBe(200);
      const run = await settled(hob, "animals-pixel", face);
      expect(run.status).toBe("done");
      expect(run.role).toMatchObject({ face, name: "搬砖鹅", action: "holding a huge building block" });
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("用户想要一套新的头像：");
      expect(prompts[0]).toContain("每个助手是其中一种动物");
      expect(prompts[0]).toContain(emblem);
      expect(prompts.some((prompt) => prompt.includes("你在为一套头像系列补一个角色。"))).toBe(false);
      expect(server.requests).toHaveLength(1);
      expect(server.requests[0]!.refs).toBe(1);
      expect(existsSync(join(cacheDir(hob.home), "avatar-refs", "animals-pixel", "lion.png"))).toBe(true);
      expect(server.requests[0]!.prompt).toContain("Character: a gray goose with a flat beak.");
    } finally {
      await server.close();
      hob.close();
    }
  }, 60_000);

  it("没有这份设计的老系列：照旧写主体；按新流程调用会明确说这套没有设计", async () => {
    const server = await fakeImageServer(["pixel-pass.png"]);
    const hob = makeHob();
    try {
      imageOn(hob, server.base);
      const id = useLegacySeries(hob, ANIMALS_PIXEL_SERIES);
      const assistant = hob.runtime.store.assistants().find((entry) => !entry.primary)!;
      const face = faceOf(assistant);
      const refused = hob.runtime.avatarDesign.generateForFace(id, face);
      expect(refused.status).toBe(400);
      expect(refused.error).toContain("没有给头像画图的设计");
      const prompts: string[] = [];
      hob.faux.setResponses([(context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text("蓝企鹅\na blue penguin holding a tiny wrench"); }]);
      const started = hob.runtime.avatarGen.start(id, [face]);
      expect(started.error).toBeUndefined();
      await settled(hob, id, face);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("你在为一套头像系列补一个角色。");
      expect(prompts[0]).toContain("系列：老系列。");
      expect(server.requests[0]!.prompt).toContain("a blue penguin holding a tiny wrench");
    } finally {
      await server.close();
      hob.close();
    }
  }, 60_000);
});

describe("POST /api/avatar-gen 和重试也走同一条路", () => {
  async function cookies(hob: TestHob): Promise<{ app: ReturnType<typeof createApp>; headers: Record<string, string> }> {
    const app = createApp(hob.runtime, { home: hob.home });
    const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    return { app, headers: { cookie, "content-type": "application/json" } };
  }

  it("给 faces：有设计的系列走新流程（接口不马上有 run），老系列照旧写主体、马上有一个 run", async () => {
    const server = await fakeImageServer(["image-flat-raw.png", "pixel-pass.png"]);
    const hob = makeHob();
    try {
      imageOn(hob, server.base);
      const { app, headers } = await cookies(hob);
      const assistant = hob.runtime.store.assistants().find((entry) => !entry.primary && lookOf(entry).emblem)!;
      const face = faceOf(assistant);
      const prompts: string[] = [];
      hob.faux.setResponses([(context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text("1|望潮鲸娘|a totally different purple otter|holding a huge sign board"); }]);
      const generated = await app.request("/api/avatar-gen", { method: "POST", headers, body: JSON.stringify({ seriesId: "whale-girl", faces: [face] }) });
      expect(generated.status).toBe(200);
      expect(((await generated.json()) as { runs: AvatarGenRun[] }).runs).toEqual([]);
      const run = await settled(hob, "whale-girl", face);
      expect(run.status).toBe("done");
      expect(run.role).toMatchObject({ name: "望潮鲸娘", subject: getAvatarSeries("whale-girl").castDesign!.character });
      expect(prompts[0]).toContain("用户想要一套新的头像：");
      expect(prompts[0]).toContain("同一个 Q 版二次元鲸鱼娘");
      expect(server.requests[0]!.refs).toBe(1);

      // 老系列：照旧写主体，马上排一个 run 回来
      const legacy = useLegacySeries(hob, ANIMALS_PIXEL_SERIES);
      const subjects: string[] = [];
      hob.faux.setResponses([(context: { messages: { content: unknown }[] }) => { subjects.push(String(context.messages.at(-1)?.content)); return text("黄仓鼠\na yellow hamster with a tiny spoon"); }]);
      const old = await app.request("/api/avatar-gen", { method: "POST", headers, body: JSON.stringify({ seriesId: legacy, faces: [face] }) });
      expect(old.status).toBe(200);
      const started = (await old.json()) as { runs: AvatarGenRun[] };
      expect(started.runs).toHaveLength(1);
      const oldRun = await settled(hob, legacy, face);
      expect(oldRun.status).toBe("done");
      expect(oldRun.subject).toBe("a yellow hamster with a tiny spoon");
      expect(subjects[0]).toContain("你在为一套头像系列补一个角色。");
      expect(server.requests[1]!.refs).toBe(3);
    } finally {
      await server.close();
      hob.close();
    }
  }, 60_000);

  it("失败后重试：有设计的系列重新走选角、带着基准画；老系列照旧重新写主体", async () => {
    const server = await fakeImageServer(["image-flat-raw.png", "pixel-pass.png"]);
    const hob = makeHob();
    try {
      imageOn(hob, server.base);
      const { app, headers } = await cookies(hob);
      const assistant = hob.runtime.store.assistants().find((entry) => !entry.primary && lookOf(entry).emblem)!;
      const face = faceOf(assistant);
      const failed = hob.runtime.avatarGen.recordFailure("animals-flat", face, assistant.name, "选角失败：模型没有回答");
      const prompts: string[] = [];
      hob.faux.setResponses([(context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text("1|抱碗獾|a gray badger with a round bowl|holding a huge round bowl"); }]);
      const retried = await app.request(`/api/avatar-gen/${failed.id}/retry`, { method: "POST", headers, body: "{}" });
      expect(retried.status).toBe(200);
      expect(((await retried.json()) as { run: AvatarGenRun }).run.id).toBe(failed.id);
      await waitFor(() => hob.runtime.avatarGen.view().runs.some((entry) => entry.seriesId === "animals-flat" && entry.face === face && entry.id !== failed.id && entry.status === "done"), 30_000);
      const run = hob.runtime.avatarGen.view().runs.find((entry) => entry.seriesId === "animals-flat" && entry.face === face && entry.id !== failed.id)!;
      expect(run.status).toBe("done");
      expect(run.role).toMatchObject({ name: "抱碗獾" });
      expect(prompts[0]).toContain("用户想要一套新的头像：");
      expect(server.requests[0]!.refs).toBe(1);
      expect(server.requests[0]!.prompt).toContain("Character: a gray badger with a round bowl.");
      expect(server.requests[0]!.prompt).toContain("The reference image is the lead character of this set.");

      // 老系列：重试照旧写主体，马上开一个新的 run
      const legacy = useLegacySeries(hob, ANIMALS_PIXEL_SERIES);
      const oldFailed = hob.runtime.avatarGen.recordFailure(legacy, face, assistant.name, "写主体失败");
      const subjects: string[] = [];
      hob.faux.setResponses([(context: { messages: { content: unknown }[] }) => { subjects.push(String(context.messages.at(-1)?.content)); return text("灰獭\na gray otter with a tiny basket"); }]);
      const oldRetry = await app.request(`/api/avatar-gen/${oldFailed.id}/retry`, { method: "POST", headers, body: "{}" });
      expect(oldRetry.status).toBe(200);
      const again = (await oldRetry.json()) as { run: AvatarGenRun };
      expect(again.run.id).not.toBe(oldFailed.id);
      expect(again.run.status).toBe("running");
      await settled(hob, legacy, face);
      expect(subjects[0]).toContain("你在为一套头像系列补一个角色。");
    } finally {
      await server.close();
      hob.close();
    }
  }, 60_000);
});

// 让测试文件里用得到、但这里故意不用的类型仍被看一眼
