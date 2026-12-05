// 后台功能：设置默认值，以及旧设置缺字段时的补法。
// 前后端共用：设置页写值、服务端在每个调用模型之前判断这一次要不要跑。
import type { BackgroundSettings, GeneralSettings } from "./types.ts";

export const DEFAULT_BACKGROUND: BackgroundSettings = {
  followUp: true,
  homeSuggestions: true,
  sedimentHint: true,
  topicName: true,
  lookEmblem: true,
};

/** 开关名：设置页一行一个，顺序也按这张表。 */
export const BACKGROUND_SWITCHES = ["followUp", "homeSuggestions", "sedimentHint", "topicName", "lookEmblem"] as const;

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
