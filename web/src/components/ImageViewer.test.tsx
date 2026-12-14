import { describe, expect, it } from "vitest";
import { rubberband } from "../motion.ts";
import { clampView, fitScale, maxScale, rubberView, settleView, swipeStep } from "./ImageViewer.tsx";

it("横滑看距离和松手速度，短拖或反向甩回不翻页", () => {
  expect(swipeStep(-110, 0, 400)).toBe(1);
  expect(swipeStep(22, 700, 400)).toBe(-1);
  expect(swipeStep(-40, 0, 400)).toBe(0);
  expect(swipeStep(150, -650, 400)).toBe(0);
});

const area = { w: 1000, h: 800 };
const img = { w: 960, h: 640 };

describe("看大图的铺开和边界", () => {
  it("整张放进屏幕，小图最多放大两倍，长图按宽度铺开", () => {
    expect(fitScale({ w: 4000, h: 3000 }, area)).toBeCloseTo(968 / 4000);
    expect(fitScale({ w: 100, h: 50 }, area)).toBe(2);
    expect(fitScale({ w: 900, h: 9000 }, area)).toBe(1);
  });

  it("比屏幕小的方向居中，比屏幕大的方向不拖出空白", () => {
    expect(clampView({ s: 1, x: 300, y: 50 }, { w: 400, h: 2000 }, area)).toEqual({ s: 1, x: 300, y: 0 });
    expect(clampView({ s: 1, x: 0, y: -5000 }, { w: 400, h: 2000 }, area)).toEqual({ s: 1, x: 300, y: -1200 });
  });
});

describe("拖到边和缩放越界", () => {
  const fit = fitScale(img, area);

  it("界内 1:1，拖过边界用橡皮筋：位移小于手指位移，越远越拖不动", () => {
    expect(rubberView({ s: 2, x: -400, y: -200 }, img, area, fit)).toEqual({ s: 2, x: -400, y: -200 });
    const over = rubberView({ s: 2, x: 200, y: 0 }, img, area, fit);
    expect(over.x).toBeCloseTo(rubberband(200, 1000), 10);
    expect(over.x).toBeGreaterThan(0);
    expect(over.x).toBeLessThan(200);
    expect(over.y).toBe(0);
    // 纵向的 dim 是屏幕高度
    expect(rubberView({ s: 2, x: 0, y: 100 }, img, area, fit).y).toBeCloseTo(rubberband(100, 800), 10);
    expect(rubberView({ s: 2, x: 0, y: -480 }, img, area, fit).y).toBe(-480);
  });

  it("图比屏幕小的方向只有居中一个位置，拖它也算越界", () => {
    const wide = { w: 2000, h: 200 };
    // 0.6 倍：宽 1200 比屏幕宽（能拖到 -200..0），高 120 比屏幕矮（居中在 340）
    const s = 0.6;
    const moved = rubberView({ s, x: -100, y: 350 }, wide, area, fitScale(wide, area));
    expect(moved.x).toBe(-100);
    expect(moved.y).toBeCloseTo(340 + rubberband(10, 800), 10);
  });

  it("缩放超出铺开和上限也有阻力，不会缩到 0", () => {
    const out = rubberView({ s: fit * 0.5, x: 16, y: 77 }, img, area, fit);
    expect(out.s).toBeCloseTo(fit - rubberband(fit * 0.5, fit), 10);
    expect(out.s).toBeGreaterThan(fit * 0.5);
    expect(out.s).toBeLessThan(fit);
    const max = maxScale(fit);
    const huge = rubberView({ s: max * 1.5, x: 0, y: 0 }, img, area, fit);
    expect(huge.s).toBeCloseTo(max + rubberband(max * 0.5, fit), 10);
    expect(huge.s).toBeLessThan(max * 1.5);
  });

  it("松手的终点夹进范围：缩放回到铺开和上限之间，位置夹进边界", () => {
    expect(settleView({ s: 10, x: 5000, y: 5000 }, img, area)).toEqual({ s: maxScale(fit), x: 0, y: 0 });
    const back = settleView({ s: 0.5, x: 500, y: -500 }, img, area);
    expect(back.s).toBe(fit);
    expect(back.x).toBeCloseTo((1000 - 960 * fit) / 2, 10);
    expect(back.y).toBeCloseTo((800 - 640 * fit) / 2, 10);
  });
});
