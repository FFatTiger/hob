import type { DesktopScreen } from "../../shared/types.ts";

interface ScreenState {
  active: boolean;
  /** 上一次看到它时，用户正开着这个会话（电脑端、右栏没被别的页盖住） */
  watched: boolean;
  /** 这一次占用是我们自动展开的，用户还没自己收起：释放后由我们收回 */
  autoExpanded: boolean;
}

/**
 * 云桌面在本会话被唤醒（屏幕从没在本会话使用变成在本会话运行）时，要不要自动把右栏展开。
 * 状态只在当前页面的内存里，按屏幕记。
 */
export class DesktopWakeTracker {
  private readonly states = new Map<string, ScreenState>();
  private lastSessionKey = "";
  /** 当前 sessionKey 是否已在 eligible 状态下观察过至少一次快照：用于识别会话运行中新建且直接活跃的临时屏 */
  private sessionWatched = false;
  /** 本次 observe 触发新唤醒的屏幕 ID，便于右栏切到该屏 */
  lastWokenScreen: string | undefined = undefined;

  /** 右栏「正在做」卸载了：这期间发生的唤醒没人在看，回来以后不补弹。 */
  unwatch(): void {
    this.sessionWatched = false;
    for (const state of this.states.values()) state.watched = false;
  }

  /**
   * watched：当前会话看着的候选屏幕（单聊是这个助手的全部屏幕，群信息页是全体成员的全部屏幕）。
   * active：watched 中当前正被本会话使用且在运行的屏幕。
   */
  observe(
    screens: readonly DesktopScreen[],
    watched: readonly string[],
    active: readonly string[],
    eligible: boolean,
    collapsed: boolean,
    nowWide: boolean,
    sessionKey = "",
    connected = false,
  ): "expand" | "restore" | undefined {
    this.lastWokenScreen = undefined;
    // 空列表且未确认连着云桌面（断线、Hob 重启），状态未知：什么都不动，不然重连会被当成一次唤醒
    if (!screens.length && !connected) return undefined;
    if (sessionKey !== this.lastSessionKey) {
      this.lastSessionKey = sessionKey;
      this.sessionWatched = false;
      for (const state of this.states.values()) {
        state.watched = false;
        state.autoExpanded = false;
      }
    }
    const wasSessionWatched = this.sessionWatched;
    const ids = new Set([...this.states.keys(), ...screens.map((screen) => screen.id), ...watched]);
    const anyWatchedActive = active.some((id) => watched.includes(id) && screens.some((screen) => screen.id === id && screen.running));
    let action: "expand" | "restore" | undefined;
    for (const id of ids) {
      // 列表里没有这块屏幕，或没有被当前会话使用：不算本会话活跃
      const screenExists = screens.some((screen) => screen.id === id);
      const isActive = screens.some((screen) => screen.id === id && screen.running) && active.includes(id);
      const inWatched = watched.includes(id);
      const watching = inWatched && eligible;
      const previous = this.states.get(id);
      const next: ScreenState = { active: isActive, watched: watching, autoExpanded: false };
      if (previous?.active && isActive) {
        // 自动展开以后用户自己收起了：这一次占用不再管它
        next.autoExpanded = previous.autoExpanded && !(watching && (collapsed || !nowWide));
      } else if (isActive && ((previous && !previous.active && previous.watched) || (!previous && wasSessionWatched))) {
        if (watching) {
          this.lastWokenScreen = id;
          if (collapsed || !nowWide) {
            next.autoExpanded = true;
            action = "expand";
          }
        }
      } else if (previous?.active && !isActive && previous.autoExpanded && nowWide && !anyWatchedActive) {
        action = "restore";
      }
      if (!isActive && !inWatched && !screenExists) {
        this.states.delete(id);
      } else {
        this.states.set(id, next);
      }
    }
    this.sessionWatched = eligible;
    return action;
  }
}
