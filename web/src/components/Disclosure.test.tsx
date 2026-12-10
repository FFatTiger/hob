import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Job, JobStep } from "../../../shared/types.ts";

const state = vi.hoisted(() => ({
  job: {
    id: "t-lazy",
    assistantId: "hob",
    title: "懒挂载测试任务",
    instruction: "检查折叠边界",
    status: "done" as Job["status"],
    summary: "摘要",
    createdAt: "2026-11-04T00:00:00Z",
    stats: { reads: 0, commands: 0, edits: 0 },
    activity: [],
  } as Job,
  steps: [] as JobStep[],
}));

vi.mock("../store.ts", () => {
  const get = () => ({
    page: "main",
    panelStack: [{ kind: "job" as const, id: state.job.id }],
    jobs: { [state.job.id]: state.job },
    steps: { [state.job.id]: state.steps },
    assistants: [],
    groups: [],
    locale: "zh-CN",
    worklog: null,
  });
  return {
    backPanel: vi.fn(),
    closePanelPages: vi.fn(),
    closeSheet: vi.fn(),
    collapsePanel: vi.fn(),
    sedimentJob: vi.fn(),
    setJobKeepWork: vi.fn(),
    togglePreviewFull: vi.fn(),
    fetchFileMeta: vi.fn(),
    loadJobFiles: vi.fn(),
    loadModels: vi.fn(),
    loadWorklog: vi.fn(),
    moreWorklog: vi.fn(),
    openFilePreview: vi.fn(),
    openJob: vi.fn(),
    replyJob: vi.fn(),
    select: vi.fn(),
    selectGroup: vi.fn(),
    stopJob: vi.fn(),
    useApp: get,
    useAppSelect: <T,>(fn: (s: ReturnType<typeof get>) => T) => fn(get()),
    shallow: Object.is,
  };
});

import { Disclosure } from "./Disclosure.tsx";
import { JobOverlay } from "./JobDetail.tsx";

function makeSteps(count: number): JobStep[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `step-${i + 1}`,
    kind: "tool" as const,
    at: "2026-11-04T00:00:00Z",
    name: "edit",
    title: `编辑文件 #${i + 1}`,
    args: { path: `/work/file-${i + 1}.ts`, edits: [{ oldText: `old-${i + 1}`, newText: `new-${i + 1}` }] },
    output: `STEP_OUTPUT_${i + 1}`,
  }));
}

describe("Disclosure 懒挂载与 keepMounted", () => {
  it("默认闭合态不挂载 children，且不执行懒渲染函数", () => {
    const renderBody = vi.fn(() => <div className="lazy-body">懒内容</div>);
    const htmlNode = renderToStaticMarkup(
      <Disclosure label="详情" open={false} onToggle={() => {}}>
        <div className="lazy-body">隐藏正文</div>
      </Disclosure>,
    );
    expect(htmlNode).toContain('aria-expanded="false"');
    expect(htmlNode).toContain('class="expand"');
    expect(htmlNode).not.toContain("隐藏正文");

    const htmlFn = renderToStaticMarkup(
      <Disclosure label="详情" open={false} onToggle={() => {}}>
        {renderBody}
      </Disclosure>,
    );
    expect(renderBody).not.toHaveBeenCalled();
    expect(htmlFn).not.toContain("懒内容");
  });

  it("展开态立即挂载 children（支持 ReactNode 与懒渲染函数）", () => {
    const renderBody = vi.fn(() => <div className="lazy-body">已展开函数正文</div>);
    const htmlNode = renderToStaticMarkup(
      <Disclosure label="详情" open onToggle={() => {}}>
        <div className="lazy-body">已展开节点正文</div>
      </Disclosure>,
    );
    expect(htmlNode).toContain('aria-expanded="true"');
    expect(htmlNode).toContain('class="expand open"');
    expect(htmlNode).toContain("已展开节点正文");

    const htmlFn = renderToStaticMarkup(
      <Disclosure label="详情" open onToggle={() => {}}>
        {renderBody}
      </Disclosure>,
    );
    expect(renderBody).toHaveBeenCalledTimes(1);
    expect(htmlFn).toContain("已展开函数正文");
  });

  it("显式传 keepMounted 时闭合态仍保留 children", () => {
    const html = renderToStaticMarkup(
      <Disclosure label="卡片折叠" open={false} onToggle={() => {}} keepMounted>
        <div className="kept-body">保活内容</div>
      </Disclosure>,
    );
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("保活内容");
  });

  it("无 children 时不渲染 .expand 容器", () => {
    const html = renderToStaticMarkup(<Disclosure label="仅标题" open={false} onToggle={() => {}} />);
    expect(html).not.toContain('class="expand');
  });
});

describe("JobDetail 步骤折叠与懒挂载边界", () => {
  it("已结束长任务（25 步）默认只挂载前 8 步标题，其余 17 步与全部步骤正文均不挂载", () => {
    state.job = { ...state.job, status: "done" };
    state.steps = makeSteps(25);
    const html = renderToStaticMarkup(<JobOverlay />);
    expect(html).toContain("编辑文件 #1");
    expect(html).toContain("编辑文件 #8");
    expect(html).not.toContain("编辑文件 #9");
    expect(html).toContain("其余步骤");
    expect(html).toContain(">17<");
    expect(html).not.toContain("jd-tool-body");
    expect(html).not.toContain("STEP_OUTPUT_1");
  });

  it("运行中超长任务（30 步）仅直接挂载最新 20 步标题，较早 10 步折叠且不挂载步骤正文", () => {
    state.job = { ...state.job, status: "running" };
    state.steps = makeSteps(30);
    const html = renderToStaticMarkup(<JobOverlay />);
    expect(html).not.toContain("编辑文件 #10");
    expect(html).toContain("编辑文件 #11");
    expect(html).toContain("编辑文件 #30");
    expect(html).toContain("其余步骤");
    expect(html).toContain(">10<");
    expect(html).not.toContain("jd-tool-body");
    expect(html).not.toContain("STEP_OUTPUT_30");
  });
});
