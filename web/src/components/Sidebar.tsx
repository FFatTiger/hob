// 左栏：搜索和回首页 + 置顶助手和群 + 首页各组（待确认 / 进行中 / 对话 / 最近任务 / 定时任务）。
// 收藏、知识库、插件、设置在竖栏底部「我」的菜单里；左栏只放对话列表。
// 置顶跟着整栏一起滚；置顶头像可以按住拖着换位置。
import { t } from "../../../shared/i18n.ts";
import { conversations, pinList } from "../home.ts";
import { Icon } from "../icons.tsx";
import { useRows } from "../motion.ts";
import { createPortal } from "react-dom";
import { goHome, openFeed, openKnowledge, openApps, openPlugins, openSettings, openStars, select, toggleSideCollapsed, useApp } from "../store.ts";
import { useMenu } from "./use-menu.ts";
import { cmdkShortcut, triggerCommandPalette } from "./CommandPalette.tsx";
import { HomeSections, pinLayout, Pin } from "./HomeSections.tsx";
import { GroupPin } from "./Groups.tsx";
import { PlusButton } from "./GroupCreate.tsx";
import { usePinDrag } from "./PinDrag.ts";
import { UpdateDot, availableVersion } from "./SettingsParts.tsx";

export function Sidebar() {
  const s = useApp();
  const pins = pinList(conversations(s.assistants, s.groups, s.groupPrefs, s.approvals, s.assistantTopics), "");
  const drag = usePinDrag(pins, false);
  const pinRows = useRows(drag.order, (row) => row.id);
  const layout = pinLayout(pins.length);

  return (
    <aside className="side">
      <div className="side-top">
        <button
          type="button"
          className="search"
          title={t("搜索对话和消息")}
          aria-label={t("搜索对话和消息")}
          onClick={triggerCommandPalette}
        >
          <Icon name="search" size={15} />
          <span className="search-text">{t("搜索")}</span>
          <kbd className="search-kbd">{cmdkShortcut()}</kbd>
        </button>
        {s.sel || s.gsel ? <button className="hob-icon-btn" title={t("收起左栏")} aria-label={t("收起左栏")} onClick={toggleSideCollapsed}><Icon name="panel" size={18} style={{ transform: "scaleX(-1)" }} /></button> : null}
        <PlusButton />
      </div>
      <div className="side-scroll">
        <div className={`pins${layout.cls}${drag.locked ? " locked" : ""}`} ref={drag.grid}>
          {pinRows.map((row) => (
            <div
              className={["srow", row.state === "still" ? "" : row.state, drag.className(row.item.id)].filter(Boolean).join(" ")}
              key={row.key}
              data-pin={row.key}
            >
              <div className="srowclip">
                {row.item.kind === "assistant" ? (
                  <Pin a={row.item.a} sel={row.item.id === s.sel} size={layout.size} drag={drag.target(row.item.id)} />
                ) : (
                  <GroupPin g={row.item.g} sel={row.item.id === s.gsel} size={layout.size} drag={drag.target(row.item.id)} />
                )}
              </div>
            </div>
          ))}
        </div>
        <HomeSections size={42} markSel />
      </div>
    </aside>
  );
}

/**
 * 最左边的一条竖栏：首页、对话、动态、应用，最底下「我」。和手机底部的标签栏一一对应（照 Slack 电脑版）。
 * 「对话」打开主助手的对话；「我」点开一个小菜单：收藏、知识库、插件、设置。
 * 收藏、知识库、插件、设置、应用这些整页打开时竖栏还在（fixed），整页让出它的宽度。
 */
/** 「我」菜单：收藏、知识库、插件、设置；手机「我」页和电脑竖栏用的是同一份。 */
export function MeMenu({ onPick }: { onPick: (run: () => void) => void }) {
  const s = useApp();
  const updateVersion = availableVersion(s.update);
  const pluginUpdateCount = (s.pluginUpdates ?? []).length;
  return (
    <>
      <button role="menuitem" onClick={() => onPick(openStars)}><span className="pm-ic"><Icon name="star" size={18} /></span><span>{t("收藏")}</span></button>
      <button role="menuitem" onClick={() => onPick(openKnowledge)}><span className="pm-ic"><Icon name="archive" size={18} /></span><span>{t("知识库")}</span></button>
      <button role="menuitem" onClick={() => onPick(() => openPlugins())}><span className="pm-ic"><Icon name="plugin" size={18} /></span><span>{t("插件")}{pluginUpdateCount ? <UpdateDot label={t("{n} 个插件有新版本", { n: pluginUpdateCount })} /> : null}</span></button>
      <button role="menuitem" onClick={() => onPick(openSettings)}><span className="pm-ic"><Icon name="gear" size={18} /></span><span>{t("设置")}{updateVersion ? <UpdateDot version={updateVersion} /> : null}</span></button>
    </>
  );
}

export function Rail({ fixed }: { fixed?: boolean }) {
  const s = useApp();
  const menu = useMenu("left");
  const main = s.page === "main";
  const home = main && !s.sel && !s.gsel;
  const fresh = s.feed.filter((post) => post.unread).length;
  // 首页那格和手机标签栏一样，写等你处理的件数（审批、回答、登录）
  const waiting = Object.values(s.approvals ?? {}).filter((a) => a.status === "pending" && a.source !== "job").length;
  const updateVersion = availableVersion(s.update);
  const pluginUpdateCount = (s.pluginUpdates ?? []).length;
  const primary = s.assistants.find((a) => a.primary) ?? s.assistants[0];
  const item = (cls: string, on: boolean, icon: "home" | "chat" | "spark" | "apps", label: string, run: () => void, badge?: { count: number; needs?: boolean }) => (
    <button type="button" className={`rail-i ${cls}${on ? " on" : ""}`} onClick={run} aria-current={on ? "page" : undefined}>
      <span className="rail-ic"><Icon name={icon} size={22} />{badge ? <span className={`rail-n${badge.needs ? " needs" : ""}`}>{badge.count > 99 ? "99+" : badge.count}</span> : null}</span>
      <span className="rail-t">{label}</span>
    </button>
  );
  const pick = (run: () => void) => { menu.close(); run(); };
  return (
    <nav className={`rail${fixed ? " fixed" : ""}`} aria-label={t("导航")}>
      {item("side-home", home && s.homeView === "home", "home", t("首页"), () => goHome(), waiting ? { count: waiting, needs: true } : undefined)}
      {item("rail-chats", main && !home, "chat", t("对话"), () => { if (primary) void select(primary.id); })}
      {item("side-feed", home && s.homeView === "feed", "spark", t("动态"), openFeed, fresh ? { count: fresh } : undefined)}
      {item("rail-apps", s.page === "apps", "apps", t("应用"), openApps)}
      <span className="sp" />
      <button
        type="button"
        className={`rail-me${updateVersion || pluginUpdateCount ? " has-update" : ""}`}
        title={t("我")}
        aria-label={t("我")}
        aria-expanded={menu.menu !== null}
        onClick={(event) => menu.toggle("me", event.currentTarget)}
      >
        <Icon name="user" size={18} />
        {updateVersion || pluginUpdateCount ? <span className="rail-dot" /> : null}
      </button>
      {menu.menu ? createPortal(
        <div className="plus-menu rail-menu" ref={menu.box} role="menu">
          <MeMenu onPick={pick} />
        </div>,
        document.body,
      ) : null}
    </nav>
  );
}
