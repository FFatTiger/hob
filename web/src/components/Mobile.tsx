// 手机（宽 < 768px）：列表页、整页的首页 + 右栏内容的整页。
import { memo } from "react";
import { createPortal } from "react-dom";
import { t } from "../../../shared/i18n.ts";
import { conversations, pinList } from "../home.ts";
import { Icon } from "../icons.tsx";
import { leaveMobileHome, openKnowledge, openApps, openPlugins, openSettings, openStars, shallow, useAppSelect, type PanelPage, type State } from "../store.ts";
import { triggerCommandPalette } from "./CommandPalette.tsx";
import { Home } from "./Home.tsx";
import { HomeSections, pinLayout, Pin } from "./HomeSections.tsx";
import { GroupPin } from "./Groups.tsx";
import { PlusButton } from "./GroupCreate.tsx";
import { Panel } from "./Panel.tsx";
import { usePinDrag } from "./PinDrag.ts";
import { UpdateDot, availableVersion } from "./SettingsParts.tsx";
import { useMenu } from "./use-menu.ts";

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

/**
 * 头像菜单里的五项：图标加文字，和电脑左栏底部那几行一样；插件和设置有新版本时带着小圆点。
 * onAction 决定点完以后怎么收场（菜单开着时先收菜单）。
 */
export function MobileNavItems({ updateVersion, pluginUpdateCount, onAction }: { updateVersion: string | null; pluginUpdateCount: number; onAction: (run: () => void) => void }) {
  return (
    <>
      <button role="menuitem" onClick={() => onAction(openStars)}>
        <span className="pm-ic"><Icon name="star" size={18} /></span>
        <span>{t("收藏")}</span>
      </button>
      <button role="menuitem" onClick={() => onAction(() => openPlugins())}>
        <span className="pm-ic"><Icon name="plugin" size={18} /></span>
        <span>{t("插件")}{pluginUpdateCount ? <UpdateDot label={t("{n} 个插件有新版本", { n: pluginUpdateCount })} /> : null}</span>
      </button>
      <button role="menuitem" onClick={() => onAction(openKnowledge)}>
        <span className="pm-ic"><Icon name="archive" size={18} /></span>
        <span>{t("知识库")}</span>
      </button>
      <button role="menuitem" onClick={() => onAction(openApps)}>
        <span className="pm-ic"><Icon name="apps" size={18} /></span>
        <span>{t("应用")}</span>
      </button>
      <button role="menuitem" onClick={() => onAction(openSettings)}>
        <span className="pm-ic"><Icon name="gear" size={18} /></span>
        <span>{t("设置")}{updateVersion ? <UpdateDot version={updateVersion} /> : null}</span>
      </button>
    </>
  );
}

/**
 * 顶栏左边的头像：点开是导航。
 */
function MobileNav({ updateVersion, pluginUpdateCount }: { updateVersion: string | null; pluginUpdateCount: number }) {
  const menu = useMenu("left");
  return (
    <>
      <button
        className={`me${updateVersion ? " has-update" : ""}`}
        title={updateVersion ? `${t("菜单")} · ${t("有新版本 {version}", { version: updateVersion })}` : t("菜单")}
        aria-label={t("菜单")}
        aria-expanded={menu.menu !== null}
        onClick={(event) => menu.toggle("nav", event.currentTarget)}
      >
        <Icon name="user" size={17} />
        {updateVersion ? <UpdateDot version={updateVersion} /> : null}
      </button>
      {menu.menu ? createPortal(
        <div className="plus-menu nav-menu" ref={menu.box} role="menu">
          <MobileNavItems updateVersion={updateVersion} pluginUpdateCount={pluginUpdateCount} onAction={(run) => { menu.close(); run(); }} />
        </div>,
        document.body,
      ) : null}
    </>
  );
}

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
        <MobileNav updateVersion={updateVersion} pluginUpdateCount={pluginUpdateCount} />
        <span className="sp" />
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
        <HomeSections size={36} />
      </div>
    </>
  );
});

/** 手机首页：整页，和对话页一样从右边推进来，左上角返回列表；内容就是电脑首页那一份。 */
export function MobileHome() {
  return (
    <>
      <div className="chead mobile">
        <button className="chead-btn left" title={t("返回")} onClick={leaveMobileHome}>
          <Icon name="left" size={22} />
        </button>
      </div>
      <Home mobile />
    </>
  );
}

export function Sheet({ leaving, page }: { leaving: boolean; page?: PanelPage | null }) {
  return (
    <div className={`mfull${leaving ? " leaving" : ""}`}>
      <Panel mobile page={page} />
    </div>
  );
}
