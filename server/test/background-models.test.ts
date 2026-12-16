import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  BACKGROUND_MODEL_CATEGORIES,
  BACKGROUND_MODEL_FALLBACK,
  BACKGROUND_MODEL_LABELS,
  configuredBackgroundModels,
  mergeBackgroundModels,
  savedBackgroundModel,
} from "../../shared/background.ts";
import type { Assistant, BackgroundModelCategory, ModelInfo, ModelSettings } from "../../shared/types.ts";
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
      { ref: "p/assistant-work", note: "" },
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
  models: {
    conversation: { ref: "p/assistant-conv", thinking: "medium" },
    work: { ref: "p/assistant-work", thinking: "high" },
  },
} as Assistant;

describe("background model data & resolution", () => {
  it("每个后台分类在单独选了 / 没选 / 选的模型不可用三种情况下都解析正确", () => {
    const catalog = fakeCatalog([
      { ref: "p/conv", reasoning: true },
      { ref: "p/work", reasoning: true },
      { ref: "p/cheap", reasoning: true },
      { ref: "p/assistant-conv", reasoning: true },
      { ref: "p/assistant-work", reasoning: true },
    ]);

    for (const category of BACKGROUND_MODEL_CATEGORIES) {
      const isWorkFallback = BACKGROUND_MODEL_FALLBACK[category] === "work";

      // 1. 单独选了且可用 -> 用所选模型
      const warnSelected = vi.fn();
      const selected = backgroundModelPick(
        category,
        baseModels({ background: { [category]: { ref: "p/cheap", thinking: "medium" } } }),
        catalog,
        { assistant: assistantWithOverride, warn: warnSelected },
      );
      expect(selected).toEqual({ ref: "p/cheap", thinking: "medium" });
      expect(warnSelected).not.toHaveBeenCalled();

      // 2. 没选 -> assist/upkeep 跟随对话模型，feed 跟随任务执行模型
      const warnFollow = vi.fn();
      const followAssistant = backgroundModelPick(category, baseModels(), catalog, {
        assistant: assistantWithOverride,
        warn: warnFollow,
      });
      expect(followAssistant).toEqual(
        isWorkFallback
          ? { ref: "p/assistant-work", thinking: "high" }
          : { ref: "p/assistant-conv", thinking: "medium" },
      );
      const followGlobal = backgroundModelPick(category, baseModels(), catalog, {
        warn: warnFollow,
      });
      expect(followGlobal).toEqual(
        isWorkFallback
          ? { ref: "p/work", thinking: "high" }
          : { ref: "p/conv", thinking: "low" },
      );
      expect(warnFollow).not.toHaveBeenCalled();

      // 3. 选的模型不可用 -> 退回该分类默认模型，并记一条警告日志
      const warnUnavailable = vi.fn();
      const fallback = backgroundModelPick(
        category,
        baseModels({
          roster: [...baseModels().roster, { ref: "gone/deleted", note: "" }],
          background: { [category]: { ref: "gone/deleted", thinking: "off" } },
        }),
        catalog,
        { assistant: assistantWithOverride, warn: warnUnavailable },
      );
      expect(fallback).toEqual(
        isWorkFallback
          ? { ref: "p/assistant-work", thinking: "high" }
          : { ref: "p/assistant-conv", thinking: "medium" },
      );
      expect(warnUnavailable).toHaveBeenCalledOnce();
      expect(warnUnavailable.mock.calls[0]?.[0]).toContain(BACKGROUND_MODEL_LABELS[category]);
      expect(warnUnavailable.mock.calls[0]?.[0]).toContain("gone/deleted");
      expect(warnUnavailable.mock.calls[0]?.[0]).toContain(isWorkFallback ? "任务执行模型" : "对话模型");
    }
  });

  it("maxThinking 将动态判断的思考档收至不超过 low，同时保留更低的档位", () => {
    const catalog = fakeCatalog([
      { ref: "p/work", reasoning: true },
      { ref: "p/cheap", reasoning: true },
      { ref: "p/plain", reasoning: false },
    ]);
    const models = baseModels({
      roster: [...baseModels().roster, { ref: "p/plain", note: "" }],
    });

    // 未单独选 feed -> 跟随 work（high），判断收至 low
    expect(backgroundModelPick("feed", models, catalog, { maxThinking: "low" })).toEqual({
      ref: "p/work",
      thinking: "low",
    });

    // 单独选 feed 且思考为 medium -> 判断收至 low
    expect(
      backgroundModelPick("feed", { ...models, background: { feed: { ref: "p/cheap", thinking: "medium" } } }, catalog, {
        maxThinking: "low",
      }),
    ).toEqual({ ref: "p/cheap", thinking: "low" });

    // 单独选 feed 且思考为 off -> 保持 off，不抬高到 low
    expect(
      backgroundModelPick("feed", { ...models, background: { feed: { ref: "p/cheap", thinking: "off" } } }, catalog, {
        maxThinking: "low",
      }),
    ).toEqual({ ref: "p/cheap", thinking: "off" });

    // 非推理模型 -> 落到 off
    expect(
      backgroundModelPick("feed", { ...models, background: { feed: { ref: "p/plain", thinking: "high" } } }, catalog, {
        maxThinking: "low",
      }),
    ).toEqual({ ref: "p/plain", thinking: "off" });
  });

  it("旧设置文件（只有 conversation/work/suggest）读进来后 suggest 并入 assist，其余分类走各自默认", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-bg-models-legacy-"));
    try {
      const base = defaultSettings("Asia/Shanghai");
      mkdirSync(join(home, "system"), { recursive: true });
      writeFileSync(
        join(home, "system", "settings.json"),
        JSON.stringify({
          revision: 3,
          settings: {
            ...base,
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
      expect(store.settings.models.background).toEqual({ assist: { ref: "p/cheap", thinking: "off" } });
      expect(savedBackgroundModel(store.settings.models, "assist")).toEqual({ ref: "p/cheap", thinking: "off" });
      expect(savedBackgroundModel(store.settings.models, "feed")).toBeUndefined();
      expect(savedBackgroundModel(store.settings.models, "upkeep")).toBeUndefined();

      const catalog = fakeCatalog([
        { ref: "p/conv", reasoning: true },
        { ref: "p/work", reasoning: true },
        { ref: "p/cheap", reasoning: false },
      ]);
      expect(backgroundModelPick("assist", store.settings.models, catalog, { thinking: "off" })).toEqual({
        ref: "p/cheap",
        thinking: "off",
      });
      expect(backgroundModelPick("feed", store.settings.models, catalog)).toEqual({
        ref: "p/work",
        thinking: "high",
      });
      expect(backgroundModelPick("upkeep", store.settings.models, catalog, { thinking: "off" })).toEqual({
        ref: "p/conv",
        thinking: "off",
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("SettingsStore.patch 支持局部更新、清空与 suggest 双向同步", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-bg-models-patch-"));
    try {
      const store = new SettingsStore(home);
      const saved1 = store.patch(store.get().revision, {
        models: {
          roster: [
            { ref: "p/conv", note: "" },
            { ref: "p/work", note: "" },
            { ref: "p/cheap", note: "" },
            { ref: "p/fast", note: "" },
          ],
          conversation: { ref: "p/conv", thinking: "off" },
          work: { ref: "p/work", thinking: "medium" },
          background: {
            assist: { ref: "p/cheap", thinking: "off" },
            upkeep: { ref: "p/fast", thinking: "off" },
          },
        },
      })!;
      expect(saved1.settings.models.background).toEqual({
        assist: { ref: "p/cheap", thinking: "off" },
        upkeep: { ref: "p/fast", thinking: "off" },
      });
      expect(saved1.settings.models.suggest).toEqual({ ref: "p/cheap", thinking: "off" });

      // 局部补丁只改 feed，不冲掉已有的 assist 和 upkeep
      const saved2 = store.patch(saved1.revision, {
        models: { background: { feed: { ref: "p/fast", thinking: "low" } } },
      })!;
      expect(saved2.settings.models.background).toEqual({
        assist: { ref: "p/cheap", thinking: "off" },
        feed: { ref: "p/fast", thinking: "low" },
        upkeep: { ref: "p/fast", thinking: "off" },
      });

      // 清空 assist 时，background.assist 和 suggest 同步清空
      const saved3 = store.patch(saved2.revision, {
        models: { background: { assist: { ref: "", thinking: "off" } } },
      })!;
      expect(saved3.settings.models.suggest).toBeUndefined();
      expect(saved3.settings.models.background).toEqual({
        feed: { ref: "p/fast", thinking: "low" },
        upkeep: { ref: "p/fast", thinking: "off" },
      });

      // 通过旧字段 suggest 设置再清空，同样同步到 background.assist
      const saved4 = store.patch(saved3.revision, {
        models: { suggest: { ref: "p/cheap", thinking: "off" } },
      })!;
      expect(saved4.settings.models.background?.assist).toEqual({ ref: "p/cheap", thinking: "off" });
      const saved5 = store.patch(saved4.revision, {
        models: { suggest: { ref: "", thinking: "off" } },
      })!;
      expect(saved5.settings.models.background?.assist).toBeUndefined();
      expect(saved5.settings.models.suggest).toBeUndefined();

      // 从名单移走 p/fast 后，指向它的后台分类自动清回默认跟随
      const saved6 = store.patch(saved5.revision, {
        models: {
          roster: [
            { ref: "p/conv", note: "" },
            { ref: "p/work", note: "" },
            { ref: "p/cheap", note: "" },
          ],
        },
      })!;
      expect(saved6.settings.models.background).toBeUndefined();

      // 非法键名报错（含已废弃的细粒度键名）
      expect(() =>
        store.patch(saved6.revision, {
          models: { background: { followUp: { ref: "p/cheap", thinking: "off" } } as Partial<Record<BackgroundModelCategory, { ref: string; thinking: "off" }>> },
        }),
      ).toThrow(/后台功能模型不支持字段 followUp/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("checkModelsPatch 校验 background 的分类键名、名单与可用性", async () => {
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
    ).rejects.toThrow(/动态模型 p\/not-in-roster 不在模型列表中/);

    await expect(
      checkModelsPatch(
        { models: { background: { feed: { ref: "p/cheap", thinking: "off" } } } },
        current,
        catalog,
      ),
    ).rejects.toThrow(/动态模型 p\/cheap 当前不可用/);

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
      { background: { upkeep: { ref: "p/conv", thinking: "off" } } },
    );
    expect(merged).toEqual({
      assist: { ref: "p/cheap", thinking: "off" },
      upkeep: { ref: "p/conv", thinking: "off" },
    });
    expect(configuredBackgroundModels({ background: merged })).toEqual(merged);
  });
});
