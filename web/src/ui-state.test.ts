import { beforeEach, describe, expect, it } from "vitest";
import {
  closeDesktopFullscreen,
  closeGroupCreate,
  getDesktopFullscreen,
  getGroupCreateState,
  getSelectedScreen,
  getSidebarTab,
  isGroupCreateDirty,
  openDesktopFullscreen,
  openGroupCreate,
  resetGroupCreate,
  setSelectedScreenForSession,
  setSidebarTab,
  updateGroupCreate,
} from "./ui-state.ts";

describe("ui-state (cross-breakpoint persistence)", () => {
  beforeEach(() => {
    resetGroupCreate();
    closeDesktopFullscreen();
    setSidebarTab("a:hob", "jobs");
    setSelectedScreenForSession("a:hob", null);
  });

  it("preserves group create draft across close/reopen unless discarded", () => {
    openGroupCreate();
    updateGroupCreate({ name: "Ops", purpose: "Backups", members: ["hob", "dev"], ownerId: "hob" });
    expect(isGroupCreateDirty(getGroupCreateState())).toBe(true);

    closeGroupCreate(false);
    expect(getGroupCreateState().open).toBe(false);
    expect(getGroupCreateState().name).toBe("Ops");
    expect(getGroupCreateState().members).toEqual(["hob", "dev"]);

    openGroupCreate();
    expect(getGroupCreateState().open).toBe(true);
    expect(getGroupCreateState().purpose).toBe("Backups");

    closeGroupCreate(true);
    expect(getGroupCreateState().open).toBe(false);
    expect(isGroupCreateDirty(getGroupCreateState())).toBe(false);
  });

  it("persists sidebar tab per session key", () => {
    expect(getSidebarTab("a:hob")).toBe("jobs");
    setSidebarTab("a:hob", "files");
    expect(getSidebarTab("a:hob")).toBe("files");
    expect(getSidebarTab("g:other")).toBe("jobs");
  });

  it("persists selected desktop screen and fullscreen target", () => {
    setSelectedScreenForSession("a:hob", "screen-2");
    expect(getSelectedScreen("a:hob")).toBe("screen-2");

    openDesktopFullscreen({ mode: "view", screenId: "screen-2", sessionKey: "a:hob" });
    expect(getDesktopFullscreen()).toEqual({ mode: "view", screenId: "screen-2", sessionKey: "a:hob" });

    closeDesktopFullscreen();
    expect(getDesktopFullscreen()).toBeNull();
  });
});
