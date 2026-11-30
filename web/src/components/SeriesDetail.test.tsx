import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ANIMALS_PIXEL_SERIES as ANIMAL_PIXEL_ART_SERIES, avatarName, getAvatarSeries, seriesMappings, setExtraAvatarSeries, setGeneratedAvatarCharacters, type GeneratedAvatarCharacter } from "../../../shared/avatar-series.ts";
import { setAvatarCasting } from "../../../shared/avatar-casting.ts";
import { displayPicks, pickedAssistantsOf } from "../../../shared/avatar-casting.ts";
import { setCustomFaces } from "../../../shared/faces.ts";
import type { AssistantSummary, AvatarGenRun, Face } from "../../../shared/types.ts";
import { parseRoute, routeHash } from "../route.ts";

const state = vi.hoisted(() => ({
  data: {} as Record<string, unknown>,
  calls: { start: [] as unknown[], cast: [] as unknown[], retry: [] as unknown[], accept: [] as unknown[], save: [] as unknown[], section: [] as unknown[] },
}));
vi.mock("../store.ts", () => ({
  useApp: () => state.data,
  startAvatarGen: async (...args: unknown[]) => { state.calls.start.push(args); return null; },
  startAvatarGenCast: async (...args: unknown[]) => { state.calls.cast.push(args); return null; },
  retryAvatarGen: async (...args: unknown[]) => { state.calls.retry.push(args); return null; },
  acceptAvatarGen: async (...args: unknown[]) => { state.calls.accept.push(args); return null; },
  saveSettings: async (...args: unknown[]) => { state.calls.save.push(args); return true; },
  setSection: (...args: unknown[]) => { state.calls.section.push(args); },
  exportAvatarSeries: async () => null,
  designAvatarSeries: { generate: async () => ({ error: null }), remove: async () => ({ error: null }) },
  closeSub: vi.fn(),
  openAvatarSeries: vi.fn(),
  openSub: vi.fn(),
}));
vi.mock("./Panel.tsx", () => ({ SpritePicker: ({ aid }: { aid: string }) => <div data-picker={aid} /> }));
vi.mock("../sprites.tsx", () => ({
  Avatar: ({ character, assistantId, series, size, title }: { character?: string; assistantId?: string; series?: unknown; size: number; title?: string }) => (
    <span className="av" data-char={character ?? (assistantId ? `ctx:${assistantId}` : undefined)} data-series={typeof series === "string" ? series : undefined} data-size={size} title={title}>头像</span>
  ),
}));

import { SeriesDetail, SeriesFaceSheet, buildFaces, failReason, latestRun } from "./SeriesDetail.tsx";

/** 一个自己做的头像（演示）：手上画着一点东西；和「自画」有关的用例都用它。 */
const CUSTOM_FACE: Face = {
  id: "f-test01",
  name: "自画",
  preset: false,
  flame: { art: ["................", "......kkkk......", ".....krrrrk.....", "....krrrrrrk....", "....krwwrwwk....", "....krrrrrrk....", "................"], pal: { h: "#ffc21a", a: "#ff8a00" }, dx: 2 },
};

const custom = (over: Partial<AssistantSummary> & { id: string }): AssistantSummary => ({
  name: over.id,
  duty: "",
  sprite: "f-test01",
  primary: false,
  pinned: false,
  hidden: false,
  notify: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  unread: 0,
  busy: false,
  ...over,
});

const generated: GeneratedAvatarCharacter = {
  id: "gen-abc123",
  seriesId: "animals-pixel",
  owner: "writer",
  createdAt: "2026-05-01T00:00:00.000Z",
  subject: "a purple cat holding a tiny pencil",
  character: { ...ANIMAL_PIXEL_ART_SERIES.characters[1]!, id: "gen-abc123", name: "紫猫", keywords: [], defaultColor: "purple" },
};

const team: AssistantSummary[] = [
  custom({ id: "hob", name: "Hob", sprite: "hob", primary: true }),
  custom({ id: "page", name: "写作", sprite: "page" }),
  custom({ id: "ops", name: "服务器", sprite: "server", avatarPicks: { "animals-pixel": "whale" } }),
  custom({ id: "writer", name: "写作二号", sprite: "page", avatarPicks: { "animals-pixel": "gen-abc123" } }),
  custom({ id: "coach", name: "敏捷" }),
];

function setup(over: Partial<Record<string, unknown>> = {}) {
  setCustomFaces([CUSTOM_FACE]);
  setGeneratedAvatarCharacters([generated]);
  setExtraAvatarSeries([]);
  setAvatarCasting({ animals: { hob: { characterId: "lion" }, page: { characterId: "cat" }, ops: { characterId: "whale", picked: true }, writer: { characterId: "gen-abc123", picked: true }, coach: { characterId: "rabbit" } } });
  state.data = {
    assistants: team,
    avatarGen: { generated: [generated], runs: [], series: [], seriesErrors: [] },
    settings: { revision: 1, settings: { general: { avatarSeries: "flame" }, image: { source: "openai", baseUrl: "http://x/v1", model: "m" } } },
    notice: null,
    ...over,
  };
}

const run = (over: Partial<AvatarGenRun>): AvatarGenRun => ({
  id: "gen-run0001",
  seriesId: "animals-pixel",
  assistantId: "coach",
  assistantName: "敏捷",
  status: "running",
  step: "subject",
  attempts: [],
  startedAt: "2026-05-01T00:00:00.000Z",
  ...over,
});

/** 一个助手那一格：从 class 里找 running，从名字找它在全家福里的位置。 */
const cellOf = (html: string, name: string) => {
  const at = html.indexOf(`<span class="series-cell-name">${name}</span>`);
  expect(at).toBeGreaterThan(-1);
  return html.slice(html.lastIndexOf("<button", at), at);
};

describe("头像详情页：一屏只有系列名、全家福和主按钮", () => {
  it("标题只有系列名，全家福按助手排（Hob 在前），没有类型说明、形象画风行和说明段落", () => {
    setup();
    const html = renderToStaticMarkup(<SeriesDetail id="animals-pixel" />);
    const plain = html.replace(/<[^>]+>/g, "\n");
    expect(plain).toContain("像素动物");
    expect(plain).not.toContain("像素系列");
    expect(plain).not.toContain("形象：");
    expect(plain).not.toContain("按职责分配");
    expect(plain).not.toContain("你选的");
    expect(plain).not.toContain("生成的");
    expect(plain).not.toContain("映射不上");
    expect(plain).not.toContain("至少调用 1 次图像生成");
    // 全家福：每个助手一格，主助手排第一
    expect(html.indexOf('series-cell-name">Hob')).toBeLessThan(html.indexOf('series-cell-name">写作'));
    for (const assistant of team) expect(plain).toContain(assistant.name);
    // 生成出来的角色显示在这个助手那一格（紫猫）
    expect(cellOf(html, "写作二号")).toContain("gen-abc123");
  });

  it("正在生成的头像在呼吸（转圈），失败的头像角上一个红点，自画头像也有角色", () => {
    setup({
      avatarGen: {
        generated: [generated],
        runs: [
          run({ id: "r-page", assistantId: "page", status: "running", step: "check" }),
          run({ id: "r-ops", assistantId: "ops", status: "failed", step: undefined, error: "3 次都没通过检查：头贴到了图片边缘", attempts: [{ n: 1, error: "头贴到了图片边缘" }] }),
        ],
        series: [],
        seriesErrors: [],
      },
    });
    const html = renderToStaticMarkup(<SeriesDetail id="animals-pixel" />);
    expect(cellOf(html, "写作")).toContain("series-cell running");
    expect(cellOf(html, "服务器")).toContain('class="series-dot"');
    expect(cellOf(html, "写作")).not.toContain("series-dot");
    // 自画头像的助手也分到了角色，不再占位，也不再有「生成 n 个」
    expect(cellOf(html, "敏捷")).toContain('data-char="rabbit"');
    expect(html).not.toContain("生成 1 个");
    // 过程一条都不显示
    for (const step of ["写主体", "出图", "规整", "gen-card", "正在生成 · 第"]) expect(html).not.toContain(step);
  });

  it("主按钮：没用这一套时是「使用」，正在用的那一套是「正在使用」且不能点", () => {
    setup();
    expect(renderToStaticMarkup(<SeriesDetail id="animals-pixel" />)).toContain(">使用</button>");
    setup({ settings: { revision: 1, settings: { general: { avatarSeries: "animals-pixel" }, image: { source: "off" } } } });
    const html = renderToStaticMarkup(<SeriesDetail id="animals-pixel" />);
    expect(html).toMatch(/<button[^>]*class="hob-btn hob-btn-primary"[^>]*disabled="">正在使用<\/button>/);
    expect(html).not.toContain(">使用</button>");
  });

  it("图像生成没配置：没有缺图时不摆「生成 n 个」", () => {
    setup({ settings: { revision: 1, settings: { general: { avatarSeries: "flame" }, image: { source: "off" } } } });
    const html = renderToStaticMarkup(<SeriesDetail id="animals-pixel" />);
    expect(html).not.toContain("生成 1 个");
  });

  it("火苗系列：每个助手都是画出来的，没有占位也没有生成", () => {
    setup();
    const html = renderToStaticMarkup(<SeriesDetail id="flame" />);
    expect(html).not.toContain('class="series-pending"');
    expect(html).not.toContain("生成 1 个");
    expect(html).not.toContain("自画道具");
    for (const assistant of team) expect(cellOf(html, assistant.name)).toContain('class="av"');
  });

  it("导出、删除收进标题右边的「…」：只有自己设计的系列有，内置系列没有", () => {
    setup();
    expect(renderToStaticMarkup(<SeriesDetail id="animals-pixel" />)).not.toContain('aria-label="更多"');
    const mine = { ...ANIMAL_PIXEL_ART_SERIES, id: "user-mine", name: "我的动物", origin: { source: "user" as const } };
    setup({ avatarGen: { generated: [], runs: [], series: [mine], seriesErrors: [] } });
    // 前端从 bootstrap 拿到的登记表：自己设计的系列在这里（详情页画角色要用 getAvatarSeries 那份）
    setExtraAvatarSeries([mine]);
    const html = renderToStaticMarkup(<SeriesDetail id="user-mine" />);
    expect(html).toContain('aria-label="更多"');
    expect(html).not.toContain("导出成插件");
    expect(html).not.toContain("删掉这套");
  });
});

describe("全家福的每一格", () => {
  const mappingsOf = (series = ANIMAL_PIXEL_ART_SERIES) => seriesMappings(series, team, { picks: displayPicks(series, team), picked: pickedAssistantsOf(series) });
  const mappings = () => mappingsOf();

  it("按角色表来的系列：分到没画好的角色是占位，重画按角色；没有助手分到的没画好角色也摆进来", () => {
    const ink = {
      ...ANIMAL_PIXEL_ART_SERIES,
      id: "user-ink",
      name: "水墨动物",
      cast: "animals",
      characters: ANIMAL_PIXEL_ART_SERIES.characters.filter((character) => ["lion", "cat"].includes(character.id)),
    };
    const faces = buildFaces(ink, team, mappingsOf(ink), []);
    const coach = faces.find((face) => face.name === "敏捷")!;
    expect(coach.characterId).toBeUndefined();
    expect(coach.redrawCharacter).toBeDefined();
    // 角色表里剩下没画好的角色（没有人分到的）也在
    const extra = faces.filter((face) => face.key.startsWith("c:"));
    expect(extra.length).toBeGreaterThan(0);
    expect(extra[0]!.redrawCharacter).toBe(extra[0]!.key.slice(2));
  });

  it("正在选角（还没有 run）也算进行中", () => {
    const faces = buildFaces(ANIMAL_PIXEL_ART_SERIES, team, mappings(), [], { coach: true });
    expect(faces.find((face) => face.name === "敏捷")!.running).toBe(true);
  });
});

describe("点开一格的面板", () => {
  const series = ANIMAL_PIXEL_ART_SERIES;
  const base = { series, busy: false, canGenerate: true, onRedraw: vi.fn(), onClose: vi.fn() };
  const failedRun = run({ status: "failed", step: undefined, error: "3 次都没通过检查：主体太小", attempts: [{ n: 1, checks: [{ key: "frame", ok: false, text: "主体太小" }] }] });

  it("助手：下面是角色网格，每格有名字，现在用的那格选中；最后一格生成新的", () => {
    const html = renderToStaticMarkup(<SeriesFaceSheet {...base} face={{ key: "a:page", name: "写作", assistant: team[1]!, characterId: "cat", running: false }} />);
    expect(html).toContain('class="series-choices"');
    expect(html).toMatch(/class="series-cell on" aria-pressed="true"/);
    expect((html.match(/aria-pressed="true"/g) ?? []).length).toBe(1);
    for (const character of series.characters.filter((c) => !("owner" in c))) expect(html).toContain(`>${avatarName(character)}</span>`);
    expect(html).toContain(">生成新的</span>");
    expect(html).not.toContain("换一个角色");
  });

  it("失败：一句话原因，「＋」那格就是重试，没有过程明细", () => {
    const html = renderToStaticMarkup(<SeriesFaceSheet {...base} face={{ key: "a:coach", name: "敏捷", assistant: team[4]!, redrawCharacter: "lion", running: false, failed: failedRun }} />);
    expect(html).toContain('role="dialog"');
    expect(html).toContain("3 次都没通过检查：主体太小");
    expect(html).toContain(">重试</span>");
    for (const step of ["写主体", "出图", "规整", "gen-checks", "gen-step"]) expect(html).not.toContain(step);
  });

  it("正在生成：大头像和「＋」都在转，「＋」不能点", () => {
    const html = renderToStaticMarkup(<SeriesFaceSheet {...base} face={{ key: "a:page", name: "写作", assistant: team[1]!, characterId: "cat", running: true }} />);
    expect(html).toContain("series-sheet-face running");
    expect(html).toMatch(/<button[^>]*class="series-cell series-new running"[^>]*disabled=""/);
  });

  it("不能生成（系列不能生成或图像生成关着）：没有「＋」", () => {
    const html = renderToStaticMarkup(<SeriesFaceSheet {...base} canGenerate={false} face={{ key: "a:page", name: "写作", assistant: team[1]!, characterId: "cat", running: false }} />);
    expect(html).not.toContain("series-new");
    expect(html).toContain('class="series-choices"');
  });

  it("火苗：下面是现有的道具选择器", () => {
    const html = renderToStaticMarkup(<SeriesFaceSheet {...base} series={getAvatarSeries("flame")} canGenerate={false} face={{ key: "a:page", name: "写作", assistant: team[1]!, running: false }} />);
    expect(html).toContain('data-picker="page"');
  });

  it("没有助手分到、没画好的角色：只有重画", () => {
    const html = renderToStaticMarkup(<SeriesFaceSheet {...base} face={{ key: "c:fox", name: "狐狸", redrawCharacter: "fox", running: false }} />);
    expect(html).not.toContain("series-choices");
    expect(html).toContain(">重画</button>");
  });
});

describe("原因和最新的那次生成", () => {
  it("failReason：run 记了原因就用它，没有就用最后那次没过的检查", () => {
    expect(failReason(run({ status: "failed", error: "出图失败" }))).toBe("出图失败");
    expect(failReason(run({ status: "failed", attempts: [{ n: 1, checks: [{ key: "eyes", ok: false, text: "找不到一对方眼睛" }, { key: "frame", ok: true, text: "在圆框里" }] }] }))).toBe("找不到一对方眼睛");
  });

  it("latestRun 按开始时间取最新", () => {
    expect(latestRun([run({ id: "r1", assistantId: "coach", startedAt: "2026-05-02T00:00:00.000Z" }), run({ id: "r2", assistantId: "coach", startedAt: "2026-05-03T00:00:00.000Z" })], "animals-pixel", "coach")?.id).toBe("r2");
  });
});

describe("地址", () => {
  it("#/settings/appearance/series/<id> 解析出系列详情；其它分栏的 series 不算", () => {
    expect(parseRoute("#/settings/appearance/series/animals-pixel")).toMatchObject({ settings: true, section: "appearance", avatarSeries: "animals-pixel" });
    expect(parseRoute("#/settings/general/series/animals-pixel").avatarSeries).toBeUndefined();
    expect(parseRoute("#/settings/appearance").avatarSeries).toBeUndefined();
  });
  it("子页是头像系列详情时地址带上它，别的时候照旧", () => {
    expect(routeHash({ page: "settings", section: "appearance", sel: null, mobile: "list", sub: { kind: "avatarSeries", id: "animals-flat" } }, false)).toBe("#/settings/appearance/series/animals-flat");
    expect(routeHash({ page: "settings", section: "appearance", sel: null, mobile: "list", sub: { kind: "provider", id: "p" } }, false)).toBe("#/settings/appearance");
  });
});
