// 主动联系：设置默认值、钟点格式，以及「哪些单次定时是助手自己设的跟进」这一条判断。
// 前后端共用：设置页写值、服务端判断要不要推迟、定时列表标「跟进」。
import type { GeneralSettings, ProactiveSettings } from "./types.ts";

export const DEFAULT_PROACTIVE: ProactiveSettings = {
  enabled: true,
  times: ["09:00"],
  quietStart: "22:00",
  quietEnd: "08:00",
};

/** 旧设置没有 proactive 时补上默认值；有的话只补缺的项。 */
export function proactiveSettings(general: Pick<GeneralSettings, "proactive">): ProactiveSettings {
  const saved = general.proactive;
  if (!saved) return { ...DEFAULT_PROACTIVE, times: [...DEFAULT_PROACTIVE.times] };
  return {
    enabled: typeof saved.enabled === "boolean" ? saved.enabled : DEFAULT_PROACTIVE.enabled,
    times: Array.isArray(saved.times) ? saved.times : [...DEFAULT_PROACTIVE.times],
    quietStart: saved.quietStart || DEFAULT_PROACTIVE.quietStart,
    quietEnd: saved.quietEnd || DEFAULT_PROACTIVE.quietEnd,
  };
}

/** "HH:MM"（00:00–23:59）。 */
export function isClockTime(value: unknown): value is string {
  return typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

/** 钟点换成分钟数，方便比较先后。 */
export function clockMinutes(value: string): number {
  const [hour, minute] = value.split(":").map(Number);
  return (hour ?? 0) * 60 + (minute ?? 0);
}

/**
 * 助手自己设的跟进：只运行一次、内容由助手写（instructionBy 是某个助手）的定时。
 * 用户自己在界面上建的定时 instructionBy 是 "user"，不算跟进，不跟着安静时段推迟。
 */
export function isFollowUpRoutine(routine: { once?: boolean; instructionBy?: string }): boolean {
  return Boolean(routine.once) && Boolean(routine.instructionBy) && routine.instructionBy !== "user";
}
