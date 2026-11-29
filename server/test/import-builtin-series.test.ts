import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ANIMALS_CAST } from "../../shared/avatar-cast.ts";
import { ANIMALS_FLAT_SERIES, ANIMALS_PIXEL_SERIES, validateAvatarSeries, type AvatarSeries } from "../../shared/avatar-series.ts";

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
});
