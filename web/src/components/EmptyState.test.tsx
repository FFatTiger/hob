import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { EmptyState, FilterEmpty } from "./EmptyState.tsx";

describe("EmptyState", () => {
  it("渲染图标、短标题和主次按钮，且整页与紧凑尺寸有区分", () => {
    const onPrimary = vi.fn();
    const onSecondary = vi.fn();
    const pageHtml = renderToStaticMarkup(
      <EmptyState
        icon="apps"
        title="还没有应用"
        action={{ label: "让 Hob 做一个", onClick: onPrimary }}
        secondaryAction={{ label: "浏览市场", onClick: onSecondary }}
      />,
    );
    expect(pageHtml).toContain("hob-empty-state page");
    expect(pageHtml).toContain("<svg");
    expect(pageHtml).toContain("还没有应用");
    expect(pageHtml).toContain("hob-btn-primary");
    expect(pageHtml).toContain("让 Hob 做一个");
    expect(pageHtml).toContain("hob-state-link");
    expect(pageHtml).toContain("浏览市场");

    const compactHtml = renderToStaticMarkup(
      <EmptyState
        size="compact"
        icon="clock"
        title="还没有定时任务"
        action={{ label: "新建定时任务", onClick: onPrimary }}
      />,
    );
    expect(compactHtml).toContain("hob-empty-state compact");
    expect(compactHtml).toContain("hob-btn-sm");
    expect(compactHtml).toContain("还没有定时任务");
    expect(compactHtml).toContain("新建定时任务");
  });

  it("FilterEmpty 固定渲染「没有找到」和「清空筛选」", () => {
    const html = renderToStaticMarkup(<FilterEmpty onReset={() => {}} />);
    expect(html).toContain("没有找到");
    expect(html).toContain("清空筛选");
  });
});
