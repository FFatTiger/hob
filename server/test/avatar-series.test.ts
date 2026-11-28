import { describe, expect, it } from "vitest";
import {
  ANIMALS_SERIES,
  BUILTIN_AVATAR_SERIES,
  DEFAULT_AVATAR_SERIES,
  FLAME_SERIES,
  draftCharacter,
  getAvatarSeries,
  isAvatarSeriesId,
  renderAvatar,
  resolveSeriesPicks,
  validateAvatarSeries,
  type AvatarSeries,
  type VectorAvatarSeries,
} from "../../shared/avatar-series.ts";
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

describe("头像系列格式", () => {
  it("自带的两套系列都能通过校验，默认是火苗", () => {
    for (const series of BUILTIN_AVATAR_SERIES) {
      const result = validateAvatarSeries(series);
      expect(result.ok, `${series.id}: ${result.ok ? "" : result.errors.join("；")}`).toBe(true);
    }
    expect(DEFAULT_AVATAR_SERIES).toBe("flame");
    expect(isAvatarSeriesId("animals")).toBe(true);
    expect(isAvatarSeriesId("nope")).toBe(false);
    expect(getAvatarSeries(undefined).id).toBe("flame");
    expect(getAvatarSeries("missing").id).toBe("flame");
  });

  it("动物系列是 16×16、18 个角色，Hob 有自己的形象，关键词齐全", () => {
    expect(ANIMALS_SERIES.characters).toHaveLength(18);
    expect(ANIMALS_SERIES.characters.map((c) => c.id)).toContain(ANIMALS_SERIES.hob);
    for (const character of ANIMALS_SERIES.characters) {
      expect(character.art).toHaveLength(16);
      for (const row of character.art) expect(row).toHaveLength(16);
      expect(character.keywords.length).toBeGreaterThan(0);
    }
    // 眼睛都在同一位置，现有的眨眼、看一圈才用得上
    const eyeSpots = ANIMALS_SERIES.characters.map((character) => {
      const spots: string[] = [];
      character.art.forEach((row, y) => [...row].forEach((ch, x) => { if (ch === "e") spots.push(`${x},${y}`); }));
      return spots.join(" ");
    });
    expect(new Set(eyeSpots).size).toBe(1);
    expect(eyeSpots[0]).toBe("5,6 10,6 5,7 10,7");
  });

  it("领口只有一块主色领巾，不再画两道横条", () => {
    for (const character of ANIMALS_SERIES.characters) {
      const primaryRows = character.art
        .map((row, y) => ({ y, row }))
        .filter(({ row }) => row.includes("a"));
      expect(primaryRows.length, `${character.id} 的领巾行数`).toBeLessThanOrEqual(2);
      if (primaryRows.length === 2) expect(primaryRows[1].y - primaryRows[0].y, `${character.id} 的领巾不连续`).toBe(1);
      for (const { row } of primaryRows) {
        expect([...row].filter((ch) => ch === "a").length, `${character.id} 的领巾太宽`).toBeLessThanOrEqual(8);
      }
      // 次色不再上身，动物身上只有一种助手颜色
      expect(character.art.join(""), `${character.id} 还在用次色`).not.toContain("b");
    }
  });

  it("像素系列：尺寸、颜色数、眼睛、Hob 位、重复 id 都有校验", () => {
    const base = clone(ANIMALS_SERIES) as AvatarSeries;
    expect(validateAvatarSeries(base).ok).toBe(true);

    const bad = (mutate: (series: any) => void) => {
      const series = clone(ANIMALS_SERIES) as any;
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
    expect(bad((s) => { s.kind = "svg"; })).toContain("kind 必须是 pixel 或 vector");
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

describe("按系列渲染", () => {
  it("动物系列画的是分到的动物，颜色还是助手自己的颜色", () => {
    const art = renderAvatar({ series: ANIMALS_SERIES, characterId: "panda", sprite: "server:teal" });
    expect(art.kind).toBe("pixel");
    if (art.kind !== "pixel") return;
    expect(art.rows).toEqual(ANIMALS_SERIES.characters.find((c) => c.id === "panda")!.art);
    // teal 的主色进了色位 a
    expect(art.pal.a).toBe("#20b8b0");
    expect(art.bg).toBe("#d6f3f1");
  });

  it("没有分到角色时退到系列的 Hob 形象，不报错", () => {
    const art = renderAvatar({ series: ANIMALS_SERIES, sprite: "hob" });
    expect(art.kind).toBe("pixel");
    if (art.kind === "pixel") expect(art.rows).toEqual(ANIMALS_SERIES.characters.find((c) => c.id === ANIMALS_SERIES.hob)!.art);
  });

  it("按状态给的表情会换掉眼睛，没给的退回原来的眼睛", () => {
    const series: AvatarSeries = {
      ...clone(ANIMALS_SERIES),
      characters: clone(ANIMALS_SERIES.characters).map((c) =>
        c.id === "cat"
          ? { ...c, expressions: { done: { eyes: [{ x: 5, y: 6 }, { x: 10, y: 6 }, { x: 5, y: 7 }, { x: 10, y: 7 }] } } }
          : c,
      ),
    };
    const cat = series.characters.find((c) => c.id === "cat")!;
    const normal = renderAvatar({ series, characterId: "cat", sprite: "page" });
    const done = renderAvatar({ series, characterId: "cat", sprite: "page", expression: "done" });
    expect(done.kind).toBe("pixel");
    if (done.kind !== "pixel" || normal.kind !== "pixel") return;
    expect(done.hasCustomExpression).toBe(true);
    expect(normal.hasCustomExpression).toBe(false);
    // 眼睛还是 4 个像素，只是眼睛下面的底色换成了脸
    expect(done.rows.join("").split("e").length - 1).toBe(4);
    expect(done.rows.join("")).toBe(cat.art.join(""));
    // 没给这个状态：和平时一样
    const think = renderAvatar({ series, characterId: "cat", sprite: "page", expression: "think" });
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
    const first = resolveSeriesPicks(ANIMALS_SERIES, team);
    const again = resolveSeriesPicks(ANIMALS_SERIES, [...team].reverse());
    expect(again).toEqual(first);
    expect(first.hob).toBe(ANIMALS_SERIES.hob);
    expect(Object.keys(first)).toHaveLength(team.length);
    // 每个角色只分给一个助手
    expect(new Set(Object.values(first)).size).toBe(team.length);
  });

  it("按职责关键词挑：写文章的分到猫，线上机器的分到企鹅", () => {
    const picks = resolveSeriesPicks(ANIMALS_SERIES, team);
    expect(picks.writer).toBe("cat");
    expect(picks.ops).toBe("penguin");
  });

  it("撞了换下一个最合适的，不重复分同一个角色", () => {
    const twins = [
      assistant({ id: "hob", name: "Hob", primary: true, sprite: "hob" }),
      assistant({ id: "a", name: "写作一号", duty: "周报和文章", sprite: "page", createdAt: "2026-01-02T00:00:00.000Z" }),
      assistant({ id: "b", name: "写作二号", duty: "周报和文章", sprite: "page", createdAt: "2026-01-03T00:00:00.000Z" }),
    ];
    const picks = resolveSeriesPicks(ANIMALS_SERIES, twins);
    expect(picks.a).toBe("cat");
    expect(picks.b).not.toBe("cat");
    expect(new Set([picks.a, picks.b]).size).toBe(2);
  });

  it("选过的角色优先，换回原来的系列也还在", () => {
    const picked = team.map((a) => (a.id === "ops" ? { ...a, avatarPicks: { animals: "whale" } } : a));
    expect(resolveSeriesPicks(ANIMALS_SERIES, picked).ops).toBe("whale");
    // 火苗系列仍然按 sprite 里的道具
    expect(resolveSeriesPicks(FLAME_SERIES, picked).ops).toBe("server");
    // 自画的记成 custom
    const custom = [assistant({ id: "x", sprite: "custom" })];
    expect(resolveSeriesPicks(FLAME_SERIES, custom).x).toBe("custom");
    // 火苗系列选过道具时也优先
    const flamePicked = [assistant({ id: "y", sprite: "page", avatarPicks: { flame: "book" } })];
    expect(resolveSeriesPicks(FLAME_SERIES, flamePicked).y).toBe("book");
  });

  it("草稿也先分一个角色，避开已经用掉的", () => {
    const character = draftCharacter(ANIMALS_SERIES, team, {
      id: "d-1",
      name: "写作二号",
      duty: "周报和文章",
      dutyLong: "",
      sprite: "page",
      createdAt: "2026-02-01T00:00:00.000Z",
    });
    const taken = new Set(Object.values(resolveSeriesPicks(ANIMALS_SERIES, team)));
    expect(taken.has(character)).toBe(false);
  });
});

describe("设置里存头像系列", () => {
  it("能存、重启后还在；不认识的值存不进去", () => {
    const hob = makeHob();
    try {
      const settings = hob.runtime.settings;
      expect(settings.settings.general.avatarSeries).toBe("flame");
      const revision = settings.get().revision;
      const next = settings.patch(revision, { general: { avatarSeries: "animals" } });
      expect(next?.settings.general.avatarSeries).toBe("animals");
      expect(() => settings.patch(next!.revision, { general: { avatarSeries: "space" as never } })).toThrow("头像系列无效");
      // 重新打开（模拟重启）读回同一个值
      expect(new SettingsStore(hob.home).settings.general.avatarSeries).toBe("animals");
    } finally {
      hob.close();
    }
  });

  it("PATCH 助手时按系列存角色，换回来还在；不认识的角色不收", async () => {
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
      expect((await patch({ avatarPicks: { animals: "whale" } })).status).toBe(200);
      expect(hob.runtime.store.assistant("hob")!.avatarPicks).toEqual({ animals: "whale" });
      // 再换火苗系列的角色：两个系列各记各的
      expect((await patch({ avatarPicks: { flame: "book" } })).status).toBe(200);
      expect(hob.runtime.store.assistant("hob")!.avatarPicks).toEqual({ animals: "whale", flame: "book" });
      // 不存在的角色不收
      const bad = await patch({ avatarPicks: { animals: "dragon" } });
      expect(bad.status).toBe(400);
      expect(((await bad.json()) as { error: string }).error).toBe("头像角色不存在。");
      expect(hob.runtime.store.assistant("hob")!.avatarPicks).toEqual({ animals: "whale", flame: "book" });
      // 传 null 清掉一个系列
      expect((await patch({ avatarPicks: { animals: null } })).status).toBe(200);
      expect(hob.runtime.store.assistant("hob")!.avatarPicks).toEqual({ flame: "book" });
      // 换颜色照旧生效（动物系列下也有效）
      expect((await patch({ sprite: "hob:teal" })).status).toBe(200);
      expect(hob.runtime.store.assistant("hob")!.sprite).toBe("hob:teal");
    } finally {
      hob.close();
    }
  });

  it("动物系列下 set_avatar 改颜色生效，改道具只记下来并在返回里写明", async () => {
    const hob = makeHob();
    try {
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, { general: { avatarSeries: "animals" } });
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

      // 改道具：存下来，返回里写明当前系列和道具在哪显示
      const propped = await run({ sprite: "bird" });
      expect(propped.isError).toBe(false);
      expect(hob.runtime.store.assistant("hob")!.sprite).toBe("bird");
      expect(propped.text).toContain("当前头像系列是动物，道具在火苗系列里显示");

      // 当前系列下画出来的还是分到的动物，不受道具影响
      const picks = resolveSeriesPicks(ANIMALS_SERIES, hob.runtime.store.assistants());
      const art = renderAvatar({ series: ANIMALS_SERIES, characterId: picks.hob, sprite: "bird" });
      expect(art.kind).toBe("pixel");
      if (art.kind === "pixel") expect(art.rows).toEqual(ANIMALS_SERIES.characters.find((c) => c.id === ANIMALS_SERIES.hob)!.art);
    } finally {
      hob.close();
    }
  });
});
