// 应用：助手替用户挂着的后台进程。带网页的从 Hob 自己的域名 /apps/<id>/ 打开，其余只在后台跑，看状态和输出。
import { useEffect } from "react";
import { createPortal } from "react-dom";
import { t } from "../../../shared/i18n.ts";
import type { AppStatus, AppSummary } from "../../../shared/types.ts";
import { copyText } from "../clipboard.ts";
import { Icon } from "../icons.tsx";
import { MOCK_HOST, mockAppHtml } from "../mock-apps.ts";
import { Avatar } from "../sprites.tsx";
import {
  MOCK, closeApp, controlApp, deleteApp, goHome, openApp, setAppPublic, setAppsFilter, setNotice, showAppInChat, useApp,
} from "../store.ts";
import { clock, fmtWhen } from "../util.ts";
import { DetailRow } from "./DetailRow.tsx";
import { SetNavHead } from "./SettingsParts.tsx";
import { useMenu } from "./use-menu.ts";

/** 应用的网址，不带协议：hob.example.com/apps/daka */
export function appAddress(id: string): string {
  const host = MOCK ? MOCK_HOST : typeof location === "undefined" ? "" : location.host;
  return `${host}/apps/${id}`;
}

/** 跑了多久：「12 分钟」「5 小时」「3 天」。 */
function upFor(since: string, now = Date.now()): string {
  const mins = Math.max(1, Math.round((now - new Date(since).getTime()) / 60000));
  if (mins < 60) return t("{n} 分钟", { n: mins });
  if (mins < 24 * 60) return t("{n} 小时", { n: Math.floor(mins / 60) });
  return t("{n} 天", { n: Math.floor(mins / 1440) });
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
          {app.web ? <><span aria-hidden="true">·</span><span className="app-addr">{appAddress(app.id)}</span>{app.web.public ? <span className="app-public">{t("公开")}</span> : null}</> : null}
        </span>
      </span>
      <span className="app-row-since">{app.status === "running" ? upFor(app.since) : ""}</span>
    </button>
  );
}

/** 打开的应用：顶上一行是名字、状态和操作；下面是几条事实、网页本身（带网页的）和最近的输出。 */
function OpenedApp({ app, narrow }: { app: AppSummary; narrow: boolean }) {
  const s = useApp();
  const menu = useMenu();
  const assistant = s.assistants.find((a) => a.id === app.assistantId);
  const address = appAddress(app.id);
  const html = MOCK ? mockAppHtml(app.id) : undefined;
  const running = app.status === "running";
  const copy = () => void copyText(`https://${address}`).then((ok) => setNotice(ok ? t("已复制") : t("复制失败：浏览器不允许写入剪贴板")));
  const split = Boolean(app.web) && !narrow;
  const facts = (
    <div className="app-facts">
      {app.web ? (
        <>
          <div className="app-fact">
            <span className="k">{t("地址")}</span>
            <span className="v app-addr">{address}</span>
            <button className="hob-icon-btn" title={t("复制地址")} aria-label={t("复制地址")} onClick={copy}><Icon name="copy" size={15} /></button>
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
      {running ? (
        <iframe sandbox="allow-scripts allow-forms" title={app.name} {...(html ? { srcDoc: html } : { src: `/apps/${app.id}/` })} />
      ) : <p className="app-frame-off">{t("应用没在运行")}</p>}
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
          {app.web && running ? (
            <a className="hob-btn app-open-go" href={`/apps/${app.id}/`} target="_blank" rel="noreferrer">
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
        <div className="app-body split">{frame}<div className="app-side">{facts}{output}</div></div>
      ) : (
        <div className="app-body">{facts}{frame}{output}</div>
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
  const open = () => openApp(app.id);
  return (
    <div className={`hov${fresh ? " enter" : ""}`} data-item-id={itemId}>
      <div className="b appcard" role="button" tabIndex={0} onClick={open} onKeyDown={(event) => { if (event.key === "Enter") open(); }}>
        {app.web && app.status === "running" ? (
          <div className="appcard-shot" aria-hidden="true">
            <iframe tabIndex={-1} sandbox="" title="" {...(html ? { srcDoc: html } : { src: `/apps/${app.id}/` })} />
          </div>
        ) : null}
        <div className="appcard-main">
          <span className="app-tile"><Icon name={app.web ? "globe" : "term"} size={18} /></span>
          <span className="appcard-text">
            <span className="appcard-name">{app.name}</span>
            <span className={`appcard-sub${app.web ? " app-addr" : ""}`}>{app.web ? appAddress(app.id) : app.last?.text ?? app.summary}</span>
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
          detail={<><Status status={app.status} />{app.web ? <span className="app-addr"> · {appAddress(app.id)}</span> : null}</>}
          onClick={() => openApp(app.id)}
        />
      ))}
    </>
  );
}
