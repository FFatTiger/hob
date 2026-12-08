import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ANIMALS_CAST, castOf, DUTY_SLOTS } from "../../shared/avatar-cast.ts";
import {
  ANIMALS_CLAY_SERIES,
  ANIMALS_FLAT_SERIES,
  ANIMALS_PIXEL_SERIES,
  FLAME_SERIES,
  characterForFace,
  renderAvatar,
  validateAvatarSeries,
  type AvatarSeries,
  type ImageAvatarSeries,
} from "../../shared/avatar-series.ts";
import { faceSprite } from "../../shared/faces.ts";
import { PROPS, SPRITE_SIZE } from "../../shared/sprites.ts";
import type { Assistant } from "../../shared/types.ts";

/** 改成「角色表 + 画风」拼出来之前，三套自带动物系列的数据（2026-11-29 从代码里导出的）。 */
const before = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "avatar-series", "builtin-animals.json"), "utf8")) as {
  flat: AvatarSeries;
  clay: AvatarSeries;
  pixel: AvatarSeries;
  ids: string[];
};

const assistant = (over: Partial<Assistant> & { id: string }): Assistant => ({
  name: over.id,
  duty: "",
  sprite: "page",
  primary: false,
  pinned: false,
  hidden: false,
  notify: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

const team = [
  assistant({ id: "hob", name: "Hob", primary: true, duty: "主助手", sprite: "hob" }),
  assistant({ id: "writer", name: "写作", duty: "周报和文章", sprite: "page", createdAt: "2026-01-02T00:00:00.000Z" }),
  assistant({ id: "ops", name: "服务器", duty: "线上和机器", sprite: "server", createdAt: "2026-01-03T00:00:00.000Z" }),
  assistant({ id: "coder", name: "开发", duty: "代码和部署", sprite: "code", createdAt: "2026-01-04T00:00:00.000Z" }),
];

describe("角色表「动物」", () => {
  it("16 个角色，Hob 是狮子；外观描述是不带道具的英文短句，不超过 15 个词", () => {
    expect(ANIMALS_CAST.id).toBe("animals");
    expect(ANIMALS_CAST.name).toBe("动物");
    expect(ANIMALS_CAST.hob).toBe("lion");
    expect(ANIMALS_CAST.characters.map((c) => c.id)).toEqual(before.ids);
    expect(new Set(ANIMALS_CAST.characters.map((c) => c.id)).size).toBe(16);
    for (const character of ANIMALS_CAST.characters) {
      expect(character.subject).toMatch(/^[a-z][a-z ,'-]+$/);
      expect(character.subject.split(" ").length, character.id).toBeLessThanOrEqual(15);
      expect(character.keywords.length).toBeGreaterThan(0);
    }
    expect(castOf({ cast: "animals" })).toBe(ANIMALS_CAST);
    expect(castOf({ cast: "nope" })).toBeUndefined();
    expect(castOf({})).toBeUndefined();
  });

  it("三套自带动物系列由角色表拼出来，和改之前逐字段一致（只多了 cast、style、给头像画图的 castDesign、背景色和每张图的 face）", () => {
    const strip = (input: AvatarSeries | Record<string, unknown>) => {
      const { cast: _cast, style: _style, castDesign: _castDesign, background: _background, generation: _generation, characters, ...rest } = input as Record<string, unknown>;
      return { ...rest, characters: (characters as { face?: string }[]).map(({ face: _face, ...character }) => character) };
    };
    const now: Record<string, AvatarSeries> = { flat: ANIMALS_FLAT_SERIES, clay: ANIMALS_CLAY_SERIES, pixel: ANIMALS_PIXEL_SERIES };
    for (const [key, series] of Object.entries(now)) {
      expect(series.cast, key).toBe("animals");
      expect(strip(series), key).toEqual(strip(before[key as keyof typeof before] as unknown as Record<string, unknown>));
      expect(validateAvatarSeries(series).ok, key).toBe(true);
      // 每个角色记着自己是哪个头像的，按职责位表对
      expect(series.characters.map((character) => character.face), key).toEqual(DUTY_SLOTS.map((slot) => slot.face));
    }
  });
});

describe("常见职责表", () => {
  it("16 个职责位，顺序和「动物」角色表一致，主助手是第一个", () => {
    expect(DUTY_SLOTS.map((slot) => slot.id)).toEqual([
      "main", "writing", "assistant", "planning", "research", "design", "management", "server",
      "code", "security", "finance", "test", "health", "home", "data", "network",
    ]);
    expect(DUTY_SLOTS.map((slot) => slot.label)).toEqual([
      "主助手", "写作", "日程提醒", "策划", "调研", "设计", "项目管理", "服务器",
      "代码", "安全", "记账", "测试", "健康", "家庭", "数据", "网络",
    ]);
    expect(DUTY_SLOTS).toHaveLength(ANIMALS_CAST.characters.length);
    expect(new Set(DUTY_SLOTS.map((slot) => slot.id)).size).toBe(16);
    expect(DUTY_SLOTS[0]!.id).toBe("main");
  });

  it("关键词和默认颜色就是「动物」角色表里同一个位置那个角色的，不另写一份", () => {
    DUTY_SLOTS.forEach((slot, index) => {
      const animal = ANIMALS_CAST.characters[index]!;
      expect(slot.keywords, slot.id).toEqual(animal.keywords);
      expect(slot.defaultColor, slot.id).toBe(animal.defaultColor);
    });
  });

  it("每个职责对应一个预设头像（主助手是 hob），那几个 id 就是火苗里那几件道具", () => {
    expect(DUTY_SLOTS[0]!.face).toBe("hob");
    for (const slot of DUTY_SLOTS) {
      expect(Object.hasOwn(PROPS, slot.face), `${slot.id} 的头像 ${slot.face}`).toBe(true);
    }
    expect(DUTY_SLOTS.map((slot) => slot.face)).toEqual([
      "hob", "page", "calendar", "rocket", "book", "palette", "kanban", "server",
      "code", "shield", "coin", "bug", "gym", "house", "database", "wifi",
    ]);
  });
});

describe("按角色表画的系列", () => {
  /** 一套用「沿用动物」做到一半的插画系列：只画好了狮子和猫。 */
  const partial: ImageAvatarSeries = {
    ...ANIMALS_FLAT_SERIES,
    id: "user-partial",
    name: "水彩动物",
    origin: { source: "user" },
    generation: { ...ANIMALS_FLAT_SERIES.generation!, refs: ["lion"] },
    characters: ANIMALS_FLAT_SERIES.characters.filter((c) => ["lion", "cat"].includes(c.id)),
  };

  it("主助手的角色还没画好也能过校验；cast 不是字符串不过", () => {
    expect(validateAvatarSeries(partial).ok).toBe(true);
    const noLion = { ...partial, characters: partial.characters.filter((c) => c.id !== "lion"), generation: { ...partial.generation!, refs: ["cat"] }, castDesign: undefined };
    expect(validateAvatarSeries(noLion).ok).toBe(true);
    expect(validateAvatarSeries({ ...noLion, cast: undefined })).toMatchObject({ ok: false, errors: [expect.stringContaining("hob")] });
    expect(validateAvatarSeries({ ...partial, cast: "" })).toMatchObject({ ok: false, errors: ["cast 必须是角色表 id"] });
  });

  it("取图按头像：这一套里没画好的头像，渲染退回火苗（助手自己的颜色）", () => {
    expect(characterForFace(partial, "hob")?.id).toBe("lion");
    expect(characterForFace(partial, "page")?.id).toBe("cat");
    expect(characterForFace(partial, "server")).toBeUndefined();
    expect(characterForFace(partial, undefined)).toBeUndefined();
    expect(characterForFace(ANIMALS_FLAT_SERIES, "server")?.id).toBe("penguin");
    // 火苗：每个头像都有图，就是火苗本体
    expect(characterForFace(FLAME_SERIES, "server")?.id).toBe(FLAME_SERIES.characters[0]!.id);

    const rendered = renderAvatar({ series: partial, sprite: faceSprite("server", "green") });
    expect(rendered).toEqual(renderAvatar({ series: FLAME_SERIES, sprite: faceSprite("server", "green") }));
    expect(renderAvatar({ series: partial, sprite: "page" })).toMatchObject({ kind: "image", src: "/avatars/animals-flat/cat.webp" });
    expect(renderAvatar({ series: ANIMALS_FLAT_SERIES, sprite: "server" })).toMatchObject({ kind: "image", src: "/avatars/animals-flat/penguin.webp" });
    expect(renderAvatar({ series: FLAME_SERIES, sprite: "page" })).toMatchObject({ kind: "pixel", size: SPRITE_SIZE });
  });
});
