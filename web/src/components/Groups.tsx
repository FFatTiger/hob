// 群里到处要用的东西：成员头像叠成一簇、置顶里的群头像、左栏的群行（可展开成员）。
// 群聊页在 Chat.tsx / Items.tsx，右栏群信息在 Panel.tsx，建群在 GroupCreate.tsx。
import type { CSSProperties } from "react";
import { createPortal } from "react-dom";
import type { AssistantSummary, GroupSummary } from "../../../shared/types.ts";
import { plainText } from "../../../shared/plain-text.ts";
import { Icon } from "../icons.tsx";
import { Avatar, markIcon, type AvatarMark } from "../sprites.tsx";
import { fmtList } from "../util.ts";
import { openGroup, shallow, useAppSelect, type State } from "../store.ts";
import type { GroupRowData } from "../home.ts";
import { useRowToPin, type PinDragTarget } from "./PinDrag.ts";
import { t } from "../../../shared/i18n.ts";

const pickAssistants = (s: State) => ({ assistants: s.assistants });
const pickGroupRow = (s: State) => ({ assistants: s.assistants, groupPrefs: s.groupPrefs });

/** 群的成员助手，群主排第一（叠放时在最上面）；归档了的助手不在里面。 */
export function membersOf(g: GroupSummary, assistants: AssistantSummary[]): AssistantSummary[] {
  const list = g.members.map((id) => assistants.find((a) => a.id === id)).filter((a): a is AssistantSummary => Boolean(a));
  return [...list.filter((a) => a.id === g.ownerId), ...list.filter((a) => a.id !== g.ownerId)];
}

/** 成员头像叠成一簇：群主在中间的上方，另两个在下面两角；两个人就并排，一个人居中。 */
export function GroupCluster({ g, assistants, size, mark }: { g: GroupSummary; assistants: AssistantSummary[]; size: number; mark?: AvatarMark }) {
  const list = membersOf(g, assistants).slice(0, 3);
  const inner = Math.round(size * 0.6);
  const d = size - inner;
  const pos = list.length === 1 ? [[d / 2, d / 2]] : list.length === 2 ? [[0, d / 2], [d, d / 2]] : [[d / 2, 0], [0, d], [d, d]];
  return (
    <div className="gav" style={{ "--gs": `${size}px`, "--av-size": `${size}px` } as CSSProperties} aria-hidden="true">
      {list.map((a, i) => (
        <span className="gav-one" key={a.id} style={{ left: pos[i][0], top: pos[i][1], zIndex: list.length - i }}>
          <Avatar assistantId={a.id} sprite={a.sprite} size={inner} />
        </span>
      ))}
      {/* 首页那行：和助手头像的标记同一套画法（等你处理「?」、在跑三个点、做完没看对勾、受阻「!」） */}
      {mark ? (
        <span className={`av-mark present ${mark}`}>
          <span className="av-mark-icon">{markIcon(mark)}</span>
        </span>
      ) : null}
    </div>
  );
}

/** 左栏那行的预览：学 TG 写成「发言人：内容」（系统消息没有发言人）。 */
export function groupPreview(g: GroupRowData | GroupSummary, assistants: AssistantSummary[]): string {
  if (!g.last) return g.purpose;
  const where = "lastTopic" in g && g.lastTopic ? t("「{topic}」", { topic: g.lastTopic }) : "";
  const text = plainText(g.last.text);
  if (!g.last.speaker || g.last.speaker === "system") return `${where}${text}`;
  const speaker = g.last.speaker === "user" ? t("你") : (assistants.find((a) => a.id === g.last!.speaker)?.name ?? g.last.speaker);
  return `${where}${speaker}${t("：")}${text}`;
}

/** 首页那行群头像上的标记：有话题等你回答优先，其次有人在忙。 */
function groupMark(g: GroupRowData | GroupSummary): "busy" | "ask" | "done" | undefined {
  if ("waiting" in g && g.waiting) return "ask";
  if (g.busy.length) return "busy";
  return g.unread > 0 ? "done" : undefined;
}

/** 置顶区里的群头像：叠放头像 + 群名 + 人数。 */
export function GroupPin({ g, sel, size = 52, drag }: { g: GroupRowData; sel?: boolean; size?: number; drag?: Pick<PinDragTarget, "handlers" | "takeMoved"> }) {
  const s = useAppSelect(pickAssistants, shallow);
  return (
    <button
      className={`pin${sel ? " sel" : ""}`}
      onPointerDown={drag?.handlers.onPointerDown}
      onClick={() => {
        if (drag?.takeMoved()) return;
        void openGroup(g.id);
      }}
    >
      {drag ? <Icon name="grip" size={14} className="grip" /> : null}
      <GroupCluster g={g} assistants={s.assistants} size={size} mark={groupMark(g)} />
      <div className="nm">{g.name}</div>
      <div className="sub">{t("{n} 位成员", { n: g.members.length })}</div>
    </button>
  );
}

/**
 * 左栏的群行：整行点开群聊；能像助手一样拖进置顶区和换先后。
 */
export function GroupRow({ g, size = 42, sel, reorder = false, allowPin = true, reorderControls }: { g: GroupRowData; size?: number; sel?: boolean; reorder?: boolean; allowPin?: boolean; reorderControls?: { id: string; name: string; canUp: boolean; canDown: boolean; onMove: (id: string, dir: "up" | "down") => void } }) {
  const s = useAppSelect(pickGroupRow, shallow);
  const prefs = s.groupPrefs[g.id];
  const toPin = useRowToPin({ id: g.id, pinned: Boolean(prefs?.pinned), hidden: false }, reorder);
  return (
    <>
      <div className={`list-row home-row group-row${sel ? " sel" : ""}${reorderControls ? " has-move-bar" : ""}`} data-row={allowPin && !prefs?.pinned ? g.id : undefined}>
        <button
          className={`gline${reorder && allowPin && !prefs?.pinned ? " reorderable" : ""}`}
          onPointerDown={(e) => {
            if (allowPin && !prefs?.pinned) toPin.onPointerDown(e);
          }}
          onClick={() => {
            if (allowPin && toPin.takeMoved()) return;
            void openGroup(g.id);
          }}
        >
          <GroupCluster g={g} assistants={s.assistants} size={size} mark={groupMark(g)} />
          <div className="main">
            <div className="l1">
              <span className="nm">
                {g.name}
                <span className="gcountb">{g.members.length}</span>
              </span>
              <span className="tm">{fmtList(g.last?.at)}</span>
            </div>
            <div className="pv">{groupPreview(g, s.assistants)}</div>
          </div>
          {!g.waiting && g.unread > 0 ? <span className="topic-unread">{g.unread > 99 ? "99+" : g.unread}</span> : null}
          {reorder && !prefs?.pinned && !reorderControls ? <Icon name="grip" size={14} className="grip list-grip" /> : null}
        </button>
        {reorderControls ? (
          <div className="home-row-move-bar" role="group" aria-label={t("调整「{name}」顺序", { name: reorderControls.name })}>
            <button
              type="button"
              className="home-row-move-btn"
              data-row-move={`${reorderControls.id}:up`}
              aria-label={t("上移「{name}」", { name: reorderControls.name })}
              disabled={!reorderControls.canUp}
              onClick={() => reorderControls.onMove(reorderControls.id, "up")}
            >
              <Icon name="down" size={12} className="rot-up" />
            </button>
            <button
              type="button"
              className="home-row-move-btn"
              data-row-move={`${reorderControls.id}:down`}
              aria-label={t("下移「{name}」", { name: reorderControls.name })}
              disabled={!reorderControls.canDown}
              onClick={() => reorderControls.onMove(reorderControls.id, "down")}
            >
              <Icon name="down" size={12} />
            </button>
          </div>
        ) : null}
        {toPin.ghost ? createPortal(
          <div className={`pin-ghost${toPin.ghost.over ? " over" : ""}`} style={{ left: toPin.ghost.x, top: toPin.ghost.y }}>
            <GroupCluster g={g} assistants={s.assistants} size={36} />
            <span>{toPin.ghost.over ? t("松手置顶") : g.name}</span>
          </div>,
          document.body,
        ) : null}
      </div>
    </>
  );
}
