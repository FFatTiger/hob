// 电脑上三栏（左栏、对话、右栏）放不下时谁让位：照分栏界面通行的做法，右栏是用户刚打开、正在看的东西，
// 对话要留够读得舒服的宽度，左栏先让出来；空间回来了（右栏收窄或关掉、窗口拉宽）左栏自己回来。
// 这里只算「挤不挤」，收不收、用户自己的偏好在 store 的 sideHiddenOf 里合起来。
import { SIDE_WIDTH_DEFAULT, SIDE_WIDTH_MAX, SIDE_WIDTH_MIN } from "./sidebar-resize.ts";

/** 左边图标栏的宽度（styles.css 的 .rail）。 */
const RAIL_WIDTH = 72;
/**
 * 对话区读得舒服的最窄宽度：比这窄就让出左栏。
 * 和 styles.css 里给对话留的 420px 不是一回事：那是用户硬要三栏都开着时挤到底的下限。
 */
export const CHAT_COMFORT_WIDTH = 520;

/** 右栏现在是哪一种：关着、普通、「正在做」展开、任务和文件这类宽页、云桌面、整页预览。 */
export type PanelMode = "off" | "normal" | "wide" | "page" | "focus" | "full";

/** 右栏想要多宽（照 styles.css 里 .panelwrap 各种宽度在左栏不占地方时的取值）。 */
export function panelWantedWidth(mode: PanelMode, viewportWidth: number, viewportHeight: number, deskWidth?: number): number {
  switch (mode) {
    case "off":
    case "full": // 整页预览把对话区藏起来了，三栏的事不存在，左栏照用户的意思
      return 0;
    case "normal":
      return viewportWidth <= 1040 ? Math.min(360, Math.max(280, viewportWidth * 0.34)) : 360;
    case "wide":
      return Math.min(640, viewportWidth * 0.48);
    case "page":
      return 640;
    case "focus":
      return Math.max(360, Math.min(deskWidth ?? 720, (viewportHeight - 110) * 1.6 + 32));
  }
}

/** 左栏、对话、右栏照各自想要的宽度摆不下：对话会窄过 CHAT_COMFORT_WIDTH。 */
export function sideCrowded(input: { viewportWidth: number; viewportHeight: number; sideWidth?: number; panel: PanelMode; deskWidth?: number }): boolean {
  if (input.panel === "off" || input.panel === "full") return false;
  const side = Math.min(SIDE_WIDTH_MAX, Math.max(SIDE_WIDTH_MIN, input.sideWidth ?? SIDE_WIDTH_DEFAULT));
  const panel = panelWantedWidth(input.panel, input.viewportWidth, input.viewportHeight, input.deskWidth);
  return input.viewportWidth - RAIL_WIDTH - side - panel < CHAT_COMFORT_WIDTH;
}

/** 左栏现在藏没藏：用户自己收起的，或者三栏摆不下、用户也没硬要开着的。界面上的展开按钮、快捷键、命令面板都看这个。 */
export function sideHiddenOf(s: { sideCollapsed: boolean; sideCrowded: boolean; sideOverride: boolean }): boolean {
  return s.sideCollapsed || (s.sideCrowded && !s.sideOverride);
}
