import { describe, expect, it } from "vitest";
import type { CatalogAppItem, PluginCatalogView } from "../../shared/types.ts";
import { MARKET_PAGE_SIZE, filterMarket, type CatalogPluginItem, type MarketTypeFilter } from "../src/components/plugin-market.ts";

const sources: NonNullable<PluginCatalogView["sources"]> = [
  { id: "official", name: "Hob 官方", url: "https://github.com/FFatTiger/hob-plugins", official: true },
  { id: "team", name: "团队仓库", url: "https://github.com/example/team-plugins" },
];

const plugins: CatalogPluginItem[] = [
  {
    id: "github",
    version: "1.2.0",
    source: "official",
    sourceName: "Hob 官方",
    installed: true,
    manifest: { name: "GitHub", description: "管理代码仓库与拉取请求", extensions: { "com.hob.plugins": { publisher: "GitHub", categories: ["development"] } } },
  },
  {
    id: "gmail",
    version: "1.0.0",
    source: "official",
    sourceName: "Hob 官方",
    installed: false,
    manifest: { name: "Gmail", description: "查找和管理邮件", extensions: { "com.hob.plugins": { publisher: "Google", categories: ["communication"] } } },
  },
  {
    id: "linear",
    version: "1.0.0",
    source: "team",
    sourceName: "团队仓库",
    installed: false,
    manifest: { name: "Linear", description: "跟踪研发任务与问题", extensions: { "com.hob.plugins": { publisher: "Linear", categories: ["development", "productivity"] } } },
  },
  {
    id: "copilot",
    version: "1.0.1",
    source: "official",
    sourceName: "Hob 官方",
    installed: false,
    hasProviders: true,
    manifest: { name: "Copilot", description: "接入模型供应商", extensions: { "com.hob.plugins": { publisher: "Community", categories: ["development"] } } },
  },
  {
    id: "vault",
    version: "1.0.0",
    source: "builtin",
    sourceName: "Hob 自带",
    installed: true,
    manifest: { name: "密码库", description: "保存网站账号与密码", extensions: { "com.hob.plugins": { publisher: "Hob", categories: ["productivity"] } } },
  },
];

const apps: CatalogAppItem[] = [
  {
    id: "focus-timer",
    version: "1.0.0",
    source: "official",
    sourceName: "Hob 官方",
    official: true,
    installedAssistants: [],
    manifest: { id: "focus-timer", version: "1.0.0", name: "番茄钟", description: "专注计时与每日任务统计", web: true, autostart: true, license: "MIT" },
  },
  {
    id: "team-board",
    version: "1.1.0",
    source: "team",
    sourceName: "团队仓库",
    official: false,
    installedAssistants: [],
    manifest: { id: "team-board", version: "1.1.0", name: "研发看板", description: "汇总团队每日构建与代码状态", web: true, autostart: false, license: "MIT" },
  },
];

const runFilter = (opts: { query?: string; typeFilter?: MarketTypeFilter; category?: string; sourceFilter?: string } = {}) =>
  filterMarket({
    plugins,
    apps,
    sources,
    query: opts.query ?? "",
    typeFilter: opts.typeFilter ?? "all",
    category: opts.category ?? "all",
    sourceFilter: opts.sourceFilter ?? "all",
    getPluginName: (m, id) => String(m.displayName ?? m.name ?? id),
    getPluginDescription: (m) => String(m.description ?? ""),
    getCategoryName: (slug) => slug,
  });

describe("filterMarket counts", () => {
  it("computes counts matching displayed items for every combination of query, type, category, and source", () => {
    const queries = ["", "代码", "团队", "不存在的关键词"];
    const types: MarketTypeFilter[] = ["all", "plugins", "apps"];
    const base = runFilter();
    const catChoices = ["all", ...base.categories];
    const srcChoices = ["all", ...sources.map((s) => s.id)];

    for (const query of queries) {
      for (const typeFilter of types) {
        for (const category of catChoices) {
          for (const sourceFilter of srcChoices) {
            const state = runFilter({ query, typeFilter, category, sourceFilter });

            // Clicking any type tab yields exactly typeCounts[t]
            for (const nextType of types) {
              const next = runFilter({ query, typeFilter: nextType, category, sourceFilter });
              expect(next.shownPlugins.length + next.shownApps.length).toBe(state.typeCounts[nextType]);
            }

            // Clicking any category chip yields exactly categoryCounts[c]
            for (const nextCat of catChoices) {
              const next = runFilter({ query, typeFilter, category: nextCat, sourceFilter });
              expect(next.shownPlugins.length + next.shownApps.length).toBe(state.categoryCounts[nextCat]);
            }

            // Clicking any source chip yields exactly sourceCounts[s]
            for (const nextSrc of srcChoices) {
              const next = runFilter({ query, typeFilter, category, sourceFilter: nextSrc });
              expect(next.shownPlugins.length + next.shownApps.length).toBe(state.sourceCounts[nextSrc]);
            }
          }
        }
      }
    }
  });

  it("reports zero counts for categories with no matches under the active search and source", () => {
    const res = runFilter({ query: "邮件", sourceFilter: "official" });
    expect(res.typeCounts).toEqual({ all: 1, plugins: 1, apps: 0 });
    expect(res.categoryCounts.communication).toBe(1);
    expect(res.categoryCounts.development).toBe(0);
    expect(res.categoryCounts.providers).toBe(0);
    expect(res.sourceCounts.official).toBe(1);
    expect(res.sourceCounts.team).toBe(0);
  });

  it("adds providers category automatically and sorts by CATEGORY_ORDER", () => {
    const res = runFilter();
    expect(res.categories).toEqual(["providers", "communication", "productivity", "development"]);
  });
});

describe("MARKET_PAGE_SIZE", () => {
  it("uses a fixed page size divisible by 2, 3, and 4 columns", () => {
    expect(MARKET_PAGE_SIZE).toBe(24);
    expect(MARKET_PAGE_SIZE % 2).toBe(0);
    expect(MARKET_PAGE_SIZE % 3).toBe(0);
    expect(MARKET_PAGE_SIZE % 4).toBe(0);
  });
});
