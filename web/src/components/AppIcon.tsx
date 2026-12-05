// 应用的图标（票 359）：设过的图片、设过的 emoji、应用自带的图标，都没有时是应用名首字。
// 大小由调用处给：图片填满圆角方块；首字的底色是负责这个应用的助手的代表色，字按对比度用白色或深色。
import { contrastRatio } from "../../../shared/avatar-series.ts";
import type { AppSummary } from "../../../shared/types.ts";

/** 没有图标信息时的底色：和认不出颜色的头像一样用灰蓝。 */
const FALLBACK_BG = "#6f8fb3";
const INK_LIGHT = "#ffffff";
const INK_DARK = "#1d1d1f";

/** 底色上写字用白色还是深色：哪个对比度高用哪个（WCAG 对比度，和画头像用同一套算法）。 */
export function iconInk(hex: string): string {
  const color = hex.trim();
  if (!/^#[0-9a-f]{6}$/i.test(color)) return INK_LIGHT;
  return contrastRatio(color, INK_LIGHT) >= contrastRatio(color, INK_DARK) ? INK_LIGHT : INK_DARK;
}

/** 应用名的第一个字（和服务端 appIconLetter 一样）：英文首字母大写，emoji 整颗取。 */
function firstLetter(name: string): string {
  const first = [...name.trim()][0] ?? "?";
  return /^[a-z]$/.test(first) ? first.toUpperCase() : first;
}

/** 一个应用的图标方块；size 是边长，默认和列表里的一样大（36）。 */
export function AppIcon({ app, size = 36, className = "" }: { app: AppSummary; size?: number; className?: string }) {
  const icon = app.icon;
  const style = { "--app-icon-size": `${size}px` } as React.CSSProperties;
  const classes = `app-icon${className ? ` ${className}` : ""}`;
  if (icon?.kind === "image") {
    return <span className={`${classes} has-img`} style={style}><img src={icon.url} alt="" loading="lazy" draggable={false} /></span>;
  }
  if (icon?.kind === "emoji") {
    return <span className={`${classes} has-emoji`} style={style} aria-hidden="true">{icon.text}</span>;
  }
  const letter = icon?.kind === "letter" ? icon.text : firstLetter(app.name);
  const bg = icon?.kind === "letter" ? icon.color : FALLBACK_BG;
  return <span className={`${classes} has-letter`} style={{ ...style, background: bg, color: iconInk(bg) }} aria-hidden="true">{letter}</span>;
}
