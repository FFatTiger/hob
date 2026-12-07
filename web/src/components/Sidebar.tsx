// 左栏：搜索和回首页 + 置顶助手和群 + 首页各组（待确认 / 进行中 / 对话 / 最近任务 / 定时任务）。
// 收藏、知识库、插件、设置在竖栏底部「我」的菜单里；左栏只放对话列表。
// 置顶跟着整栏一起滚；置顶头像可以按住拖着换位置。
import { t } from "../../../shared/i18n.ts";
import { conversations, pinList } from "../home.ts";
import { Icon, type IconName } from "../icons.tsx";
import { useRows } from "../motion.ts";
import { goHome, openFeed, openKnowledge, openApps, openPlugins, openSettings, openStars, toggleSideCollapsed, useApp } from "../store.ts";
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

/** 「我」菜单：收藏、知识库、插件、设置；手机「我」页用它（手机标签栏放不下这几项）。 */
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

/**
 * 最左边的一条竖栏：首页、动态、应用、收藏、知识库、插件，最底下设置。首页这一栏里就是对话：对话列表在左，选中的对话在右。
 * 这些整页打开时竖栏还在（fixed），整页让出它的宽度。手机标签栏放不下的几项在「我」页里（MeMenu）。
 */
export function Rail({ fixed }: { fixed?: boolean }) {
  const s = useApp();
  // 「首页」管的就是对话这一栏：右边是首页或是某个对话，都算在首页上
  const home = s.page === "main";
  const fresh = s.feed.filter((post) => post.unread).length;
  // 首页那格和手机标签栏一样，写等你处理的件数（审批、回答、登录）
  const waiting = Object.values(s.approvals ?? {}).filter((a) => a.status === "pending" && a.source !== "job").length;
  const updateVersion = availableVersion(s.update);
  const pluginUpdateCount = (s.pluginUpdates ?? []).length;
  const appUpdateCount = (s.appUpdates ?? []).length;
  const item = (cls: string, on: boolean, icon: IconName, label: string, run: () => void, badge?: { count: number; needs?: boolean } | "dot") => (
    <button type="button" className={`rail-i ${cls}${on ? " on" : ""}`} onClick={run} aria-current={on ? "page" : undefined}>
      <span className="rail-ic">
        <Icon name={icon} size={22} />
        {badge === "dot" ? <span className="rail-dot" /> : badge ? <span className={`rail-n${badge.needs ? " needs" : ""}`}>{badge.count > 99 ? "99+" : badge.count}</span> : null}
      </span>
      <span className="rail-t">{label}</span>
    </button>
  );
  return (
    <nav className={`rail${fixed ? " fixed" : ""}`} aria-label={t("导航")}>
      {item("side-home", home, "home", t("首页"), () => goHome(), waiting ? { count: waiting, needs: true } : undefined)}
      {item("side-feed", s.page === "feed", "spark", t("动态"), openFeed, fresh ? { count: fresh } : undefined)}
      {item("rail-apps", s.page === "apps", "apps", t("应用"), openApps, appUpdateCount ? "dot" : undefined)}
      {item("rail-stars", s.page === "stars", "star", t("收藏"), openStars)}
      {item("rail-knowledge", s.page === "knowledge", "archive", t("知识库"), openKnowledge)}
      {item("rail-plugins", s.page === "plugins", "plugin", t("插件"), () => openPlugins(), pluginUpdateCount ? "dot" : undefined)}
      <span className="sp" />
      {item("rail-settings", s.page === "settings", "gear", t("设置"), openSettings, updateVersion ? "dot" : undefined)}
    </nav>
  );
}
