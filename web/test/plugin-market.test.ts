import { describe, expect, it } from "vitest";
import type { CatalogAppItem, PluginCatalogView } from "../../shared/types.ts";
import { computeMarketGrid, filterMarket, remapPageAfterResize, type CatalogPluginItem, type MarketTypeFilter } from "../src/components/plugin-market.ts";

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

describe("computeMarketGrid and remapPageAfterResize", () => {
  it("computes columns and rows to fit available desktop and mobile viewport dimensions", () => {
    // 1440×900 typical stage: 920×500 -> 3 cols × 3 rows = 9
    expect(computeMarketGrid(920, 500, false)).toEqual({ cols: 3, rows: 3, pageSize: 9 });
    // 1280×720 typical stage: 920×320 -> 3 cols × 2 rows = 6
    expect(computeMarketGrid(920, 320, false)).toEqual({ cols: 3, rows: 2, pageSize: 6 });
    // Narrower desktop stage: 560×320 -> 2 cols × 2 rows = 4
    expect(computeMarketGrid(560, 320, false)).toEqual({ cols: 2, rows: 2, pageSize: 4 });
    // Mobile 390×844 typical stage: 362×436 -> 1 col × 3 rows = 3
    expect(computeMarketGrid(362, 436, true)).toEqual({ cols: 1, rows: 3, pageSize: 3 });
    // Very short viewport still yields at least 1 row
    expect(computeMarketGrid(920, 80, false)).toEqual({ cols: 3, rows: 1, pageSize: 3 });
  });

  it("stays on the page containing the previous page's first item when page size changes", () => {
    // Page 2 of 9-per-page starts at item index 9
    // Shrinking to 6-per-page: index 9 is in page 2 (indices 6..11)
    expect(remapPageAfterResize(2, 9, 6, 36)).toBe(2);
    // Page 3 of 9-per-page starts at item index 18
    // Shrinking to 6-per-page: index 18 is in page 4 (indices 18..23)
    expect(remapPageAfterResize(3, 9, 6, 36)).toBe(4);
    // Growing from page 4 of 6-per-page (index 18) back to 9-per-page -> page 3 (indices 18..26)
    expect(remapPageAfterResize(4, 6, 9, 36)).toBe(3);
    // Growing from page 2 of 9-per-page (index 9) to 12-per-page -> page 1 (indices 0..11)
    expect(remapPageAfterResize(2, 9, 12, 36)).toBe(1);
    // Page 1 always maps to page 1
    expect(remapPageAfterResize(1, 9, 3, 36)).toBe(1);
  });
});
