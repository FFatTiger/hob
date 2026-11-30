import { describe, expect, it } from "vitest";
import { characterForFace, getAvatarSeries, renderAvatar } from "../../shared/avatar-series.ts";
import { DUTY_SLOTS } from "../../shared/avatar-cast.ts";
import { faceById } from "../../shared/faces.ts";
import { COLOR_IDS, PROPS, PROP_IDS, parseSprite } from "../../shared/sprites.ts";
import type { Assistant } from "../../shared/types.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { buildAdminTools } from "../src/admin-tools.ts";
import { IMAGE_KEY_SECRET } from "../src/image.ts";
import { writeSecret } from "../src/secrets.ts";
import { fakeImageServer, makeHob, text, waitFor, type TestHob } from "./helpers.ts";

type Result = { isError?: boolean; text: string };

async function run(hob: TestHob, assistantId: string, args: Record<string, unknown>): Promise<Result> {
  const tool = buildRouterTools(hob.runtime, assistantId).find((item) => item.name === "set_avatar")!;
  const result = (await tool.execute("call", args)) as { content: { text: string }[]; isError?: boolean };
  return { isError: result.isError, text: result.content.map((block) => block.text).join("\n") };
}

function use(hob: TestHob, seriesId: string): void {
  hob.runtime.settings.patch(hob.runtime.settings.get().revision, { general: { avatarSeries: seriesId } });
}

const nonPrimary = (hob: TestHob): Assistant => hob.runtime.store.assistants().find((a) => !a.primary)!;
const spriteOf = (hob: TestHob, id: string) => hob.runtime.store.assistant(id)!.sprite;
const faceOf = (hob: TestHob, id: string) => parseSprite(spriteOf(hob, id))?.face;

describe("set_avatar：三种用法", () => {
  it("sprite：任何系列下都能换头像（换的是助手指向的头像），返回「已更换头像。」", async () => {
    const hob = makeHob();
    try {
      use(hob, "animals-pixel");
      const po = nonPrimary(hob);
      const result = await run(hob, "hob", { sprite: "page", assistant: po.id });
      expect(result.isError).toBeUndefined();
      expect(result.text).toBe("已更换头像。");
      expect(faceOf(hob, po.id)).toBe("page");
      // 换成 page 以后，这一套里取到的是猫
      expect(characterForFace(getAvatarSeries("animals-pixel"), "page")?.id).toBe("cat");
      expect(hob.runtime.router.items("hob").items.some((item) => item.kind === "note" && item.text?.includes("已更换头像"))).toBe(true);
    } finally {
      hob.close();
    }
  });

  it("character：当前这一套里某张图的 id → 换成那张图对应的头像；工具说明里列着这一套的图", async () => {
    const hob = makeHob();
    try {
      use(hob, "animals-pixel");
      const tool = buildRouterTools(hob.runtime, "hob").find((item) => item.name === "set_avatar")!;
      const schema = JSON.stringify(tool.parameters);
      expect(schema).toContain("lion 狮子、cat 猫、dog 狗");
      const po = nonPrimary(hob);
      const result = await run(hob, "hob", { character: "owl", assistant: po.id });
      expect(result.isError).toBeUndefined();
      expect(result.text).toBe("已换成「猫头鹰」这个头像。");
      // 猫头鹰那张图是脸为 book 的那个头像
      expect(faceOf(hob, po.id)).toBe(DUTY_SLOTS.find((slot) => slot.id === "research")!.face);
      expect(characterForFace(getAvatarSeries("animals-pixel"), faceOf(hob, po.id))?.id).toBe("owl");
    } finally {
      hob.close();
    }
  });

  it("generate：新做一个自定义头像、指过去、开始画；选角用这个头像的助手名和标志物，生成好按头像存", async () => {
    const server = await fakeImageServer(["pixel-pass.png"]);
    const hob = makeHob();
    try {
      use(hob, "animals-pixel");
      // 标志物由后台写，会抢先吃掉假模型的回答：这里只测画图，关掉它
      hob.runtime.assistantLook.autoWrite = false;
      hob.runtime.settings.setImage(hob.runtime.settings.get().revision, { source: "openai", baseUrl: server.base, model: "test-image" });
      writeSecret(hob.home, IMAGE_KEY_SECRET, "test-key");
      const prompts: string[] = [];
      hob.faux.setResponses([text("小台灯"), (context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text("1|贴纸企鹅|a small blue penguin|holding a huge sticky note"); }]);
      const po = nonPrimary(hob);
      const before = faceOf(hob, po.id);
      const result = await run(hob, "hob", { generate: true, assistant: po.id });
      expect(result.isError).toBeUndefined();
      expect(result.text).toContain("已换成新头像，已开始画它在「像素动物」里的图");
      // 新做了一个自定义头像，助手指向它
      const created = faceOf(hob, po.id)!;
      expect(created).not.toBe(before);
      expect(faceById(created)).toMatchObject({ preset: false, createdBy: po.id, name: `${po.name}的头像` });
      // 画的是这个头像：跑起来以后 run 上带着这个 face
      await waitFor(() => hob.runtime.avatarGen.view().runs.some((entry) => entry.seriesId === "animals-pixel" && entry.face === created), 20_000);
      const gen = hob.runtime.avatarGen.view().runs.find((entry) => entry.seriesId === "animals-pixel" && entry.face === created)!;
      expect(gen).toMatchObject({ seriesId: "animals-pixel", face: created, auto: true });
      // 先给这个新头像写标志物，再调选角提示词（世界描述、这个头像的助手的名字和标志物），不是写主体的那一段
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("用户想要一套新的头像：");
      expect(prompts[0]).toContain("每个助手是其中一种动物");
      expect(prompts[0]).toContain(po.name);
      expect(prompts[0]).toContain("小台灯");
      expect(prompts[0]).not.toContain("你在为一套头像系列补一个角色。");
      expect(gen.role).toMatchObject({ face: created, name: "贴纸企鹅", subject: "a small blue penguin", action: "holding a huge sticky note" });
      await waitFor(() => hob.runtime.avatarGen.run(gen.id)!.status !== "running", 20_000);
      expect(hob.runtime.avatarGen.run(gen.id)!.status).toBe("done");
      // 生成好按头像存：这个自定义头像在这套里有图了，用它的助手换上
      expect(characterForFace(getAvatarSeries("animals-pixel"), created)?.id).toBe(gen.id);
      expect(server.requests).toHaveLength(1);
      expect(server.requests[0]!.refs).toBe(1);
      expect(server.requests[0]!.prompt).toContain("Character: a small blue penguin.");
    } finally {
      await server.close();
      hob.close();
    }
  }, 60_000);

  it("generate：小鲸鱼（同一个角色）也走新流程：选角用系列里的世界描述，出图用共同外观和小处代表色，动作里有标志物", async () => {
    const server = await fakeImageServer(["image-flat-raw.png"]);
    const hob = makeHob();
    try {
      use(hob, "whale-girl");
      hob.runtime.assistantLook.autoWrite = false;
      hob.runtime.settings.setImage(hob.runtime.settings.get().revision, { source: "openai", baseUrl: server.base, model: "test-image" });
      writeSecret(hob.home, IMAGE_KEY_SECRET, "test-key");
      const series = getAvatarSeries("whale-girl");
      const prompts: string[] = [];
      hob.faux.setResponses([text("小台灯"), (context: { messages: { content: unknown }[] }) => { prompts.push(String(context.messages.at(-1)?.content)); return text("1|举牌鲸娘|a totally different purple otter with a flat tail|holding a huge sticky note over her head"); }]);
      const po = nonPrimary(hob);
      const started = await run(hob, "hob", { generate: true, assistant: po.id });
      expect(started.isError).toBeUndefined();
      const created = faceOf(hob, po.id)!;
      await waitFor(() => hob.runtime.avatarGen.view().runs.some((run) => run.seriesId === "whale-girl" && run.face === created), 20_000);
      const gen = hob.runtime.avatarGen.view().runs.find((run) => run.seriesId === "whale-girl" && run.face === created)!;
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain(series.castDesign!.world);
      expect(prompts[0]).not.toContain("你在为一套头像系列补一个角色。");
      await waitFor(() => hob.runtime.avatarGen.run(gen.id)!.status !== "running", 20_000);
      expect(hob.runtime.avatarGen.run(gen.id)!.status).toBe("done");
      expect(server.requests[0]!.refs).toBe(1);
      const prompt = server.requests[0]!.prompt;
      expect(prompt).toContain("Character: the same character as the reference image, same face and body shape.");
      expect(prompt).toContain("use it only for small accent details such as a bow, ribbon or trim");
      expect(prompt).toContain("Action: holding a huge sticky note over her head.");
      expect(prompt).toContain("Draw the held item oversized, about as big as the character");
      expect(prompt).not.toContain("purple otter");
    } finally {
      await server.close();
      hob.close();
    }
  }, 60_000);

  it("火苗系列下换头像：sprite 照旧；character / generate 说清火苗用 sprite", async () => {
    const hob = makeHob();
    try {
      const po = nonPrimary(hob);
      const sprite = await run(hob, "hob", { sprite: "book", assistant: po.id });
      expect(sprite.isError).toBeUndefined();
      expect(sprite.text).toBe("已更换头像。");
      expect(faceOf(hob, po.id)).toBe("book");
      const character = await run(hob, "hob", { character: "page", assistant: po.id });
      expect(character.isError).toBe(true);
      expect(character.text).toBe("当前是火苗系列，这一套里没有可挑的图；用 sprite 换头像。");
      const generate = await run(hob, "hob", { generate: true, assistant: po.id });
      expect(generate.isError).toBe(true);
      expect(generate.text).toContain("火苗系列");
    } finally {
      hob.close();
    }
  });
});

describe("set_avatar：填错了", () => {
  it("三个都没填、填了多个：返回失败，说清该填哪一个", async () => {
    const hob = makeHob();
    try {
      use(hob, "animals-pixel");
      const none = await run(hob, "hob", {});
      expect(none.isError).toBe(true);
      expect(none.text).toContain("一个都没填");
      const many = await run(hob, "hob", { sprite: "book", character: "owl" });
      expect(many.isError).toBe(true);
      expect(many.text).toBe("sprite、character、generate 只能填一个，收到 2 个：sprite、character。");
      const notTrue = await run(hob, "hob", { generate: "yes" });
      expect(notTrue.isError).toBe(true);
      expect(notTrue.text).toContain("generate 填 true");
      use(hob, "flame");
      const noneFlame = await run(hob, "hob", {});
      expect(noneFlame.text).toContain("填 sprite");
    } finally {
      hob.close();
    }
  });

  it("图不在当前系列里：失败并列出这一套的图", async () => {
    const hob = makeHob();
    try {
      use(hob, "animals-pixel");
      const missing = await run(hob, "hob", { character: "dragon" });
      expect(missing.isError).toBe(true);
      expect(missing.text).toContain("「像素动物」里没有这张图「dragon」。可选：lion 狮子、cat 猫");
    } finally {
      hob.close();
    }
  });

  it("会话中途换了系列：按调用那一刻的系列校验", async () => {
    const hob = makeHob();
    try {
      use(hob, "animals-pixel");
      const builtUnderAnimals = buildRouterTools(hob.runtime, "hob").find((item) => item.name === "set_avatar")!;
      use(hob, "flame");
      const stale = (await builtUnderAnimals.execute("call", { character: "owl" })) as { content: { text: string }[]; isError?: boolean };
      expect(stale.isError).toBe(true);
      expect(stale.content[0]!.text).toContain("当前是火苗系列");
      const builtUnderFlame = buildRouterTools(hob.runtime, "hob").find((item) => item.name === "set_avatar")!;
      use(hob, "animals-pixel");
      const fresh = (await builtUnderFlame.execute("call", { character: "owl" })) as { content: { text: string }[]; isError?: boolean };
      expect(fresh.isError).toBeUndefined();
      expect(fresh.content[0]!.text).toBe("已换成「猫头鹰」这个头像。");
      expect(faceOf(hob, "hob")).toBe(DUTY_SLOTS.find((slot) => slot.id === "research")!.face);
    } finally {
      hob.close();
    }
  });

  it("generate 时图像生成没配置：失败说明去设置里配置", async () => {
    const hob = makeHob();
    try {
      use(hob, "animals-pixel");
      hob.runtime.settings.setImage(hob.runtime.settings.get().revision, { source: "off" });
      const noImage = await run(hob, "hob", { generate: true });
      expect(noImage.isError).toBe(true);
      expect(noImage.text).toContain("图像生成还没配置：去 设置 → 图像生成 配置");
      // 自画头像的助手在火苗下换回内置头像：照旧
      const po = nonPrimary(hob);
      const face = hob.runtime.faces.create({ name: "蓝", createdBy: po.id });
      hob.runtime.store.saveAssistant({ ...po, sprite: `${face.id}:blue` });
      use(hob, "flame");
      const back = await run(hob, "hob", { sprite: "book", assistant: po.id });
      expect(back.isError).toBeUndefined();
      expect(renderAvatar({ series: getAvatarSeries("flame"), sprite: spriteOf(hob, po.id) })).toMatchObject({ kind: "pixel" });
    } finally {
      hob.close();
    }
  });
});

describe("set_avatar：代表色跟着助手", () => {
  it("换头像不填 color：保持助手现在的颜色，不用头像自带的默认色", async () => {
    const hob = makeHob();
    try {
      use(hob, "animals-pixel");
      const po = nonPrimary(hob);
      hob.runtime.store.saveAssistant({ ...po, sprite: "book:purple" });
      const result = await run(hob, "hob", { sprite: "page", assistant: po.id });
      expect(result.isError).toBeUndefined();
      expect(parseSprite(spriteOf(hob, po.id))).toEqual({ face: "page", color: "purple" });
      // 填了 color 就用填的
      const colored = await run(hob, "hob", { sprite: "coin", color: "teal", assistant: po.id });
      expect(colored.isError).toBeUndefined();
      expect(parseSprite(spriteOf(hob, po.id))).toEqual({ face: "coin", color: "teal" });
    } finally {
      hob.close();
    }
  });
});

describe("工具说明", () => {
  it("set_avatar 和 create_assistant 按 320 的原文：头像是助手挑的样子，id 分预设和自定义", () => {
    const hob = makeHob();
    try {
      const po = nonPrimary(hob);
      const custom = hob.runtime.faces.create({ name: "翻跟头的火苗", createdBy: po.id });
      const setAvatar = buildRouterTools(hob.runtime, "hob").find((tool) => tool.name === "set_avatar")!;
      const params = setAvatar.parameters.properties as Record<string, { description?: string }>;
      expect(setAvatar.description).toBe(
        "更换头像。头像是助手挑来用的样子，几个助手可以用同一个；换了以后，所有形象里都跟着变。用 sprite 换成一个已有的头像；用 prop_art 自画火苗手上的一件东西，做成新头像换上；用 character 填当前这一套里一张图的 id，换成那张图对应的头像；用 generate 新做一个头像，并在当前这一套里画它的图。主助手还可以传 assistant 给其他助手更换。",
      );
      const preset = PROP_IDS.filter((id) => id !== "hob").map((id) => `${id} ${PROPS[id].label}`).join("，");
      expect(params.sprite!.description).toBe(
        `头像 id：预设的有 ${preset}；自定义的有 ${custom.id} 翻跟头的火苗。填 custom 并同时给 prop_art 是自画一个；已画过时只填 custom 就是换回自己最近画的那个。`,
      );
      expect(params.color!.description).toBe(`可选：代表色，${COLOR_IDS.join(" ")} 之一；不填保持现在的颜色`);
      expect(params.generate!.description).toBe("填 true：新做一个头像换上，并在当前这一套里画它的图，要几分钟，画好自动显示");
      const create = buildAdminTools(hob.runtime, "hob", undefined, { primary: true }).find((tool) => tool.name === "create_assistant")!;
      const createSprite = (create.parameters.properties as Record<string, { description?: string }>).sprite!;
      expect(createSprite.description).toBe(
        `头像：预设的有 ${preset}；自定义的有 ${custom.id} 翻跟头的火苗；几个助手可以用同一个。填 custom 并同时给 prop_art 是自画一个。`,
      );
      // 另一个数据目录（没有自定义头像）里写「暂无」；全局头像表是模块级的，所以放在最后
      const bare = makeHob();
      try {
        const onlyPreset = buildRouterTools(bare.runtime, "hob").find((tool) => tool.name === "set_avatar")!.parameters.properties as Record<string, { description?: string }>;
        expect(onlyPreset.sprite!.description).toContain("；自定义的有 暂无。");
        const bareCreate = buildAdminTools(bare.runtime, "hob", undefined, { primary: true }).find((tool) => tool.name === "create_assistant")!;
        const bareSprite = (bareCreate.parameters.properties as Record<string, { description?: string }>).sprite!;
        expect(bareSprite.description).toBe(
          `头像：预设的有 ${preset}；自定义的有 暂无；几个助手可以用同一个。填 custom 并同时给 prop_art 是自画一个。`,
        );
      } finally {
        bare.close();
      }
    } finally {
      hob.close();
    }
  });

  it("character 的说明列的是当前这一套里的图，不再叫角色", () => {
    const hob = makeHob();
    try {
      use(hob, "animals-pixel");
      const setAvatar = buildRouterTools(hob.runtime, "hob").find((tool) => tool.name === "set_avatar")!;
      const params = setAvatar.parameters.properties as Record<string, { description?: string }>;
      expect(params.character!.description).toBe("当前这一套里一张图的 id，换成它对应的头像：lion 狮子、cat 猫、dog 狗、fox 狐狸、owl 猫头鹰、rabbit 兔子、bear 熊、penguin 企鹅、beaver 海狸、hedgehog 刺猬、squirrel 松鼠、frog 青蛙、deer 鹿、panda 熊猫、whale 鲸、turtle 乌龟");
    } finally {
      hob.close();
    }
  });
});
