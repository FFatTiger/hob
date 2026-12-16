import { t } from "../../shared/i18n.ts";
import type { DesktopScreenMeta, DesktopScreenUser, Place } from "../../shared/types.ts";

export interface FilePreviewState {
  path: string;
  full: boolean;
  title?: string;
  liveId?: string;
  find?: string;
  page?: number;
}

/** 助手设置里能推入一层改的：长文本编辑页，和几种选项列表。 */
export type AssistantField = "dutyLong" | "instructions";
export type AssistantPick = "conversationModel" | "workModel" | "allowed" | "color";

export type PanelPage =
  | { kind: "routine"; id: string }
  | { kind: "newRoutine"; groupId?: string; topicId?: string }
  | { kind: "assistant" }
  | { kind: "assistantField"; field: AssistantField }
  | { kind: "assistantPick"; field: AssistantPick }
  | { kind: "groupSettings"; id: string }
  /** 群信息里点了某个成员：右栏换成这个助手的信息页，群聊留在中间 */
  | { kind: "member"; id: string }
  | { kind: "routines" | "skills" | "knowledge" | "rules" | "topicRules" | "topicModels" | "watch"; groupId?: string; topicId?: string }
  | { kind: "jobs" }
  | { kind: "job"; id: string; round?: number; full?: boolean; instant?: boolean; jumpApprovalId?: string }
  | { kind: "turn"; assistantId: string; groupId?: string; topicId?: string; itemId?: string; full?: boolean }
  | ({ kind: "file" } & FilePreviewState);

function samePage(a: PanelPage, b: PanelPage): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "routine" && b.kind === "routine") return a.id === b.id;
  if (a.kind === "job" && b.kind === "job") return a.id === b.id;
  if (a.kind === "turn" && b.kind === "turn") {
    return (
      a.assistantId === b.assistantId &&
      (a.groupId ?? "") === (b.groupId ?? "") &&
      (a.topicId ?? "") === (b.topicId ?? "") &&
      (a.itemId ?? "current") === (b.itemId ?? "current")
    );
  }
  if (a.kind === "member" && b.kind === "member") return a.id === b.id;
  if (a.kind === "assistantField" && b.kind === "assistantField") return a.field === b.field;
  if (a.kind === "assistantPick" && b.kind === "assistantPick") return a.field === b.field;
  if (a.kind === "file" && b.kind === "file") return a.liveId || b.liveId ? a.liveId === b.liveId : a.path === b.path;
  return true;
}

/** 打开已在栈里的页面时，退回该层并更新参数。 */
export function pushPage(stack: PanelPage[], page: PanelPage): PanelPage[] {
  const index = stack.findIndex((entry) => samePage(entry, page));
  return [...(index < 0 ? stack : stack.slice(0, index)), page];
}

export function selectPanelStack(stack: PanelPage[], previous: string | null, next: string, keep: boolean): PanelPage[] {
  return previous !== next && !keep ? [] : stack;
}

/** 右栏现在讲的是哪个助手：栈里有群成员页就是那个成员，否则是选中的助手。 */
export function panelAssistant(stack: readonly PanelPage[], sel: string | null): string {
  const member = stack.findLast((page) => page.kind === "member");
  return member?.kind === "member" ? member.id : sel ?? "hob";
}

/**
 * 右栏的云桌面看哪个助手的屏幕。
 * 群信息页（选中群或话题、没推进成员页）：本群成员里屏幕正在跑的那个，群主排前；都没在跑时落在群主身上。
 * watch 是会被看作「正在看」的屏幕：群信息页上是全体成员的，谁的屏幕被唤醒都能自动展开。
 * 其余：右栏讲的那个助手。
 */
export type PanelDeskStatus = "active" | "elsewhere" | "idle" | "asleep" | "off";

export interface PanelDeskScreen {
  id: string;
  assistantId: string;
  meta: DesktopScreenMeta;
  running: boolean;
  keepRunning: boolean;
  status: PanelDeskStatus;
  usedBy?: DesktopScreenUser;
}

export interface PanelDeskState {
  aid: string;
  screenId?: string;
  meta?: DesktopScreenMeta;
  /** 屏幕没休眠：右栏显示小屏（预览连接），不管当前对话用没用 */
  awake: boolean;
  keepRunning: boolean;
  status: PanelDeskStatus;
  usedBy?: DesktopScreenUser;
  watch: string[];
  activeWatch: string[];
  /** 当前上下文可见屏幕列表；多于 1 块时右栏展示多屏胶囊切换条 */
  screens: PanelDeskScreen[];
}

const KIND_ORDER: Record<DesktopScreenMeta["kind"], number> = {
  primary: 0,
  named: 1,
  ephemeral: 2,
};

/** 归一屏幕目录：优先使用服务端 catalog，兼容仅有 profiles 的旧快照。 */
export function desktopCatalogOf(desktop: {
  profiles: Record<string, string>;
  catalog?: readonly DesktopScreenMeta[];
}): DesktopScreenMeta[] {
  const list = desktop.catalog ? [...desktop.catalog] : [];
  const seen = new Set(list.map((item) => item.id));
  const missingPrimaries: DesktopScreenMeta[] = [];
  for (const [assistantId, screenId] of Object.entries(desktop.profiles)) {
    if (!screenId || seen.has(screenId)) continue;
    seen.add(screenId);
    missingPrimaries.push({
      id: screenId,
      assistantId,
      kind: "primary",
      loginIsolation: "shared",
    });
  }
  return missingPrimaries.length ? [...missingPrimaries, ...list] : list;
}

/**
 * 右栏的云桌面看哪个助手的屏幕，以及在这个会话里怎么呈现：
 * - active：屏幕没休眠，正被当前会话（或本会话的任务）使用 → 小屏标「实时」，可自动展开
 * - elsewhere：屏幕没休眠，正被其他会话使用 → 小屏标「「…」正在用」
 * - idle：屏幕没休眠，当前没人用 → 小屏标「空闲」
 * - asleep：云桌面连着，但屏幕休眠了或从没开过 → 收成一行「云桌面 · 已休眠」
 * - off：云桌面未配置或连不上 → 不显示
 * 默认自动选中优先级：用户手动选中（未删除） > 当前会话活跃屏 > 其他运行中屏 > 主屏。
 * 群信息页（选中群或话题、没推进成员页）：watch/activeWatch 覆盖全体成员全部屏幕，可见列表仅展示运行中屏幕（≥2 块才出现切换条）。
 */
export function panelDesk(
  stack: readonly PanelPage[], sel: string | null, gsel: string | null,
  groups: readonly { id: string; parentId?: string; ownerId: string; members: string[] }[],
  desktop: {
    screens: readonly { id: string; running: boolean; keepRunning?: boolean }[];
    profiles: Record<string, string>;
    catalog?: readonly DesktopScreenMeta[];
    users?: Record<string, readonly DesktopScreenUser[]>;
    connected?: boolean;
  },
  place?: Place,
  multiTopic = false,
  selectedScreenId?: string | null,
): PanelDeskState {
  const screenById = new Map(desktop.screens.map((screen) => [screen.id, screen]));
  const isRunning = (screenId?: string) => !!screenId && Boolean(screenById.get(screenId)?.running);
  const usersOf = (screenId?: string) => (screenId ? desktop.users?.[screenId] ?? [] : []);

  const memberOpen = stack.some((page) => page.kind === "member");
  const currentGroup = gsel ? groups.find((group) => group.id === gsel) : undefined;
  const selected = currentGroup && !memberOpen ? currentGroup : undefined;
  const root = selected?.parentId ? groups.find((group) => group.id === selected.parentId) ?? selected : selected;
  const ids = root ? [root.ownerId, ...root.members.filter((id) => id !== root.ownerId)] : [panelAssistant(stack, sel)];

  const catalog = desktopCatalogOf(desktop);
  const allMeta: DesktopScreenMeta[] = [];
  for (const id of ids) {
    const owned = catalog.filter((item) => item.assistantId === id);
    owned.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
    allMeta.push(...owned);
  }
  const watch = allMeta.map((item) => item.id);

  const matchesHere = (user: DesktopScreenUser): boolean => {
    if (gsel) {
      if (currentGroup && !currentGroup.parentId) {
        return user.place.groupId === currentGroup.id || groups.some((topic) => topic.id === user.place.groupId && topic.parentId === currentGroup.id);
      }
      return user.place.groupId === gsel && !user.place.topicId;
    }
    if (place?.topicId) return user.place.topicId === place.topicId && !user.place.groupId;
    if (multiTopic) return !user.place.groupId;
    return !user.place.groupId && !user.place.topicId;
  };

  const entries: PanelDeskScreen[] = allMeta.map((meta) => {
    const live = screenById.get(meta.id);
    const running = isRunning(meta.id);
    const keepRunning = meta.kind !== "ephemeral" && Boolean(live?.keepRunning ?? meta.keepRunning);
    const users = usersOf(meta.id);
    const activeHere = running && users.some(matchesHere);
    const elsewhereUser = running && !activeHere ? users.find((user) => !matchesHere(user)) : undefined;
    const status: PanelDeskStatus = activeHere
      ? "active"
      : elsewhereUser
        ? "elsewhere"
        : running
          ? "idle"
          : desktop.connected
            ? "asleep"
            : "off";
    return {
      id: meta.id,
      assistantId: meta.assistantId,
      meta,
      running,
      keepRunning,
      status,
      ...(elsewhereUser ? { usedBy: elsewhereUser } : {}),
    };
  });

  const activeWatch = entries.filter((entry) => entry.status === "active").map((entry) => entry.id);

  const visibleScreens = root
    ? (() => {
        const runningEntries = entries.filter((entry) => entry.running);
        return runningEntries.length > 0 ? runningEntries : entries[0] ? [entries[0]] : [];
      })()
    : entries;

  const manual = selectedScreenId ? visibleScreens.find((entry) => entry.id === selectedScreenId) : undefined;
  const activeEntry = visibleScreens.find((entry) => entry.status === "active");
  const elsewhereEntry = visibleScreens.find((entry) => entry.status === "elsewhere");
  const keepEntry = visibleScreens.find((entry) => entry.status === "idle" && entry.keepRunning);
  const idleEntry = visibleScreens.find((entry) => entry.status === "idle");
  const primaryEntry = visibleScreens.find((entry) => entry.meta.kind === "primary") ?? visibleScreens[0];
  const picked = manual ?? activeEntry ?? elsewhereEntry ?? keepEntry ?? idleEntry ?? primaryEntry;

  if (!picked) {
    return { aid: ids[0]!, awake: false, keepRunning: false, status: "off", watch, activeWatch, screens: visibleScreens };
  }

  return {
    aid: picked.assistantId,
    screenId: picked.id,
    meta: picked.meta,
    awake: picked.running,
    keepRunning: picked.keepRunning,
    status: picked.status,
    ...(picked.usedBy ? { usedBy: picked.usedBy } : {}),
    watch,
    activeWatch,
    screens: visibleScreens,
  };
}

/** 格式化「别处正在用」的会话名称，供右栏显示「「{where}」正在用」。 */
export function desktopUserWhere(
  user: DesktopScreenUser,
  groups: readonly { id: string; parentId?: string; name: string }[],
  assistants: readonly { id: string; name: string; topics?: unknown }[],
  gsel: string | null,
  assistantTopics?: readonly { id: string; name: string }[],
): string {
  const currentGroup = gsel ? groups.find((group) => group.id === gsel) : undefined;
  const currentRootId = currentGroup ? (currentGroup.parentId ?? currentGroup.id) : undefined;
  if (user.place.groupId) {
    const target = groups.find((group) => group.id === user.place.groupId);
    if (!target) return user.place.groupId;
    if (target.parentId) {
      if (currentRootId && target.parentId === currentRootId) return target.name;
      const parent = groups.find((group) => group.id === target.parentId);
      return parent ? `${parent.name} · ${target.name}` : target.name;
    }
    if (currentRootId && target.id === currentRootId) return t("综合");
    return target.name;
  }
  if (user.place.topicId) {
    const topic = assistantTopics?.find((item) => item.id === user.place.topicId);
    return topic?.name ?? user.place.topicId;
  }
  const assistant = assistants.find((item) => item.id === user.assistantId);
  if (!gsel && assistant?.topics) return t("主对话");
  return t("{name} · 单聊", { name: assistant?.name ?? user.assistantId });
}

export function popPage(stack: PanelPage[]): PanelPage[] {
  return stack.slice(0, -1);
}

export function replacePage(stack: PanelPage[], page: PanelPage): PanelPage[] {
  return pushPage(popPage(stack), page);
}

export function pageKey(page: PanelPage): string {
  if (page.kind === "turn") return `turn:${page.assistantId}:${page.topicId ?? ""}:${page.itemId ?? "current"}`;
  return `${page.kind}:${"id" in page ? page.id : "path" in page ? page.liveId ?? page.path : ""}`;
}

export type GonePage = { page: PanelPage; index: number; leaving: boolean };

/** 栈从 previous 变成 next 时退掉的页和它原来在第几层。退回去（栈变短）才滑出去；换掉栈顶时旧页垫在新页下面，等新页盖上再卸。 */
export function gonePages(previous: PanelPage[], next: PanelPage[]): GonePage[] {
  const keys = new Set(next.map(pageKey));
  const leaving = next.length < previous.length;
  return previous.flatMap((page, index) => (keys.has(pageKey(page)) ? [] : [{ page, index, leaving }]));
}

/** 栈里的页加上还没退完的页，按原来的层次排：后面的盖在前面的上面。 */
export function layerList(stack: PanelPage[], gone: GonePage[]): { page: PanelPage; leaving: boolean }[] {
  const list = stack.map((page) => ({ page, leaving: false }));
  for (const g of gone) list.splice(Math.min(g.index, list.length), 0, { page: g.page, leaving: g.leaving });
  return list;
}

export function removeMissingLivePages(stack: PanelPage[], livePages: Record<string, unknown>): PanelPage[] {
  return stack.filter((page) => page.kind !== "file" || !page.liveId || Boolean(livePages[page.liveId]));
}
