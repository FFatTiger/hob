// 页面的时间写法：列表和卡片上都是「2 小时前更新」「每天 08:00 更新」。
import { t } from "../../shared/i18n.ts";
import type { PageSchedule } from "../../shared/types.ts";

function weekdayLabel(day: number | undefined): string {
  switch (day) {
    case 0: return t("周日");
    case 2: return t("周二");
    case 3: return t("周三");
    case 4: return t("周四");
    case 5: return t("周五");
    case 6: return t("周六");
    default: return t("周一");
  }
}

/** 更新频率的写法：每小时 / 每天 08:00 / 每周一 08:00。 */
export function scheduleText(schedule: PageSchedule): string {
  if (schedule.every === "hourly") return t("每小时");
  const time = schedule.at || "08:00";
  if (schedule.every === "weekly") return t("每{day} {time}", { day: weekdayLabel(schedule.weekday), time });
  return t("每天 {time}", { time });
}

/** 「2 小时前更新」：刚做完的是「刚刚更新」，超过一天按天算。 */
export function updatedText(iso: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - new Date(iso).getTime()) / 60000));
  if (minutes < 1) return t("刚刚更新");
  if (minutes < 60) return t("{when}前更新", { when: t("{n} 分钟", { n: minutes }) });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("{when}前更新", { when: t("{n} 小时", { n: hours }) });
  return t("{when}前更新", { when: t("{n} 天", { n: Math.floor(hours / 24) }) });
}

/** 卡片上的一行：「每天 08:00 更新」。 */
export function scheduleUpdateText(schedule: PageSchedule): string {
  return t("{when} 更新", { when: scheduleText(schedule) });
}
