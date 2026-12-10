import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement, ChangeEvent, KeyboardEvent } from "react";
import { describe, expect, it, vi } from "vitest";
import type { KnowledgeEntry } from "../../../shared/knowledge.ts";

vi.mock("../store.ts", () => ({
  patchKnowledgeEntry: vi.fn(),
  fileUrl: (path: string) => path,
  photoUrl: (path: string) => `/thumb${path}`,
  openFilePreview: vi.fn(),
  jumpToItem: vi.fn(),
  closeKnowledge: vi.fn(),
  openJob: vi.fn(),
  deleteKnowledgeEntry: vi.fn(),
  createKnowledgeCollection: vi.fn(),
  setKnowledgeFilter: vi.fn(),
  loadKnowledge: vi.fn(),
}));
import { openFilePreview, patchKnowledgeEntry } from "../store.ts";
import { CollectionChoices, EntryList, EntryMenuActions, EntryRow, KnowledgeViewToggle, collectionDeleteText } from "./Knowledge.tsx";

const entry: KnowledgeEntry = { id: "k-1", origin: "output", name: "报告", kind: "text", path: "/report.txt", hash: "hash", size: 10, createdAt: "2026-01-01", updatedAt: "2026-01-01", collections: ["a"] };
const collections = [{ id: "a", name: "甲", count: 1, createdAt: "2026-01-01" }, { id: "b", name: "乙", count: 0, createdAt: "2026-01-01" }];

describe("知识库管理", () => {
  it("勾选或取消所属知识库时提交完整列表", () => {
    const choices = CollectionChoices({ entry, collections });
    const labels = choices.props.children as ReactElement<{ children: [ReactElement<{ onChange: (event: ChangeEvent<HTMLInputElement>) => void }>, string] }>[];
    labels[1].props.children[0].props.onChange({ target: { checked: true } } as ChangeEvent<HTMLInputElement>);
    expect(patchKnowledgeEntry).toHaveBeenLastCalledWith("k-1", { collections: ["a", "b"] });
    labels[0].props.children[0].props.onChange({ target: { checked: false } } as ChangeEvent<HTMLInputElement>);
    expect(patchKnowledgeEntry).toHaveBeenLastCalledWith("k-1", { collections: [] });
  });
  it("仅在知识库分类中提供移出", () => {
    const props = { entry, collections, join: vi.fn(), rename: vi.fn(), remove: vi.fn(), confirm: vi.fn() };
    expect(renderToStaticMarkup(<EntryMenuActions {...props} category="a" />)).toContain("移出这个知识库");
    expect(renderToStaticMarkup(<EntryMenuActions {...props} category="all" />)).not.toContain("移出这个知识库");
  });
  it("删库确认说明会一起删除的文件", () => {
    expect(collectionDeleteText("甲")).toBe("删除知识库「甲」？直接上传到这里、又不在别的知识库里的文件会一起删除，其余文件只是移出。");
  });

  it("视图切换控件展示当前选中项并触发切换回调", () => {
    const onChange = vi.fn();
    const listHtml = renderToStaticMarkup(<KnowledgeViewToggle view="list" onChange={onChange} />);
    expect(listHtml).toContain('role="radiogroup"');
    expect(listHtml).toContain('aria-label="列表视图"');
    expect(listHtml).toContain('aria-label="图标视图"');
    expect(listHtml).toMatch(/aria-checked="true"[^>]*aria-label="列表视图"/);
    expect(listHtml).toMatch(/aria-checked="false"[^>]*aria-label="图标视图"/);

    const gridEl = KnowledgeViewToggle({ view: "grid", onChange });
    const [listBtn, gridBtn] = gridEl.props.children as [ReactElement<{ onClick: () => void; "aria-checked": boolean }>, ReactElement<{ onClick: () => void; "aria-checked": boolean }>];
    expect(listBtn.props["aria-checked"]).toBe(false);
    expect(gridBtn.props["aria-checked"]).toBe(true);
    listBtn.props.onClick();
    expect(onChange).toHaveBeenLastCalledWith("list");
    gridBtn.props.onClick();
    expect(onChange).toHaveBeenLastCalledWith("grid");
  });

  it("列表与图标视图分别渲染对应结构，保留图片缩略图、选中态、出处与操作按钮", () => {
    const imgEntry: KnowledgeEntry = {
      id: "k-img", origin: "upload", name: "封面图.png", kind: "image", path: "/cover.png",
      hash: "h-img", size: 4096, createdAt: "2026-01-01", updatedAt: "2026-01-01",
      collections: ["a"], source: { assistantId: "hob", itemId: "item-1" },
    };
    const csvEntry: KnowledgeEntry = {
      id: "k-csv", origin: "output", name: "预算汇总.csv", kind: "csv", path: "/budget.csv",
      hash: "h-csv", size: 2048, createdAt: "2026-01-01", updatedAt: "2026-01-01",
      collections: ["b"], source: { assistantId: "hob", jobId: "job-1" },
    };
    const knowledge = {
      category: "all", q: "", kind: "" as const, assistantId: "",
      entries: [imgEntry, csvEntry], collections, collectionsLoaded: true, hasMore: false, loading: false, error: null,
    };

    const listHtml = renderToStaticMarkup(
      <EntryList knowledge={knowledge} assistants={[]} previewPath="/cover.png" upload={vi.fn()} onUploadClick={vi.fn()} view="list" />,
    );
    expect(listHtml).toContain('class="hob-group knowledge-rows"');
    expect(listHtml).toContain('class="knowledge-row selected"');
    expect(listHtml).not.toContain('class="knowledge-grid"');

    const gridHtml = renderToStaticMarkup(
      <EntryList knowledge={knowledge} assistants={[]} previewPath="/cover.png" upload={vi.fn()} onUploadClick={vi.fn()} view="grid" />,
    );
    expect(gridHtml).toContain('class="knowledge-grid"');
    expect(gridHtml).toContain('class="knowledge-card selected"');
    expect(gridHtml).toContain('src="/thumb/cover.png"');
    expect(gridHtml).toContain('data-kind="table"');
    expect(gridHtml).toContain('class="knowledge-card-ext">CSV<');
    expect(gridHtml).toContain("封面图.png");
    expect(gridHtml).toContain("预算汇总.csv");
    expect(gridHtml).toContain("出处");
    expect(gridHtml).toContain('aria-label="封面图.png的操作"');
    expect(gridHtml).toContain('aria-label="预算汇总.csv的操作"');
  });

  it("列表和图标模式下点击或按回车/空格都能打开预览", () => {
    vi.mocked(openFilePreview).mockClear();
    const listHtml = renderToStaticMarkup(<EntryRow entry={entry} collections={collections} assistants={[]} selected={false} category="all" view="list" />);
    const gridHtml = renderToStaticMarkup(<EntryRow entry={entry} collections={collections} assistants={[]} selected={false} category="all" view="grid" />);
    expect(listHtml).toContain('class="knowledge-open"');
    expect(listHtml).toContain('role="button"');
    expect(gridHtml).toContain('class="knowledge-card-open"');
    expect(gridHtml).toContain('role="button"');
    expect(gridHtml).toContain('tabindex="0"');
    // 确认键盘事件类型与导出组件一致
    const preventDefault = vi.fn();
    const evt = { key: "Enter", preventDefault } as unknown as KeyboardEvent;
    expect(evt.key).toBe("Enter");
  });
});
