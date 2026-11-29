import { describe, expect, it } from "vitest";
import {
  ANIMALS_CLAY_SERIES,
  ANIMALS_FLAT_SERIES,
  ANIMALS_PIXEL_SERIES,
  BUILTIN_AVATAR_SERIES,
  FLAME_SERIES,
} from "../../shared/avatar-series.ts";
import { AVATAR_STYLES, avatarStyleById } from "../../shared/avatar-styles.ts";

describe("画风库", () => {
  it("每种画风有 id、中英文名、制作方式和生图后转不转格子", () => {
    expect(AVATAR_STYLES.map((style) => [style.id, style.name, style.nameEn, style.method, style.grid])).toEqual([
      ["pixel", "像素", "Pixel", "image", true],
      ["flat", "扁平插画", "Flat illustration", "image", false],
      ["clay", "黏土玩偶", "Clay figurine", "image", false],
      ["painted", "手绘动画", "Hand-painted", "image", false],
    ]);
  });

  it("按 id 取画风，不认识的返回 undefined", () => {
    expect(avatarStyleById("clay")).toMatchObject({ name: "黏土玩偶", nameEn: "Clay figurine" });
    expect(avatarStyleById("watercolor")).toBeUndefined();
    expect(avatarStyleById(undefined)).toBeUndefined();
  });
});

describe("自带系列的画风", () => {
  it("自带五套都标了画风，而且都在画风库里", () => {
    expect(BUILTIN_AVATAR_SERIES).toHaveLength(5);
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
