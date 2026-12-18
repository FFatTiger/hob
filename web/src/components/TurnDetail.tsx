// 单轮回复的执行过程（桌面右侧宽抽屉 / 手机全屏），样式与步骤渲染复用任务详情。
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import { Icon } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";
import { useLeave } from "../motion.ts";
import { groupThinking } from "../steps.ts";
import {
  closePanelPages,
  loadTurnTranscript,
  shallow,
  togglePreviewFull,
  turnKey,
  useAppSelect,
  type PanelPage,
  type State,
} from "../store.ts";
import { fmtDuration, fmtWhen } from "../util.ts";
import { PanelHead } from "./PanelHead.tsx";
import { EmptyState } from "./EmptyState.tsx";
import { ErrorState } from "./ErrorState.tsx";
import { DelayedSkeleton } from "./Skeleton.tsx";
import { JOB_STATUS, StatusTag } from "./status-meta.tsx";
import { ContextMeter } from "./ContextMeter.tsx";
import { Step, ThinkingLive } from "./JobDetail.tsx";

/** 超过该时长无新步骤推进时，底部状态转为提醒色。 */
const STALE_FOOT_MS = 2 * 60_000;

const pickNoopTop = (): PanelPage | undefined => undefined;
const pickTopPanel = (s: State): PanelPage | undefined => s.panelStack.at(-1);

export const TurnOverlay = memo(function TurnOverlay({
  embedded = false,
  page,
  leaving = false,
}: {
  embedded?: boolean;
  page?: PanelPage;
  leaving?: boolean;
}) {
  const storeTop = useAppSelect(page ? pickNoopTop : pickTopPanel);
  const top = page ?? storeTop;
  const detail = top?.kind === "turn" ? top : null;
  const presence = useLeave(Boolean(detail), 180);
  const last = useRef(detail);
  if (detail) last.current = detail;

  const shown = detail ?? last.current;
  if (!presence.mounted || !shown) return null;
  return (
    <div className={`${embedded ? "jd-embedded" : "jd-overlay"}${presence.leaving ? " leaving" : ""}`} onClick={embedded ? undefined : closePanelPages}>
      <div className="jd" onClick={(event) => event.stopPropagation()}>
        <TurnDetail
          key={`${shown.groupId ?? ""}:${shown.assistantId}:${shown.topicId ?? ""}:${shown.itemId ?? "current"}`}
          assistantId={shown.assistantId}
          groupId={shown.groupId}
          topicId={shown.topicId}
          itemId={shown.itemId}
          full={page ? Boolean(shown.full) : undefined}
          frozen={leaving || presence.leaving}
        />
      </div>
    </div>
  );
}, (prev, next) => {
  if (next.leaving) return true;
  return prev.embedded === next.embedded && prev.page === next.page && prev.leaving === next.leaving;
});

const TurnDetail = memo(function TurnDetail({
  assistantId,
  groupId,
  topicId,
  itemId,
  full: fullProp,
}: {
  assistantId: string;
  groupId?: string;
  topicId?: string;
  itemId?: string;
  full?: boolean;
  frozen?: boolean;
}) {
  const key = turnKey(assistantId, itemId, { topicId, groupId });
  const pick = useCallback(
    (s: State) => {
      const top = s.panelStack.at(-1);
      const turn = s.turns[key];
      const ownerId = assistantId || turn?.assistantId || "";
      // 这段会话现在是不是在压缩上下文：跟着活动状态走（刷新后从概要恢复，之后跟事件）
      const activity = groupId
        ? s.groupActivity[groupId]?.[assistantId]
        : topicId
          ? s.assistantTopics.find((topic) => topic.id === topicId)?.activity
          : s.assistants.find((a) => a.id === ownerId)?.activity;
      return {
        turn,
        loading: Boolean(s.turnLoading[key]),
        error: s.turnErrors[key] ?? null,
        owner: ownerId ? s.assistants.find((a) => a.id === ownerId) : undefined,
        full: fullProp !== undefined ? fullProp : Boolean(top?.kind === "turn" && top.full),
        compacting: activity?.state === "compacting",
      };
    },
    [key, assistantId, groupId, topicId, fullProp],
  );
  const { turn, loading, error, owner, full, compacting } = useAppSelect(pick, shallow);

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!turn?.running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [turn?.running]);

  const timeline = turn ? groupThinking(turn.steps) : undefined;
  const stepCount = timeline ? timeline.rows.length : (turn?.toolCount ?? 0);
  const elapsedMs = turn
    ? turn.running
      ? Math.max(0, now - Date.parse(turn.startedAt))
      : turn.durationMs
    : undefined;

  const lastAt = turn?.lastStepAt ?? turn?.startedAt;
  const idleMs = turn?.running && lastAt ? Math.max(0, now - Date.parse(lastAt)) : 0;
  const idleMins = Math.floor(idleMs / 60_000);
  const stale = Boolean(turn?.running && idleMs >= STALE_FOOT_MS);

  return (
    <>
      <PanelHead className="jdhead" title={<span className="t">{t("执行过程")}</span>} close>
        <button className="hob-icon-btn fp-act fp-wide-btn" title={t("切换全宽")} onClick={togglePreviewFull}>
          <Icon name={full ? "shrink" : "expand"} size={17} />
        </button>
      </PanelHead>
      <div className="jdbody">
        {!turn && loading ? (
          <DelayedSkeleton kind="list" compact count={5} />
        ) : !turn && error ? (
          <ErrorState
            size="compact"
            title={t("无法加载执行过程")}
            error={error}
            onRetry={() => void loadTurnTranscript(assistantId, itemId, { topicId, groupId })}
          />
        ) : !turn ? (
          <EmptyState size="compact" icon="tasks" title={t("还没有执行步骤")} />
        ) : (
          <>
            <div className="jd-meta turn-meta">
              <StatusTag meta={JOB_STATUS[turn.running ? "running" : "done"]} />
              {owner ? (
                <span className="jd-owner">
                  <Avatar assistantId={owner.id} sprite={owner.sprite} size={16} />
                  {owner.name}
                </span>
              ) : null}
              <span>{fmtWhen(turn.startedAt)}</span>
              {elapsedMs !== undefined ? <span>{t("用时 {duration}", { duration: fmtDuration(elapsedMs) })}</span> : null}
              <span>{t("{n} 步", { n: stepCount })}</span>
            </div>
            <ContextMeter percent={turn.contextPercent} compacting={compacting} />
            <div className="lbl">{t("执行过程")}</div>
            <div className="jd-timeline">
              {timeline && (timeline.rows.length || timeline.thinking) ? (
                <>
                  {timeline.rows.map((step) => <Step key={step.id} step={step} cwd={turn.cwd} />)}
                  {timeline.thinking ? <ThinkingLive text={timeline.thinking} /> : null}
                </>
              ) : (
                <EmptyState size="compact" icon="tasks" title={t("还没有执行步骤")} />
              )}
            </div>
          </>
        )}
      </div>
      {turn?.running ? (
        <div className={`jd-foot turn-foot${stale ? " stale" : ""}`}>
          <Icon name={stale ? "alert" : "clock"} size={14} />
          <span>{idleMins >= 1 ? t("上一步 {n} 分钟前", { n: idleMins }) : t("上一步 刚刚")}</span>
        </div>
      ) : null}
    </>
  );
}, (prev, next) => {
  if (next.frozen) return true;
  return (
    prev.assistantId === next.assistantId &&
    prev.groupId === next.groupId &&
    prev.topicId === next.topicId &&
    prev.itemId === next.itemId &&
    prev.full === next.full &&
    prev.frozen === next.frozen
  );
});
