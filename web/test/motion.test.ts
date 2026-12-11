// 票 398：手势松手以后的三个纯函数（速度、投影、橡皮筋）和它们的夹取版本。
import { describe, expect, it } from "vitest";
import { VelocityTracker, glideMs, project, rubberClamp, rubberband, unrubberClamp, unrubberband } from "../src/motion.ts";

describe("松手速度", () => {
  it("匀速采样给出正确的 px/s", () => {
    const v = new VelocityTracker();
    // 每 10ms 走 3px：300 px/s；纵向每 10ms 倒退 1px：-100 px/s
    for (let i = 0; i <= 10; i++) v.add(1000 + i * 10, i * 3, -i);
    expect(v.velocity(1100)).toEqual({ x: 300, y: -100 });
  });

  it("只看最近 100ms：更早的采样不算", () => {
    const v = new VelocityTracker();
    v.add(0, 0, 0);
    v.add(50, 50, 0);
    v.add(150, 60, 0);
    // 窗口是 (50, 150]：t=0 的采样丢掉，10px / 100ms = 100 px/s（算上它是 400）
    expect(v.velocity(150)).toEqual({ x: 100, y: 0 });
  });

  it("手停住再松就没有速度；采样不够两点也没有", () => {
    const v = new VelocityTracker();
    v.add(0, 0, 0);
    v.add(80, 40, 0);
    // 80ms 以后才松手，窗口里只剩最后一点
    expect(v.velocity(180)).toBeNull();
    expect(new VelocityTracker().velocity(5)).toBeNull();
    v.add(200, 40, 0);
    v.add(200, 41, 0);
    expect(v.velocity(200)).toBeNull();
    v.reset();
    expect(v.velocity(300)).toBeNull();
  });
});

describe("惯性投影", () => {
  it("按指数衰减算：1000 px/s 滑 499px，500 滑一半，方向跟着速度", () => {
    expect(project(1000)).toBeCloseTo(499, 0);
    expect(project(500)).toBeCloseTo(249.5, 1);
    expect(project(-1000)).toBeCloseTo(-499, 0);
    expect(project(0)).toBe(0);
  });

  it("衰减系数越小滑得越近", () => {
    expect(project(1000, 0.99)).toBeCloseTo(99, 0);
    expect(project(1000, 0.998)).toBeGreaterThan(project(1000, 0.99));
  });
});

describe("橡皮筋", () => {
  it("没越界就是 0，越得越多动得越多，但越来越拖不动", () => {
    expect(rubberband(0, 390)).toBe(0);
    const steps = [1, 10, 50, 100, 500, 5000].map((x) => rubberband(x, 390));
    for (let i = 1; i < steps.length; i++) expect(steps[i]!).toBeGreaterThan(steps[i - 1]!);
    // 同样再多数 10px，越靠外得到的越少
    expect(rubberband(20, 390) - rubberband(10, 390)).toBeGreaterThan(rubberband(110, 390) - rubberband(100, 390));
    // 100px 的越界：100 × 390 × 0.55 / (390 + 55)
    expect(rubberband(100, 390)).toBeCloseTo(48.2, 1);
  });

  it("往哪个方向越都一样，有上限", () => {
    expect(rubberband(-100, 390)).toBeCloseTo(-rubberband(100, 390), 10);
    // 公式的渐近线是 dim：拖出 5 个屏幕宽也只到 390 的一半多一点，永远到不了 dim
    expect(rubberband(1e9, 390)).toBeLessThan(390);
    expect(rubberband(1e9, 390)).toBeGreaterThan(380);
    expect(rubberband(1e9, 390)).toBeGreaterThan(390 * 0.55);
  });

  it("逆运算能把屏幕上的位移换回手指的位移", () => {
    for (const x of [1, 20, 100, 400]) {
      const shown = rubberband(x, 390);
      expect(unrubberband(shown, 390)).toBeCloseTo(x, 6);
      expect(rubberClamp(390 + x, -500, 390, 390)).toBeCloseTo(390 + shown, 10);
      expect(unrubberClamp(390 + shown, -500, 390, 390)).toBeCloseTo(390 + x, 6);
    }
  });

  it("夹取：界内 1:1，两头各自橡皮筋；范围缩成一点时全算越界", () => {
    expect(rubberClamp(-200, -500, 0, 390)).toBe(-200);
    expect(rubberClamp(-500, -500, 0, 390)).toBe(-500);
    expect(rubberClamp(-600, -500, 0, 390)).toBeCloseTo(-500 - rubberband(100, 390), 10);
    expect(rubberClamp(30, -500, 0, 390)).toBeCloseTo(rubberband(30, 390), 10);
    expect(rubberClamp(5, 10, 10, 390)).toBeCloseTo(10 - rubberband(5, 390), 10);
    expect(unrubberClamp(rubberClamp(-600, -500, 0, 390), -500, 0, 390)).toBeCloseTo(-600, 6);
  });
});

describe("滑到目标要多久", () => {
  it("距离越长、速度越慢越久；没速度按最短；夹在范围内", () => {
    expect(glideMs(50, 0)).toBe(300);
    expect(glideMs(50, 1000)).toBe(300);
    // 起步速度要对上松手速度：斜率 1/0.22 × 距离 / 速度；距离翻倍时间翻倍，速度减半时间翻倍
    expect(glideMs(100, 1000)).toBeCloseTo(100 / 0.22, 0);
    expect(glideMs(200, 1000)).toBeCloseTo(200 / 0.22, 0);
    expect(glideMs(100, 500)).toBeCloseTo((100 / 0.22 / 500) * 1000, 0);
    expect(glideMs(5000, 100)).toBe(1500);
    expect(glideMs(30, 300, 120, 200)).toBe(200);
  });
});
