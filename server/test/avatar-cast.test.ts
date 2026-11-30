import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ANIMALS_CAST, castOf, DUTY_SLOTS, isPendingCastCharacter, pendingCastCharacters } from "../../shared/avatar-cast.ts";
import {
  ANIMALS_CLAY_SERIES,
  ANIMALS_FLAT_SERIES,
  ANIMALS_PIXEL_SERIES,
  FLAME_SERIES,
  renderAvatar,
  resolveSeriesPicks,
  seriesMappings,
  validateAvatarSeries,
  type AvatarSeries,
  type ImageAvatarSeries,
} from "../../shared/avatar-series.ts";
import { PROPS, SPRITE_SIZE, spriteArt, spriteId } from "../../shared/sprites.ts";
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

  it("三套自带动物系列由角色表拼出来，和改之前逐字段一致（只多了 cast、style 和给新助手画头像的 castDesign）", () => {
    const now: Record<string, AvatarSeries> = { flat: ANIMALS_FLAT_SERIES, clay: ANIMALS_CLAY_SERIES, pixel: ANIMALS_PIXEL_SERIES };
    for (const [key, series] of Object.entries(now)) {
      expect(series.cast, key).toBe("animals");
      expect({ ...series, cast: undefined, style: undefined, castDesign: undefined }, key).toEqual(before[key]);
      expect(validateAvatarSeries(series).ok, key).toBe(true);
    }
    // 角色的 id、名字、关键词和角色表一致：用户已有的 avatarPicks（按角色 id 存）不会失效
    for (const character of ANIMALS_CAST.characters) {
      for (const series of [ANIMALS_FLAT_SERIES, ANIMALS_CLAY_SERIES, ANIMALS_PIXEL_SERIES]) {
        const found = series.characters.find((c) => c.id === character.id)!;
        expect(found.name).toBe(character.name);
        expect(found.nameEn).toBe(character.nameEn);
        expect(found.keywords).toEqual(character.keywords);
      }
    }
    const picked = team.map((a) => (a.id === "writer" ? { ...a, avatarPicks: { "animals-pixel": "owl", "animals-clay": "whale" } } : a));
    expect(resolveSeriesPicks(ANIMALS_PIXEL_SERIES, picked).writer).toBe("owl");
    expect(resolveSeriesPicks(ANIMALS_CLAY_SERIES, picked).writer).toBe("whale");
    expect(resolveSeriesPicks(ANIMALS_FLAT_SERIES, team)).toEqual(resolveSeriesPicks({ ...ANIMALS_FLAT_SERIES, cast: undefined }, team));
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

  it("每个职责有一位火苗里的道具当标志物，主助手没有", () => {
    expect(DUTY_SLOTS[0]!.emblem).toBeUndefined();
    for (const slot of DUTY_SLOTS.slice(1)) {
      expect(slot.emblem, slot.id).toBeTruthy();
      expect(Object.hasOwn(PROPS, slot.emblem!), `${slot.id} 的标志物 ${slot.emblem}`).toBe(true);
      expect((PROPS[slot.emblem!] as { emblem?: string }).emblem, slot.id).toBeTruthy();
    }
    expect(DUTY_SLOTS.slice(1).map((slot) => slot.emblem)).toEqual([
      "page", "calendar", "rocket", "book", "palette", "kanban", "server", "code",
      "shield", "coin", "bug", "gym", "house", "database", "wifi",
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

  it("分角色看整张角色表：写文章的还是分到猫，没画好的企鹅照样分给运维（显示时退回火苗），画好以后自动换上", () => {
    const picks = resolveSeriesPicks(partial, team);
    expect(picks.hob).toBe("lion");
    expect(picks.writer).toBe("cat");
    expect(picks.ops).toBe("penguin");
    expect(picks.coder).toBe(resolveSeriesPicks(ANIMALS_FLAT_SERIES, team).coder);
    // 系列里一个角色都没有也不是「谁都分不到」
    const empty = { ...partial, characters: [] };
    expect(resolveSeriesPicks(empty, team).ops).toBe("penguin");
    // 选了还没画好的角色也算选过，不当没选过重新分
    const chosePending = team.map((a) => (a.id === "writer" ? { ...a, avatarPicks: { "user-partial": "owl" } } : a));
    expect(resolveSeriesPicks(partial, chosePending).writer).toBe("owl");
  });

  it("没画好的角色：seriesMappings 标 pending，渲染退回火苗（助手自己的道具和颜色）；画好的照常", () => {
    const mappings = seriesMappings(partial, team);
    expect(mappings.find((m) => m.assistantId === "ops")).toMatchObject({ characterId: "penguin", pending: true, kind: "auto" });
    expect(mappings.find((m) => m.assistantId === "writer")).toMatchObject({ characterId: "cat", kind: "auto" });
    expect(mappings.find((m) => m.assistantId === "writer")?.pending).toBeUndefined();
    expect(mappings.find((m) => m.assistantId === "hob")).toMatchObject({ characterId: "lion", kind: "auto" });

    const rendered = renderAvatar({ series: partial, characterId: "penguin", sprite: spriteId("server", "green") });
    expect(rendered.kind).toBe("pixel");
    const flame = spriteArt(spriteId("server", "green"));
    expect(rendered).toMatchObject({ kind: "pixel", size: SPRITE_SIZE, rows: flame.rows, pal: flame.pal, bg: flame.bg });
    expect(renderAvatar({ series: partial, characterId: "cat", sprite: "page" })).toMatchObject({ kind: "image", src: "/avatars/animals-flat/cat.webp" });
    expect(renderAvatar({ series: ANIMALS_FLAT_SERIES, characterId: "penguin", sprite: "page" })).toMatchObject({ kind: "image" });
    expect(renderAvatar({ series: FLAME_SERIES, characterId: "page", sprite: "page" })).toMatchObject({ kind: "pixel", size: SPRITE_SIZE });
  });

  it("isPendingCastCharacter / pendingCastCharacters：只认角色表里、系列里还没有的", () => {
    expect(isPendingCastCharacter(partial, "penguin")).toBe(true);
    expect(isPendingCastCharacter(partial, "cat")).toBe(false);
    expect(isPendingCastCharacter(partial, "gen-nope1")).toBe(false);
    expect(isPendingCastCharacter(partial, undefined)).toBe(false);
    expect(isPendingCastCharacter(ANIMALS_FLAT_SERIES, "penguin")).toBe(false);
    expect(isPendingCastCharacter({ ...partial, cast: undefined }, "penguin")).toBe(false);
    expect(pendingCastCharacters(partial)).toEqual(ANIMALS_CAST.characters.filter((c) => !["lion", "cat"].includes(c.id)).map((c) => c.id));
    expect(pendingCastCharacters(ANIMALS_FLAT_SERIES)).toEqual([]);
    expect(pendingCastCharacters({ ...partial, cast: undefined })).toEqual([]);
  });
});
