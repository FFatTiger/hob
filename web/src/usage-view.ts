// 消耗页和设置 → 后台功能共用：一行用量值多少钱、来源叫什么、显示顺序。
import type { TokenPrice, UsageRow, UsageSource } from "../../shared/types.ts";
import { t } from "../../shared/i18n.ts";

/** 一行用掉多少钱（美元）：四项 token 各乘自己的单价，再除以一百万。 */
export function usageRowCost(row: UsageRow, price: TokenPrice): number {
  return (row.input * price.input + row.output * price.output + row.cacheRead * price.cacheRead + row.cacheWrite * price.cacheWrite) / 1e6;
}

/** 按来源分组时的顺序：对话和任务在前，后台功能按设置页里的顺序。 */
export const USAGE_SOURCES: UsageSource[] = ["chat", "job", "feed", "proactive", "follow-up", "home", "topic-name", "look"];

export function usageSourceLabel(source: UsageSource): string {
  switch (source) {
    case "chat": return t("对话");
    case "job": return t("任务");
    case "feed": return t("动态");
    case "proactive": return t("主动联系");
    case "follow-up": return t("推荐提问");
    case "home": return t("首页推荐");
    case "topic-name": return t("话题自动起名");
    case "look": return t("头像标志物");
  }
}
