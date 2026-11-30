// 「重新生成」（以及失败后的「重试」）时，这个助手的标志物是模型写的就先按现在的提示词重写一次，再选角、出图；
// 用户写的、从火苗道具推的、老数据（没记来源）不动。第一次「生成」「为 n 个助手生成头像」不带 regenerate，也不重写。
import { describe, expect, it } from "vitest";
import { ANIMALS_PIXEL_SERIES, setExtraAvatarSeries, type PixelAvatarSeries } from "../../shared/avatar-series.ts";
import { avatarStyleById } from "../../shared/avatar-styles.ts";
import { lookOf } from "../../shared/look.ts";
import { faceById } from "../../shared/faces.ts";
import { parseSprite } from "../../shared/sprites.ts";
import type { AvatarGenRun, Face } from "../../shared/types.ts";
import { newDesignedSeries } from "../src/avatar-design.ts";
import { lookPrompt } from "../src/assistant-look.ts";
import { IMAGE_KEY_SECRET } from "../src/image.ts";
import { writeSecret } from "../src/secrets.ts";
import { fakeImageServer, makeHob, text, waitFor, type TestHob } from "./helpers.ts";

const WORLD = "一群住在灯塔里的小幽灵，每个助手都是它，外观一样：圆圆的白身子、一条波浪尾巴。";
const APPEARANCE = "a small round white ghost with a wavy tail";
const STYLE = avatarStyleById("pixel")!.prompt;

/** 一套自带系列的仿制品（有 castDesign，只读）：角色沿用像素动物那 16 个，基准是狮子。 */
function builtinSeries(): PixelAvatarSeries {
  const base = JSON.parse(JSON.stringify(ANIMALS_PIXEL_SERIES)) as PixelAvatarSeries;
  return {
    ...base,
    id: "tide-set",
    name: "潮汐小幽灵",
    cast: undefined,
    generation: { ...base.generation!, refs: [] },
    castDesign: { world: WORLD, style: STYLE, character: APPEARANCE, base: "lion", emblem: true },
  };
}

function imageOn(hob: TestHob, baseUrl: string): void {
  hob.runtime.settings.setImage(hob.runtime.settings.get().revision, { source: "openai", baseUrl, model: "test-image" });
  writeSecret(hob.home, IMAGE_KEY_SECRET, "test-key");
}

const PROP = { art: ["................", "......kkkk......", "......khhk......", "......khhk......", "......kkkk......"], pal: { h: "#ffc21a" }, dx: 2 as const };

/** 拿一个普通助手改成一个自己做的头像（不从预设推标志物），标志物按参数写在头像上。 */
function assistantWithLook(hob: TestHob, look: Pick<Face, "emblem" | "emblemBy"> | undefined, pick = 0): { id: string; face: string } {
  const assistant = hob.runtime.store.assistants().filter((entry) => !entry.primary)[pick]!;
  const face = hob.runtime.faces.create({ name: look?.emblem ?? "自画", ...(look?.emblem ? { emblem: look.emblem } : {}), ...(look?.emblemBy ? { emblemBy: look.emblemBy } : {}), flame: PROP, createdBy: assistant.id });
  hob.runtime.store.saveAssistant({ ...assistant, sprite: `${face.id}:blue` });
  return { id: assistant.id, face: face.id };
}

async function settled(hob: TestHob, seriesId: string, face: string): Promise<AvatarGenRun> {
  await waitFor(() => hob.runtime.avatarGen.view().runs.some((run) => run.seriesId === seriesId && run.face === face), 20_000);
  const run = hob.runtime.avatarGen.view().runs.find((entry) => entry.seriesId === seriesId && entry.face === face)!;
  await waitFor(() => hob.runtime.avatarGen.run(run.id)!.status !== "running", 30_000);
  return hob.runtime.avatarGen.run(run.id)!;
}

/** 记录模型收到的提示词，按顺序答：写标志物的那句、选角的那句。 */
function recordPrompts(hob: TestHob, answers: string[]): string[] {
  const prompts: string[] = [];
  hob.faux.setResponses(answers.map((answer) => (context: { messages: { content: unknown }[] }) => {
    prompts.push(String(context.messages.at(-1)?.content));
    return text(answer);
  }));
  return prompts;
}

describe("重新生成时重写模型写的标志物", () => {
  it("模型写的：先按写标志物的提示词重写一次，再选角（提示词里是新标志物）、出图", async () => {
    const server = await fakeImageServer(["pixel-pass.png"]);
    const hob = makeHob();
    try {
      imageOn(hob, server.base);
      setExtraAvatarSeries([builtinSeries()]);
      const { id, face } = assistantWithLook(hob, { emblem: "旧旗子", emblemBy: "model" });
      const prompts = recordPrompts(hob, ["新旗子", "1|举旗小幽灵|a small round ghost holding a flag|holding a huge flag"]);
      expect(hob.runtime.avatarDesign.generateForFace("tide-set", face, { regenerate: true }).error).toBeUndefined();
      const run = await settled(hob, "tide-set", face);
      expect(run.status).toBe("done");
      expect(prompts).toHaveLength(2);
      // 第一句是写标志物的原文（名字、职责和设置页「重新写」一样），第二句才是选角
      expect(prompts[0]).toBe(lookPrompt(hob.runtime.store.assistant(id)!));
      expect(prompts[0]).toContain("为一个助手选一个标志物。");
      expect(prompts[1]).toContain("用户想要一套新的头像：");
      expect(prompts[1]).toContain("新旗子");
      expect(prompts[1]).not.toContain("旧旗子");
      // 重写的结果记成模型写的，还是可以在下次重新生成时再改
      expect(faceById(parseSprite(hob.runtime.store.assistant(id)!.sprite)!.face)).toMatchObject({ emblem: "新旗子", emblemBy: "model" });
      expect(run.role).toMatchObject({ name: "举旗小幽灵" });
      expect(server.requests[0]!.prompt).toContain("Action: holding a huge flag");
    } finally {
      setExtraAvatarSeries([]);
      await server.close();
      hob.close();
    }
  }, 60_000);

  it("用户写的、老数据（没记来源）、从火苗道具推的：都不重写，直接选角", async () => {
    const server = await fakeImageServer(["pixel-pass.png", "pixel-pass.png", "pixel-pass.png"]);
    const hob = makeHob();
    try {
      imageOn(hob, server.base);
      setExtraAvatarSeries([builtinSeries()]);
      const cases: { look: Pick<Face, "emblem" | "emblemBy">; emblem: string }[] = [
        { look: { emblem: "定做的旗子", emblemBy: "user" }, emblem: "定做的旗子" },
        // 老数据（头像上只写了标志物、没记来源）：当成用户写的，宁可不动
        { look: { emblem: "很旧的旗子" }, emblem: "很旧的旗子" },
      ];
      for (const [index, item] of cases.entries()) {
        const { id, face } = assistantWithLook(hob, item.look, index);
        const prompts = recordPrompts(hob, ["1|举旗小幽灵|a small round ghost holding a flag|holding a huge flag"]);
        expect(hob.runtime.avatarDesign.generateForFace("tide-set", face, { regenerate: true }).error).toBeUndefined();
        expect((await settled(hob, "tide-set", face)).status).toBe("done");
        // 没有写标志物那次调用
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain("用户想要一套新的头像：");
        expect(prompts[0]).toContain(item.emblem);
        expect(faceById(parseSprite(hob.runtime.store.assistant(id)!.sprite)!.face)!.emblem).toBe(item.emblem);
      }
      // 预设头像自带标志物的（一页纸）：也不重写，不换头像
      const { id } = assistantWithLook(hob, undefined, 2);
      const assistant = hob.runtime.store.assistant(id)!;
      hob.runtime.store.saveAssistant({ ...assistant, sprite: "page" });
      expect(lookOf(hob.runtime.store.assistant(id)!)).toMatchObject({ emblem: "一页纸", emblemSource: "prop" });
      const prompts = recordPrompts(hob, ["1|举旗小幽灵|a small round ghost holding a flag|holding a huge flag"]);
      expect(hob.runtime.avatarDesign.generateForFace("tide-set", "page", { regenerate: true }).error).toBeUndefined();
      expect((await settled(hob, "tide-set", "page")).status).toBe("done");
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("一页纸");
      expect(hob.runtime.store.assistant(id)!.sprite).toBe("page");
    } finally {
      setExtraAvatarSeries([]);
      await server.close();
      hob.close();
    }
  }, 60_000);

  it("第一次「生成」、「为 n 个助手生成头像」（不带 regenerate）不重写，用存着的模型写的标志物选角", async () => {
    const server = await fakeImageServer(["pixel-pass.png"]);
    const hob = makeHob();
    try {
      imageOn(hob, server.base);
      setExtraAvatarSeries([builtinSeries()]);
      const { face } = assistantWithLook(hob, { emblem: "模型写的旗子", emblemBy: "model" });
      const prompts = recordPrompts(hob, ["1|举旗小幽灵|a small round ghost holding a flag|holding a huge flag"]);
      expect(hob.runtime.avatarDesign.generateForFace("tide-set", face).error).toBeUndefined();
      expect((await settled(hob, "tide-set", face)).status).toBe("done");
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("模型写的旗子");
      expect(faceById(face)!.emblem).toBe("模型写的旗子");
    } finally {
      setExtraAvatarSeries([]);
      await server.close();
      hob.close();
    }
  }, 60_000);

  it("自己设计的系列存着选角表：重新生成时标志物重写了就重新选角（动作跟着新标志物换），不沿用存着的角色", async () => {
    const server = await fakeImageServer(["image-flat-raw.png"]);
    const hob = makeHob();
    try {
      imageOn(hob, server.base);
      const { face: regenFace } = assistantWithLook(hob, { emblem: "旧旗子", emblemBy: "model" });
      const series = newDesignedSeries("user-regen", {
        name: "灯塔小幽灵",
        style: avatarStyleById("flat")!,
        description: WORLD,
        refs: [],
        createdAt: new Date().toISOString(),
      });
      series.design = {
        ...series.design!,
        roles: [{ face: regenFace, name: "旧角色", subject: "an old tin ghost", action: "holding an old flag", emblem: true }],
        base: "gen-base",
        step: "drawing",
      };
      hob.runtime.avatars.writeSeries(series);
      hob.runtime.avatarSeries.refresh();
      const prompts = recordPrompts(hob, ["新旗子", "1|举灯小幽灵|a small round ghost with a lantern|holding a huge lantern"]);
      expect(hob.runtime.avatarDesign.generateForFace("user-regen", regenFace, { regenerate: true }).error).toBeUndefined();
      const run = await settled(hob, "user-regen", regenFace);
      expect(run.status).toBe("done");
      // 写标志物一次，选角一次；没有沿用存着的「旧角色」
      expect(prompts).toHaveLength(2);
      expect(prompts[0]).toContain("为一个助手选一个标志物。");
      expect(prompts[1]).toContain("新旗子");
      expect(run.role).toMatchObject({ name: "举灯小幽灵", action: "holding a huge lantern" });
      const saved = hob.runtime.avatars.readSeries("user-regen")!;
      expect(saved.design!.roles!.find((role) => role.face === regenFace)).toMatchObject({ name: "举灯小幽灵" });
    } finally {
      await server.close();
      hob.close();
    }
  }, 60_000);
});
