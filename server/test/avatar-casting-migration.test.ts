import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ANIMALS_PIXEL_SERIES, registeredAvatarSeries, type PixelAvatarSeries } from "../../shared/avatar-series.ts";
import { AvatarCastingStore, migrateAvatarPicks } from "../src/avatar-casting.ts";
import type { Assistant } from "../../shared/types.ts";
import { makeHob } from "./helpers.ts";

/** 两只像素动物组成的小系列（过得了校验），拿来当「自己设计的系列」。 */
function smallPixelSeries(id: string, name: string): PixelAvatarSeries {
  const pick = (characterId: string) => ANIMALS_PIXEL_SERIES.characters.find((c) => c.id === characterId)!;
  return { id, name, kind: "pixel", size: ANIMALS_PIXEL_SERIES.size, ink: ANIMALS_PIXEL_SERIES.ink, hob: "lion", supportsProps: false, colorSlots: ANIMALS_PIXEL_SERIES.colorSlots, characters: [pick("lion"), pick("cat")] };
}

function extra(base: Assistant, id: string, picks: Record<string, string>, day: number): Assistant {
  return { ...base, id, name: `助手${day}`, duty: `职责${day}`, avatarPicks: picks, createdAt: `2026-01-0${day}T00:00:00.000Z` };
}

describe("把 avatarPicks 迁进选角结果", () => {
  it("同一个形象几种画风的手选合进一份，按扁平 → 黏土 → 像素 → 手绘取第一个；自己设计的进自己的形象；孤儿键丢掉；迁之前有备份", () => {
    const hob = makeHob();
    try {
      const { store, avatarSeries } = hob.runtime;
      // 先造一套自己设计的系列，让登记表认得它
      mkdirSync(join(hob.home, "avatars", "user-mig001"), { recursive: true });
      writeFileSync(join(hob.home, "avatars", "user-mig001", "series.json"), JSON.stringify({ ...smallPixelSeries("user-mig001", "小怪兽"), origin: { source: "user" }, design: { status: "ready", description: "", refs: [], createdAt: "" } }));
      avatarSeries.refresh();
      const base = store.assistants().find((assistant) => !assistant.primary)!;
      store.saveAssistant({ ...extra(base, "extra-0", { "animals-clay": "cat", "animals-flat": "dog", "user-deleted": "fox" }, 1) });
      store.saveAssistant({ ...extra(base, "extra-1", { "animals-pixel": "fox", "user-mig001": "cat" }, 2) });
      store.saveAssistant({ ...extra(base, "extra-2", { "animals-anime": "owl", "whale-girl": "writing" }, 3) });

      // 清掉启动时 seed 的那一份和迁移标记，按旧数据的现场重来
      rmSync(join(hob.home, "avatars", "casts"), { recursive: true, force: true });
      rmSync(join(hob.home, "system", "avatar-casting-migrated.json"), { force: true });
      const casting = new AvatarCastingStore(hob.home);
      casting.load();
      const result = migrateAvatarPicks(hob.home, store.assistants(), registeredAvatarSeries(), casting);
      expect(result.status).toBe("migrated");
      expect(result.moved).toBe(5);
      expect(result.dropped).toBe(1);
      expect(result.backupDir).toBeTruthy();
      const backups = readdirSync(hob.home).filter((name) => name.startsWith("backup-v1-casting-"));
      expect(backups).toHaveLength(1);
      expect(existsSync(join(hob.home, backups[0]!, "user-mig001", "series.json"))).toBe(true);

      const animals = casting.get("animals")!;
      expect(animals["extra-0"]).toMatchObject({ characterId: "dog", picked: true });
      expect(animals["extra-1"]).toMatchObject({ characterId: "fox", picked: true });
      expect(animals["extra-2"]).toMatchObject({ characterId: "owl", picked: true });
      expect(casting.get("user-mig001")!["extra-1"]).toMatchObject({ characterId: "cat", picked: true });
      // 同一角色的形象照样迁（第 4 步以前手选和生成的那张都靠它）；孤儿键不建形象
      expect(casting.get("whale-girl")!["extra-2"]).toMatchObject({ characterId: "writing", picked: true });
      expect(casting.get("user-deleted")).toBeUndefined();
      expect(casting.get("flame")).toBeUndefined();

      // 第二次启动不再迁
      const again = migrateAvatarPicks(hob.home, store.assistants(), registeredAvatarSeries(), casting);
      expect(again).toMatchObject({ status: "skipped", moved: 0, dropped: 0 });
      expect(casting.get("animals")!["extra-0"]).toMatchObject({ characterId: "dog" });
    } finally {
      hob.close();
    }
  });
});
