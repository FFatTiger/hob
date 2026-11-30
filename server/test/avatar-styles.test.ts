import { describe, expect, it } from "vitest";
import {
  ANIMALS_CLAY_SERIES,
  ANIMALS_FLAT_SERIES,
  ANIMALS_PIXEL_SERIES,
  BUILTIN_AVATAR_SERIES,
  FLAME_SERIES,
  type AvatarSeries,
} from "../../shared/avatar-series.ts";
import { ANIMALS_CAST } from "../../shared/avatar-cast.ts";
import { AVATAR_STYLES, DEFAULT_AVATAR_STYLE, avatarStyleById, avatarStyleEntry, avatarStyleEntryName, groupAvatarSeries } from "../../shared/avatar-styles.ts";

describe("画风库", () => {
  it("每种画风有 id、中英文名、制作方式、生图后转不转格子，还有给出图模型的一句固定的英文描述", () => {
    expect(AVATAR_STYLES.map((style) => [style.id, style.name, style.nameEn, style.method, style.grid])).toEqual([
      ["pixel", "像素", "Pixel", "image", true],
      ["flat", "扁平插画", "Flat illustration", "image", false],
      ["clay", "黏土玩偶", "Clay figurine", "image", false],
      ["painted", "手绘动画", "Hand-painted", "image", false],
      ["plush", "毛绒玩偶", "Plush toy", "image", false],
      ["sticker", "贴纸", "Sticker", "image", false],
      ["anime", "二次元 Q 版", "Anime chibi", "image", false],
      ["toy3d", "3D 玩具", "3D toy", "image", false],
    ]);
  });

  it("给出图模型的那一句是票里给的原文，都是英文、不以句号以外的标点结尾", () => {
    expect(AVATAR_STYLES.map((style) => style.prompt)).toEqual([
      "Pixel-art-adjacent digital mascot with a chunky silhouette, simple dark outline, limited palette, flat cel shading, and visible stepped edges.",
      "Flat vector-style illustration with simple geometric forms, crisp color areas, clean outline, and minimal shading.",
      "Handmade clay mascot with rounded sculpted forms, soft material texture, simple features, and clean readable edges.",
      "Hand-painted animation film style: soft watercolor washes, gentle pencil outlines, warm natural palette, simple readable forms.",
      "Needle-felted wool toy with fuzzy fibers, soft rounded forms, simple stitched or bead features, and readable toy-like proportions.",
      "Polished sticker mascot with bold clean shapes, crisp dark outline, flat colors, and minimal highlight detail.",
      "Cute anime chibi sticker style: bold clean shapes, crisp dark-blue outline, flat cel shading with soft gradients, big glossy eyes.",
      "Stylized 3D toy mascot with smooth rounded forms, soft matte material, simple features, clear silhouette.",
    ]);
    for (const style of AVATAR_STYLES) expect(style.prompt.endsWith(".")).toBe(true);
    expect(DEFAULT_AVATAR_STYLE).toBe("flat");
  });

  it("按 id 取画风，不认识的返回 undefined", () => {
    expect(avatarStyleById("clay")).toMatchObject({ name: "黏土玩偶", nameEn: "Clay figurine" });
    expect(avatarStyleById("watercolor")).toBeUndefined();
    expect(avatarStyleById(undefined)).toBeUndefined();
  });
});

describe("自带系列的画风", () => {
  it("自带的每一套都标了画风，而且都在画风库里", () => {
    expect(BUILTIN_AVATAR_SERIES.length).toBeGreaterThanOrEqual(5);
    for (const series of BUILTIN_AVATAR_SERIES) {
      expect(series.style, `${series.id} 没标画风`).toBeTruthy();
      expect(avatarStyleById(series.style), `${series.id} 的画风「${series.style}」不在画风库里`).toBeDefined();
    }
  });

  it("火苗是像素，四套动物是扁平、黏土、像素、手绘动画", () => {
    expect(FLAME_SERIES.style).toBe("pixel");
    expect(ANIMALS_FLAT_SERIES.style).toBe("flat");
    expect(ANIMALS_CLAY_SERIES.style).toBe("clay");
    expect(ANIMALS_PIXEL_SERIES.style).toBe("pixel");
    expect(BUILTIN_AVATAR_SERIES.find((series) => series.id === "animals-anime")?.style).toBe("painted");
  });
});

/** 一套改过几项的系列（默认扁平动物那套）。 */
const series = (over: Partial<AvatarSeries> & { id: string }): AvatarSeries => ({ ...ANIMALS_FLAT_SERIES, ...over }) as AvatarSeries;

/** 自己用「沿用动物」做的：图片换成假的，不影响归类。 */
const madeOnCast = (id: string, name: string, over: Partial<AvatarSeries> = {}): AvatarSeries => series({ id, name, style: undefined, origin: { source: "user" }, ...over });

/** 自己设计的、没有角色表的系列。 */
const ownCast = (id: string, name: string, over: Partial<AvatarSeries> = {}): AvatarSeries => series({ id, name, cast: undefined, style: undefined, origin: { source: "user" }, ...over });

describe("按形象归类", () => {
  it("自带的归成三个形象：火苗一种画风，动物四种画风，小鲸鱼一种", () => {
    const shapes = groupAvatarSeries(BUILTIN_AVATAR_SERIES);
    expect(shapes.map((shape) => [shape.key, shape.name, shape.styles.map((entry) => entry.series.id)])).toEqual([
      ["series:flame", "火苗", ["flame"]],
      ["cast:animals", "动物", ["animals-flat", "animals-clay", "animals-pixel", "animals-anime"]],
      ["cast:whale-girl", "小鲸鱼", ["whale-girl"]],
    ]);
    expect(shapes[0]!.styles.map(avatarStyleEntryName)).toEqual(["像素"]);
    expect(shapes[1]!.styles.map(avatarStyleEntryName)).toEqual(["扁平插画", "黏土玩偶", "像素", "手绘动画"]);
    expect(shapes[0]!.castId).toBeUndefined();
    expect(shapes[0]!.characterCount).toBeUndefined();
    expect(shapes[1]!.castId).toBe("animals");
    expect(shapes[1]!.characterCount).toBe(ANIMALS_CAST.characters.length);
  });

  it("角色表相同的自己做的系列归到同一个形象下，画风用它的系列名", () => {
    const watercolor = madeOnCast("user-wca012", "水彩动物");
    const shapes = groupAvatarSeries([...BUILTIN_AVATAR_SERIES, watercolor]);
    expect(shapes).toHaveLength(3);
    const animals = shapes[1]!;
    expect(animals.styles.map((entry) => entry.series.id).at(-1)).toBe("user-wca012");
    expect(avatarStyleEntry(watercolor)).toMatchObject({ label: "series" });
    expect(avatarStyleEntryName(avatarStyleEntry(watercolor))).toBe("水彩动物");
  });

  it("标了画风库不认识的画风：用系列自己的名字", () => {
    const felt = madeOnCast("user-felt01", "毛毡动物", { style: "felt" });
    const entry = avatarStyleEntry(felt);
    expect(entry.label).toBe("series");
    expect(avatarStyleEntryName(entry)).toBe("毛毡动物");
  });

  it("没有角色表的系列各自一个形象，画风显示原画风", () => {
    const robots = ownCast("user-robots", "圆脸机器人");
    const plugin = ownCast("some-pack/monsters", "小怪兽", { origin: { source: "plugin", pluginId: "some-pack", pluginName: "小怪兽包" } });
    const shapes = groupAvatarSeries([robots, plugin]);
    expect(shapes.map((shape) => [shape.key, shape.name])).toEqual([
      ["series:user-robots", "圆脸机器人"],
      ["series:some-pack/monsters", "小怪兽"],
    ]);
    expect(shapes.map((shape) => shape.styles.map(avatarStyleEntryName))).toEqual([["原画风"], ["原画风"]]);
    expect(shapes[0]!.styles[0]!.label).toBe("original");
  });

  it("没有角色表但标了认识的画风：形象还是它自己，画风用画风库的名字", () => {
    const ink = ownCast("user-ink01", "水墨动物", { style: "painted" });
    const [shape] = groupAvatarSeries([ink]);
    expect(shape!.name).toBe("水墨动物");
    expect(shape!.castId).toBeUndefined();
    expect(shape!.styles.map(avatarStyleEntryName)).toEqual(["手绘动画"]);
  });

  it("顺序：形象按列表里第一次出现的先后，同一形象里的画风按系列先后", () => {
    const watercolor = madeOnCast("user-wca012", "水彩动物");
    const robots = ownCast("user-robots", "圆脸机器人");
    const pluginFelt = madeOnCast("some-pack/felt", "毛毡动物", { origin: { source: "plugin", pluginId: "some-pack", pluginName: "毛毡包" } });
    const shapes = groupAvatarSeries([...BUILTIN_AVATAR_SERIES, watercolor, robots, pluginFelt]);
    expect(shapes.map((shape) => shape.name)).toEqual(["火苗", "动物", "小鲸鱼", "圆脸机器人"]);
    expect(shapes[1]!.styles.map((entry) => entry.series.id)).toEqual(["animals-flat", "animals-clay", "animals-pixel", "animals-anime", "user-wca012", "some-pack/felt"]);
    // 列表为空：没有形象
    expect(groupAvatarSeries([])).toEqual([]);
  });
});
