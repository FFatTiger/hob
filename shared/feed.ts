// 动态的设置：一个开关和每天最多发几条。开关只管生成，用户看的时候不推送。
import type { FeedSettings, GeneralSettings } from "./types.ts";

/** 每天最多几条只认这三个值，默认 5。 */
export const FEED_DAILY_LIMITS = [3, 5, 10];

export const DEFAULT_FEED: FeedSettings = { enabled: true, dailyLimit: 5 };

export function isFeedDailyLimit(value: unknown): value is number {
  return typeof value === "number" && FEED_DAILY_LIMITS.includes(value);
}

/** 旧设置没有这一节时按默认值，坏的字段各自退回默认。 */
export function feedSettings(general: Pick<GeneralSettings, "feed">): FeedSettings {
  const saved = general.feed as Partial<FeedSettings> | undefined;
  return {
    enabled: typeof saved?.enabled === "boolean" ? saved.enabled : DEFAULT_FEED.enabled,
    dailyLimit: isFeedDailyLimit(saved?.dailyLimit) ? saved.dailyLimit : DEFAULT_FEED.dailyLimit,
  };
}
