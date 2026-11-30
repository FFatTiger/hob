// 新建的助手在当前头像系列里配头像：当前系列不是火苗时先按 296 的映射挑角色；挑不到（映射不上：原来是自画头像，
// 或者预设角色不够分和别的助手重复）且设置里开关开着、系列有生成模板、图像生成配了，就自动排一次生成（生成好自动换上）。
import { DEFAULT_AVATAR_SERIES, avatarName, getAvatarSeries, hasCastFlow, resolveSeriesPicks, type AvatarSeries } from "../../shared/avatar-series.ts";
import { castOf, isPendingCastCharacter } from "../../shared/avatar-cast.ts";
import { t } from "../../shared/i18n.ts";
import { parseSprite } from "../../shared/sprites.ts";
import type { Assistant } from "../../shared/types.ts";
import { imageConfigured } from "./image.ts";
import type { HobRuntime } from "./runtime.ts";

export type AvatarAssignResult =
  | { kind: "assigned"; seriesId: string; characterId: string; characterName: string; /** 按角色表来的系列：分到的角色还没画好，先退回火苗 */ pending?: boolean }
  | { kind: "generating"; seriesId: string }
  /** 没配：火苗系列不用配；或者挑不到又不能生成，reason 说清去哪里开 / 配置 */
  | { kind: "none"; seriesId: string; reason: string };

/** 映射不上的两种情形（和详情页一个规矩）：原来是自画头像，或者和别的助手分到了同一个角色。 */
function unmappedReason(series: AvatarSeries, assistant: Assistant, others: Assistant[]): string | undefined {
  if (series.id === "flame") return undefined;
  if (parseSprite(assistant.sprite)?.prop === "custom") return t("原来是自画头像");
  const picks = resolveSeriesPicks(series, [...others, assistant]);
  const shared = others.filter((a) => picks[a.id] === picks[assistant.id]);
  return shared.length ? t("和{name}分到了同一个角色", { name: shared.map((a) => a.name).join("、") }) : undefined;
}

export function assignAvatarForNewAssistant(runtime: HobRuntime, assistant: Assistant): AvatarAssignResult {
  const settings = runtime.settings.settings;
  const seriesId = settings.general.avatarSeries ?? DEFAULT_AVATAR_SERIES;
  const series = getAvatarSeries(seriesId);
  if (series.id !== seriesId) return { kind: "none", seriesId, reason: t("头像系列不存在") };
  if (seriesId === DEFAULT_AVATAR_SERIES) return { kind: "none", seriesId, reason: "flame" };
  const others = runtime.store.assistants().filter((a) => a.id !== assistant.id);
  const why = unmappedReason(series, assistant, others);
  if (!why) {
    const picks = resolveSeriesPicks(series, [...others, assistant]);
    const characterId = picks[assistant.id] ?? series.hob;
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

/** 给工具返回用的那一句事实（当前系列是火苗时不出）。 */
export function avatarAssignLine(result: AvatarAssignResult): string {
  if (result.kind === "assigned") {
    return result.pending
      ? t("头像：按职责分到了「{name}」，这个角色还没画好，先用火苗头像。", { name: result.characterName })
      : t("头像：按职责配了「{name}」。", { name: result.characterName });
  }
  if (result.kind === "generating") return t("头像：这套系列里没有合适的角色，已开始生成。");
  if (result.reason === "flame") return "";
  return t("头像：这套系列里没有合适的角色；{reason}。", { reason: result.reason });
}
