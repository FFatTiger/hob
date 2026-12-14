export interface CardMessages {
  empty: string;
  on: string;
  off: string;
  minCharsHint: string;
  choose: string;
  untitled: string;
  showPassword: string;
  processing: string;
  generate: string;
  multipleAllowed: string;
  dateMonthDayWeekday: string;
  required: string;
  minLength: string;
  maxLength: string;
  minValue: string;
  maxValue: string;
  selectDate: string;
  submitted: string;
  ended: string;
  writingCard: string;
  selectedCount: string;
  errorsSummary: string;
  total: string;
  trendChart: string;
  barChart: string;
  other: string;
  otherItems: string;
  retry: string;
  done: string;
  cancel: string;
  submit: string;
  customOption: string;
  customPlaceholder: string;
  invalidLink: string;
  invalidLinkTitle: string;
}

/** Default English UI strings for simple-intelligent-ui/react. */
export const DEFAULT_CARD_MESSAGES: CardMessages = {
  empty: "(not filled)",
  on: "On",
  off: "Off",
  minCharsHint: "At least {count} characters",
  choose: "Choose",
  untitled: "Untitled card",
  showPassword: "Show password",
  processing: "Processing…",
  generate: "Generate",
  multipleAllowed: "Multiple allowed",
  dateMonthDayWeekday: "{weekday}, {month} {day}",
  required: "This field is required",
  minLength: "At least {count} characters",
  maxLength: "At most {count} characters",
  minValue: "Cannot be less than {value}",
  maxValue: "Cannot be greater than {value}",
  selectDate: "Select date",
  submitted: "Submitted",
  ended: "Ended",
  writingCard: "Writing card…",
  selectedCount: "{count} selected",
  errorsSummary: "{count} field(s) need attention",
  total: "Total",
  trendChart: "Trend chart",
  barChart: "Bar chart",
  other: "Other",
  otherItems: "{count} others",
  retry: "Retry",
  done: "Done",
  cancel: "Cancel",
  submit: "Submit",
  customOption: "Write your own",
  customPlaceholder: "Write your answer to this question",
  invalidLink: "Invalid link",
  invalidLinkTitle: "Invalid link: {url}",
};

/** Built-in Simplified Chinese UI strings matching DEFAULT_CARD_MESSAGES. */
export const ZH_CARD_MESSAGES: CardMessages = {
  empty: "（没填）",
  on: "开",
  off: "关",
  minCharsHint: "至少 {count} 位",
  choose: "请选择",
  untitled: "未命名卡片",
  showPassword: "显示密码",
  processing: "处理中…",
  generate: "生成",
  multipleAllowed: "可多选",
  dateMonthDayWeekday: "{month} 月 {day} 日 {weekday}",
  required: "这是必填项",
  minLength: "至少 {count} 个字",
  maxLength: "最多 {count} 个字",
  minValue: "不能小于 {value}",
  maxValue: "不能大于 {value}",
  selectDate: "选择日期",
  submitted: "已提交",
  ended: "已结束",
  writingCard: "正在写卡片…",
  selectedCount: "已选 {count} 项",
  errorsSummary: "有 {count} 项需要检查",
  total: "总计",
  trendChart: "趋势图",
  barChart: "条形图",
  other: "其他",
  otherItems: "其余 {count} 项",
  retry: "重试",
  done: "完成",
  cancel: "取消",
  submit: "提交",
  customOption: "自己写",
  customPlaceholder: "自己写这个问题的答案",
  invalidLink: "链接无效",
  invalidLinkTitle: "链接无效：{url}",
};

export type CardMessageKey = keyof CardMessages;
export type CardTranslator = (key: string, params?: Record<string, string | number>) => string;

function interpolate(template: string, params?: Record<string, string | number>): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (_, k: string) => (k in params ? String(params[k]) : `{${k}}`));
}

export function createMessageLookup(
  messages?: Partial<CardMessages>,
  t?: CardTranslator,
): (key: CardMessageKey, params?: Record<string, string | number>) => string {
  const merged = messages ? { ...DEFAULT_CARD_MESSAGES, ...messages } : DEFAULT_CARD_MESSAGES;
  return (key, params) => {
    if (messages && Object.prototype.hasOwnProperty.call(messages, key) && messages[key] !== undefined) {
      return interpolate(messages[key]!, params);
    }
    if (t) return t(ZH_CARD_MESSAGES[key], params);
    return interpolate(merged[key], params);
  };
}
