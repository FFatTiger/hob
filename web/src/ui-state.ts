// 跨 768px 断点共享的前端临时界面状态：
// 避免缩放或旋转屏幕切换宽窄布局子树时丢失建群草稿、右栏页签或全屏云桌面目标。
import { useSyncExternalStore } from "react";

export type SidebarTab = "jobs" | "files" | "apps";

export interface GroupCreateDraft {
  name: string;
  purpose: string;
  cwd: string;
  members: string[];
  ownerId: string;
  from: string;
  error: string | null;
  submitted: boolean;
  confirmDiscard: boolean;
}

export interface GroupCreateState extends GroupCreateDraft {
  open: boolean;
}

export interface DesktopFullscreenState {
  mode: "view" | "take";
  screenId: string;
  sessionKey: string;
  usedBy?: string;
}

const EMPTY_GROUP_DRAFT: GroupCreateDraft = {
  name: "",
  purpose: "",
  cwd: "",
  members: [],
  ownerId: "",
  from: "",
  error: null,
  submitted: false,
  confirmDiscard: false,
};

const listeners = new Set<() => void>();
const emit = () => { for (const fn of listeners) fn(); };
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
};

let groupCreate: GroupCreateState = { open: false, ...EMPTY_GROUP_DRAFT };
let desktopFullscreen: DesktopFullscreenState | null = null;
const sidebarTabs = new Map<string, SidebarTab>();
const selectedScreens = new Map<string, string | null>();

export function isGroupCreateDirty(draft: Pick<GroupCreateDraft, "name" | "purpose" | "cwd" | "members" | "from">): boolean {
  return Boolean(draft.name.trim() || draft.purpose.trim() || draft.cwd.trim() || draft.members.length > 0 || draft.from);
}

export function getGroupCreateState(): GroupCreateState {
  return groupCreate;
}

export function useGroupCreateState(): GroupCreateState {
  return useSyncExternalStore(subscribe, getGroupCreateState, () => ({ open: false, ...EMPTY_GROUP_DRAFT }));
}

export function openGroupCreate(): void {
  if (groupCreate.open) return;
  groupCreate = { ...groupCreate, open: true, confirmDiscard: false };
  emit();
}

export function updateGroupCreate(patch: Partial<GroupCreateDraft>): void {
  groupCreate = { ...groupCreate, ...patch };
  emit();
}

export function closeGroupCreate(discard = false): void {
  groupCreate = discard ? { open: false, ...EMPTY_GROUP_DRAFT } : { ...groupCreate, open: false, confirmDiscard: false };
  emit();
}

export function resetGroupCreate(): void {
  groupCreate = { open: false, ...EMPTY_GROUP_DRAFT };
  emit();
}

export function getSidebarTab(cacheKey: string): SidebarTab {
  return sidebarTabs.get(cacheKey) ?? "jobs";
}

export function setSidebarTab(cacheKey: string, tab: SidebarTab): void {
  sidebarTabs.set(cacheKey, tab);
}

export function getSelectedScreen(sessionKey: string): string | null {
  return selectedScreens.get(sessionKey) ?? null;
}

export function setSelectedScreenForSession(sessionKey: string, screenId: string | null): void {
  if (screenId === null) selectedScreens.delete(sessionKey);
  else selectedScreens.set(sessionKey, screenId);
}

export function getDesktopFullscreen(): DesktopFullscreenState | null {
  return desktopFullscreen;
}

export function useDesktopFullscreen(): DesktopFullscreenState | null {
  return useSyncExternalStore(subscribe, getDesktopFullscreen, () => null);
}

export function openDesktopFullscreen(next: DesktopFullscreenState): void {
  desktopFullscreen = next;
  emit();
}

export function closeDesktopFullscreen(): void {
  if (!desktopFullscreen) return;
  desktopFullscreen = null;
  emit();
}
