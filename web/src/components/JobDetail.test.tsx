import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { JobStatus, JobStep } from "../../../shared/types.ts";

const state = vi.hoisted(() => ({
  status: "done" as string,
  sediment: undefined as undefined | { status: "running" },
  steps: undefined as JobStep[] | undefined,
  keepWork: undefined as boolean | undefined,
  workCleaned: undefined as Job["workCleaned"],
  desktop: undefined as Job["desktop"],
  screensSnapshot: {
    screens: [] as any[],
    profiles: { hob: "hob" } as Record<string, string>,
    catalog: [{ id: "hob", assistantId: "hob", kind: "primary", loginIsolation: "shared" }] as any[],
    users: {} as Record<string, any[]>,
    connected: true,
  },
}));
vi.mock("../desktop-screens.ts", () => ({ useDesktopScreens: () => state.screensSnapshot }));
vi.mock("../store.ts", () => {
  const get = () => ({
    page: "main", panelStack: [{ kind: "job", id: "t-1" }],
    jobs: {
      "t-1": {
        id: "t-1", assistantId: "hob", title: "测试任务", instruction: "测试",
        status: state.status, sediment: state.sediment, summary: "报告内容", files: ["/work/结果.md"],
        createdAt: "2026-11-04T00:00:00Z", stats: { reads: 0, commands: 0, edits: 0 }, activity: [],
        ...(state.keepWork !== undefined ? { keepWork: state.keepWork } : {}),
        ...(state.workCleaned ? { workCleaned: state.workCleaned } : {}),
        ...(state.desktop ? { desktop: state.desktop } : {}),
      },
    },
    steps: { "t-1": state.steps }, assistants: [], groups: [], locale: "zh-CN", worklog: null,
  });
  return {
    backPanel: vi.fn(), closePanelPages: vi.fn(), closeSheet: vi.fn(), collapsePanel: vi.fn(), sedimentJob: vi.fn(), setJobKeepWork: vi.fn(), togglePreviewFull: vi.fn(), fetchFileMeta: vi.fn(), loadJobFiles: vi.fn(), loadModels: vi.fn(),
    loadWorklog: vi.fn(), moreWorklog: vi.fn(), openFilePreview: vi.fn(), openJob: vi.fn(),
    replyJob: vi.fn(), select: vi.fn(), selectGroup: vi.fn(), stopJob: vi.fn(),
    useApp: get,
    useAppSelect: <T,>(fn: (s: ReturnType<typeof get>) => T) => fn(get()),
    shallow: Object.is,
  };
});

import { JobOverlay, openWorklogJob } from "./JobDetail.tsx";
import { openJob, select, selectGroup } from "../store.ts";
import type { Job } from "../../../shared/types.ts";

it("工作记录中的群任务打开原话题和任务详情", () => {
  const job = { id: "j-group", assistantId: "dev", groupId: "g-topic" } as Job;
  openWorklogJob(job, true, true);
  expect(selectGroup).toHaveBeenCalledWith("g-topic", true, true, true);
  expect(select).not.toHaveBeenCalled();
  expect(openJob).toHaveBeenCalledWith("j-group");
});

describe("任务详情回复", () => {
  it.each<JobStatus>(["done", "stuck", "failed", "stopped"])("%s 显示继续输入", (status) => {
    state.status = status;
    expect(renderToStaticMarkup(<JobOverlay />)).toContain('placeholder="继续输入…"');
  });
  it("运行中的任务保留补充提示且不显示报告和产出", () => {
    state.status = "running";
    const html = renderToStaticMarkup(<JobOverlay />);
    expect(html).toContain('placeholder="补充说明或更正方向"');
    expect(html).not.toContain("报告内容");
    expect(html).not.toContain("产出文件");
  });
  it("按任务沉淀状态禁用按钮", () => {
    state.status = "done";
    state.sediment = { status: "running" };
    expect(renderToStaticMarkup(<JobOverlay />)).toContain('class="run-menu-item" role="menuitem" disabled=""');
    expect(renderToStaticMarkup(<JobOverlay />)).toContain("正在沉淀…");
    state.sediment = undefined;
    expect(renderToStaticMarkup(<JobOverlay />)).not.toContain('class="run-menu-item" role="menuitem" disabled=""');
  });
  it("详情把沉淀步骤放在独立的沉淀技能折叠行", () => {
    state.status = "done";
    state.sediment = { status: "running" };
    state.steps = [
      { id: "u1", kind: "text", at: "2026-11-04T01:00:00Z", from: "user", text: "沉淀技能" },
      { id: "s1", kind: "tool", at: "2026-11-04T01:01:00Z", name: "save_skill", title: "保存技能" },
    ];
    const html = renderToStaticMarkup(<JobOverlay />);
    expect(html).toContain("沉淀技能 · 沉淀技能中…");
    expect(html).toContain("1 步");
    state.steps = undefined;
    state.sediment = undefined;
  });
  it("结束任务先给交付文件，结论、过程、任务内容收成折叠行", () => {
    state.status = "done";
    const html = renderToStaticMarkup(<JobOverlay />);
    // 结论默认收起：只有折叠行，正文点开才挂
    expect(html).not.toContain("报告内容");
    const positions = ["结果.md", ">结论<", ">过程<", ">任务内容<"].map((text) => html.indexOf(text));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(html).toContain("结果.md");
    expect(html).not.toContain("源码.ts");
  });
  it("未清理任务显示保留工作目录开关，已清理任务显示清理原因且隐藏开关", () => {
    state.status = "done";
    state.workCleaned = undefined;
    state.keepWork = true;
    const uncleanedHtml = renderToStaticMarkup(<JobOverlay />);
    expect(uncleanedHtml).toContain("保留工作目录");
    expect(uncleanedHtml).toContain('aria-pressed="true"');

    state.keepWork = undefined;
    state.workCleaned = { at: "2026-11-10T08:00:00.000Z", reason: "age", bytes: 4096 };
    const ageHtml = renderToStaticMarkup(<JobOverlay />);
    expect(ageHtml).toContain("工作目录已在 11月10日 清理（任务结束超过 7 天）");
    expect(ageHtml).not.toContain("保留工作目录");

    state.workCleaned = { at: "2026-11-12T08:00:00.000Z", reason: "disk", bytes: 4096 };
    const diskHtml = renderToStaticMarkup(<JobOverlay />);
    expect(diskHtml).toContain("工作目录已在 11月12日 清理（磁盘空间不够）");
    expect(diskHtml).not.toContain("保留工作目录");
    state.workCleaned = undefined;
  });

  it("仅非主屏任务展示屏幕标签，存活屏幕显示查看桌面、已销毁临时屏隐藏查看桌面", () => {
    state.status = "done";
    state.steps = [{ id: "b1", kind: "tool", at: "2026-11-04T00:01:00Z", name: "browser_open", title: "打开页面" }];
    // 主屏任务：不展示屏幕标签，照旧显示查看桌面
    state.desktop = { mode: "primary" };
    const primaryHtml = renderToStaticMarkup(<JobOverlay />);
    expect(primaryHtml).not.toContain("jd-desktop-tag");
    expect(primaryHtml).toContain("查看桌面");

    // 存活临时屏任务：显示临时屏幕标签与查看桌面
    state.screensSnapshot = {
      screens: [{ id: "ep-1", running: true, browserRunning: true, viewers: 0, lastActiveAt: null, isolated: true, ephemeral: true }],
      profiles: { hob: "hob" },
      catalog: [
        { id: "hob", assistantId: "hob", kind: "primary", loginIsolation: "shared" },
        { id: "ep-1", assistantId: "hob", kind: "ephemeral", name: "访客检查", loginIsolation: "isolated" },
        { id: "sc-demo", assistantId: "hob", kind: "named", name: "项目演示后台", loginIsolation: "isolated" },
      ],
      users: {},
      connected: true,
    };
    state.status = "running";
    state.desktop = { mode: "ephemeral", screenId: "ep-1", loginIsolation: "isolated" };
    const liveEphemeralHtml = renderToStaticMarkup(<JobOverlay />);
    expect(liveEphemeralHtml).toContain("临时屏幕 · 独立登录");
    expect(liveEphemeralHtml).not.toContain("已销毁");
    expect(liveEphemeralHtml).toContain("查看桌面");

    // 已销毁临时屏任务：显示「已销毁」标签且不展示「查看桌面」
    state.status = "done";
    state.desktop = { mode: "ephemeral", screenId: "ep-old", loginIsolation: "isolated", destroyedAt: "2026-11-04T00:10:00Z" };
    const destroyedHtml = renderToStaticMarkup(<JobOverlay />);
    expect(destroyedHtml).toContain("临时屏幕 · 独立登录（已销毁）");
    expect(destroyedHtml).not.toContain("查看桌面");

    // 存活长期屏任务：显示长期屏幕名称与独立登录，并显示查看桌面
    state.desktop = { mode: "named", screenId: "sc-demo", loginIsolation: "isolated" };
    const namedHtml = renderToStaticMarkup(<JobOverlay />);
    expect(namedHtml).toContain("长期屏幕 · 项目演示后台 · 独立登录");
    expect(namedHtml).toContain("查看桌面");

    state.desktop = undefined;
    state.steps = undefined;
  });
});
