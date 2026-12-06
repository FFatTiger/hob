// 首页动态：设置默认值、每天条数的可选值，以及旧设置缺字段时的补法。
// 前后端共用：设置页写值、服务端判断今天还能发几条。
import type { FeedSettings, GeneralSettings } from "./types.ts";

/** 每天最多发几条。 */
export const FEED_DAILY_LIMITS = [3, 5, 10];

/** 巡查每天最多搜几次（所有助手合计）。搜索服务商大多按次收费，30 次一个月约 900 次，在常见的免费额度以内。 */
export const FEED_SEARCH_BUDGETS = [10, 30, 60, 120];

export const DEFAULT_FEED: FeedSettings = {
  enabled: true,
  dailyLimit: 5,
  searchBudget: 30,
};

/** 旧设置没有 feed 时补上默认值；有的话只补缺的项，认不出的值退回默认。 */
export function feedSettings(general: Pick<GeneralSettings, "feed">): FeedSettings {
  const saved = general.feed as Partial<FeedSettings> | undefined;
  if (!saved) return { ...DEFAULT_FEED };
  return {
    enabled: typeof saved.enabled === "boolean" ? saved.enabled : DEFAULT_FEED.enabled,
    dailyLimit: isFeedDailyLimit(saved.dailyLimit) ? saved.dailyLimit : DEFAULT_FEED.dailyLimit,
    searchBudget: isFeedSearchBudget(saved.searchBudget) ? saved.searchBudget : DEFAULT_FEED.searchBudget,
  };
}

/** 每天条数只认这几个值。 */
export function isFeedDailyLimit(value: unknown): value is number {
  return typeof value === "number" && FEED_DAILY_LIMITS.includes(value);
}

/** 搜索预算只认这几个值。 */
export function isFeedSearchBudget(value: unknown): value is number {
  return typeof value === "number" && FEED_SEARCH_BUDGETS.includes(value);
}
