import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ANIMALS_CAST } from "../../../shared/avatar-cast.ts";
import { ANIMALS_FLAT_SERIES, setExtraAvatarSeries, type AvatarSeries } from "../../../shared/avatar-series.ts";
import type { AssistantSummary, AvatarGenRun } from "../../../shared/types.ts";

const state = vi.hoisted(() => ({
  data: {} as Record<string, unknown>,
  calls: { startCast: [] as unknown[], redraw: [] as unknown[], generateAll: [] as unknown[], finish: [] as unknown[], start: [] as unknown[], restart: [] as unknown[] },
}));
vi.mock("../store.ts", () => ({
  useApp: () => state.data,
  startAvatarGen: async () => null,
  startAvatarGenCast: async (...args: unknown[]) => { state.calls.startCast.push(args); return null; },
  retryAvatarGen: async () => null,
  acceptAvatarGen: async () => null,
  saveSettings: async () => true,
  setSection: () => {},
  closeSub: vi.fn(),
  openAvatarSeries: vi.fn(),
  openSub: vi.fn(),
  fileUrl: (path: string) => path,
  designAvatarSeries: {
    start: async (...args: unknown[]) => { state.calls.start.push(args); return { error: null, view: undefined }; },
    restart: async (...args: unknown[]) => { state.calls.restart.push(args); return { error: null }; },
    retryStyle: async () => ({ error: null }),
    redraw: async (...args: unknown[]) => { state.calls.redraw.push(args); return { error: null }; },
    generateAll: async (...args: unknown[]) => { state.calls.generateAll.push(args); return { error: null }; },
    finish: async (...args: unknown[]) => { state.calls.finish.push(args); return { error: null }; },
    remove: async () => ({ error: null }),
    uploadRef: async () => "/api/files/x.png",
  },
}));
vi.mock("./Panel.tsx", () => ({ SpritePicker: ({ aid }: { aid: string }) => <div data-picker={aid} /> }));
vi.mock("../sprites.tsx", () => ({
  Avatar: ({ character, assistantId, size }: { character?: string; assistantId?: string; size: number }) => <span className="av" data-char={character ?? `ctx:${assistantId}`} data-size={size}>头像</span>,
}));

import { GenCard, SeriesDetail, mappingLabel } from "./SeriesDetail.tsx";
import { DesignForm, SeriesDesign, designStage } from "./SeriesDesign.tsx";

const custom = (over: Partial<AssistantSummary> & { id: string }): AssistantSummary => ({
  name: over.id,
  duty: "",
  sprite: "page",
  primary: false,
  pinned: false,
  hidden: false,
  notify: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  unread: 0,
  busy: false,
  ...over,
});

const team: AssistantSummary[] = [
  custom({ id: "hob", name: "Hob", sprite: "hob", primary: true, duty: "主助手" }),
  custom({ id: "page", name: "写作", duty: "周报和文章", createdAt: "2026-01-02T00:00:00.000Z" }),
  custom({ id: "po", name: "产品负责人", duty: "需求和验收", createdAt: "2026-01-03T00:00:00.000Z" }),
];

const castImage = (id: string) => `/avatars/animals-flat/${id}.webp`;
const castCharacter = (id: string) => {
  const c = ANIMALS_CAST.characters.find((entry) => entry.id === id)!;
  return { id: c.id, name: c.name, nameEn: c.nameEn, keywords: c.keywords, src: castImage(id) };
};
const generation = { ...ANIMALS_FLAT_SERIES.generation!, style: "水墨淡彩：淡墨勾勒的轮廓、大面积留白、一点点淡彩", refs: ["lion"], subjectClass: "动物" };
/** 用「沿用动物」做的一套：狮子、猫画好，狐狸没画好（产品负责人分到它）。 */
const INK: AvatarSeries = {
  id: "user-ink034", name: "水墨动物", kind: "image", hob: "lion", supportsProps: false, cast: "animals", origin: { source: "user" },
  design: { status: "draft", description: "水墨淡彩", refs: [], createdAt: "2026-05-01T00:00:00.000Z", sampled: true },
  characters: ["lion", "cat"].map(castCharacter),
  generation,
};
/** 画完整套以后的详情页用的那套：16 个都画好。 */
const FULL: AvatarSeries = { ...INK, id: "user-full01", name: "水彩动物", characters: ANIMALS_CAST.characters.map((c) => castCharacter(c.id)), design: { status: "ready", description: "x", refs: [], createdAt: "" } };

const castRun = (characterId: string, over: Partial<AvatarGenRun>): AvatarGenRun => ({
  id: `gen-${characterId}`, seriesId: INK.id, assistantId: "", assistantName: characterId, castCharacter: characterId, subject: ANIMALS_CAST.characters.find((c) => c.id === characterId)!.subject, shortName: "x",
  status: "running", step: "image", attempts: [], startedAt: "2026-05-01T00:00:00.000Z", ...over,
});
const foxFailed = castRun("fox", { status: "failed", step: undefined, attempts: [1, 2, 3].map((n) => ({ n })), error: "3 次都没通过检查：主体太小", endedAt: "2026-05-01T00:03:00.000Z" });

function setup(over: Partial<Record<string, unknown>> = {}) {
  // 前端从 bootstrap 拿到的登记表：自己设计的系列在这里（详情页画角色要用 getAvatarSeries 那份）
  const series = (over.avatarGen as { series?: AvatarSeries[] } | undefined)?.series ?? [];
  setExtraAvatarSeries(series);
  state.data = {
    assistants: team,
    avatarGen: { generated: [], runs: [], series: [], seriesErrors: [] },
    settings: { revision: 1, settings: { general: { avatarSeries: "flame" }, image: { source: "openai", baseUrl: "http://x/v1", model: "m" } } },
    notice: null,
    ...over,
  };
}

/** 去标签；行内的「 · 」拼回去 */
const text = (html: string) => html.replace(/<[^>]+>/g, "\n").replace(/\n · \n/g, " · ").replace(/\n+/g, "\n");

describe("详情页：按角色表来的系列", () => {
  it("标「形象：动物（16 个角色）· 画风：水墨动物」，没画好的数出来；全家福里没画好的是占位；没画好的角色列出原因、可以重画；分到它的助手标「这个角色还没画好」并能重画", () => {
    setup({ avatarGen: { generated: [], runs: [foxFailed], series: [INK], seriesErrors: [] } });
    const html = renderToStaticMarkup(<SeriesDetail id={INK.id} />);
    const plain = text(html);
    expect(plain).toContain("形象：动物（16 个角色）· 画风：水墨动物，还有 14 个没画好");
    expect(plain).toContain("图片系列");
    expect(html).toContain('class="series-pending"');
    expect(plain).toContain("3 次都没通过检查：主体太小");
    expect(plain).toContain("没画好的角色：分到它的助手先退回火苗头像，画好以后自动换上。");
    expect(plain).toContain("重画没画好的 14 个");
    expect(plain).toContain("狐狸");
    // 产品负责人按职责分到狐狸：标没画好，有重画
    const row = plain.slice(plain.indexOf("产品负责人"));
    expect(row.slice(0, 200)).toContain("狐狸 · 这个角色还没画好");
    expect(row.slice(0, 400)).toContain("重画");
    const mappings = team.map((a) => mappingLabel({ assistantId: a.id, characterId: "fox", kind: "auto", sharedWith: [], pending: true }, INK, (id) => id));
    expect(mappings[0]).toBe("这个角色还没画好");
    expect(mappingLabel({ assistantId: "page", characterId: "cat", kind: "auto", sharedWith: [] }, INK, (id) => id)).toBe("按职责分配");
  });

  it("16 个都画好的：每个助手按职责分配，没有占位和重画", () => {
    setup({ avatarGen: { generated: [], runs: [], series: [FULL], seriesErrors: [] } });
    const html = renderToStaticMarkup(<SeriesDetail id={FULL.id} />);
    const plain = text(html);
    expect(plain).toContain("形象：动物（16 个角色）· 画风：水彩动物");
    expect(plain).not.toContain("没画好");
    expect(html).not.toContain('class="series-pending"');
    expect(plain).toContain("猫 · 按职责分配");
    expect(plain).toContain("狐狸 · 按职责分配");
    expect(plain).toContain("沿用角色表");
  });
});

describe("设计页：角色那一项", () => {
  it("表单里两个选项都看得到，默认沿用「动物」；提交时带 cast", async () => {
    const onSubmit = vi.fn(async () => null);
    const html = renderToStaticMarkup(<DesignForm submitLabel="开始设计" onSubmit={onSubmit} />);
    const plain = text(html);
    expect(plain).toContain("角色");
    expect(plain).toContain("沿用「动物」");
    expect(plain).toContain("新想一类角色");
    expect(plain).toContain("保留现有的 16 个动物角色，只换画风；助手按职责分到角色，和自带系列一样。");
    expect(html).toMatch(/<button[^>]*role="radio"[^>]*aria-checked="true"[^>]*>沿用「动物」<\/button>/);
    expect(html).toMatch(/<button[^>]*role="radio"[^>]*aria-checked="false"[^>]*>新想一类角色<\/button>/);
  });

  it("沿用动物的进度页：停在看样图，一行一个角色（Hob 的角色排第一），进度卡第一步写「角色」；画完整套按角色表计数", () => {
    const runs = [castRun("lion", { status: "done", characterId: "lion", attempts: [{ n: 1 }], endedAt: "" }), castRun("cat", { status: "done", characterId: "cat", attempts: [{ n: 1 }], endedAt: "" }), castRun("dog", { status: "running" }), foxFailed];
    setup({ avatarGen: { generated: [], runs, series: [INK], seriesErrors: [] } });
    const html = renderToStaticMarkup(<SeriesDesign id={INK.id} />);
    const plain = text(html);
    expect(designStage(INK)).toBe("看样图");
    expect(plain).toContain("插画头像 · 看样图");
    expect(plain).toContain("角色：动物 · 16 个");
    expect(plain).toContain("3 · 画完整套");
    expect(plain).toContain("画完整套");
    // 狗还在画：先等样图
    expect(plain).toContain("样图还在出，等它跑完再画完整套。");
    expect(plain).not.toContain("给所有助手生成");
    const lion = plain.indexOf("狮子");
    expect(plain.slice(lion, lion + 40)).toContain("Hob 的角色");
    expect(plain.slice(lion, lion + 60)).toContain("已画好");
    expect(plain).toContain("狗\n正在生成");
    expect(plain).toContain("狐狸\n生成失败");
    expect(plain).toContain("3 次都没通过检查：主体太小");
    // 进度卡第一步是「角色」不是「写主体」
    const card = renderToStaticMarkup(<GenCard run={runs[2]!} series={INK} sprite="hob" onRetry={() => {}} />);
    expect(text(card)).toContain("角色");
    expect(text(card)).not.toContain("写主体");
    // 画完整套进行中：按角色表计数（兔子在画，其余 11 个排队）
    const progressing: AvatarSeries = { ...INK, design: { ...INK.design!, generateAll: true } };
    setup({ avatarGen: { generated: [], runs: [...runs, castRun("rabbit", { status: "running" })], series: [progressing], seriesErrors: [] } });
    expect(designStage(progressing)).toBe("正在画完整套");
    const midHtml = text(renderToStaticMarkup(<SeriesDesign id={progressing.id} />));
    expect(midHtml).toContain("按角色表画第 1 个 / 共 12 个");
    expect(midHtml).not.toContain("角色表里剩下的");
    // 都跑完：进画廊了，没画好的数出来
    const done: AvatarSeries = { ...progressing, characters: [...INK.characters, castCharacter("dog")] };
    setup({ avatarGen: { generated: [], runs: [runs[0]!, runs[1]!, runs[3]!, castRun("dog", { status: "done", characterId: "dog", attempts: [{ n: 1 }] })], series: [done], seriesErrors: [] } });
    const doneHtml = text(renderToStaticMarkup(<SeriesDesign id={done.id} />));
    expect(doneHtml).toContain("都跑完了，这套系列进画廊了");
    expect(doneHtml).toContain("有 13 个角色没画好");
  });
});
