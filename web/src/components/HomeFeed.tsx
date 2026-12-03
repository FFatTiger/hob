// 电脑首页输入框下面：等你、此刻、今天、应用。
// 不做成一行行的卡片：一次只摆一个问题、大字；在忙的助手站成一排，头像下面是它此刻那一步；
// 今天是一根时间轴；应用是缩略图。标签挂在内容左边的空白里，内容本身不加底色和框。
// 数据都是现有状态里已经有的（审批、任务、定时、应用），不另开接口。
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { t } from "../../../shared/i18n.ts";
import type { ActivityLine, AppSummary, Approval, AssistantTopicSummary, GroupSummary, Job } from "../../../shared/types.ts";
import { homeFeed, homeSuggestions, placeText, type HomeUpcoming } from "../home.ts";
import { Icon } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";
import { answer, jumpToApproval, openApp, openJob, openRoutine, useApp } from "../store.ts";
import { clock, fmtElapsed } from "../util.ts";
import { AppShot } from "./Apps.tsx";
import { examples } from "./Chat.tsx";
import { openJobRow } from "./HomeSections.tsx";
import { activityParts } from "./Panel.tsx";

/** 首页能直接答完的卡：单选、不是登录卡、不是多问题、不是「谁能打开」这种确认卡。 */
function answerHere(approval: Approval): boolean {
  return !approval.login && !approval.app && !approval.questions?.length && approval.options.length > 0;
}

/** 在哪：群名或话题名；助手的主对话没有地名，就不写。 */
function askWhere(approval: Approval, groups: GroupSummary[], topics: AssistantTopicSummary[]): string {
  if (approval.groupId) return placeText(groups, approval.groupId);
  if (approval.topicId) return topics.find((topic) => topic.id === approval.topicId)?.name ?? "";
  return "";
}

function jobWhere(job: Job, groups: GroupSummary[], topics: AssistantTopicSummary[]): string {
  if (job.groupId) return placeText(groups, job.groupId);
  if (job.topicId) return topics.find((topic) => topic.id === job.topicId)?.name ?? "";
  return "";
}

/** 一段：左边空白里挂一个小标签，右边是内容。 */
function Band({ label, aside, children, className = "" }: { label: string; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`hb ${className}`} data-band={label}>
      <div className="hb-label">{label}{aside ? <span className="hb-aside">{aside}</span> : null}</div>
      <div className="hb-body">{children}</div>
    </section>
  );
}

/** 等你：一次只摆一个问题，大字；还有别的就在右上角翻。 */
function Asks({ asks }: { asks: Approval[] }) {
  const s = useApp();
  const [index, setIndex] = useState(0);
  const at = Math.min(index, asks.length - 1);
  const approval = asks[at]!;
  const owner = s.assistants.find((a) => a.id === approval.assistantId);
  const where = askWhere(approval, s.groups, s.assistantTopics ?? []);
  return (
    <Band label={t("等你")} className="hb-ask">
      <div className="hq-head">
        <Avatar assistantId={approval.assistantId} sprite={owner?.sprite ?? "hob"} size={22} />
        <span className="hq-who">{owner?.name ?? approval.assistantId}</span>
        {where ? <span className="hq-where">{where}</span> : null}
        {asks.length > 1 ? (
          <span className="hq-pager">
            <button aria-label={t("上一个")} disabled={at === 0} onClick={() => setIndex(at - 1)}><Icon name="left" size={14} /></button>
            <span>{at + 1} / {asks.length}</span>
            <button aria-label={t("下一个")} disabled={at === asks.length - 1} onClick={() => setIndex(at + 1)}><Icon name="chev" size={14} /></button>
          </span>
        ) : null}
      </div>
      <div className="hq-title" key={approval.id}>{approval.title}</div>
      {answerHere(approval) ? (
        <div className="hq-opts" data-approval={approval.id}>
          {approval.options.map((option) => (
            <button key={option.key} className="hq-opt" onClick={() => void answer(approval.id, { key: option.key })}>{option.label}</button>
          ))}
        </div>
      ) : (
        <div className="hq-opts" data-approval={approval.id}>
          <button className="hq-opt go" onClick={() => void jumpToApproval(approval.id)}>{t("去回答")}<Icon name="chev" size={13} /></button>
        </div>
      )}
    </Band>
  );
}

/** 最近一步：换了一行就淡入；末尾一个橙色光标，和右栏的实时过程一个样子。 */
function Step({ line }: { line: ActivityLine | undefined }) {
  const key = line ? `${line.at}|${line.verb}|${line.text}` : "";
  const [shown, setShown] = useState(key);
  const [fade, setFade] = useState(false);
  useEffect(() => {
    if (shown === key) return;
    setShown(key);
    setFade(true);
    const timer = setTimeout(() => setFade(false), 600);
    return () => clearTimeout(timer);
  }, [key, shown]);
  const [verb, text] = line ? activityParts(line) : ["", t("准备中")];
  return (
    <span className={`hp-step${fade ? " fade" : ""}`}>
      {verb ? <span className="hp-verb">{verb}</span> : null}
      <span className="hp-text">{text}</span>
      <span className="hp-cur" aria-hidden="true" />
    </span>
  );
}

/** 此刻：在跑的任务，一人一列——头像、任务名、此刻那一步。多了收成「+N」。 */
const PEOPLE_SHOWN = 4;
function Live({ jobs, now }: { jobs: Job[]; now: number }) {
  const s = useApp();
  const shown = jobs.slice(0, PEOPLE_SHOWN);
  const rest = jobs.length - shown.length;
  return (
    <Band label={t("此刻")} aside={jobs.length > 1 ? String(jobs.length) : undefined} className="hb-live">
      <div className="hp-row">
        {shown.map((job) => {
          const owner = s.assistants.find((a) => a.id === job.assistantId);
          const where = jobWhere(job, s.groups, s.assistantTopics ?? []);
          return (
            <button key={job.id} className="hp" onClick={() => openJobRow(job, owner, s.groups, s.assistantTopics ?? [])} title={[owner?.name, where, job.title].filter(Boolean).join(" · ")}>
              <span className="hp-top">
                <Avatar assistantId={job.assistantId} sprite={owner?.sprite ?? "hob"} size={40} motion="peek" />
                <span className="hp-time">{fmtElapsed(job.startedAt ?? job.createdAt, now)}</span>
              </span>
              <span className="hp-title">{job.title}</span>
              <span className="hp-who">{[owner?.name ?? job.assistantName, where].filter(Boolean).join(" · ")}</span>
              <Step line={job.activity.at(-1)} />
            </button>
          );
        })}
        {rest > 0 ? (
          <button className="hp hp-rest" onClick={() => openJob(jobs[PEOPLE_SHOWN]!.id)}>
            <span className="hp-more">+{rest}</span>
            <span className="hp-who">{t("还有 {n} 件在做", { n: rest })}</span>
          </button>
        ) : null}
      </div>
    </Band>
  );
}

const HOUR = 3_600_000;

/** 今天：一根线，做完的是实心点，还要跑的定时是空心点，「现在」是一个橙点；最近做完和下一个定时在线上方写出来。
 *  线只画今天有事的那一段：从最早那件事的前一个钟头，到最晚那件事（或现在往后 3 个钟头）的后一个钟头。 */
function Today({ done, upcoming, now }: { done: Job[]; upcoming: HomeUpcoming[]; now: number }) {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const doneAt = (job: Job) => new Date(job.endedAt ?? job.createdAt).getTime();
  const points = [...done.map(doneAt), ...upcoming.map((item) => item.at), now];
  const first = Math.max(0, Math.floor((Math.min(...points) - midnight) / HOUR) - 1);
  const lastHour = Math.min(24, Math.ceil((Math.max(...points, now + 3 * HOUR) - midnight) / HOUR) + 1);
  const from = midnight + first * HOUR;
  const to = midnight + lastHour * HOUR;
  const pct = (at: number) => (Math.min(Math.max(at, from), to) - from) / (to - from) * 100;
  const x = (at: number) => `${pct(at)}%`;
  const step = lastHour - first <= 8 ? 2 : lastHour - first <= 14 ? 3 : 6;
  const ticks: number[] = [];
  for (let hour = first; hour <= lastHour; hour += 1) if (hour === first || hour === lastHour || (hour % step === 0 && hour - first >= step / 2 && lastHour - hour >= step / 2)) ticks.push(hour);
  const last = done[0];
  const next = upcoming[0];
  // 旗子在点的右边展开，靠右边的往左展开；两面挨得近，往右展开时抬高早的那面、往左展开时抬高晚的那面，竖线不会穿过另一面的字
  const lastAt = last ? pct(doneAt(last)) : 0;
  const nextAt = next ? pct(next.at) : 0;
  const lastEnd = lastAt > 70;
  const nextEnd = nextAt > 70;
  const span = (at: number, end: boolean): [number, number] => (end ? [at - 32, at] : [at, at + 32]);
  const [a0, a1] = span(lastAt, lastEnd);
  const [b0, b1] = span(nextAt, nextEnd);
  const crowded = Boolean(last && next) && a0 < b1 && b0 < a1;
  const lastUp = crowded && (lastEnd ? lastAt > nextAt : lastAt <= nextAt);
  const flag = (at: number, end: boolean, text: ReactNode, onClick: () => void, up: boolean) => (
    <button className={`ht-flag${end ? " end" : ""}${up ? " up" : ""}`} style={{ "--x": `${at}%` } as CSSProperties} onClick={onClick}>{text}</button>
  );
  return (
    <Band label={t("今天")} aside={done.length ? t("做完 {n} 件", { n: done.length }) : undefined} className="hb-today">
      <div className={`ht${crowded ? " tall" : ""}`}>
        <div className="ht-flags">
          {last ? flag(lastAt, lastEnd, <><span className="ht-time">{clock(new Date(doneAt(last)))}</span>{last.title}</>, () => openJob(last.id), lastUp) : null}
          {next ? flag(nextAt, nextEnd, <><span className="ht-time">{clock(new Date(next.at))}</span>{next.routine.name}</>, () => openRoutine(next.routine.id), crowded && !lastUp) : null}
        </div>
        <div className="ht-line" style={{ "--now": x(now) } as CSSProperties}>
          {done.map((job) => (
            <button key={job.id} className="ht-dot done" style={{ left: x(doneAt(job)) }} title={`${clock(new Date(doneAt(job)))} ${job.title}`} onClick={() => openJob(job.id)} />
          ))}
          {upcoming.map((item) => (
            <button key={item.routine.id} className="ht-dot next" style={{ left: x(item.at) }} title={`${clock(new Date(item.at))} ${item.routine.name}`} onClick={() => openRoutine(item.routine.id)} />
          ))}
          <span className="ht-now" style={{ left: x(now) }} title={t("现在")} />
        </div>
        <div className="ht-ticks">
          {ticks.map((hour) => <span key={hour} style={{ left: x(midnight + hour * 3_600_000) }}>{`${String(hour).padStart(2, "0")}:00`}</span>)}
        </div>
      </div>
    </Band>
  );
}

/** 应用：有网页的放缩略图，没网页的一个终端图标；下面名字和今天的访问。 */
function Apps({ apps }: { apps: AppSummary[] }) {
  return (
    <Band label={t("应用")} className="hb-apps">
      <div className="ha-row">
        {apps.map((app) => (
          <button key={app.id} className="ha" onClick={() => openApp(app.id)} title={app.summary}>
            <span className="ha-frame">
              <AppShot app={app} className="ha-shot" />
              <Icon name={app.web ? "globe" : "term"} size={20} />
            </span>
            <span className="ha-name"><span className={`ha-dot ${app.status}`} aria-hidden="true" />{app.name}</span>
            {app.visitsToday ? <span className="ha-sub">{t("今天 {n} 次访问", { n: app.visitsToday })}</span> : null}
          </button>
        ))}
      </div>
    </Band>
  );
}

/** 什么都没有的时候：三句可以照着说的话，点了填进输入框（不直接发出去）。 */
function Hints({ onPick }: { onPick: (text: string) => void }) {
  const s = useApp();
  return (
    <Band label={t("试试")} className="hb-hints">
      {homeSuggestions(s.assistants, examples()).map((text) => (
        <button key={text} className="hh" onClick={() => onPick(text)}>
          <span>{text}</span>
          <Icon name="send" size={13} />
        </button>
      ))}
    </Band>
  );
}

/** 输入框下面的几段，顺序固定：等你、此刻、今天、应用；哪段没内容就不出现。 */
export function HomeFeed({ onPick }: { onPick: (text: string) => void }) {
  const s = useApp();
  const now = Date.now();
  const feed = homeFeed(s, now);
  if (feed.empty) return <div className="hfeed"><Hints onPick={onPick} /></div>;
  return (
    <div className="hfeed">
      {feed.asks.length ? <Asks asks={feed.asks} /> : null}
      {feed.live.length ? <Live jobs={feed.live} now={now} /> : null}
      {feed.done.length || feed.routines.length ? <Today done={feed.done} upcoming={feed.routines} now={now} /> : null}
      {feed.apps.length ? <Apps apps={feed.apps} /> : null}
    </div>
  );
}
