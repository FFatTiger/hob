import { describe, expect, it } from "vitest";
import type { JobStep } from "../../shared/types.ts";
import { barCapacity, barHeight, barsOf, currentRow, fmtClock, fmtStepDur, mergeBars, procRows, rowMs, stepLabel } from "../src/run-steps.ts";

const START = "2026-12-01T01:00:00.000Z";
const at = (sec: number) => new Date(Date.parse(START) + sec * 1000).toISOString();
const tool = (id: string, sec: number, extra: Partial<JobStep> = {}): JobStep => ({ id, kind: "tool", at: at(sec), name: "read", title: "读取 a.ts", ...extra });

describe("时钟和用时的格式", () => {
  it.each([
    [0, "00:00"],
    [59_999, "00:59"],
    [65_000, "01:05"],
    [3_599_000, "59:59"],
    [3_600_000, "1:00:00"],
    [7_227_000, "2:00:27"],
    [-5, "00:00"],
  ])("fmtClock(%i) = %s", (ms, text) => {
    expect(fmtClock(ms)).toBe(text);
  });

  it("列表里的用时：秒、分秒，没有时长给空", () => {
    expect(fmtStepDur(undefined)).toBe("");
    expect(fmtStepDur(800)).toBe("1s");
    expect(fmtStepDur(12_000)).toBe("12s");
    expect(fmtStepDur(118_000)).toBe("1m58s");
    expect(fmtStepDur(65_000)).toBe("1m05s");
  });
});

describe("柱子", () => {
  it("每根 3px、间隔 2px：能放下的根数", () => {
    expect(barCapacity(620)).toBe(124);
    expect(barCapacity(0)).toBe(1);
  });

  it("高度按用时对数缩放：最高的那根到顶，没有用时的是最矮的", () => {
    expect(barHeight(60_000, 60_000)).toBe(40);
    expect(barHeight(0, 0)).toBe(5);
    expect(barHeight(1, 60_000)).toBe(5);
    expect(barHeight(1_000, 60_000)).toBeGreaterThan(5);
  });

  it("按整秒算：列表里都写 0s 的几步一样高", () => {
    expect(barHeight(120, 3_000)).toBe(barHeight(480, 3_000));
    expect(barHeight(480, 3_000)).toBe(5);
  });

  it("参照至少 30 秒：整个任务都很快时，几秒的一步不顶满", () => {
    expect(barHeight(3_000, 3_000)).toBeLessThan(20);
    expect(barHeight(30_000, 30_000)).toBe(40);
    expect(barHeight(120_000, 120_000)).toBe(40);
  });

  it("放得下就一步一根，不合并", () => {
    const items = [0, 1, 2].map((i) => ({ id: `s${i}`, kind: "read" as const, ms: 1000, label: "读取", running: false }));
    const bars = mergeBars(items, 10);
    expect(bars.map((bar) => bar.ids)).toEqual([["s0"], ["s1"], ["s2"]]);
  });

  it("放不下就相邻几步并成一根：时长相加，颜色取用时最长的那一步，有一步在跑整根就在跑", () => {
    const items = [
      { id: "a", kind: "read" as const, ms: 2000, label: "读 a", running: false },
      { id: "b", kind: "edit" as const, ms: 9000, label: "改 b", running: false },
      { id: "c", kind: "read" as const, ms: 1000, label: "读 c", running: false },
      { id: "d", kind: "run" as const, ms: 4000, label: "跑 d", running: true },
      { id: "e", kind: "search" as const, ms: 500, label: "搜 e", running: false },
    ];
    const bars = mergeBars(items, 2);
    expect(bars).toHaveLength(2);
    expect(bars[0]).toMatchObject({ id: "a", ids: ["a", "b", "c"], kind: "edit", ms: 12_000, running: false, label: "改 b" });
    expect(bars[1]).toMatchObject({ id: "d", ids: ["d", "e"], kind: "run", ms: 4500, running: true });
  });

  it("合并后的根数不超过能放下的数，压缩之类的事件留一道竖线", () => {
    const items = [
      ...Array.from({ length: 9 }, (_, i) => ({ id: `s${i}`, kind: "read" as const, ms: 1000, label: "读", running: false })),
      { id: "ev", ev: true as const },
      ...Array.from({ length: 3 }, (_, i) => ({ id: `t${i}`, kind: "run" as const, ms: 1000, label: "跑", running: false })),
    ];
    const bars = mergeBars(items, 4);
    expect(bars.filter((bar) => !bar.ev).length).toBeLessThanOrEqual(5);
    expect(bars.some((bar) => bar.ev)).toBe(true);
    expect(bars.filter((bar) => !bar.ev).reduce((sum, bar) => sum + bar.ids.length, 0)).toBe(12);
  });
});

describe("步骤的动作和对象", () => {
  it.each([
    [{ name: "bash", args: { command: "npm test" } }, { verb: "运行", kind: "run", obj: "npm test", mono: true }],
    [{ name: "read", args: { path: "src/a.ts" } }, { verb: "读取", kind: "read", obj: "src/a.ts", mono: true }],
    [{ name: "edit", args: { path: "src/b.ts" } }, { verb: "修改", kind: "edit", obj: "src/b.ts", mono: true }],
    [{ name: "write", args: { path: "out/r.md" } }, { verb: "写入", kind: "write", obj: "out/r.md", mono: true }],
    [{ name: "grep", args: { pattern: "TODO" } }, { verb: "搜索", kind: "search", obj: "TODO", mono: false }],
    [{ name: "web_search", args: { query: "封路公告" } }, { verb: "搜索", kind: "search", obj: "封路公告", mono: false }],
    [{ name: "web_fetch", args: { url: "https://example.org" } }, { verb: "打开网页", kind: "web", obj: "https://example.org", mono: true }],
    [{ name: "ls", args: { path: "data" } }, { verb: "查看目录", kind: "list", obj: "data", mono: true }],
    [{ name: "report", args: {} }, { verb: "提交结果", kind: "done", obj: "", mono: false }],
  ])("%j 的动作", (fields, expected) => {
    const label = stepLabel(tool("x", 0, { ...fields, title: "标题" }));
    expect(label).toMatchObject(expected);
  });

  it("认不出的工具：动作写调用，对象取服务端的标题", () => {
    expect(stepLabel(tool("x", 0, { name: "some_mcp_tool", title: "调用 weather · 查询" }))).toMatchObject({ verb: "调用", obj: "weather · 查询", kind: "other" });
  });

  it("没有参数的工具用标题做对象", () => {
    expect(stepLabel(tool("x", 0, { name: "edit", args: {}, title: "修改 c.ts" })).obj).toBe("修改 c.ts");
  });

  it("思考和说话取第一行", () => {
    expect(stepLabel({ id: "k", kind: "thinking", at: at(0), text: "先看表头\n再决定主键" })).toMatchObject({ verb: "思考", obj: "先看表头", kind: "think" });
    expect(stepLabel({ id: "s", kind: "text", at: at(0), from: "assistant", text: "好了" })).toMatchObject({ verb: "说", obj: "好了", kind: "say" });
  });
});

describe("过程的行", () => {
  it("偏移按任务开始时间算；思考的用时到下一行开始为止", () => {
    const rows = procRows(
      [
        { id: "k", kind: "thinking", at: at(0), text: "想一想" },
        tool("r", 4, { durationMs: 2000 }),
        { id: "k2", kind: "thinking", at: at(10), text: "最后一段" },
      ],
      START,
      false,
    );
    expect(rows.map((row) => [row.type, row.offsetMs, row.durMs])).toEqual([
      ["think", 0, 4000],
      ["tool", 4000, 2000],
      ["think", 10_000, undefined],
    ]);
    expect(rows[2]!.running).toBe(false);
  });

  it("任务还在跑时，末尾没有下文的思考标为正在进行", () => {
    const rows = procRows([{ id: "k", kind: "thinking", at: at(3), text: "还在想" }], START, true);
    expect(rows[0]).toMatchObject({ type: "think", running: true });
  });

  it("空的思考不出行；补充要求是事件行，Hob 的提醒按分钟数重写", () => {
    const rows = procRows(
      [
        { id: "e", kind: "thinking", at: at(0), text: "   " },
        { id: "u", kind: "text", at: at(5), from: "user", text: "换个方向", queued: true },
        { id: "h", kind: "text", at: at(600), from: "hob", text: "原文", args: { minutes: 12, expect: 10 } },
      ],
      START,
      false,
    );
    expect(rows.map((row) => row.type)).toEqual(["event", "event"]);
    expect(rows[0]).toMatchObject({ label: "补充要求已交给任务，读到后接着做", text: "换个方向" });
    expect(rows[1]!.text).toContain("12");
  });

  it("在跑的工具用总用时算到现在；柱子和列表用同一个数", () => {
    const rows = procRows([tool("r", 10, { running: true })], START, true);
    expect(rowMs(rows[0]!, 70_000)).toBe(60_000);
    expect(barsOf(rows, 70_000)).toEqual([expect.objectContaining({ id: "r", ms: 60_000, running: true })]);
  });

  it("正在做的那一步：在跑的工具优先，其次末尾的思考", () => {
    const toolRunning = procRows([tool("a", 0, { running: true })], START, true);
    expect(currentRow(toolRunning)?.id).toBe("a");
    const thinking = procRows([tool("a", 0, { durationMs: 1000 }), { id: "k", kind: "thinking", at: at(3), text: "想" }], START, true);
    expect(currentRow(thinking)?.id).toBe("k");
    expect(currentRow(procRows([tool("a", 0, { durationMs: 1000 })], START, false))).toBeUndefined();
  });
});
