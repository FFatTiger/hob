// 新建的助手在当前头像系列里配头像：先给它在当前形象的选角结果里补一行（按职责打分，避开别人已经演的角色），
// 再按这一行显示。角色还没画好、或者这个形象里还没有角色时，看设置里的开关和图像生成配置要不要自动画一张。
import { DEFAULT_AVATAR_SERIES, avatarName, getAvatarSeries, hasCastFlow, type AvatarSeries } from "../../shared/avatar-series.ts";
import { castOf, isPendingCastCharacter } from "../../shared/avatar-cast.ts";
import { isSelfCast } from "../../shared/avatar-casting.ts";
import { t } from "../../shared/i18n.ts";
import type { Assistant } from "../../shared/types.ts";
import { imageConfigured } from "./image.ts";
import type { HobRuntime } from "./runtime.ts";

export type AvatarAssignResult =
  | { kind: "assigned"; seriesId: string; characterId: string; characterName: string; /** 按角色表来的系列：分到的角色还没画好，先退回火苗 */ pending?: boolean }
  | { kind: "generating"; seriesId: string }
  /** 这个形象里每个助手画的就是他自己（火苗）：没有角色可配，也不用配 */
  | { kind: "own"; seriesId: string }
  /** 没配：这个形象里没有能用的角色、又不能生成，reason 说清去哪里开 / 配置 */
  | { kind: "none"; seriesId: string; reason: string };

/** 选角结果里的角色在当前这一套里有没有；生成的角色换到别的画风时用 fallback。 */
function usableCharacterId(series: AvatarSeries, characterId: string | undefined, fallback: string | undefined): string | undefined {
  const known = (id: string | undefined) => Boolean(id && (series.characters.some((character) => character.id === id) || castOf(series)?.characters.some((character) => character.id === id)));
  if (known(characterId)) return characterId;
  if (known(fallback)) return fallback;
  return undefined;
}

export function assignAvatarForNewAssistant(runtime: HobRuntime, assistant: Assistant): AvatarAssignResult {
  const settings = runtime.settings.settings;
  const seriesId = settings.general.avatarSeries ?? DEFAULT_AVATAR_SERIES;
  const series = getAvatarSeries(seriesId);
  if (series.id !== seriesId) return { kind: "none", seriesId, reason: t("头像系列不存在") };
  // 只有一个角色的形象（火苗）：每个助手画的就是他自己（道具和颜色），没有角色可配
  if (isSelfCast(series)) return { kind: "own", seriesId };
  // 新助手先补一行；老的行不动
  runtime.casting.ensureForSeries(series, runtime.store.assistants());
  const row = runtime.casting.row(series, assistant.id);
  const characterId = usableCharacterId(series, row?.characterId, row?.fallback);
  if (characterId) {
    const character = series.characters.find((c) => c.id === characterId) ?? castOf(series)?.characters.find((c) => c.id === characterId);
    const pending = isPendingCastCharacter(series, characterId);
    return { kind: "assigned", seriesId, characterId, characterName: character ? avatarName(character) : series.name, ...(pending ? { pending: true } : {}) };
  }
  if (settings.general.avatarAutoGenerate === false) {
    return { kind: "none", seriesId, reason: t("设置里关着「新助手挑不到角色时自动生成头像」") };
  }
  if (!imageConfigured(settings.image)) return { kind: "none", seriesId, reason: t("图像生成还没配置，去 设置 → 图像生成 配置") };
  // 有给新助手画头像的设计（自己设计的选角表，或自带 / 插件系列的设计）：对这个助手单独选角，再带着基准画一张
  if (hasCastFlow(series)) {
    if (!(series.design?.base ?? series.castDesign?.base)) return { kind: "none", seriesId, reason: t("这套系列还没定下基准") };
    const started = runtime.avatarDesign.generateForAssistant(seriesId, assistant.id);
    if (started.error || started.status) return { kind: "none", seriesId, reason: started.error ?? t("这个助手已经在生成了") };
    return { kind: "generating", seriesId };
  }
  if (!series.generation) return { kind: "none", seriesId, reason: t("这套系列没有生成模板") };
  const started = runtime.avatarGen.start(seriesId, [assistant.id], { auto: true });
  if (started.error || !started.runs.length) return { kind: "none", seriesId, reason: started.error ?? t("这个助手已经在生成了") };
  return { kind: "generating", seriesId };
}

/** 给工具返回用的那一句事实（画助手本人的形象不用出这一句）。 */
export function avatarAssignLine(result: AvatarAssignResult): string {
  if (result.kind === "assigned") {
    return result.pending
      ? t("头像：按职责分到了「{name}」，这个角色还没画好，先用火苗头像。", { name: result.characterName })
      : t("头像：按职责配了「{name}」。", { name: result.characterName });
  }
  if (result.kind === "generating") return t("头像：这套系列里没有合适的角色，已开始生成。");
  if (result.kind === "own") return "";
  return t("头像：这套系列里没有合适的角色；{reason}。", { reason: result.reason });
}
