// 自带系列 / 插件装的系列（有 castDesign）给映射不上的助手生成时走新流程：先给这个助手选角（CAST_PROMPT），
// 再带着基准角色那张图出图；同一个角色的世界用那句共同外观，代表色只落小处；没有这份设计的系列照旧写主体。
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ANIMALS_PIXEL_SERIES, getAvatarSeries, seriesMappings, setExtraAvatarSeries, type PixelAvatarSeries } from "../../shared/avatar-series.ts";
import { displayPicks, pickedAssistantsOf } from "../../shared/avatar-casting.ts";
import { avatarStyleById } from "../../shared/avatar-styles.ts";
import { lookOf } from "../../shared/look.ts";
import type { AvatarGenRun, Assistant } from "../../shared/types.ts";
import { cacheDir } from "../src/config.ts";
import { createApp } from "../src/http.ts";
import { IMAGE_KEY_SECRET } from "../src/image.ts";
import { writeSecret } from "../src/secrets.ts";
import { fakeImageServer, makeHob, text, useLegacySeries, waitFor, type TestHob } from "./helpers.ts";

const WORLD = "同一个 Q 版小幽灵，所有助手都是它，外观一模一样：圆圆的白色身子、一条波浪尾巴。每个助手只有三处不同：围巾用各自的代表色、手里拿着自己的工具、一个搞怪小动作。";
const APPEARANCE = "a small round white ghost with a wavy tail and a little scarf";
const STYLE = avatarStyleById("pixel")!.prompt;

/** 一套自带像素系列（有 castDesign）：角色就是像素动物那 16 个，基准是狮子。 */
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

/** 一个自画道具、标志物还得让模型写的助手（画不出道具名，lookOf 给不出标志物）。 */
function customAssistant(hob: TestHob): string {
  const assistant = hob.runtime.store.assistants().find((entry) => !entry.primary)!;
  const prop = { art: ["................", "......kkkk......", "......khhk......", "......khhk......", "......kkkk......"], pal: { h: "#ffc21a" }, dx: 2 };
  hob.runtime.store.saveAssistant({ ...assistant, sprite: "custom:blue", prop, look: undefined } as unknown as Assistant);
  expect(lookOf(hob.runtime.store.assistant(assistant.id)!)).toEqual({ color: "blue" });
  return assistant.id;
}

async function settled(hob: TestHob, seriesId: string, assistantId: string): Promise<AvatarGenRun> {
  await waitFor(() => hob.runtime.avatarGen.view().runs.some((run) => run.seriesId === seriesId && run.assistantId === assistantId), 20_000);
  const run = hob.runtime.avatarGen.view().runs.find((entry) => entry.seriesId === seriesId && entry.assistantId === assistantId)!;
  await waitFor(() => hob.runtime.avatarGen.run(run.id)!.status !== "running", 30_000);
  return hob.runtime.avatarGen.run(run.id)!;
}

describe("自带系列的助手生成走新流程", () => {
  it("同一个角色的世界：先写标志物、再选角（提示词带世界描述和这个助手的标志物），不写主体；出图用共同外观、小处代表色、夸大标志物，参考图是基准角色", async () => {
    const server = await fakeImageServer(["pixel-pass.png"]);
    const hob = makeHob();
    try {
      imageOn(hob, server.base);
      setExtraAvatarSeries([builtinSeries({ character: APPEARANCE })]);
      const assistantId = customAssistant(hob);
      const prompts: string[] = [];
      hob.faux.setResponses([
        (context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text("小旗子"); },
        (context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text("1|守灯小幽灵|a totally different purple otter with a flat tail|holding a huge lantern"); },
      ]);
      const started = hob.runtime.avatarDesign.generateForAssistant("tide-set", assistantId);
      expect(started.error).toBeUndefined();
      const run = await settled(hob, "tide-set", assistantId);
      expect(run.status).toBe("done");
      expect(run.role).toMatchObject({ assistantId, name: "守灯小幽灵", subject: APPEARANCE, emblem: true });
      // 第一次是给这个助手写标志物，第二次是选角：两段提示词都不是写主体那一套
      expect(prompts).toHaveLength(2);
      expect(prompts[0]).toContain("为一个助手选一个标志物。");
      expect(prompts[1]).toContain("用户想要一套新的头像：");
      expect(prompts[1]).toContain(WORLD);
      expect(prompts[1]).toContain("小旗子");
      expect(prompts[1]).toContain("画风：像素");
      expect(prompts.some((prompt) => prompt.includes("你在为一套头像系列补一个角色。"))).toBe(false);
      // 出图：基准角色那张当参考图（像素系列现画一张放大的 png），没有别的参考图
      expect(server.requests).toHaveLength(1);
      expect(server.requests[0]!.refs).toBe(1);
      expect(existsSync(join(cacheDir(hob.home), "avatar-refs", "tide-set", "lion.png"))).toBe(true);
      const prompt = server.requests[0]!.prompt;
      // 同一个角色：外观存的是那句共同的外观，出图那一行用「同参考图里的角色」；模型写的那句外观不用
      expect(prompt).toContain("Character: the same character as the reference image, same face and body shape.");
      expect(prompt).toContain("The reference image is the lead character of this set. Keep exactly the same art style, line quality, eye design and proportions.");
      expect(prompt).not.toContain("but draw the character described above");
      expect(prompt).not.toContain("purple otter");
      // 代表色只落在蝴蝶结、饰边这类小处
      expect(prompt).toContain("The character's accent color is blue: use it only for small accent details such as a bow, ribbon or trim; the outfit and everything else keeps the character's own colors.");
      // 动作那一行写着标志物，并要求画得夸张地大
      expect(prompt).toContain("Action: holding a huge lantern.");
      expect(prompt).toContain("Draw the held item oversized, about as big as the character, so it stays clear at a tiny size.");
      // 生成好自动换上：详情页这一行显示「生成的」
      const assistants = hob.runtime.store.assistants();
      const mapping = seriesMappings(getAvatarSeries("tide-set"), assistants, { picks: displayPicks(getAvatarSeries("tide-set"), assistants), picked: pickedAssistantsOf(getAvatarSeries("tide-set")) }).find((entry) => entry.assistantId === assistantId);
      expect(mapping).toMatchObject({ characterId: run.id, kind: "generated" });
    } finally {
      setExtraAvatarSeries([]);
      await server.close();
      hob.close();
    }
  }, 60_000);

  it("一群不同角色的系列：新助手的外观就用模型选角写的那句；选角提示词里带上已有的角色（避重复）", async () => {
    const server = await fakeImageServer(["pixel-pass.png"]);
    const hob = makeHob();
    try {
      imageOn(hob, server.base);
      setExtraAvatarSeries([builtinSeries()]);
      const assistant = hob.runtime.store.assistants().find((entry) => !entry.primary && lookOf(entry).emblem)!;
      const prompts: string[] = [];
      hob.faux.setResponses([(context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text("1|铜壳小灯|a small brass robot holding a paper lantern|raising the paper lantern overhead"); }]);
      expect(hob.runtime.avatarDesign.generateForAssistant("tide-set", assistant.id).error).toBeUndefined();
      const run = await settled(hob, "tide-set", assistant.id);
      expect(run.status).toBe("done");
      expect(run.role).toMatchObject({ subject: "a small brass robot holding a paper lantern", emblem: true });
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("用户想要一套新的头像：");
      expect(prompts[0]).toContain("这套里已有这些角色：");
      expect(prompts.some((prompt) => prompt.includes("你在为一套头像系列补一个角色。"))).toBe(false);
      const prompt = server.requests[0]!.prompt;
      expect(prompt).toContain("Character: a small brass robot holding a paper lantern.");
      expect(prompt).toContain("The character's main accent color is slate: use it for the largest colored area that is not the face.");
      expect(prompt).not.toContain("same character as the reference image");
    } finally {
      setExtraAvatarSeries([]);
      await server.close();
      hob.close();
    }
  }, 60_000);

  it("「重新生成」一个老路生成过的角色：走新路（重新选角、带着基准画），不再写主体", async () => {
    const server = await fakeImageServer(["pixel-pass.png"]);
    const hob = makeHob();
    try {
      imageOn(hob, server.base);
      const fake = builtinSeries({ character: APPEARANCE });
      setExtraAvatarSeries([fake]);
      const assistant = hob.runtime.store.assistants().find((entry) => !entry.primary && lookOf(entry).emblem)!;
      // 老路画过的那张：写主体选出来的獭娘，手里没有标志物
      const lion = ANIMALS_PIXEL_SERIES.characters.find((character) => character.id === "lion")!;
      hob.runtime.avatars.save({
        id: "gen-old001",
        seriesId: "tide-set",
        owner: assistant.id,
        createdAt: "2026-01-01T00:00:00.000Z",
        subject: "a purple otter with a flat tail",
        character: { id: "gen-old001", name: "紫獭娘", keywords: [], art: lion.art, pal: lion.pal, eyeBg: lion.eyeBg },
      });
      const prompts: string[] = [];
      hob.faux.setResponses([(context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text("1|夜游小幽灵|a small purple otter|holding a tiny boat"); }]);
      expect(hob.runtime.avatarDesign.generateForAssistant("tide-set", assistant.id).error).toBeUndefined();
      const run = await settled(hob, "tide-set", assistant.id);
      expect(run.status).toBe("done");
      // 走的是选角，不是写主体；外观是这套的共同外观，不是老路的紫獭娘
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("用户想要一套新的头像：");
      expect(prompts.some((prompt) => prompt.includes("你在为一套头像系列补一个角色。"))).toBe(false);
      expect(run.role).toMatchObject({ subject: APPEARANCE, emblem: true });
      expect(server.requests[0]!.prompt).toContain("Character: the same character as the reference image, same face and body shape.");
      expect(server.requests[0]!.prompt).toContain("The reference image is the lead character of this set.");
      // 老的那张还在，没被删掉
      expect(hob.runtime.avatars.character("tide-set", "gen-old001")).toBeTruthy();
    } finally {
      setExtraAvatarSeries([]);
      await server.close();
      hob.close();
    }
  }, 60_000);

  it("只读系列选角失败：记成这个助手的一次失败生成（接口里能拿到原因），不吞掉，重试照常能画", async () => {
    const server = await fakeImageServer(["pixel-pass.png"]);
    const hob = makeHob();
    try {
      imageOn(hob, server.base);
      setExtraAvatarSeries([builtinSeries({ character: APPEARANCE })]);
      const assistant = hob.runtime.store.assistants().find((entry) => !entry.primary && lookOf(entry).emblem)!;
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const generate = () => app.request("/api/avatar-series/design/tide-set/generate", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ assistantId: assistant.id }) });
      // 模型答不上来：选角失败。只读的系列写不回 series.json，就记成这个助手的一次失败生成
      hob.faux.setResponses([text("我不知道。")]);
      expect((await generate()).status).toBe(200);
      await waitFor(() => hob.runtime.avatarGen.view().runs.some((run) => run.seriesId === "tide-set" && run.assistantId === assistant.id && run.status === "failed"), 20_000);
      const view = (await (await app.request("/api/avatar-gen", { headers: { cookie } })).json()) as { runs: AvatarGenRun[] };
      const failed = view.runs.find((run) => run.seriesId === "tide-set" && run.assistantId === assistant.id)!;
      expect(failed).toMatchObject({ status: "failed", assistantId: assistant.id });
      expect(failed.error).toContain("选角失败");
      expect(failed.role).toBeUndefined();
      expect(failed.attempts).toEqual([]);
      // 只读：系列定义没有被改
      expect(existsSync(join(hob.home, "avatars", "tide-set", "series.json"))).toBe(false);
      // 再点一次（页面上失败卡片的「重试」走同一条路）：重新选角，带着基准画出来
      hob.faux.setResponses([text("1|守灯小幽灵|a small round ghost with a lantern|holding a huge lantern")]);
      expect((await generate()).status).toBe(200);
      await waitFor(() => hob.runtime.avatarGen.view().runs.some((run) => run.seriesId === "tide-set" && run.assistantId === assistant.id && run.status === "done"), 30_000);
      expect(server.requests).toHaveLength(1);
      expect(server.requests[0]!.refs).toBe(1);
    } finally {
      setExtraAvatarSeries([]);
      await server.close();
      hob.close();
    }
  }, 60_000);

  it("小鲸鱼（自带、同一个角色）：给自画道具的助手生成时用设计里的世界描述选角，出图拿前端静态目录里基准角色那张当参考", async () => {
    const server = await fakeImageServer(["image-flat-raw.png"]);
    const hob = makeHob();
    try {
      imageOn(hob, server.base);
      const series = getAvatarSeries("whale-girl");
      expect(series.castDesign).toMatchObject({ base: "main", emblem: true });
      const assistantId = customAssistant(hob);
      const prompts: string[] = [];
      hob.faux.setResponses([
        (context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text("小旗子"); },
        (context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text("1|举旗鲸娘|a totally different purple otter with a flat tail|holding a huge flag over her head"); },
      ]);
      expect(hob.runtime.avatarDesign.generateForAssistant("whale-girl", assistantId).error).toBeUndefined();
      const run = await settled(hob, "whale-girl", assistantId);
      expect(run.status).toBe("done");
      expect(run.role).toMatchObject({ subject: series.castDesign!.character, emblem: true });
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain(series.castDesign!.world);
      expect(prompts[1]).toContain("小旗子");
      expect(prompts[1]).toContain("画风：二次元 Q 版");
      expect(prompts.some((prompt) => prompt.includes("你在为一套头像系列补一个角色。"))).toBe(false);
      // 参考图是基准角色那张（web/public/avatars/whale-girl/main.webp）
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
      const emblem = lookOf(assistant).emblem!;
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const prompts: string[] = [];
      hob.faux.setResponses([(context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text("1|搬砖鹅|a gray goose with a flat beak|holding a huge building block"); }]);
      const generated = await app.request("/api/avatar-series/design/animals-pixel/generate", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ assistantId: assistant.id }) });
      expect(generated.status).toBe(200);
      const run = await settled(hob, "animals-pixel", assistant.id);
      expect(run.status).toBe("done");
      expect(run.role).toMatchObject({ assistantId: assistant.id, name: "搬砖鹅", action: "holding a huge building block" });
      // 选角提示词用系列里那句世界描述，不是写主体那一套
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("用户想要一套新的头像：");
      expect(prompts[0]).toContain("每个助手是其中一种动物");
      expect(prompts[0]).toContain(emblem);
      expect(prompts.some((prompt) => prompt.includes("你在为一套头像系列补一个角色。"))).toBe(false);
      // 出图带着基准角色（狮子）那张参考图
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
      // 按新流程调：直接说清楚
      const refused = hob.runtime.avatarDesign.generateForAssistant(id, assistant.id);
      expect(refused.status).toBe(400);
      expect(refused.error).toContain("没有给新助手画头像的设计");
      // 老路：写主体那一段提示词，和以前一样
      const prompts: string[] = [];
      hob.faux.setResponses([(context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text("蓝企鹅\na blue penguin holding a tiny wrench"); }]);
      const started = hob.runtime.avatarGen.start(id, [assistant.id]);
      expect(started.error).toBeUndefined();
      await settled(hob, id, assistant.id);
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

  it("给 assistantIds：有设计的系列（小鲸鱼）走新流程（接口不马上有 run），老系列照旧写主体、马上有一个 run", async () => {
    const server = await fakeImageServer(["image-flat-raw.png", "pixel-pass.png"]);
    const hob = makeHob();
    try {
      imageOn(hob, server.base);
      const { app, headers } = await cookies(hob);
      const assistant = hob.runtime.store.assistants().find((entry) => !entry.primary && lookOf(entry).emblem)!;
      const prompts: string[] = [];
      hob.faux.setResponses([(context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text("1|望潮鲸娘|a totally different purple otter|holding a huge sign board"); }]);
      const generated = await app.request("/api/avatar-gen", { method: "POST", headers, body: JSON.stringify({ seriesId: "whale-girl", assistantIds: [assistant.id] }) });
      expect(generated.status).toBe(200);
      expect(((await generated.json()) as { runs: AvatarGenRun[] }).runs).toEqual([]);
      const run = await settled(hob, "whale-girl", assistant.id);
      expect(run.status).toBe("done");
      expect(run.role).toMatchObject({ name: "望潮鲸娘", subject: getAvatarSeries("whale-girl").castDesign!.character });
      expect(prompts[0]).toContain("用户想要一套新的头像：");
      expect(prompts[0]).toContain("同一个 Q 版二次元鲸鱼娘");
      expect(server.requests[0]!.refs).toBe(1);

      // 老系列：照旧写主体，马上排一个 run 回来
      const legacy = useLegacySeries(hob, ANIMALS_PIXEL_SERIES);
      const subjects: string[] = [];
      hob.faux.setResponses([(context: { messages: { content: unknown }[] }) => { subjects.push(String(context.messages.at(-1)?.content)); return text("黄仓鼠\na yellow hamster with a tiny spoon"); }]);
      const old = await app.request("/api/avatar-gen", { method: "POST", headers, body: JSON.stringify({ seriesId: legacy, assistantIds: [assistant.id] }) });
      expect(old.status).toBe(200);
      const started = (await old.json()) as { runs: AvatarGenRun[] };
      expect(started.runs).toHaveLength(1);
      const oldRun = await settled(hob, legacy, assistant.id);
      expect(oldRun.status).toBe("done");
      expect(oldRun.subject).toBe("a yellow hamster with a tiny spoon");
      expect(subjects[0]).toContain("你在为一套头像系列补一个角色。");
      // 老系列没有设计：参考图用模板里的 3 个角色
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
      // 一次选角就失败了的 run（只读系列会记成这个助手的一次失败生成）
      const failed = hob.runtime.avatarGen.recordFailure("animals-flat", assistant.id, assistant.name, "选角失败：模型没有回答");
      const prompts: string[] = [];
      hob.faux.setResponses([(context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text("1|抱碗獾|a gray badger with a round bowl|holding a huge round bowl"); }]);
      const retried = await app.request(`/api/avatar-gen/${failed.id}/retry`, { method: "POST", headers, body: "{}" });
      expect(retried.status).toBe(200);
      // 新流程要先选角，新的 run 稍后才出现：这里回的是被重试的那一次
      expect(((await retried.json()) as { run: AvatarGenRun }).run.id).toBe(failed.id);
      // 选角完才开始出图：等一个新的 run 出来并画完
      await waitFor(() => hob.runtime.avatarGen.view().runs.some((entry) => entry.seriesId === "animals-flat" && entry.assistantId === assistant.id && entry.id !== failed.id && entry.status === "done"), 30_000);
      const run = hob.runtime.avatarGen.view().runs.find((entry) => entry.seriesId === "animals-flat" && entry.assistantId === assistant.id && entry.id !== failed.id)!;
      expect(run.status).toBe("done");
      expect(run.role).toMatchObject({ name: "抱碗獾" });
      expect(prompts[0]).toContain("用户想要一套新的头像：");
      // 动物这套是一群不同的角色：带基准的狮子当参考，外观用选角写的那句
      expect(server.requests[0]!.refs).toBe(1);
      expect(server.requests[0]!.prompt).toContain("Character: a gray badger with a round bowl.");
      expect(server.requests[0]!.prompt).toContain("The reference image is the lead character of this set.");

      // 老系列：重试照旧写主体，马上开一个新的 run
      const legacy = useLegacySeries(hob, ANIMALS_PIXEL_SERIES);
      const oldFailed = hob.runtime.avatarGen.recordFailure(legacy, assistant.id, assistant.name, "写主体失败");
      const subjects: string[] = [];
      hob.faux.setResponses([(context: { messages: { content: unknown }[] }) => { subjects.push(String(context.messages.at(-1)?.content)); return text("灰獭\na gray otter with a tiny basket"); }]);
      const oldRetry = await app.request(`/api/avatar-gen/${oldFailed.id}/retry`, { method: "POST", headers, body: "{}" });
      expect(oldRetry.status).toBe(200);
      const again = (await oldRetry.json()) as { run: AvatarGenRun };
      expect(again.run.id).not.toBe(oldFailed.id);
      expect(again.run.status).toBe("running");
      await settled(hob, legacy, assistant.id);
      expect(subjects[0]).toContain("你在为一套头像系列补一个角色。");
    } finally {
      await server.close();
      hob.close();
    }
  }, 60_000);
});
