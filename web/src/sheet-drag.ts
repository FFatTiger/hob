// 手机底部抽屉的下拉关闭：手势阈值和“内容滚到顶才接管”的判断，单独放这里方便测试。
export const SHEET_CLOSE_DISTANCE = 96;

/** 跟手的位移：只往下拉，往上不给负位移。 */
export function sheetDragOffset(deltaY: number): number {
  return Math.max(0, deltaY);
}

/** 松手时超过阈值就关，没过阈值弹回。 */
export function sheetReleaseCloses(distance: number, threshold = SHEET_CLOSE_DISTANCE): boolean {
  return distance > threshold;
}

/** 抽屉内容自己能滚动时，滚到顶以后下拉才算关闭手势。 */
export function sheetCanPull(scrollTop: number): boolean {
  return scrollTop <= 0;
}
