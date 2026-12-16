import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  BACKGROUND_MODEL_FEATURES,
  BACKGROUND_MODEL_LABELS,
  configuredBackgroundModels,
  mergeBackgroundModels,
  savedBackgroundModel,
} from "../../shared/background.ts";
import type { Assistant, BackgroundModelFeature, ModelInfo, ModelSettings } from "../../shared/types.ts";
import { backgroundModelPick, checkModelsPatch, type ModelCatalog } from "../src/models.ts";
import { SettingsStore, defaultSettings } from "../src/settings.ts";

function fakeInfo(ref: string, reasoning = false): ModelInfo {
  const slash = ref.indexOf("/");
  return {
    ref,
    provider: ref.slice(0, slash),
    id: ref.slice(slash + 1),
    name: ref,
    reasoning,
    thinkingLevels: reasoning ? ["off", "low", "medium", "high"] : ["off"],
    input: ["text"],
    contextWindow: 128_000,
    maxTokens: 8_192,
    cost: { input: 0, output: 0 },
  };
}

function fakeCatalog(refs: Array<string | { ref: string; reasoning?: boolean }>): ModelCatalog {
  const list = refs.map((item) => (typeof item === "string" ? fakeInfo(item) : fakeInfo(item.ref, item.reasoning)));
  return {
    get: async () => list,
    find: (ref: string) => list.find((item) => item.ref === ref),
  } as unknown as ModelCatalog;
}

function baseModels(overrides: Partial<ModelSettings> = {}): ModelSettings {
  return {
    roster: [
      { ref: "p/conv", note: "" },
      { ref: "p/work", note: "" },
      { ref: "p/cheap", note: "" },
      { ref: "p/assistant-conv", note: "" },
    ],
    conversation: { ref: "p/conv", thinking: "low" },
    work: { ref: "p/work", thinking: "high" },
    ...overrides,
  };
}

const assistantWithOverride = {
  id: "writer",
  name: "写作助手",
  duty: "写作",
  primary: false,
  models: { conversation: { ref: "p/assistant-conv", thinking: "medium" } },
} as Assistant;

describe("background model data & resolution", () => {
  it("每个后台功能在单独选了 / 没选 / 选的模型不可用三种情况下都解析正确", () => {
    const catalog = fakeCatalog([
      { ref: "p/conv", reasoning: true },
      { ref: "p/cheap", reasoning: true },
      { ref: "p/assistant-conv", reasoning: true },
    ]);

    for (const feature of BACKGROUND_MODEL_FEATURES) {
      // 1. 单独选了且可用 -> 用所选模型
      const warnSelected = vi.fn();
      const selected = backgroundModelPick(
        feature,
        baseModels({ background: { [feature]: { ref: "p/cheap", thinking: "low" } } }),
        catalog,
        { assistant: assistantWithOverride, warn: warnSelected },
      );
      expect(selected).toEqual({ ref: "p/cheap", thinking: "low" });
      expect(warnSelected).not.toHaveBeenCalled();

      // 2. 没选 -> 跟随对话模型（有助手覆盖用助手的，没有用全局的）
      const warnFollow = vi.fn();
      const followAssistant = backgroundModelPick(feature, baseModels(), catalog, {
        assistant: assistantWithOverride,
        thinking: "off",
        warn: warnFollow,
      });
      expect(followAssistant).toEqual({ ref: "p/assistant-conv", thinking: "off" });
      const followGlobal = backgroundModelPick(feature, baseModels(), catalog, {
        thinking: "off",
        warn: warnFollow,
      });
      expect(followGlobal).toEqual({ ref: "p/conv", thinking: "off" });
      expect(warnFollow).not.toHaveBeenCalled();

      // 3. 选的模型不可用 -> 退回对话模型，并记一条警告日志
      const warnUnavailable = vi.fn();
      const fallback = backgroundModelPick(
        feature,
        baseModels({
          roster: [...baseModels().roster, { ref: "gone/deleted", note: "" }],
          background: { [feature]: { ref: "gone/deleted", thinking: "off" } },
        }),
        catalog,
        { assistant: assistantWithOverride, thinking: "low", warn: warnUnavailable },
      );
      expect(fallback).toEqual({ ref: "p/assistant-conv", thinking: "low" });
      expect(warnUnavailable).toHaveBeenCalledOnce();
      expect(warnUnavailable.mock.calls[0]?.[0]).toContain(BACKGROUND_MODEL_LABELS[feature]);
      expect(warnUnavailable.mock.calls[0]?.[0]).toContain("gone/deleted");
    }
  });

  it("旧设置文件（只有 conversation/work/suggest）读进来后保留推荐提问模型，其余功能跟随对话模型", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-bg-models-legacy-"));
    try {
      const base = defaultSettings("Asia/Shanghai");
      mkdirSync(join(home, "system"), { recursive: true });
      writeFileSync(
        join(home, "system", "settings.json"),
        JSON.stringify({
          revision: 4,
          settings: {
            general: base.general,
            models: {
              roster: [
                { ref: "p/conv", note: "" },
                { ref: "p/work", note: "" },
                { ref: "p/cheap", note: "" },
              ],
              conversation: { ref: "p/conv", thinking: "low" },
              work: { ref: "p/work", thinking: "high" },
              suggest: { ref: "p/cheap", thinking: "off" },
            },
          },
        }),
      );
      const store = new SettingsStore(home);
      expect(store.settings.models.suggest).toEqual({ ref: "p/cheap", thinking: "off" });
      expect(store.settings.models.background).toEqual({ followUp: { ref: "p/cheap", thinking: "off" } });
      expect(savedBackgroundModel(store.settings.models, "followUp")).toEqual({ ref: "p/cheap", thinking: "off" });
      expect(savedBackgroundModel(store.settings.models, "homeSuggestions")).toBeUndefined();

      const catalog = fakeCatalog(["p/conv", "p/work", "p/cheap"]);
      expect(backgroundModelPick("followUp", store.settings.models, catalog, { thinking: "off" })).toEqual({
        ref: "p/cheap",
        thinking: "off",
      });
      expect(backgroundModelPick("homeSuggestions", store.settings.models, catalog, { thinking: "off" })).toEqual({
        ref: "p/conv",
        thinking: "off",
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("SettingsStore.patch 支持逐项增改清 background、与旧 suggest 同步，且移除名单模型时自动清空对应项", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-bg-models-patch-"));
    try {
      const store = new SettingsStore(home);
      const saved1 = store.patch(store.get().revision, {
        models: {
          roster: [
            { ref: "p/conv", note: "" },
            { ref: "p/cheap", note: "" },
            { ref: "p/fast", note: "" },
          ],
          conversation: { ref: "p/conv", thinking: "off" },
          work: { ref: "p/conv", thinking: "off" },
          background: {
            followUp: { ref: "p/cheap", thinking: "off" },
            compaction: { ref: "p/fast", thinking: "off" },
          },
        },
      })!;
      expect(saved1.settings.models.background).toEqual({
        followUp: { ref: "p/cheap", thinking: "off" },
        compaction: { ref: "p/fast", thinking: "off" },
      });
      expect(saved1.settings.models.suggest).toEqual({ ref: "p/cheap", thinking: "off" });

      // 局部补丁只改 topicName，不冲掉已有的 followUp 和 compaction
      const saved2 = store.patch(saved1.revision, {
        models: { background: { topicName: { ref: "p/fast", thinking: "off" } } },
      })!;
      expect(saved2.settings.models.background).toEqual({
        followUp: { ref: "p/cheap", thinking: "off" },
        topicName: { ref: "p/fast", thinking: "off" },
        compaction: { ref: "p/fast", thinking: "off" },
      });

      // 清空 followUp 时，background.followUp 和 suggest 同步清空
      const saved3 = store.patch(saved2.revision, {
        models: { background: { followUp: { ref: "", thinking: "off" } } },
      })!;
      expect(saved3.settings.models.suggest).toBeUndefined();
      expect(saved3.settings.models.background).toEqual({
        topicName: { ref: "p/fast", thinking: "off" },
        compaction: { ref: "p/fast", thinking: "off" },
      });

      // 通过旧字段 suggest 设置再清空，同样生效
      const saved4 = store.patch(saved3.revision, {
        models: { suggest: { ref: "p/cheap", thinking: "off" } },
      })!;
      expect(saved4.settings.models.background?.followUp).toEqual({ ref: "p/cheap", thinking: "off" });
      const saved5 = store.patch(saved4.revision, {
        models: { suggest: { ref: "", thinking: "off" } },
      })!;
      expect(saved5.settings.models.background?.followUp).toBeUndefined();
      expect(saved5.settings.models.suggest).toBeUndefined();

      // 从名单移走 p/fast 后，指向它的后台功能自动清回跟随对话模型
      const saved6 = store.patch(saved5.revision, {
        models: {
          roster: [
            { ref: "p/conv", note: "" },
            { ref: "p/cheap", note: "" },
          ],
        },
      })!;
      expect(saved6.settings.models.background).toBeUndefined();

      // 非法键名报错
      expect(() =>
        store.patch(saved6.revision, {
          models: { background: { unknownFeature: { ref: "p/cheap", thinking: "off" } } as Partial<Record<BackgroundModelFeature, { ref: string; thinking: "off" }>> },
        }),
      ).toThrow(/后台功能模型不支持字段 unknownFeature/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("checkModelsPatch 校验 background 的键名、名单与可用性", async () => {
    const current = baseModels();
    const catalog = fakeCatalog(["p/conv", "p/work"]); // p/cheap 不可用
    await expect(
      checkModelsPatch(
        { models: { background: { feed: { ref: "p/conv", thinking: "off" } } } },
        current,
        catalog,
      ),
    ).resolves.toBeUndefined();

    await expect(
      checkModelsPatch(
        { models: { background: { feed: { ref: "p/not-in-roster", thinking: "off" } } } },
        current,
        catalog,
      ),
    ).rejects.toThrow(/动态生成模型 p\/not-in-roster 不在模型列表中/);

    await expect(
      checkModelsPatch(
        { models: { background: { feed: { ref: "p/cheap", thinking: "off" } } } },
        current,
        catalog,
      ),
    ).rejects.toThrow(/动态生成模型 p\/cheap 当前不可用/);

    await expect(
      checkModelsPatch(
        { models: { background: { bogus: { ref: "p/conv", thinking: "off" } } as never } },
        current,
        catalog,
      ),
    ).rejects.toThrow(/后台功能模型不支持字段 bogus/);
  });

  it("shared helpers 正确合并与提取后台模型配置", () => {
    const merged = mergeBackgroundModels(
      { suggest: { ref: "p/cheap", thinking: "off" } },
      { background: { cardRepair: { ref: "p/conv", thinking: "off" } } },
    );
    expect(merged).toEqual({
      followUp: { ref: "p/cheap", thinking: "off" },
      cardRepair: { ref: "p/conv", thinking: "off" },
    });
    expect(configuredBackgroundModels({ background: merged })).toEqual(merged);
  });
});
