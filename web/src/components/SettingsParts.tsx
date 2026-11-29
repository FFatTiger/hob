// 设置页的公共外壳：页头、分组、几选一的分段控件。设置里的各分栏共用，尺寸和间距照 docs/design/v2。
import type { CSSProperties, ReactNode } from "react";
import { t } from "../../../shared/i18n.ts";
import type { UpdateCheck } from "../../../shared/types.ts";
import { Icon, type IconName } from "../icons.tsx";
import { PALETTE_SWATCHES, type Palette } from "../palette.ts";
import type { AssistantSummary, AvatarSeriesError } from "../../../shared/types.ts";
import { avatarName, resolveSeriesPicks, type AvatarSeries } from "../../../shared/avatar-series.ts";
import { Avatar } from "../sprites.tsx";
import { closeSub } from "../store.ts";

/** 有新版本时返回最新版本号，其余情况（最新、失败、未查）返回 null。 */
export function availableVersion(update: UpdateCheck | null | undefined): string | null {
  return update?.status === "available" ? update.latest : null;
}

/** 侧栏「设置」「插件」、设置导航「关于」及已安装插件列表上的新版本小圆点：和列表里「有新消息」的点一个画法。 */
export function UpdateDot({ version, label }: { version?: string; label?: string }) {
  const text = label ?? t("有新版本 {version}", { version: version ?? "" });
  return <span className="update-dot" title={text} role="img" aria-label={text} />;
}

export function PageHead({ title, desc }: { title: string; desc: ReactNode }) {
  return (
    <div className="setintro">
      <div className="h">{title}</div>
      <div className="d">{desc}</div>
    </div>
  );
}

/** 几选一：分段控件（一条底槽里几段，选中的那段抬起来）。 */
export function Seg<K extends string>({
  items,
  value,
  onChange,
  disabled,
}: {
  items: { key: K; label: string }[];
  value: K;
  onChange: (key: K) => void;
  disabled?: boolean;
}) {
  return (
    <div className="seg" role="radiogroup" style={{ "--seg-count": items.length, "--seg-index": Math.max(0, items.findIndex((item) => item.key === value)) } as CSSProperties}>
      {items.map((item) => (
        <button
          key={item.key}
          role="radio"
          aria-checked={value === item.key}
          className={value === item.key ? "on" : undefined}
          onClick={() => onChange(item.key)}
          disabled={disabled}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

/**
 * 配色：一排色卡，每张画两颗色点（浅色、深色各自的强调色）+ 名字。
 * 当前深浅模式下对应的那颗画得大一点，选中的那张描边，点一下立刻换（只改本机浏览器）。
 */
export function PalettePicker({
  items,
  value,
  dark,
  onChange,
  disabled,
}: {
  items: { key: Palette; label: string }[];
  value: Palette;
  dark: boolean;
  onChange: (key: Palette) => void;
  disabled?: boolean;
}) {
  return (
    <div className="palettes" role="radiogroup">
      {items.map((item) => {
        const swatch = PALETTE_SWATCHES.find((entry) => entry.id === item.key);
        const on = item.key === value;
        return (
          <button
            key={item.key}
            role="radio"
            aria-checked={on}
            className={on ? "palette on" : "palette"}
            onClick={() => onChange(item.key)}
            disabled={disabled}
          >
            <span className="palette-dots">
              <i className={dark ? undefined : "lead"} style={{ background: swatch?.light }} />
              <i className={dark ? "lead" : undefined} style={{ background: swatch?.dark }} />
            </span>
            <span className="palette-name">{item.label}</span>
          </button>
        );
      })}
    </div>
  );
}

/** 键值卡片里的外链行：整行可点，右端带外链箭头。 */
export function LinkRow({ icon, label, value, href }: { icon?: IconName; label: string; value: string; href: string }) {
  return (
    <a className="kvrow linkrow" href={href} target="_blank" rel="noreferrer">
      <span className="k kicon">
        {icon ? <Icon name={icon} size={14} /> : null}
        {label}
      </span>
      <span className="v">
        <span className="link">{value}</span>
        <Icon name="out" size={13} />
      </span>
    </a>
  );
}

/** 分栏里子页顶上的返回：桌面显示，手机由标题栏的返回按钮负责（.setpage.narrow 里隐藏）。 */
export function SubBack({ label }: { label?: string }) {
  const title = label ?? t("模型");
  return (
    <button className="subback" onClick={closeSub}>
      <Icon name="left" size={15} />
      {title}
    </button>
  );
}

/** 画廊里摆哪几位：主助手在前，其余按现有顺序取五个（先取没收起的）。 */
function galleryFaces(assistants: AssistantSummary[]): AssistantSummary[] {
  const primary = assistants.filter((a) => a.primary);
  const others = assistants.filter((a) => !a.primary && !a.hidden);
  const hidden = assistants.filter((a) => !a.primary && a.hidden);
  return [...primary, ...others, ...hidden].slice(0, 6);
}

/** 系列卡上的来源小字：自己设计的、插件装的（标上插件名）；自带的没有。 */
export function seriesOriginLabel(series: AvatarSeries): string | null {
  if (series.design?.status === "draft") return t("设计中");
  if (series.origin?.source === "user") return t("自己设计");
  if (series.origin?.source === "plugin") return series.origin.pluginName ? t("来自插件 {name}", { name: series.origin.pluginName }) : t("来自插件");
  return null;
}

/**
 * 头像系列画廊：每个系列一张卡，卡上摆出这个系列里 Hob 和几位助手的样子，卡上标来源。
 * 点一下进这个系列的详情页（在那里使用、换角色、生成），卡上的样子就是换过去以后的样子；还在设计中的进去接着做。
 * 末尾一张「设计一套新系列」。没进登记表的系列（文件坏了、过不了校验）在下面说清哪里不对。
 */
export function SeriesGallery({
  items,
  value,
  assistants,
  onOpen,
  onDesign,
  errors = [],
}: {
  items: readonly AvatarSeries[];
  value: string;
  assistants: AssistantSummary[];
  onOpen: (id: string) => void;
  /** 传了就在末尾摆一张「设计一套新系列」 */
  onDesign?: () => void;
  errors?: AvatarSeriesError[];
}) {
  const faces = galleryFaces(assistants);
  return (
    <>
      <div className="series-gallery" role="list">
        {items.map((series) => {
          const picks = resolveSeriesPicks(series, faces);
          // 同一个角色不重复摆（只有一个角色的试做系列只画一张）
          const shown = faces.filter((a, i) => faces.findIndex((b) => picks[b.id] === picks[a.id]) === i);
          const on = series.id === value;
          const origin = seriesOriginLabel(series);
          // 角色数只数系列自带的（插件装的、自己设计的全部算）；别的系列里本机生成的不算
          const count = series.origin?.source === "user" ? series.characters.length : series.characters.filter((character) => !("owner" in character)).length;
          const meta = series.kind === "image"
            ? t("图片 · {n} 个角色", { n: count })
            : `${series.kind === "pixel" ? t("像素") : t("矢量")} · ${t("{n} 个角色", { n: count })}`;
          return (
            <button
              key={series.id}
              type="button"
              role="listitem"
              aria-current={on ? "true" : undefined}
              aria-label={t("查看系列：{name}", { name: avatarName(series) })}
              className={`series-card${on ? " on" : ""}${series.design?.status === "draft" ? " draft" : ""}`}
              onClick={() => onOpen(series.id)}
            >
              <span className="series-faces" aria-hidden="true">
                {shown.map((a) => (
                  <Avatar key={a.id} series={series} character={picks[a.id]} sprite={a.sprite} prop={a.prop} size={38} />
                ))}
              </span>
              <span className="series-name">{avatarName(series)}{origin ? <span className="tag">{origin}</span> : null}</span>
              <span className="series-meta">{meta}</span>
            </button>
          );
        })}
        {onDesign ? (
          <button type="button" role="listitem" className="series-card series-new" onClick={onDesign} aria-label={t("设计一套新系列")}>
            <span className="series-faces series-new-faces" aria-hidden="true"><Icon name="plus" size={22} /></span>
            <span className="series-name">{t("设计一套新系列")}</span>
            <span className="series-meta">{t("用一段话描述画风，也可以附参考图；先看样图，满意了再给所有助手生成。")}</span>
          </button>
        ) : null}
      </div>
      {errors.map((error) => (
        <div key={`${error.source}:${error.id}`} className="badline" role="alert">
          {t("头像系列「{name}」没有加载：{errors}", { name: error.name ?? error.id, errors: error.errors.join("；") })}
        </div>
      ))}
    </>
  );
}

/** 一组设置：组内 8px，组与组 24px。 */
export function Group({ children }: { children: ReactNode }) {
  return <div className="group">{children}</div>;
}

/** 整页左栏的头：左上角返回 Hob + 页名。设置、知识库、插件、收藏共用。 */
export function SetNavHead({ title, onBack }: { title: string; onBack: () => void }) {
  return <div className="setnav-head">
    <button type="button" className="hob-icon-btn" title={t("返回 Hob")} aria-label={t("返回 Hob")} onClick={onBack}>
      <Icon name="left" size={17} />
    </button>
    <span className="setnav-title">{title}</span>
  </div>;
}
