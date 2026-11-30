import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ANIMALS_FLAT_SERIES, ANIMALS_PIXEL_SERIES, eyeReach } from "../../shared/avatar-series.ts";
import type { PixelAvatarResult } from "../../shared/types.ts";
import { NormalizeError, decodeImage, normalizeImage, normalizePixel } from "../src/avatar-normalize.ts";
import { checkImageAvatar, checkPixelAvatar, failureReason } from "../src/avatar-check.ts";

const fixtures = join(import.meta.dirname, "fixtures", "avatar-gen");
const reference = join(import.meta.dirname, "..", "..", ".scratch", "v2", "ref", "avatar-gen", "pixel16");
/** 原型结果只在开发仓库里（.scratch 不随公开仓库发出），没有就跳过对照。 */
const hasReference = existsSync(join(reference, "lion.json"));

async function fixture(name: string) {
  return decodeImage(new Uint8Array(readFileSync(join(fixtures, `${name}.png`))));
}

/** 两个网格里不一样的格子数。 */
function diffCells(a: string[], b: string[]): number {
  let n = 0;
  for (let y = 0; y < Math.max(a.length, b.length); y++) for (let x = 0; x < 36; x++) if (a[y]?.[x] !== b[y]?.[x]) n++;
  return n;
}

/** 颜色差不多：每个通道差不超过 2（样图缩小过一半，平均值有零点几的出入）。 */
function nearHex(hex: string, expected: string): boolean {
  return [1, 3, 5].every((i) => Math.abs(parseInt(hex.slice(i, i + 2), 16) - parseInt(expected.slice(i, i + 2), 16)) <= 2);
}

describe("像素系列规整（移植 convert.py）", () => {
  it("接口给的是透明背景（透明像素是黑的）时，按品红背景一样规整", async () => {
    const raster = await fixture("pixel-pass");
    const data = new Uint8Array(raster.data);
    for (let i = 0; i < data.length; i += 4) {
      if (data[i]! > 200 && data[i + 1]! < 60 && data[i + 2]! > 200) data.set([0, 0, 0, 0], i);
    }
    const transparent = normalizePixel({ ...raster, data }, 36, [255, 0, 255]);
    const magenta = normalizePixel(raster, 36, [255, 0, 255]);
    expect(transparent.result.art).toEqual(magenta.result.art);
    expect(transparent.report.touchesEdge).toBe(false);
  });

  it.skipIf(!hasReference)("像素狮子：网格、眼睛、眼睛底色和原型结果一致，四个方向都能动", async () => {
    const expected = JSON.parse(readFileSync(join(reference, "lion.json"), "utf8")) as { art: string[]; eyeBg: string; eyeColor: string | null; pal: Record<string, string>; ink: string; eyes: number; grid: number[] };
    const { result, report } = normalizePixel(await fixture("pixel-pass"), 36, [255, 0, 255]);
    expect(result.art).toEqual(expected.art);
    expect(result.eyeBg).toBe("b");
    expect(result.eyeColor).toBeUndefined();
    expect(report.grid).toEqual(expected.grid);
    expect(report.lightEyes).toBe(false);
    expect(Object.keys(result.pal)).toHaveLength(3);
    expect(nearHex(result.ink, expected.ink)).toBe(true);
    expect(Object.values(result.pal).every((hex, i) => nearHex(hex, Object.values(expected.pal)[i]!))).toBe(true);
    const reach = eyeReach(result.art, result.eyeBg!, 36 / 16);
    expect([reach.l, reach.r, reach.u, reach.d].every((v) => v >= 0.5)).toBe(true);
  });

  it.skipIf(!hasReference)("像素熊猫：浅色眼睛落在深色眼罩上，眼罩换成单独的色键，眼睛颜色记下", async () => {
    const expected = JSON.parse(readFileSync(join(reference, "panda.json"), "utf8")) as { art: string[]; eyeBg: string; eyeColor: string; pal: Record<string, string> };
    const { result, report } = normalizePixel(await fixture("pixel-panda"), 36, [255, 0, 255]);
    // 眼睛、眼罩的形状和原型一致；缩小过的样图在眼罩边界上有个别格子出入（1296 格里十来格）
    expect(diffCells(result.art, expected.art)).toBeLessThanOrEqual(12);
    expect(result.art.filter((row) => row.includes("e"))).toEqual(expected.art.filter((row) => row.includes("e")));
    expect(result.eyeBg).toBe("p");
    expect(result.eyeColor && nearHex(result.eyeColor, "#fcf7e7")).toBe(true);
    expect(report.lightEyes).toBe(true);
    expect(Object.keys(result.pal).sort()).toEqual(["a", "b", "p"]);
  });

  it("早期的狮子：头画得太满，量出来的格子 35×37 装不进 36 格，规整失败并说清原因", async () => {
    const raster = await fixture("pixel-tight-face");
    expect(() => normalizePixel(raster, 36, [255, 0, 255])).toThrow(NormalizeError);
    expect(() => normalizePixel(raster, 36, [255, 0, 255])).toThrow(/超过了 36×36/);
    // 画框放大到 40 就能规整，眼睛标得对
    const { result } = normalizePixel(raster, 40, [255, 0, 255]);
    expect(result.art.filter((row) => row.includes("e"))).toHaveLength(2);
  });

  it("没按像素画的图：找不到一对 2×2 眼睛，规整失败并说清原因", async () => {
    const raster = await fixture("pixel-not-pixel");
    expect(() => normalizePixel(raster, 36, [255, 0, 255])).toThrow(NormalizeError);
    expect(() => normalizePixel(raster, 36, [255, 0, 255])).toThrow(/找不到一对方眼睛/);
  });
});

describe("图片系列规整", () => {
  it("去掉纯色背景，按主体外框居中缩放进 256×256 的圆：圆外透明、圆里米白、中间是主体", async () => {
    const { raster, report } = normalizeImage(await fixture("image-flat-raw"));
    expect([raster.width, raster.height]).toEqual([256, 256]);
    const alpha = (x: number, y: number) => raster.data[(y * 256 + x) * 4 + 3];
    expect(alpha(0, 0)).toBe(0);
    expect(alpha(128, 1)).toBe(255);
    expect(alpha(128, 128)).toBe(255);
    expect(report.touchesEdge).toBe(false);
    // 主体比图大得多（不是缩成一小块）
    expect(Math.max(...report.grid)).toBeGreaterThan(200);
  });
});

describe("生成结果的检查", () => {
  const normalized = async (name: string) => normalizePixel(await fixture(name), 36, [255, 0, 255]);
  const byKey = (checks: ReturnType<typeof checkPixelAvatar>) => Object.fromEntries(checks.map((check) => [check.key, check]));

  it("像素狮子：六项全过，原因里写着眼睛在第几行、能动几格、几种颜色", async () => {
    const { result, report } = await normalized("pixel-pass");
    const checks = checkPixelAvatar(ANIMALS_PIXEL_SERIES, result, report);
    expect(checks.map((check) => check.key)).toEqual(["eyes", "eyeReach", "colors", "frame", "contrast", "format"]);
    expect(checks.every((check) => check.ok)).toBe(true);
    const by = byKey(checks);
    expect(by.eyes?.text).toContain("第 18、19 行");
    expect(by.eyeReach?.text).toMatch(/左右 [\d.]+\/[\d.]+ 格，上下 [\d.]+\/[\d.]+ 格/);
    expect(by.colors?.text).toContain("4 种");
    expect(by.frame?.text).toContain("33×33");
    expect(failureReason(checks)).toBe("");
  });

  it("像素熊猫：浅眼深眼罩也算过", async () => {
    const { result, report } = await normalized("pixel-panda");
    const checks = checkPixelAvatar(ANIMALS_PIXEL_SERIES, result, report);
    expect(checks.every((check) => check.ok), checks.filter((c) => !c.ok).map((c) => c.text).join("\n")).toBe(true);
  });

  it("眼睛下面一行就是鼻子：eyeReach 不通过，原因写明往下只能挪 0 格和怎么改", async () => {
    const { result, report } = await normalized("pixel-pass");
    // 眼睛正下方一行放上鼻子（k）
    const eyeRow = result.art.findIndex((row) => row.includes("e"));
    const eyeCols = [...result.art[eyeRow]!].map((ch, x) => (ch === "e" ? x : -1)).filter((x) => x >= 0);
    const tight = result.art.map((row, y) => {
      if (y !== eyeRow + 2) return row;
      const cells = [...row];
      for (const x of eyeCols) cells[x] = "k";
      return cells.join("");
    });
    expect(eyeReach(tight, result.eyeBg!, 36 / 16).d).toBe(0);
    const checks = checkPixelAvatar(ANIMALS_PIXEL_SERIES, { ...result, art: tight }, report);
    const by = byKey(checks);
    expect(by.eyeReach?.ok).toBe(false);
    expect(by.eyeReach?.text).toContain("往下只能挪 0 格");
    expect(by.eyeReach?.text).toContain("鼻子、嘴离眼睛下面至少 3 行");
    expect(failureReason(checks)).toContain("往下只能挪 0 格");
  });

  it("颜色太多、深色底上看不清、头贴边：各自不通过，原因能直接拿去改提示词", async () => {
    const { result, report } = await normalized("pixel-pass");
    const many: PixelAvatarResult = { ...result, pal: { ...result.pal, d: "#123456", f: "#654321", g: "#abcdef", h: "#fedcba", i: "#0f0f0f", j: "#a1b2c3" } };
    many.art = many.art.map((row, y) => row.replace(/b/g, (ch) => (y % 6 === 0 ? "d" : y % 6 === 1 ? "f" : y % 6 === 2 ? "g" : y % 6 === 3 ? "h" : y % 6 === 4 ? "i" : ch)));
    const colors = byKey(checkPixelAvatar(ANIMALS_PIXEL_SERIES, many, report));
    expect(colors.colors?.ok).toBe(false);
    expect(colors.colors?.text).toContain("超过上限");

    const dark: PixelAvatarResult = { ...result, pal: { a: "#1a0a00", b: "#2a1a05", c: "#3a2a10" }, ink: "#000000" };
    const contrast = byKey(checkPixelAvatar(ANIMALS_PIXEL_SERIES, dark, report));
    expect(contrast.contrast?.ok).toBe(false);
    expect(contrast.contrast?.text).toContain("深色底上看不清");

    const edge = byKey(checkPixelAvatar(ANIMALS_PIXEL_SERIES, result, { ...report, touchesEdge: true }));
    expect(edge.frame?.ok).toBe(false);
    expect(edge.frame?.text).toContain("贴到了图片边缘");
  });

  it("图片系列：主体大小正常就过；贴边和太小各说不通过的原因", async () => {
    const { report } = normalizeImage(await fixture("image-flat-raw"));
    const character = { id: "candidate", name: "candidate", keywords: [], src: "/api/avatars/animals-flat/gen-abc123.webp" };
    expect(checkImageAvatar(ANIMALS_FLAT_SERIES, character, report, 256).every((check) => check.ok)).toBe(true);
    expect(checkImageAvatar(ANIMALS_FLAT_SERIES, character, { ...report, touchesEdge: true }, 256)[0]).toMatchObject({ ok: false, text: expect.stringContaining("贴到了图片边缘") });
    expect(checkImageAvatar(ANIMALS_FLAT_SERIES, character, { ...report, grid: [40, 40] }, 256)[0]).toMatchObject({ ok: false, text: expect.stringContaining("主体太小") });
  });
});
