// 应用图标的预设（票 359）：一个应用挑一个名字，名字对应一幅线条画，画在带颜色的圆角方块上。
// 画法和 web/src/icons.tsx 同一套：24×24 的 viewBox，1.7 的线宽，圆头圆角；线条用白色，底色从这里的一组里挑。
// 前后端共用：服务端只认名字和底色（记进 apps.json、算 AppSummary.icon），界面拿 paths 画。
// 名字是英文短词，挑的时候看用途，不绑定某个用户的具体东西。

/** 预设的底色：和助手头像、界面强调色同一族，压深一点让白色线条看得清（和白色的对比度都在 3 以上）。 */
export const APP_ICON_TINTS = {
  orange: { label: "橙", hex: "#dd6721" },
  red: { label: "红", hex: "#d9563f" },
  pink: { label: "粉", hex: "#d0537a" },
  purple: { label: "紫", hex: "#7a63d8" },
  blue: { label: "蓝", hex: "#3b7fd0" },
  slate: { label: "灰蓝", hex: "#5f7f9e" },
  teal: { label: "青", hex: "#15938d" },
  green: { label: "绿", hex: "#2e9c5b" },
} as const;

export type AppIconTint = keyof typeof APP_ICON_TINTS;

export const APP_ICON_TINT_IDS = Object.keys(APP_ICON_TINTS) as AppIconTint[];

export function isAppIconTint(value: unknown): value is AppIconTint {
  return typeof value === "string" && Object.hasOwn(APP_ICON_TINTS, value);
}

/** 预设图标：label 是界面上列出来时写的中文，paths 是 24×24 里的线条。 */
export const APP_ICON_PRESETS = {
  app: {
    label: "应用",
    paths: '<rect x="4" y="4" width="6.5" height="6.5" rx="1.8"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.8"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.8"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.8"/>',
  },
  money: {
    label: "记账/钱",
    paths: '<rect x="2.5" y="6" width="19" height="12" rx="2.5"/><circle cx="12" cy="12" r="2.6"/><path d="M6 9.6v4.8M18 9.6v4.8"/>',
  },
  checklist: {
    label: "清单/打卡",
    paths: '<path d="M10.5 6.5h9.5M10.5 12h9.5M10.5 17.5h9.5"/><path d="m3.5 6.2 1.3 1.3 2.4-2.6"/><path d="m3.5 11.7 1.3 1.3 2.4-2.6"/><circle cx="5.2" cy="17.5" r="1.3"/>',
  },
  calendar: {
    label: "日历/日程",
    paths: '<rect x="3.5" y="5" width="17" height="15" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4"/><path d="M8 13.8h.01M12 13.8h.01M16 13.8h.01M8 17.2h.01M12 17.2h.01"/>',
  },
  chart: {
    label: "图表/统计",
    paths: '<path d="M4.5 19.5V4.5"/><path d="M4.5 19.5h15"/><path d="m7.5 15.5 4-4.5 3.2 2.8 4.3-6"/>',
  },
  inventory: {
    label: "库存/箱子",
    paths: '<path d="M12 3.5 20 7.5v9L12 20.5 4 16.5v-9z"/><path d="m4 7.5 8 4 8-4M12 11.5v9"/>',
  },
  orders: {
    label: "订单/购物",
    paths: '<path d="M5.5 8h13l-1 12h-11z"/><path d="M9 8V6.2a3 3 0 0 1 6 0V8"/>',
  },
  map: {
    label: "地图/出行",
    paths: '<path d="m3.5 6.5 5.5-2 6 2 5.5-2v13l-5.5 2-6-2-5.5 2z"/><path d="M9 4.5v13M15 6.5v13"/>',
  },
  photos: {
    label: "照片/相册",
    paths: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="10" r="1.6"/><path d="m20.5 16-4.5-4.5L7 19.5"/>',
  },
  doc: {
    label: "文档/笔记",
    paths: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/>',
  },
  reading: {
    label: "阅读/订阅",
    paths: '<path d="M3 5.5A1.5 1.5 0 0 1 4.5 4H8a4 4 0 0 1 4 4v12a3 3 0 0 0-3-3H4.5A1.5 1.5 0 0 1 3 15.5Z"/><path d="M21 5.5A1.5 1.5 0 0 0 19.5 4H16a4 4 0 0 0-4 4v12a3 3 0 0 1 3-3h4.5a1.5 1.5 0 0 0 1.5-1.5Z"/>',
  },
  monitor: {
    label: "监控/状态",
    paths: '<rect x="3" y="4" width="18" height="12.5" rx="2.5"/><path d="M7 10.5h2l1.5-3 2.5 6 1.5-3h2.5"/><path d="M12 16.5V20M8.5 20h7"/>',
  },
  server: {
    label: "服务器/机器",
    paths: '<rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><path d="M7 7h.01M7 17h.01"/>',
  },
  download: {
    label: "下载",
    paths: '<path d="M12 4v11M7.5 11.5 12 16l4.5-4.5"/><path d="M5 20h14"/>',
  },
  music: {
    label: "音乐",
    paths: '<path d="M9 18V6l10-2v10"/><circle cx="6.4" cy="18" r="2.6"/><circle cx="16.4" cy="14" r="2.6"/>',
  },
  video: {
    label: "视频",
    paths: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="m10.3 9.4 4.7 2.6-4.7 2.6z"/>',
  },
  chat: {
    label: "聊天/消息",
    paths: '<path d="M20 11.5c0 4.1-3.6 7.5-8 7.5-1.2 0-2.3-.2-3.3-.6L4.5 20l1.2-3.6A7.1 7.1 0 0 1 4 11.5C4 7.4 7.6 4 12 4s8 3.4 8 7.5z"/>',
  },
  form: {
    label: "表单",
    paths: '<rect x="4" y="3.5" width="16" height="17" rx="2.5"/><path d="m7.2 8.4 1.1 1.1 2-2.2"/><path d="M12.8 8.5h4M7.5 13.5h9.3M7.5 17h5.3"/>',
  },
  tools: {
    label: "工具",
    paths: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  },
  home: {
    label: "家",
    paths: '<path d="m3.5 11 8.5-7 8.5 7"/><path d="M6 9.5V19a1 1 0 0 0 1 1h3.5v-5h3v5H17a1 1 0 0 0 1-1V9.5"/>',
  },
  health: {
    label: "健康",
    paths: '<path d="M12 20.5S3.5 15.6 3.5 9.8A4.6 4.6 0 0 1 12 7.1a4.6 4.6 0 0 1 8.5 2.7c0 5.8-8.5 10.7-8.5 10.7Z"/>',
  },
  study: {
    label: "学习",
    paths: '<path d="M2.5 9.5 12 5l9.5 4.5L12 14z"/><path d="M6.5 11.3v5.2c0 1.4 2.5 2.5 5.5 2.5s5.5-1.1 5.5-2.5v-5.2"/><path d="M21.5 9.5v5"/>',
  },
  weather: {
    label: "天气",
    paths: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.2 5.2l1.4 1.4M17.4 17.4l1.4 1.4M18.8 5.2l-1.4 1.4M6.6 17.4l-1.4 1.4"/>',
  },
  clock: {
    label: "时钟/提醒",
    paths: '<circle cx="12" cy="12" r="9"/><path d="M12 7.2V12l3.2 2"/>',
  },
  code: {
    label: "代码",
    paths: '<path d="m8 8-4 4 4 4M16 8l4 4-4 4M14 5l-4 14"/>',
  },
  game: {
    label: "游戏",
    paths: '<path d="M7.8 8.5h8.4a4.8 4.8 0 0 1 4.7 5.8l-.7 3a2.4 2.4 0 0 1-4.3.9L14.6 16H9.4l-1.3 2.2a2.4 2.4 0 0 1-4.3-.9l-.7-3A4.8 4.8 0 0 1 7.8 8.5z"/><path d="M8.2 11.4v3M6.7 12.9h3M15.3 11.9h.01M17 13.6h.01"/>',
  },
  links: {
    label: "链接/导航页",
    paths: '<path d="M10.5 13.5a4 4 0 0 0 5.6 0l2.4-2.4A4 4 0 0 0 12.9 5.5L11.6 6.8"/><path d="M13.5 10.5a4 4 0 0 0-5.6 0L5.5 12.9a4 4 0 0 0 5.6 5.6l1.3-1.3"/>',
  },
  mail: {
    label: "邮件",
    paths: '<path d="M3 6.5A2.5 2.5 0 0 1 5.5 4h13A2.5 2.5 0 0 1 21 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z"/><path d="m4 6 8 6 8-6"/>',
  },
  people: {
    label: "联系/人员",
    paths: '<circle cx="9" cy="9" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 5.6a3.5 3.5 0 0 1 0 6.8M17.5 14.2A6.5 6.5 0 0 1 21.5 20"/>',
  },
  palette: {
    label: "画图/设计",
    paths: '<path d="M12 3.5a8.5 8.5 0 0 0 0 17c1.2 0 2-.9 2-2 0-.6-.2-1-.5-1.4-.3-.4-.5-.8-.5-1.3 0-1.1.9-2 2-2h1.7a4 4 0 0 0 3.8-3.8c0-3.9-3.8-6.5-8.5-6.5Z"/><path d="M7.5 11h.01M9.5 7.5h.01M14 7h.01M17 9.5h.01"/>',
  },
} as const;

export type AppIconPresetName = keyof typeof APP_ICON_PRESETS;

export const APP_ICON_PRESET_NAMES = Object.keys(APP_ICON_PRESETS) as AppIconPresetName[];

/** 没设过图标、应用自己也没有图标时的预设。 */
export const DEFAULT_APP_ICON = "app" satisfies AppIconPresetName;

export function isAppIconPreset(value: unknown): value is AppIconPresetName {
  return typeof value === "string" && Object.hasOwn(APP_ICON_PRESETS, value);
}

/**
 * 没指定底色时按应用 id 挑一个：同一个应用每次都是同一个颜色，一排应用看下来颜色是散开的。
 * 只对 id 做哈希，不掺时间，重装（删掉重建）之后可能换一个颜色，这不影响用。
 */
export function appIconTint(seed: string): AppIconTint {
  let hash = 0;
  for (const char of seed) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) % 1_000_003;
  return APP_ICON_TINT_IDS[hash % APP_ICON_TINT_IDS.length]!;
}
