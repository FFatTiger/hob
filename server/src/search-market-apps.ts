// 只读搜索市场应用及 app.json 所需配置清单（绝不含配置值与敏感默认值）。
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { newerPluginVersion } from "../../shared/plugin-version.ts";
import type { AppConfigFieldView } from "../../shared/types.ts";
import { publicFieldView } from "./app-env.ts";
import { currentHobVersion } from "./app-manifest.ts";
import { OFFICIAL_SOURCE, type SourceAppEntry } from "./plugin-sources.ts";
import type { HobRuntime } from "./runtime.ts";

function formatRange(field: AppConfigFieldView): string | undefined {
  if (field.min !== undefined && field.max !== undefined) return `${field.min}–${field.max}`;
  if (field.min !== undefined) return `>= ${field.min}`;
  if (field.max !== undefined) return `<= ${field.max}`;
  return undefined;
}

function formatConfigLines(entry: SourceAppEntry): string[] {
  const rawConfig = entry.manifest?.config;
  if (!rawConfig || !Object.keys(rawConfig).length) return ["配置项：无需配置"];
  const entries = Object.entries(rawConfig).map(([key, field]) => [key, publicFieldView(field)] as const);
  const sorted = [
    ...entries.filter(([, f]) => f.required),
    ...entries.filter(([, f]) => !f.required),
  ];
  const lines = ["配置项："];
  for (const [key, field] of sorted) {
    const title = field.title?.trim() || key;
    const typeLabel = `${field.type}${field.multiple ? "[]" : ""}`;
    const parts = [
      typeLabel,
      field.required ? "必填" : "可选",
    ];
    if (field.sensitive) parts.push("敏感（安装卡加密填写）");
    if (Array.isArray(field.options) && field.options.length) {
      parts.push(`可选值：${field.options.map(String).join("/")}`);
    }
    const range = formatRange(field);
    if (range) parts.push(`范围 ${range}`);
    if (!field.sensitive && field.default !== undefined) {
      const def = Array.isArray(field.default) ? field.default.map(String).join(", ") : String(field.default);
      parts.push(`默认 ${def}`);
    }
    const desc = field.description?.trim() ? ` — ${field.description.trim()}` : "";
    lines.push(`- ${title}（${key}）：${parts.join(" · ")}${desc}`);
  }
  return lines;
}

export function searchMarketAppsTool(runtime: HobRuntime, assistantId: string): ToolDefinition<any, any> {
  return {
    name: "search_market_apps",
    label: "搜索市场应用",
    description: "在插件市场中只读搜索可安装的应用（带网页或后台服务），返回应用 id、来源、说明、兼容性、当前助手安装状态以及 app.json 声明的配置项清单（不含任何已存值或密钥）。query 填关键词（多个词用空格隔开），不填列出全部市场应用。",
    parameters: Type.Object({
      query: Type.Optional(Type.String({ description: "搜索关键词（按应用 id、名称、说明或来源匹配，多个词用空格隔开），不填列出全部市场应用" })),
      source: Type.Optional(Type.String({ description: "可选，只看指定市场来源 id（如 official）" })),
    }),
    execute: async (_callId: string, params: { query?: unknown; source?: unknown }) => {
      const sourcesApi = runtime.plugins.store.sources;
      await sourcesApi.open();
      const allSources = sourcesApi.list();
      const sourceMap = new Map(allSources.map((s) => [s.id, s]));

      const filterSource = typeof params.source === "string" && params.source.trim() ? params.source.trim() : undefined;
      if (filterSource && !sourceMap.has(filterSource)) {
        const available = allSources.map((s) => `${s.name}（${s.id}）`).join("、") || "无";
        return {
          content: [{ type: "text" as const, text: `未找到市场来源「${filterSource}」。可用来源：${available}。` }],
          details: undefined,
        };
      }

      const relevantSources = filterSource ? [sourceMap.get(filterSource)!] : allSources;
      const failures = relevantSources
        .filter((s) => s.error)
        .map((s) => `来源「${s.name}」（${s.id}）${s.updatedAt ? "未更新" : "读取失败"}：${s.error}`);

      const catalog = sourcesApi
        .appCatalog()
        .filter((entry) => !filterSource || entry.source === filterSource);

      const installed = runtime.apps.list(assistantId);
      const assistant = runtime.store.assistant(assistantId);
      const canExec = assistant?.abilities?.exec !== false;
      const hobVersion = currentHobVersion();

      const formatEntry = (entry: SourceAppEntry): string => {
        const m = entry.manifest;
        const name = m?.name?.trim() || entry.id;
        const kind = m?.web ? "带网页" : "后台运行";
        const srcMeta = sourceMap.get(entry.source);
        const sourceUrl = srcMeta?.url ?? "";
        const sourceLine = entry.source === OFFICIAL_SOURCE
          ? `来源：官方源（${OFFICIAL_SOURCE}）`
          : `来源：第三方源「${entry.sourceName}」（${entry.source}${sourceUrl ? `，${sourceUrl}` : ""}）`;

        const lines: string[] = [
          `${name}（${entry.id}）· v${entry.version || "?"} · ${kind}`,
          sourceLine,
        ];
        if (m?.description) lines.push(`说明：${m.description}`);
        if (m?.minHobVersion && newerPluginVersion(m.minHobVersion, hobVersion)) {
          lines.push(`兼容性：不可安装（需要 Hob ${m.minHobVersion}+，当前 ${hobVersion}）`);
        }

        if (entry.error) {
          lines.push(`状态：不可安装（清单异常：${entry.error}）`);
        } else {
          const sameSourceRec = installed.find(
            (rec) => rec.source?.appId === entry.id && rec.source?.sourceId === entry.source,
          );
          if (sameSourceRec?.source) {
            const hasUpdate = Boolean(entry.version && newerPluginVersion(entry.version, sameSourceRec.source.version));
            lines.push(
              `状态：当前助手已安装（应用 id：${sameSourceRec.id}，已装 v${sameSourceRec.source.version}${hasUpdate ? `，可更新至 v${entry.version}` : ""}）`,
            );
          } else {
            const conflictRec = installed.find((rec) => rec.id === entry.id || rec.source?.appId === entry.id);
            if (conflictRec) {
              lines.push(`状态：当前助手已存在同名应用（${conflictRec.id}），不能重复安装`);
            } else {
              lines.push("状态：未安装");
            }
          }
          lines.push(...formatConfigLines(entry));
        }

        return lines.join("\n");
      };

      const rawQuery = typeof params.query === "string" ? params.query.trim() : "";
      const words = rawQuery.toLowerCase().split(/[\s,，、]+/).filter(Boolean);

      const rows = catalog.map((entry) => {
        const haystack = [
          entry.id,
          entry.manifest?.name ?? "",
          entry.manifest?.description ?? "",
          entry.sourceName ?? "",
          entry.source,
        ];
        const matches = !words.length || haystack.some((field) => {
          const low = field.toLowerCase();
          return words.some((w) => low.includes(w));
        });
        return { matches, text: formatEntry(entry) };
      });

      const sections: string[] = [];
      if (failures.length) sections.push(failures.join("\n"));

      if (!catalog.length) {
        sections.push(filterSource ? `市场来源「${filterSource}」当前暂无可用应用。` : "当前市场源暂无可用应用。");
      } else {
        const matched = rows.filter((r) => r.matches);
        if (rawQuery && !matched.length) {
          if (rows.length <= 20) {
            sections.push(`没有匹配「${rawQuery}」的市场应用。当前共有 ${rows.length} 个市场应用：\n\n${rows.map((r) => r.text).join("\n\n")}`);
          } else {
            sections.push(`没有匹配「${rawQuery}」的市场应用（市场共有 ${rows.length} 个应用，可换个关键词重试，或不填 query 浏览）。`);
          }
        } else {
          sections.push(matched.map((r) => r.text).join("\n\n"));
        }
      }

      if (!canExec) {
        sections.push("当前助手未开启执行命令权限，无法发起安装，请引导用户在「插件 → 市场」手动安装。");
      }

      return { content: [{ type: "text" as const, text: sections.filter(Boolean).join("\n\n") }], details: undefined };
    },
  } as unknown as ToolDefinition<any, any>;
}
