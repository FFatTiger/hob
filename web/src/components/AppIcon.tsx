// 应用的图标（票 359）：设过的预设、设过的或应用自带的图片，都没有时是通用的「应用」预设。
// 大小由调用处给：图片填满圆角方块；预设是白色线条画在带颜色的方块上，线宽和圆角跟 icons.tsx 一致。
import { APP_ICON_PRESETS, APP_ICON_TINTS, DEFAULT_APP_ICON, appIconTint, isAppIconPreset, isAppIconTint } from "../../../shared/app-icons.ts";
import type { AppIconPresetName, AppIconTint } from "../../../shared/app-icons.ts";
import type { AppSummary } from "../../../shared/types.ts";
import { appUrl } from "../base-url.ts";

/** 一个预设图标方块；名字或底色认不出来时退回通用的「应用」和按它挑的颜色。 */
export function PresetAppIcon({ name, color, size = 36, className = "" }: { name: AppIconPresetName; color: AppIconTint; size?: number; className?: string }) {
  const preset = isAppIconPreset(name) ? name : DEFAULT_APP_ICON;
  const tint = isAppIconTint(color) ? color : appIconTint(preset);
  const style = { "--app-icon-size": `${size}px`, background: APP_ICON_TINTS[tint].hex } as React.CSSProperties;
  return (
    <span className={`app-icon has-preset${className ? ` ${className}` : ""}`} style={style} aria-hidden="true">
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.7}
        strokeLinecap="round"
        strokeLinejoin="round"
        dangerouslySetInnerHTML={{ __html: APP_ICON_PRESETS[preset].paths }}
      />
    </span>
  );
}

/** 一个应用的图标方块；size 是边长，默认和列表里的一样大（36）。 */
export function AppIcon({ app, size = 36, className = "" }: { app: AppSummary; size?: number; className?: string }) {
  const icon = app.icon;
  if (icon?.kind === "image") {
    const style = { "--app-icon-size": `${size}px` } as React.CSSProperties;
    return (
      <span className={`app-icon has-img${className ? ` ${className}` : ""}`} style={style}>
        <img src={appUrl(icon.url)} alt="" loading="lazy" draggable={false} />
      </span>
    );
  }
  return <PresetAppIcon name={icon?.name ?? DEFAULT_APP_ICON} color={icon?.color ?? appIconTint(app.id)} size={size} className={className} />;
}
