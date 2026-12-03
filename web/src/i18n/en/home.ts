import type { TranslationEntry } from "../../../../shared/i18n-en.ts";
/** English translations for the desktop home: greeting summary and the blocks under the box. */
export const homeEn: Record<string, TranslationEntry> = {
  "{n} 件等你确认": { one: "{n} waiting for your answer", other: "{n} waiting for your answer" },
  "{n} 件进行中": { one: "{n} job in progress", other: "{n} jobs in progress" },
  "正在做": "In progress",
  "去回答": "Answer",
  "还有 {n} 条": { one: "{n} more", other: "{n} more" },
  "可以这样跟我说": "You can say things like",
  "让{name}帮我看看{duty}的事": "Ask {name} to look at {duty}",
  "打开任务": "Open the job",
  "没有写结果": "No result was written",
};
