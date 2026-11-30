import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { canGenerateAvatars, getAvatarSeries, type AvatarSeries } from "../../shared/avatar-series.ts";
import { migrateCastDesign } from "../src/avatar-cast-design-migrate.ts";
import { systemDir } from "../src/config.ts";
import { makeHob, type TestHob } from "./helpers.ts";

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

const seriesFile = (hob: TestHob, id: string) => join(hob.home, "avatars", id, "series.json");
const readSeries = (hob: TestHob, id: string) => JSON.parse(readFileSync(seriesFile(hob, id), "utf8")) as Record<string, unknown>;

/** 一套 297 / 302 时代自己设计的系列：设计数据在 design 里，生成模板在 generation 里。 */
function oldUserSeries(hob: TestHob, id: string, over: Record<string, unknown> = {}): void {
  writeJson(seriesFile(hob, id), {
    id,
    name: "旧收音机",
    kind: "image",
    style: "flat",
    hob: "gen-old001",
    supportsProps: false,
    origin: { source: "user" },
    characters: [{ id: "gen-old001", name: "铁皮队长", keywords: [], face: "hob", src: `/api/avatars/${id}/gen-old001.webp` }],
    generation: { style: "扁平插画：简洁的矢量风插画", prompt: "A flat illustration of {subject}.", refs: [], background: "#ffffff" },
    design: {
      status: "ready",
      description: "一群住在旧收音机里的小机器人",
      refs: ["/api/avatars/" + id + "/ref-1.webp"],
      style: "flat",
      styleText: "Flat vector-style illustration with simple geometric forms.",
      roles: [{ face: "hob", name: "铁皮队长", subject: "a rounded tin robot captain", action: "standing straight", emblem: false }],
      base: "gen-old001",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    ...over,
  });
}

/** 迁一次（启动时那次已经在 makeHob 里跑过了，先删标记，像测试别的迁移一样）。 */
function migrate(hob: TestHob) {
  rmSync(join(systemDir(hob.home), "avatar-cast-design-migrated.json"), { force: true });
  return migrateCastDesign(hob.home, hob.runtime.avatars);
}

describe("迁到「画图的输入只放 castDesign」", () => {
  it("做完的自己设计的系列：castDesign 从 design 补齐，背景色搬到系列顶层，generation 删掉；迁之前有备份；跑第二次不重复迁", () => {
    const hob = makeHob();
    try {
      oldUserSeries(hob, "user-old001");
      const before = readFileSync(seriesFile(hob, "user-old001"), "utf8");
      const result = migrate(hob);
      expect(result.status).toBe("migrated");
      expect(result.series).toBe(1);
      expect(result.filled).toBe(1);
      expect(result.unfillable).toEqual([]);
      // 有备份，备份里是迁之前的样子
      expect(result.backupDir).toBeDefined();
      expect(readFileSync(join(result.backupDir!, "avatars", "user-old001", "series.json"), "utf8")).toBe(before);
      const raw = readSeries(hob, "user-old001");
      expect(raw.generation).toBeUndefined();
      expect(raw.background).toBe("#ffffff");
      expect(raw.castDesign).toEqual({
        world: "一群住在旧收音机里的小机器人",
        style: "Flat vector-style illustration with simple geometric forms.",
        base: "gen-old001",
        emblem: true,
        refs: ["/api/avatars/user-old001/ref-1.webp"],
      });
      // 登记表读到的系列带着它，能生成
      hob.runtime.avatarSeries.refresh();
      expect(canGenerateAvatars(getAvatarSeries("user-old001"))).toBe(true);
      // 再跑一次：标记在，不动文件
      const after = readFileSync(seriesFile(hob, "user-old001"), "utf8");
      const again = migrateCastDesign(hob.home, hob.runtime.avatars);
      expect(again.status).toBe("skipped");
      expect(readFileSync(seriesFile(hob, "user-old001"), "utf8")).toBe(after);
    } finally {
      hob.close();
    }
  });

  it("沿用自带角色表、只换画风的系列：照那张表的设计补上画图输入，画风用它自己的那句", () => {
    const hob = makeHob();
    try {
      oldUserSeries(hob, "user-old002", {
        name: "水彩动物",
        hob: "lion",
        cast: "animals",
        style: undefined,
        generation: { style: "水彩绘本风：柔和的水彩晕染、纸张纹理", prompt: "A watercolor of {subject}.", refs: [], background: "#ff00ff" },
        design: { status: "ready", description: "水彩绘本的感觉", refs: [], createdAt: "2026-01-01T00:00:00.000Z" },
      });
      const result = migrate(hob);
      expect(result.filled).toBe(1);
      const raw = readSeries(hob, "user-old002");
      expect(raw.background).toBe("#ff00ff");
      // 世界描述、基准、标志物开关照「动物」那套自带系列；画风用它自己的那句
      expect(raw.castDesign).toMatchObject({ base: "lion", emblem: true, style: "水彩绘本风：柔和的水彩晕染、纸张纹理" });
      expect((raw.castDesign as { world: string }).world).toContain("每个助手是其中一种动物");
      expect((raw.castDesign as { character?: string }).character).toBeUndefined();
    } finally {
      hob.close();
    }
  });

  it("补不了的老系列（没有世界描述、画风那一句）：不写 castDesign，generation 删掉，以后不能再生成，图照常显示", () => {
    const hob = makeHob();
    try {
      oldUserSeries(hob, "user-old003", {
        name: "没有画风的老系列",
        style: undefined,
        design: { status: "ready", description: "", refs: [], createdAt: "2026-01-01T00:00:00.000Z" },
        characters: [{ id: "gen-old001", name: "铁皮队长", keywords: [], face: "hob", src: "/api/avatars/user-old003/gen-old001.webp" }],
      });
      const result = migrate(hob);
      expect(result.series).toBe(1);
      expect(result.filled).toBe(0);
      expect(result.unfillable).toEqual(["没有画风的老系列"]);
      const raw = readSeries(hob, "user-old003");
      expect(raw.castDesign).toBeUndefined();
      expect(raw.generation).toBeUndefined();
      hob.runtime.avatarSeries.refresh();
      const series = getAvatarSeries("user-old003");
      expect(canGenerateAvatars(series)).toBe(false);
      // 已经画好的图照常显示
      expect(series.characters.map((character) => character.id)).toEqual(["gen-old001"]);
    } finally {
      hob.close();
    }
  });

  it("设计中的系列先不补：设计页收工时自己写 castDesign", () => {
    const hob = makeHob();
    try {
      oldUserSeries(hob, "user-old004", {
        design: {
          status: "draft",
          description: "一支乐队",
          refs: [],
          styleText: "Flat vector-style illustration.",
          roles: [{ face: "hob", name: "鼓手", subject: "a round drum robot", action: "hitting a big drum", emblem: true }],
          step: "cast",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      });
      const result = migrate(hob);
      expect(result.series).toBe(1);
      expect(result.filled).toBe(0);
      const raw = readSeries(hob, "user-old004") as { castDesign?: unknown; design?: { status?: string } };
      expect(raw.castDesign).toBeUndefined();
      expect(raw.design?.status).toBe("draft");
    } finally {
      hob.close();
    }
  });

  it("没有自己设计的系列时：不建备份，只写标记", () => {
    const hob = makeHob();
    try {
      rmSync(join(systemDir(hob.home), "avatar-cast-design-migrated.json"), { force: true });
      const result = migrateCastDesign(hob.home, hob.runtime.avatars);
      expect(result).toMatchObject({ status: "migrated", series: 0, filled: 0 });
      expect(result.backupDir).toBeUndefined();
      expect(existsSync(join(systemDir(hob.home), "avatar-cast-design-migrated.json"))).toBe(true);
    } finally {
      hob.close();
    }
  });
});

describe("迁移以后的系列数据", () => {
  it("迁完的系列还能过格式校验（后台读到的定义没坏）", () => {
    const hob = makeHob();
    try {
      oldUserSeries(hob, "user-old005");
      migrate(hob);
      hob.runtime.avatarSeries.refresh();
      expect(hob.runtime.avatarSeries.errorsList()).toEqual([]);
      const series = getAvatarSeries("user-old005") as AvatarSeries;
      expect(series.castDesign?.world).toBe("一群住在旧收音机里的小机器人");
    } finally {
      hob.close();
    }
  });
});
