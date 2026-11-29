import { describe, expect, it } from "vitest";
import { clampLookText, lookOf, propEmblem } from "../../shared/look.ts";
import { PROP_IDS, PROPS } from "../../shared/sprites.ts";
import type { Assistant } from "../../shared/types.ts";

function assistant(patch: Partial<Assistant>): Assistant {
  return { id: "a", name: "A", duty: "", sprite: "hob", primary: false, pinned: false, hidden: false, notify: true, createdAt: "", ...patch };
}

describe("lookOf：助手的形象定义", () => {
  it("单独写过的标志物优先，没写时从火苗的内置道具推，代表色来自 sprite", () => {
    expect(lookOf(assistant({ sprite: "page" }))).toEqual({ emblem: "一页纸", color: "purple" });
    expect(lookOf(assistant({ sprite: "page:green", look: { emblem: "小钢笔", vibe: "利落，少说多做" } }))).toEqual({ emblem: "小钢笔", color: "green", vibe: "利落，少说多做" });
    expect(lookOf(assistant({ sprite: "server", look: { vibe: "沉着" } }))).toEqual({ emblem: "小机箱", color: "slate", vibe: "沉着" });
    // 只写了气质：标志物照样从道具推
    expect(lookOf(assistant({ sprite: "coin", look: { vibe: "细心" } }))).toEqual({ emblem: "小金币", color: "green", vibe: "细心" });
  });

  it("自画道具、主助手没有标志物；主助手只有代表色和气质", () => {
    expect(lookOf(assistant({ sprite: "custom" }))).toEqual({ color: "orange" });
    expect(lookOf(assistant({ sprite: "custom:pink" }))).toEqual({ color: "pink" });
    expect(lookOf(assistant({ primary: true, sprite: "hob" }))).toEqual({ color: "orange" });
    expect(lookOf(assistant({ primary: true, sprite: "hob", look: { vibe: "稳重" } }))).toEqual({ color: "orange", vibe: "稳重" });
    // 主助手即使存了标志物也不算：它是整套头像的基准
    expect(lookOf(assistant({ primary: true, sprite: "page", look: { emblem: "小铲子" } }))).toEqual({ color: "purple" });
    // 认不出的 sprite：灰蓝的空手火苗
    expect(lookOf(assistant({ sprite: "img:old" }))).toEqual({ color: "slate" });
  });

  it("写过的内容去首尾空白、按字数截断；空字符串算没写", () => {
    expect(lookOf(assistant({ sprite: "page", look: { emblem: "  小铲子  ", vibe: "  " } }))).toEqual({ emblem: "小铲子", color: "purple" });
    expect(lookOf(assistant({ sprite: "custom", look: { emblem: "一二三四五六七八九" } })).emblem).toBe("一二三四五六");
    expect(lookOf(assistant({ sprite: "custom", look: { vibe: "气".repeat(40) } })).vibe).toBe("气".repeat(30));
    expect(clampLookText(undefined, 6)).toBeUndefined();
    expect(clampLookText("🔥🚀✨🎉🌟💡🎯🛠️⚡", 6)).toBe("🔥🚀✨🎉🌟💡");
  });

  it("每件内置道具都有 2 到 6 个字的物件名，主助手那件没有", () => {
    for (const id of PROP_IDS) {
      const emblem = PROPS[id].emblem;
      if (id === "hob") {
        expect(emblem).toBeUndefined();
        continue;
      }
      expect(emblem, id).toBeTruthy();
      const length = [...emblem!].length;
      expect(length, `${id}: ${emblem}`).toBeGreaterThanOrEqual(2);
      expect(length, `${id}: ${emblem}`).toBeLessThanOrEqual(6);
      expect(propEmblem(id)).toBe(emblem);
    }
    expect(propEmblem("custom")).toBeUndefined();
    expect(propEmblem("nope")).toBeUndefined();
  });
});
