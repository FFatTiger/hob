import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ANIMALS_FLAT_SERIES, FLAME_SERIES, PIXEL_LION_SERIES, type VectorAvatarSeries } from "../../../shared/avatar-series.ts";
import type { AssistantSummary, GroupSummary } from "../../../shared/types.ts";

vi.mock("../store.ts", () => ({
  openGroup: vi.fn(),
  shallow: () => false,
  useAppSelect: (pick: (state: unknown) => unknown) => pick({ assistants: [], groupPrefs: {} }),
  closeAssistantMenu: vi.fn(),
  pinConversation: vi.fn(),
  saveListOrder: vi.fn(),
  savePinOrder: vi.fn(),
}));

import { GroupCluster } from "./Groups.tsx";
import { Avatar, AvatarSeriesProvider } from "../sprites.tsx";

/** 最小的矢量样例：两个角色，一个带按状态换的嘴。 */
const VECTOR_SAMPLE: VectorAvatarSeries = {
  id: "vector-sample",
  name: "矢量样例",
  kind: "vector",
  viewBoxSize: 64,
  ink: "#40261a",
  hob: "hub",
  supportsProps: false,
  colorSlots: { body: "primary", shade: "secondary" },
  characters: [
    {
      id: "hub",
      name: "中枢",
      keywords: ["主助手"],
      defaultColor: "orange",
      parts: [
        { d: "M8 16h48v36H8z", fill: "body", stroke: "ink", strokeWidth: 3, role: "body" },
        { d: "M22 30h6v6h-6z", fill: "ink", role: "eyes" },
        { d: "M36 30h6v6h-6z", fill: "ink", role: "eyes" },
        { d: "M24 44h16", stroke: "ink", strokeWidth: 3, role: "mouth" },
      ],
      expressions: { done: { mouth: [{ d: "M22 42q10 8 20 0", stroke: "ink", strokeWidth: 3 }] } },
    },
    {
      id: "node",
      name: "节点",
      keywords: ["任务"],
      defaultColor: "blue",
      parts: [
        { d: "M32 6 58 32 32 58 6 32z", fill: "shade", stroke: "ink", strokeWidth: 3, role: "body" },
        { d: "M26 30h6v6h-6z", fill: "ink", role: "eyes" },
        { d: "M38 30h6v6h-6z", fill: "ink", role: "eyes" },
      ],
    },
  ],
};

/** 像素画在 <image href="data:image/svg+xml,..."> 里，解开看里面画了哪些颜色。 */
function drawnColors(html: string): string[] {
  const href = /href="(data:image\/svg\+xml,[^"]+)"/.exec(html)?.[1];
  if (!href) return [];
  const svg = decodeURIComponent(href.slice("data:image/svg+xml,".length));
  return [...new Set([...svg.matchAll(/fill="(#[0-9a-f]{6})"/gi)].map((match) => match[1].toLowerCase()))];
}

const avatar = (over: Partial<AssistantSummary> & { id: string }): AssistantSummary => ({
  name: over.id,
  duty: "",
  sprite: "hob",
  primary: false,
  pinned: false,
  hidden: false,
  notify: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  unread: 0,
  busy: false,
  ...over,
});

describe("头像组件按系列画", () => {
  it("没有系列上下文时照旧画火苗", () => {
    const html = renderToStaticMarkup(<Avatar sprite="hob" size={40} />);
    expect(drawnColors(html)).toContain("#ffcf4a");
  });

  it("眼睛四个方向各一个步长：狮子往上是 2px、往下是 0，火苗四个方向都还是 1px", () => {
    const flame = renderToStaticMarkup(<Avatar sprite="hob" size={40} motion="think" />);
    for (const dir of ["l", "r", "u", "d"]) expect(flame).toMatch(new RegExp(`--eye-${dir}:1px`));
    const lion = renderToStaticMarkup(<Avatar series={PIXEL_LION_SERIES} character="lion" sprite="hob" size={96} motion="think" />);
    expect(lion).toMatch(/--eye-u:2px/);
    expect(lion).toMatch(/--eye-d:0px/);
    expect(lion).toMatch(/--eye-l:0\.7142857142857143px/);
    expect(lion).toMatch(/--eye-r:0\.7142857142857143px/);
  });

  it("生图系列直接画那张图，不跟助手颜色变，也不做眨眼动画", () => {
    const html = renderToStaticMarkup(
      <AvatarSeriesProvider series={ANIMALS_FLAT_SERIES} picks={{ a: "panda" }}>
        <Avatar assistantId="a" sprite="server:teal" size={40} motion="think" mark="done" />
      </AvatarSeriesProvider>,
    );
    expect(html).toContain('src="/avatars/animals-flat/panda.webp"');
    expect(html).not.toContain("av-motion");
    expect(html).not.toContain("av-eyes");
    // 状态标记照常
    expect(html).toContain("av-mark present done");
  });

  it("换了系列，同一个助手的头像跟着变", () => {
    const flame = renderToStaticMarkup(
      <AvatarSeriesProvider series={FLAME_SERIES} picks={{ a: "server" }}>
        <Avatar assistantId="a" sprite="server:teal" size={40} />
      </AvatarSeriesProvider>,
    );
    const image = renderToStaticMarkup(
      <AvatarSeriesProvider series={ANIMALS_FLAT_SERIES} picks={{ a: "penguin" }}>
        <Avatar assistantId="a" sprite="server:teal" size={40} />
      </AvatarSeriesProvider>,
    );
    expect(flame).not.toContain("<img");
    expect(image).toContain('src="/avatars/animals-flat/penguin.webp"');
  });

  it("矢量系列画成 path，表情按状态换", () => {
    const normal = renderToStaticMarkup(<Avatar series={VECTOR_SAMPLE} character="hub" sprite="hob" size={40} />);
    expect(normal).toContain("<path");
    expect(normal).not.toContain("M22 42q10 8 20 0");
    const done = renderToStaticMarkup(<Avatar series={VECTOR_SAMPLE} character="hub" sprite="hob" size={40} mark="done" />);
    expect(done).toContain("M22 42q10 8 20 0");
  });

  it("群头像的几个成员也跟着系列走", () => {
    const hob = avatar({ id: "hob", name: "Hob", primary: true, sprite: "hob", duty: "主助手" });
    const writer = avatar({ id: "writer", name: "写作", sprite: "page", duty: "周报和文章" });
    const ops = avatar({ id: "ops", name: "服务器", sprite: "server", duty: "线上和机器" });
    const group = {
      id: "g-1",
      name: "家里机器",
      purpose: "备份",
      ownerId: "hob",
      members: ["hob", "writer", "ops"],
      createdAt: "2026-01-01T00:00:00.000Z",
      unread: 0,
      busy: [],
    } as GroupSummary;
    const picks = { hob: "lion", writer: "cat", ops: "penguin" };
    const html = renderToStaticMarkup(
      <AvatarSeriesProvider series={ANIMALS_FLAT_SERIES} picks={picks}>
        <GroupCluster g={group} assistants={[hob, writer, ops]} size={40} />
      </AvatarSeriesProvider>,
    );
    expect(html.match(/<img /g)).toHaveLength(3);
    expect(html).toContain("/avatars/animals-flat/lion.webp");
    expect(html).toContain("/avatars/animals-flat/cat.webp");
    expect(html).toContain("/avatars/animals-flat/penguin.webp");
  });
});
