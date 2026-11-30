import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ANIMALS_PIXEL_SERIES as ANIMAL_PIXEL_ART_SERIES, setGeneratedAvatarCharacters, type GeneratedAvatarCharacter } from "../../../shared/avatar-series.ts";
import { ANIMAL_PIXEL_ART } from "../../../shared/avatar-animals-pixel.ts";
import type { AssistantSummary, AvatarGenRun } from "../../../shared/types.ts";
import { parseRoute, routeHash } from "../route.ts";

const state = vi.hoisted(() => ({
  data: {} as Record<string, unknown>,
  calls: { start: [] as unknown[], accept: [] as unknown[], retry: [] as unknown[], save: [] as unknown[], section: [] as unknown[] },
}));
vi.mock("../store.ts", () => ({
  useApp: () => state.data,
  startAvatarGen: async (...args: unknown[]) => { state.calls.start.push(args); return null; },
  retryAvatarGen: async (...args: unknown[]) => { state.calls.retry.push(args); return null; },
  acceptAvatarGen: async (...args: unknown[]) => { state.calls.accept.push(args); return null; },
  saveSettings: async (...args: unknown[]) => { state.calls.save.push(args); return true; },
  setSection: (...args: unknown[]) => { state.calls.section.push(args); },
  closeSub: vi.fn(),
  openAvatarSeries: vi.fn(),
  openSub: vi.fn(),
}));
vi.mock("./Panel.tsx", () => ({ SpritePicker: ({ aid }: { aid: string }) => <div data-picker={aid} /> }));
vi.mock("../sprites.tsx", () => ({
  Avatar: ({ character, assistantId, series, prop, size, title }: { character?: string; assistantId?: string; series?: unknown; prop?: { pal: Record<string, string> }; size: number; title?: string }) => (
    <span className="av" data-char={character ?? (assistantId ? `ctx:${assistantId}` : undefined)} data-series={typeof series === "string" ? series : undefined} data-prop={prop ? Object.values(prop.pal).join(",") : undefined} data-size={size} title={title}>头像</span>
  ),
}));

import { GenCard, SeriesDetail, attemptSteps, latestRun, mappingLabel } from "./SeriesDetail.tsx";

const custom = (over: Partial<AssistantSummary> & { id: string }): AssistantSummary => ({
  name: over.id,
  duty: "",
  sprite: "custom",
  prop: { art: ["................", "......kkkk......", ".....krrrrk.....", "....krrrrrrk....", "....krwwrwwk....", "....krrrrrrk....", "................"], pal: { h: "#ffc21a", a: "#ff8a00" }, dx: 2 },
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
  character: { ...ANIMAL_PIXEL_ART.cat!, id: "gen-abc123", name: "紫猫", keywords: [], defaultColor: "purple" },
};

const team: AssistantSummary[] = [
  custom({ id: "hob", name: "Hob", sprite: "hob", prop: undefined, primary: true }),
  custom({ id: "page", name: "写作", sprite: "page", prop: undefined }),
  custom({ id: "ops", name: "服务器", sprite: "server", prop: undefined, avatarPicks: { "animals-pixel": "whale" } }),
  custom({ id: "writer", name: "写作二号", sprite: "page", prop: undefined, avatarPicks: { "animals-pixel": "gen-abc123" } }),
  custom({ id: "coach", name: "敏捷", sprite: "custom" }),
];

function setup(over: Partial<Record<string, unknown>> = {}) {
  setGeneratedAvatarCharacters([generated]);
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

describe("头像系列详情页", () => {
  it("像素动物：每个助手一行，左边现在的头像、右边这个系列里的角色，行尾写映射方式；映射不上的行有「生成」", () => {
    setup();
    const html = renderToStaticMarkup(<SeriesDetail id="animals-pixel" />);
    expect(html).toContain("像素系列");
    // 角色数只数系列自带的，生成的角色在行里和选择器里显示
    expect(html).toContain("16 个角色");
    expect(html).not.toContain("17 个角色");
    // 生成出来的角色显示中文短名，英文描述在鼠标悬停里
    expect(html).toContain('title="a purple cat holding a tiny pencil">紫猫</span> · <span>生成的</span>');
    expect(html).toContain('title="a purple cat holding a tiny pencil"');
    expect(html).not.toContain("a purple cat holding a tiny pencil · ");
    // 全家福：Hob（狮子）排第一
    expect(html.indexOf('data-char="lion" data-size="40"')).toBeLessThan(html.indexOf('data-char="cat" data-size="40"'));
    // 行：看的不是正在用的那一套，左边走当前启用的那一套（ctx），右边是像素动物里的角色
    expect(html).toContain('data-char="ctx:page"');
    expect(html).toContain('title="现在的头像"');
    expect(html).not.toContain('title="原来的头像"');
    expect(html).toContain("按职责分配");
    expect(html).toContain("你选的");
    expect(html).toContain("生成的");
    expect(html).toContain("映射不上：原来是自画头像");
    // 生成按钮只在映射不上的行（coach）有，底部是「为 N 个助手生成头像」
    expect(html.match(/>生成<\/button>/g)).toHaveLength(1);
    expect(html).toContain("为 1 个助手生成头像");
    expect(html).toContain("至少调用 1 次图像生成");
    expect(html).toContain("使用这个系列");
    expect(html).not.toContain("正在使用");
    expect(html).not.toContain("去设置 → 图像生成");
  });

  it("已经在用这个系列时按钮显示「正在使用」且不可点", () => {
    setup({ settings: { revision: 1, settings: { general: { avatarSeries: "animals-pixel" }, image: { source: "off" } } } });
    const html = renderToStaticMarkup(<SeriesDetail id="animals-pixel" />);
    expect(html).toMatch(/<button[^>]*class="hob-btn hob-btn-primary"[^>]*disabled="">正在使用<\/button>/);
    expect(html).not.toContain("使用这个系列");
  });

  it("图像生成没配置：生成按钮换成一句说明和去设置的链接", () => {
    setup({ settings: { revision: 1, settings: { general: { avatarSeries: "flame" }, image: { source: "off" } } } });
    const html = renderToStaticMarkup(<SeriesDetail id="animals-pixel" />);
    expect(html).not.toContain("为 1 个助手生成头像");
    expect(html).not.toContain(">生成</button>");
    expect(html).toContain("生成头像要用图像生成，还没配置。");
    expect(html).toContain("去设置 → 图像生成");
  });

  it("火苗系列：能进，没有生成；自画道具标「自画道具」", () => {
    setup();
    const html = renderToStaticMarkup(<SeriesDetail id="flame" />);
    expect(html).toContain("自画道具");
    expect(html).toContain("按火苗道具");
    expect(html).toContain("火苗系列靠自画道具区分助手，不用生成");
    expect(html).not.toContain(">生成</button>");
    expect(html).not.toContain("映射不上");
  });

  it("看的就是正在用的那一套：左边换成「原来的头像」，是火苗里这个助手自己的头像，自画道具也带上", () => {
    setup({ settings: { revision: 1, settings: { general: { avatarSeries: "animals-pixel" }, image: { source: "openai", baseUrl: "http://x/v1", model: "m" } } } });
    const html = renderToStaticMarkup(<SeriesDetail id="animals-pixel" />);
    expect(html).not.toContain('title="现在的头像"');
    // 每一行左边都换成火苗系列里按助手自己的 sprite / prop 画的，不再走当前启用那一套（ctx）
    expect(html.match(/title="原来的头像"/g)).toHaveLength(team.length);
    expect(html).not.toContain("ctx:");
    // 自画道具的助手（敏捷，sprite 是 custom）：左边带着它自己的道具
    expect(html).toContain('data-series="flame" data-prop="#ffc21a,#ff8a00"');
    // 右边仍是像素动物里的角色
    expect(html.match(/title="在这个系列里的角色"/g)).toHaveLength(team.length);
  });

  it("火苗正在用、看火苗：左右本来就是同一个，只留右边那个，没有箭头", () => {
    setup();
    const html = renderToStaticMarkup(<SeriesDetail id="flame" />);
    expect(html).not.toContain('title="现在的头像"');
    expect(html).not.toContain('title="原来的头像"');
    expect(html).not.toContain("series-arrow");
    expect(html.match(/title="在这个系列里的角色"/g)).toHaveLength(team.length);
  });

  it("和别的助手重复也算映射不上，说明里写和谁重复", () => {
    setup({
      assistants: [
        ...Array.from({ length: 16 }, (_, i) => custom({ id: `a${i}`, name: `助手${i}`, sprite: "page", prop: undefined, createdAt: `2026-02-${String(i + 1).padStart(2, "0")}T00:00:00.000Z` })),
        custom({ id: "b", name: "多出来的", sprite: "page", prop: undefined, createdAt: "2026-03-01T00:00:00.000Z" }),
      ],
    });
    const html = renderToStaticMarkup(<SeriesDetail id="animals-pixel" />);
    expect(html).toMatch(/映射不上：和[^<]+重复/);
  });
});

describe("映射方式和生成过程的小字", () => {
  it("mappingLabel 按种类给文字", () => {
    const none = () => "";
    expect(mappingLabel({ assistantId: "x", characterId: "cat", kind: "auto", sharedWith: [] }, ANIMAL_PIXEL_ART_SERIES, none)).toBe("按职责分配");
    expect(mappingLabel({ assistantId: "x", characterId: "cat", kind: "unmapped", reason: "duplicate", sharedWith: ["a", "b"] }, ANIMAL_PIXEL_ART_SERIES, (id) => id.toUpperCase())).toBe("映射不上：和A、B重复");
    expect(latestRun([run({ id: "r1", assistantId: "coach", startedAt: "2026-05-02T00:00:00.000Z" }), run({ id: "r2", assistantId: "coach", startedAt: "2026-05-03T00:00:00.000Z" })], "animals-pixel", "coach")?.id).toBe("r2");
  });

  it("attemptSteps：走到哪一步列到哪一步，正在走的标 active", () => {
    expect(attemptSteps({ n: 1 }, true, "image")).toEqual([{ key: "image", state: "active" }]);
    expect(attemptSteps({ n: 1 }, true, "subject")).toEqual([]);
    expect(attemptSteps({ n: 1, image: { path: "/x.png", width: 1, height: 1 } }, true, "normalize")).toEqual([{ key: "image", state: "done" }, { key: "normalize", state: "active" }]);
    expect(attemptSteps({ n: 1, image: { path: "/x.png", width: 1, height: 1 }, result: { kind: "image", src: "/y.webp" } }, true, "check")).toEqual([{ key: "image", state: "done" }, { key: "normalize", state: "done" }, { key: "check", state: "active" }]);
    expect(attemptSteps({ n: 1, image: { path: "/x.png", width: 1, height: 1 } }, true, "check")).toEqual([{ key: "image", state: "done" }]);
    expect(attemptSteps({ n: 1, image: { path: "/x.png", width: 1, height: 1 }, error: "规整失败" }, true, "check")).toEqual([{ key: "image", state: "done" }, { key: "normalize", state: "failed" }]);
    expect(attemptSteps({ n: 1, image: { path: "/x.png", width: 1, height: 1 }, result: { kind: "image", src: "/y.webp" }, checks: [{ key: "frame", ok: false, text: "贴边" }] }, false, undefined)).toEqual([
      { key: "image", state: "done" }, { key: "normalize", state: "done" }, { key: "check", state: "failed" },
    ]);
    expect(attemptSteps({ n: 1, error: "出图失败" }, false, undefined)).toEqual([{ key: "image", state: "failed" }]);
  });
});

describe("进度卡", () => {
  const base = { series: ANIMAL_PIXEL_ART_SERIES, sprite: "hob", onRetry: vi.fn(), onUsePreset: vi.fn() };
  const art = ANIMAL_PIXEL_ART.fox!;
  const result = { kind: "pixel" as const, art: art.art, pal: art.pal, eyeBg: art.eyeBg, ink: "#3a1300" };
  const image = { path: "/api/avatars/animals-pixel/runs/gen-run0001-1.png", width: 1024, height: 1024 };

  it("停在检查这一步：前三步打勾，检查那一步转圈", () => {
    const html = renderToStaticMarkup(<GenCard {...base} run={run({ step: "check", subject: "a fox", shortName: "狐狸", attempts: [{ n: 1, image, result }] })} />);
    expect(html).toContain("正在生成 · 第 1 次");
    // 短名在进度里显示，英文描述放在悬停里
    expect(html).toContain('<span class="gen-subject" title="a fox">狐狸</span>');
    expect(html.match(/gen-step done/g)).toHaveLength(3);
    expect(html.match(/gen-step active/g)).toHaveLength(1);
    expect(html).toContain("gen-step active");
    expect(html).toContain("src=\"/api/avatars/animals-pixel/runs/gen-run0001-1.png\"");
    expect(html).not.toContain("用这个");
  });

  it("重画一次后完成：两组，第二组写原因；最终头像 24/40/64 和两个按钮", () => {
    const html = renderToStaticMarkup(<GenCard {...base} run={run({ status: "done", step: undefined, characterId: "gen-run0001", subject: "a fox", shortName: "狐狸", attempts: [
      { n: 1, image, result, checks: [{ key: "eyeReach", ok: false, text: "往下只能挪 0 格" }] },
      { n: 2, image, result, checks: [{ key: "eyes", ok: true, text: "找到一对 2×2 眼睛" }] },
    ] })} />);
    expect(html).toContain("已生成 · 共 2 次出图");
    expect(html).toContain("第 2 次：原因 往下只能挪 0 格");
    expect(html).not.toContain("换了主体");
    expect(html).toContain("用这个");
    expect(html).toContain("重新生成");
    for (const size of [24, 40, 64]) expect(html).toContain(`data-char="gen-run0001" data-size="${size}"`);
  });

  it("第 3 次换了主体：那一次标上换了主体和新短名，最终的短名是新的", () => {
    const html = renderToStaticMarkup(<GenCard {...base} run={run({ status: "done", step: undefined, characterId: "gen-run0001", subject: "a small brown rabbit with a tiny receipt", shortName: "棕兔", attempts: [
      { n: 1, image, result, checks: [{ key: "eyeReach", ok: false, text: "往左只能挪 0 格" }] },
      { n: 2, image, result, checks: [{ key: "eyeReach", ok: false, text: "往左只能挪 0 格" }] },
      { n: 3, subjectSwitch: { shortName: "棕兔", subject: "a small brown rabbit with a tiny receipt", previous: { shortName: "绿帽海狸", subject: "A meticulous beaver in a green visor" } }, image, result, checks: [{ key: "eyes", ok: true, text: "找到一对 2×2 眼睛" }] },
    ] })} />);
    expect(html).toContain("第 3 次：换了主体「棕兔」 · 原因 往左只能挪 0 格");
    expect(html).toContain('<span class="gen-subject" title="a small brown rabbit with a tiny receipt">棕兔</span>');
  });

  it("失败：原因、「重试」「改用预设角色」", () => {
    const html = renderToStaticMarkup(<GenCard {...base} run={run({ status: "failed", step: undefined, error: "3 次都没通过检查：找不到一对方眼睛", subject: "a frog", shortName: "树蛙", attempts: [{ n: 1, error: "找不到一对方眼睛" }, { n: 2, error: "找不到一对方眼睛" }, { n: 3, error: "找不到一对方眼睛" }] })} />);
    expect(html).toContain("生成失败 · 共 3 次出图");
    expect(html).toContain("3 次都没通过检查");
    expect(html.match(/>重试<\/button>/g)).toHaveLength(1);
    expect(html).toContain("改用预设角色");
    expect(html).not.toContain("用这个");
  });

  it("新流程里选角就失败：第一步写「选角」并打叉，下面是原因和重试", () => {
    const html = renderToStaticMarkup(<GenCard {...base} newFlow run={run({ status: "failed", step: undefined, error: "选角失败：少了第 1 行，助手「敏捷」还没有角色", attempts: [] })} />);
    expect(html).toContain("生成失败 · 共 0 次出图");
    expect(html).toContain(">选角<");
    expect(html).toContain("gen-step failed");
    expect(html).not.toContain("写主体");
    expect(html).toContain("选角失败：少了第 1 行");
    expect(html.match(/>重试<\/button>/g)).toHaveLength(1);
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
