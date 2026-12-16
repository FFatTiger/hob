import { describe, expect, it } from "vitest";
import { actionsFor, menuPosition, moveSwipe, swipeOffset, swipeReply, type SwipeState } from "../src/message-menu.ts";
import { rubberband } from "../src/motion.ts";

describe("长按菜单定位", () => {
  const area = { top: 50, bottom: 750, left: 0, right: 390 };
  it("优先贴在气泡下方，空间不足时放上方", () => {
    expect(menuPosition({ top: 200, bottom: 240, left: 30, right: 250 }, area, false, 3)).toEqual({ top: 248, left: 30, bubbleTop: 200, maxHeight: undefined });
    expect(menuPosition({ top: 700, bottom: 740, left: 190, right: 380 }, area, true, 2)).toEqual({ top: 596, left: 140, bubbleTop: 700, maxHeight: undefined });
  });
  it("长消息裁剪后留出菜单空间", () => {
    expect(menuPosition({ top: 50, bottom: 900, left: 20, right: 300 }, area, false, 3)).toEqual({ top: 590, left: 20, bubbleTop: 58, maxHeight: 524 });
  });
  it("按条目类型提供动作", () => {
    expect(actionsFor("user")).toEqual(["reply", "copy", "star", "select"]);
    expect(actionsFor("assistant")).toEqual(["reply", "copy", "star", "select"]);
    expect(actionsFor("assistant", { hasTurn: true })).toEqual(["reply", "copy", "star", "select", "turn"]);
    expect(actionsFor("job")).toEqual(["reply", "job"]);
    for (const kind of ["question", "image", "file"]) expect(actionsFor(kind)).toEqual(["reply"]);
    expect(actionsFor("note")).toEqual([]);
  });
});

describe("滑动回复", () => {
  const start: SwipeState = { x: 100, y: 100, direction: "pending", distance: 0 };

  it("只识别向左且横向位移超过纵向 1.5 倍的手势", () => {
    expect(moveSwipe(start, 92, 100).direction).toBe("pending");
    expect(moveSwipe(start, 80, 90).direction).toBe("horizontal");
    expect(moveSwipe(start, 120, 100).direction).toBe("vertical");
    expect(moveSwipe(start, 90, 80).direction).toBe("vertical");
    expect(moveSwipe(start, 88, 90).direction).toBe("pending");
  });

  it("超过 48px 才回复，返回阈值内则取消", () => {
    const short = moveSwipe(start, 52, 100);
    expect(swipeReply(short)).toBe(false);
    const long = moveSwipe(short, 51, 100);
    expect(swipeReply(long)).toBe(true);
    expect(swipeReply(moveSwipe(long, 60, 100))).toBe(false);
  });

  it("气泡 64px 内 1:1 跟手，过了用橡皮筋：120px 时在 64 和 120 之间，越拖越沉", () => {
    const room = 390;
    expect(swipeOffset(0, room)).toBe(0);
    expect(swipeOffset(40, room)).toBe(40);
    expect(swipeOffset(64, room)).toBe(64);
    const at120 = swipeOffset(120, room);
    expect(at120).toBe(64 + rubberband(56, room));
    expect(at120).toBeGreaterThan(64);
    expect(at120).toBeLessThan(120);
    expect(swipeOffset(200, room) - at120).toBeLessThan(80);
    expect(swipeOffset(1e6, room)).toBeLessThan(64 + room);
  });
});
