// 首页动态：设置默认值、每天条数的可选值，以及旧设置缺字段时的补法。
// 前后端共用：设置页写值、服务端判断今天还能发几条。
import type { FeedSettings, GeneralSettings } from "./types.ts";

/** 每天最多发几条。 */
export const FEED_DAILY_LIMITS = [3, 5, 10];

export const DEFAULT_FEED: FeedSettings = {
  enabled: true,
  dailyLimit: 5,
};

/** 旧设置没有 feed 时补上默认值；有的话只补缺的项，认不出的值退回默认。 */
export function feedSettings(general: Pick<GeneralSettings, "feed">): FeedSettings {
  const saved = general.feed as Partial<FeedSettings> | undefined;
  if (!saved) return { ...DEFAULT_FEED };
  return {
    enabled: typeof saved.enabled === "boolean" ? saved.enabled : DEFAULT_FEED.enabled,
    dailyLimit: isFeedDailyLimit(saved.dailyLimit) ? saved.dailyLimit : DEFAULT_FEED.dailyLimit,
  };
}

/** 每天条数只认这几个值。 */
export function isFeedDailyLimit(value: unknown): value is number {
  return typeof value === "number" && FEED_DAILY_LIMITS.includes(value);
}
