// 头像选择（设置 → 外观）：第一行形象，第二行这个形象已经有的画风。点画风就换过去，所有助手一起换；点已经在用的画风看详情。
import { useState } from "react";
import { t } from "../../../shared/i18n.ts";
import type { AssistantSummary, AvatarSeriesError } from "../../../shared/types.ts";
import { avatarName, characterForFace, type AvatarSeries } from "../../../shared/avatar-series.ts";
import { avatarStyleEntryName, groupAvatarSeries } from "../../../shared/avatar-styles.ts";
import { parseSprite } from "../../../shared/sprites.ts";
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

/** 点画风卡：还在设计的、已经在用的（再看一次就是进来）进去看详情，其余换过去。 */
export function styleTap(entry: { draft: boolean; on: boolean }): "open" | "pick" {
  return entry.draft || entry.on ? "open" : "pick";
}

/**
 * 头像选择：第一行是形象（这是什么世界、谁演谁），第二行是这个形象已经有的画风（怎么画）。
 * 点形象只是看看它有哪些画风，点画风就换过去（所有助手一起换）；点已经在用的那种画风进去看这套的全部角色。
 * 形象最后一张卡是「＋」，设计一套新的。还在设计的草稿点进去接着做。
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
  /** 传了就在形象那行最后多一张「＋」卡 */
  onDesign?: () => void;
  errors?: AvatarSeriesError[];
}) {
  const faces = galleryFaces(assistants);
  const shapes = groupAvatarSeries(items);
  const active = shapes.find((shape) => shape.styles.some((entry) => entry.series.id === value));
  const [picked, setPicked] = useState<string | null>(null);
  const shape = shapes.find((item) => item.key === picked) ?? active ?? shapes[0];
  /** 一个形象里摆出来的几个头像：按助手指向的头像去这一套里取图，同一个头像只摆一次 */
  const facesOf = (series: AvatarSeries) => {
    const seen = new Set<string>();
    const out: { assistant: AssistantSummary; character?: string }[] = [];
    for (const assistant of faces) {
      const face = parseSprite(assistant.sprite)?.face;
      if (!face || seen.has(face)) continue;
      seen.add(face);
      out.push({ assistant, character: characterForFace(series, face)?.id });
    }
    return out.slice(0, 3);
  };
  /** 主助手的头像在这一套里的图：画风卡上摆它 */
  const primaryFaceOf = (series: AvatarSeries) => {
    const primary = faces.find((assistant) => assistant.primary) ?? faces[0];
    if (!primary) return undefined;
    const face = parseSprite(primary.sprite)?.face;
    return { assistant: primary, character: face ? characterForFace(series, face)?.id : undefined };
  };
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
                  className={`avatar-card${on ? " on" : ""}${draft ? " is-draft" : ""}`}
                  onClick={() => (draft ? onOpen(item.series.id) : setPicked(item.key))}
                >
                  <span className="avatar-faces" aria-hidden="true">
                    {facesOf(item.series).map(({ assistant, character }) => (
                      <Avatar key={assistant.id} series={item.series} character={character} sprite={assistant.sprite} size={32} />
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
            {onDesign ? (
              <button type="button" className="avatar-card avatar-new" aria-label={t("设计一套新的")} title={t("设计一套新的")} onClick={onDesign}>
                <span className="avatar-new-plus" aria-hidden="true">＋</span>
              </button>
            ) : null}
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
                  className={`avatar-style${on ? " on" : ""}${draft ? " is-draft" : ""}`}
                  onClick={() => (styleTap({ draft, on }) === "open" ? onOpen(entry.series.id) : onPick(entry.series.id))}
                >
                  <span className="avatar-style-face">
                    {primary ? <Avatar series={entry.series} character={primary.character} sprite={primary.assistant.sprite} size={40} /> : null}
                    {on ? <span className="avatar-check" aria-hidden="true"><Icon name="check" size={10} /></span> : null}
                  </span>
                  <span className="avatar-style-name">
                    {avatarStyleEntryName(entry)}
                    {draft ? <span className="tag">{t("设计中")}</span> : on ? <Icon name="chev" size={12} className="avatar-style-chev" /> : null}
                  </span>
                </button>
              );
            })}
            </div>
          </div>
        </div>
      ) : null}
      {errors.map((error) => (
        <div key={`${error.source}:${error.id}`} className="badline" role="alert">
          {t("头像「{name}」没有加载：{errors}", { name: error.name ?? error.id, errors: error.errors.join("；") })}
        </div>
      ))}
    </>
  );
}
