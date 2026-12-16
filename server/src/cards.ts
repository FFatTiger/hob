import type { CardActionResult } from "simple-intelligent-ui";
import type { CardRecord } from "../../shared/cards.ts";

/** 一张插件卡怎么结算：用户答了（结果留在卡上），或者没法再答了（写明原因）。 */
export type PluginCardSettlement = { result: CardActionResult } | { unavailable: string };

/** 卡片提交/存值接口的请求体、单字段与合并后记录大小上限。 */
export const MAX_CARD_ACTION_BODY_BYTES = 64 * 1024;
/** 应用安装/安全配置卡支持多字段与 64 KB 证书上传，放宽至 512 KB；单字段值仍严格 ≤ 64 KB。 */
export const MAX_APP_CARD_ACTION_BODY_BYTES = 512 * 1024;
export const MAX_CARD_VALUES_BODY_BYTES = 64 * 1024;
export const MAX_CARD_FIELD_BYTES = 16 * 1024;
export const MAX_CARD_RECORD_BYTES = 160 * 1024;

/** 剥离仅限服务端使用的内部字段（待投递事件、市场安装 TOCTOU 快照），再下发给前端或事件总线。 */
export function publicCardRecord(record: CardRecord): CardRecord {
  const hasPending = Boolean(record.pendingDelivery);
  const hasSnapshot = Boolean(record.appInstall?.snapshot);
  if (!hasPending && !hasSnapshot) return record;
  const copy: CardRecord = { ...record };
  if (hasPending) delete copy.pendingDelivery;
  if (hasSnapshot && copy.appInstall) {
    const { snapshot: _omit, ...publicSpec } = copy.appInstall;
    copy.appInstall = publicSpec;
  }
  return copy;
}
