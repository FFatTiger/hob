// 手机（宽 < 768px）：列表页 + 右栏内容的整页。
import { memo } from "react";
import { t } from "../../../shared/i18n.ts";
import { conversations, pinList } from "../home.ts";
import { Icon } from "../icons.tsx";
import { MOCK, openKnowledge, openPages, openPlugins, openSettings, openStars, shallow, useAppSelect, type PanelPage, type State } from "../store.ts";
import { triggerCommandPalette } from "./CommandPalette.tsx";
import { HomeSections, pinLayout, Pin } from "./HomeSections.tsx";
import { GroupPin } from "./Groups.tsx";
import { PlusButton } from "./GroupCreate.tsx";
import { Panel } from "./Panel.tsx";
import { usePinDrag } from "./PinDrag.ts";
import { UpdateDot, availableVersion } from "./SettingsParts.tsx";

/** 手机首页只关心这几位：切页（mobile/sel/gsel）变了不重画这一大片。 */
const pickList = (s: State) => ({
  assistants: s.assistants,
  assistantTopics: s.assistantTopics,
  groups: s.groups,
  groupPrefs: s.groupPrefs,
  approvals: s.approvals,
  update: s.update,
  pluginUpdates: s.pluginUpdates,
});

export const MobileList = memo(function MobileList() {
  const s = useAppSelect(pickList, shallow);
  const updateVersion = availableVersion(s.update);
  const pluginUpdateCount = (s.pluginUpdates ?? []).length;
  const pins = pinList(conversations(s.assistants, s.groups, s.groupPrefs, s.approvals, s.assistantTopics), "");
  const drag = usePinDrag(pins, false);
  const layout = pinLayout(pins.length);

  return (
    <>
      <div className="mhead">
        <button
          className={`me${updateVersion ? " has-update" : ""}`}
          title={updateVersion ? `${t("设置")} · ${t("有新版本 {version}", { version: updateVersion })}` : t("设置")}
          onClick={openSettings}
        >
          <Icon name="user" size={17} />
          {updateVersion ? <UpdateDot version={updateVersion} /> : null}
        </button>
        <span className="sp" />
        <button className="hob-icon-btn" title={t("收藏")} onClick={openStars}><Icon name="star" size={19} /></button>
        <button
          className={`hob-icon-btn${pluginUpdateCount ? " has-update" : ""}`}
          title={pluginUpdateCount ? `${t("插件")} · ${t("{n} 个插件有新版本", { n: pluginUpdateCount })}` : t("插件")}
          onClick={() => openPlugins()}
        >
          <Icon name="plugin" size={19} />
          {pluginUpdateCount ? <UpdateDot label={t("{n} 个插件有新版本", { n: pluginUpdateCount })} /> : null}
        </button>
        <button className="hob-icon-btn" title={t("知识库")} onClick={openKnowledge}>
          <Icon name="archive" size={19} />
        </button>
        {MOCK ? (
          <button className="hob-icon-btn" title={t("页面")} onClick={openPages}>
            <Icon name="globe" size={19} />
          </button>
        ) : null}
        <button className="hob-icon-btn" title={t("搜索对话和消息")} aria-label={t("搜索对话和消息")} onClick={triggerCommandPalette}>
          <Icon name="search" size={19} />
        </button>
        <PlusButton size={21} />
      </div>
      <div className={`mpins${layout.cls}${drag.locked ? " locked" : ""}`} ref={drag.grid}>
        {drag.order.map((row) => (
          <div className={["pinslot", drag.className(row.id)].filter(Boolean).join(" ")} key={row.id} data-pin={row.id}>
            {row.kind === "assistant" ? (
              <Pin a={row.a} size={layout.size} drag={drag.target(row.id)} />
            ) : (
              <GroupPin g={row.g} size={layout.size} drag={drag.target(row.id)} />
            )}
          </div>
        ))}
      </div>
      <div className="mlist">
        <HomeSections size={36} feed={MOCK} />
      </div>
    </>
  );
});

export function Sheet({ leaving, page }: { leaving: boolean; page?: PanelPage | null }) {
  return (
    <div className={`mfull${leaving ? " leaving" : ""}`}>
      <Panel mobile page={page} />
    </div>
  );
}
