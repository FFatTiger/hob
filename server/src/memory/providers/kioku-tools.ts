// 将 Kioku 无状态 MCP 工具包装为 Hob ToolDefinition[]（经 pi.ts customTools 注入）。
// 双重权限防线：canResolveCredentials=false 隐藏 kioku_list_credentials，canWrite=false 隐藏写工具；
// 提供静态 schema 兜底，确保 openSession() 同步可用，同时后台刷新 MCP tools/list 缓存。
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  KIOKU_CREDENTIAL_TOOL_NAMES,
  KIOKU_MCP_TOOLS_COLD_TIMEOUT_MS,
  KIOKU_WRITE_TOOL_NAMES,
  type KiokuMcpToolSpec,
  type KiokuPermissions,
  type KiokuService,
} from "./kioku-client.ts";

const TOOL_LABELS: Record<string, string> = {
  kioku_boot: "读取记忆",
  kioku_search: "搜索记忆",
  kioku_get: "读取记忆",
  kioku_history: "查看记忆历史",
  kioku_browse: "浏览记忆",
  kioku_create: "保存记忆",
  kioku_update: "更新记忆",
  kioku_delete: "删除记忆",
  kioku_list_credentials: "查看凭据列表",
};

const TagList = Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 16 });
const BootMode = Type.Union([Type.Literal("full"), Type.Literal("index"), Type.Literal("off")]);

const PatchSchema = Type.Object({
  kind: Type.Union([
    Type.Literal("replace"),
    Type.Literal("insert_under_heading"),
    Type.Literal("append"),
  ]),
  old_text: Type.Optional(Type.String()),
  new_text: Type.Optional(Type.String()),
  heading: Type.Optional(Type.String({ maxLength: 200 })),
  text: Type.Optional(Type.String()),
});

/** 与 Kioku server/src/mcp/server.ts 对齐的静态兜底工具清单（保证 openSession 同步可用）。 */
export const STATIC_KIOKU_TOOLS: readonly KiokuMcpToolSpec[] = [
  {
    name: "kioku_boot",
    description: "加载当前终端透镜下的常驻长期记忆与近期会话摘要。",
    inputSchema: Type.Object({
      project: Type.Optional(Type.String({ maxLength: 128 })),
      device_key: Type.Optional(Type.String({ maxLength: 128 })),
      env: Type.Optional(Type.String({ maxLength: 64 })),
      realm: Type.Optional(Type.String({ maxLength: 64 })),
      runtime: Type.Optional(Type.String({ maxLength: 64 })),
    }) as unknown as Record<string, unknown>,
  },
  {
    name: "kioku_search",
    description: "按语义与关键词混合检索 Kioku 长期记忆，返回候选短 ID、标题与线索。",
    inputSchema: Type.Object({
      query: Type.String({ minLength: 1, maxLength: 2000 }),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 30 })),
      env: Type.Optional(Type.String({ maxLength: 64 })),
      realm: Type.Optional(Type.String({ maxLength: 64 })),
      project: Type.Optional(Type.String({ maxLength: 64 })),
      runtime: Type.Optional(Type.String({ maxLength: 64 })),
    }) as unknown as Record<string, unknown>,
  },
  {
    name: "kioku_get",
    description: "按短 ID 读取单条 Kioku 记忆详情，支持大纲视图或按章节读取。",
    inputSchema: Type.Object({
      id: Type.String({ minLength: 1, maxLength: 200 }),
      view: Type.Optional(Type.Union([Type.Literal("full"), Type.Literal("outline")])),
      section: Type.Optional(Type.String({ maxLength: 200 })),
    }) as unknown as Record<string, unknown>,
  },
  {
    name: "kioku_history",
    description: "查看单条 Kioku 记忆的版本变更记录或指定历史版本快照。",
    inputSchema: Type.Object({
      id: Type.String({ minLength: 1, maxLength: 200 }),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
      version: Type.Optional(Type.Integer({ minimum: 1 })),
    }) as unknown as Record<string, unknown>,
  },
  {
    name: "kioku_browse",
    description: "按主题、项目、环境、场域或常驻状态浏览 Kioku 记忆目录。",
    inputSchema: Type.Object({
      group_by: Type.Optional(
        Type.Union([
          Type.Literal("topic"),
          Type.Literal("project"),
          Type.Literal("env"),
          Type.Literal("realm"),
          Type.Literal("runtime"),
        ]),
      ),
      kind: Type.Optional(Type.Union([Type.Literal("entry"), Type.Literal("episode")])),
      topic: Type.Optional(Type.String({ maxLength: 64 })),
      project: Type.Optional(Type.String({ maxLength: 64 })),
      env: Type.Optional(Type.String({ maxLength: 64 })),
      realm: Type.Optional(Type.String({ maxLength: 64 })),
      runtime: Type.Optional(Type.String({ maxLength: 64 })),
      pinned_only: Type.Optional(Type.Boolean()),
      query: Type.Optional(Type.String({ maxLength: 200 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
    }) as unknown as Record<string, unknown>,
  },
  {
    name: "kioku_create",
    description: "在 Kioku 中新建一条长期记忆。",
    inputSchema: Type.Object({
      title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
      summary: Type.Optional(Type.String({ maxLength: 400 })),
      content: Type.String({ minLength: 1, maxLength: 100_000 }),
      change_summary: Type.Optional(Type.String({ maxLength: 200 })),
      topics: Type.Optional(TagList),
      envs: Type.Optional(TagList),
      realms: Type.Optional(TagList),
      projects: Type.Optional(TagList),
      runtimes: Type.Optional(TagList),
      boot_mode: Type.Optional(BootMode),
      is_pinned: Type.Optional(Type.Boolean()),
      disclosure: Type.Optional(Type.String({ maxLength: 400 })),
      valid_to: Type.Optional(Type.String()),
    }) as unknown as Record<string, unknown>,
  },
  {
    name: "kioku_update",
    description: "更新 Kioku 中已有记忆的正文、补丁或标签，支持乐观锁版本号。",
    inputSchema: Type.Object({
      id: Type.String({ minLength: 1, maxLength: 200 }),
      expected_version: Type.Optional(Type.Integer({ minimum: 1 })),
      title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
      summary: Type.Optional(Type.Union([Type.String({ maxLength: 400 }), Type.Null()])),
      content: Type.Optional(Type.String({ minLength: 1, maxLength: 100_000 })),
      patch: Type.Optional(PatchSchema),
      change_summary: Type.Optional(Type.String({ maxLength: 200 })),
      verified: Type.Optional(Type.Boolean()),
      topics: Type.Optional(TagList),
      envs: Type.Optional(TagList),
      realms: Type.Optional(TagList),
      projects: Type.Optional(TagList),
      runtimes: Type.Optional(TagList),
      boot_mode: Type.Optional(BootMode),
      is_pinned: Type.Optional(Type.Boolean()),
      disclosure: Type.Optional(Type.Union([Type.String({ maxLength: 400 }), Type.Null()])),
      valid_to: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    }) as unknown as Record<string, unknown>,
  },
  {
    name: "kioku_delete",
    description: "删除 Kioku 中已失效或不再成立的记忆。",
    inputSchema: Type.Object({
      id: Type.String({ minLength: 1, maxLength: 200 }),
      expected_version: Type.Optional(Type.Integer({ minimum: 1 })),
      change_summary: Type.Optional(Type.String({ maxLength: 200 })),
    }) as unknown as Record<string, unknown>,
  },
  {
    name: "kioku_list_credentials",
    description: "列出当前 Kioku API Key 作用域内可引用的凭据元数据（不含明文值）。",
    inputSchema: Type.Object({}) as unknown as Record<string, unknown>,
  },
];

function isPermittedTool(name: string, perms: KiokuPermissions): boolean {
  if (KIOKU_CREDENTIAL_TOOL_NAMES.has(name) && !perms.canResolveCredentials) return false;
  if (KIOKU_WRITE_TOOL_NAMES.has(name) && !perms.canWrite) return false;
  return true;
}

export function normalizeObjectSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "$schema") continue;
    if (key === "required" && !Array.isArray(value)) continue;
    cleaned[key] = value;
  }
  const hasValidProperties =
    cleaned.properties !== null &&
    typeof cleaned.properties === "object" &&
    !Array.isArray(cleaned.properties);
  if (cleaned.type === "object" && hasValidProperties) {
    return cleaned;
  }
  return {
    ...cleaned,
    type: "object",
    properties: hasValidProperties ? cleaned.properties : {},
  };
}

function specsToTools(
  kioku: KiokuService,
  specs: readonly KiokuMcpToolSpec[],
  perms: KiokuPermissions,
): ToolDefinition<any, any>[] {
  return specs
    .filter((spec) => spec.name.startsWith("kioku_") && isPermittedTool(spec.name, perms))
    .map((spec) => ({
      name: spec.name,
      label: TOOL_LABELS[spec.name] ?? "Kioku 记忆",
      description: spec.description,
      parameters: normalizeObjectSchema(spec.inputSchema) as any,
      execute: async (_toolCallId, params, signal) => {
        const args = params && typeof params === "object" && !Array.isArray(params)
          ? (params as Record<string, unknown>)
          : {};
        const result = await kioku.callMcpTool(spec.name, args, signal);
        return {
          content: [{ type: "text" as const, text: result.text || (result.isError ? "调用失败" : "完成") }],
          details: undefined,
          ...(result.isError ? { isError: true } : {}),
        };
      },
    }));
}

/**
 * 同步构造 Kioku ToolDefinition[]：使用已缓存的 MCP 工具列表，缺失时回退静态兜底；
 * 不在同步路径偷偷触发后台漂移拉取，避免冷启动首轮与重开会话工具声明不一致击穿 Prompt Cache。
 */
export function buildKiokuTools(
  kioku: KiokuService,
  options: { permissions?: KiokuPermissions; warmup?: boolean } = {},
): ToolDefinition<any, any>[] {
  const perms = options.permissions ?? kioku.permissions();
  const cached = kioku.cachedMcpTools();
  if (!cached && options.warmup === true) {
    void kioku.listMcpTools().catch(() => undefined);
  }
  const specs = cached?.length ? cached : STATIC_KIOKU_TOOLS;
  return specsToTools(kioku, specs, perms);
}

/**
 * 异步构造 Kioku ToolDefinition[]（供 getCustomTools 使用）：
 * 冷启动带短超时单飞拉取一次 MCP tools/list，确保同一连接从首轮到重开工具声明源一致不漂移；
 * 仅当远端不可达或未返回工具时回退静态兜底。
 */
export async function resolveKiokuTools(
  kioku: KiokuService,
  options: { permissions?: KiokuPermissions; timeoutMs?: number } = {},
): Promise<ToolDefinition<any, any>[]> {
  const perms = options.permissions ?? kioku.permissions();
  let specs = kioku.cachedMcpTools();
  if (!specs) {
    specs = await kioku
      .listMcpTools({ timeoutMs: options.timeoutMs ?? KIOKU_MCP_TOOLS_COLD_TIMEOUT_MS })
      .catch(() => undefined);
  }
  return specsToTools(kioku, specs?.length ? specs : STATIC_KIOKU_TOOLS, perms);
}
