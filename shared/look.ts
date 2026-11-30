// 助手的形象定义：标志物和代表色（设计见 .scratch/v2/design-avatar-identity.md 的「助手定义」）。
// 每个助手一份，换什么头像都不变：以后画头像时从这里取特征（比如园艺顾问不管画成机器人还是小怪兽，手里都有一把小铲子）。
// 只在画头像时用：不进系统提示词、主助手看到的助手名单、群里的成员说明、任务说明，show_assistant 的返回也不带。
// 能读到它的只有网页的接口（设置页显示、修改）和画头像的代码；画头像的代码只从 lookOf 取。
import { parseSprite, PROPS, type ColorId } from "./sprites.ts";
import type { Assistant } from "./types.ts";

/** 标志物最多几个字（提示词里要求的上限；写长了截断，不算失败）。 */
export const EMBLEM_MAX = 6;

/** 标志物是从哪来的：模型写的、用户写的、从火苗道具推出来的（没存过）。 */
export type EmblemSource = "model" | "user" | "prop";

export interface AssistantLook {
  /** 标志物：单独写过的优先；没写时从火苗的内置道具推；自画道具和主助手没有 */
  emblem?: string;
  /** 标志物是谁写的；没有标志物时没有这一项。老数据没记来源，当成用户写的 */
  emblemSource?: EmblemSource;
  /** 代表色：就是 sprite 里的颜色，换头像系列不变 */
  color: ColorId;
}

type LookSource = Pick<Assistant, "primary" | "sprite" | "look">;

/** 火苗的内置道具对应的物件名：主助手、自画道具、认不出的 sprite 都没有。 */
export function propEmblem(sprite: string): string | undefined {
  const parsed = parseSprite(sprite);
  if (!parsed || parsed.prop === "custom") return undefined;
  // 主助手那一件没有 emblem，PROPS 的字面量类型里就没有这个键
  return (PROPS[parsed.prop] as { emblem?: string }).emblem;
}

/** 取这个助手的形象定义。主助手是整套头像的基准，没有标志物，只有代表色。 */
export function lookOf(assistant: LookSource): AssistantLook {
  // 认不出的 sprite 画成灰蓝的空手火苗（renderAvatar），代表色跟着它
  const color = parseSprite(assistant.sprite)?.color ?? "slate";
  if (assistant.primary) return { color };
  // 老数据只存了标志物、没记来源：宁可当成用户写的，不自动重写
  const own = clampLookText(assistant.look?.emblem, EMBLEM_MAX);
  if (own) return { emblem: own, emblemSource: assistant.look?.emblemBy === "model" ? "model" : "user", color };
  const fromProp = propEmblem(assistant.sprite);
  return { ...(fromProp ? { emblem: fromProp, emblemSource: "prop" as const } : {}), color };
}

/** 用户或模型写的标志物：去首尾空白，超过 max 个字按码点截断（不劈开代理对）；空的就是没写。 */
export function clampLookText(value: string | undefined, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const chars = [...value.replace(/\s+/g, " ").trim()];
  if (!chars.length) return undefined;
  return chars.length > max ? chars.slice(0, max).join("").trimEnd() : chars.join("");
}
