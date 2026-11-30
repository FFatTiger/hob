// 详情页左边那个头像真的画出来了（不走 sprites.tsx 的替身）：看的是正在用的这一套时，左边是火苗里这个助手自己的头像，
// 自画道具（助手自己画的像素图）也在上面；右边才是这个系列里的角色。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AssistantSummary } from "../../../shared/types.ts";

const state = vi.hoisted(() => ({ data: {} as Record<string, unknown> }));
vi.mock("../store.ts", () => ({
  useApp: () => state.data,
  startAvatarGen: async () => null,
  startAvatarGenCast: async () => null,
  retryAvatarGen: async () => null,
  acceptAvatarGen: async () => null,
  saveSettings: async () => true,
  exportAvatarSeries: async () => null,
  setSection: vi.fn(),
  closeSub: vi.fn(),
  designAvatarSeries: Object.assign(async () => ({ error: null }), { remove: async () => ({ error: null }) }),
}));
vi.mock("./Panel.tsx", () => ({ SpritePicker: ({ aid }: { aid: string }) => <div data-picker={aid} /> }));

import { SeriesDetail } from "./SeriesDetail.tsx";

const base = { duty: "", primary: false, pinned: false, hidden: false, notify: true, createdAt: "2026-01-01T00:00:00.000Z", unread: 0, busy: false };

const team: AssistantSummary[] = [
  { ...base, id: "hob", name: "Hob", sprite: "hob", primary: true },
  {
    ...base,
    id: "house",
    name: "相册助手",
    sprite: "custom",
    prop: {
      art: [
        "................", "................", "................", "................", "................",
        "................", "................", "................", "................",
        "..........kkkkk.", "..........kwwwk.", "..........kwrwk.", "..........kwrwk.", "..........kwwwk.", "..........kkkkk.",
        "................",
      ],
      pal: { w: "#fff3d6", r: "#ff8a00" },
      dx: 0,
    },
  },
];

const setup = (avatarSeries: string) => {
  state.data = {
    assistants: team,
    avatarGen: { generated: [], runs: [], series: [], seriesErrors: [] },
    settings: { revision: 1, settings: { general: { avatarSeries }, image: { source: "off" } } },
    notice: null,
  };
};

/** 一个助手那一行到它名字之前的标记。 */
function rowOf(html: string, name: string): string {
  const at = html.indexOf(`<span class="rname">${name}</span>`);
  expect(at).toBeGreaterThan(-1);
  const start = html.lastIndexOf('<div class="list-row', at);
  return html.slice(start, at);
}

describe("详情页左边的头像", () => {
  it("看的就是正在用的那一套：左边是火苗里这个助手自己的头像，自画道具也画出来", () => {
    setup("animals-pixel");
    const html = renderToStaticMarkup(<SeriesDetail id="animals-pixel" />);
    const row = rowOf(html, "相册助手");
    expect(row).toContain('title="原来的头像"');
    // 自画道具的两个颜色（橙、米白）只可能来自火苗那个头像
    expect(row).toContain(encodeURIComponent("#ff8a00"));
    expect(row).toContain(encodeURIComponent("#fff3d6"));
    // 右边是这个系列里的角色，和左边不是同一张图
    expect(row).toContain('title="在这个系列里的角色"');
    const images = [...row.matchAll(/href="(data:image\/svg\+xml,[^"]*)"/g)].map((m) => m[1]);
    expect(new Set(images).size).toBeGreaterThan(1);
  });

  it("看的不是正在用的那一套：左边还是当前启用的那一套", () => {
    setup("flame");
    const html = renderToStaticMarkup(<SeriesDetail id="animals-pixel" />);
    const row = rowOf(html, "相册助手");
    expect(row).toContain('title="现在的头像"');
    expect(row).not.toContain('title="原来的头像"');
  });
});
