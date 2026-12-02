// 页面：助手做出来的网页集中在这里，定时更新的排在前面；打开一页时整块显示页面内容。
import { useEffect } from "react";
import { createPortal } from "react-dom";
import { t } from "../../../shared/i18n.ts";
import type { PageSchedule, PageSummary } from "../../../shared/types.ts";
import { Icon } from "../icons.tsx";
import { scheduleText, updatedText } from "../page-time.ts";
import { Avatar } from "../sprites.tsx";
import {
  closePage, deletePage, fileUrl, goHome, openPage, refreshPage, setPageSchedule, setPagesFilter, showPageInChat, useApp,
} from "../store.ts";
import { SetNavHead } from "./SettingsParts.tsx";
import { useMenu } from "./use-menu.ts";

/** 定时更新的排在前面，同一档里新的在前。 */
function sortPages(pages: PageSummary[]): PageSummary[] {
  return [...pages].sort((a, b) => {
    if (Boolean(a.schedule) !== Boolean(b.schedule)) return a.schedule ? -1 : 1;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

export function Pages({ narrow }: { narrow: boolean }) {
  const s = useApp();
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (s.openPageId) closePage();
      else goHome();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [s.openPageId]);

  const open = s.pages.find((page) => page.id === s.openPageId);
  if (open) return <OpenedPage page={open} narrow={narrow} />;

  const pages = sortPages(s.pages.filter((page) => !s.pagesFilter || page.assistantId === s.pagesFilter));
  const assistants = s.assistants.filter((a) => s.pages.some((page) => page.assistantId === a.id));
  const countOf = (id: string) => s.pages.filter((page) => page.assistantId === id).length;
  return (
    <main className={`setpage pages-page${narrow ? " narrow" : ""}`}>
      {narrow ? (
        <div className="sethead">
          <button className="hob-icon-btn" title={t("返回")} onClick={goHome}><Icon name="left" size={17} /></button>
          <span className="t">{t("页面")}</span>
        </div>
      ) : (
        <nav className="setnav" aria-label={t("页面")}>
          <SetNavHead title={t("页面")} onBack={goHome} />
          <div className="setnav-scroll">
            <button className={`navrow${s.pagesFilter ? "" : " sel"}`} onClick={() => setPagesFilter(null)}>
              <span>{t("全部")}</span>
              <span className="knowledge-count">{s.pages.length || ""}</span>
            </button>
            {assistants.length ? <div className="knowledge-label">{t("来自")}</div> : null}
            {assistants.map((a) => (
              <button key={a.id} className={`navrow${s.pagesFilter === a.id ? " sel" : ""}`} onClick={() => setPagesFilter(a.id)}>
                <span>{a.name}</span>
                <span className="knowledge-count">{countOf(a.id)}</span>
              </button>
            ))}
          </div>
        </nav>
      )}
      <section className="pages-main">
        {s.pagesError ? <p className="pages-empty">{t("加载失败：{error}", { error: s.pagesError })}</p> : null}
        {!s.pagesError && !s.pages.length ? <p className="pages-empty">{t("还没有页面。")}</p> : null}
        {!s.pagesError && s.pages.length && !pages.length ? <p className="pages-empty">{t("没有找到匹配的页面")}</p> : null}
        {pages.length ? <div className="pages-list">{pages.map((page) => <PageRow key={page.id} page={page} />)}</div> : null}
      </section>
    </main>
  );
}

function PageRow({ page }: { page: PageSummary }) {
  const s = useApp();
  const assistant = s.assistants.find((a) => a.id === page.assistantId);
  return (
    <button className="page-row" onClick={() => openPage(page.id)}>
      <span className="page-row-top">
        <span className="page-row-title">{page.title}</span>
        {page.schedule ? <span className="page-row-schedule">{scheduleText(page.schedule)}</span> : null}
      </span>
      <span className="page-row-summary">{page.summary}</span>
      <span className="page-row-meta">
        {assistant ? <Avatar assistantId={assistant.id} sprite={assistant.sprite} size={18} /> : null}
        <span>{assistant?.name ?? page.assistantId}</span>
        <span className="page-row-sep" aria-hidden="true">·</span>
        <span>{updatedText(page.updatedAt)}</span>
      </span>
    </button>
  );
}

/** 打开的一页：顶上一行是返回、标题、助手、更新时间、更新和更多，下面是页面本身。 */
function OpenedPage({ page, narrow }: { page: PageSummary; narrow: boolean }) {
  const s = useApp();
  const menu = useMenu();
  const assistant = s.assistants.find((a) => a.id === page.assistantId);
  const schedule = page.schedule;
  const apply = (next: PageSchedule | null) => void setPageSchedule(page.id, next);
  const active = (every: PageSchedule["every"]) => schedule?.every === every;
  const dark = typeof document !== "undefined" && document.documentElement.classList.contains("dark");
  const src = fileUrl(page.path) + (dark ? "#dark" : "#light");
  return (
    <main className={`setpage page-open${narrow ? " narrow" : ""}`}>
      <div className="sethead page-open-head">
        <button className="hob-icon-btn" title={t("返回")} aria-label={t("返回")} onClick={closePage}><Icon name="left" size={17} /></button>
        <span className="t">{page.title}</span>
        <span className="page-open-meta">
          {assistant ? <Avatar assistantId={assistant.id} sprite={assistant.sprite} size={22} title={assistant.name} /> : null}
          <span>{s.pageUpdating ? t("正在更新") : updatedText(page.updatedAt)}</span>
        </span>
        <button className="hob-btn page-open-refresh" disabled={s.pageUpdating} onClick={() => void refreshPage(page.id)}>{t("更新")}</button>
        <button className="hob-icon-btn" title={t("更多")} aria-label={t("更多")} onClick={(event) => menu.toggle("page", event.currentTarget)}>
          <Icon name="more" size={18} />
        </button>
      </div>
      <iframe className="page-frame" sandbox="allow-scripts" src={src} title={page.title} />
      {menu.menu ? createPortal(
        <div className="amenu knowledge-popup page-menu" ref={menu.box}>
          <div className="knowledge-menu-title">{t("更新频率")}</div>
          {([["hourly", t("每小时")], ["daily", t("每天 {time}", { time: schedule?.at || "08:00" })], ["weekly", t("每周 {time}", { time: schedule?.at || "08:00" })]] as [PageSchedule["every"], string][]).map(([every, label]) => (
            <button
              key={every}
              className={active(every) ? "sel" : ""}
              onClick={() => apply(every === "hourly" ? { every } : { every, at: schedule?.at || "08:00", ...(every === "weekly" ? { weekday: schedule?.weekday ?? 1 } : {}) })}
            >
              <span className="page-menu-check">{active(every) ? <Icon name="check" size={14} /> : null}</span>
              {label}
            </button>
          ))}
          <button className={schedule ? "" : "sel"} onClick={() => apply(null)}>
            <span className="page-menu-check">{schedule ? null : <Icon name="check" size={14} />}</span>
            {t("不自动更新")}
          </button>
          {schedule && schedule.every !== "hourly" ? (
            <label className="page-menu-time">
              <span>{t("时间")}</span>
              <input type="time" value={schedule.at || "08:00"} onChange={(event) => event.target.value && apply({ ...schedule, at: event.target.value })} />
            </label>
          ) : null}
          <button onClick={() => { menu.close(); void showPageInChat(page); }}>{t("在对话里查看")}</button>
          <button className="danger" onClick={() => { menu.close(); void deletePage(page.id); }}>{t("删除")}</button>
        </div>,
        document.body,
      ) : null}
    </main>
  );
}
