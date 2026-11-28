// 手机（宽 < 768px）：列表页 + 右栏内容的整页。
import { memo, useRef, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import { conversations, pinList } from "../home.ts";
import { Icon } from "../icons.tsx";
import { closeSheet, openKnowledge, openPlugins, openSettings, openStars, shallow, useAppSelect, type PanelPage, type State } from "../store.ts";
import { triggerCommandPalette } from "./CommandPalette.tsx";
import { HomeSections, pinLayout, Pin } from "./HomeSections.tsx";
import { GroupPin } from "./Groups.tsx";
import { PlusButton } from "./GroupCreate.tsx";
import { Panel } from "./Panel.tsx";
import { usePinDrag } from "./PinDrag.ts";
import { UpdateDot, availableVersion } from "./SettingsParts.tsx";
import { sheetCanPull, sheetDragOffset, sheetReleaseCloses } from "../sheet-drag.ts";

/** 手机首页只关心这几位：切页（mobile/sel/gsel）变了不重画这一大片。 */
const pickList = (s: State) => ({
  assistants: s.assistants,
  assistantTopics: s.assistantTopics,
  groups: s.groups,
  groupPrefs: s.groupPrefs,
  approvals: s.approvals,
  update: s.update,
  pluginUpdates: s.pluginUpdates,
});

export const MobileList = memo(function MobileList() {
  const s = useAppSelect(pickList, shallow);
  const updateVersion = availableVersion(s.update);
  const pluginUpdateCount = (s.pluginUpdates ?? []).length;
  const pins = pinList(conversations(s.assistants, s.groups, s.groupPrefs, s.approvals, s.assistantTopics), "");
  const drag = usePinDrag(pins, false);
  const layout = pinLayout(pins.length);

  return (
    <>
      <div className="mhead">
        <button
          className={`me${updateVersion ? " has-update" : ""}`}
          title={updateVersion ? `${t("设置")} · ${t("有新版本 {version}", { version: updateVersion })}` : t("设置")}
          onClick={openSettings}
        >
          <Icon name="user" size={17} />
          {updateVersion ? <UpdateDot version={updateVersion} /> : null}
        </button>
        <span className="sp" />
        <button className="hob-icon-btn" title={t("收藏")} onClick={openStars}><Icon name="star" size={19} /></button>
        <button
          className={`hob-icon-btn${pluginUpdateCount ? " has-update" : ""}`}
          title={pluginUpdateCount ? `${t("插件")} · ${t("{n} 个插件有新版本", { n: pluginUpdateCount })}` : t("插件")}
          onClick={() => openPlugins()}
        >
          <Icon name="plugin" size={19} />
          {pluginUpdateCount ? <UpdateDot label={t("{n} 个插件有新版本", { n: pluginUpdateCount })} /> : null}
        </button>
        <button className="hob-icon-btn" title={t("知识库")} onClick={openKnowledge}>
          <Icon name="archive" size={19} />
        </button>
        <button className="hob-icon-btn" title={t("搜索对话和消息")} aria-label={t("搜索对话和消息")} onClick={triggerCommandPalette}>
          <Icon name="search" size={19} />
        </button>
        <PlusButton size={21} />
      </div>
      <div className={`mpins${layout.cls}${drag.locked ? " locked" : ""}`} ref={drag.grid}>
        {drag.order.map((row) => (
          <div className={["pinslot", drag.className(row.id)].filter(Boolean).join(" ")} key={row.id} data-pin={row.id}>
            {row.kind === "assistant" ? (
              <Pin a={row.a} size={layout.size} drag={drag.target(row.id)} />
            ) : (
              <GroupPin g={row.g} size={layout.size} drag={drag.target(row.id)} />
            )}
          </div>
        ))}
      </div>
      <div className="mlist">
        <HomeSections size={36} />
      </div>
    </>
  );
});

export function Sheet({ leaving, page }: { leaving: boolean; page?: PanelPage | null }) {
  const [dragY, setDragY] = useState(0);
  const [dragging, setDragging] = useState(false);
  const drawer = useRef<HTMLDivElement>(null);
  const start = useRef<{ y: number; dy: number; active: boolean; locked: boolean } | null>(null);
  const canDrag = page === null;

  /** 手指下面最近的一个能纵向滚动的容器；内容滚到一半时先让它滚，不抢下拉手势。 */
  const scrollContainer = (from: EventTarget | null): HTMLElement | null => {
    let node = from instanceof Element ? (from as HTMLElement) : null;
    while (node && node !== drawer.current) {
      const style = getComputedStyle(node);
      if ((style.overflowY === "auto" || style.overflowY === "scroll") && node.scrollHeight > node.clientHeight + 1) return node;
      node = node.parentElement;
    }
    return null;
  };

  const onDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!canDrag || (event.pointerType === "mouse" && event.button !== 0)) return;
    const fromGrab = Boolean((event.target as HTMLElement).closest(".sheet-grab-bar"));
    if (!fromGrab) {
      const scroller = scrollContainer(event.target);
      if (scroller && !sheetCanPull(scroller.scrollTop)) return;
    }
    start.current = { y: event.clientY, dy: 0, active: true, locked: false };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };
  const onMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const st = start.current;
    if (!st?.active) return;
    const dy = sheetDragOffset(event.clientY - st.y);
    st.dy = dy;
    if (!st.locked) {
      // 先看方向：往下才开始跟手，往上让内容自己滚（内容滚到顶时也能往上翻）。
      if (dy > 4) st.locked = true;
      else if (event.clientY < st.y - 4) st.active = false;
      else return;
    }
    if (!start.current?.active) return;
    event.preventDefault();
    setDragging(true);
    setDragY(dy);
  };
  const onEnd = () => {
    const st = start.current;
    if (!st?.active) return;
    start.current = null;
    setDragging(false);
    if (sheetReleaseCloses(st.dy)) closeSheet();
    else setDragY(0);
  };
  const onCancel = () => {
    start.current = null;
    setDragging(false);
    setDragY(0);
  };

  return (
    <>
      {canDrag ? <div className={`sheet-scrim${leaving ? " leaving" : ""}`} aria-hidden="true" onClick={closeSheet} /> : null}
      <div
        ref={drawer}
        className={`mfull${canDrag ? " sheet-drawer" : ""}${leaving ? " leaving" : ""}${dragging ? " dragging" : ""}`}
        style={dragY > 0 ? { transform: `translateY(${dragY}px)` } : undefined}
        onPointerDown={canDrag ? onDown : undefined}
        onPointerMove={canDrag ? onMove : undefined}
        onPointerUp={canDrag ? onEnd : undefined}
        onPointerCancel={canDrag ? onCancel : undefined}
      >
        {canDrag ? (
          <div className="sheet-grab-bar">
            <span className="sheet-grab" aria-hidden="true" />
          </div>
        ) : null}
        <Panel mobile page={page} />
      </div>
    </>
  );
}
