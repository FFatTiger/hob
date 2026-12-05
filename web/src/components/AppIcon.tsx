// 应用的图标（票 359）：设过的图片、设过的 emoji、应用自带的图标，都没有时是应用名首字。
// 大小由调用处给：图片填满圆角方块；首字的底色是负责这个应用的助手的代表色，字按底色明暗用白色或深色。
import type { AppSummary } from "../../../shared/types.ts";

/** 没有图标信息时的底色：和认不出颜色的头像一样用灰蓝。 */
const FALLBACK_BG = "#6f8fb3";

/** 底色上写字用白色还是深色：按 sRGB 的相对亮度算（黄、粉这些浅色底上用深色字才看得清）。 */
export function iconInk(hex: string): string {
  const value = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!value) return "#fff";
  const [r, g, b] = [0, 2, 4].map((at) => {
    const channel = parseInt(value[1]!.slice(at, at + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.45 ? "#1d1d1f" : "#fff";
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
  const letter = icon?.kind === "letter" ? icon.text : [...app.name.trim()][0] ?? "?";
  const bg = icon?.kind === "letter" ? icon.color : FALLBACK_BG;
  return <span className={`${classes} has-letter`} style={{ ...style, background: bg, color: iconInk(bg) }} aria-hidden="true">{letter}</span>;
}
