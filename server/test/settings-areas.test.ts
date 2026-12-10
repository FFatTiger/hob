import { describe, expect, it } from "vitest";
import { SECTION_GROUPS } from "../../web/src/settings-nav.ts";
import { defaultSettings } from "../src/settings.ts";
import { SETTINGS_AREAS, UI_ONLY_ACTIONS, getSettingsArea } from "../src/settings-areas.ts";

describe("设置登记表（settings-areas）", () => {
  it("设置页的所有导航块都已登记", () => {
    const navIds = SECTION_GROUPS.flatMap((group) => group.items);
    const registeredIds = SETTINGS_AREAS.map((area) => area.id);
    for (const id of navIds) {
      expect(getSettingsArea(id), `设置页导航块 ${id} 未在 settings-areas.ts 登记`).toBeDefined();
    }
    expect(new Set(registeredIds).size).toBe(registeredIds.length);
    expect(registeredIds.sort()).toEqual([...navIds].sort());
  });

  it("Settings 顶层键全部归属到登记表里", () => {
    const sample = { ...defaultSettings("UTC"), knowledge: { embedding: { source: "off" as const } }, skills: { disabled: [] }, usage: { prices: {} } };
    const settingsKeys = Object.keys(sample);
    const covered = new Set(SETTINGS_AREAS.flatMap((area) => area.settingsKeys ?? []));
    for (const key of settingsKeys) {
      expect(covered.has(key as never), `Settings.${key} 未在 settings-areas.ts 登记`).toBe(true);
    }
  });

  it("只在界面上做的事都登记在 UI_ONLY_ACTIONS 且对应到存在的设置块", () => {
    const ids = UI_ONLY_ACTIONS.map((item) => item.id);
    expect(ids).toEqual(expect.arrayContaining(["password", "backupRestore", "storageCleanup", "migrateHome", "removeProvider"]));
    for (const item of UI_ONLY_ACTIONS) {
      expect(getSettingsArea(item.area)).toBeDefined();
      expect(item.where.length).toBeGreaterThan(0);
    }
  });
});
