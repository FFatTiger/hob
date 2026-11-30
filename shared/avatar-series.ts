// 头像系列格式、校验、自动分配与像素/矢量渲染（前后端共用）。
import {
  COLOR_IDS,
  COLORS,
  FLAME,
  PROP_IDS,
  PROPS,
  SPRITE_INK,
  SPRITE_SIZE,
  parseSprite,
  spriteArt,
  type ColorId,
  type PropId,
} from "./sprites.ts";
import { currentLocale } from "./i18n.ts";
import { ANIMAL_PIXEL_ART } from "./avatar-animals-pixel.ts";
import { ANIMALS_CAST, castOf, isPendingCastCharacter } from "./avatar-cast.ts";
import { EXTRA_BUILTIN_SERIES } from "./avatar-builtin-extra.ts";
import type { AvatarRole } from "./avatar-roles.ts";
import type { Assistant, CustomProp } from "./types.ts";

/** 系列和角色的名字：数据里中文、英文各存一份，按界面语言取（没英文就用中文）。 */
export function avatarName(entry: { name: string; nameEn?: string }): string {
  return currentLocale() === "en" && entry.nameEn ? entry.nameEn : entry.name;
}

export type AvatarSeriesKind = "image" | "pixel" | "vector";

/**
 * 系列从哪来。自带的没有 origin；自己设计的 source 是 user；插件装的 source 是 plugin，pluginId / pluginName 记来自哪个插件。
 * 系列的 id：自己设计的是 user- 加短随机串，插件的是「<插件 id>/<系列 id>」，都不和自带的撞。
 */
export interface AvatarSeriesOrigin {
  source: "user" | "plugin";
  pluginId?: string;
  pluginName?: string;
}

/**
 * 自己设计的系列：设计到哪一步了。draft 是还在做（选角、定基准、画其余的），能接着做但不进画廊的可用系列；
 * ready 是做完了。只在 source 为 user 的系列上。
 */
export interface AvatarSeriesDesign {
  status: "draft" | "ready";
  /** 用户说的那一句话（世界描述）：这套头像是哪个世界 */
  description: string;
  /** 参考图（页面能读的路径，最多 3 张） */
  refs: string[];
  /** 画风库里的画风 id；没选（自己写画风、或让模型按描述定）时没有 */
  style?: string;
  /** 出图用的那一句英文画风：自己写的原话、或者选角时模型按描述定的一句；选了画风库的也有（存画风库那句，便于导出） */
  styleText?: string;
  /** 世界的来源：沿用某个系列里每个助手现在的角色（记源系列 id）；没有就是按那句话新想 */
  source?: string;
  /** 选角表：每个助手在这套里演谁；还没有时是 undefined（正在选角或选角失败） */
  roles?: AvatarRole[];
  /** 基准：主助手那张图的角色 id；用户确认以后才有 */
  base?: string;
  /** 走到哪一步了：选角（含看选角）、定基准、画其余的 */
  step?: "cast" | "base" | "drawing";
  /** 正在调模型选角 */
  casting?: boolean;
  /** 选角/出图失败的原因 */
  error?: string;
  createdAt: string;
}

/**
 * 给新助手画头像用的设计（自带系列、插件装的系列）：这些系列是整套按常见职责画好的，没有逐助手的选角表，
 * 但里面留着设计时的几样输入：世界描述、画风、是不是同一个角色、基准。
 * 映射不上的助手要走新流程（先选角，再带着基准画）时照这一份；自己设计的系列用 design.roles，不走这里。
 */
export interface AvatarCastDesign {
  /** 世界描述：设计这套时用户说的那句话 */
  world: string;
  /** 出图用的那一句英文画风（画风库里的固定句） */
  style: string;
  /** 同一个角色：所有助手都是它，外观就是这一句英文；没有就是一群不同的角色 */
  character?: string;
  /** 基准角色 id（主助手那个角色）：给新助手出图时拿它的图当参考 */
  base: string;
  /** 新助手带不带标志物 */
  emblem: boolean;
}

export const AVATAR_EXPRESSION_STATES = ["idle", "think", "work", "ask", "done", "stuck"] as const;
export type AvatarExpressionState = (typeof AVATAR_EXPRESSION_STATES)[number];

export type ColorSlotRole = "primary" | "secondary";

export interface PixelExpression {
  /** 替换原图里的眼睛像素（默认填字符 'e'） */
  eyes?: { x: number; y: number; ch?: string }[];
  /** 叠加像素（如嘴部、汗滴、符号等） */
  pixels?: { x: number; y: number; ch: string }[];
}

export interface PixelAvatarCharacter {
  id: string;
  name: string;
  nameEn?: string;
  keywords: string[];
  defaultColor: ColorId;
  art: string[];
  pal: Record<string, string>;
  /** 眨眼/转动时眼睛背后的底色键，缺省时从周围像素推断 */
  eyeBg?: string;
  /** 眼睛颜色（默认用系列的 ink，深色眼眶角色如熊猫可用浅色） */
  eyeColor?: string;
  expressions?: Partial<Record<AvatarExpressionState, PixelExpression>>;
}

/**
 * 生成模板：给映射不上的助手补一个角色时怎么出图（设置 → 外观 → 头像系列详情页）。
 * 模板里只写画风、构图和硬要求，不写具体画什么（动物还是别的东西由模型按助手职责定，填进 prompt 的 {subject}）。
 * 插件装来的系列也能带；没带就不能生成。火苗靠自画道具，不带。
 */
export interface AvatarGenerationTemplate {
  /** 画风的一句话描述，写主体那一步的提示词用它（「画风：…」） */
  style: string;
  /** 给图像模型的提示词正文（英文），{subject} 处填主体；构图、硬要求、背景、约束都写在里面 */
  prompt: string;
  /** 出图时带哪几个已有角色当风格参考（2 到 3 个角色 id） */
  refs: string[];
  /** 出图时要求的纯色背景（#rrggbb），规整时按它去掉 */
  background: string;
  /** 这套角色是哪一类主体（中文几个字，如「动物」「小怪兽」）：写主体时告诉挑角色的人 */
  subjectClass?: string;
}

export interface PixelAvatarSeries {
  id: string;
  name: string;
  nameEn?: string;
  kind: "pixel";
  size: number;
  ink: string;
  hob: string;
  supportsProps: boolean;
  propAnchor?: { dx: number; dy: number };
  colorSlots: Record<string, ColorSlotRole>;
  characters: PixelAvatarCharacter[];
  generation?: AvatarGenerationTemplate;
  origin?: AvatarSeriesOrigin;
  design?: AvatarSeriesDesign;
  /** 自带 / 插件装的系列：给新助手画头像用的设计（世界描述、画风、同一个角色、基准、标志物开关） */
  castDesign?: AvatarCastDesign;
  /** 角色表 id（如 animals）：这套的角色来自哪张角色表，设置里按它归到形象「动物」；没写就是这套自己的角色（自己一个形象） */
  cast?: string;
  /** 画风 id（shared/avatar-styles.ts 的画风库）：和 cast 一起决定这套归到哪个形象的哪种画风；没写时画风一栏用这套自己的名字 */
  style?: string;
}

export interface VectorPathPart {
  d: string;
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  strokeLinecap?: "butt" | "round" | "square";
  strokeLinejoin?: "miter" | "round" | "bevel";
  role?: "body" | "eyes" | "mouth" | "accent" | "detail";
}

export interface VectorExpression {
  eyes?: VectorPathPart[];
  mouth?: VectorPathPart[];
}

export interface VectorAvatarCharacter {
  id: string;
  name: string;
  nameEn?: string;
  keywords: string[];
  defaultColor: ColorId;
  parts: VectorPathPart[];
  expressions?: Partial<Record<AvatarExpressionState, VectorExpression>>;
}

export interface VectorAvatarSeries {
  id: string;
  name: string;
  nameEn?: string;
  kind: "vector";
  viewBoxSize: number;
  ink: string;
  hob: string;
  supportsProps: boolean;
  propAnchor?: { x: number; y: number; scale?: number };
  colorSlots: Record<string, ColorSlotRole>;
  characters: VectorAvatarCharacter[];
  generation?: AvatarGenerationTemplate;
  origin?: AvatarSeriesOrigin;
  design?: AvatarSeriesDesign;
  castDesign?: AvatarCastDesign;
  cast?: string;
  style?: string;
}

/**
 * 生图做的系列：每个角色一张方形小图（256×256，圆形裁好、外面透明），不跟助手颜色变。
 * 按状态换表情就另给一张图，没给的状态用 idle（就是 src 那张）。
 */
export interface ImageAvatarCharacter {
  id: string;
  name: string;
  nameEn?: string;
  keywords: string[];
  /** 图片路径，以 / 开头、相对于 web 根目录，如 /avatars/animals-flat/lion.webp */
  src: string;
  expressions?: Partial<Record<AvatarExpressionState, string>>;
}

export interface ImageAvatarSeries {
  id: string;
  name: string;
  nameEn?: string;
  kind: "image";
  hob: string;
  supportsProps: boolean;
  characters: ImageAvatarCharacter[];
  generation?: AvatarGenerationTemplate;
  origin?: AvatarSeriesOrigin;
  design?: AvatarSeriesDesign;
  castDesign?: AvatarCastDesign;
  cast?: string;
  style?: string;
}

export type AvatarCharacter = PixelAvatarCharacter | VectorAvatarCharacter | ImageAvatarCharacter;
export type AvatarSeries = PixelAvatarSeries | VectorAvatarSeries | ImageAvatarSeries;

/**
 * 生成出来的角色：在角色数据上多几样。带 owner（助手 id），只给这个助手用，不进别的助手的自动分配。
 * 像素系列带 art / pal / eyeBg / eyeColor，图片系列带 src（服务端提供的图片路径）。
 */
export interface GeneratedAvatarCharacter {
  id: string;
  seriesId: string;
  owner: string;
  createdAt: string;
  /** 写主体那一步定下的外观描述（英文名词短语） */
  subject: string;
  character: PixelAvatarCharacter | ImageAvatarCharacter;
}

/** 合并后的系列里，角色可能带 owner（生成的）；内置角色没有。 */
export type OwnedAvatarCharacter = AvatarCharacter & { owner?: string };

export type MergedAvatarSeries<T extends AvatarSeries = AvatarSeries> = T extends PixelAvatarSeries
  ? Omit<PixelAvatarSeries, "characters"> & { characters: (PixelAvatarCharacter & { owner?: string })[] }
  : T extends VectorAvatarSeries
    ? Omit<VectorAvatarSeries, "characters"> & { characters: (VectorAvatarCharacter & { owner?: string })[] }
    : Omit<ImageAvatarSeries, "characters"> & { characters: (ImageAvatarCharacter & { owner?: string })[] };

const HEX = /^#[0-9a-fA-F]{6}$/;
const SLUG = /^[a-z0-9-]+$/;
const SINGLE_LOWER = /^[a-z]$/;
const LIGHT_BG = "#ffffff";
const DARK_BG = "#17171a";
const MAX_PIXEL_PALETTE = 8;
const MAX_VECTOR_PALETTE = 10;

/** WCAG 相对亮度 */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 对比度（1..21） */
export function contrastRatio(hexA: string, hexB: string): number {
  const [hi, lo] = [luminance(hexA), luminance(hexB)].sort((a, b) => b - a);
  return (hi + 0.05) / (lo + 0.05);
}

function resolveColorRole(role: ColorSlotRole, color: ColorId): string {
  const entry = COLORS[color];
  return role === "primary" ? entry.o : entry.y;
}

/** 图片路径：以 / 开头、相对于 web 根目录，只认 webp / png / jpg，不许带 .. */
const IMAGE_SRC = /^\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]+\.(?:webp|png|jpe?g)$/;

function isImageSrc(value: unknown): value is string {
  return typeof value === "string" && IMAGE_SRC.test(value) && !value.includes("..") && !value.includes("//");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validateColorSlots(raw: unknown, kind: AvatarSeriesKind, errors: string[]): Record<string, ColorSlotRole> {
  if (!isObject(raw)) {
    errors.push("colorSlots 要是一个对象");
    return {};
  }
  const out: Record<string, ColorSlotRole> = {};
  for (const [key, role] of Object.entries(raw)) {
    if (kind === "pixel") {
      if (!SINGLE_LOWER.test(key) || key === "k" || key === "e") {
        errors.push(`像素系列 colorSlots 的键不能是「${key}」（须为除 k/e 外的单个小写字母）`);
        continue;
      }
    } else if (!key || key === "ink" || key === "none") {
      errors.push(`矢量系列 colorSlots 的键无效：「${key}」`);
      continue;
    }
    if (role !== "primary" && role !== "secondary") {
      errors.push(`colorSlots[${key}] 必须是 primary 或 secondary`);
      continue;
    }
    out[key] = role;
  }
  return out;
}

function resolveVectorColor(
  value: string | undefined,
  ink: string,
  colorSlots: Record<string, ColorSlotRole>,
  color: ColorId,
): string | undefined {
  if (!value || value === "none") return undefined;
  if (value === "ink") return ink;
  if (Object.hasOwn(colorSlots, value)) return resolveColorRole(colorSlots[value], color);
  if (HEX.test(value)) return value;
  return undefined;
}

/**
 * 校验一套头像系列格式、尺寸、颜色数、眼睛标记、Hob 位、重复 id 及浅/深色可读性。
 * 前后端共用。
 */
export function validateAvatarSeries(raw: unknown): { ok: true; series: AvatarSeries } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!isObject(raw)) return { ok: false, errors: ["头像系列数据必须是一个对象"] };

  if (typeof raw.id !== "string" || !SLUG.test(raw.id)) errors.push("系列 id 必须是非空小写字母/数字/连字符");
  if (typeof raw.name !== "string" || !raw.name.trim()) errors.push("系列名称不能为空");
  if (raw.kind !== "pixel" && raw.kind !== "vector" && raw.kind !== "image") {
    errors.push("kind 必须是 image、pixel 或 vector");
    return { ok: false, errors };
  }
  // 图片系列没有描边和色位，这两项只对像素、矢量要求
  if (raw.kind !== "image" && (typeof raw.ink !== "string" || !HEX.test(raw.ink))) {
    errors.push("ink 必须是 #rrggbb 格式的颜色");
  }
  if (raw.supportsProps !== undefined && typeof raw.supportsProps !== "boolean") errors.push("supportsProps 必须是布尔值");
  if (raw.cast !== undefined && (typeof raw.cast !== "string" || !raw.cast.trim())) errors.push("cast 必须是角色表 id");
  // 按角色表来的系列，主助手的角色可以是角色表里还没画好的（设计到一半、画失败待重画）：分到它的助手先退回火苗
  const castHob = typeof raw.cast === "string" ? castOf({ cast: raw.cast })?.hob : undefined;

  const colorSlots = raw.kind === "image" ? {} : validateColorSlots(raw.colorSlots, raw.kind, errors);
  if (!Array.isArray(raw.characters) || raw.characters.length === 0) {
    errors.push("characters 不能为空");
    return { ok: false, errors };
  }

  const ink = typeof raw.ink === "string" && HEX.test(raw.ink) ? raw.ink : SPRITE_INK;
  const seenIds = new Set<string>();

  if (raw.kind === "image") {
    for (const [index, char] of raw.characters.entries()) {
      const prefix = `characters[${index}]`;
      if (!isObject(char)) {
        errors.push(`${prefix} 必须是对象`);
        continue;
      }
      const cid = typeof char.id === "string" ? char.id : "";
      if (!SLUG.test(cid)) errors.push(`${prefix}.id 无效`);
      else if (seenIds.has(cid)) errors.push(`角色 id 重复：「${cid}」`);
      else seenIds.add(cid);

      if (typeof char.name !== "string" || !char.name.trim()) errors.push(`${prefix}.name 不能为空`);
      if (!Array.isArray(char.keywords) || char.keywords.some((k) => typeof k !== "string")) {
        errors.push(`${prefix}.keywords 必须是字符串数组`);
      }
      if (!isImageSrc(char.src)) {
        errors.push(`${prefix}.src 要是一个以 / 开头、以 .webp / .png / .jpg 结尾的图片路径，收到「${String(char.src)}」`);
      }
      if (char.expressions !== undefined) {
        if (!isObject(char.expressions)) {
          errors.push(`${prefix}.expressions 必须是对象`);
        } else {
          for (const [state, src] of Object.entries(char.expressions)) {
            if (!AVATAR_EXPRESSION_STATES.includes(state as AvatarExpressionState)) {
              errors.push(`${prefix}.expressions 包含未知状态「${state}」`);
              continue;
            }
            if (!isImageSrc(src)) errors.push(`${prefix}.expressions.${state} 要是一个图片路径`);
          }
        }
      }
    }
  } else if (raw.kind === "pixel") {
    const size = Number(raw.size);
    if (!Number.isInteger(size) || size < 8 || size > 48) {
      errors.push("像素系列 size 必须是 8 到 48 的整数");
    }
    for (const [index, char] of raw.characters.entries()) {
      const prefix = `characters[${index}]`;
      if (!isObject(char)) {
        errors.push(`${prefix} 必须是对象`);
        continue;
      }
      const cid = typeof char.id === "string" ? char.id : "";
      if (!SLUG.test(cid)) errors.push(`${prefix}.id 无效`);
      else if (seenIds.has(cid)) errors.push(`角色 id 重复：「${cid}」`);
      else seenIds.add(cid);

      if (typeof char.name !== "string" || !char.name.trim()) errors.push(`${prefix}.name 不能为空`);
      if (!Array.isArray(char.keywords) || char.keywords.some((k) => typeof k !== "string")) {
        errors.push(`${prefix}.keywords 必须是字符串数组`);
      }
      const defaultColor = typeof char.defaultColor === "string" && Object.hasOwn(COLORS, char.defaultColor)
        ? (char.defaultColor as ColorId)
        : undefined;
      if (!defaultColor) errors.push(`${prefix}.defaultColor 无效`);

      if (!isObject(char.pal)) {
        errors.push(`${prefix}.pal 必须是对象`);
        continue;
      }
      const palEntries = Object.entries(char.pal);
      if (palEntries.length > MAX_PIXEL_PALETTE) {
        errors.push(`${prefix} 颜色数过多（最多 ${MAX_PIXEL_PALETTE} 种，收到 ${palEntries.length}）`);
      }
      for (const [key, val] of palEntries) {
        if (!SINGLE_LOWER.test(key) || key === "k" || key === "e") {
          errors.push(`${prefix}.pal 的键「${key}」无效`);
        }
        if (Object.hasOwn(colorSlots, key)) {
          errors.push(`${prefix}.pal 不能覆盖系列色位「${key}」`);
        }
        if (typeof val !== "string" || !HEX.test(val)) {
          errors.push(`${prefix}.pal[${key}] 必须是 #rrggbb`);
        }
      }
      if (char.eyeColor !== undefined && (typeof char.eyeColor !== "string" || !HEX.test(char.eyeColor))) {
        errors.push(`${prefix}.eyeColor 必须是 #rrggbb`);
      }
      if (!Array.isArray(char.art) || (Number.isInteger(size) && char.art.length !== size)) {
        errors.push(`${prefix}.art 行数必须等于 ${size}`);
        continue;
      }

      let eyeCount = 0;
      let solidCount = 0;
      const usedColorKeys = new Set<string>();
      const eyeBgKeys = new Set<string>();
      const rows = char.art as unknown[];
      for (let y = 0; y < rows.length; y++) {
        const row = rows[y];
        if (typeof row !== "string" || row.length !== size) {
          errors.push(`${prefix}.art 第 ${y + 1} 行长度必须为 ${size}`);
          continue;
        }
        for (let x = 0; x < row.length; x++) {
          const ch = row[x];
          if (ch === ".") continue;
          solidCount++;
          if (ch === "e") {
            eyeCount++;
            if (typeof char.eyeBg === "string") eyeBgKeys.add(char.eyeBg);
            else {
              for (const [dy, dx] of [[0, -1], [0, 1], [-1, 0], [1, 0]]) {
                const nb = (rows[y + dy] as string | undefined)?.[x + dx];
                if (nb && nb !== "." && nb !== "k" && nb !== "e") {
                  eyeBgKeys.add(nb);
                  break;
                }
              }
            }
            continue;
          }
          if (ch === "k") {
            usedColorKeys.add("k");
            continue;
          }
          if (!Object.hasOwn(char.pal, ch) && !Object.hasOwn(colorSlots, ch)) {
            errors.push(`${prefix}.art 里的「${ch}」未在 pal 或 colorSlots 定义`);
            continue;
          }
          usedColorKeys.add(ch);
        }
      }
      if (eyeCount < 2) errors.push(`${prefix} 缺少足够的眼睛标记（至少 2 个 e 像素，收到 ${eyeCount}）`);
      if (solidCount < 16) errors.push(`${prefix} 有效像素太少（至少 16 个，收到 ${solidCount}）`);

      // 眼睛四边都要留一格空地，动画才不会贴到鼻子、嘴和描边。
      // 火苗是参照系列：关键帧就是照它调的，道具故意画到睑边，它的步长也固定不动，所以不查。
      if (raw.id !== "flame" && eyeCount >= 2 && Number.isInteger(size)) {
        const artRows = (char.art as unknown[]).filter((row): row is string => typeof row === "string" && row.length === size);
        if (artRows.length === size) {
          const reach = eyeReach(artRows, eyeBackgroundOf(artRows, typeof char.eyeBg === "string" ? char.eyeBg : undefined), size / 16);
          const movable = (["l", "r", "u", "d"] as const).filter((dir) => reach[dir] >= MIN_EYE_TRAVEL);
          if (movable.length < 2) {
            const names = { l: "往左", r: "往右", u: "往上", d: "往下" } as const;
            const blocked = (["l", "r", "u", "d"] as const).filter((dir) => reach[dir] < MIN_EYE_TRAVEL).map((dir) => names[dir]).join("、");
            errors.push(
              `${prefix}（「${cid}」）眼睛能动的地方太少：只有 ${movable.length} 个方向能挪（至少 2 个），${blocked || "四边"}都不行，眼睛动画会贴到鼻子、嘴或描边；把眼睛挪到脸中间的空地，或给眼睛四周多留几格`,
            );
          }
        }
      }

      if (char.expressions !== undefined) {
        if (!isObject(char.expressions)) errors.push(`${prefix}.expressions 必须是对象`);
        else {
          for (const [state, expr] of Object.entries(char.expressions)) {
            if (!AVATAR_EXPRESSION_STATES.includes(state as AvatarExpressionState)) {
              errors.push(`${prefix}.expressions 包含未知状态「${state}」`);
              continue;
            }
            if (!isObject(expr)) {
              errors.push(`${prefix}.expressions.${state} 必须是对象`);
              continue;
            }
            for (const listName of ["eyes", "pixels"] as const) {
              const list = expr[listName];
              if (list === undefined) continue;
              if (!Array.isArray(list)) {
                errors.push(`${prefix}.expressions.${state}.${listName} 必须是数组`);
                continue;
              }
              for (const pt of list) {
                if (!isObject(pt) || !Number.isInteger(pt.x) || !Number.isInteger(pt.y)
                  || (pt.x as number) < 0 || (pt.x as number) >= size || (pt.y as number) < 0 || (pt.y as number) >= size) {
                  errors.push(`${prefix}.expressions.${state}.${listName} 坐标超出范围`);
                } else if (pt.ch !== undefined) {
                  const pch = String(pt.ch);
                  if (pch !== "." && pch !== "k" && pch !== "e" && !Object.hasOwn(char.pal, pch) && !Object.hasOwn(colorSlots, pch)) {
                    errors.push(`${prefix}.expressions.${state}.${listName} 字符「${pch}」未定义`);
                  }
                }
              }
            }
          }
        }
      }

      if (defaultColor) {
        const resolved = (key: string): string | undefined => {
          if (key === "k") return ink;
          if (Object.hasOwn(colorSlots, key)) return resolveColorRole(colorSlots[key], defaultColor);
          const v = (char.pal as Record<string, unknown>)[key];
          return typeof v === "string" && HEX.test(v) ? v : undefined;
        };
        const allHexes = [...usedColorKeys].map(resolved).filter((h): h is string => Boolean(h));
        const bodyHexes = [...usedColorKeys].filter((k) => k !== "k").map(resolved).filter((h): h is string => Boolean(h));
        if (allHexes.length && !allHexes.some((h) => contrastRatio(h, LIGHT_BG) >= 3.0)) {
          errors.push(`${prefix}（「${cid || "?"}」）在浅色背景上对比度不足`);
        }
        if (bodyHexes.length && !bodyHexes.some((h) => contrastRatio(h, DARK_BG) >= 2.8)) {
          errors.push(`${prefix}（「${cid || "?"}」）在深色背景上对比度不足`);
        }
        const eyeHex = typeof char.eyeColor === "string" && HEX.test(char.eyeColor) ? char.eyeColor : ink;
        for (const bgKey of eyeBgKeys) {
          const bgHex = resolved(bgKey);
          // 眼睛是 2×2 的整块，不需要正文那样的对比度，只要看得出是眼睛；2.5 是「看得见」的底线
          if (bgHex && contrastRatio(eyeHex, bgHex) < 2.5) {
            errors.push(`${prefix}（「${cid || "?"}」）眼睛与面部颜色对比度不足`);
          }
        }
      }
    }
  } else {
    const vb = Number(raw.viewBoxSize);
    if (!Number.isFinite(vb) || vb < 16 || vb > 512) {
      errors.push("矢量系列 viewBoxSize 必须是 16 到 512 的数字");
    }
    const checkPart = (part: unknown, label: string, color: ColorId | undefined, staticColors: Set<string>, usedHexes: string[], nonInkHexes: string[]) => {
      if (!isObject(part)) {
        errors.push(`${label} 必须是对象`);
        return;
      }
      if (typeof part.d !== "string" || !part.d.trim()) errors.push(`${label}.d 不能为空`);
      for (const prop of ["fill", "stroke"] as const) {
        const val = part[prop];
        if (val === undefined || val === "none") continue;
        if (typeof val !== "string") {
          errors.push(`${label}.${prop} 必须是字符串`);
          continue;
        }
        if (val !== "ink" && !Object.hasOwn(colorSlots, val) && !HEX.test(val)) {
          errors.push(`${label}.${prop} 颜色「${val}」无效`);
          continue;
        }
        if (HEX.test(val)) staticColors.add(val.toLowerCase());
        if (color) {
          const hex = resolveVectorColor(val, ink, colorSlots, color);
          if (hex) {
            usedHexes.push(hex);
            if (val !== "ink") nonInkHexes.push(hex);
          }
        }
      }
      if (part.strokeWidth !== undefined && (typeof part.strokeWidth !== "number" || !Number.isFinite(part.strokeWidth) || part.strokeWidth < 0)) {
        errors.push(`${label}.strokeWidth 无效`);
      }
    };

    for (const [index, char] of raw.characters.entries()) {
      const prefix = `characters[${index}]`;
      if (!isObject(char)) {
        errors.push(`${prefix} 必须是对象`);
        continue;
      }
      const cid = typeof char.id === "string" ? char.id : "";
      if (!SLUG.test(cid)) errors.push(`${prefix}.id 无效`);
      else if (seenIds.has(cid)) errors.push(`角色 id 重复：「${cid}」`);
      else seenIds.add(cid);

      if (typeof char.name !== "string" || !char.name.trim()) errors.push(`${prefix}.name 不能为空`);
      if (!Array.isArray(char.keywords) || char.keywords.some((k) => typeof k !== "string")) {
        errors.push(`${prefix}.keywords 必须是字符串数组`);
      }
      const defaultColor = typeof char.defaultColor === "string" && Object.hasOwn(COLORS, char.defaultColor)
        ? (char.defaultColor as ColorId)
        : undefined;
      if (!defaultColor) errors.push(`${prefix}.defaultColor 无效`);

      if (!Array.isArray(char.parts) || char.parts.length === 0) {
        errors.push(`${prefix}.parts 不能为空`);
        continue;
      }
      const staticColors = new Set<string>();
      const usedHexes: string[] = [];
      const nonInkHexes: string[] = [];
      let eyeParts = 0;
      for (const [pIndex, part] of char.parts.entries()) {
        if (isObject(part) && part.role === "eyes") eyeParts++;
        checkPart(part, `${prefix}.parts[${pIndex}]`, defaultColor, staticColors, usedHexes, nonInkHexes);
      }
      if (eyeParts < 1) errors.push(`${prefix} 缺少 role 为 eyes 的眼睛部件`);
      if (staticColors.size > MAX_VECTOR_PALETTE) {
        errors.push(`${prefix} 静态颜色数过多（最多 ${MAX_VECTOR_PALETTE} 种，收到 ${staticColors.size}）`);
      }

      if (char.expressions !== undefined) {
        if (!isObject(char.expressions)) errors.push(`${prefix}.expressions 必须是对象`);
        else {
          for (const [state, expr] of Object.entries(char.expressions)) {
            if (!AVATAR_EXPRESSION_STATES.includes(state as AvatarExpressionState)) {
              errors.push(`${prefix}.expressions 包含未知状态「${state}」`);
              continue;
            }
            if (!isObject(expr)) {
              errors.push(`${prefix}.expressions.${state} 必须是对象`);
              continue;
            }
            for (const partGroup of ["eyes", "mouth"] as const) {
              const list = expr[partGroup];
              if (list === undefined) continue;
              if (!Array.isArray(list)) {
                errors.push(`${prefix}.expressions.${state}.${partGroup} 必须是数组`);
                continue;
              }
              for (const [eIdx, part] of list.entries()) {
                checkPart(part, `${prefix}.expressions.${state}.${partGroup}[${eIdx}]`, defaultColor, staticColors, usedHexes, nonInkHexes);
              }
            }
          }
        }
      }

      if (defaultColor) {
        if (usedHexes.length && !usedHexes.some((h) => contrastRatio(h, LIGHT_BG) >= 3.0)) {
          errors.push(`${prefix}（「${cid || "?"}」）在浅色背景上对比度不足`);
        }
        if (nonInkHexes.length && !nonInkHexes.some((h) => contrastRatio(h, DARK_BG) >= 2.8)) {
          errors.push(`${prefix}（「${cid || "?"}」）在深色背景上对比度不足`);
        }
      }
    }
  }

  if (typeof raw.hob !== "string" || !(seenIds.has(raw.hob) || raw.hob === castHob)) {
    errors.push("缺少有效的 hob 主助手角色指定（hob 必须在 characters 里）");
  }

  if (raw.generation !== undefined) {
    const template = raw.generation;
    if (!isObject(template)) errors.push("generation 必须是对象");
    else {
      if (typeof template.style !== "string" || !template.style.trim()) errors.push("generation.style 不能为空");
      if (template.subjectClass !== undefined && (typeof template.subjectClass !== "string" || !template.subjectClass.trim())) errors.push("generation.subjectClass 不能为空");
      if (typeof template.prompt !== "string" || !template.prompt.includes("{subject}")) errors.push("generation.prompt 要是带 {subject} 占位的提示词");
      if (!Array.isArray(template.refs) || template.refs.some((ref) => typeof ref !== "string" || !seenIds.has(ref))) {
        errors.push("generation.refs 要是已有角色的 id 数组");
      }
      if (typeof template.background !== "string" || !HEX.test(template.background)) errors.push("generation.background 必须是 #rrggbb");
    }
  }

  if (raw.castDesign !== undefined) {
    const design = raw.castDesign;
    if (!isObject(design)) errors.push("castDesign 必须是对象");
    else {
      if (typeof design.world !== "string" || !design.world.trim()) errors.push("castDesign.world（世界描述）不能为空");
      if (typeof design.style !== "string" || !design.style.trim()) errors.push("castDesign.style（英文画风那一句）不能为空");
      if (design.character !== undefined && (typeof design.character !== "string" || !design.character.trim())) {
        errors.push("castDesign.character 必须是一句非空的英文外观（同一个角色时写共用的那一句）");
      }
      // 基准角色可以还没画好（角色表里有、系列里没有），所以两张表都认
      const castCharacters = typeof raw.cast === "string" ? castOf({ cast: raw.cast })?.characters : undefined;
      const baseKnown = typeof design.base === "string" && (seenIds.has(design.base) || Boolean(castCharacters?.some((character) => character.id === design.base)));
      if (!baseKnown) errors.push("castDesign.base 要是这套里的一个角色 id（基准角色）");
      if (typeof design.emblem !== "boolean") errors.push("castDesign.emblem 必须是 true 或 false");
    }
  }

  if (errors.length) return { ok: false, errors };
  return { ok: true, series: raw as unknown as AvatarSeries };
}

/* ---------------- 默认系列：火苗（与原有像素图完全一致） ---------------- */

const FLAME_PROP_KEYWORDS: Record<PropId, string[]> = {
  hob: ["主助手", "统筹", "协调", "hob"],
  page: ["写作", "文档", "文章", "周报", "文案"],
  server: ["服务器", "运维", "主机", "linux", "部署"],
  bird: ["资讯", "动态", "新闻", "rss", "订阅"],
  house: ["家", "nas", "生活", "存储", "备份"],
  coin: ["钱", "记账", "账单", "预算", "财务"],
  book: ["学习", "读书", "论文", "知识", "笔记"],
  leaf: ["健康", "植物", "运动", "饮食"],
  wifi: ["网络", "路由器", "dns", "代理"],
  calendar: ["日程", "提醒", "待办", "时间"],
  chef: ["做饭", "饮食", "菜谱", "美食"],
  chart: ["股票", "数据", "行情", "报表"],
  bag: ["旅行", "出行", "旅游", "机票"],
  paw: ["宠物", "猫", "狗"],
  note: ["音乐", "播客", "音频"],
  code: ["代码", "开发", "编程", "前端", "后端"],
  gym: ["健身", "运动", "跑步"],
  sticky: ["需求", "产品", "产品负责人", "规划"],
  timer: ["迭代", "敏捷", "敏捷教练", "计时"],
  bug: ["测试", "质量", "bug", "qa"],
  magnifier: ["代码审查", "调研", "审查", "搜索"],
  blocks: ["架构", "系统设计", "设计"],
  rocket: ["发布", "部署", "上线", "ci"],
  shield: ["安全", "权限", "审计", "密码"],
  database: ["数据库", "数据", "sql"],
  palette: ["界面", "视觉", "设计", "ui"],
  siren: ["值班", "告警", "监控"],
  kanban: ["项目管理", "看板", "项目"],
  wrench: ["维护", "修复", "工具", "脚本"],
  bolt: ["性能", "优化", "加速"],
};

function composeFlameArt(propId: PropId): string[] {
  const prop = PROPS[propId];
  return [...Array<string>(SPRITE_SIZE - FLAME.length).fill(""), ...FLAME].map((row, y) => {
    const base = row ? `${".".repeat(prop.dx)}${row}`.padEnd(SPRITE_SIZE, ".") : ".".repeat(SPRITE_SIZE);
    const over = prop.art[y] ?? "";
    return [...base].map((ch, x) => (over[x] && over[x] !== "." ? over[x] : ch)).join("");
  });
}

export const FLAME_SERIES: PixelAvatarSeries = {
  id: "flame",
  name: "火苗",
  nameEn: "Flame",
  kind: "pixel",
  style: "pixel",
  size: SPRITE_SIZE,
  ink: SPRITE_INK,
  hob: "hob",
  supportsProps: true,
  propAnchor: { dx: 2, dy: 0 },
  colorSlots: { o: "primary", y: "secondary" },
  characters: PROP_IDS.map((id) => ({
    id,
    name: PROPS[id].label,
    keywords: FLAME_PROP_KEYWORDS[id],
    defaultColor: PROPS[id].color,
    art: composeFlameArt(id),
    pal: { ...PROPS[id].pal },
    eyeBg: "y",
  })),
};

/* ---------------- 生图做的动物系列：动物角色表 + 三种画风 ---------------- */

/**
 * 动物这几套给新助手画头像的输入（castDesign）：一群不同的动物，每个助手按职责挑一种；基准是主助手的狮子；带标志物。
 * 四套动物（扁平、黏土、像素、手绘动画）共用这句世界描述，只有画风那一句不同。
 */
export function animalsCastDesign(style: string): AvatarCastDesign {
  return {
    world: "一群可爱的动物，每个助手是其中一种动物，按职责挑一种最贴切的。",
    style,
    base: ANIMALS_CAST.hob,
    emblem: true,
  };
}

/**
 * 画风库（shared/avatar-styles.ts）里这几种画风给模型的那一句。画风库反过来依赖本文件，这里照抄一份，
 * 别处不要引用这张表；要改画风句改画风库，再同步这里和 avatar-builtin-extra.ts 里收进来的那几套。
 */
const ANIMALS_CAST_STYLE: Record<string, string> = {
  flat: "Flat vector-style illustration with simple geometric forms, crisp color areas, clean outline, and minimal shading.",
  clay: "Handmade clay mascot with rounded sculpted forms, soft material texture, simple features, and clean readable edges.",
  pixel: "Pixel-art-adjacent digital mascot with a chunky silhouette, simple dark outline, limited palette, flat cel shading, and visible stepped edges.",
};

/**
 * 同一张「动物」角色表的 16 个动物，三种画风各一张 256×256 的圆形头像（webp，外面透明）。
 * 图在 web/public/avatars/<系列 id>/，随前端构建一起发出去（dist/web 在 package.json 的 files 里）。
 * 角色 id、名字、关键词都来自角色表（shared/avatar-cast.ts），这里只负责画风和图。
 */
function imageSeries(id: string, name: string, nameEn: string, style: string, generation: AvatarGenerationTemplate): ImageAvatarSeries {
  return {
    id,
    name,
    nameEn,
    kind: "image",
    style,
    hob: ANIMALS_CAST.hob,
    supportsProps: false,
    cast: ANIMALS_CAST.id,
    characters: ANIMALS_CAST.characters.map((animal) => ({ id: animal.id, name: animal.name, nameEn: animal.nameEn, keywords: animal.keywords, defaultColor: animal.defaultColor, src: `/avatars/${id}/${animal.id}.webp` })),
    castDesign: animalsCastDesign(ANIMALS_CAST_STYLE[style] ?? ""),
    generation,
  };
}

/** 扁平插画、黏土玩偶：同一个主题两种生图画风。 */
export const ANIMALS_FLAT_SERIES = imageSeries("animals-flat", "扁平插画", "Flat illustration", "flat", {
  style: "扁平插画：简洁的矢量风插画，大色块、干净的轮廓线、少量柔和渐变，可爱友好",
  prompt: "Use case: chat app avatar, one of a matching set of avatars in the same style. Primary request: a flat vector-style illustration of {subject}: head portrait only (no body, no shoulders), front-facing, centered, filling about 80% of the frame, cute and friendly, bold simple shapes, clean outlines, soft shading, a small harmonious palette. Style: flat illustration, consistent with the reference images. Background: solid flat pure magenta #FF00FF filling everything outside the character. Constraints: no text, no border, no shadow, no frame.",
  refs: ["lion", "cat", "fox"],
  background: "#ff00ff",
});
export const ANIMALS_CLAY_SERIES = imageSeries("animals-clay", "黏土玩偶", "Clay figurine", "clay", {
  style: "黏土玩偶：像手工捏的黏土小像，圆润的造型、柔和的棚拍光、看得出黏土质感，可爱友好",
  prompt: "Use case: chat app avatar, one of a matching set of avatars in the same style. Primary request: a cute clay figurine of {subject} photographed as a product shot: head only (no body, no shoulders), front-facing, centered, filling about 80% of the frame, soft studio lighting, visible clay texture, rounded shapes, friendly expression. Style: clay figurine, consistent with the reference images. Background: solid flat pure magenta #FF00FF filling everything outside the character. Constraints: no text, no border, no shadow on the background, no frame.",
  refs: ["lion", "cat", "fox"],
  background: "#ff00ff",
});

/**
 * 生图像素系列的提示词：只画头、正面、2×2 纯色眼睛、眼睛落在一块纯色区域中间且四周留 3 格以上、
 * 鼻子在眼睛下方 3 行以上、深色描边、平涂、颜色上限、纯品红背景、不要文字边框阴影。
 * 模板里不写画什么动物，主体由写主体那一步填进 {subject}。参考 .scratch/v2/ref/avatar-gen/pixel16/gen.sh。
 */
const PIXEL_HEAD_TEMPLATE: AvatarGenerationTemplate = {
  style: "经典干净的像素画：一格深棕色描边、平涂、不用渐变和抖动、颜色很少，可爱友好",
  prompt: "Use case: chat app avatar, one of a matching set of avatars in the same style. Primary request: a 32x32 pixel-art head portrait of {subject}, shown hugely upscaled with nearest-neighbor so every pixel is a crisp square block on an exact 32x32 grid. Composition: head only (no body, no shoulders), front-facing, centered, filling about 85% of the grid width; if the subject includes a small prop, keep it small and away from the face and eyes. Face layout (important, the eyes will be animated to glance around): a large, flat, single-color face area. Eyes: two simple solid dark-brown eyes, each exactly a 2x2 pixel block, no white highlight pixels. Each eye has at least 3 pixels of plain face color on its left, right and above, and the nose/muzzle starts at least 3 pixel rows below the bottom of the eyes. Eyes sit in the upper-middle of the face, 6 pixels apart. Small nose and simple mouth low on the face. Style: classic clean pixel art, one-pixel very dark brown outline around the whole silhouette, flat colors, no gradients, no dithering, no anti-aliasing, at most 7 colors total. Cute, friendly, simple. Background: solid flat pure magenta #FF00FF filling everything outside the character. Constraints: no text, no border, no shadow, no frame, perfectly square pixel grid.",
  refs: ["lion", "cat", "fox"],
  background: "#ff00ff",
};

/* ---------------- 像素动物：生图 → 规整网格 → 标眼睛，直接用火苗那套眼睛动画 ---------------- */

/**
 * 16 只生图做的像素动物（36×36）：生图、`convert.py` 规整成网格和调色板、2×2 眼睛标成 `e`，
 * 直接用火苗那套眨眼 / 思考 / 干活 / 看一圈的动画。画里没用助手色位（colorSlots 为空），
 * 颜色固定，圆底仍跟着助手颜色走；描边统一用深棕 #3a1300。
 */
export const ANIMALS_PIXEL_SERIES: PixelAvatarSeries = {
  id: "animals-pixel",
  name: "像素动物",
  nameEn: "Pixel animals",
  kind: "pixel",
  style: "pixel",
  size: 36,
  ink: "#3a1300",
  hob: ANIMALS_CAST.hob,
  supportsProps: false,
  colorSlots: {},
  cast: ANIMALS_CAST.id,
  characters: ANIMALS_CAST.characters.map((animal) => ({
    id: animal.id,
    name: animal.name,
    nameEn: animal.nameEn,
    keywords: animal.keywords,
    defaultColor: animal.defaultColor,
    ...ANIMAL_PIXEL_ART[animal.id],
  })),
  castDesign: animalsCastDesign(ANIMALS_CAST_STYLE.pixel ?? ""),
  generation: PIXEL_HEAD_TEMPLATE,
};

/** 自带的系列：代码里写的四套，加上 scripts/import-builtin-series.mjs 收进来的（shared/avatar-builtin-extra.ts）。 */
export const BUILTIN_AVATAR_SERIES: readonly AvatarSeries[] = [
  FLAME_SERIES,
  ANIMALS_FLAT_SERIES,
  ANIMALS_CLAY_SERIES,
  ANIMALS_PIXEL_SERIES,
  ...EXTRA_BUILTIN_SERIES,
];
export const DEFAULT_AVATAR_SERIES = "flame";

/* ---------------- 登记表：自带的 + 自己设计的 + 插件装的（服务端读盘后登记，前端从 bootstrap 和事件里拿） ---------------- */

let extraSeries: readonly AvatarSeries[] = [];

/** 自己设计的、插件装的系列（服务端从 HOB_HOME 读出来；前端从 bootstrap 和 avatar-gen 事件拿）。改了就换整份。 */
export function setExtraAvatarSeries(list: readonly AvatarSeries[]): void {
  extraSeries = list;
}

export function extraAvatarSeries(): readonly AvatarSeries[] {
  return extraSeries;
}

/** 全部登记过的系列（含还在设计中的）：自带的在前。 */
export function registeredAvatarSeries(): AvatarSeries[] {
  return [...BUILTIN_AVATAR_SERIES, ...extraSeries];
}

/** 系列在磁盘上的目录名：插件系列的 id 里有「/」，换成「__」。 */
export function avatarSeriesDirName(seriesId: string): string {
  return seriesId.replace("/", "__");
}

/**
 * 这套系列有没有给新助手画头像的设计：自己设计的看选角表（design.roles），自带 / 插件装的看 castDesign。
 * 有就走新流程（先给这个助手选角，再带着基准画），没有就走老的写主体。
 */
export function hasCastFlow(series: AvatarSeries): boolean {
  return Boolean(series.design?.roles || series.castDesign);
}

export function isAvatarSeriesId(id: unknown): id is string {
  return typeof id === "string" && registeredAvatarSeries().some((s) => s.id === id);
}

/* ---------------- 本机生成的角色：合并进系列，前后端共用 ---------------- */

let generatedCharacters: readonly GeneratedAvatarCharacter[] = [];

/** 本机生成出来的角色（服务端从 HOB_HOME/avatars 读出来；前端从 bootstrap 和 avatar-gen 事件拿）。改了就换整份。 */
export function setGeneratedAvatarCharacters(list: readonly GeneratedAvatarCharacter[]): void {
  generatedCharacters = list;
}

export function generatedAvatarCharacters(): readonly GeneratedAvatarCharacter[] {
  return generatedCharacters;
}

/** 一个生成出来的角色换算成系列里的角色（带 owner）。id 和系列里已有的撞上就不要：内置的优先。 */
function ownedCharacter(entry: GeneratedAvatarCharacter): OwnedAvatarCharacter | undefined {
  if (!entry.character || typeof entry.character.id !== "string") return undefined;
  return { ...entry.character, owner: entry.owner } as OwnedAvatarCharacter;
}

/** 把这个系列本机生成的角色接在内置角色后面。 */
export function mergeGeneratedCharacters<T extends AvatarSeries>(series: T, generated: readonly GeneratedAvatarCharacter[] = generatedCharacters): T {
  const own = generated.filter((entry) => entry.seriesId === series.id).map(ownedCharacter).filter((c): c is OwnedAvatarCharacter => Boolean(c));
  if (!own.length) return series;
  const builtinIds = new Set(series.characters.map((c) => c.id));
  const extra = own.filter((c) => !builtinIds.has(c.id));
  return { ...series, characters: [...series.characters, ...extra] } as T;
}

/** 全部系列（内置 + 自己设计的 + 插件装的，各自并入本机生成的角色）。 */
export function allAvatarSeries(generated: readonly GeneratedAvatarCharacter[] = generatedCharacters): AvatarSeries[] {
  return registeredAvatarSeries().map((series) => mergeGeneratedCharacters(series, generated));
}

export function getAvatarSeries(id?: string): AvatarSeries {
  return allAvatarSeries().find((s) => s.id === id) ?? FLAME_SERIES;
}

/* ---------------- 自动分配：按职责关键词，撞了顺延 ---------------- */

function hashId(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function propKeywordsForAssistant(sprite: string): string {
  const parsed = parseSprite(sprite);
  if (!parsed || parsed.prop === "custom") return "";
  return PROPS[parsed.prop].label;
}

/** 一个角色和这个助手的职责有多贴：名字、职责、道具名、长描述里的关键词加分，颜色相同再加一分。 */
export function castCharacterScore(char: { id: string; keywords: readonly string[]; defaultColor?: ColorId }, assistant: Pick<Assistant, "name" | "duty" | "dutyLong" | "instructions" | "sprite">): number {
  const shortText = `${assistant.name} ${assistant.duty} ${propKeywordsForAssistant(assistant.sprite)}`.toLowerCase();
  const longText = `${assistant.dutyLong ?? ""} ${assistant.instructions ?? ""}`.toLowerCase();
  let score = 0;
  for (const rawKw of char.keywords) {
    const kw = rawKw.trim().toLowerCase();
    if (!kw) continue;
    if (shortText.includes(kw)) score += 10;
    else if (longText.includes(kw)) score += 4;
  }
  const color = parseSprite(assistant.sprite)?.color;
  // 图片系列的角色没有默认颜色，只有像素/矢量角色（和角色表里的角色）才按颜色加一分
  if (color && char.defaultColor === color) score += 1;
  return score;
}

/**
 * 为一组助手在指定系列下分配角色 id（返回 { [assistantId]: characterId }）。
 * - 火苗系列直接由 assistant.sprite 决定。
 * - 其它系列：优先用已保存的 avatarPicks[series.id]；主助手默认 series.hob；
 *   其余未选过的按创建时间与 id 稳定排序，按职责关键词打分，撞了选下一个未用角色。
 * - 按角色表来的系列（cast）：分角色时看整张角色表，还没画好的角色也占着位，这样画好以后助手自动换上它；
 *   分到没画好的角色的助手显示时退回火苗（见 renderAvatar、seriesMappings 的 pending）。
 */
export function resolveSeriesPicks(
  series: AvatarSeries,
  assistants: readonly Pick<Assistant, "id" | "name" | "duty" | "dutyLong" | "instructions" | "sprite" | "primary" | "createdAt" | "avatarPicks">[],
): Record<string, string> {
  const out: Record<string, string> = {};
  const validIds = new Set(series.characters.map((c) => c.id));
  // 还没有角色的新系列（设计到一半）：谁都分不到；按角色表来的不算，角色表里就有
  if (series.id !== "flame" && !series.characters.length && !castOf(series)) {
    for (const a of assistants) out[a.id] = "";
    return out;
  }

  if (series.id === "flame") {
    for (const a of assistants) {
      const explicit = a.avatarPicks?.flame;
      if (explicit && validIds.has(explicit)) {
        out[a.id] = explicit;
        continue;
      }
      const parsed = parseSprite(a.sprite);
      if (parsed?.prop === "custom") out[a.id] = "custom";
      else if (parsed && validIds.has(parsed.prop)) out[a.id] = parsed.prop;
      else out[a.id] = a.primary ? series.hob : "hob";
    }
    return out;
  }

  const cast = castOf(series);
  const usedCount = new Map<string, number>();
  const claim = (aid: string, cid: string) => {
    out[aid] = cid;
    usedCount.set(cid, (usedCount.get(cid) ?? 0) + 1);
  };

  const unassigned: typeof assistants[number][] = [];
  for (const a of assistants) {
    const picked = a.avatarPicks?.[series.id];
    const pickedChar = picked ? series.characters.find((c) => c.id === picked) : undefined;
    // 生成的角色只给 owner 用：别的助手存着指向它的选择，当没选过。角色表里还没画好的角色也可以是选的（画好以前先退回火苗）
    const pickedPending = Boolean(picked && cast?.characters.some((c) => c.id === picked));
    if (picked && (pickedPending || (pickedChar && (!("owner" in pickedChar) || pickedChar.owner === a.id)))) {
      claim(a.id, picked);
    } else if (a.primary || a.id === "hob") {
      claim(a.id, series.hob);
    } else {
      unassigned.push(a);
    }
  }

  // 稳定排序：同一组助手在任何排序/置顶操作后都拿到同一套分配
  unassigned.sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || "") || a.id.localeCompare(b.id));

  // 自动分配只从内置角色里挑，生成的角色不进池子；全是生成的角色（自己设计的系列）时退回到全部角色，宁可重复也不分不到
  // 按角色表来的系列池子就是整张角色表（没画好的也算，见上）；否则只从内置角色里挑
  let pool = cast
    ? cast.characters.filter((c) => c.id !== series.hob)
    : (series.characters.length > 1 ? series.characters.filter((c) => c.id !== series.hob) : [...series.characters]).filter((c) => !("owner" in c));
  if (!pool.length) pool = [...(series.characters.length > 1 ? series.characters.filter((c) => c.id !== series.hob) : series.characters)];

  for (const a of unassigned) {
    const start = hashId(a.id) % pool.length;
    const ranked = pool
      .map((char, idx) => ({
        char,
        used: usedCount.get(char.id) ?? 0,
        score: castCharacterScore(char, a),
        order: (idx - start + pool.length) % pool.length,
      }))
      .sort((x, y) => x.used - y.used || y.score - x.score || x.order - y.order);
    claim(a.id, ranked[0].char.id);
  }

  return out;
}

/**
 * 从池子里给一个助手挑一个角色：被占得少的优先，其次职责打分高的优先，最后按 id 的哈希错开起点。
 * seed 和「给新助手补一行」都用它，和 resolveSeriesPicks 的排序规则一致。
 */
export function pickCastCharacter(
  pool: readonly { id: string; keywords: readonly string[]; defaultColor?: ColorId }[],
  assistant: Pick<Assistant, "name" | "duty" | "dutyLong" | "instructions" | "sprite" | "id">,
  used: ReadonlyMap<string, number>,
): string | undefined {
  if (!pool.length) return undefined;
  const start = hashId(assistant.id) % pool.length;
  const ranked = pool
    .map((char, idx) => ({
      id: char.id,
      used: used.get(char.id) ?? 0,
      score: castCharacterScore(char, assistant),
      order: (idx - start + pool.length) % pool.length,
    }))
    .sort((x, y) => x.used - y.used || y.score - x.score || x.order - y.order);
  return ranked[0]?.id;
}

/** 获取单个助手在指定系列下的颜色（保持助手的颜色身份不变）。 */
export function assistantColorOf(sprite: string, fallback: ColorId = "slate"): ColorId {
  return parseSprite(sprite)?.color ?? fallback;
}

/** 一个还没建出来的助手（草稿）在当前系列下会分到哪个角色：按同一套规则、避开已有助手。 */
export function draftCharacter(
  series: AvatarSeries,
  assistants: readonly Pick<Assistant, "id" | "name" | "duty" | "dutyLong" | "instructions" | "sprite" | "primary" | "createdAt" | "avatarPicks">[],
  draft: Pick<Assistant, "id" | "name" | "duty" | "dutyLong" | "instructions" | "sprite" | "createdAt">,
): string {
  const seed = { ...draft, primary: false, avatarPicks: undefined };
  return resolveSeriesPicks(series, [...assistants.filter((a) => a.id !== seed.id), seed])[seed.id] ?? series.hob;
}

/* ---------------- 详情页：每个助手在这个系列里对上了没有 ---------------- */

export type AvatarMappingKind = "auto" | "picked" | "generated" | "custom" | "unmapped";

export interface AvatarMapping {
  assistantId: string;
  characterId: string;
  /**
   * auto：按职责分配，没和别人重复；picked：你选的；generated：生成的（owner 是它自己）；
   * custom：火苗系列里用自画道具；unmapped：映射不上（自画头像还没在这个系列里选过角色，或者预设角色不够分、和别的助手重复了）
   */
  kind: AvatarMappingKind;
  /** unmapped 的原因 */
  reason?: "custom" | "duplicate";
  /** 和哪些助手分到了同一个角色 */
  sharedWith: string[];
  /** 按角色表来的系列：分到的角色还没画好（画好以前退回火苗，画好以后自动换上） */
  pending?: boolean;
}

/** 一组助手在一个系列里的映射：谁用哪个角色、怎么对上的。 */
export function seriesMappings(
  series: AvatarSeries,
  assistants: readonly Pick<Assistant, "id" | "name" | "duty" | "dutyLong" | "instructions" | "sprite" | "prop" | "primary" | "createdAt" | "avatarPicks">[],
): AvatarMapping[] {
  const picks = resolveSeriesPicks(series, assistants);
  const characters = new Map(series.characters.map((c) => [c.id, c as OwnedAvatarCharacter]));
  const byCharacter = new Map<string, string[]>();
  for (const [aid, cid] of Object.entries(picks)) byCharacter.set(cid, [...(byCharacter.get(cid) ?? []), aid]);
  return assistants.map((a) => {
    const characterId = picks[a.id] ?? series.hob;
    const explicit = a.avatarPicks?.[series.id];
    const character = characters.get(characterId);
    const sharedWith = (byCharacter.get(characterId) ?? []).filter((other) => other !== a.id);
    if (series.id === "flame") {
      const custom = parseSprite(a.sprite)?.prop === "custom";
      return { assistantId: a.id, characterId, kind: custom ? "custom" : explicit ? "picked" : "auto", sharedWith };
    }
    if (isPendingCastCharacter(series, characterId)) {
      return { assistantId: a.id, characterId, kind: explicit ? "picked" : "auto", pending: true, sharedWith };
    }
    if (character?.owner && character.owner === a.id) return { assistantId: a.id, characterId, kind: "generated", sharedWith };
    if (explicit && character && !character.owner) return { assistantId: a.id, characterId, kind: "picked", sharedWith };
    if (parseSprite(a.sprite)?.prop === "custom") return { assistantId: a.id, characterId, kind: "unmapped", reason: "custom", sharedWith };
    if (sharedWith.length) return { assistantId: a.id, characterId, kind: "unmapped", reason: "duplicate", sharedWith };
    return { assistantId: a.id, characterId, kind: "auto", sharedWith };
  });
}

/* ---------------- 渲染数据构建（pixel / vector / 表情） ---------------- */

export interface RenderedPixelAvatar {
  kind: "pixel";
  /** 画框边长（SVG 用户单位）：viewBox 是 offset 起、size 见方的窗口，不一定等于网格大小 */
  size: number;
  rows: string[];
  pal: Record<string, string>;
  bg: string;
  /** viewBox 左上角（SVG 用户单位） */
  offset: [number, number];
  eyeBg?: string;
  /** 眼睛动画的步长：四个方向各“每 1 个关键帧系数”走多少格，按这个角色眼睛周围能挪的范围算 */
  eyeStep: EyeStep;
  hasCustomExpression: boolean;
}

/** 眼睛四个方向各能挪几格（左、右、上、下），单位是格（SVG 用户单位）。 */
export interface EyeReach {
  l: number;
  r: number;
  u: number;
  d: number;
}

/** 渲染用的眼睛步长：四个方向各“每 1 个关键帧系数”走多少格。 */
export interface EyeStep {
  l: number;
  r: number;
  u: number;
  d: number;
}

/**
 * 关键帧里两只眼睛一起平移最大的系数（16 格单位）：横向 ±1.4、纵向 -1..+1。
 * CSS 里的位移点都落在这个矩形里；改关键帧时若超出，这里跟着改。
 */
export const EYE_MOTION_X = 1.4;
export const EYE_MOTION_Y = 1;

/** 一个方向至少要能挪这么多格，才算这个方向能动。 */
export const MIN_EYE_TRAVEL = 0.5;

/**
 * 像素系列的画框：按角色外框（非透明像素的包围盒）最长边算，占画框这么大，居中。
 * 头像圆是画框的内切圆（`.av svg` 占圆的 78%），0.9 对应外框约占圆直径 70%：
 * 伸到外框角上的耳朵、角也不会出圆（实测最远的猫头鹰 0.674 × 0.70 = 0.47）。
 * 火苗系列不用这个（它本来就在 16 格里留了边，输出要保持原样）。
 */
export const PIXEL_FRAME_FILL = 0.85;

export type EyeDirection = "l" | "r" | "u" | "d";

/** 眼睛往这个方向还有几格空地（到第一个非 eyeBg 格子）。 */
function gapToObstacle(art: string[], eyeBg: string, eyes: [number, number][], dir: EyeDirection): number {
  const xs = eyes.map((e) => e[0]);
  const ys = eyes.map((e) => e[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs) + 1;
  const y0 = Math.min(...ys), y1 = Math.max(...ys) + 1;
  const free = (x: number, y: number) => {
    const row = art[y];
    return Boolean(row) && x >= 0 && x < row.length && (row[x] === eyeBg || row[x] === "e");
  };
  let t = 0;
  while (t <= 64) {
    let ok = true;
    if (dir === "l" || dir === "r") {
      const x = dir === "l" ? x0 - 1 - t : x1 + t;
      for (let y = y0; y < y1 && ok; y++) ok = free(x, y);
    } else {
      const y = dir === "u" ? y0 - 1 - t : y1 + t;
      for (let x = x0; x < x1 && ok; x++) ok = free(x, y);
    }
    if (!ok) return t;
    t += 1;
  }
  return t;
}

/**
 * 眼睛和别的部位之间要隔几格：原图里够一格就隔一格；本来就贴着（间距 0）的，
 * 这一侧不能比原图更近（不要求额外间隔，只是不能再靠近）。
 */
function requiredGap(art: string[], eyeBg: string, eyes: [number, number][], dir: EyeDirection): number {
  return gapToObstacle(art, eyeBg, eyes, dir) >= 1 ? 1 : 0;
}

/** 眼睛按 reach 平移时扫过的格子，加上移动方向那一侧要留的间隔，必须全是 eyeBg。 */
function eyeSweepFits(art: string[], eyeBg: string, eyes: [number, number][], reach: EyeReach, gap: EyeReach): boolean {
  for (const [x, y] of eyes) {
    const left = Math.floor(x - reach.l - (reach.l > 0 ? gap.l : 0));
    const right = Math.floor(x + 1 + reach.r + (reach.r > 0 ? gap.r : 0) - 1e-6);
    const top = Math.floor(y - reach.u - (reach.u > 0 ? gap.u : 0));
    const bottom = Math.floor(y + 1 + reach.d + (reach.d > 0 ? gap.d : 0) - 1e-6);
    for (let cy = top; cy <= bottom; cy++) {
      const row = art[cy];
      if (!row) return false;
      for (let cx = left; cx <= right; cx++) {
        if (cx < 0 || cx >= row.length || (row[cx] !== eyeBg && row[cx] !== "e")) return false;
      }
    }
  }
  return true;
}

/** 从一个方向 0.05 格往上找能走的最大距离（范围随距离变大，第一个不成立的就可以停）。 */
function largestIn(direction: EyeDirection, bound: number, fits: (reach: EyeReach) => boolean, base: EyeReach): number {
  let best = 0;
  for (let t = 0.05; t <= bound + 1e-9; t += 0.05) {
    if (!fits({ ...base, [direction]: t })) break;
    best = t;
  }
  return Math.round(best * 100) / 100;
}

/** 眼睛背后那块“空地”的字符：给了 eyeBg 就用它，没给就从眼睛旁边推断。 */
export function eyeBackgroundOf(art: string[], eyeBg?: string): string {
  if (eyeBg) return eyeBg;
  for (let y = 0; y < art.length; y++) {
    for (let x = 0; x < art[y].length; x++) {
      if (art[y][x] !== "e") continue;
      for (const [dy, dx] of [[0, -1], [0, 1], [-1, 0], [1, 0]]) {
        const ch = art[y + dy]?.[x + dx];
        if (ch && ch !== "." && ch !== "k" && ch !== "e") return ch;
      }
    }
  }
  return ".";
}

/** 眼睛像素的坐标。 */
export function eyePixels(art: string[]): [number, number][] {
  const eyes: [number, number][] = [];
  art.forEach((row, y) => [...row].forEach((ch, x) => { if (ch === "e") eyes.push([x, y]); }));
  return eyes;
}

const reachCache = new WeakMap<string[], EyeReach>();
const ZERO_REACH: EyeReach = { l: 0, r: 0, u: 0, d: 0 };

/**
 * 四个方向各能挪几格：
 * 1. 先每个方向单独算（另一个轴不动）：扫过的格子加上移动那一侧要留的一格间隔，都得是 eyeBg。
 * 2. 再按四个象限查斜着的组合（左下、左上、右下、右上）：两个方向同时到最大时放不下，
 *    就把其中空间小的那个往下压，压到 0 就这个方向不动（只改一个方向，尽量保住另一个）。
 * 最大不超过 size/16 按关键帧系数换算出来的距离。
 */
export function eyeReach(art: string[], eyeBg: string, nominal: number): EyeReach {
  const maxX = nominal * EYE_MOTION_X;
  const maxY = nominal * EYE_MOTION_Y;
  const clamp = (reach: EyeReach): EyeReach => ({
    l: Math.min(reach.l, maxX),
    r: Math.min(reach.r, maxX),
    u: Math.min(reach.u, maxY),
    d: Math.min(reach.d, maxY),
  });
  const cached = reachCache.get(art);
  if (cached) return clamp(cached);

  const eyes = eyePixels(art);
  if (!eyes.length) {
    reachCache.set(art, ZERO_REACH);
    return { ...ZERO_REACH };
  }
  const gap: EyeReach = {
    l: requiredGap(art, eyeBg, eyes, "l"),
    r: requiredGap(art, eyeBg, eyes, "r"),
    u: requiredGap(art, eyeBg, eyes, "u"),
    d: requiredGap(art, eyeBg, eyes, "d"),
  };
  const fits = (reach: EyeReach) => eyeSweepFits(art, eyeBg, eyes, reach, gap);
  // 先算每个方向单独能挪多少（单轴上限），斜着的组合各自从这个上限起算，不按顺序互相影响
  const max: EyeReach = {
    l: largestIn("l", maxX, fits, ZERO_REACH),
    r: largestIn("r", maxX, fits, ZERO_REACH),
    u: largestIn("u", maxY, fits, ZERO_REACH),
    d: largestIn("d", maxY, fits, ZERO_REACH),
  };
  const reach: EyeReach = { ...max };
  const quadrants: [EyeDirection, EyeDirection][] = [["l", "d"], ["l", "u"], ["r", "d"], ["r", "u"]];
  for (const [xd, yd] of quadrants) {
    if (fits({ ...ZERO_REACH, [xd]: max[xd], [yd]: max[yd] })) continue;
    // 斜着放不下时两个轴按同一比例一起缩，保住斜着看的方向（不是把一个轴直接砍成 0），
    // 取能放下的最大比例；每个方向取所有象限里最紧的那一个。比例按 0.05 一档往下取，
    // 缩完的值只减不增，四舍五入不会超出验过的范围
    let best = 0;
    for (let k = 0.05; k <= 1 + 1e-9; k += 0.05) {
      if (!fits({ ...ZERO_REACH, [xd]: max[xd] * k, [yd]: max[yd] * k })) break;
      best = k;
    }
    reach[xd] = Math.min(reach[xd], Math.floor(max[xd] * best * 100) / 100);
    reach[yd] = Math.min(reach[yd], Math.floor(max[yd] * best * 100) / 100);
  }
  reachCache.set(art, reach);
  return clamp(reach);
}

/** 把能走的格数换算成渲染用的步长（每 1 个关键帧系数走多少格）。 */
export function eyeStepOf(reach: EyeReach): EyeStep {
  return {
    l: reach.l / EYE_MOTION_X,
    r: reach.r / EYE_MOTION_X,
    u: reach.u / EYE_MOTION_Y,
    d: reach.d / EYE_MOTION_Y,
  };
}

export interface RenderedVectorPart {
  d: string;
  fill: string;
  stroke: string;
  strokeWidth?: number;
  strokeLinecap?: "butt" | "round" | "square";
  strokeLinejoin?: "miter" | "round" | "bevel";
  role?: VectorPathPart["role"];
}

export interface RenderedVectorAvatar {
  kind: "vector";
  viewBoxSize: number;
  bg: string;
  bodyParts: RenderedVectorPart[];
  eyeParts: RenderedVectorPart[];
  hasCustomExpression: boolean;
}

export interface RenderedImageAvatar {
  kind: "image";
  /** 图片路径（相对 web 根目录） */
  src: string;
  /** 图片自己就带了圆形底，不再叠圆底色 */
  bg: string;
  hasCustomExpression: boolean;
}

export type RenderedAvatar = RenderedPixelAvatar | RenderedVectorAvatar | RenderedImageAvatar;

export function renderPixelCharacter(
  series: PixelAvatarSeries,
  character: PixelAvatarCharacter,
  color: ColorId,
  expression?: AvatarExpressionState,
): RenderedPixelAvatar {
  const c = COLORS[color];
  const pal: Record<string, string> = {
    k: series.ink,
    e: character.eyeColor ?? series.ink,
    ...character.pal,
  };
  for (const [slot, role] of Object.entries(series.colorSlots)) {
    pal[slot] = resolveColorRole(role, color);
  }

  const expr = expression ? character.expressions?.[expression] : undefined;
  let rows = character.art;
  let hasCustomExpression = false;

  if (expr && (expr.eyes?.length || expr.pixels?.length)) {
    hasCustomExpression = true;
    const grid = character.art.map((row) => [...row]);
    const replaceBg = character.eyeBg ?? (() => {
      for (let y = 0; y < grid.length; y++) {
        for (let x = 0; x < grid[y].length; x++) {
          if (grid[y][x] !== "e") continue;
          for (const [dy, dx] of [[0, -1], [0, 1], [-1, 0], [1, 0]]) {
            const nb = grid[y + dy]?.[x + dx];
            if (nb && nb !== "." && nb !== "k" && nb !== "e") return nb;
          }
        }
      }
      return ".";
    })();

    if (expr.eyes?.length) {
      for (let y = 0; y < grid.length; y++) {
        for (let x = 0; x < grid[y].length; x++) {
          if (grid[y][x] === "e") grid[y][x] = replaceBg;
        }
      }
      for (const pt of expr.eyes) {
        if (grid[pt.y]?.[pt.x] !== undefined) grid[pt.y][pt.x] = pt.ch ?? "e";
      }
    }
    if (expr.pixels?.length) {
      for (const pt of expr.pixels) {
        if (grid[pt.y]?.[pt.x] !== undefined) grid[pt.y][pt.x] = pt.ch;
      }
    }
    rows = grid.map((r) => r.join(""));
  }

  let [x0, y0, x1, y1] = [series.size, series.size, 0, 0];
  rows.forEach((row, y) =>
    [...row].forEach((ch, x) => {
      if (ch === ".") return;
      [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x + 1), Math.max(y1, y + 1)];
    }),
  );
  const bboxW = x1 - x0;
  const bboxH = y1 - y0;
  const longest = Math.max(bboxW, bboxH);
  // 画框按这个角色画面的外框算：最长边占画框 PIXEL_FRAME_FILL，居中（短边方向留空）。
  // 圆底是画框的内切圆，0.9 对应外框最长边约占圆直径 70%，耳朵、角伸到外框角上也不出圆；
  // 每个角色按自己的外框缩放，并排看起来一样大。空图（理论上的）退回整个网格。
  const frame = longest > 0 ? longest / PIXEL_FRAME_FILL : series.size;
  const offset: [number, number] = longest > 0 ? [(x0 + x1 - frame) / 2, (y0 + y1 - frame) / 2] : [0, 0];
  const eyeBg = eyeBackgroundOf(rows, character.eyeBg);

  return {
    kind: "pixel",
    size: frame,
    rows,
    pal,
    bg: c.bg,
    offset,
    eyeBg,
    eyeStep: eyeStepOf(eyeReach(rows, eyeBg, series.size / 16)),
    hasCustomExpression,
  };
}

export function renderVectorCharacter(
  series: VectorAvatarSeries,
  character: VectorAvatarCharacter,
  color: ColorId,
  expression?: AvatarExpressionState,
): RenderedVectorAvatar {
  const resolve = (val: string | undefined): string => {
    if (!val || val === "none") return "none";
    if (val === "ink") return series.ink;
    if (Object.hasOwn(series.colorSlots, val)) return resolveColorRole(series.colorSlots[val], color);
    return val;
  };
  const mapPart = (p: VectorPathPart): RenderedVectorPart => ({
    d: p.d,
    fill: resolve(p.fill ?? "none"),
    stroke: resolve(p.stroke ?? "none"),
    ...(p.strokeWidth !== undefined ? { strokeWidth: p.strokeWidth } : {}),
    ...(p.strokeLinecap ? { strokeLinecap: p.strokeLinecap } : {}),
    ...(p.strokeLinejoin ? { strokeLinejoin: p.strokeLinejoin } : {}),
    ...(p.role ? { role: p.role } : {}),
  });

  const expr = expression ? character.expressions?.[expression] : undefined;
  const hasCustomEyes = Boolean(expr?.eyes?.length);
  const hasCustomMouth = Boolean(expr?.mouth?.length);

  const bodyParts: RenderedVectorPart[] = [];
  const eyeParts: RenderedVectorPart[] = [];

  for (const part of character.parts) {
    if (part.role === "eyes") {
      if (!hasCustomEyes) eyeParts.push(mapPart(part));
      continue;
    }
    if (part.role === "mouth" && hasCustomMouth) continue;
    bodyParts.push(mapPart(part));
  }

  if (hasCustomMouth && expr?.mouth) {
    for (const part of expr.mouth) bodyParts.push(mapPart(part));
  }
  if (hasCustomEyes && expr?.eyes) {
    for (const part of expr.eyes) bodyParts.push(mapPart(part));
  }

  return {
    kind: "vector",
    viewBoxSize: series.viewBoxSize,
    bg: COLORS[color].bg,
    bodyParts,
    eyeParts,
    hasCustomExpression: hasCustomEyes || hasCustomMouth,
  };
}

/**
 * 统一渲染接口：把任意系列（含火苗 custom 道具、生图系列、矢量系列）转换成前后端通用的绘制数据。
 */
export function renderAvatar(options: {
  series: AvatarSeries;
  characterId?: string;
  sprite: string;
  prop?: CustomProp;
  expression?: AvatarExpressionState;
}): RenderedAvatar {
  const { series, characterId, sprite, prop, expression } = options;
  const parsed = parseSprite(sprite);
  const color: ColorId = parsed?.color ?? "slate";
  // 按角色表来的系列里分到还没画好的角色：先退回火苗（这个助手自己的道具和颜色），画好以后自动换上
  if (isPendingCastCharacter(series, characterId)) return renderAvatar({ series: FLAME_SERIES, sprite, prop, expression });

  if (series.id === "flame" && series.kind === "pixel" && (!parsed || !characterId || characterId === parsed.prop || (characterId === "custom" && parsed.prop === "custom"))) {
    const art = spriteArt(sprite, prop);
    return {
      kind: "pixel",
      size: SPRITE_SIZE,
      rows: art.rows,
      pal: art.pal,
      bg: art.bg,
      offset: art.offset,
      eyeBg: "y",
      // 火苗是参照：关键帧就是照它的内焰调的，步长保持原样（size/16 = 1）
      eyeStep: { l: SPRITE_SIZE / 16, r: SPRITE_SIZE / 16, u: SPRITE_SIZE / 16, d: SPRITE_SIZE / 16 },
      hasCustomExpression: false,
    };
  }

  const char = series.characters.find((c) => c.id === characterId)
    ?? series.characters.find((c) => c.id === series.hob)
    ?? series.characters[0];
  // 没有角色的系列（设计到一半、角色还没出来）：画一个空的，不崩
  if (!char) {
    return { kind: "pixel", size: SPRITE_SIZE, rows: Array<string>(SPRITE_SIZE).fill(".".repeat(SPRITE_SIZE)), pal: { k: SPRITE_INK, e: SPRITE_INK }, bg: COLORS[color].bg, offset: [0, 0], eyeBg: "y", eyeStep: { l: 0, r: 0, u: 0, d: 0 }, hasCustomExpression: false };
  }

  if (series.kind === "image") {
    const character = char as ImageAvatarCharacter;
    const expressionSrc = expression && expression !== "idle" ? character.expressions?.[expression] : undefined;
    return {
      kind: "image",
      src: expressionSrc ?? character.src,
      bg: "transparent",
      hasCustomExpression: Boolean(expressionSrc),
    };
  }

  const resolvedColor: ColorId = parsed?.color ?? (char as PixelAvatarCharacter | VectorAvatarCharacter).defaultColor;

  if (series.kind === "pixel") {
    return renderPixelCharacter(series, char as PixelAvatarCharacter, resolvedColor, expression);
  }
  return renderVectorCharacter(series, char as VectorAvatarCharacter, resolvedColor, expression);
}
