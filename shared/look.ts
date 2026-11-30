// 助手的形象定义：标志物和代表色（概念见 .scratch/v2/design-avatar-roles.md）。
// 标志物在头像上（shared/faces.ts）：预设头像自带一个，自定义头像上写的是画它时用的参考。
// 只取助手指向的那个头像；不在助手上另存。只在画头像时用：不进系统提示词、主助手看到的助手名单、
// 群里的成员说明、任务说明，show_assistant 的返回也不带。
// 能读到它的只有网页的接口（设置页显示、修改）和画头像的代码；画头像的代码只从 lookOf 取。
import { faceById } from "./faces.ts";
import { parseSprite, type ColorId } from "./sprites.ts";
import type { Assistant } from "./types.ts";

/** 标志物最多几个字（提示词里要求的上限；写长了截断，不算失败）。 */
export const EMBLEM_MAX = 6;

/** 标志物是从哪来的：模型写的、用户写的、预设头像自带的（没单独写过）。 */
export type EmblemSource = "model" | "user" | "prop";

export interface AssistantLook {
  /** 标志物：助手指向的头像上带的那个 */
  emblem?: string;
  /** 标志物是谁写的；没有标志物时没有这一项。预设头像自带的是 prop，老数据没记来源的当成用户写的 */
  emblemSource?: EmblemSource;
  /** 代表色：就是 sprite 里的颜色，换头像不变 */
  color: ColorId;
}

type LookSource = Pick<Assistant, "primary" | "sprite">;

/** 取这个助手的形象定义。主助手是整套头像的基准，没有标志物，只有代表色。 */
export function lookOf(assistant: LookSource): AssistantLook {
  // 认不出的头像画成灰蓝的空手火苗（renderAvatar），代表色跟着它
  const parsed = parseSprite(assistant.sprite);
  const color = parsed?.color ?? "slate";
  if (assistant.primary) return { color };
  const face = faceById(parsed?.face);
  const emblem = clampLookText(face?.emblem, EMBLEM_MAX);
  if (!emblem) return { color };
  // 预设头像自带的标志物是画图参考，不是谁写的；自定义头像没记来源的老数据当成用户写的，不自动重写
  const emblemSource: EmblemSource = face!.preset ? "prop" : face!.emblemBy === "model" ? "model" : "user";
  return { emblem, emblemSource, color };
}

/** 用户或模型写的标志物：去首尾空白，超过 max 个字按码点截断（不劈开代理对）；空的就是没写。 */
export function clampLookText(value: string | undefined, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const chars = [...value.replace(/\s+/g, " ").trim()];
  if (!chars.length) return undefined;
  return chars.length > max ? chars.slice(0, max).join("").trimEnd() : chars.join("");
}
