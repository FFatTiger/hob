import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ANIMALS_PIXEL_SERIES, getAvatarSeries } from "../../shared/avatar-series.ts";
import { displayPicks } from "../../shared/avatar-casting.ts";
import type { Assistant } from "../../shared/types.ts";
import { archiveAssistant, updateAssistant } from "../src/actions.ts";
import { makeHob } from "./helpers.ts";

function extra(base: Assistant, id: string, name: string, day: number): Assistant {
  return { ...base, id, name, duty: name, createdAt: `2026-01-0${day}T00:00:00.000Z`, avatarPicks: undefined };
}

describe("选角结果存在形象上", () => {
  it("按职责默认分的行照职责重算，不躲别人；用户点过的不动", () => {
    const hob = makeHob();
    try {
      const { store, casting } = hob.runtime;
      const base = store.assistants().find((entry) => !entry.primary)!;
      store.saveAssistant({ ...extra(base, "w1", "周报和文章", 1) });
      store.saveAssistant({ ...extra(base, "w2", "周报和文章", 2) });
      casting.ensureAll(store.assistants());
      const series = getAvatarSeries("animals-pixel");
      expect(casting.row(series, "w1")?.characterId).toBe("cat");
      expect(casting.row(series, "w2")?.characterId).toBe("cat");
      // 以前躲开别人存下的默认行：再 ensure 时照职责改回来；用户点过的留着
      const rows = casting.get("animals")!;
      writeFileSync(join(hob.home, "avatars", "casts", "animals", "casting.json"), JSON.stringify({ version: 1, cast: "animals", rows: { ...rows, w2: { characterId: "dog" }, w1: { characterId: "owl", picked: true } } }));
      casting.load();
      casting.ensureAll(store.assistants());
      expect(casting.row(series, "w2")?.characterId).toBe("cat");
      expect(casting.row(series, "w1")).toMatchObject({ characterId: "owl", picked: true });
    } finally {
      hob.close();
    }
  });

  it("只有一个角色的形象（火苗）不存选角：没有 casting.json，每个助手都分到火苗", async () => {
    const hob = makeHob();
    try {
      const assistants = hob.runtime.store.assistants();
      expect(hob.runtime.casting.ensureAll(assistants)).toBe(false);
      expect(existsSync(join(hob.home, "avatars", "casts", "flame", "casting.json"))).toBe(false);
      // 渲染时现算：不问选角结果也每个人都是这一个角色
      expect(displayPicks(getAvatarSeries("flame"), assistants)).toEqual(Object.fromEntries(assistants.map((assistant) => [assistant.id, "flame"])));
    } finally {
      hob.close();
    }
  });

  it("第一次用到动物形象时 seed 一份存在 HOB_HOME，之后改职责也不再变", async () => {
    const hob = makeHob();
    try {
      const series = getAvatarSeries("animals-pixel");
      const map = hob.runtime.casting.get("animals");
      expect(map && Object.keys(map).length).toBeGreaterThan(0);
      expect(existsSync(join(hob.home, "avatars", "casts", "animals", "casting.json"))).toBe(true);
      const assistant = hob.runtime.store.assistants().find((entry) => !entry.primary)!;
      const before = hob.runtime.casting.row(series, assistant.id);
      expect(before?.characterId).toBeTruthy();
      await updateAssistant(hob.runtime, assistant.id, { duty: "完全不同的职责：种花和浇水" });
      expect(hob.runtime.casting.row(series, assistant.id)).toEqual(before);
    } finally {
      hob.close();
    }
  });

  it("新建助手补一行，归档助手删掉它那一行；别的助手的行都不动", async () => {
    const hob = makeHob();
    try {
      const series = getAvatarSeries("animals-pixel");
      const base = hob.runtime.store.assistants().find((entry) => !entry.primary)!;
      hob.runtime.store.saveAssistant(extra(base, "extra-new", "新搭档", 1));
      hob.runtime.store.saveAssistant(extra(base, "extra-old", "老搭档", 2));
      hob.runtime.casting.ensureForSeries(series, hob.runtime.store.assistants());
      expect(hob.runtime.casting.row(series, "extra-new")?.characterId).toBeTruthy();
      expect(hob.runtime.casting.row(series, "extra-old")?.characterId).toBeTruthy();
      const before = hob.runtime.casting.get("animals")!;
      await archiveAssistant(hob.runtime, "extra-new");
      expect(hob.runtime.casting.row(series, "extra-new")).toBeUndefined();
      expect(hob.runtime.casting.get("animals")!["extra-old"]).toEqual(before["extra-old"]!);
    } finally {
      hob.close();
    }
  });

  it("一个助手换了角色，别的都不变；两个助手选同一个角色也行", async () => {
    const hob = makeHob();
    try {
      const series = getAvatarSeries("animals-pixel");
      const base = hob.runtime.store.assistants().find((entry) => !entry.primary)!;
      hob.runtime.store.saveAssistant(extra(base, "extra-a", "咖啡机", 1));
      hob.runtime.store.saveAssistant(extra(base, "extra-b", "鱼缸", 2));
      hob.runtime.casting.ensureForSeries(series, hob.runtime.store.assistants());
      const before = hob.runtime.casting.get("animals")!;
      const target = before["extra-b"]!.characterId;
      expect((await updateAssistant(hob.runtime, "extra-a", { avatarPicks: { "animals-pixel": target } })).status).toBe(200);
      const after = hob.runtime.casting.get("animals")!;
      for (const [assistantId, row] of Object.entries(before)) {
        if (assistantId === "extra-a") continue;
        expect(after[assistantId]).toEqual(row);
      }
      expect(after["extra-a"]).toMatchObject({ characterId: target, picked: true });
      expect(after["extra-b"]).toMatchObject({ characterId: target });
    } finally {
      hob.close();
    }
  });

  it("在扁平里选了猫，切到黏土还是猫", async () => {
    const hob = makeHob();
    try {
      const flat = getAvatarSeries("animals-flat");
      const clay = getAvatarSeries("animals-clay");
      const assistant = hob.runtime.store.assistants().find((entry) => !entry.primary)!;
      expect((await updateAssistant(hob.runtime, assistant.id, { avatarPicks: { "animals-flat": "cat" } })).status).toBe(200);
      expect(hob.runtime.casting.row(clay, assistant.id)).toMatchObject({ characterId: "cat" });
      expect(displayPicks(clay, hob.runtime.store.assistants())[assistant.id]).toBe("cat");
    } finally {
      hob.close();
    }
  });

  it("删掉一套自己设计的系列：它的形象没有别的系列在用，选角结果一起删，不留孤儿", () => {
    const hob = makeHob();
    try {
      const id = "user-del001";
      const dir = join(hob.home, "avatars", id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "series.json"), JSON.stringify({ ...ANIMALS_PIXEL_SERIES, id, name: "要删的", cast: undefined, origin: { source: "user" }, design: { status: "ready", description: "", refs: [], createdAt: "" } }));
      hob.runtime.avatarSeries.refresh();
      const series = getAvatarSeries(id);
      hob.runtime.casting.ensureForSeries(series, hob.runtime.store.assistants());
      expect(hob.runtime.casting.get(id)).toBeTruthy();
      hob.runtime.avatarSeries.removeUser(id);
      expect(hob.runtime.casting.get(id)).toBeUndefined();
      expect(existsSync(join(hob.home, "avatars", "casts", id))).toBe(false);
    } finally {
      hob.close();
    }
  });
});
