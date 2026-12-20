// 主动联系：设置默认值、钟点格式，以及「哪些单次定时是助手自己设的跟进」这一条判断。
// 前后端共用：设置页写值、服务端判断要不要推迟、定时列表标「跟进」。
import type { GeneralSettings, ProactiveSettings } from "./types.ts";

/** 多久看一眼，可选值（分钟）。 */
export const PROACTIVE_INTERVALS = [30, 60, 120, 240];

/** 每天最多主动找用户几次：0 表示不限。 */
export const PROACTIVE_DAILY_LIMITS = [1, 2, 3, 5, 0];

export const PROACTIVE_ACTION_LIMITS = [0, 1, 2, 4];

export const DEFAULT_PROACTIVE: ProactiveSettings = {
  enabled: true,
  intervalMinutes: 60,
  dailyLimit: 3,
  actionLimit: 2,
  quietStart: "22:00",
  quietEnd: "08:00",
};

/** 旧设置没有 proactive 时补上默认值；有的话只补缺的项，认不出的值退回默认。 */
export function proactiveSettings(general: Pick<GeneralSettings, "proactive">): ProactiveSettings {
  const saved = general.proactive as Partial<ProactiveSettings> | undefined;
  if (!saved) return { ...DEFAULT_PROACTIVE };
  return {
    enabled: typeof saved.enabled === "boolean" ? saved.enabled : DEFAULT_PROACTIVE.enabled,
    intervalMinutes: isProactiveInterval(saved.intervalMinutes) ? saved.intervalMinutes : DEFAULT_PROACTIVE.intervalMinutes,
    dailyLimit: isProactiveDailyLimit(saved.dailyLimit) ? saved.dailyLimit : DEFAULT_PROACTIVE.dailyLimit,
    actionLimit: typeof saved.actionLimit === "number" && PROACTIVE_ACTION_LIMITS.includes(saved.actionLimit) ? saved.actionLimit : DEFAULT_PROACTIVE.actionLimit,
    quietStart: saved.quietStart || DEFAULT_PROACTIVE.quietStart,
    quietEnd: saved.quietEnd || DEFAULT_PROACTIVE.quietEnd,
  };
}

/** "HH:MM"（00:00–23:59）。 */
export function isClockTime(value: unknown): value is string {
  return typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

/** 调度用的间隔只认这四个值。 */
export function isProactiveInterval(value: unknown): value is number {
  return typeof value === "number" && PROACTIVE_INTERVALS.includes(value);
}

/** 每天上限只认这几个值，0 是不限。 */
export function isProactiveDailyLimit(value: unknown): value is number {
  return typeof value === "number" && PROACTIVE_DAILY_LIMITS.includes(value);
}

/**
 * 助手自己设的跟进：只运行一次、内容由助手写（instructionBy 是某个助手）的定时。
 * 用户自己在界面上建的定时 instructionBy 是 "user"，不算跟进，不跟着安静时段推迟。
 */
export function isFollowUpRoutine(routine: { once?: boolean; instructionBy?: string }): boolean {
  return Boolean(routine.once) && Boolean(routine.instructionBy) && routine.instructionBy !== "user";
}
