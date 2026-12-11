import type { CatalogAppItem, PluginCatalogView } from "../../../shared/types.ts";
import { hasProviderContribution, hobExtension, pluginPublisher, pluginSummaryText } from "./plugin-meta.ts";

export type CatalogPluginItem = PluginCatalogView["plugins"][number];
export type MarketTypeFilter = "all" | "plugins" | "apps";

export const CATEGORY_ORDER = [
  "providers",
  "communication",
  "productivity",
  "development",
  "data",
  "search",
  "design",
  "media",
  "finance",
  "home",
  "other",
];

export function pluginCategories(manifest: Record<string, unknown>, hasProviders?: boolean): string[] {
  const categories = hobExtension(manifest).categories;
  const list = Array.isArray(categories) ? categories.filter((value): value is string => typeof value === "string" && !!value) : [];
  if (hasProviderContribution(manifest, hasProviders) && !list.includes("providers")) {
    return ["providers", ...list];
  }
  return list;
}

export interface MarketFilterInput {
  plugins: CatalogPluginItem[];
  apps: CatalogAppItem[];
  sources: NonNullable<PluginCatalogView["sources"]>;
  query: string;
  typeFilter: MarketTypeFilter;
  category: string;
  sourceFilter: string;
  showInstalled: boolean;
  getPluginName: (manifest: Record<string, unknown>, id: string) => string;
  getPluginDescription: (manifest: Record<string, unknown>, id: string) => string;
  getCategoryName: (slug: string) => string;
}

export interface MarketFilterResult {
  categories: string[];
  shownPlugins: CatalogPluginItem[];
  shownApps: CatalogAppItem[];
  typeCounts: { all: number; plugins: number; apps: number };
  categoryCounts: Record<string, number>;
  sourceCounts: Record<string, number>;
}

/**
 * 计算市场筛选结果和各排按钮的数量。
 * 每一排按钮的数量都按其余筛选条件（搜索词、另外两排的选择）生效时的结果条数来算，
 * 保证点进去以后看到的卡片数和按钮上的数字一致。
 */
export function filterMarket(input: MarketFilterInput): MarketFilterResult {
  const { plugins, apps, sources, query, typeFilter, category, sourceFilter, showInstalled, getPluginName, getPluginDescription, getCategoryName } = input;
  const visiblePlugins = showInstalled ? plugins : plugins.filter((item) => !item.installed);
  const visibleApps = showInstalled ? apps : apps.filter((item) => item.installedAssistants.length === 0);
  const usable = plugins.filter((item) => !item.error);
  const categories = [...new Set(usable.flatMap((item) => pluginCategories(item.manifest, item.hasProviders)))].sort(
    (a, b) => (CATEGORY_ORDER.indexOf(a) + 1 || 99) - (CATEGORY_ORDER.indexOf(b) + 1 || 99),
  );
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);

  const matchesPluginQuery = (item: CatalogPluginItem) =>
    words.every((word) =>
      [
        item.id,
        getPluginName(item.manifest, item.id),
        pluginSummaryText(item.manifest, getPluginDescription(item.manifest, item.id)),
        pluginPublisher(item.manifest),
        ...pluginCategories(item.manifest, item.hasProviders).map(getCategoryName),
      ].some((value) => value.toLowerCase().includes(word)),
    );

  const matchesAppQuery = (item: CatalogAppItem) =>
    words.every((word) =>
      [item.id, item.manifest?.name ?? "", item.manifest?.description ?? "", item.sourceName ?? ""].some((value) =>
        value.toLowerCase().includes(word),
      ),
    );

  const queryPlugins = visiblePlugins.filter(matchesPluginQuery);
  const queryApps = visibleApps.filter(matchesAppQuery);

  const matchCategory = (item: CatalogPluginItem, cat: string) =>
    cat === "all" || pluginCategories(item.manifest, item.hasProviders).includes(cat);

  const matchSource = (src: string | undefined, filter: string) => filter === "all" || src === filter;

  const filterFor = (tFilter: MarketTypeFilter, cat: string, sFilter: string) => {
    const p = tFilter === "apps" ? [] : queryPlugins.filter((item) => matchSource(item.source, sFilter) && matchCategory(item, cat));
    // 应用没有插件分类：选中具体插件分类时，只显示该分类的插件，不再混入应用
    const a =
      tFilter === "plugins" || (tFilter === "all" && cat !== "all")
        ? []
        : queryApps.filter((item) => matchSource(item.source, sFilter));
    return { p, a };
  };

  const current = filterFor(typeFilter, category, sourceFilter);

  // 类型排：其余条件（query, category, sourceFilter）生效
  const typeAll = filterFor("all", category, sourceFilter);
  const typePlugins = filterFor("plugins", category, sourceFilter);
  const typeApps = filterFor("apps", category, sourceFilter);
  const typeCounts = {
    all: typeAll.p.length + typeAll.a.length,
    plugins: typePlugins.p.length,
    apps: typeApps.a.length,
  };

  // 分类排：其余条件（query, typeFilter, sourceFilter）生效
  const categoryCounts: Record<string, number> = {};
  const catAll = filterFor(typeFilter, "all", sourceFilter);
  categoryCounts.all = catAll.p.length + catAll.a.length;
  for (const slug of categories) {
    const res = filterFor(typeFilter, slug, sourceFilter);
    categoryCounts[slug] = res.p.length + res.a.length;
  }

  // 来源排：其余条件（query, typeFilter, category）生效
  const sourceCounts: Record<string, number> = {};
  const srcAll = filterFor(typeFilter, category, "all");
  sourceCounts.all = srcAll.p.length + srcAll.a.length;
  for (const src of sources) {
    const res = filterFor(typeFilter, category, src.id);
    sourceCounts[src.id] = res.p.length + res.a.length;
  }

  return {
    categories,
    shownPlugins: current.p,
    shownApps: current.a,
    typeCounts,
    categoryCounts,
    sourceCounts,
  };
}

/** 市场每页固定条数：2、3、4 列均可排满整行，手机端也用同一个数。 */
export const MARKET_PAGE_SIZE = 24;
