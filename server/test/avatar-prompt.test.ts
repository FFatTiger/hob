import { describe, expect, it } from "vitest";
import type { AvatarRole } from "../../shared/avatar-roles.ts";
import { castImagePrompt, colorNameEn, IMAGE_CONTRACT, PIXEL_CONTRACT, seriesTemplatePrompt } from "../src/avatar-prompt.ts";

const role = (over: Partial<AvatarRole> = {}): AvatarRole => ({
  assistantId: "page",
  name: "纸卷打字机",
  subject: "a cream typewriter robot with a paper roll",
  action: "typing on tiny brass keys with a paper roll",
  emblem: true,
  ...over,
});

describe("出图提示词由代码拼", () => {
  it("契约句 → 画风 → 角色和代表色 → 动作；基准没有照参考图那一句", () => {
    const prompt = castImagePrompt({ style: "Flat vector-style illustration.", role: role(), color: "orange", base: true, sameCharacter: false, pixel: false });
    const lines = prompt.split("\n");
    expect(lines).toEqual([
      IMAGE_CONTRACT,
      "Style: Flat vector-style illustration.",
      "Character: a cream typewriter robot with a paper roll. The character's main accent color is orange: use it for the largest colored area that is not the face.",
      "Action: typing on tiny brass keys with a paper roll. Draw the held item oversized, about as big as the character, so it stays clear at a tiny size.",
    ]);
    expect(IMAGE_CONTRACT).toBe("A single character avatar for a small round profile picture: upper body, the face large and centered, the whole pose inside the frame, a clear and distinctive silhouette that stays readable at very small size. Plain flat white background. No text, no logo, no border, no frame, no scenery.");
  });

  it("非基准：最后一句写照着基准图画；不带标志物的不写动作行；重画把上一次的原因附在后面", () => {
    const prompt = castImagePrompt({ style: "Soft gouache.", role: role({ emblem: false }), color: "green", base: false, sameCharacter: false, pixel: false, reason: "头贴到了图片边缘" });
    expect(prompt).toContain("The reference image is the lead character of this set. Keep exactly the same art style, line quality, eye design and proportions, but draw the character described above.");
    expect(prompt).not.toContain("Action:");
    expect(prompt).not.toContain("typing on tiny brass keys");
    expect(prompt).toContain("The previous attempt failed these checks; fix them in the new image:\n- 头贴到了图片边缘");
  });

  it("同一个角色的变体：外观那一行换成「同参考图里的角色」，参考图那一句去掉后半句", () => {
    const prompt = castImagePrompt({ style: "Soft gouache.", role: role(), color: "blue", base: false, sameCharacter: true, pixel: false });
    expect(prompt).toContain("Character: the same character as the reference image, same face and body shape. The character's accent color is blue: use it only for small accent details such as a bow, ribbon or trim;");
    expect(prompt).not.toContain("a cream typewriter robot");
    expect(prompt).toContain("The reference image is the lead character of this set. Keep exactly the same art style, line quality, eye design and proportions.");
    expect(prompt).not.toContain("but draw the character described above");
  });

  it("像素画风：契约句换成像素模板的尺寸、网格、眼睛、品红底和不要文字边框的要求", () => {
    const prompt = castImagePrompt({ style: "Pixel-art-adjacent digital mascot with a chunky silhouette.", role: role(), color: "slate", base: true, sameCharacter: false, pixel: true });
    expect(prompt).not.toContain("Plain flat white background");
    for (const kept of ["32x32 pixel-art head portrait", "exact 32x32 grid", "each exactly a 2x2 pixel block", "at least 3 pixels of plain face color", "solid flat pure magenta #FF00FF", "at most 7 colors total", "perfectly square pixel grid"]) {
      expect(prompt).toContain(kept);
    }
    expect(prompt).toContain("Style: Pixel-art-adjacent digital mascot with a chunky silhouette. Keep a one-pixel very dark brown outline");
  });

  it("代表色的英文名就是颜色 id：orange、green、slate", () => {
    expect(colorNameEn("orange")).toBe("orange");
    expect(colorNameEn("green")).toBe("green");
    expect(colorNameEn("slate")).toBe("slate");
  });

  describe("自带系列的生成模板正文", () => {
    it("契约句 → 画风 → 外观那一行，{subject} 留给写主体那一步；纯白底", () => {
      const prompt = seriesTemplatePrompt({ style: "Handmade clay mascot with rounded sculpted forms.", pixel: false, sameCharacter: false });
      expect(prompt.split("\n")).toEqual([
        IMAGE_CONTRACT,
        "Style: Handmade clay mascot with rounded sculpted forms.",
        "Character: {subject}.",
      ]);
      expect(prompt).toContain("Plain flat white background");
    });

    it("同一个角色的变体：外观那一行写「同参考图里的角色」，补出来仍是这个角色", () => {
      const prompt = seriesTemplatePrompt({ style: "Soft gouache.", pixel: false, sameCharacter: true });
      expect(prompt).toContain("Character: the same character as the reference images, same face and body shape: {subject}.");
    });

    it("像素画风：换成像素模板的契约和收尾（品红底、32×32 网格），外观那一行不变", () => {
      const prompt = seriesTemplatePrompt({ style: "Pixel-art-adjacent digital mascot.", pixel: true, sameCharacter: false });
      expect(prompt.startsWith(PIXEL_CONTRACT)).toBe(true);
      expect(prompt).toContain("Character: {subject}.");
      expect(prompt).toContain("solid flat pure magenta #FF00FF");
      expect(prompt).not.toContain("Plain flat white background");
    });
  });
});
