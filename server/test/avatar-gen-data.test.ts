import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ANIMALS_FLAT_SERIES,
  ANIMALS_PIXEL_SERIES,
  FLAME_SERIES,
  allAvatarSeries,
  generatedAvatarCharacters,
  getAvatarSeries,
  mergeGeneratedCharacters,
  resolveSeriesPicks,
  seriesMappings,
  setGeneratedAvatarCharacters,
  validateAvatarSeries,
  type GeneratedAvatarCharacter,
} from "../../shared/avatar-series.ts";
import type { Assistant } from "../../shared/types.ts";
import { createApp } from "../src/http.ts";
import { archiveAssistant } from "../src/actions.ts";
import { AvatarStore } from "../src/avatars.ts";
import { makeHob } from "./helpers.ts";

const assistant = (over: Partial<Assistant> & { id: string }): Assistant => ({
  name: over.id,
  duty: "",
  sprite: "page",
  primary: false,
  pinned: false,
  hidden: false,
  notify: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

const custom = (over: Partial<Assistant> & { id: string }): Assistant => ({
  ...assistant(over),
  sprite: "custom",
  prop: { art: ["................", "......kkkk......", ".....khaahk......", ".....kaaaak......", "......kkkk......"], pal: { h: "#ffc21a", a: "#ff8a00" }, dx: 2 },
});

function generated(over: Partial<GeneratedAvatarCharacter> = {}): GeneratedAvatarCharacter {
  return {
    id: "gen-abc123",
    seriesId: "animals-pixel",
    owner: "writer",
    createdAt: "2026-05-01T00:00:00.000Z",
    subject: "a purple cat holding a tiny pencil",
    character: {
      ...ANIMALS_PIXEL_SERIES.characters[1]!,
      id: "gen-abc123",
      name: "a purple cat holding a tiny pencil",
      keywords: [],
      defaultColor: "purple",
    },
    ...over,
  };
}

describe("系列格式：生成模板", () => {
  it("三套生图系列都带了模板，火苗不带；模板里的参考角色都在系列里，提示词带 {subject}", () => {
    for (const series of allAvatarSeries()) {
      const result = validateAvatarSeries(series);
      expect(result.ok, result.ok ? "" : result.errors.join("\n")).toBe(true);
      if (series.id === "flame") expect(series.generation).toBeUndefined();
      else {
        expect(series.generation?.refs.length).toBeGreaterThanOrEqual(2);
        expect(series.generation?.refs.length).toBeLessThanOrEqual(3);
        for (const ref of series.generation!.refs) expect(series.characters.some((c) => c.id === ref)).toBe(true);
        expect(series.generation?.prompt).toContain("{subject}");
        expect(series.generation?.background).toBe(series.id === "whale-girl" ? "#ffffff" : "#ff00ff");
        // 模板里不出现具体动物的名字：主体由写主体那一步填进去
        expect(series.generation!.prompt).not.toMatch(/\b(lion|cat|fox|dog|bear|panda|owl|rabbit|frog)\b/i);
      }
    }
    // 像素系列的硬要求都在
    const prompt = ANIMALS_PIXEL_SERIES.generation!.prompt;
    for (const rule of ["head only", "front-facing", "2x2 pixel block", "at least 3 pixels", "at least 3 pixel rows below", "outline", "flat colors", "at most 7 colors", "#FF00FF", "no text, no border, no shadow, no frame"]) {
      expect(prompt).toContain(rule);
    }
  });

  it("模板写坏了有逐条原因", () => {
    const bad = { ...ANIMALS_FLAT_SERIES, generation: { style: "", prompt: "no placeholder", refs: ["dragon"], background: "magenta" } };
    const result = validateAvatarSeries(bad);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toEqual(expect.arrayContaining([
      "generation.style 不能为空",
      "generation.prompt 要是带 {subject} 占位的提示词",
      "generation.refs 要是已有角色的 id 数组",
      "generation.background 必须是 #rrggbb",
    ]));
  });
});

describe("生成的角色只给 owner 用", () => {
  it("合并进系列：内置的在前，生成的在后；id 撞上时内置的优先", () => {
    const merged = mergeGeneratedCharacters(ANIMALS_PIXEL_SERIES, [generated()]);
    expect(merged.characters.length).toBe(ANIMALS_PIXEL_SERIES.characters.length + 1);
    expect(merged.characters.at(-1)).toMatchObject({ id: "gen-abc123", owner: "writer" });
    const clash = mergeGeneratedCharacters(ANIMALS_PIXEL_SERIES, [generated({ id: "cat", character: { ...ANIMALS_PIXEL_SERIES.characters[1]!, id: "cat" } })]);
    expect(clash.characters.length).toBe(ANIMALS_PIXEL_SERIES.characters.length);
    // 别的系列的生成角色不混进来
    expect(mergeGeneratedCharacters(ANIMALS_FLAT_SERIES, [generated()]).characters.length).toBe(ANIMALS_FLAT_SERIES.characters.length);
    setGeneratedAvatarCharacters([generated()]);
    expect(getAvatarSeries("animals-pixel").characters.some((c) => c.id === "gen-abc123")).toBe(true);
    expect(getAvatarSeries("animals-flat").characters.some((c) => c.id === "gen-abc123")).toBe(false);
    expect(generatedAvatarCharacters()).toHaveLength(1);
    setGeneratedAvatarCharacters([]);
  });

  it("自动分配不进生成的角色；别的助手指向它的选择当没选过；owner 自己的算选过", () => {
    const team = [
      assistant({ id: "hob", name: "Hob", primary: true, sprite: "hob" }),
      custom({ id: "writer", name: "写作", duty: "周报和文章", avatarPicks: { "animals-pixel": "gen-abc123" } }),
      assistant({ id: "ops", name: "服务器", duty: "线上和机器", sprite: "server", avatarPicks: { "animals-pixel": "gen-abc123" } }),
    ];
    const series = mergeGeneratedCharacters(ANIMALS_PIXEL_SERIES, [generated()]);
    const picks = resolveSeriesPicks(series, team);
    expect(picks.writer).toBe("gen-abc123");
    // ops 想选 writer 生成的角色：不认，回到按职责分配
    expect(picks.ops).toBe("penguin");
    expect(resolveSeriesPicks(series, []).writer).toBeUndefined();
  });

  it("详情页的映射：按职责、你选的、生成的、映射不上（自画头像、和别的助手重复）", () => {
    const series = mergeGeneratedCharacters(ANIMALS_PIXEL_SERIES, [generated()]);
    const team = [
      assistant({ id: "hob", name: "Hob", primary: true, sprite: "hob" }),
      custom({ id: "writer", name: "写作", duty: "周报和文章", avatarPicks: { "animals-pixel": "gen-abc123" } }),
      assistant({ id: "ops", name: "服务器", duty: "线上和机器", sprite: "server", avatarPicks: { "animals-pixel": "whale" } }),
      assistant({ id: "coder", name: "开发", duty: "代码和部署", sprite: "code" }),
      custom({ id: "coach", name: "敏捷", duty: "迭代" }),
    ];
    const kinds = Object.fromEntries(seriesMappings(series, team).map((m) => [m.assistantId, m]));
    expect(kinds.writer).toMatchObject({ characterId: "gen-abc123", kind: "generated", sharedWith: [] });
    expect(kinds.ops).toMatchObject({ characterId: "whale", kind: "picked" });
    expect(kinds.coder?.kind).toBe("auto");
    expect(kinds.coach).toMatchObject({ kind: "unmapped", reason: "custom" });
    // 预设角色不够分：16 只分给 20 个助手时，后面的重复，算映射不上
    const many = Array.from({ length: 20 }, (_, i) => assistant({ id: `a${i}`, name: `助手${i}`, createdAt: `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00.000Z` }));
    const mappings = seriesMappings(series, many);
    const duplicated = mappings.filter((m) => m.kind === "unmapped");
    expect(duplicated.length).toBeGreaterThan(0);
    expect(duplicated.every((m) => m.reason === "duplicate" && m.sharedWith.length > 0)).toBe(true);
    // 火苗系列：自画道具是「自画」，不算映射不上
    expect(seriesMappings(FLAME_SERIES, team).find((m) => m.assistantId === "coach")).toMatchObject({ characterId: "custom", kind: "custom" });
  });
});

describe("生成的角色存在 HOB_HOME", () => {
  it("存盘、重启后还在、换系列再换回来还在；PATCH 只有 owner 能选它", async () => {
    const hob = makeHob();
    const app = createApp(hob.runtime, { home: hob.home });
    try {
      const store = hob.runtime.avatars;
      expect(store.list()).toEqual([]);
      expect(generatedAvatarCharacters()).toEqual([]);
      store.save(generated());
      expect(existsSync(join(hob.home, "avatars", "animals-pixel", "gen-abc123.json"))).toBe(true);
      expect(generatedAvatarCharacters()).toHaveLength(1);
      // 重启：新的 store 从磁盘读回同一个
      expect(new AvatarStore(hob.home).load()).toEqual([generated()]);

      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
      const patch = (id: string, avatarPicks: Record<string, string>) =>
        app.request(`/api/assistants/${id}`, { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ avatarPicks }) });
      // 助手 writer：首次启动建的敏捷团队里挑一个，生成的角色归它
      const writer = hob.runtime.store.assistants().find((a) => a.id !== "hob")!;
      expect(writer).toBeDefined();
      store.save(generated({ id: "gen-own001", owner: writer.id, character: { ...generated().character, id: "gen-own001" } }));
      expect((await patch(writer.id, { "animals-pixel": "gen-own001" })).status).toBe(200);
      expect(hob.runtime.store.assistant(writer.id)!.avatarPicks).toEqual({ "animals-pixel": "gen-own001" });
      // 换系列再换回来：选择还在
      expect((await patch(writer.id, { "animals-flat": "cat" })).status).toBe(200);
      expect(hob.runtime.store.assistant(writer.id)!.avatarPicks).toEqual({ "animals-pixel": "gen-own001", "animals-flat": "cat" });
      // 别的助手（hob）选它：不认
      const bad = await patch("hob", { "animals-pixel": "gen-own001" });
      expect(bad.status).toBe(400);
      expect(((await bad.json()) as { error: string }).error).toBe("头像角色不存在。");
    } finally {
      hob.close();
    }
  });

  it("归档助手时它生成的角色一起删，并推 avatar-gen 事件", async () => {
    const hob = makeHob();
    try {
      const writer = hob.runtime.store.assistants().find((a) => a.id !== "hob")!;
      const other = hob.runtime.store.assistants().find((a) => a.id !== "hob" && a.id !== writer.id)!;
      hob.runtime.avatars.save(generated({ owner: writer.id }));
      hob.runtime.avatars.save(generated({ id: "gen-xyz789", owner: other.id, character: { ...generated().character, id: "gen-xyz789" } }));
      const events: string[] = [];
      hob.runtime.bus.subscribe((event) => events.push(event.type));
      const result = await archiveAssistant(hob.runtime, writer.id);
      expect(result.status).toBe(200);
      expect(hob.runtime.avatars.list().map((entry) => entry.id)).toEqual(["gen-xyz789"]);
      expect(existsSync(join(hob.home, "avatars", "animals-pixel", "gen-abc123.json"))).toBe(false);
      expect(events).toContain("avatar-gen");
      expect(generatedAvatarCharacters().map((entry) => entry.id)).toEqual(["gen-xyz789"]);
    } finally {
      hob.close();
    }
  });
});
