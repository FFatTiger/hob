// 左栏：搜索和回首页 + 置顶助手和群 + 首页各组（待确认 / 进行中 / 对话 / 最近任务 / 定时任务）+ 底部设置。
// 置顶跟着整栏一起滚，「设置」固定在底部；置顶头像可以按住拖着换位置。
import { t } from "../../../shared/i18n.ts";
import { conversations, pinList } from "../home.ts";
import { Icon } from "../icons.tsx";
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
  const updateVersion = availableVersion(s.update);
  const pluginUpdateCount = (s.pluginUpdates ?? []).length;
  const pins = pinList(conversations(s.assistants, s.groups, s.groupPrefs, s.approvals, s.assistantTopics), "");
  const drag = usePinDrag(pins, false);
  const pinRows = useRows(drag.order, (row) => row.id);
  const layout = pinLayout(pins.length);
  const home = !s.sel && !s.gsel;
  const fresh = s.feed.filter((post) => post.unread).length;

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
      {/* 两个去处，和手机底部的「首页」「动态」标签对应；对话列表就是下面这一栏，「我」是最底下那一组 */}
      <nav className="side-nav">
        <button className={`frow side-home${home && s.homeView === "home" ? " on" : ""}`} onClick={() => goHome()}>
          <Icon name="home" size={18} /><span className="sp">{t("首页")}</span>
        </button>
        <button className={`frow side-feed${home && s.homeView === "feed" ? " on" : ""}`} onClick={openFeed}>
          <Icon name="spark" size={18} /><span className="sp">{t("动态")}</span>
          {fresh ? <span className="side-nav-n">{fresh}</span> : null}
        </button>
      </nav>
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
      <div className="side-foot">
        <button className="frow" onClick={openStars}><Icon name="star" size={18} /><span className="sp">{t("收藏")}</span></button>
        <button className="frow" onClick={() => openPlugins()}>
          <Icon name="plugin" size={18} />
          <span className="sp">
            {t("插件")}
            {pluginUpdateCount > 0 ? <UpdateDot label={t("{n} 个插件有新版本", { n: pluginUpdateCount })} /> : null}
          </span>
        </button>
        <button className="frow" onClick={openKnowledge}>
          <Icon name="archive" size={18} />
          <span className="sp">{t("知识库")}</span>
        </button>
        <button className="frow" onClick={openApps}>
          <Icon name="apps" size={18} />
          <span className="sp">{t("应用")}</span>
        </button>
        <button className="frow" onClick={openSettings}>
          <Icon name="gear" size={18} />
          <span className="sp">
            {t("设置")}
            {updateVersion ? <UpdateDot version={updateVersion} /> : null}
          </span>
        </button>
      </div>
    </aside>
  );
}
