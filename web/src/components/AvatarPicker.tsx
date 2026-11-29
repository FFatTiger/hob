// 头像选择（设置 → 外观）：第一行形象，第二行这个形象已经有的画风。点画风才换过去，所有助手一起换。
import { useState } from "react";
import { t } from "../../../shared/i18n.ts";
import type { AssistantSummary, AvatarSeriesError } from "../../../shared/types.ts";
import { avatarName, resolveSeriesPicks, type AvatarSeries } from "../../../shared/avatar-series.ts";
import { avatarStyleEntryName, groupAvatarSeries } from "../../../shared/avatar-styles.ts";
import { Icon } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";

/** 形象卡上摆哪几位：主助手在前，其余按现有顺序取五个（先取没收起的）。 */
function galleryFaces(assistants: AssistantSummary[]): AssistantSummary[] {
  const primary = assistants.filter((a) => a.primary);
  const others = assistants.filter((a) => !a.primary && !a.hidden);
  const hidden = assistants.filter((a) => !a.primary && a.hidden);
  return [...primary, ...others, ...hidden].slice(0, 6);
}

/** 卡上的来源小字：自己设计的、插件装的（标上插件名）；自带的没有。 */
export function seriesOriginLabel(series: AvatarSeries): string | null {
  if (series.design?.status === "draft") return t("设计中");
  if (series.origin?.source === "user") return t("自己设计");
  if (series.origin?.source === "plugin") return series.origin.pluginName ? t("来自插件 {name}", { name: series.origin.pluginName }) : t("来自插件");
  return null;
}

/**
 * 头像选择：第一行是形象（这是什么世界、谁演谁），第二行是这个形象已经有的画风（怎么画）。
 * 点形象只是看看它有哪些画风，点画风才换过去（所有助手一起换）；还在设计的草稿点进去接着做。
 * 没进登记表的系列（文件坏了、过不了校验）在下面说清哪里不对。
 */
export function AvatarPicker({
  items,
  value,
  assistants,
  onPick,
  onOpen,
  onDesign,
  errors = [],
}: {
  items: readonly AvatarSeries[];
  value: string;
  assistants: AssistantSummary[];
  /** 换到这一套（存 general.avatarSeries） */
  onPick: (seriesId: string) => void;
  /** 进这一套的详情页；还在设计的进设计页 */
  onOpen: (seriesId: string) => void;
  /** 传了就在下面多一个「设计一套新的」 */
  onDesign?: () => void;
  errors?: AvatarSeriesError[];
}) {
  const faces = galleryFaces(assistants);
  const shapes = groupAvatarSeries(items);
  const active = shapes.find((shape) => shape.styles.some((entry) => entry.series.id === value));
  const [picked, setPicked] = useState<string | null>(null);
  const shape = shapes.find((item) => item.key === picked) ?? active ?? shapes[0];
  /** 一个形象里摆出来的几个头像：主助手加两三个别的角色，同一个角色只摆一次 */
  const facesOf = (series: AvatarSeries) => {
    const picks = resolveSeriesPicks(series, faces);
    return faces
      .filter((assistant, index) => faces.findIndex((other) => picks[other.id] === picks[assistant.id]) === index)
      .slice(0, 4)
      .map((assistant) => ({ assistant, character: picks[assistant.id] }));
  };
  /** 主助手在这一套里的角色：画风卡上摆它 */
  const primaryFaceOf = (series: AvatarSeries) => {
    const primary = faces.find((assistant) => assistant.primary) ?? faces[0];
    return primary ? { assistant: primary, character: resolveSeriesPicks(series, faces)[primary.id] } : undefined;
  };
  // 「看这一套的全部角色」：当前用着的那一套在这个形象里就是它，否则看这个形象的第一种画风
  const detail = shape ? (shape.styles.find((entry) => entry.series.id === value) ?? shape.styles[0])?.series : undefined;
  return (
    <>
      {shape ? (
        <div className="avatar-rows">
          <div className="avatar-row-group">
            <div className="avatar-row-label">{t("形象")}</div>
            <div className="avatar-row" role="radiogroup" aria-label={t("形象")}>
            {shapes.map((item) => {
              const on = item.key === shape.key;
              const origin = seriesOriginLabel(item.series);
              const draft = item.series.design?.status === "draft";
              return (
                <button
                  key={item.key}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  aria-label={t("形象：{name}", { name: avatarName(item) })}
                  className={`avatar-card${on ? " on" : ""}${draft ? " draft" : ""}`}
                  onClick={() => (draft ? onOpen(item.series.id) : setPicked(item.key))}
                >
                  <span className="avatar-faces" aria-hidden="true">
                    {facesOf(item.series).map(({ assistant, character }) => (
                      <Avatar key={assistant.id} series={item.series} character={character} sprite={assistant.sprite} prop={assistant.prop} size={32} />
                    ))}
                  </span>
                  <span className="avatar-card-name">
                    {avatarName(item)}
                    {origin ? <span className="tag">{origin}</span> : null}
                  </span>
                  <span className="avatar-card-meta">{t("{n} 种画风", { n: item.styles.length })}</span>
                </button>
              );
            })}
            </div>
          </div>
          <div className="avatar-row-group">
            <div className="avatar-row-label">{t("画风")}</div>
            <div className="avatar-row" role="radiogroup" aria-label={t("画风")}>
            {shape.styles.map((entry) => {
              const on = entry.series.id === value;
              const draft = entry.series.design?.status === "draft";
              const primary = primaryFaceOf(entry.series);
              return (
                <button
                  key={entry.series.id}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  className={`avatar-style${on ? " on" : ""}${draft ? " draft" : ""}`}
                  onClick={() => (draft ? onOpen(entry.series.id) : onPick(entry.series.id))}
                >
                  <span className="avatar-style-face">
                    {primary ? <Avatar series={entry.series} character={primary.character} sprite={primary.assistant.sprite} prop={primary.assistant.prop} size={40} /> : null}
                    {on ? <span className="avatar-check" aria-hidden="true"><Icon name="check" size={10} /></span> : null}
                  </span>
                  <span className="avatar-style-name">
                    {avatarStyleEntryName(entry)}
                    {draft ? <span className="tag">{t("设计中")}</span> : null}
                  </span>
                </button>
              );
            })}
            </div>
          </div>
        </div>
      ) : null}
      <div className="avatar-links">
        {detail ? <button type="button" className="link" onClick={() => onOpen(detail.id)}>{t("看这一套的全部角色")}</button> : null}
        {onDesign ? <button type="button" className="link" onClick={onDesign}>{t("设计一套新的")}</button> : null}
      </div>
      {errors.map((error) => (
        <div key={`${error.source}:${error.id}`} className="badline" role="alert">
          {t("头像「{name}」没有加载：{errors}", { name: error.name ?? error.id, errors: error.errors.join("；") })}
        </div>
      ))}
    </>
  );
}
