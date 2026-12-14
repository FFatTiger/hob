import type { CardActionResult } from "../../packages/simple-intelligent-ui/src/index.ts";

export {
  cardComponentSummary,
  cardHistoryLine,
  cardInteractive,
  cardSummary,
  cardTitle,
  describeCardActions,
  MAX_CARD_BYTES,
  MAX_CARD_ELEMENTS,
  prepareCardActions,
  validateCard,
} from "../../packages/simple-intelligent-ui/src/index.ts";

/** 一张插件卡怎么结算：用户答了（结果留在卡上），或者没法再答了（写明原因）。 */
export type PluginCardSettlement = { result: CardActionResult } | { unavailable: string };

/** 卡片提交/存值接口的请求体、单字段与合并后记录大小上限。 */
export const MAX_CARD_ACTION_BODY_BYTES = 64 * 1024;
export const MAX_CARD_VALUES_BODY_BYTES = 64 * 1024;
export const MAX_CARD_FIELD_BYTES = 16 * 1024;
export const MAX_CARD_RECORD_BYTES = 160 * 1024;
