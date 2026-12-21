import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ANIMALS_PIXEL_SERIES, characterForFace, getAvatarSeries, setExtraAvatarSeries, setGeneratedAvatarCharacters, type AvatarSeries, type GeneratedAvatarCharacter } from "../../../shared/avatar-series.ts";
import { DUTY_SLOTS } from "../../../shared/avatar-cast.ts";
import { setCustomFaces } from "../../../shared/faces.ts";
import type { AssistantSummary, AvatarGenRun, Face } from "../../../shared/types.ts";
import { parseRoute, routeHash } from "../route.ts";

const state = vi.hoisted(() => ({
  data: {} as Record<string, unknown>,
  calls: { start: [] as unknown[], retry: [] as unknown[], save: [] as unknown[], section: [] as unknown[] },
}));
vi.mock("../store.ts", () => ({
  useApp: () => state.data,
  retryAvatarGen: async (...args: unknown[]) => { state.calls.retry.push(args); return null; },
  saveSettings: async (...args: unknown[]) => { state.calls.save.push(args); return true; },
  setSection: (...args: unknown[]) => { state.calls.section.push(args); },
  exportAvatarSeries: async () => null,
  designAvatarSeries: { generate: async (...args: unknown[]) => { state.calls.start.push(args); return { error: null }; }, remove: async () => ({ error: null }) },
  closeSub: vi.fn(),
  openAvatarSeries: vi.fn(),
  openSub: vi.fn(),
}));
vi.mock("../sprites.tsx", () => ({
  Avatar: ({ character, sprite, size, title }: { character?: string; sprite?: string; size: number; title?: string }) => (
    <span className="av" data-char={character} data-sprite={sprite} data-size={size} title={title}>头像</span>
  ),
}));

import { SeriesDetail, SeriesFaceSheet, buildFaces, failReason, latestRun } from "./SeriesDetail.tsx";

/** 一个自己做的头像（演示）：手上画着一点东西。 */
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
  face: "f-test01",
  createdAt: "2026-05-01T00:00:00.000Z",
  subject: "a purple cat holding a tiny pencil",
  character: { ...ANIMALS_PIXEL_SERIES.characters[1]!, id: "gen-abc123", name: "紫猫", keywords: [], defaultColor: "purple", face: "f-test01" },
};

const team: AssistantSummary[] = [
  custom({ id: "hob", name: "Hob", sprite: "hob", primary: true }),
  custom({ id: "page", name: "写作", sprite: "page" }),
  custom({ id: "ops", name: "服务器", sprite: "server" }),
  custom({ id: "writer", name: "写作二号", sprite: "f-test01" }),
  custom({ id: "coach", name: "敏捷", sprite: "leaf" }),
];

function setup(over: Partial<Record<string, unknown>> = {}) {
  setCustomFaces([CUSTOM_FACE]);
  setGeneratedAvatarCharacters([generated]);
  setExtraAvatarSeries([]);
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
  face: "f-test01",
  assistantId: "",
  assistantName: "写作二号",
  status: "running",
  step: "image",
  attempts: [],
  startedAt: "2026-05-01T00:00:00.000Z",
  ...over,
});

/** 一格的入口（面板用）。 */
const entryOf = (face: string, over: Partial<ReturnType<typeof buildFaces>[number]> = {}) => ({
  face,
  users: "",
  assistants: [] as { id: string; name: string; sprite: string }[],
  sprite: face,
  drawn: false,
  running: false,
  casting: false,
  ...over,
});

describe("头像详情页：网格列的是头像", () => {
  it("按头像排：有助手在用的排在前面（主助手的第一），格下写用它的助手名；没人用的排后面、不写字", () => {
    setup();
    const faces = buildFaces(getAvatarSeries("animals-pixel"), team, []);
    expect(faces[0]?.face).toBe("hob");
    expect(faces[0]?.users).toBe("Hob");
    expect(faces[1]?.face).toBe("page");
    expect(faces[1]?.users).toBe("写作");
    // 两个助手用同一个头像时，名字用顿号连起来
    const shared = buildFaces(getAvatarSeries("animals-pixel"), [...team, custom({ id: "other", name: "另一个", sprite: "page" })], []);
    expect(shared.find((entry) => entry.face === "page")?.users).toBe("写作、另一个");
    // 没人用的头像排在后面，users 空
    const unused = faces.filter((entry) => !entry.users);
    expect(unused.length).toBeGreaterThan(0);
    expect(faces.indexOf(unused[0]!)).toBeGreaterThan(faces.findIndex((entry) => entry.users === "敏捷"));
  });

  it("有图的和缺图的：这一套里没有这个头像的图就是缺图，格子里画它火苗里的样子", () => {
    setup();
    const faces = buildFaces(getAvatarSeries("animals-pixel"), team, []);
    expect(faces.find((entry) => entry.face === "hob")?.drawn).toBe(true);
    // 自定义头像 f-test01 的图是本机生成的紫猫
    expect(faces.find((entry) => entry.face === "f-test01")?.drawn).toBe(true);
    // 16 个职责位画的图里没有「leaf（健身）」这张（它不在职责位里），敏捷缺图
    expect(faces.find((entry) => entry.face === "leaf")?.drawn).toBe(false);
  });

  it("一屏是全家的头像、底部「使用」和「生成 n 个」；缺图只数有助手在用的", () => {
    setup();
    const html = renderToStaticMarkup(<SeriesDetail id="animals-pixel" />);
    expect(html).toContain("series-flame-placeholder");
    expect(html).toContain("使用");
    // 现在用的是火苗，所以这套不是「正在使用」
    expect(html).not.toContain("正在使用");
    // 有助手在用、缺图的只有一个（敏捷的 leaf）
    expect(html).toContain("生成 1 个");
    // 没有人用的头像没有名字
    const unused = buildFaces(getAvatarSeries("animals-pixel"), team, []).find((entry) => !entry.users)!;
    expect(unused.users).toBe("");
  });
  it("没有画图输入的老系列：图照常显示，底部没有「生成 n 个」，面板里也没有生成 / 重画", () => {
    setup();
    const legacy: AvatarSeries = { ...ANIMALS_PIXEL_SERIES, id: "user-legacy9", name: "老系列", origin: { source: "user" }, castDesign: undefined };
    setExtraAvatarSeries([legacy]);
    state.data = { ...(state.data as Record<string, unknown>), avatarGen: { generated: [generated], runs: [], series: [legacy], seriesErrors: [] } };
    const html = renderToStaticMarkup(<SeriesDetail id="user-legacy9" />);
    expect(html).toContain("老系列");
    expect(html).toContain("使用");
    expect(html).not.toContain("生成 1 个");
    // 点开一格：保留显式关闭键，没有生成/重画按钮
    const sheet = renderToStaticMarkup(<SeriesFaceSheet entry={entryOf("leaf", { users: "敏捷", sprite: "leaf" })} series={legacy} busy={false} canGenerate={false} choices={[]} onRedraw={() => {}} onPick={() => {}} onClose={() => {}} />);
    expect(sheet).toContain('aria-label="关闭"');
    expect(sheet).not.toContain(">生成</button>");
    expect(sheet).not.toContain(">重画</button>");
  });
});

describe("点开一格", () => {
  const series = ANIMALS_PIXEL_SERIES;
  it("有图的：一个大图和一个「重画」", () => {
    const html = renderToStaticMarkup(<SeriesFaceSheet entry={entryOf("hob", { drawn: true, users: "Hob", sprite: "hob" })} series={series} busy={false} canGenerate choices={[]} onRedraw={() => {}} onPick={() => {}} onClose={() => {}} />);
    expect(html).toContain('role="dialog"');
    expect(html).toContain(">重画</button>");
    expect(html).not.toContain(">生成</button>");
  });

  it("缺图的：一个「生成」", () => {
    const html = renderToStaticMarkup(<SeriesFaceSheet entry={entryOf("leaf", { users: "敏捷", sprite: "leaf" })} series={series} busy={false} canGenerate choices={[]} onRedraw={() => {}} onPick={() => {}} onClose={() => {}} />);
    expect(html).toContain(">生成</button>");
    expect(html).toContain("series-flame-placeholder");
  });

  it("不能生成（矢量的、火苗的）：保留显式关闭键，没有生成/重画按钮", () => {
    const html = renderToStaticMarkup(<SeriesFaceSheet entry={entryOf("hob", { drawn: true, users: "Hob" })} series={series} busy={false} canGenerate={false} choices={[]} onRedraw={() => {}} onPick={() => {}} onClose={() => {}} />);
    expect(html).toContain('aria-label="关闭"');
    expect(html).not.toContain(">生成</button>");
    expect(html).not.toContain(">重画</button>");
  });

  it("有助手在用：摆出这一套里有图的头像，当前的高亮，点了换这个助手", () => {
    const picked: [string, string][] = [];
    const entry = entryOf("page", { drawn: true, users: "写作", assistants: [{ id: "writer", name: "写作", sprite: "page" }], sprite: "page" });
    const html = renderToStaticMarkup(<SeriesFaceSheet entry={entry} series={series} busy={false} canGenerate choices={["hob", "page", "server"]} onRedraw={() => {}} onPick={(id, face) => picked.push([id, face])} onClose={() => {}} />);
    expect(html).toContain("series-choices");
    expect((html.match(/aria-pressed="true"/g) ?? []).length).toBe(1);
    expect(html).not.toContain('class="seg"');
  });

  it("几个助手共用：先选是谁", () => {
    const entry = entryOf("page", { drawn: true, users: "写作、文案", assistants: [{ id: "writer", name: "写作", sprite: "page" }, { id: "copy", name: "文案", sprite: "page:blue" }], sprite: "page" });
    const html = renderToStaticMarkup(<SeriesFaceSheet entry={entry} series={series} busy={false} canGenerate choices={["page", "server"]} onRedraw={() => {}} onPick={() => {}} onClose={() => {}} />);
    expect(html).toContain('class="seg"');
    expect(html).toContain(">文案</button>");
  });

  it("没人用的：不摆可换的头像", () => {
    const html = renderToStaticMarkup(<SeriesFaceSheet entry={entryOf("server", { drawn: true })} series={series} busy={false} canGenerate choices={["page", "server"]} onRedraw={() => {}} onPick={() => {}} onClose={() => {}} />);
    expect(html).not.toContain("series-choices");
  });

  it("失败：说一句原因，头上一个红点；没有过程明细", () => {
    const failedRun = run({ status: "failed", step: undefined, error: "3 次都没通过检查：主体太小" });
    const html = renderToStaticMarkup(<SeriesFaceSheet entry={entryOf("f-test01", { drawn: true, users: "写作二号", running: false, failed: failedRun })} series={series} busy={false} canGenerate choices={[]} onRedraw={() => {}} onPick={() => {}} onClose={() => {}} />);
    expect(html).toContain("series-dot");
    expect(html).toContain("3 次都没通过检查：主体太小");
    for (const step of ["写主体", "出图", "规整", "gen-checks", "gen-step"]) expect(html).not.toContain(step);
  });
});

describe("原因和最新的那次生成", () => {
  it("failReason：run 记了原因就用它，没有就用最后那次没过的检查", () => {
    expect(failReason(run({ status: "failed", error: "出图失败" }))).toBe("出图失败");
    expect(failReason(run({ status: "failed", attempts: [{ n: 1, checks: [{ key: "eyes", ok: false, text: "找不到一对方眼睛" }, { key: "frame", ok: true, text: "在圆框里" }] }] }))).toBe("找不到一对方眼睛");
  });

  it("latestRun 按头像取、按开始时间取最新", () => {
    expect(latestRun([run({ id: "r1", face: "f-test01", startedAt: "2026-05-02T00:00:00.000Z" }), run({ id: "r2", face: "f-test01", startedAt: "2026-05-03T00:00:00.000Z" }), run({ id: "r3", face: "page", startedAt: "2026-05-04T00:00:00.000Z" })], "animals-pixel", "f-test01")?.id).toBe("r2");
  });

  it("两个助手指向同一个头像：每一套里都是同一张图", () => {
    const shared = [...team, custom({ id: "other", name: "另一个", sprite: "f-test01" })];
    const faces = buildFaces(getAvatarSeries("animals-pixel"), shared, []);
    const entry = faces.find((item) => item.face === "f-test01")!;
    expect(entry.users).toBe("写作二号、另一个");
    expect(characterForFace(getAvatarSeries("animals-pixel"), "f-test01")?.id).toBe("gen-abc123");
  });

  it("职责位和脸一一对应：自带那几张图都带 face", () => {
    const faces = ANIMALS_PIXEL_SERIES.characters.map((character) => character.face);
    expect(new Set(faces).size).toBe(DUTY_SLOTS.length);
    expect(faces).toEqual(DUTY_SLOTS.map((slot) => slot.face));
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
