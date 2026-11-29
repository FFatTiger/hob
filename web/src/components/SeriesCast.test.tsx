import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ANIMALS_CAST } from "../../../shared/avatar-cast.ts";
import { ANIMALS_FLAT_SERIES, setExtraAvatarSeries, type AvatarSeries } from "../../../shared/avatar-series.ts";
import type { AssistantSummary, AvatarGenRun } from "../../../shared/types.ts";
import type { AvatarRole } from "../../../shared/avatar-roles.ts";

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
    saveRoles: async (...args: unknown[]) => { state.calls.restart.push(args); return { error: null }; },
    cast: async () => ({ error: null }),
    recast: async () => ({ error: null }),
    drawBase: async (...args: unknown[]) => { state.calls.generateAll.push(args); return { error: null }; },
    confirmBase: async (...args: unknown[]) => { state.calls.finish.push(args); return { error: null }; },
    redraw: async (...args: unknown[]) => { state.calls.redraw.push(args); return { error: null }; },
    generate: async () => ({ error: null }),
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
  design: { status: "draft", description: "水墨淡彩", refs: [], createdAt: "2026-05-01T00:00:00.000Z", roles: undefined },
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

describe("设计页：说一句话 → 选角 → 定基准 → 画其余的", () => {
  const role = (assistantId: string, name: string, subject: string, action: string, emblem: boolean): AvatarRole => ({ assistantId, name, subject, action, emblem });
  const roles = [
    role("hob", "铁皮队长", "a rounded tin robot captain with one antenna", "standing straight with both hands behind its back", false),
    role("page", "纸卷打字机", "a cream typewriter robot with a paper roll on its back", "typing on tiny brass keys with a paper roll", true),
    role("po", "齿轮调度员", "a small brass dispatcher robot with a headset", "holding a tiny clipboard above its head", true),
  ];
  const base = { id: "user-cast01", name: "旧收音机", kind: "image" as const, style: "flat", hob: "", supportsProps: false, origin: { source: "user" as const }, generation: { style: "", prompt: "", refs: [], background: "#ff00ff" }, characters: [] };
  const REVIEW: AvatarSeries = { ...base, design: { status: "draft", description: "一群住在旧收音机里的小机器人", refs: [], style: "flat", styleText: "Flat vector-style illustration.", roles, step: "cast", createdAt: "2026-05-01T00:00:00.000Z" } } as unknown as AvatarSeries;
  const BASE: AvatarSeries = { ...REVIEW, design: { ...REVIEW.design!, step: "base" } } as AvatarSeries;
  const imageCharacter = (assistantId: string, name: string, animal: string) => ({ id: `gen-${animal}`, name, keywords: [], src: `/avatars/animals-flat/${animal}.webp`, owner: assistantId });
  const LINEUP: AvatarSeries = { ...REVIEW, hob: "gen-lion", characters: [imageCharacter("hob", "铁皮队长", "lion"), imageCharacter("page", "纸卷打字机", "dog"), imageCharacter("po", "齿轮调度员", "bear")] as AvatarSeries["characters"], design: { ...REVIEW.design!, base: "gen-lion", step: "drawing" } } as AvatarSeries;
  const castRun302 = (assistantId: string, animal: string, over: Partial<AvatarGenRun> = {}): AvatarGenRun => ({
    id: `gen-${animal}`, seriesId: REVIEW.id, assistantId, assistantName: assistantId, status: "done", subject: "x", shortName: "x", role: roles.find((entry) => entry.assistantId === assistantId)!, characterId: `gen-${animal}`, attempts: [{ n: 1 }], auto: true, startedAt: "2026-05-01T00:00:00.000Z", endedAt: "2026-05-01T00:01:00.000Z", ...over,
  });

  it("表单里有一句话、参考图、画风（画风库 / 自己写 / 让模型定）、制作方式、世界的来源、系列名；没说一句话不能提交", () => {
    const onSubmit = vi.fn(async () => null);
    const html = renderToStaticMarkup(<DesignForm submitLabel="开始设计" onSubmit={onSubmit} />);
    const plain = text(html);
    expect(plain).toContain("一句话：这套头像是哪个世界");
    expect(plain).toContain("参考图");
    expect(plain).toContain("画风");
    for (const name of ["像素", "扁平插画", "黏土玩偶", "手绘动画", "毛绒玩偶", "贴纸", "二次元 Q 版", "3D 玩具", "自己写", "让模型按描述定"]) expect(plain).toContain(name);
    expect(plain).toContain("制作方式");
    expect(plain).toContain("生图");
    expect(plain).toContain("世界的来源");
    expect(plain).toContain("按这句话新想");
    expect(plain).toContain("沿用当前这套的角色");
    expect(plain).toContain("系列名");
    // 默认选常用的一种画风
    expect(html).toMatch(/<button[^>]*role="radio"[^>]*aria-checked="true"[^>]*>扁平插画<\/button>/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>开始设计<\/button>/);
  });

  it("看选角：每个助手一行（角色名、外观、动作），有标志物的带开关；整套一个都带 / 都不带；可以重新想角色、开始画", () => {
    const team302 = team.map((assistant) => assistant.id === "page" || assistant.id === "po" ? { ...assistant, look: { emblem: "小本子" } } : assistant);
    setup({ assistants: team302, avatarGen: { generated: [], runs: [], series: [REVIEW], seriesErrors: [] } });
    const html = renderToStaticMarkup(<SeriesDesign id={REVIEW.id} />);
    const plain = text(html);
    expect(designStage(REVIEW)).toBe("选角");
    expect(plain).toContain("看选角");
    expect(plain).toContain("一群住在旧收音机里的小机器人");
    for (const name of ["铁皮队长", "纸卷打字机", "齿轮调度员"]) expect(plain).toContain(name);
    expect(plain).toContain("a cream typewriter robot with a paper roll on its back");
    expect(plain).toContain("typing on tiny brass keys with a paper roll");
    expect(plain).toContain("都带标志物");
    expect((html.match(/role="switch"/g) ?? []).length).toBe(3);
    expect(plain).toContain("重新想角色");
    expect(plain).toContain("开始画");
  });

  it("定基准：只画主助手，画好了有「用这张定调」和「重画」", () => {
    const team302 = team.map((assistant) => assistant.id === "page" || assistant.id === "po" ? { ...assistant, look: { emblem: "小本子" } } : assistant);
    setup({ assistants: team302, avatarGen: { generated: [], runs: [castRun302("hob", "lion")], series: [BASE], seriesErrors: [] } });
    const html = renderToStaticMarkup(<SeriesDesign id={BASE.id} />);
    const plain = text(html);
    expect(designStage(BASE)).toBe("定基准");
    expect(plain).toContain("定基准");
    expect(plain).toContain("先画主助手");
    expect(plain).toContain("主助手的外观和动作");
    expect(plain).toContain("用这张定调");
    expect(plain).toContain("重画");
  });

  it("画其余的：进度、全家福并排、单张可以改外观和动作重画、启用这一套", () => {
    const team302 = team.map((assistant) => assistant.id === "page" || assistant.id === "po" ? { ...assistant, look: { emblem: "小本子" } } : assistant);
    setup({ assistants: team302, avatarGen: { generated: [], runs: [castRun302("hob", "lion"), castRun302("page", "dog"), castRun302("po", "bear", { status: "failed", error: "3 次都没通过检查：主体太小", characterId: undefined })], series: [LINEUP], seriesErrors: [] } });
    const html = renderToStaticMarkup(<SeriesDesign id={LINEUP.id} />);
    const plain = text(html);
    expect(designStage(LINEUP)).toBe("画其余的");
    expect(plain).toContain("画其余的");
    expect(plain).toContain("都画完了：3 / 3");
    expect(plain).toContain("全家福");
    expect(plain).toContain("铁皮队长");
    expect(plain).toContain("齿轮调度员");
    expect(plain).toContain("3 次都没通过检查：主体太小");
    expect(plain).toContain("修改");
    expect(plain).toContain("启用这一套");
  });
});
