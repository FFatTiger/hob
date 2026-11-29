// 画风库：一套头像怎么画。形象（这套里的角色是谁）和画风（怎么画）分开，一套头像 = 形象 × 画风。
// 这里先放现在用到的四种；给模型的画风句子、SVG 画风、别的预设以后再加。
import { castOf } from "./avatar-cast.ts";
import { avatarName, type AvatarSeries } from "./avatar-series.ts";
import { t } from "./i18n.ts";

export interface AvatarStyle {
  id: string;
  name: string;
  nameEn: string;
  /** 制作方式：svg 是文字模型直接写，image 是生图接口画 */
  method: "svg" | "image";
  /** 生图以后转成格子（像素画风）：转完的头像能用眼睛动画 */
  grid: boolean;
  /** 给出图模型的那一句固定的英文画风描述：拼进出图提示词，不让模型每次现写 */
  prompt: string;
}

/**
 * 画风库：每一种画风给模型的一句话都是定死的（票里给的原文），出图提示词直接拼这一句。
 * 用户自己写的画风不走这里，原话直接当那一句用。
 */
export const AVATAR_STYLES: readonly AvatarStyle[] = [
  {
    id: "pixel",
    name: "像素",
    nameEn: "Pixel",
    method: "image",
    grid: true,
    prompt: "Pixel-art-adjacent digital mascot with a chunky silhouette, simple dark outline, limited palette, flat cel shading, and visible stepped edges.",
  },
  {
    id: "flat",
    name: "扁平插画",
    nameEn: "Flat illustration",
    method: "image",
    grid: false,
    prompt: "Flat vector-style illustration with simple geometric forms, crisp color areas, clean outline, and minimal shading.",
  },
  {
    id: "clay",
    name: "黏土玩偶",
    nameEn: "Clay figurine",
    method: "image",
    grid: false,
    prompt: "Handmade clay mascot with rounded sculpted forms, soft material texture, simple features, and clean readable edges.",
  },
  {
    id: "painted",
    name: "手绘动画",
    nameEn: "Hand-painted",
    method: "image",
    grid: false,
    prompt: "Hand-painted animation film style: soft watercolor washes, gentle pencil outlines, warm natural palette, simple readable forms.",
  },
  {
    id: "plush",
    name: "毛绒玩偶",
    nameEn: "Plush toy",
    method: "image",
    grid: false,
    prompt: "Needle-felted wool toy with fuzzy fibers, soft rounded forms, simple stitched or bead features, and readable toy-like proportions.",
  },
  {
    id: "sticker",
    name: "贴纸",
    nameEn: "Sticker",
    method: "image",
    grid: false,
    prompt: "Polished sticker mascot with bold clean shapes, crisp dark outline, flat colors, and minimal highlight detail.",
  },
  {
    id: "anime",
    name: "二次元 Q 版",
    nameEn: "Anime chibi",
    method: "image",
    grid: false,
    prompt: "Cute anime chibi sticker style: bold clean shapes, crisp dark-blue outline, flat cel shading with soft gradients, big glossy eyes.",
  },
  {
    id: "toy3d",
    name: "3D 玩具",
    nameEn: "3D toy",
    method: "image",
    grid: false,
    prompt: "Stylized 3D toy mascot with smooth rounded forms, soft matte material, simple features, clear silhouette.",
  },
];

/** 画风库里的这一种画风（没写、不认识就是没有）。 */
export function avatarStyleById(id: string | undefined): AvatarStyle | undefined {
  return AVATAR_STYLES.find((style) => style.id === id);
}

/** 设计新系列时默认选中的画风（最常用的一种）。 */
export const DEFAULT_AVATAR_STYLE = "flat";

/* ---------------- 归类：一组系列按形象分组，每个形象下面是它已经有的画风 ---------------- */

/**
 * 一套系列算哪种画风，界面上叫它什么：
 * - style：系列标了画风、画风库也认识，用画风库的名字（扁平插画、黏土玩偶…）。
 * - series：沿用角色表自己做的，或者标了画风库不认识的 id，用系列自己的名字（「毛毡动物」）。
 * - original：没有角色表也没有画风（用户自己设计的、插件装的），显示「原画风」。
 */
export interface AvatarStyleEntry {
  series: AvatarSeries;
  label: "style" | "series" | "original";
  style?: AvatarStyle;
}

export function avatarStyleEntry(series: AvatarSeries): AvatarStyleEntry {
  const style = avatarStyleById(series.style);
  if (style) return { series, label: "style", style };
  if (!castOf(series) && !series.style) return { series, label: "original" };
  return { series, label: "series" };
}

/** 画风那一项显示的名字（按界面语言）。 */
export function avatarStyleEntryName(entry: AvatarStyleEntry): string {
  if (entry.label === "style" && entry.style) return avatarName(entry.style);
  if (entry.label === "series") return avatarName(entry.series);
  return t("原画风");
}

/**
 * 一个形象：同一张角色表的几套系列各是一种画风；没有角色表的系列自己就是一个形象。
 * 一套只画了一种画风的系列也是形象（火苗；用户自己设计的那种）。
 */
export interface AvatarShape {
  /** 分组键（cast:<角色表 id> 或 series:<系列 id>），当列表的 key 用 */
  key: string;
  /** 形象名：角色表的名字；没有角色表的用系列名 */
  name: string;
  nameEn?: string;
  /** 角色表 id（没有角色表的系列没有） */
  castId?: string;
  /** 角色数：按角色表来的算整张表（含还没画好的） */
  characterCount?: number;
  /** 已经有的画风，按系列在列表里的先后 */
  styles: AvatarStyleEntry[];
  /** 列表里的第一套：形象卡上拿它摆头像 */
  series: AvatarSeries;
}

/** 给一组系列（自带在前，然后自己设计的、插件装的），按形象分组；形象和画风的顺序都按列表先后。 */
export function groupAvatarSeries(list: readonly AvatarSeries[]): AvatarShape[] {
  const shapes: AvatarShape[] = [];
  const byKey = new Map<string, AvatarShape>();
  for (const series of list) {
    const cast = castOf(series);
    const key = cast ? `cast:${cast.id}` : `series:${series.id}`;
    let shape = byKey.get(key);
    if (!shape) {
      shape = cast
        ? { key, name: cast.name, nameEn: cast.nameEn, castId: cast.id, characterCount: cast.characters.length, styles: [], series }
        : { key, name: series.name, ...(series.nameEn ? { nameEn: series.nameEn } : {}), styles: [], series };
      byKey.set(key, shape);
      shapes.push(shape);
    }
    shape.styles.push(avatarStyleEntry(series));
  }
  return shapes;
}
