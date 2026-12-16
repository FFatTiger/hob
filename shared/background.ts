// 后台功能：开关默认值与模型选择辅助。
// 前后端共用：设置页写值、服务端在每个调用模型之前判断这一次要不要跑以及用哪个模型。
import type {
  BackgroundModelFeature,
  BackgroundModelSettings,
  BackgroundSettings,
  GeneralSettings,
  ModelPick,
  ModelSettings,
} from "./types.ts";

export const DEFAULT_BACKGROUND: BackgroundSettings = {
  followUp: true,
  homeSuggestions: true,
  sedimentHint: true,
  topicName: true,
  lookEmblem: true,
};

/** 开关名：设置页一行一个，顺序也按这张表。 */
export const BACKGROUND_SWITCHES = ["followUp", "homeSuggestions", "sedimentHint", "topicName", "lookEmblem"] as const;

/** 能单独选模型的后台功能：设置页、校验、技能核对共用这份顺序。 */
export const BACKGROUND_MODEL_FEATURES = [
  "followUp",
  "homeSuggestions",
  "topicName",
  "lookEmblem",
  "avatarDesign",
  "cardRepair",
  "feed",
  "feedJudge",
  "compaction",
] as const satisfies readonly BackgroundModelFeature[];

/** 各后台功能的中文名称（日志、报错、工具摘要和技能核对共用）。 */
export const BACKGROUND_MODEL_LABELS: Record<BackgroundModelFeature, string> = {
  followUp: "推荐提问",
  homeSuggestions: "首页推荐",
  topicName: "话题自动起名",
  lookEmblem: "头像标志物",
  avatarDesign: "头像构思",
  cardRepair: "修复卡片",
  feed: "动态生成",
  feedJudge: "动态判断",
  compaction: "压缩摘要",
};

export function isBackgroundModelFeature(value: unknown): value is BackgroundModelFeature {
  return typeof value === "string" && (BACKGROUND_MODEL_FEATURES as readonly string[]).includes(value);
}

/** 从 ModelSettings 读出某个后台功能已选的模型（兼容旧的 suggest 字段）。 */
export function savedBackgroundModel(
  models: Pick<ModelSettings, "background" | "suggest">,
  feature: BackgroundModelFeature,
): ModelPick | undefined {
  const pick = models.background?.[feature] ?? (feature === "followUp" ? models.suggest : undefined);
  return pick?.ref?.trim() ? { ref: pick.ref.trim(), thinking: pick.thinking } : undefined;
}

/** 列出全部已单独选模型的后台功能（已合并旧 suggest）。 */
export function configuredBackgroundModels(
  models: Pick<ModelSettings, "background" | "suggest">,
): BackgroundModelSettings {
  const out: BackgroundModelSettings = {};
  for (const feature of BACKGROUND_MODEL_FEATURES) {
    const pick = savedBackgroundModel(models, feature);
    if (pick) out[feature] = pick;
  }
  return out;
}

/** 把局部补丁（background 或旧 suggest）合并到已有后台模型配置上；ref 为空或 null 表示清空为跟随对话模型。 */
export function mergeBackgroundModels(
  current: Pick<ModelSettings, "background" | "suggest">,
  patch: Pick<Partial<ModelSettings>, "background" | "suggest">,
): BackgroundModelSettings | undefined {
  const next: BackgroundModelSettings = configuredBackgroundModels(current);
  const patchBg = patch.background && typeof patch.background === "object" && !Array.isArray(patch.background) ? patch.background : undefined;
  const hasExplicitFollowUp = Boolean(patchBg && Object.prototype.hasOwnProperty.call(patchBg, "followUp"));
  if (!hasExplicitFollowUp && patch.suggest !== undefined) {
    const raw = patch.suggest as ModelPick | null;
    if (raw?.ref?.trim()) next.followUp = { ref: raw.ref.trim(), thinking: raw.thinking };
    else delete next.followUp;
  }
  if (patchBg) {
    for (const [key, raw] of Object.entries(patchBg)) {
      if (!isBackgroundModelFeature(key)) continue;
      const pick = raw as ModelPick | null | undefined;
      if (pick?.ref?.trim()) next[key] = { ref: pick.ref.trim(), thinking: pick.thinking };
      else delete next[key];
    }
  }
  return Object.keys(next).length ? next : undefined;
}

/** 旧设置没有 background、或只有其中几项时：缺的按开，认不出的值退回开。 */
export function backgroundSettings(general: Pick<GeneralSettings, "background">): BackgroundSettings {
  const saved = general.background as Partial<BackgroundSettings> | undefined;
  const pick = (key: keyof BackgroundSettings): boolean => (typeof saved?.[key] === "boolean" ? saved[key] : DEFAULT_BACKGROUND[key]);
  return {
    followUp: pick("followUp"),
    homeSuggestions: pick("homeSuggestions"),
    sedimentHint: pick("sedimentHint"),
    topicName: pick("topicName"),
    lookEmblem: pick("lookEmblem"),
  };
}
