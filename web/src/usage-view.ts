// 消耗页和设置 → 后台功能共用：一行用量值多少钱、来源叫什么、显示顺序。
import type { TokenPrice, UsageRow, UsageSource } from "../../shared/types.ts";
import { t } from "../../shared/i18n.ts";

/** 一行用掉多少钱（美元）：四项 token 各乘自己的单价，再除以一百万。 */
export function usageRowCost(row: UsageRow, price: TokenPrice): number {
  return (row.input * price.input + row.output * price.output + row.cacheRead * price.cacheRead + row.cacheWrite * price.cacheWrite) / 1e6;
}

/** 按来源分组时的顺序：对话和任务在前，紧接着任务沉淀、定时、压缩和各后台功能。 */
export const USAGE_SOURCES: UsageSource[] = [
  "chat",
  "job",
  "sediment",
  "routine",
  "compaction",
  "feed",
  "proactive",
  "follow-up",
  "home",
  "topic-name",
  "look",
  "avatar-cast",
];

export function usageSourceLabel(source: UsageSource): string {
  switch (source) {
    case "chat": return t("对话");
    case "job": return t("任务");
    case "sediment": return t("沉淀技能");
    case "routine": return t("定时任务");
    case "compaction": return t("会话压缩");
    case "feed": return t("动态");
    case "proactive": return t("主动联系");
    case "follow-up": return t("推荐提问");
    case "home": return t("首页推荐");
    case "topic-name": return t("话题自动起名");
    case "look": return t("头像标志物");
    case "avatar-cast": return t("头像构思");
  }
}
