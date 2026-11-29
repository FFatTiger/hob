// 画风库：一套头像怎么画。形象（这套里的角色是谁）和画风（怎么画）分开，一套头像 = 形象 × 画风。
// 这里先放现在用到的四种；给模型的画风句子、SVG 画风、别的预设以后再加。
import type { AvatarSeries } from "./avatar-series.ts";

export interface AvatarStyle {
  id: string;
  name: string;
  nameEn: string;
  /** 制作方式：svg 是文字模型直接写，image 是生图接口画 */
  method: "svg" | "image";
  /** 生图以后转成格子（像素画风）：转完的头像能用眼睛动画 */
  grid: boolean;
}

export const AVATAR_STYLES: readonly AvatarStyle[] = [
  { id: "pixel", name: "像素", nameEn: "Pixel", method: "image", grid: true },
  { id: "flat", name: "扁平插画", nameEn: "Flat illustration", method: "image", grid: false },
  { id: "clay", name: "黏土玩偶", nameEn: "Clay figurine", method: "image", grid: false },
  { id: "painted", name: "手绘动画", nameEn: "Hand-painted", method: "image", grid: false },
];

/** 画风库里的这一种画风（没写、不认识就是没有）。 */
export function avatarStyleById(id: string | undefined): AvatarStyle | undefined {
  return AVATAR_STYLES.find((style) => style.id === id);
}
