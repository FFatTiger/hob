// 助手的头像在当前这一套里有没有图：新建助手、把助手换到一个缺图的头像时走这里。
// 缺图时看设置里的开关和图像生成配置要不要自动补画；画的对象是头像（shared/faces.ts），画好以后用这个头像的助手一起换上。
// 缺图的时候显示它火苗里的样子，不等生成。
import { DEFAULT_AVATAR_SERIES, characterForFace, getAvatarSeries, hasCastFlow, type AvatarSeries } from "../../shared/avatar-series.ts";
import { faceById } from "../../shared/faces.ts";
import { t } from "../../shared/i18n.ts";
import { parseSprite } from "../../shared/sprites.ts";
import type { Assistant } from "../../shared/types.ts";
import { imageConfigured } from "./image.ts";
import type { HobRuntime } from "./runtime.ts";

export type AvatarAssignResult =
  | { kind: "has"; seriesId: string; faceId: string }
  | { kind: "generating"; seriesId: string; faceId: string }
  /** 没生成：这个头像在这一套里没有图，reason 说清为什么（关着开关、没配图像生成、这套不能生成） */
  | { kind: "missing"; seriesId: string; faceId: string; reason: string };

/** 这一套能不能给头像画图：火苗画的就是助手本人，不用画；矢量系列没有生成流程。 */
function canGenerate(series: AvatarSeries): boolean {
  return series.kind !== "vector" && Boolean(series.generation);
}

export function ensureFacePicture(runtime: HobRuntime, assistant: Assistant): AvatarAssignResult {
  const settings = runtime.settings.settings;
  const seriesId = settings.general.avatarSeries ?? DEFAULT_AVATAR_SERIES;
  const series = getAvatarSeries(seriesId);
  const faceId = parseSprite(assistant.sprite)?.face ?? "";
  if (series.id !== seriesId) return { kind: "missing", seriesId, faceId, reason: t("头像系列不存在") };
  if (!faceById(faceId)) return { kind: "missing", seriesId, faceId, reason: t("没有这个头像") };
  // 这一套里已经有这个头像的图了：不用画
  if (characterForFace(series, faceId)) return { kind: "has", seriesId, faceId };
  if (!canGenerate(series)) {
    return { kind: "missing", seriesId, faceId, reason: t("这一套头像不能生成（矢量系列没有生成流程）") };
  }
  if (settings.general.avatarAutoGenerate === false) {
    return { kind: "missing", seriesId, faceId, reason: t("设置里关着「缺头像时自动生成」") };
  }
  if (!imageConfigured(settings.image)) return { kind: "missing", seriesId, faceId, reason: t("图像生成还没配置，去 设置 → 图像生成 配置") };
  // 有给头像画图的设计（自己设计的选角表，或自带 / 插件系列的 castDesign）：先给这个头像选角，再带着基准画
  const started: { runs?: unknown[]; error?: string } = hasCastFlow(series)
    ? runtime.avatarDesign.generateForFace(seriesId, faceId)
    : runtime.avatarGen.start(seriesId, [faceId], { auto: true });
  if (started.error) return { kind: "missing", seriesId, faceId, reason: started.error };
  if (started.runs && !started.runs.length) return { kind: "missing", seriesId, faceId, reason: t("这个头像已经在画了") };
  return { kind: "generating", seriesId, faceId };
}

/** 给工具返回用的那一句事实（有图就不出这一句）。 */
export function avatarAssignLine(result: AvatarAssignResult): string {
  if (result.kind === "has") return "";
  if (result.kind === "generating") return t("头像：当前这一套里还没有这个头像的图，已开始生成。");
  return t("头像：当前这一套里还没有这个头像的图，先显示火苗里的样子；{reason}。", { reason: result.reason });
}
