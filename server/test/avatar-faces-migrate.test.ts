import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { characterForFace, getAvatarSeries } from "../../shared/avatar-series.ts";
import { faceById } from "../../shared/faces.ts";
import { parseSprite } from "../../shared/sprites.ts";
import type { AvatarSeries } from "../../shared/avatar-series.ts";
import { migrateFacePictures } from "../src/avatar-faces-migrate.ts";
import { systemDir } from "../src/config.ts";
import { makeHob, type TestHob } from "./helpers.ts";

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

/** 老格式的生成图：带 owner（助手 id），没有 face。 */
function legacyPicture(home: string, seriesId: string, id: string, owner: string, name: string) {
  writeJson(join(home, "avatars", seriesId, `${id}.json`), {
    id,
    seriesId,
    owner,
    createdAt: "2026-01-01T00:00:00.000Z",
    subject: "a small robot with a lantern",
    character: { id, name, keywords: [], src: `/api/avatars/${seriesId}/${id}.webp` },
  });
  writeFileSync(join(home, "avatars", seriesId, `${id}.webp`), Buffer.from("RIFF"));
}

function casting(home: string, castId: string, rows: Record<string, { characterId: string; picked?: boolean }>) {
  writeJson(join(home, "avatars", "casts", castId, "casting.json"), { version: 1, cast: castId, rows });
}

const faceOf = (assistant: { sprite: string }) => parseSprite(assistant.sprite)?.face;

function migrate(hob: TestHob, current: string) {
  hob.runtime.avatars.load();
  hob.runtime.faces.load();
  return migrateFacePictures(hob.home, hob.runtime.store, hob.runtime.faces, hob.runtime.avatars, current);
}

describe("迁到按头像取图", () => {
  it("当前是火苗：助手不变；别处的生成图有选角行指着的才迁，图归它主人的头像", () => {
    const hob = makeHob();
    rmSync(join(systemDir(hob.home), "faces-pictures-migrated.json"), { force: true });
    try {
      const writer = hob.runtime.store.assistants().find((assistant) => !assistant.primary)!;
      legacyPicture(hob.home, "animals-pixel", "gen-old001", writer.id, "紫猫");
      legacyPicture(hob.home, "animals-pixel", "gen-old002", writer.id, "旧图");
      casting(hob.home, "animals", { [writer.id]: { characterId: "gen-old001", picked: true } });
      const before = hob.runtime.faces.list().length;
      const result = migrate(hob, "flame");
      expect(result.status).toBe("migrated");
      // 当前是火苗：助手指向的头像不变，还是原来那个
      expect(faceOf(hob.runtime.store.assistant(writer.id)!)).toBe(faceOf(writer));
      // 有行指着的那张：归主人的头像，不另建头像；切到那一套，主人显示的还是这张
      const live = hob.runtime.avatars.list().find((entry) => entry.id === "gen-old001");
      expect(live?.face).toBe(faceOf(writer));
      expect(live?.character.face).toBe(live?.face);
      expect(hob.runtime.faces.list().length).toBe(before);
      hob.runtime.avatarSeries.refresh();
      expect(characterForFace(getAvatarSeries("animals-pixel"), faceOf(writer))?.id).toBe("gen-old001");
      // 没有行指着的：不迁，live 目录里删掉（备份里还在）
      expect(existsSync(join(hob.home, "avatars", "animals-pixel", "gen-old002.json"))).toBe(false);
      expect(result.backupDir && existsSync(join(result.backupDir, "avatars", "animals-pixel", "gen-old002.json"))).toBe(true);
      // 选角结果删掉
      expect(existsSync(join(hob.home, "avatars", "casts", "animals", "casting.json"))).toBe(false);
    } finally {
      hob.close();
    }
  });

  it("当前是火苗：两个助手同一个头像、在同一套里各画过一张，第二张单独建一个头像留着", () => {
    const hob = makeHob();
    rmSync(join(systemDir(hob.home), "faces-pictures-migrated.json"), { force: true });
    try {
      const [writer, other] = hob.runtime.store.assistants().filter((assistant) => !assistant.primary);
      hob.runtime.store.saveAssistant({ ...other!, sprite: writer!.sprite });
      legacyPicture(hob.home, "animals-pixel", "gen-two001", writer!.id, "第一张");
      legacyPicture(hob.home, "animals-pixel", "gen-two002", other!.id, "第二张");
      casting(hob.home, "animals", { [writer!.id]: { characterId: "gen-two001" }, [other!.id]: { characterId: "gen-two002" } });
      migrate(hob, "flame");
      const [first, second] = ["gen-two001", "gen-two002"].map((id) => hob.runtime.avatars.list().find((entry) => entry.id === id)!);
      expect(first!.face).toBe(faceOf(writer!));
      expect(faceById(second!.face)).toMatchObject({ preset: false, createdBy: other!.id });
      // 两个助手都还指着原来的头像
      expect(faceOf(hob.runtime.store.assistant(other!.id)!)).toBe(faceOf(writer!));
    } finally {
      hob.close();
    }
  });

  it("当前是别的形象：行指着自带的图就换成那张图对应的头像；指着自己生成的图，图归它自己的头像", () => {
    const hob = makeHob();
    rmSync(join(systemDir(hob.home), "faces-pictures-migrated.json"), { force: true });
    try {
      const [writer, other] = hob.runtime.store.assistants().filter((assistant) => !assistant.primary);
      // 另一个助手用一个只有它在用的头像
      hob.runtime.store.saveAssistant({ ...other!, sprite: "wrench:teal" });
      // 写作：行指着自带的猫（page）；另一个：行指着它自己生成的那张
      legacyPicture(hob.home, "animals-pixel", "gen-own002", other!.id, "自己的猫");
      casting(hob.home, "animals", {
        [writer!.id]: { characterId: "cat", picked: true },
        [other!.id]: { characterId: "gen-own002", picked: true },
      });
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, { general: { avatarSeries: "animals-pixel" } });
      const color = parseSprite(writer!.sprite)?.color;
      const before = hob.runtime.faces.list().length;
      const result = migrate(hob, "animals-pixel");
      expect(result.status).toBe("migrated");
      // 行指着自带的猫：助手的头像换成猫对应的预设头像（page），颜色不变
      expect(faceOf(hob.runtime.store.assistant(writer!.id)!)).toBe("page");
      expect(parseSprite(hob.runtime.store.assistant(writer!.id)!.sprite)?.color).toBe(color);
      // 行指着自己生成的图、头像只有它在用：图归这个头像，助手不动，不另建头像
      const own = hob.runtime.avatars.list().find((entry) => entry.id === "gen-own002");
      expect(own?.face).toBe("wrench");
      expect(faceOf(hob.runtime.store.assistant(other!.id)!)).toBe("wrench");
      expect(hob.runtime.faces.list().length).toBe(before);
      // 迁完当前这一套里，两个助手看起来和迁之前一样
      hob.runtime.avatarSeries.refresh();
      const series = getAvatarSeries("animals-pixel");
      expect(characterForFace(series, "page")?.id).toBe("cat");
      expect(characterForFace(series, "wrench")?.id).toBe("gen-own002");
    } finally {
      hob.close();
    }
  });

  it("当前是别的形象：助手正显示着自己那张、头像还有别的助手在用，给它单独建一个头像，别人看到的不变", () => {
    const hob = makeHob();
    rmSync(join(systemDir(hob.home), "faces-pictures-migrated.json"), { force: true });
    try {
      const [writer, other] = hob.runtime.store.assistants().filter((assistant) => !assistant.primary);
      // 两个助手都用 page；一个显示自带的猫，另一个显示它自己生成的那张
      hob.runtime.store.saveAssistant({ ...writer!, sprite: "page" });
      hob.runtime.store.saveAssistant({ ...other!, sprite: "page:blue" });
      legacyPicture(hob.home, "animals-pixel", "gen-own003", other!.id, "自己的猫");
      casting(hob.home, "animals", { [writer!.id]: { characterId: "cat" }, [other!.id]: { characterId: "gen-own003", picked: true } });
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, { general: { avatarSeries: "animals-pixel" } });
      migrate(hob, "animals-pixel");
      const own = hob.runtime.avatars.list().find((entry) => entry.id === "gen-own003");
      expect(faceById(own!.face)).toMatchObject({ preset: false, createdBy: other!.id, flame: "page" });
      expect(hob.runtime.store.assistant(other!.id)!.sprite).toBe(`${own!.face}:blue`);
      expect(faceOf(hob.runtime.store.assistant(writer!.id)!)).toBe("page");
      hob.runtime.avatarSeries.refresh();
      const series = getAvatarSeries("animals-pixel");
      expect(characterForFace(series, "page")?.id).toBe("cat");
      expect(characterForFace(series, own!.face)?.id).toBe("gen-own003");
    } finally {
      hob.close();
    }
  });

  it("自己设计的系列里不带 face 的图：每张建一个自定义头像；design.roles 的 assistantId 换成头像", () => {
    const hob = makeHob();
    rmSync(join(systemDir(hob.home), "faces-pictures-migrated.json"), { force: true });
    try {
      const writer = hob.runtime.store.assistants().find((assistant) => !assistant.primary)!;
      const id = "user-old001";
      const dir = join(hob.home, "avatars", id);
      mkdirSync(dir, { recursive: true });
      const series = {
        id, name: "旧系列", kind: "image", hob: "gen-a00001", supportsProps: false, origin: { source: "user" },
        characters: [{ id: "gen-a00001", name: "旧角色", keywords: [], src: `/api/avatars/${id}/gen-a00001.webp` }],
        design: {
          status: "draft", description: "旧的", refs: [], createdAt: "",
          roles: [
            { assistantId: writer.id, name: "旧角色", subject: "an old robot", action: "", emblem: true },
            { assistantId: "gone", name: "不在了", subject: "x", action: "", emblem: true },
          ],
          base: "gen-a00001", step: "drawing",
        },
        generation: { style: "扁平", prompt: "A flat illustration of {subject}.", refs: [], background: "#ff00ff" },
      };
      writeJson(join(dir, "series.json"), series);
      hob.runtime.avatars.load();
      hob.runtime.avatarSeries.refresh();
      const result = migrate(hob, "flame");
      expect(result.status).toBe("migrated");
      const saved = JSON.parse(readFileSync(join(dir, "series.json"), "utf8")) as AvatarSeries;
      const face = saved.characters[0]!.face;
      expect(face).toBeTruthy();
      expect(faceById(face!)).toMatchObject({ preset: false, name: "旧角色" });
      // roles 换成那个助手迁完以后的头像（当前是火苗，助手没动，还是原来那个）；助手已经不在的那行删掉
      expect(saved.design!.roles).toHaveLength(1);
      expect(saved.design!.roles![0]!.face).toBe(faceOf(hob.runtime.store.assistant(writer.id)!));
      expect((saved.design!.roles![0] as unknown as { assistantId?: string }).assistantId).toBeUndefined();
      // 同一行落到同一个头像时留第一行
      const again: AvatarSeries = { ...saved, design: { ...saved.design!, roles: [{ ...saved.design!.roles![0]! }, { ...saved.design!.roles![0]!, name: "重复" }] } };
      writeJson(join(dir, "series.json"), again);
      // 跑第二次：有标记，跳过
      const second = migrate(hob, "flame");
      expect(second.status).toBe("skipped");
      expect(second.faces).toBe(0);
      expect(JSON.parse(readFileSync(join(dir, "series.json"), "utf8")).design.roles).toHaveLength(2);
      // 备份目录里有原来的 series.json
      expect(result.backupDir && existsSync(join(result.backupDir, "avatars", id, "series.json"))).toBe(true);
    } finally {
      hob.close();
    }
  });

  it("自己设计的系列里沿用自带角色表画的图：照角色表对头像，不另建头像", () => {
    const hob = makeHob();
    rmSync(join(systemDir(hob.home), "faces-pictures-migrated.json"), { force: true });
    try {
      const id = "user-old002";
      const dir = join(hob.home, "avatars", id);
      mkdirSync(dir, { recursive: true });
      writeJson(join(dir, "series.json"), {
        id, name: "换了画风的动物", kind: "image", hob: "lion", cast: "animals", supportsProps: false, origin: { source: "user" },
        characters: [
          { id: "lion", name: "狮子", keywords: [], src: `/api/avatars/${id}/lion.webp` },
          { id: "cat", name: "猫", keywords: [], src: `/api/avatars/${id}/cat.webp` },
        ],
        generation: { style: "蜡笔", prompt: "A crayon drawing of {subject}.", refs: [], background: "#ff00ff" },
      });
      const before = hob.runtime.faces.list().length;
      migrate(hob, "flame");
      const saved = JSON.parse(readFileSync(join(dir, "series.json"), "utf8")) as AvatarSeries;
      expect(saved.characters.map((character) => character.face)).toEqual(["hob", "page"]);
      expect(hob.runtime.faces.list().length).toBe(before);
    } finally {
      hob.close();
    }
  });

  it("迁之前有备份，跑第二次不重复迁", () => {
    const hob = makeHob();
    rmSync(join(systemDir(hob.home), "faces-pictures-migrated.json"), { force: true });
    try {
      const writer = hob.runtime.store.assistants().find((assistant) => !assistant.primary)!;
      legacyPicture(hob.home, "animals-pixel", "gen-old001", writer.id, "紫猫");
      casting(hob.home, "animals", { [writer.id]: { characterId: "gen-old001", picked: true } });
      const first = migrate(hob, "flame");
      expect(first.status).toBe("migrated");
      expect(first.backupDir && existsSync(first.backupDir)).toBe(true);
      const before = hob.runtime.faces.list().length;
      const second = migrate(hob, "flame");
      expect(second.status).toBe("skipped");
      expect(hob.runtime.faces.list().length).toBe(before);
    } finally {
      hob.close();
    }
  });

  it("全新目录没有旧图、旧选角和旧系列时，不建 backup-v1-face-pictures-* 备份目录", () => {
    const hob = makeHob();
    try {
      expect(readdirSync(hob.home).filter((name) => name.startsWith("backup-v1-"))).toEqual([]);
      rmSync(join(systemDir(hob.home), "faces-pictures-migrated.json"), { force: true });
      const result = migrate(hob, "flame");
      expect(result).toEqual({ status: "migrated", faces: 0, pictures: 0, assistants: 0, series: 0 });
      expect(readdirSync(hob.home).filter((name) => name.startsWith("backup-v1-"))).toEqual([]);
    } finally {
      hob.close();
    }
  });
});

// 让 TS 记得这个形状（迁移后的 json 里角色都带 face）
