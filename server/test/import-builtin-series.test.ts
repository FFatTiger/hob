import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ANIMALS_CAST, DUTY_SLOTS, type AvatarCast } from "../../shared/avatar-cast.ts";
import { ANIMALS_FLAT_SERIES, ANIMALS_PIXEL_SERIES, resolveSeriesPicks, validateAvatarSeries, type AvatarSeries } from "../../shared/avatar-series.ts";
import { avatarStyleById } from "../../shared/avatar-styles.ts";
import type { AvatarRole } from "../../shared/avatar-roles.ts";
import type { Assistant } from "../../shared/types.ts";
import { IMAGE_CONTRACT, PIXEL_CONTRACT } from "../src/avatar-prompt.ts";

const script = join(import.meta.dirname, "..", "..", "scripts", "import-builtin-series.mjs");
const repo = join(import.meta.dirname, "..", "..");
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 一个临时的「仓库」：只有脚本要写的那个文件和目录，脚本读角色表和校验还是从真仓库来。 */
function fakeRepo() {
  const root = mkdtempSync(join(tmpdir(), "hob-import-"));
  temps.push(root);
  mkdirSync(join(root, "shared"), { recursive: true });
  copyFileSync(join(repo, "shared", "avatar-builtin-extra.ts"), join(root, "shared", "avatar-builtin-extra.ts"));
  copyFileSync(join(repo, "shared", "avatar-cast.ts"), join(root, "shared", "avatar-cast.ts"));
  return root;
}

/** 一套设计完的系列目录：像素的网格照自带像素动物，插画的图用扁平动物的图冒充（文件名是 run id）。 */
function seriesDir(kind: "pixel" | "image", options: { cast?: string | null; missing?: string[] } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "hob-import-series-"));
  temps.push(dir);
  const base = kind === "pixel" ? ANIMALS_PIXEL_SERIES : ANIMALS_FLAT_SERIES;
  const characters = base.characters
    .filter((c) => !(options.missing ?? []).includes(c.id))
    .map((c, index) => {
      if (kind === "pixel") return c;
      const file = `gen-img${String(index).padStart(3, "0")}.webp`;
      copyFileSync(join(repo, "web", "public", "avatars", "animals-flat", `${c.id}.webp`), join(dir, file));
      return { ...c, src: `/api/avatars/user-src001/${file}` };
    });
  const series = {
    ...base,
    id: "user-src001",
    name: kind === "pixel" ? "羊毛毡动物" : "水彩动物",
    origin: { source: "user" },
    ...(options.cast === undefined ? {} : options.cast === null ? { cast: undefined } : { cast: options.cast }),
    design: { status: "ready", description: "x", refs: [], createdAt: "" },
    characters,
  };
  writeFileSync(join(dir, "series.json"), JSON.stringify(series, null, 2));
  return dir;
}

function run(args: string[], cwd: string): { code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [script, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { code: 0, stdout, stderr: "" };
  } catch (error) {
    const e = error as { status: number; stdout: string; stderr: string };
    return { code: e.status, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

/** 从 avatar-builtin-extra.ts 里把新加的那一项的字段拿出来（characters 那一行是表达式，去掉）。 */
function itemFields(extra: string): Record<string, unknown> {
  const item = extra.split("// @@series\n")[1] ?? "";
  const body = item.slice(item.indexOf("{") + 1, item.indexOf("\n  },"));
  const fields = body.split("\n").filter((line) => !line.startsWith("    characters:")).map((line) => line.trim()).join("\n").replace(/,$/, "");
  return JSON.parse(`{\n${fields}\n}`) as Record<string, unknown>;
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

/** 16 个职责位在测试系列里的角色名（2 到 6 个字）。 */
const DUTY_ROLE_NAMES = ["鲸鱼娘", "纸页鲸", "闹钟鲸", "火箭鲸", "书页鲸", "调色鲸", "看板鲸", "机柜鲸", "终端鲸", "盾牌鲸", "钱袋鲸", "小虫鲸", "哑铃鲸", "小屋鲸", "圆柱鲸", "信号鲸"];

/** 一套按常见职责位设计完的系列目录：series.json 带选角表，每个职责一个 gen-*.json（插画另带图）。 */
function dutySeriesDir(kind: "pixel" | "image", options: { missing?: string[]; variant?: boolean } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "hob-import-duty-"));
  temps.push(dir);
  const roles: AvatarRole[] = [];
  DUTY_SLOTS.forEach((slot, index) => {
    // 主助手是内置的，id 固定是 hob；其余职责位的助手 id 就是职责位 id
    const owner = slot.id === "main" ? "hob" : slot.id;
    const name = DUTY_ROLE_NAMES[index]!;
    const subject = options.variant
      ? "a chubby chibi whale girl with a round face and a bow"
      : `a chubby chibi whale girl number ${index + 1} with a round face`;
    // 选角表在选角那一步就给全部 16 个助手写好了，没画好的只是没有角色文件
    roles.push({ assistantId: owner, name, subject, action: `holding a small prop number ${index + 1}`, emblem: slot.id !== "main" });
    if ((options.missing ?? []).includes(slot.id)) return;
    const id = `gen-d${String(index).padStart(3, "0")}`;
    const animal = ANIMALS_PIXEL_SERIES.characters[index]!;
    const character = kind === "pixel"
      ? { ...animal, id, name, keywords: [], defaultColor: slot.defaultColor }
      : { id, name, keywords: [], src: `/api/avatars/user-src001/${id}.webp` };
    if (kind === "image") copyFileSync(join(repo, "web", "public", "avatars", "animals-flat", `${animal.id}.webp`), join(dir, `${id}.webp`));
    writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, seriesId: "user-src001", owner, createdAt: new Date(Date.now() + index).toISOString(), subject, character }, null, 2));
  });
  const style = kind === "pixel" ? "pixel" : "flat";
  const series = {
    id: "user-src001",
    name: "小鲸鱼",
    kind,
    hob: "",
    supportsProps: false,
    style,
    origin: { source: "user" },
    generation: { style: "按选角表拼的出图提示词", prompt: "A single character avatar of {subject}.", refs: [], background: "#ff00ff" },
    ...(kind === "pixel" ? { size: ANIMALS_PIXEL_SERIES.size, ink: ANIMALS_PIXEL_SERIES.ink, colorSlots: {} } : {}),
    design: {
      status: "ready",
      description: "同一个 Q 版鲸鱼娘，每个职责拿着自己的工具做搞怪动作",
      refs: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      style,
      styleText: "Soft gouache illustration with rounded shapes and a warm palette.",
      base: "gen-d000",
      roles,
    },
    characters: [],
  };
  writeFileSync(join(dir, "series.json"), JSON.stringify(series, null, 2));
  return dir;
}

describe("scripts/import-builtin-series.mjs", () => {
  it("像素系列：网格写进 shared/avatar-<id>-pixel.ts，系列定义加进 avatar-builtin-extra.ts（带角色表、画风、生成模板），拼出来的过校验", async () => {
    const root = fakeRepo();
    const dir = seriesDir("pixel");
    const result = run([dir, "animals-wool", "Wool felt"], root);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("写了 shared/avatar-animals-wool-pixel.ts");
    expect(existsSync(join(root, "web", "public", "avatars"))).toBe(false);
    // 数据文件：和 avatar-animals-pixel.ts 同一个格式，内容就是源系列里的网格
    const dataFile = join(root, "shared", "avatar-animals-wool-pixel.ts");
    expect(readFileSync(dataFile, "utf8").split("\n").slice(0, 4)).toEqual([
      "// 「羊毛毡动物」的像素角色网格：由 scripts/import-builtin-series.mjs 从一套用「沿用动物」设计完的系列收进来，不要手改。",
      'import type { PixelAnimalArt } from "./avatar-animals-pixel.ts";',
      "",
      "export const ANIMALS_WOOL_PIXEL_ART: Record<string, PixelAnimalArt> = {",
    ]);
    const art = (await import(pathToFileURL(dataFile).href)) as { ANIMALS_WOOL_PIXEL_ART: Record<string, unknown> };
    expect(Object.keys(art.ANIMALS_WOOL_PIXEL_ART)).toEqual(ANIMALS_CAST.characters.map((c) => c.id));
    const lion = ANIMALS_PIXEL_SERIES.characters[0]!;
    expect(art.ANIMALS_WOOL_PIXEL_ART.lion).toEqual({ pal: lion.pal, eyeBg: lion.eyeBg, art: lion.art });
    // 定义文件：import 加在标记后，数组项加在另一个标记后，标记还在
    const extra = readFileSync(join(root, "shared", "avatar-builtin-extra.ts"), "utf8");
    expect(extra).toContain('import { ANIMALS_CAST } from "./avatar-cast.ts";');
    expect(extra).toContain('import { ANIMALS_WOOL_PIXEL_ART } from "./avatar-animals-wool-pixel.ts";');
    expect(extra).toContain("// @@series\n  {\n    \"id\": \"animals-wool\",\n    \"name\": \"羊毛毡动物\",\n    \"nameEn\": \"Wool felt\",");
    expect(extra).toContain("characters: ANIMALS_CAST.characters.map((character) => ({ id: character.id, name: character.name, nameEn: character.nameEn, keywords: character.keywords, defaultColor: character.defaultColor, ...ANIMALS_WOOL_PIXEL_ART[character.id] })),");
    const literal = itemFields(extra);
    expect(literal).toMatchObject({ id: "animals-wool", name: "羊毛毡动物", nameEn: "Wool felt", kind: "pixel", hob: "lion", supportsProps: false, cast: "animals", size: 36, ink: "#3a1300", colorSlots: {}, generation: { subjectClass: "动物", refs: ["lion", "cat", "fox"], background: "#ff00ff" } });
    // 把生成的两项拼起来（和 shared/avatar-series.ts 拼自带系列一样的办法）能过格式校验
    const composed = { ...literal, characters: ANIMALS_CAST.characters.map((c) => ({ id: c.id, name: c.name, nameEn: c.nameEn, keywords: c.keywords, defaultColor: c.defaultColor, ...(art.ANIMALS_WOOL_PIXEL_ART[c.id] as object) })) } as unknown as AvatarSeries;
    expect(validateAvatarSeries(composed).ok).toBe(true);
    expect(composed.characters.map((c) => c.id)).toEqual(ANIMALS_CAST.characters.map((c) => c.id));
    // 再收一次同一个 id：拒绝
    const again = run([dir, "animals-wool"], root);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("已经有「animals-wool」");
  });

  it("插画系列：图片拷成 web/public/avatars/<id>/<角色 id>.webp（文件名用角色 id），定义里的 src 指向它；png 的转成 webp", () => {
    const root = fakeRepo();
    const dir = seriesDir("image");
    // 把一张换成 png：要转
    const pngSource = join(repo, "server", "test", "fixtures", "avatar-gen", "image-flat-raw.png");
    const series = JSON.parse(readFileSync(join(dir, "series.json"), "utf8")) as AvatarSeries;
    copyFileSync(pngSource, join(dir, "gen-img000.png"));
    (series.characters[0] as { src: string }).src = "/api/avatars/user-src001/gen-img000.png";
    writeFileSync(join(dir, "series.json"), JSON.stringify(series, null, 2));
    const result = run([dir, "animals-paper"], root);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    const target = join(root, "web", "public", "avatars", "animals-paper");
    expect(readdirSync(target).sort()).toEqual(ANIMALS_CAST.characters.map((c) => `${c.id}.webp`).sort());
    // png 转出来的也是 webp（RIFF....WEBP）
    expect(readFileSync(join(target, "lion.webp")).subarray(0, 4).toString("latin1")).toBe("RIFF");
    expect(readFileSync(join(target, "lion.webp")).subarray(8, 12).toString("latin1")).toBe("WEBP");
    expect(existsSync(join(root, "shared", "avatar-animals-paper-pixel.ts"))).toBe(false);
    const extra = readFileSync(join(root, "shared", "avatar-builtin-extra.ts"), "utf8");
    expect(itemFields(extra)).toMatchObject({ id: "animals-paper", kind: "image", hob: "lion", cast: "animals", name: "水彩动物" });
    expect(itemFields(extra)).not.toHaveProperty("nameEn");
    expect(extra).toContain("characters: ANIMALS_CAST.characters.map((character) => ({ id: character.id, name: character.name, nameEn: character.nameEn, keywords: character.keywords, defaultColor: character.defaultColor, src: `/avatars/animals-paper/${character.id}.webp` })),");
    expect(extra).not.toContain("ANIMALS_WOOL");
    expect(extra).toContain('import { ANIMALS_CAST } from "./avatar-cast.ts";');
  });

  it("给了画风 id 就写进收进来的系列定义；不认识的说清可选哪几种", () => {
    const root = fakeRepo();
    const dir = seriesDir("image");
    const result = run([dir, "animals-paper", "Paper cut", "clay"], root);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(itemFields(readFileSync(join(root, "shared", "avatar-builtin-extra.ts"), "utf8"))).toMatchObject({ id: "animals-paper", name: "水彩动物", nameEn: "Paper cut", cast: "animals", style: "clay" });
    // 不给画风：定义里不写这一项
    const plain = run([seriesDir("pixel"), "animals-wool"], root);
    expect(plain.code).toBe(0);
    const extra = readFileSync(join(root, "shared", "avatar-builtin-extra.ts"), "utf8");
    expect(itemFields(extra)).toMatchObject({ id: "animals-wool", name: "羊毛毡动物", cast: "animals" });
    expect(itemFields(extra)).not.toHaveProperty("style");
    // 沿用角色表那条路也给新助手画头像的设计：一群不同的动物，基准是狮子，带标志物；画风句用收进来这套的画风
    expect(itemFields(extra)).toMatchObject({ castDesign: { base: "lion", emblem: true, style: avatarStyleById("pixel")!.prompt } });
    expect(extra.split("// @@series")[1]).toContain("\"id\": \"animals-paper\"");
    // 不认识的画风：说清可选哪几种，什么都没写
    const before = readFileSync(join(root, "shared", "avatar-builtin-extra.ts"), "utf8");
    const bad = run([seriesDir("image"), "animals-other", "", "watercolor"], root);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("画风「watercolor」不认识");
    expect(bad.stderr).toContain("pixel、flat、clay、painted");
    expect(readFileSync(join(root, "shared", "avatar-builtin-extra.ts"), "utf8")).toBe(before);
  });

  it("有角色没画完的不收，报出是哪几个；不是沿用角色表的、主助手角色不对的、id 不合法的也说清；什么都没写", () => {
    const root = fakeRepo();
    const missing = run([seriesDir("pixel", { missing: ["owl", "turtle"] }), "animals-x"], root);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("有 2 个角色没画完，不收：猫头鹰、乌龟");
    const noCast = run([seriesDir("pixel", { cast: null }), "animals-x"], root);
    expect(noCast.code).toBe(1);
    expect(noCast.stderr).toContain("没有写角色表");
    const badCast = run([seriesDir("pixel", { cast: "robots" }), "animals-x"], root);
    expect(badCast.code).toBe(1);
    expect(badCast.stderr).toContain("没有写角色表");
    const badId = run([seriesDir("pixel"), "animals-pixel"], root);
    expect(badId.code).toBe(1);
    expect(badId.stderr).toContain("无效");
    const dir = seriesDir("pixel");
    const series = JSON.parse(readFileSync(join(dir, "series.json"), "utf8")) as AvatarSeries;
    writeFileSync(join(dir, "series.json"), JSON.stringify({ ...series, hob: "cat" }));
    const badHob = run([dir, "animals-x"], root);
    expect(badHob.code).toBe(1);
    expect(badHob.stderr).toContain("主助手角色是「cat」");
    // 什么都没写
    expect(existsSync(join(root, "shared", "avatar-animals-x-pixel.ts"))).toBe(false);
    expect(readFileSync(join(root, "shared", "avatar-builtin-extra.ts"), "utf8")).toBe(readFileSync(join(repo, "shared", "avatar-builtin-extra.ts"), "utf8"));
    const usage = run([], root);
    expect(usage.code).toBe(2);
  });

  describe("按常见职责位设计的系列", () => {
    it("插画：新角色表写进 shared/avatar-cast.ts（顺序照职责位），系列定义的 cast 指向它，生成模板用画风的固定句和契约句拼", async () => {
      const root = fakeRepo();
      const dir = dutySeriesDir("image");
      const result = run([dir, "tide-set", "Tide set"], root);
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("新角色表写进了 shared/avatar-cast.ts：TIDE_SET_CAST");
      // 图按职责位 id 命名：助手分到哪个职责就换哪张
      const target = join(root, "web", "public", "avatars", "tide-set");
      expect(readdirSync(target).sort()).toEqual(DUTY_SLOTS.map((slot) => `${slot.id}.webp`).sort());

      // 角色表：id 是职责位，名字是系列里这个角色的名字，关键词 / 默认颜色 / 外观来自职责位和选角表
      const mod = (await import(pathToFileURL(join(root, "shared", "avatar-cast.ts")).href)) as { AVATAR_CASTS: AvatarCast[] };
      expect(mod.AVATAR_CASTS.map((entry) => entry.id)).toEqual(["animals", "whale-girl", "tide-set"]);
      const cast = mod.AVATAR_CASTS.find((entry) => entry.id === "tide-set")!;
      expect(cast).toMatchObject({ id: "tide-set", name: "小鲸鱼", nameEn: "Tide set", hob: "main" });
      expect(cast.characters.map((character) => character.id)).toEqual(DUTY_SLOTS.map((slot) => slot.id));
      cast.characters.forEach((character, index) => {
        const slot = DUTY_SLOTS[index]!;
        expect(character.name, slot.id).toBe(DUTY_ROLE_NAMES[index]);
        expect(character.nameEn, slot.id).toBe(slot.id);
        expect(character.keywords, slot.id).toEqual(slot.keywords);
        expect(character.defaultColor, slot.id).toBe(slot.defaultColor);
        expect(character.subject, slot.id).toContain("whale girl");
      });

      // 系列定义：cast 指向新角色表，角色按角色表拼；生成模板是契约句 + 画风句 + 外观那一行
      const extra = readFileSync(join(root, "shared", "avatar-builtin-extra.ts"), "utf8");
      expect(extra).toContain('import { TIDE_SET_CAST } from "./avatar-cast.ts";');
      expect(extra).toContain("characters: TIDE_SET_CAST.characters.map((character) => ({ id: character.id, name: character.name, nameEn: character.nameEn, keywords: character.keywords, defaultColor: character.defaultColor, src: `/avatars/tide-set/${character.id}.webp` })),");
      const literal = itemFields(extra);
      expect(literal).toMatchObject({ id: "tide-set", name: "小鲸鱼", nameEn: "Tide set", kind: "image", hob: "main", supportsProps: false, cast: "tide-set", generation: { refs: ["main", "writing", "assistant"], background: "#ffffff", subjectClass: "小鲸鱼" } });
      expect(literal).not.toHaveProperty("style");
      // 给新助手画头像的设计：世界描述、英文画风、基准、标志物开关；一群不同的角色没有共同外观
      expect(literal.castDesign).toMatchObject({ world: "同一个 Q 版鲸鱼娘，每个职责拿着自己的工具做搞怪动作", style: "Flat vector-style illustration with simple geometric forms, crisp color areas, clean outline, and minimal shading.", base: "main", emblem: true });
      expect(literal.castDesign).not.toHaveProperty("character");
      const generation = literal.generation as { style: string; prompt: string };
      expect(generation.style).toBe("扁平插画");
      expect(generation.prompt).toContain(IMAGE_CONTRACT);
      expect(generation.prompt).toContain("Style: Flat vector-style illustration with simple geometric forms");
      expect(generation.prompt).toContain("Character: {subject}.");

      // 拼出来的系列能过格式校验；自带系列按职责把助手分到角色
      const composed = { ...literal, characters: cast.characters.map((character) => ({ ...character, src: `/avatars/tide-set/${character.id}.webp` })) } as unknown as AvatarSeries;
      expect(validateAvatarSeries(composed).ok).toBe(true);
      const team = [
        assistant({ id: "hob", name: "Hob", duty: "主助手", primary: true, sprite: "hob" }),
        assistant({ id: "a1", name: "记账", duty: "记账 账单 预算", sprite: "custom:green", createdAt: "2026-01-02T00:00:00.000Z" }),
        assistant({ id: "a2", name: "运维", duty: "服务器 运维 部署", sprite: "custom:slate", createdAt: "2026-01-03T00:00:00.000Z" }),
        assistant({ id: "a3", name: "写手", duty: "写作 周报 文档", sprite: "custom:purple", createdAt: "2026-01-04T00:00:00.000Z" }),
        assistant({ id: "a4", name: "测试", duty: "测试 回归 质量", sprite: "custom:green", createdAt: "2026-01-05T00:00:00.000Z" }),
      ];
      const picks = resolveSeriesPicks(composed, team);
      expect(picks.hob).toBe("main");
      expect(picks.a1).toBe("finance");
      expect(picks.a2).toBe("server");
      expect(picks.a3).toBe("writing");
      expect(picks.a4).toBe("test");

      // 再收一次同一个 id：拒绝（角色表、系列定义都不写）
      const again = run([dir, "tide-set"], root);
      expect(again.code).toBe(1);
      expect(again.stderr).toContain("shared/avatar-cast.ts 里已经有「tide-set」");
    });

    it("像素：网格写进 shared/avatar-<id>-pixel.ts，生成模板换成像素契约（品红底）", async () => {
      const root = fakeRepo();
      const result = run([dutySeriesDir("pixel"), "tide-set-pixel", "", "pixel"], root);
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("写了 shared/avatar-tide-set-pixel-pixel.ts");
      expect(existsSync(join(root, "web", "public", "avatars"))).toBe(false);
      const dataFile = join(root, "shared", "avatar-tide-set-pixel-pixel.ts");
      const art = (await import(pathToFileURL(dataFile).href)) as { TIDE_SET_PIXEL_PIXEL_ART: Record<string, unknown> };
      expect(Object.keys(art.TIDE_SET_PIXEL_PIXEL_ART)).toEqual(DUTY_SLOTS.map((slot) => slot.id));
      const extra = readFileSync(join(root, "shared", "avatar-builtin-extra.ts"), "utf8");
      expect(extra).toContain('import { TIDE_SET_PIXEL_CAST } from "./avatar-cast.ts";');
      expect(extra).toContain('import { TIDE_SET_PIXEL_PIXEL_ART } from "./avatar-tide-set-pixel-pixel.ts";');
      expect(extra).toContain("...TIDE_SET_PIXEL_PIXEL_ART[character.id]");
      const literal = itemFields(extra);
      expect(literal).toMatchObject({ id: "tide-set-pixel", kind: "pixel", hob: "main", cast: "tide-set-pixel", size: 36, ink: "#3a1300", colorSlots: {}, style: "pixel", generation: { background: "#ff00ff", refs: ["main", "writing", "assistant"] } });
      expect(literal.castDesign).toMatchObject({ style: "Pixel-art-adjacent digital mascot with a chunky silhouette, simple dark outline, limited palette, flat cel shading, and visible stepped edges.", base: "main", emblem: true });
      const generation = literal.generation as { prompt: string };
      expect(generation.prompt.startsWith(PIXEL_CONTRACT)).toBe(true);
      expect(generation.prompt).toContain("solid flat pure magenta #FF00FF");
      expect(generation.prompt).toContain("Character: {subject}.");
      const mod = (await import(pathToFileURL(join(root, "shared", "avatar-cast.ts")).href)) as { AVATAR_CASTS: AvatarCast[] };
      const cast = mod.AVATAR_CASTS.find((entry) => entry.id === "tide-set-pixel")!;
      const composed = {
        ...literal,
        characters: cast.characters.map((character) => ({ ...character, ...(art.TIDE_SET_PIXEL_PIXEL_ART[character.id] as object) })),
      } as unknown as AvatarSeries;
      expect(validateAvatarSeries(composed).ok).toBe(true);
    });

    it("同一个角色的变体：生成模板的外观那一行写「同参考图里的角色」，映射不上的助手补出来仍是这个角色", () => {
      const root = fakeRepo();
      const result = run([dutySeriesDir("image", { variant: true }), "tide-set", "", "flat"], root);
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      const generation = itemFields(readFileSync(join(root, "shared", "avatar-builtin-extra.ts"), "utf8")).generation as { prompt: string };
      expect(generation.prompt).toContain("Character: the same character as the reference images, same face and body shape: {subject}.");
      // 同一个角色的世界：给新助手画头像的设计里带着那句共同的外观
      const castDesign = itemFields(readFileSync(join(root, "shared", "avatar-builtin-extra.ts"), "utf8")).castDesign as { character?: string; base: string; emblem: boolean };
      expect(castDesign).toMatchObject({ character: "a chubby chibi whale girl with a round face and a bow", base: "main", emblem: true });
    });

    it("有职责位没画完的不收：报出是哪几个，角色表和系列定义都不写", () => {
      const root = fakeRepo();
      const beforeCast = readFileSync(join(root, "shared", "avatar-cast.ts"), "utf8");
      const beforeExtra = readFileSync(join(root, "shared", "avatar-builtin-extra.ts"), "utf8");
      const result = run([dutySeriesDir("image", { missing: ["writing", "network"] }), "tide-set"], root);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("有 2 个职责位没画完，不收：写作、网络");
      expect(existsSync(join(root, "web", "public", "avatars"))).toBe(false);
      expect(readFileSync(join(root, "shared", "avatar-cast.ts"), "utf8")).toBe(beforeCast);
      expect(readFileSync(join(root, "shared", "avatar-builtin-extra.ts"), "utf8")).toBe(beforeExtra);
      // 只画了主助手一张的也认得出是按职责位设计的，报出剩下 15 个
      const onlyMain = run([dutySeriesDir("image", { missing: DUTY_SLOTS.slice(1).map((slot) => slot.id) }), "tide-set"], root);
      expect(onlyMain.code).toBe(1);
      expect(onlyMain.stderr).toContain(`有 ${DUTY_SLOTS.length - 1} 个职责位没画完，不收：`);
      expect(onlyMain.stderr).toContain("写作");
      expect(readFileSync(join(root, "shared", "avatar-cast.ts"), "utf8")).toBe(beforeCast);
    });
  });
});
