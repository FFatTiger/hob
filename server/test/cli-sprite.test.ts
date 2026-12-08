import { describe, expect, it } from "vitest";
import { createStyler, displayWidth, padDisplayEnd, renderTerminalFlame, sideBySide, stripAnsi, supportsColor, truncateDisplay } from "../src/cli-sprite.ts";

describe("CLI 终端像素小火苗渲染", () => {
  it("将主助手 12x12 火苗渲染为 6 行 12 列并支持 TrueColor", () => {
    const colored = renderTerminalFlame({ sprite: "hob", color: true });
    expect(colored).toHaveLength(6);
    expect(colored.some((line) => line.includes("\x1b[38;2;255;122;46"))).toBe(true);
    for (const line of colored) {
      expect(displayWidth(line)).toBe(12);
    }

    const plain = renderTerminalFlame({ sprite: "hob", color: false });
    expect(plain).toHaveLength(6);
    expect(plain.every((line) => !line.includes("\x1b["))).toBe(true);
    expect(plain.join("\n")).toContain("█");
  });

  it("为带道具的助手（如 shield / server:green）叠加 16x16 道具并裁齐顶部空行", () => {
    const shield = renderTerminalFlame({ sprite: "shield", color: true });
    // shield 道具在底部，顶部 4 行无像素，裁齐后为 6 行且首行非空
    expect(shield).toHaveLength(6);
    expect(stripAnsi(shield[0]!).trim().length).toBeGreaterThan(0);
    for (const line of shield) expect(displayWidth(line)).toBe(16);

    const greenServer = renderTerminalFlame({ sprite: "server:green", color: true });
    // server 道具从第 2 行开始，顶部 2 行无像素，裁齐后为 7 行且首行非空
    expect(greenServer).toHaveLength(7);
    expect(stripAnsi(greenServer[0]!).trim().length).toBeGreaterThan(0);
    // green 配色外焰 #2fbf71 -> 47;191;113
    expect(greenServer.some((line) => line.includes("47;191;113"))).toBe(true);
  });

  it("支持渲染自定义头像的道具叠加", () => {
    const lines = renderTerminalFlame({
      sprite: "f-abc123:purple",
      color: true,
      faces: [
        {
          id: "f-abc123",
          name: "测试头像",
          preset: false,
          flame: {
            dx: 2,
            pal: { a: "#112233" },
            art: [
              ".....aaaa.......",
              ".....aaaa.......",
              ...Array.from({ length: 14 }, () => "................"),
            ],
          },
        },
      ],
    });
    expect(lines).toHaveLength(8);
    expect(lines[0]).toContain("17;34;51");
  });

  it("正确处理 NO_COLOR、FORCE_COLOR、dumb 终端与非 TTY", () => {
    expect(supportsColor({ NO_COLOR: "1" }, true)).toBe(false);
    expect(supportsColor({ NO_COLOR: "1", FORCE_COLOR: "1" }, true)).toBe(false);
    expect(supportsColor({ FORCE_COLOR: "1" }, false)).toBe(true);
    expect(supportsColor({ TERM: "dumb" }, true)).toBe(false);
    expect(supportsColor({ TERM: "xterm-256color" }, true)).toBe(true);
    expect(supportsColor({ TERM: "xterm-256color" }, false)).toBe(false);
  });

  it("在含 ANSI 颜色码与宽字符时正确对齐左右分栏", () => {
    const s = createStyler(true);
    const left = [s.accent("▀█"), "██"];
    const right = ["第一行", "第二行", "第三行"];
    const lines = sideBySide(left, right, 2);
    expect(lines).toHaveLength(3);
    expect(stripAnsi(lines[0]!)).toBe("▀█  第一行");
    expect(stripAnsi(lines[1]!)).toBe("██  第二行");
    expect(stripAnsi(lines[2]!)).toBe("    第三行");
  });

  it("按显示列宽补齐与截断中英文及 ANSI 文本", () => {
    const s = createStyler(true);
    expect(displayWidth(padDisplayEnd("地址", 6))).toBe(6);
    expect(padDisplayEnd("待确认", 6)).toBe("待确认");
    expect(truncateDisplay("检查构建日志并汇总失败用例", 11)).toBe("检查构建日…");
    const styled = s.live("进行中 123456");
    const cut = truncateDisplay(styled, 9);
    expect(displayWidth(cut)).toBeLessThanOrEqual(9);
    expect(cut.endsWith("\x1b[0m…")).toBe(true);
    expect(stripAnsi(cut)).toBe("进行中 1…");
  });
});
