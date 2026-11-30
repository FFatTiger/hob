// 给新助手画头像时走哪条路、用哪些输入：自己设计的系列看 design（世界描述、画风、选角表、基准），
// 自带系列和插件装的系列看 castDesign（世界描述、英文画风、是不是同一个角色、基准、标志物开关）。
// 有这份设计就走新流程（先给这个助手选角，再带着基准画）；没有就走老的写主体。
// 自带 / 插件装的系列只读：选角结果只给这一次出图用，不写回系列定义。
import { avatarName, type AvatarSeries } from "../../shared/avatar-series.ts";
import { avatarStyleById } from "../../shared/avatar-styles.ts";
import { isSameCharacter, type AvatarRole } from "../../shared/avatar-roles.ts";

export interface SeriesCastFlow {
  /** 世界描述：设计这套时用户说的那句话 */
  world: string;
  /** 出图用的那一句英文画风 */
  styleText: string;
  /** 选角提示词里「画风：」那一栏：画风库的中文名，没有进画风库时就是英文那句 */
  styleLabel?: string;
  /** 同一个角色：所有助手都是它，外观就是这一句英文；没有就是一群不同的角色 */
  character?: string;
  /** 基准角色 id（主助手那个角色）；自己设计的系列还没定基准时没有 */
  base?: string;
  /** 新助手带不带标志物 */
  emblem: boolean;
  /** 用户附的参考图（只有自己设计的系列有） */
  refs: string[];
  /** 已有的选角表（自己设计的系列） */
  roles?: AvatarRole[];
  /** 只读：自带 / 插件装的系列，选角结果不写回系列定义 */
  readOnly: boolean;
}

/**
 * 这套系列给新助手画头像的输入：自己设计的看 design（还没选角时只有世界描述和画风），
 * 自带 / 插件装的看 castDesign。两样都没有就是老路（写主体），返回 undefined。
 */
export function castFlowOf(series: AvatarSeries): SeriesCastFlow | undefined {
  const design = series.design;
  if (design) {
    const style = avatarStyleById(design.style);
    const styleText = design.styleText || style?.prompt || series.generation?.style || "";
    const styleLabel = style ? avatarName(style) : design.styleText || undefined;
    return {
      world: design.description,
      styleText,
      ...(styleLabel ? { styleLabel } : {}),
      ...(design.roles && isSameCharacter(design.roles) ? { character: design.roles[0]!.subject } : {}),
      ...(design.base ? { base: design.base } : {}),
      emblem: true,
      refs: design.refs ?? [],
      ...(design.roles ? { roles: design.roles } : {}),
      readOnly: series.origin?.source !== "user",
    };
  }
  const castDesign = series.castDesign;
  if (!castDesign) return undefined;
  const style = avatarStyleById(series.style);
  return {
    world: castDesign.world,
    styleText: castDesign.style,
    styleLabel: style ? avatarName(style) : castDesign.style,
    ...(castDesign.character ? { character: castDesign.character } : {}),
    base: castDesign.base,
    emblem: castDesign.emblem,
    refs: [],
    readOnly: true,
  };
}
