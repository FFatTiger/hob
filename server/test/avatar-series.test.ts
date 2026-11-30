import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ANIMALS_CLAY_SERIES,
  ANIMALS_FLAT_SERIES,
  ANIMALS_PIXEL_SERIES,
  BUILTIN_AVATAR_SERIES,
  DEFAULT_AVATAR_SERIES,
  FLAME_SERIES,
  PIXEL_FRAME_FILL,
  draftCharacter,
  eyeReach,
  getAvatarSeries,
  hasCastFlow,
  isAvatarSeriesId,
  renderAvatar,
  resolveSeriesPicks,
  validateAvatarSeries,
  type AvatarSeries,
  type ImageAvatarSeries,
  type PixelAvatarSeries,
  type VectorAvatarSeries,
} from "../../shared/avatar-series.ts";
import { avatarStyleById } from "../../shared/avatar-styles.ts";
import { COLOR_IDS, PROP_IDS, customSprite, spriteArt, spriteId } from "../../shared/sprites.ts";
import type { Assistant, CustomProp } from "../../shared/types.ts";
import { createApp } from "../src/http.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { SettingsStore } from "../src/settings.ts";
import { makeHob } from "./helpers.ts";

/** 最小的矢量系列样例：两个角色，一个带按状态换的表情。以后加矢量系列不用改框架，靠它跑通。 */
export const VECTOR_SAMPLE: VectorAvatarSeries = {
  id: "vector-sample",
  name: "矢量样例",
  nameEn: "Vector sample",
  kind: "vector",
  viewBoxSize: 64,
  ink: "#40261a",
  hob: "hub",
  supportsProps: false,
  colorSlots: { body: "primary", shade: "secondary" },
  characters: [
    {
      id: "hub",
      name: "中枢",
      keywords: ["主助手", "统筹"],
      defaultColor: "orange",
      parts: [
        { d: "M8 16h48v36H8z", fill: "body", stroke: "ink", strokeWidth: 3, role: "body" },
        { d: "M22 30h6v6h-6z", fill: "ink", role: "eyes" },
        { d: "M36 30h6v6h-6z", fill: "ink", role: "eyes" },
        { d: "M24 44h16", stroke: "ink", strokeWidth: 3, role: "mouth" },
      ],
      expressions: { done: { mouth: [{ d: "M22 42q10 8 20 0", stroke: "ink", strokeWidth: 3 }] } },
    },
    {
      id: "node",
      name: "节点",
      keywords: ["任务", "执行"],
      defaultColor: "blue",
      parts: [
        { d: "M32 6 58 32 32 58 6 32z", fill: "shade", stroke: "ink", strokeWidth: 3, role: "body" },
        { d: "M26 30h6v6h-6z", fill: "ink", role: "eyes" },
        { d: "M38 30h6v6h-6z", fill: "ink", role: "eyes" },
      ],
    },
  ],
};

/** 最小的生图系列样例：两个角色，一个按状态另给一张图。 */
const IMAGE_SAMPLE: ImageAvatarSeries = {
  id: "image-sample",
  name: "图片样例",
  nameEn: "Image sample",
  kind: "image",
  hob: "hub",
  supportsProps: false,
  characters: [
    {
      id: "hub",
      name: "中枢",
      keywords: ["主助手"],
      src: "/avatars/animals-flat/lion.webp",
      expressions: { done: "/avatars/animals-flat/lion.webp" },
    },
    { id: "node", name: "节点", keywords: ["任务"], src: "/avatars/animals-flat/cat.webp" },
  ],
};

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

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

const webPublic = join(import.meta.dirname, "..", "..", "web", "public");

describe("头像系列格式", () => {
  it("自带的系列都能通过校验，默认是火苗；试做的 pixel-lion 已去掉", () => {
    expect(BUILTIN_AVATAR_SERIES.map((series) => series.id)).toEqual(["flame", "animals-flat", "animals-clay", "animals-pixel", "whale-girl", "animals-anime"]);
    for (const series of BUILTIN_AVATAR_SERIES) {
      const result = validateAvatarSeries(series);
      expect(result.ok, `${series.id}: ${result.ok ? "" : result.errors.join("；")}`).toBe(true);
    }
    expect(DEFAULT_AVATAR_SERIES).toBe("flame");
    expect(isAvatarSeriesId("animals-flat")).toBe(true);
    // 小鲸鱼和四套动物都带着给新助手画头像的设计：生成走选角，不走写主体
    const whale = BUILTIN_AVATAR_SERIES.find((series) => series.id === "whale-girl")!;
    expect(whale.castDesign).toMatchObject({ base: "main", emblem: true, character: "chibi whale girl, deep-blue wavy hair, ahoge, whale-fin ears, white lace maid headband, navy dress, white apron with whale emblem" });
    expect(whale.castDesign!.world).toContain("同一个 Q 版二次元鲸鱼娘");
    expect(whale.castDesign!.style).toBe(avatarStyleById("anime")!.prompt);
    expect(hasCastFlow(whale)).toBe(true);
    // 动物：一群不同的角色（没有那行共同外观），基准是狮子，带标志物，画风句就是这一套画风库里的那句
    for (const series of BUILTIN_AVATAR_SERIES.filter((entry) => entry.id.startsWith("animals"))) {
      expect(series.castDesign, series.id).toMatchObject({ base: "lion", emblem: true });
      expect(series.castDesign!.character, series.id).toBeUndefined();
      expect(series.castDesign!.world, series.id).toContain("每个助手是其中一种动物");
      expect(series.castDesign!.style, series.id).toBe(avatarStyleById(series.style)!.prompt);
      expect(hasCastFlow(series), series.id).toBe(true);
    }
    // 旧的、手画的 animals 系列和试做的 pixel-lion 都已经去掉
    expect(isAvatarSeriesId("animals")).toBe(false);
    expect(isAvatarSeriesId("pixel-lion")).toBe(false);
    expect(isAvatarSeriesId("nope")).toBe(false);
    expect(getAvatarSeries(undefined).id).toBe("flame");
    expect(getAvatarSeries("missing").id).toBe("flame");
  });

  it("两套图片动物是同一个主题：16 个角色、Hob 是狮子、图随包发出去", () => {
    const styles = [ANIMALS_FLAT_SERIES, ANIMALS_CLAY_SERIES];
    expect(styles.map((series) => series.name)).toEqual(["扁平插画", "黏土玩偶"]);
    expect(styles.map((series) => series.nameEn)).toEqual(["Flat illustration", "Clay figurine"]);
    for (const series of styles) {
      expect(series.kind).toBe("image");
      expect(series.hob).toBe("lion");
      expect(series.characters).toHaveLength(16);
      expect(series.characters.map((c) => c.id)).toContain(series.hob);
      for (const character of series.characters) {
        expect(character.keywords.length).toBeGreaterThan(0);
        expect(character.src).toBe(`/avatars/${series.id}/${character.id}.webp`);
        // 图真的在会随 npm 包发出去的前端静态目录里
        expect(existsSync(join(webPublic, character.src)), character.src).toBe(true);
      }
    }
    // 两套是同一批角色
    expect(ANIMALS_CLAY_SERIES.characters.map((c) => c.id)).toEqual(ANIMALS_FLAT_SERIES.characters.map((c) => c.id));
  });

  it("像素动物：36×36、16 只、每只 8 个眼睛像素，校验能过", () => {
    expect(ANIMALS_PIXEL_SERIES.kind).toBe("pixel");
    expect(ANIMALS_PIXEL_SERIES.size).toBe(36);
    expect(ANIMALS_PIXEL_SERIES.name).toBe("像素动物");
    expect(ANIMALS_PIXEL_SERIES.hob).toBe("lion");
    expect(ANIMALS_PIXEL_SERIES.characters).toHaveLength(16);
    const lion = ANIMALS_PIXEL_SERIES.characters.find((c) => c.id === "lion")!;
    expect(lion.art).toHaveLength(36);
    for (const row of lion.art) expect(row).toHaveLength(36);
    const eyes: [number, number][] = [];
    lion.art.forEach((row, y) => [...row].forEach((ch, x) => { if (ch === "e") eyes.push([x, y]); }));
    expect(eyes).toEqual([[12, 17], [13, 17], [21, 17], [22, 17], [12, 18], [13, 18], [21, 18], [22, 18]]);
    expect(lion.eyeBg).toBe("b");
    // 画出来是 36 行，眼睛还是 8 个像素
    const art = renderAvatar({ series: ANIMALS_PIXEL_SERIES, characterId: "lion", sprite: "hob" });
    expect(art.kind).toBe("pixel");
    if (art.kind !== "pixel") return;
    expect(art.rows).toHaveLength(36);
    expect(art.rows.join("").split("e").length - 1).toBe(8);
  });

  it("生图系列：图片路径、表情、Hob 位、重复 id 都有校验", () => {
    expect(validateAvatarSeries(clone(IMAGE_SAMPLE)).ok).toBe(true);

    const bad = (mutate: (series: any) => void) => {
      const series = clone(IMAGE_SAMPLE) as any;
      mutate(series);
      const result = validateAvatarSeries(series);
      expect(result.ok).toBe(false);
      return result.ok ? [] : result.errors.join("；");
    };

    expect(bad((s) => { delete s.characters[0].src; })).toContain(".src 要是一个以 / 开头");
    expect(bad((s) => { s.characters[0].src = "avatars/cat.webp"; })).toContain(".src 要是一个以 / 开头");
    expect(bad((s) => { s.characters[0].src = "/avatars/cat.gif"; })).toContain(".src 要是一个以 / 开头");
    expect(bad((s) => { s.characters[0].src = "/avatars/../secret.webp"; })).toContain(".src 要是一个以 / 开头");
    expect(bad((s) => { s.characters[0].src = "https://example.com/cat.webp"; })).toContain(".src 要是一个以 / 开头");
    expect(bad((s) => { s.characters[0].expressions.done = "/avatars/nope.svg"; })).toContain("要是一个图片路径");
    expect(bad((s) => { s.characters[0].expressions = { party: "/a.webp" }; })).toContain("未知状态");
    expect(bad((s) => { s.characters[1].id = "hub"; })).toContain("角色 id 重复");
    expect(bad((s) => { s.hob = "nobody"; })).toContain("hob");
    expect(bad((s) => { s.characters[0].name = " "; })).toContain("name 不能为空");
    expect(bad((s) => { s.kind = "gif"; })).toContain("kind 必须是 image、pixel 或 vector");
    // 图片系列不要求 ink 和 colorSlots，不写也能过
    expect(validateAvatarSeries({ ...clone(IMAGE_SAMPLE), ink: undefined, colorSlots: undefined }).ok).toBe(true);
  });

  it("给新助手画头像用的设计（castDesign）：世界描述、画风、同一个角色、基准、标志物开关都有校验，有它才算走新流程", () => {
    const design = { world: "同一个 Q 版鲸鱼娘，所有助手都是她", style: "Cute anime chibi sticker style.", character: "chibi whale girl, navy dress", base: "hub", emblem: true };
    expect(hasCastFlow(IMAGE_SAMPLE)).toBe(false);
    expect(validateAvatarSeries({ ...clone(IMAGE_SAMPLE), castDesign: design }).ok).toBe(true);
    // 一群不同的角色：不写 character；标志物可以关
    const varied = { ...clone(IMAGE_SAMPLE), castDesign: { world: "一群住在旧收音机里的小机器人", style: "Flat vector-style illustration.", base: "node", emblem: false } };
    expect(validateAvatarSeries(varied).ok).toBe(true);
    // 自己设计的系列看选角表，不看 castDesign
    const drafted = { ...clone(IMAGE_SAMPLE), design: { status: "ready" as const, description: "一支乐队", refs: [], roles: [{ assistantId: "a", name: "鼓手", subject: "a round drum robot", action: "hitting a big drum", emblem: true }], createdAt: "" } };
    expect(hasCastFlow(drafted)).toBe(true);

    const bad = (mutate: (series: any) => void) => {
      const series = { ...clone(IMAGE_SAMPLE), castDesign: { ...design } } as any;
      mutate(series);
      const result = validateAvatarSeries(series);
      expect(result.ok).toBe(false);
      return result.ok ? [] : result.errors.join("；");
    };
    expect(bad((s) => { s.castDesign = "鲸鱼娘"; })).toContain("castDesign 必须是对象");
    expect(bad((s) => { s.castDesign.world = " "; })).toContain("castDesign.world");
    expect(bad((s) => { delete s.castDesign.world; })).toContain("castDesign.world");
    expect(bad((s) => { s.castDesign.style = ""; })).toContain("castDesign.style");
    expect(bad((s) => { s.castDesign.character = " "; })).toContain("castDesign.character");
    expect(bad((s) => { s.castDesign.base = "nobody"; })).toContain("castDesign.base");
    expect(bad((s) => { delete s.castDesign.base; })).toContain("castDesign.base");
    expect(bad((s) => { s.castDesign.emblem = "yes"; })).toContain("castDesign.emblem");
    // 基准角色可以只是角色表里有、还没画好（按角色表来的系列）
    const castPending = { ...clone(IMAGE_SAMPLE), cast: "animals", castDesign: { ...design, base: "owl" } };
    expect(validateAvatarSeries(castPending).ok).toBe(true);
  });

  it("像素动物的眼睛四方向各算各的，16 只每个方向都能动", () => {
    const lion = ANIMALS_PIXEL_SERIES.characters.find((c) => c.id === "lion")!;
    expect(eyeReach(lion.art, lion.eyeBg!, 36 / 16)).toEqual({ l: 2.67, r: 2.67, u: 1.91, d: 1.91 });
    const owl = ANIMALS_PIXEL_SERIES.characters.find((c) => c.id === "owl")!;
    // 脸盘往上变窄，往上比左右少
    expect(eyeReach(owl.art, owl.eyeBg!, 36 / 16)).toEqual({ l: 1.89, r: 1.89, u: 1.35, d: 1.91 });
    for (const c of ANIMALS_PIXEL_SERIES.characters) {
      const r = eyeReach(c.art, c.eyeBg!, 36 / 16);
      expect(Math.min(r.l, r.r, r.u, r.d), c.id).toBeGreaterThan(0.5);
    }
  });

  it("四边都贴着时动不了，校验报出原因和方向", () => {
    const tight = {
      ...clone(FLAME_SERIES.characters.find((c) => c.id === "hob")!),
      id: "tight",
      name: "贴鼻子",
      eyeBg: "c",
      pal: { c: "#fbe5b5" },
      art: [
        "................",
        "................",
        "................",
        "................",
        "....kkkkkkkk....",
        "....kcccccck....",
        "....kceeccek....",
        "....kceeccek....",
        "....kcccccck....",
        "....kkkkkkkk....",
        "................",
        "................",
        "................",
        "................",
        "................",
        "................",
      ],
    };
    const series = { ...clone(FLAME_SERIES), id: "tight-eyes", characters: [tight] };
    const reach = eyeReach(tight.art, "c", 1);
    expect(reach.l + reach.r + reach.u + reach.d).toBe(0);
    const result = validateAvatarSeries(series);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join("；")).toContain("眼睛能动的地方太少");
  });

  it("渲染时给出按角色算的步长，火苗四个方向都保持原来的 1px", () => {
    const lion = renderAvatar({ series: ANIMALS_PIXEL_SERIES, characterId: "lion", sprite: "hob" });
    expect(lion.kind).toBe("pixel");
    if (lion.kind === "pixel") {
      expect(lion.eyeStep.l).toBeCloseTo(2.67 / 1.4, 3);
      expect(lion.eyeStep.r).toBeCloseTo(2.67 / 1.4, 3);
      expect(lion.eyeStep.u).toBeCloseTo(1.91, 3);
      expect(lion.eyeStep.d).toBeCloseTo(1.91, 3);
    }
    const flame = renderAvatar({ series: FLAME_SERIES, characterId: "server", sprite: "server" });
    expect(flame.kind).toBe("pixel");
    if (flame.kind === "pixel") expect(flame.eyeStep).toEqual({ l: 1, r: 1, u: 1, d: 1 });
  });

  it("像素系列：尺寸、颜色数、眼睛、Hob 位、重复 id 都有校验", () => {
    const base = clone(FLAME_SERIES) as AvatarSeries;
    expect(validateAvatarSeries(base).ok).toBe(true);

    const bad = (mutate: (series: any) => void) => {
      const series = clone(FLAME_SERIES) as any;
      mutate(series);
      const result = validateAvatarSeries(series);
      expect(result.ok).toBe(false);
      return result.ok ? [] : result.errors.join("；");
    };

    expect(bad((s) => { s.size = 12; })).toContain("行数必须等于 12");
    expect(bad((s) => { s.characters[1].art[3] = "...................."; })).toContain("长度必须为 16");
    expect(bad((s) => { s.characters[1].art = s.characters[1].art.map((row: string) => row.replace(/e/g, "f")); })).toContain("缺少足够的眼睛标记");
    expect(bad((s) => { s.characters[1].art[2] = s.characters[1].art[2].replace(".", "z"); })).toContain("未在 pal 或 colorSlots 定义");
    expect(bad((s) => { s.hob = "nobody"; })).toContain("hob");
    expect(bad((s) => { s.characters.push({ ...s.characters[0] }); })).toContain("角色 id 重复");
    expect(bad((s) => { s.characters[0].pal = Object.fromEntries(["a", "b", "c", "d", "f", "g", "h", "i", "j"].map((k) => [k, "#123456"])); })).toContain("颜色数过多");
    expect(bad((s) => { s.colorSlots = { e: "primary" }; })).toContain("colorSlots");
    expect(bad((s) => { s.kind = "svg"; })).toContain("kind 必须是 image、pixel 或 vector");
    expect(bad((s) => { s.characters[0].expressions = { party: {} }; })).toContain("未知状态");
    // 描边色在浅色底上看不见、身上颜色在深色底上看不见，都要报出来
    expect(bad((s) => { s.ink = "#fbfbfb"; })).toContain("在浅色背景上对比度不足");
    expect(
      bad((s) => {
        s.characters[1].pal = { f: "#191a1c" };
        s.characters[1].eyeBg = "f";
        s.characters[1].art = s.characters[1].art.map((row: string) => row.replace(/[^k.e]/g, "f"));
      }),
    ).toContain("在深色背景上对比度不足");
  });

  it("矢量系列：部件、眼睛角色、颜色引用、Hob 位、重复 id 都有校验", () => {
    const base = clone(VECTOR_SAMPLE);
    expect(validateAvatarSeries(base).ok).toBe(true);

    const bad = (mutate: (series: any) => void) => {
      const series = clone(VECTOR_SAMPLE) as any;
      mutate(series);
      const result = validateAvatarSeries(series);
      expect(result.ok).toBe(false);
      return result.ok ? [] : result.errors.join("；");
    };

    expect(bad((s) => { s.characters[0].parts = []; })).toContain("parts 不能为空");
    expect(bad((s) => { s.characters[0].parts = s.characters[0].parts.filter((p: any) => p.role !== "eyes"); })).toContain("眼睛部件");
    expect(bad((s) => { s.characters[0].parts[0].d = ""; })).toContain("d 不能为空");
    expect(bad((s) => { s.characters[0].parts[0].fill = "neon"; })).toContain("颜色「neon」无效");
    expect(bad((s) => { s.characters[0].expressions.done.mouth[0].stroke = "sparkle"; })).toContain("颜色「sparkle」无效");
    expect(bad((s) => { s.characters[0].expressions = { dizzy: {} }; })).toContain("未知状态");
    expect(bad((s) => { s.hob = "hub"; s.characters = s.characters.filter((c: any) => c.id !== "hub"); })).toContain("hob");
    expect(bad((s) => { s.characters[1].id = "hub"; })).toContain("角色 id 重复");
    expect(bad((s) => { s.viewBoxSize = 4; })).toContain("viewBoxSize");
  });
});

describe("火苗系列和改之前一模一样", () => {
  it("每件道具、每种颜色渲染出来的行、调色板、圆底、偏移都和 spriteArt 一致", () => {
    for (const prop of PROP_IDS) {
      for (const color of COLOR_IDS) {
        const sprite = spriteId(prop, color);
        const before = spriteArt(sprite);
        const after = renderAvatar({ series: FLAME_SERIES, characterId: prop, sprite });
        expect(after.kind).toBe("pixel");
        if (after.kind !== "pixel") continue;
        expect(after.rows, `${sprite} 的行`).toEqual(before.rows);
        expect(after.pal, `${sprite} 的调色板`).toEqual(before.pal);
        expect(after.bg, `${sprite} 的圆底`).toBe(before.bg);
        expect(after.offset, `${sprite} 的偏移`).toEqual(before.offset);
      }
    }
  });

  it("自画道具、认不出的旧数据、没给角色时的兜底也和以前一样", () => {
    const prop: CustomProp = {
      art: ["................", ".....kkkk.......", "....kwwwwk......", "....kwwwwk......", ".....kkkk......."],
      pal: { w: "#ffffff" },
      dx: 2,
    };
    for (const sprite of ["custom", "custom:teal"]) {
      const before = spriteArt(sprite, prop);
      const after = renderAvatar({ series: FLAME_SERIES, characterId: "custom", sprite, prop });
      expect(after.kind).toBe("pixel");
      if (after.kind === "pixel") expect(after.rows).toEqual(before.rows);
    }
    // 认不出的 sprite（旧版生成头像）照旧画成灰蓝的空手火苗
    const fallback = spriteArt("img:img-old.png");
    const after = renderAvatar({ series: FLAME_SERIES, characterId: "hob", sprite: "img:img-old.png" });
    expect(after.kind).toBe("pixel");
    if (after.kind === "pixel") {
      expect(after.rows).toEqual(fallback.rows);
      expect(after.bg).toBe(fallback.bg);
    }
    // 直接画 sprite（不给角色）也走同一条路
    expect(renderAvatar({ series: FLAME_SERIES, sprite: "server:red" })).toMatchObject({ kind: "pixel", rows: spriteArt("server:red").rows });
    expect(renderAvatar({ series: FLAME_SERIES, sprite: customSprite("teal"), prop })).toMatchObject({ kind: "pixel", rows: spriteArt("custom:teal", prop).rows });
  });

  it("火苗的像素画有一份快照，改画法时看得出来", () => {
    const art = renderAvatar({ series: FLAME_SERIES, characterId: "server", sprite: "server:slate" });
    expect(art.kind).toBe("pixel");
    if (art.kind === "pixel") expect(art.rows).toMatchSnapshot();
  });
});

describe("像素系列按外框缩放进圆框", () => {
  // 头像圆是 svg 画框的内切圆：`.av svg` 占圆直径的 78%，所以圆的半径相当于画框边长的 0.5/0.78
  const CIRCLE_RADIUS = 0.5 / 0.78;

  const pixels = (rows: string[]) => rows.flatMap((row, y) => [...row].flatMap((ch, x) => (ch === "." ? [] : [[x, y] as [number, number]])));

  it("每只按自己外框的最长边缩放并居中，16 只占的比例一样", () => {
    for (const c of ANIMALS_PIXEL_SERIES.characters) {
      const art = renderAvatar({ series: ANIMALS_PIXEL_SERIES, characterId: c.id, sprite: "hob" });
      expect(art.kind, c.id).toBe("pixel");
      if (art.kind !== "pixel") continue;
      const pts = pixels(art.rows);
      const x0 = Math.min(...pts.map((p) => p[0])), x1 = Math.max(...pts.map((p) => p[0])) + 1;
      const y0 = Math.min(...pts.map((p) => p[1])), y1 = Math.max(...pts.map((p) => p[1])) + 1;
      // 画框边长按外框最长边算，不同大小的角色并排看着一样大
      expect(art.size, c.id).toBeCloseTo(Math.max(x1 - x0, y1 - y0) / PIXEL_FRAME_FILL, 6);
      // 外框中心落在画框正中；没有圆底的 free 用的也是这个框
      expect(art.offset[0] + art.size / 2, c.id).toBeCloseTo((x0 + x1) / 2, 6);
      expect(art.offset[1] + art.size / 2, c.id).toBeCloseTo((y0 + y1) / 2, 6);
    }
  });

  it("耳朵、鬃毛、角都在圆里，四周还留一点边", () => {
    for (const c of ANIMALS_PIXEL_SERIES.characters) {
      const art = renderAvatar({ series: ANIMALS_PIXEL_SERIES, characterId: c.id, sprite: "hob" });
      if (art.kind !== "pixel") continue;
      const cx = art.offset[0] + art.size / 2;
      const cy = art.offset[1] + art.size / 2;
      let farthest = 0;
      for (const [x, y] of pixels(art.rows)) {
        for (const [px, py] of [[x, y], [x + 1, y], [x, y + 1], [x + 1, y + 1]]) {
          farthest = Math.max(farthest, Math.hypot(px - cx, py - cy) / art.size);
        }
      }
      // 像素的远角也不能出圆，并且至少留出圆半径 3% 的边
      expect(farthest, c.id).toBeLessThan(CIRCLE_RADIUS * 0.97);
    }
  });

  it("插件装来的像素系列也按自己外框缩放，火苗的画框保持原样", () => {
    // 32 格网格里只占左上角 10×8 的一块
    const rows = Array.from({ length: 32 }, (_, y) => Array.from({ length: 32 }, (_, x) => (y >= 5 && y < 13 && x >= 7 && x < 17 ? "k" : ".")).join(""));
    const series: PixelAvatarSeries = {
      ...clone(FLAME_SERIES),
      id: "blob-series",
      name: "一块",
      nameEn: "Blob",
      size: 32,
      characters: [{ id: "blob", name: "块", nameEn: "Blob", keywords: [], eyeBg: "k", pal: { k: "#222222" }, art: rows }],
      hob: "blob",
      colorSlots: {},
    };
    const art = renderAvatar({ series, characterId: "blob", sprite: "hob" });
    expect(art.kind).toBe("pixel");
    if (art.kind === "pixel") {
      expect(art.size).toBeCloseTo(10 / PIXEL_FRAME_FILL, 6);
      expect(art.offset[0] + art.size / 2).toBeCloseTo(12, 6);
      expect(art.offset[1] + art.size / 2).toBeCloseTo(9, 6);
    }
    // 火苗不过这一道：画框还是 16 格
    const flame = renderAvatar({ series: FLAME_SERIES, characterId: "hob", sprite: "hob" });
    if (flame.kind === "pixel") expect(flame.size).toBe(16);
  });
});

describe("按系列渲染", () => {
  it("生图系列直接画那张图，不跟助手颜色变", () => {
    const art = renderAvatar({ series: ANIMALS_FLAT_SERIES, characterId: "panda", sprite: "server:teal" });
    expect(art).toMatchObject({ kind: "image", src: "/avatars/animals-flat/panda.webp", bg: "transparent", hasCustomExpression: false });
    // 换个颜色、换个 sprite，图片都一样
    expect(renderAvatar({ series: ANIMALS_FLAT_SERIES, characterId: "panda", sprite: "hob:red" })).toMatchObject({ kind: "image", src: "/avatars/animals-flat/panda.webp" });
  });

  it("生图系列没分到角色时用 Hob 那张；按状态另给图就换，没给就用 idle", () => {
    expect(renderAvatar({ series: ANIMALS_CLAY_SERIES, sprite: "hob" })).toMatchObject({ kind: "image", src: "/avatars/animals-clay/lion.webp" });
    const withExpression: ImageAvatarSeries = {
      ...clone(IMAGE_SAMPLE),
      characters: [
        { id: "hub", name: "中枢", keywords: ["主助手"], src: "/a.webp", expressions: { done: "/b.webp" } },
        { id: "node", name: "节点", keywords: ["任务"], src: "/c.webp" },
      ],
    };
    expect(renderAvatar({ series: withExpression, characterId: "hub", sprite: "hob", expression: "done" })).toMatchObject({ kind: "image", src: "/b.webp", hasCustomExpression: true });
    // 没给的状态用 src 那张
    expect(renderAvatar({ series: withExpression, characterId: "hub", sprite: "hob", expression: "think" })).toMatchObject({ kind: "image", src: "/a.webp", hasCustomExpression: false });
    expect(renderAvatar({ series: withExpression, characterId: "node", sprite: "hob", expression: "done" })).toMatchObject({ kind: "image", src: "/c.webp" });
  });

  it("像素系列的按状态表情：换了眼睛，没给的状态退回原来的眼睛", () => {
    const series: AvatarSeries = {
      ...clone(FLAME_SERIES),
      id: "pixel-sample",
      characters: clone(FLAME_SERIES.characters).map((c) =>
        c.id === "page"
          ? { ...c, expressions: { done: { eyes: [{ x: 5, y: 6, ch: "k" }, { x: 10, y: 6, ch: "k" }] } } }
          : c,
      ),
    };
    const normal = renderAvatar({ series, characterId: "page", sprite: "page" });
    const done = renderAvatar({ series, characterId: "page", sprite: "page", expression: "done" });
    expect(done.kind).toBe("pixel");
    if (done.kind !== "pixel" || normal.kind !== "pixel") return;
    expect(done.hasCustomExpression).toBe(true);
    expect(normal.hasCustomExpression).toBe(false);
    // 闭眼：原来的四个眼睛像素没了，换成两个描边色的像素
    expect(done.rows.join("").split("e").length - 1).toBe(0);
    expect(done.rows.join("")).not.toBe(normal.rows.join(""));
    const think = renderAvatar({ series, characterId: "page", sprite: "page", expression: "think" });
    if (think.kind === "pixel") expect(think.rows).toEqual(normal.rows);
  });

  it("矢量系列画成 SVG path，眼睛单独一层，颜色跟着色位走，表情能换嘴", () => {
    const art = renderAvatar({ series: VECTOR_SAMPLE, characterId: "node", sprite: "page:red" });
    expect(art.kind).toBe("vector");
    if (art.kind !== "vector") return;
    expect(art.viewBoxSize).toBe(64);
    expect(art.eyeParts).toHaveLength(2);
    expect(art.bodyParts[0].fill).toBe("#ffd2a8"); // red 的次色（shade）
    expect(art.bodyParts[0].stroke).toBe("#40261a");

    const done = renderAvatar({ series: VECTOR_SAMPLE, characterId: "hub", sprite: "hob", expression: "done" });
    expect(done.kind).toBe("vector");
    if (done.kind !== "vector") return;
    expect(done.hasCustomExpression).toBe(true);
    expect(done.bodyParts.some((part) => part.d === "M22 42q10 8 20 0")).toBe(true);
    expect(done.bodyParts.some((part) => part.d === "M24 44h16")).toBe(false);
    expect(done.eyeParts).toHaveLength(2);
  });
});

describe("换系列时怎么分角色", () => {
  const team = [
    assistant({ id: "hob", name: "Hob", primary: true, duty: "主助手", sprite: "hob" }),
    assistant({ id: "writer", name: "写作", duty: "周报和文章", sprite: "page", createdAt: "2026-01-02T00:00:00.000Z" }),
    assistant({ id: "ops", name: "服务器", duty: "线上和机器", sprite: "server", createdAt: "2026-01-03T00:00:00.000Z" }),
    assistant({ id: "coder", name: "开发", duty: "代码和部署", sprite: "code", createdAt: "2026-01-04T00:00:00.000Z" }),
  ];

  it("同一组助手每次分到的一样，换个顺序也不变", () => {
    const first = resolveSeriesPicks(ANIMALS_FLAT_SERIES, team);
    const again = resolveSeriesPicks(ANIMALS_FLAT_SERIES, [...team].reverse());
    expect(again).toEqual(first);
    expect(first.hob).toBe(ANIMALS_FLAT_SERIES.hob);
    expect(Object.keys(first)).toHaveLength(team.length);
    // 每个角色只分给一个助手
    expect(new Set(Object.values(first)).size).toBe(team.length);
  });

  it("按职责关键词挑：写文章的分到猫，线上机器的分到企鹅", () => {
    const picks = resolveSeriesPicks(ANIMALS_FLAT_SERIES, team);
    expect(picks.writer).toBe("cat");
    expect(picks.ops).toBe("penguin");
  });

  it("撞了换下一个最合适的，不重复分同一个角色", () => {
    const twins = [
      assistant({ id: "hob", name: "Hob", primary: true, sprite: "hob" }),
      assistant({ id: "a", name: "写作一号", duty: "周报和文章", sprite: "page", createdAt: "2026-01-02T00:00:00.000Z" }),
      assistant({ id: "b", name: "写作二号", duty: "周报和文章", sprite: "page", createdAt: "2026-01-03T00:00:00.000Z" }),
    ];
    const picks = resolveSeriesPicks(ANIMALS_FLAT_SERIES, twins);
    expect(picks.a).toBe("cat");
    expect(picks.b).not.toBe("cat");
    expect(new Set([picks.a, picks.b]).size).toBe(2);
  });

  it("选角结果不再看 avatarPicks；火苗系列按 sprite 里的道具", () => {
    const picked = team.map((a) => (a.id === "ops" ? { ...a, avatarPicks: { "animals-flat": "whale" } } : a));
    expect(resolveSeriesPicks(ANIMALS_FLAT_SERIES, picked).ops).not.toBe("whale");
    // 火苗系列仍然按 sprite 里的道具
    expect(resolveSeriesPicks(FLAME_SERIES, picked).ops).toBe("server");
    // 自画的记成 custom
    const custom = [assistant({ id: "x", sprite: "custom" })];
    expect(resolveSeriesPicks(FLAME_SERIES, custom).x).toBe("custom");
    // 迁完不写 avatarPicks；存着的旧值也不再影响分角色
    const flamePicked = [assistant({ id: "y", sprite: "page", avatarPicks: { flame: "book" } })];
    expect(resolveSeriesPicks(FLAME_SERIES, flamePicked).y).toBe("page");
    // 手画的 animals 系列已经没有了：存着的选择不报错，重新自动分配
    const old = [assistant({ id: "old", name: "写作", duty: "周报和文章", sprite: "page", avatarPicks: { animals: "frog" } })];
    expect(() => resolveSeriesPicks(ANIMALS_FLAT_SERIES, old)).not.toThrow();
    expect(resolveSeriesPicks(ANIMALS_FLAT_SERIES, old).old).toBe("cat");
  });

  it("草稿也先分一个角色，避开已经用掉的", () => {
    const character = draftCharacter(ANIMALS_FLAT_SERIES, team, {
      id: "d-1",
      name: "写作二号",
      duty: "周报和文章",
      dutyLong: "",
      sprite: "page",
      createdAt: "2026-02-01T00:00:00.000Z",
    });
    const taken = new Set(Object.values(resolveSeriesPicks(ANIMALS_FLAT_SERIES, team)));
    expect(taken.has(character)).toBe(false);
  });
});

describe("设置里存头像系列", () => {
  it("能存、重启后还在；不认识的值存不进去；旧的 animals 读回默认", () => {
    const hob = makeHob();
    try {
      const settings = hob.runtime.settings;
      expect(settings.settings.general.avatarSeries).toBe("flame");
      const revision = settings.get().revision;
      const next = settings.patch(revision, { general: { avatarSeries: "animals-clay" } });
      expect(next?.settings.general.avatarSeries).toBe("animals-clay");
      expect(() => settings.patch(next!.revision, { general: { avatarSeries: "space" as never } })).toThrow("头像系列无效");
      // 重新打开（模拟重启）读回同一个值
      expect(new SettingsStore(hob.home).settings.general.avatarSeries).toBe("animals-clay");
    } finally {
      hob.close();
    }
  });

  it("PATCH 助手时写选角结果；不认识的角色不收；火苗不选角色", async () => {
    const hob = makeHob();
    const app = createApp(hob.runtime, { home: hob.home });
    try {
      const login = await app.request("/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "test" }),
      });
      const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
      const patch = (body: Record<string, unknown>) =>
        app.request("/api/assistants/hob", {
          method: "PATCH",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      expect((await patch({ avatarPicks: { "animals-flat": "whale" } })).status).toBe(200);
      expect(hob.runtime.casting.row(getAvatarSeries("animals-flat"), "hob")).toMatchObject({ characterId: "whale", picked: true });
      expect(hob.runtime.store.assistant("hob")!.avatarPicks).toBeUndefined();
      // 火苗按道具显示，不选角色：这条不改选角
      expect((await patch({ avatarPicks: { flame: "book" } })).status).toBe(200);
      expect(hob.runtime.casting.row(getAvatarSeries("animals-flat"), "hob")).toMatchObject({ characterId: "whale" });
      // 不存在的角色不收
      const bad = await patch({ avatarPicks: { "animals-flat": "dragon" } });
      expect(bad.status).toBe(400);
      expect(((await bad.json()) as { error: string }).error).toBe("头像角色不存在。");
      expect(hob.runtime.casting.row(getAvatarSeries("animals-flat"), "hob")).toMatchObject({ characterId: "whale" });
      // 传 null 清掉这一行
      expect((await patch({ avatarPicks: { "animals-flat": null } })).status).toBe(200);
      expect(hob.runtime.casting.row(getAvatarSeries("animals-flat"), "hob")).toBeUndefined();
      // 换颜色照旧生效（生图系列下也有效，只是不显示）
      expect((await patch({ sprite: "hob:teal" })).status).toBe(200);
      expect(hob.runtime.store.assistant("hob")!.sprite).toBe("hob:teal");
    } finally {
      hob.close();
    }
  });

  it("生图系列下 set_avatar 改颜色生效，改道具看不到变化所以不改、返回里说清该用什么", async () => {
    const hob = makeHob();
    try {
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, { general: { avatarSeries: "animals-flat" } });
      const tool = buildRouterTools(hob.runtime, "hob").find((item) => item.name === "set_avatar")!;
      const run = async (args: Record<string, unknown>) => {
        const result = (await tool.execute("t", args)) as { content: { text: string }[]; isError?: boolean };
        return { text: result.content[0].text, isError: Boolean(result.isError) };
      };

      // 只改颜色：照旧生效，返回不多说
      const colored = await run({ sprite: "hob", color: "teal" });
      expect(colored.isError).toBe(false);
      expect(hob.runtime.store.assistant("hob")!.sprite).toBe("hob:teal");
      expect(colored.text).not.toContain("火苗系列");

      // 改道具：当前系列画不出来，不改，返回里说清用 character 或 generate
      const propped = await run({ sprite: "bird" });
      expect(propped.isError).toBe(true);
      expect(hob.runtime.store.assistant("hob")!.sprite).toBe("hob:teal");
      expect(propped.text).toContain("当前头像系列是「扁平插画」");
      expect(propped.text).toContain("character");

      // 当前系列下画出来的还是分到的角色，不受道具影响
      const picks = resolveSeriesPicks(ANIMALS_FLAT_SERIES, hob.runtime.store.assistants());
      const art = renderAvatar({ series: ANIMALS_FLAT_SERIES, characterId: picks.hob, sprite: "hob:teal" });
      expect(art).toMatchObject({ kind: "image", src: "/avatars/animals-flat/lion.webp" });
    } finally {
      hob.close();
    }
  });
});
