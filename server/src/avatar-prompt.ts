// 出图提示词由代码拼（设计见 .scratch/v2/design-avatar-identity.md）：契约句 → 画风那一句 → 角色和代表色 →
// 标志物带来的动作 → 不是基准的再说明照着基准图画。用户和模型都改不了这个顺序和这些固定句。
// 像素画风要转格子：契约句换成像素模板里的背景和尺寸要求，其余照拼法。
import type { AvatarRole } from "../../shared/avatar-roles.ts";
import type { ColorId } from "../../shared/sprites.ts";

/** 契约句（固定，英文）：所有生图头像都先写这一句。 */
export const IMAGE_CONTRACT = "A single character avatar for a small round profile picture: upper body, the face large and centered, the whole pose inside the frame, a clear and distinctive silhouette that stays readable at very small size. Plain flat white background. No text, no logo, no border, no frame, no scenery.";

/** 像素画风的契约：换成像素模板里的尺寸、网格、眼睛、背景（品红底）和不要文字边框的要求。 */
export const PIXEL_CONTRACT = [
  "Use case: chat app avatar, one of a matching set of avatars in the same style.",
  "Primary request: a 32x32 pixel-art head portrait, shown hugely upscaled with nearest-neighbor so every pixel is a crisp square block on an exact 32x32 grid.",
  "Composition: head only (no body, no shoulders), front-facing, centered, filling about 85% of the grid width; if the subject includes a small prop, keep it small and away from the face and eyes.",
  "Face layout (important, the eyes will be animated to glance around): a large, flat, single-color face area.",
  "Eyes: two simple solid dark-brown eyes, each exactly a 2x2 pixel block, no white highlight pixels.",
  "Each eye has at least 3 pixels of plain face color on its left, right and above, and the nose/muzzle starts at least 3 pixel rows below the bottom of the eyes.",
  "Eyes sit in the upper-middle of the face, 6 pixels apart. Small nose and simple mouth low on the face.",
].join("\n");

/** 像素画风的收尾：描边、平涂、颜色上限、品红底、不要文字边框。 */
export const PIXEL_TAIL = [
  "Background: solid flat pure magenta #FF00FF filling everything outside the character.",
  "Constraints: no text, no border, no shadow, no frame, perfectly square pixel grid.",
].join("\n");

/** 像素画风拼在画风那一句后面的固定要求（描边、平涂、颜色数）。 */
const PIXEL_STYLE_TAIL = "Keep a one-pixel very dark brown outline around the whole silhouette, flat colors, no gradients, no dithering, no anti-aliasing, at most 7 colors total.";

/** 不是基准的那些：照着基准画，保持是同一套。 */
const REFERENCE_LINE = "The reference image is the lead character of this set. Keep exactly the same art style, line quality, eye design and proportions, but draw the character described above.";
/** 同一个角色的变体：外观直接是参考图里那个角色，只换动作、标志物和颜色。 */
const REFERENCE_LINE_SAME = "The reference image is the lead character of this set. Keep exactly the same art style, line quality, eye design and proportions.";
/** 变体世界的外观那一行。 */
const SAME_CHARACTER_SUBJECT = "the same character as the reference image, same face and body shape";
/** 自带系列的生成模板里，变体世界的外观那一行：参考图是那几个角色，可以有几张。 */
const SAME_CHARACTER_SUBJECT_PLURAL = "the same character as the reference images, same face and body shape";

/**
 * 自带系列的生成模板正文（scripts/import-builtin-series.mjs 收系列时写进 generation.prompt）：
 * 契约句 → 画风那一句 → 外观那一行，{subject} 留给「写主体」那一步填。像素画风换成像素模板的契约和收尾。
 * 同一个角色的变体（选角表里每行外观都一样）外观那一行写「同参考图里的那个角色」，
 * 映射不上的助手补出来仍是这个角色，不另长一个。
 */
export function seriesTemplatePrompt(input: { style: string; pixel: boolean; sameCharacter: boolean }): string {
  const lines: string[] = [];
  lines.push(input.pixel ? PIXEL_CONTRACT : IMAGE_CONTRACT);
  lines.push(input.pixel ? `Style: ${input.style} ${PIXEL_STYLE_TAIL}` : `Style: ${input.style}`);
  lines.push(`Character: ${input.sameCharacter ? `${SAME_CHARACTER_SUBJECT_PLURAL}: {subject}` : "{subject}"}.`);
  if (input.pixel) lines.push(PIXEL_TAIL);
  return lines.join("\n");
}

/** 颜色的英文名：直接用 shared/sprites.ts 里的颜色 id（orange、green 等）。 */
export function colorNameEn(color: ColorId): string {
  return color;
}

export interface CastImagePromptInput {
  /** 画风那一句（英文）：画风库的固定句，或用户自己写的原话 */
  style: string;
  /** 这一张画哪个角色 */
  role: AvatarRole;
  /** 这个助手的代表色 */
  color: ColorId;
  /** 是不是基准（主助手那张） */
  base: boolean;
  /** 世界是同一个角色的变体：外观那一行换成「同参考图里的角色」 */
  sameCharacter: boolean;
  /** 像素画风：契约句换成像素模板的背景和尺寸要求 */
  pixel: boolean;
  /** 重画时上一次没通过的原因，附在最后 */
  reason?: string;
}

/**
 * 拼一张头像的出图提示词：契约句 → 画风 → 角色和代表色 →（带标志物时）动作 →（不是基准时）照着参考图画。
 * 每个部分各占一行，顺序固定；像素画风的契约句换成像素模板的尺寸、眼睛、品红底要求。
 */
export function castImagePrompt(input: CastImagePromptInput): string {
  const lines: string[] = [];
  lines.push(input.pixel ? PIXEL_CONTRACT : IMAGE_CONTRACT);
  lines.push(input.pixel ? `Style: ${input.style} ${PIXEL_STYLE_TAIL}` : `Style: ${input.style}`);
  const subject = input.sameCharacter && !input.base ? SAME_CHARACTER_SUBJECT : input.role.subject;
  // 世界是同一个角色的变体时，服装和外形是这个角色的一部分：代表色只落在蝴蝶结、饰边这类小处，不把整身衣服换色
  const accent = input.sameCharacter
    ? `The character's accent color is ${colorNameEn(input.color)}: use it only for small accent details such as a bow, ribbon or trim; the outfit and everything else keeps the character's own colors.`
    : `The character's main accent color is ${colorNameEn(input.color)}: use it for the largest colored area that is not the face.`;
  lines.push(`Character: ${subject}. ${accent}`);
  if (input.role.emblem && input.role.action.trim()) lines.push(`Action: ${input.role.action.trim().replace(/[.\s]+$/, "")}. Draw the held item oversized, about as big as the character, so it stays clear at a tiny size.`);
  if (!input.base) lines.push(input.sameCharacter ? REFERENCE_LINE_SAME : REFERENCE_LINE);
  if (input.pixel) lines.push(PIXEL_TAIL);
  const prompt = lines.join("\n");
  return input.reason ? `${prompt}\n\nThe previous attempt failed these checks; fix them in the new image:\n- ${input.reason}` : prompt;
}
