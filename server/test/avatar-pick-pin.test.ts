import { describe, expect, it } from "vitest";
import { getAvatarSeries, resolveSeriesPicks } from "../../shared/avatar-series.ts";
import { updateAssistant } from "../src/actions.ts";
import { makeHob } from "./helpers.ts";

describe("在一套里给一个助手换角色", () => {
  it("别的助手自动分到的角色不跟着变：选了别人正在用的角色，两人同一个角色", async () => {
    const hob = makeHob();
    try {
      const { store } = hob.runtime;
      const base = store.assistants().find((a) => !a.primary)!;
      for (const [n, name] of ["咖啡机", "鱼缸", "打印机"].entries()) {
        store.saveAssistant({ ...base, id: `extra-${n}`, name, duty: name, createdAt: `2026-01-0${n + 1}T00:00:00.000Z`, avatarPicks: undefined });
      }
      const series = getAvatarSeries("animals-pixel");
      const before = resolveSeriesPicks(series, store.assistants());
      const [a, b] = ["extra-0", "extra-1"];
      const result = await updateAssistant(hob.runtime, a, { avatarPicks: { "animals-pixel": before[b]! } });
      expect(result.status).toBe(200);
      const after = resolveSeriesPicks(series, store.assistants());
      for (const other of store.assistants()) if (other.id !== a) expect(after[other.id]).toBe(before[other.id]);
      expect(after[a]).toBe(before[b]);
      // 火苗系列不固定（火苗按道具来）
      expect(store.assistant(b)!.avatarPicks?.flame).toBeUndefined();
    } finally {
      hob.close();
    }
  });
});
