// 应用：助手替用户挂着的后台进程。带网页的从 app.url 打开（地址由启动配置里的应用方式决定），其余只在后台跑，看状态和输出。
import { useEffect } from "react";
import { createPortal } from "react-dom";
import { t, currentLocale } from "../../../shared/i18n.ts";
import type { AppStats, AppStatus, AppSummary } from "../../../shared/types.ts";
import { appAddress, canEmbed } from "../app-url.ts";
import { copyText } from "../clipboard.ts";
import { Icon } from "../icons.tsx";
import { MOCK_HOST, mockAppHtml } from "../mock-apps.ts";
import { Avatar } from "../sprites.tsx";
import {
  MOCK, closeApp, controlApp, deleteApp, goHome, openApp, openSettingsSection, probeApps, setAppPublic, setAppsFilter, setNotice, showAppInChat, useApp,
  type AppsProbe,
} from "../store.ts";
import { clock, fmtWhen } from "../util.ts";
import { DetailRow } from "./DetailRow.tsx";
import { SetNavHead } from "./SettingsParts.tsx";
import { useMenu } from "./use-menu.ts";

/** Hob 自己的源：判断应用能不能嵌在这里时用。 */
function hobOrigin(): string {
  if (MOCK) return `http://${MOCK_HOST}`;
  return typeof location === "undefined" ? "" : location.origin;
}

/** 地址打不开：服务端算不出地址，或者去探过、探不通。这时不放一个点了打不开的链接，也不嵌 iframe。 */
function broken(app: AppSummary, probe: AppsProbe | null): boolean {
  if (!app.web) return false;
  return Boolean(app.unavailable) || !app.url || probe?.ok === false;
}

/** 地址打不开的原因：优先照服务端给的 unavailable，其次是探测时的报错。 */
function brokenWhy(app: AppSummary, probe: AppsProbe | null): string {
  return app.unavailable ?? probe?.error ?? t("连不上应用地址。");
}

/** 跑了多久：「12 分钟」「5 小时」「3 天」。 */
function upFor(since: string, now = Date.now()): string {
  const mins = Math.max(1, Math.round((now - new Date(since).getTime()) / 60000));
  if (mins < 60) return t("{n} 分钟", { n: mins });
  if (mins < 24 * 60) return t("{n} 小时", { n: Math.floor(mins / 60) });
  return t("{n} 天", { n: Math.floor(mins / 1440) });
}

/** 柱子上的日期：「11月20日」「Nov 20」。 */
function dayText(date: string): string {
  const locale = currentLocale() === "en" ? "en-US" : "zh-CN";
  return new Intl.DateTimeFormat(locale, { timeZone: "UTC", month: "short", day: "numeric" }).format(new Date(`${date}T00:00:00Z`));
}

const STATUS: Record<AppStatus, () => string> = {
  running: () => t("运行中"),
  stopped: () => t("已停止"),
  failed: () => t("出错"),
};

function statusLine(app: AppSummary): string {
  if (app.status === "running") return t("运行了 {time}", { time: upFor(app.since) });
  return app.status === "failed" ? t("{when} 出错", { when: fmtWhen(app.since) }) : t("{when} 停下", { when: fmtWhen(app.since) });
}

function Status({ status }: { status: AppStatus }) {
  return <span className={`app-status ${status}`}><i aria-hidden="true" />{STATUS[status]()}</span>;
}

/** 运行中的排前面，出错的接着，停下的最后；同一档里先启动的在前。 */
const RANK: Record<AppStatus, number> = { running: 0, failed: 1, stopped: 2 };
function sortApps(apps: AppSummary[]): AppSummary[] {
  return [...apps].sort((a, b) => RANK[a.status] - RANK[b.status] || a.since.localeCompare(b.since));
}

export function Apps({ narrow }: { narrow: boolean }) {
  const s = useApp();
  // 列表打开时先探一下应用地址：探不通就把「打开」换成「地址打不开」
  useEffect(() => { void probeApps(); }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (s.openAppId) closeApp();
      else goHome();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [s.openAppId]);

  const open = s.apps.find((app) => app.id === s.openAppId);
  if (open) return <OpenedApp app={open} narrow={narrow} />;

  const apps = sortApps(s.apps.filter((app) => !s.appsFilter || app.assistantId === s.appsFilter));
  const assistants = s.assistants.filter((a) => s.apps.some((app) => app.assistantId === a.id));
  const countOf = (id: string) => s.apps.filter((app) => app.assistantId === id).length;
  return (
    <main className={`setpage apps-page${narrow ? " narrow" : ""}`}>
      {narrow ? (
        <div className="sethead">
          <button className="hob-icon-btn" title={t("返回")} onClick={goHome}><Icon name="left" size={17} /></button>
          <span className="t">{t("应用")}</span>
        </div>
      ) : (
        <nav className="setnav" aria-label={t("应用")}>
          <SetNavHead title={t("应用")} onBack={goHome} />
          <div className="setnav-scroll">
            <button className={`navrow${s.appsFilter ? "" : " sel"}`} onClick={() => setAppsFilter(null)}>
              <span>{t("全部")}</span>
              <span className="knowledge-count">{s.apps.length || ""}</span>
            </button>
            {assistants.length ? <div className="knowledge-label">{t("来自")}</div> : null}
            {assistants.map((a) => (
              <button key={a.id} className={`navrow${s.appsFilter === a.id ? " sel" : ""}`} onClick={() => setAppsFilter(a.id)}>
                <span>{a.name}</span>
                <span className="knowledge-count">{countOf(a.id)}</span>
              </button>
            ))}
          </div>
        </nav>
      )}
      <section className="apps-main">
        {s.appsError ? <p className="apps-empty">{t("加载失败：{error}", { error: s.appsError })}</p>
          : !s.apps.length ? <p className="apps-empty">{t("还没有应用。")}</p>
          : <div className="apps-list">{apps.map((app) => <AppRow key={app.id} app={app} />)}</div>}
      </section>
    </main>
  );
}

function AppRow({ app }: { app: AppSummary }) {
  const s = useApp();
  const assistant = s.assistants.find((a) => a.id === app.assistantId);
  const address = appAddress(app);
  const off = broken(app, s.appsProbe);
  return (
    <button className="app-row" onClick={() => openApp(app.id)}>
      <span className="app-tile"><Icon name={app.web ? "globe" : "term"} size={18} /></span>
      <span className="app-row-main">
        <span className="app-row-top">
          <span className="app-row-name">{app.name}</span>
          <Status status={app.status} />
        </span>
        <span className="app-row-sub">{app.summary}</span>
        <span className="app-row-meta">
          {assistant ? <Avatar assistantId={assistant.id} sprite={assistant.sprite} size={16} /> : null}
          <span>{assistant?.name ?? app.assistantId}</span>
          {app.web ? <><span aria-hidden="true">·</span>{off ? <span className="app-broken">{t("地址打不开")}</span> : <span className="app-addr">{address}</span>}{app.visitsToday ? <><span aria-hidden="true">·</span><span className="app-visits">{t("今天 {n} 次访问", { n: app.visitsToday })}</span></> : null}{app.web.public ? <span className="app-public">{t("公开")}</span> : null}</> : null}
        </span>
      </span>
      <span className="app-row-since">{app.status === "running" ? upFor(app.since) : ""}</span>
    </button>
  );
}

/**
 * 打开的应用的「数据」：带网页的有今天 / 7 天 / 30 天的访问和人数、最近 14 天的柱状图；
 * 只有后台跑的应用没有访问，只写运行数据（这次运行了多久、7 天重启几次）。
 */
function AppData({ app, stats }: { app: AppSummary; stats: AppStats | null }) {
  if (!stats) return null;
  const web = Boolean(app.web);
  const running = app.status === "running";
  const recent = stats.days.reduce((sum, day) => sum + day.visits, 0);
  const max = Math.max(1, ...stats.days.map((day) => day.visits));
  const note = [
    web && stats.lastVisitAt ? t("最近一次访问 {when}", { when: fmtWhen(stats.lastVisitAt) }) : null,
    web && stats.month.requests
      ? stats.month.errors
        ? t("30 天里请求 {n} 次，出错 {e} 次", { n: stats.month.requests, e: stats.month.errors })
        : t("30 天里请求 {n} 次", { n: stats.month.requests })
      : null,
    running ? t("这次运行了 {time}", { time: upFor(app.since) }) : null,
    t("7 天里重启过 {n} 次", { n: stats.restartsWeek }),
  ].filter((part): part is string => Boolean(part));
  return (
    <>
      <div className="app-stats-t">{t("数据")}</div>
      <div className="app-stats">
        {web ? (
          <div className="app-stats-cols">
            {([
              { key: "today", label: t("今天"), range: stats.today },
              { key: "week", label: t("7 天"), range: stats.week },
              { key: "month", label: t("30 天"), range: stats.month },
            ]).map(({ key, label, range }) => (
              <div key={key} className="app-stat">
                <span className="k">{label}</span>
                <span className="v">{t("{n} 次访问", { n: range.visits })}</span>
                <span className="s">{t("{n} 个人", { n: range.visitors })}</span>
              </div>
            ))}
          </div>
        ) : null}
        <div className="app-stats-note">{note.map((part, index) => <span key={index}>{index ? " · " : null}<span className="app-stats-part">{part}</span></span>)}</div>
        {web ? (recent ? (
          <div className="app-stats-chart">
            <div className="app-stats-chart-t">{t("最近 14 天")}</div>
            <div className="app-stats-bars" role="img" aria-label={t("最近 14 天每天访问 {n} 次", { n: recent })}>
              {stats.days.map((day) => (
                <span
                  key={day.date}
                  className={`app-stats-bar${day.visits ? "" : " empty"}`}
                  style={{ height: `${Math.max(4, Math.round((day.visits / max) * 100))}%` }}
                  title={`${dayText(day.date)} · ${t("{n} 次访问", { n: day.visits })}`}
                />
              ))}
            </div>
          </div>
        ) : <div className="app-stats-empty">{stats.month.visits ? t("最近 14 天没有人访问") : t("还没有人访问过")}</div>) : null}
      </div>
    </>
  );
}

/** 打开的应用：顶上一行是名字、状态和操作；下面是几条事实、数据、网页本身（带网页的）和最近的输出。 */
function OpenedApp({ app, narrow }: { app: AppSummary; narrow: boolean }) {
  const s = useApp();
  const menu = useMenu();
  const assistant = s.assistants.find((a) => a.id === app.assistantId);
  const address = appAddress(app);
  const off = broken(app, s.appsProbe);
  const html = MOCK ? mockAppHtml(app.id) : undefined;
  const running = app.status === "running";
  const copy = () => void copyText(app.url ?? "").then((ok) => setNotice(ok ? t("已复制") : t("复制失败：浏览器不允许写入剪贴板")));
  const split = Boolean(app.web) && !narrow;
  const facts = (
    <div className="app-facts">
      {app.web ? (
        <>
          <div className="app-fact">
            <span className="k">{t("地址")}</span>
            {off ? (
              <span className="v app-broken">{t("地址打不开")}</span>
            ) : (
              <>
                <span className="v app-addr">{address}</span>
                <button className="hob-icon-btn" title={t("复制地址")} aria-label={t("复制地址")} onClick={copy}><Icon name="copy" size={15} /></button>
              </>
            )}
          </div>
          <div className="app-fact">
            <span className="k">{t("谁能打开")}</span>
            <div className="seg app-seg" role="group" aria-label={t("谁能打开")} style={{ "--seg-count": 2, "--seg-index": app.web.public ? 1 : 0 } as React.CSSProperties}>
              <button className={app.web.public ? "" : "on"} onClick={() => void setAppPublic(app.id, false)}>{t("只有我")}</button>
              <button className={app.web.public ? "on" : ""} onClick={() => void setAppPublic(app.id, true)}>{t("任何人")}</button>
            </div>
          </div>
        </>
      ) : null}
      <div className="app-fact">
        <span className="k">{t("负责")}</span>
        <span className="v app-owner">
          {assistant ? <Avatar assistantId={assistant.id} sprite={assistant.sprite} size={20} /> : null}
          {assistant?.name ?? app.assistantId}
        </span>
      </div>
      <div className="app-fact">
        <span className="k">{t("状态")}</span>
        <span className="v">{narrow ? <><Status status={app.status} /><span className="app-fact-sep">·</span></> : null}{statusLine(app)}</span>
      </div>
    </div>
  );
  const frame = app.web ? (
    <div className="app-frame">
      {off ? (
        <div className="app-frame-off app-frame-broken">
          <div className="app-broken-t">{t("地址打不开")}</div>
          <p className="app-frame-why">{brokenWhy(app, s.appsProbe)}</p>
          <button className="hob-btn" onClick={() => openSettingsSection("apps")}>{t("去设置里看怎么配")}</button>
        </div>
      ) : !running ? <p className="app-frame-off">{t("应用没在运行")}</p>
      : !html && !canEmbed(app, hobOrigin()) ? (
        <div className="app-frame-off app-frame-broken">
          <div className="app-broken-t">{t("没法嵌在这里打开")}</div>
          <p className="app-frame-why">{t("应用和 Hob 不在同一个站点，嵌在这里浏览器会拦掉登录状态。")}</p>
          <a className="hob-btn" href={app.url} target="_blank" rel="noreferrer">{t("在新窗口打开")}</a>
        </div>
      ) : (
        <iframe sandbox="allow-scripts allow-forms allow-same-origin" title={app.name} {...(html ? { srcDoc: html } : { src: app.url })} />
      )}
    </div>
  ) : null;
  const output = (
    <>
      <div className="app-log-t">{t("输出")}</div>
      {s.appLog === null ? null : s.appLog.length ? (
        <div className="app-log" role="log">
          {s.appLog.map((line, index) => (
            <div key={index} className={`app-log-line${line.err ? " bad" : ""}`}>
              <time>{clock(new Date(line.at))}</time><span>{line.text}</span>
            </div>
          ))}
        </div>
      ) : <p className="apps-empty">{t("还没有输出。")}</p>}
    </>
  );
  return (
    <main className={`setpage app-open${narrow ? " narrow" : ""}`}>
      <div className="sethead app-open-head">
        <button className="hob-icon-btn" title={t("返回")} aria-label={t("返回")} onClick={closeApp}><Icon name="left" size={17} /></button>
        <span className="t">{app.name}</span>
        {narrow ? null : <Status status={app.status} />}
        <span className="app-open-actions">
          {app.web && off ? (
            <button className="hob-btn app-open-go" title={brokenWhy(app, s.appsProbe)} onClick={() => openSettingsSection("apps")}>
              <Icon name="info" size={15} />{narrow ? null : <span>{t("地址打不开")}</span>}
            </button>
          ) : app.web && running ? (
            <a className="hob-btn app-open-go" href={app.url} target="_blank" rel="noreferrer">
              <Icon name="out" size={15} />{narrow ? null : <span>{t("打开")}</span>}
            </a>
          ) : null}
          <button className="hob-btn app-open-ctl" onClick={() => void controlApp(app.id, running ? "restart" : "start")}>
            {running ? t("重启") : t("启动")}
          </button>
          <button className="hob-icon-btn" title={t("更多")} aria-label={t("更多")} onClick={(event) => menu.toggle("app", event.currentTarget)}>
            <Icon name="more" size={18} />
          </button>
        </span>
      </div>
      {split ? (
        <div className="app-body split">{frame}<div className="app-side">{facts}<AppData app={app} stats={s.appStats} />{output}</div></div>
      ) : (
        <div className="app-body">{facts}<AppData app={app} stats={s.appStats} />{frame}{output}</div>
      )}
      {menu.menu ? createPortal(
        <div className="amenu" ref={menu.box}>
          {running ? <button onClick={() => { menu.close(); void controlApp(app.id, "stop"); }}>{t("停止")}</button> : null}
          <button onClick={() => { menu.close(); void showAppInChat(app); }}>{t("在对话里查看")}</button>
          <button className="danger" onClick={() => { menu.close(); void deleteApp(app.id); }}>{t("删除")}</button>
        </div>,
        document.body,
      ) : null}
    </main>
  );
}

/** 对话里的应用卡：助手启动一个应用时发的那张。内容按 appId 从应用列表实时取，状态变了卡片跟着变。 */
export function AppCard({ appId, fresh, itemId }: { appId: string; fresh: boolean; itemId: string }) {
  const s = useApp();
  const app = s.apps.find((entry) => entry.id === appId);
  if (!app) {
    return (
      <div className={`hov${fresh ? " enter" : ""}`} data-item-id={itemId}>
        <div className="b topiccard gone">{t("应用已删除")}</div>
      </div>
    );
  }
  const html = MOCK ? mockAppHtml(app.id) : undefined;
  const off = broken(app, s.appsProbe);
  const address = appAddress(app);
  const shot = Boolean(app.web) && app.status === "running" && !off && (Boolean(html) || canEmbed(app, hobOrigin()));
  const open = () => openApp(app.id, true);
  return (
    <div className={`hov${fresh ? " enter" : ""}`} data-item-id={itemId}>
      <div className="b appcard" role="button" tabIndex={0} onClick={open} onKeyDown={(event) => { if (event.key === "Enter") open(); }}>
        {shot ? (
          <div className="appcard-shot" aria-hidden="true">
            <iframe tabIndex={-1} sandbox={html ? "" : "allow-scripts allow-forms allow-same-origin"} title="" {...(html ? { srcDoc: html } : { src: app.url })} />
          </div>
        ) : null}
        <div className="appcard-main">
          <span className="app-tile"><Icon name={app.web ? "globe" : "term"} size={18} /></span>
          <span className="appcard-text">
            <span className="appcard-name">{app.name}</span>
            <span className={`appcard-sub${app.web && !off ? " app-addr" : ""}${off ? " app-broken" : ""}`}>{app.web ? (off ? t("地址打不开") : address) : app.last?.text ?? app.summary}</span>
          </span>
          <Status status={app.status} />
        </div>
      </div>
    </div>
  );
}

/** 助手资料栏里「应用」那一栏：这个助手负责的应用，点开进应用页。 */
export function AssistantApps({ assistantId }: { assistantId: string }) {
  const s = useApp();
  const apps = sortApps(s.apps.filter((app) => app.assistantId === assistantId));
  return (
    <>
      {apps.map((app) => (
        <DetailRow
          key={app.id}
          leading={<Icon name={app.web ? "globe" : "term"} size={18} />}
          title={app.name}
          detail={<><Status status={app.status} />{app.web ? (broken(app, s.appsProbe) ? <span className="app-broken"> · {t("地址打不开")}</span> : <span className="app-addr"> · {appAddress(app)}</span>) : null}</>}
          onClick={() => openApp(app.id, true)}
        />
      ))}
    </>
  );
}
