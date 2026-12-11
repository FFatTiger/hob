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
  const { plugins, apps, sources, query, typeFilter, category, sourceFilter, getPluginName, getPluginDescription, getCategoryName } = input;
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

  const queryPlugins = plugins.filter(matchesPluginQuery);
  const queryApps = apps.filter(matchesAppQuery);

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

export interface MarketGridMetrics {
  cols: number;
  rows: number;
  pageSize: number;
}

export const DESKTOP_CARD_MIN_WIDTH = 260;
export const DESKTOP_CARD_HEIGHT = 148;
export const DESKTOP_GRID_GAP = 10;
export const MOBILE_CARD_HEIGHT = 134;
export const MOBILE_GRID_GAP = 8;

/** 按可用宽高计算市场网格的列数、行数和每页条数，让一页卡片正好放进首屏。 */
export function computeMarketGrid(width: number, height: number, narrow: boolean): MarketGridMetrics {
  const gap = narrow ? MOBILE_GRID_GAP : DESKTOP_GRID_GAP;
  const cardHeight = narrow ? MOBILE_CARD_HEIGHT : DESKTOP_CARD_HEIGHT;
  const cols = narrow ? 1 : Math.max(1, Math.floor((Math.max(0, width) + gap) / (DESKTOP_CARD_MIN_WIDTH + gap)));
  const rows = Math.max(1, Math.floor((Math.max(0, height) + gap) / (cardHeight + gap)));
  return { cols, rows, pageSize: cols * rows };
}

/** 窗口变化导致每页条数改变时，留在包含原来第一张卡片的那一页（1-indexed）。 */
export function remapPageAfterResize(
  currentPage: number,
  oldPageSize: number,
  newPageSize: number,
  totalItems: number,
): number {
  if (totalItems <= 0 || newPageSize <= 0) return 1;
  const safeOldSize = Math.max(1, oldPageSize);
  const firstIndex = Math.max(0, (Math.max(1, currentPage) - 1) * safeOldSize);
  const clampedFirst = Math.min(firstIndex, totalItems - 1);
  const totalPages = Math.max(1, Math.ceil(totalItems / newPageSize));
  return Math.min(totalPages, Math.floor(clampedFirst / newPageSize) + 1);
}
