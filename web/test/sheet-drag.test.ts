import { describe, expect, it } from "vitest";
import { SHEET_CLOSE_DISTANCE, sheetCanPull, sheetDragOffset, sheetReleaseCloses } from "../src/sheet-drag.ts";

describe("手机底部抽屉的下拉关闭", () => {
  it("只往下跟手", () => {
    expect(sheetDragOffset(80)).toBe(80);
    expect(sheetDragOffset(0)).toBe(0);
    expect(sheetDragOffset(-30)).toBe(0);
  });

  it("超过阈值关闭，没过阈值弹回", () => {
    expect(sheetReleaseCloses(SHEET_CLOSE_DISTANCE)).toBe(false);
    expect(sheetReleaseCloses(SHEET_CLOSE_DISTANCE + 1)).toBe(true);
    expect(sheetReleaseCloses(40)).toBe(false);
  });

  it("内容滚到顶以后才接管下拉", () => {
    expect(sheetCanPull(0)).toBe(true);
    expect(sheetCanPull(240)).toBe(false);
  });
});
