// 电脑首页输入框下面那几块：等你确认、正在做、今天、应用。
// 数据都是现有状态里已经有的（审批、任务、定时、应用），不另开接口；左栏列过的东西这里只挑看不出来的部分。
import { useEffect, useState, type ReactNode } from "react";
import { t } from "../../../shared/i18n.ts";
import type { ActivityLine, AppSummary, Approval, AssistantTopicSummary, GroupSummary, Job } from "../../../shared/types.ts";
import { ASKS_SHOWN, firstLine, homeFeed, homeSuggestions, placeText } from "../home.ts";
import { Icon } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";
import { answer, jumpToApproval, openApp, openFilePreview, openJob, useApp } from "../store.ts";
import { clock, fmtElapsed } from "../util.ts";
import { examples } from "./Chat.tsx";
import { openJobRow } from "./HomeSections.tsx";
import { activityParts } from "./Panel.tsx";
import { jobStatusMeta } from "./status-meta.tsx";

/** 首页能直接答完的卡：单选、不是登录卡、不是多问题、不是「谁能打开」这种确认卡。 */
function answerHere(approval: Approval): boolean {
  return !approval.login && !approval.app && !approval.questions?.length && approval.options.length > 0;
}

/** 在哪：提卡的助手名后面接群名或话题名；助手的主对话没有地名，就不写。 */
function askWhere(approval: Approval, groups: GroupSummary[], topics: AssistantTopicSummary[]): string {
  if (approval.groupId) return placeText(groups, approval.groupId);
  if (approval.topicId) return topics.find((topic) => topic.id === approval.topicId)?.name ?? "";
  return "";
}

/** 第一行：头像、名字、在哪；右边可以放时间这类东西。 */
function Head({ name, assistantId, sprite, where, children }: { name: string; assistantId: string; sprite?: string; where: string; children?: ReactNode }) {
  return (
    <div className="hcard-head">
      <Avatar assistantId={assistantId} sprite={sprite ?? "hob"} size={20} />
      <span className="hname">{name}</span>
      {where ? <><span className="hdot">·</span><span className="hwhere">{where}</span></> : null}
      {children}
    </div>
  );
}

/** 最近一步活动：换了一行就淡入，别的动效都不用。 */
function Activity({ line }: { line: ActivityLine | undefined }) {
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
  if (!line) return null;
  const [verb, text] = activityParts(line);
  return <span className={`hlive-act${fade ? " fade" : ""}`}><span className="hverb">{verb}</span>{text}</span>;
}

function AskCard({ approval }: { approval: Approval }) {
  const s = useApp();
  const owner = s.assistants.find((a) => a.id === approval.assistantId);
  const where = askWhere(approval, s.groups, s.assistantTopics ?? []);
  return (
    <div className="hcard hask" data-approval={approval.id}>
      <Head name={owner?.name ?? approval.assistantId} assistantId={approval.assistantId} sprite={owner?.sprite} where={where} />
      <div className="hask-t">{approval.title}</div>
      {answerHere(approval) ? (
        <div className="hask-opts">
          {approval.options.map((option) => (
            <button key={option.key} className="hopt" onClick={() => void answer(approval.id, { key: option.key })}>{option.label}</button>
          ))}
        </div>
      ) : (
        <button className="hlink" onClick={() => void jumpToApproval(approval.id)}>{t("去回答")}<Icon name="chev" size={13} /></button>
      )}
    </div>
  );
}

function LiveCard({ job, now }: { job: Job; now: number }) {
  const s = useApp();
  const owner = s.assistants.find((a) => a.id === job.assistantId);
  const where = job.groupId ? placeText(s.groups, job.groupId) : job.topicId ? (s.assistantTopics ?? []).find((topic) => topic.id === job.topicId)?.name ?? "" : "";
  const status = jobStatusMeta(job, s.jobs);
  return (
    <button
      className="hcard hlive"
      onClick={() => openJobRow(job, owner, s.groups, s.assistantTopics ?? [])}
      title={t("打开任务")}
    >
      <Head name={owner?.name ?? job.assistantName ?? job.assistantId} assistantId={job.assistantId} sprite={owner?.sprite} where={where}>
        <span className="htime">{fmtElapsed(job.startedAt ?? job.createdAt, now)}</span>
      </Head>
      <div className="hlive-t">
        <span>{job.title}</span>
        {job.status === "running" ? null : <span className="hbadge">{status.text}</span>}
      </div>
      <Activity line={job.activity.at(-1)} />
    </button>
  );
}

function fileName(path: string): string {
  return path.split("/").pop() ?? path;
}

/** 今天做完的一条：任务名和它交出来的文件；没有文件就写结果的第一句。 */
function DoneCard({ job }: { job: Job }) {
  const files = job.files ?? [];
  const shown = files.slice(0, 3);
  return (
    <div className="hcard hdone">
      <div className="hcard-head">
        <button className="hdone-t" onClick={() => openJob(job.id)}>{job.title}</button>
        <span className="htime">{clock(new Date(job.endedAt ?? job.createdAt))}</span>
      </div>
      {shown.length ? (
        <div className="hdone-files">
          {shown.map((path) => (
            <button key={path} className="hfile" title={path} onClick={() => openFilePreview(path)}>
              <Icon name="file" size={13} /><span className="hfile-name">{fileName(path)}</span>
            </button>
          ))}
          {files.length > shown.length ? <span className="hfile rest">+{files.length - shown.length}</span> : null}
        </div>
      ) : (
        <div className="hdone-sum">{firstLine(job.summary) || t("没有写结果")}</div>
      )}
    </div>
  );
}

function AppTile({ app }: { app: AppSummary }) {
  return (
    <button className="hcard happ" onClick={() => openApp(app.id)} title={app.summary}>
      <Icon name={app.web ? "globe" : "term"} size={14} />
      <span className={`happ-dot ${app.status}`} aria-hidden="true" />
      <span className="happ-name">{app.name}</span>
      {app.visitsToday ? <span className="happ-visits">{t("{n} 次访问", { n: app.visitsToday })}</span> : null}
    </button>
  );
}

/** 什么都没有的时候：三条可以照着说的话，点了填进输入框（不直接发出去）。 */
function EmptyHints({ onPick }: { onPick: (text: string) => void }) {
  const s = useApp();
  return (
    <section className="hsec">
      <div className="hsec-t">{t("可以这样跟我说")}</div>
      <div className="hsec-body">
        {homeSuggestions(s.assistants, examples()).map((text) => (
          <button key={text} className="hcard hsug" onClick={() => onPick(text)}>{text}</button>
        ))}
      </div>
    </section>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="hsec">
      <div className="hsec-t">{title}</div>
      {children}
    </section>
  );
}

/**
 * 输入框下面的四块，顺序固定：等你确认、正在做、今天、应用；哪块没内容就不显示。
 * 内容多时跟着首页一起滚，问候和输入框不固定在中间。
 */
export function HomeFeed({ onPick }: { onPick: (text: string) => void }) {
  const s = useApp();
  const [expanded, setExpanded] = useState(false);
  const now = Date.now();
  const feed = homeFeed(s, now);
  if (feed.empty) return <div className="hfeed"><EmptyHints onPick={onPick} /></div>;
  const hiddenAsks = feed.asks.length - ASKS_SHOWN;
  const asks = expanded ? feed.asks : feed.asks.slice(0, ASKS_SHOWN);
  return (
    <div className="hfeed">
      {asks.length ? (
        <Section title={t("等你确认")}>
          <div className="hsec-body">
            {asks.map((approval) => <AskCard key={approval.id} approval={approval} />)}
          </div>
          {hiddenAsks > 0 ? (
            <button className="hmore" onClick={() => setExpanded(!expanded)}>
              {expanded ? t("收起") : <>{t("还有 {n} 条", { n: hiddenAsks })}<Icon name="down" size={12} /></>}
            </button>
          ) : null}
        </Section>
      ) : null}

      {feed.live.length ? (
        <Section title={t("正在做")}>
          <div className={`hsec-body hgrid${feed.live.length > 4 ? " two" : ""}`}>
            {feed.live.map((job) => <LiveCard key={job.id} job={job} now={now} />)}
          </div>
        </Section>
      ) : null}

      {feed.done.length || feed.routines.length ? (
        <Section title={t("今天")}>
          {feed.done.length ? (
            <div className="hsec-body">
              {feed.done.map((job) => <DoneCard key={job.id} job={job} />)}
            </div>
          ) : null}
          {feed.routines.length ? (
            <div className="hupcoming">
              {feed.routines.map((item) => (
                <div className="hroutine" key={item.routine.id}>
                  <Icon name="clock" size={12} />
                  <span className="hroutine-time">{clock(new Date(item.at))}</span>
                  <span className="hroutine-name">{item.routine.name}</span>
                </div>
              ))}
            </div>
          ) : null}
        </Section>
      ) : null}

      {feed.apps.length ? (
        <Section title={t("应用")}>
          <div className="hsec-body happs">
            {feed.apps.map((app) => <AppTile key={app.id} app={app} />)}
          </div>
        </Section>
      ) : null}
    </div>
  );
}
