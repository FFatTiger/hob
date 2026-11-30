// 给头像画图要用的输入（AvatarCastDesign）：世界描述、画风句、同一个角色的共同外观、基准、标志物开关、参考图。
// 做完的系列（自带、插件装的、自己设计的）都放在 series.castDesign 一处；
// 自己设计的系列还在设计中时还没有它，这时用 design 里的草稿（表单填的、选角表推出来的）。
import { avatarName, type AvatarCastDesign, type AvatarSeries } from "../../shared/avatar-series.ts";
import { avatarStyleById } from "../../shared/avatar-styles.ts";
import { isSameCharacter } from "../../shared/avatar-roles.ts";

/**
 * 这套给头像画图的输入：有 castDesign 就是它；还在设计的系列按 design 里的草稿拼一份。
 * 都没有（297 / 298 那时自己设计的老系列、老插件包）就是不能画，返回 undefined。
 */
export function castDesignOf(series: AvatarSeries): AvatarCastDesign | undefined {
  if (series.castDesign) return series.castDesign;
  const design = series.design;
  if (!design || design.status !== "draft") return undefined;
  return {
    world: design.description,
    style: design.styleText || avatarStyleById(design.style)?.prompt || "",
    ...(design.roles && isSameCharacter(design.roles) ? { character: design.roles[0]!.subject } : {}),
    // 还没定基准时是空串：那一步画的就是基准
    base: design.base ?? "",
    emblem: true,
    refs: design.refs ?? [],
  };
}

/** 选角提示词里「画风：」那一栏：画风库的中文名，没有进画风库时就是英文那一句。 */
export function castStyleLabelOf(series: AvatarSeries): string | undefined {
  const style = avatarStyleById(series.style);
  if (style) return avatarName(style);
  return castDesignOf(series)?.style || undefined;
}
