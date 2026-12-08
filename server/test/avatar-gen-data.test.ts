import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ANIMALS_FLAT_SERIES,
  ANIMALS_PIXEL_SERIES,
  allAvatarSeries,
  characterForFace,
  getAvatarSeries,
  mergeGeneratedCharacters,
  setGeneratedAvatarCharacters,
  validateAvatarSeries,
  type GeneratedAvatarCharacter,
} from "../../shared/avatar-series.ts";
import { AvatarStore } from "../src/avatars.ts";
import { makeHob } from "./helpers.ts";

function generated(over: Partial<GeneratedAvatarCharacter> = {}): GeneratedAvatarCharacter {
  return {
    id: "gen-abc123",
    seriesId: "animals-pixel",
    // 写作那个助手指的是 page，它生成的那张图也归 page
    face: "page",
    createdAt: "2026-05-01T00:00:00.000Z",
    subject: "a purple cat holding a tiny pencil",
    character: {
      ...ANIMALS_PIXEL_SERIES.characters[1]!,
      id: "gen-abc123",
      name: "a purple cat holding a tiny pencil",
      keywords: [],
      defaultColor: "purple",
      face: "page",
    },
    ...over,
  };
}

describe("系列格式：画图要用的输入", () => {
  it("自带的生图系列都带着给头像画图的输入（castDesign）和背景色，火苗不带；基准是这套里的一个图", () => {
    for (const series of allAvatarSeries()) {
      const result = validateAvatarSeries(series);
      expect(result.ok, result.ok ? "" : result.errors.join("\n")).toBe(true);
      if (series.id === "flame") {
        expect(series.castDesign).toBeUndefined();
        continue;
      }
      expect(series.castDesign, series.id).toBeDefined();
      expect(series.castDesign!.world.length).toBeGreaterThan(0);
      expect(series.castDesign!.style.length).toBeGreaterThan(0);
      expect(series.characters.some((character) => character.id === series.castDesign!.base), series.id).toBe(true);
      expect(series.background, series.id).toBe(series.id === "whale-girl" ? "#ffffff" : "#ff00ff");
    }
  });

  it("castDesign 和背景色写坏了有逐条原因", () => {
    const bad = { ...ANIMALS_FLAT_SERIES, background: "magenta", castDesign: { world: " ", style: "", character: " ", base: "nobody", emblem: "yes", refs: [1] } };
    const result = validateAvatarSeries(bad);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toEqual(expect.arrayContaining([
      "background 必须是 #rrggbb（出图时要求的纯色背景，规整时按它去掉）",
      "castDesign.world（世界描述）不能为空",
      "castDesign.style（英文画风那一句）不能为空",
      "castDesign.character 必须是一句非空的英文外观（同一个角色时写共用的那一句）",
      "castDesign.base 要是这套里的一个角色 id（基准角色）",
      "castDesign.emblem 必须是 true 或 false",
      "castDesign.refs 要是图片路径的数组",
    ]));
  });
});

describe("一张图记着它是哪个头像的", () => {
  it("合并进系列：自带的在前，生成的在后；id 撞上时自带的优先；取图时生成的优先", () => {
    const merged = mergeGeneratedCharacters(ANIMALS_PIXEL_SERIES, [generated()]);
    expect(merged.characters.length).toBe(ANIMALS_PIXEL_SERIES.characters.length + 1);
    expect(merged.characters.at(-1)).toMatchObject({ id: "gen-abc123", face: "page" });
    // 同一个头像（page）既有自带的猫、又有生成的紫猫：取图用生成的
    expect(characterForFace(merged, "page")?.id).toBe("gen-abc123");
    // 生成的图在别的头像上插进来，不影响别的头像
    const other = mergeGeneratedCharacters(ANIMALS_PIXEL_SERIES, [generated({ face: "leaf", character: { ...generated().character, face: "leaf" } })]);
    expect(characterForFace(other, "page")?.id).toBe("cat");
    expect(characterForFace(other, "leaf")?.id).toBe("gen-abc123");
    // id 和自带的撞上时，自带的优先（不重复摆一张）
    const clash = mergeGeneratedCharacters(ANIMALS_PIXEL_SERIES, [generated({ id: "cat", character: { ...ANIMALS_PIXEL_SERIES.characters[1]!, id: "cat" } })]);
    expect(clash.characters.length).toBe(ANIMALS_PIXEL_SERIES.characters.length);
    // 别的系列的生成图不混进来
    expect(mergeGeneratedCharacters(ANIMALS_FLAT_SERIES, [generated()]).characters.length).toBe(ANIMALS_FLAT_SERIES.characters.length);
    setGeneratedAvatarCharacters([generated()]);
    expect(getAvatarSeries("animals-pixel").characters.some((c) => c.id === "gen-abc123")).toBe(true);
    expect(getAvatarSeries("animals-flat").characters.some((c) => c.id === "gen-abc123")).toBe(false);
    setGeneratedAvatarCharacters([]);
    expect(getAvatarSeries("animals-pixel").characters.some((c) => c.id === "gen-abc123")).toBe(false);
  });

  it("两个助手指向同一个头像：在每一套里都是同一张图", () => {
    const series = mergeGeneratedCharacters(ANIMALS_PIXEL_SERIES, [generated()]);
    // 写作和另一个助手都指着 page：同一张生成的图
    expect(characterForFace(series, "page")?.id).toBe("gen-abc123");
    // 换到没有这张图的一套（扁平插画）：用那一套里 page 对应的猫
    expect(characterForFace(ANIMALS_FLAT_SERIES, "page")?.id).toBe("cat");
  });
});

describe("生成的图存在 HOB_HOME", () => {
  it("存盘、重启后还在；同一个头像重画一张就换掉旧的那张（记录留着）", async () => {
    const hob = makeHob();
    try {
      const store = hob.runtime.avatars;
      expect(store.list()).toEqual([]);
      expect(getAvatarSeries("animals-pixel").characters.some((c) => c.id.startsWith("gen-"))).toBe(false);
      store.save(generated());
      expect(existsSync(join(hob.home, "avatars", "animals-pixel", "gen-abc123.json"))).toBe(true);
      expect(getAvatarSeries("animals-pixel").characters.filter((c) => c.id.startsWith("gen-"))).toHaveLength(1);
      expect(new AvatarStore(hob.home).load()).toEqual([generated()]);

      // 同一个头像、同一个系列再画一张：旧的 json 删掉，只留新的
      store.save(generated({ id: "gen-new001", character: { ...generated().character, id: "gen-new001" } }));
      expect(store.list().map((entry) => entry.id)).toEqual(["gen-new001"]);
      expect(existsSync(join(hob.home, "avatars", "animals-pixel", "gen-abc123.json"))).toBe(false);
      // 生成过程的记录留着（run 不跟图一起删）
      expect(store.runs()).toEqual([]);
    } finally {
      hob.close();
    }
  });
});
