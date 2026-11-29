// 收进自带系列的、用「沿用动物」设计出来的系列（手绘动画风、水彩绘本风、羊毛毡风……）。
// 由 scripts/import-builtin-series.mjs 维护：每收一套加一行 import 和一项，不要手改；要换一套就删掉它那一项再重跑脚本。
// 像素系列的角色网格在同目录的 avatar-<系列 id>-pixel.ts；插画系列的图在 web/public/avatars/<系列 id>/。
import type { AvatarSeries } from "./avatar-series.ts";
// @@imports

export const EXTRA_BUILTIN_SERIES: readonly AvatarSeries[] = [
  // @@series
];
