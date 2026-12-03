// 记忆系统薄委托门面：
// 真正实现已收编至 server/src/memory/（types / http-utils / registry / providers/{off,local,lore,kioku}），
// 此处仅做薄委托导出，避免重复实现选型优先级、提供者分支或静态工具表。
import type { MemoryProvider } from "../../shared/types.ts";
import { isPlainHttpAllowedHost } from "./memory/http-utils.ts";
import {
  LORE_PLUGIN_VERSION,
  loreConnection,
  saveLoreConnection,
  testLoreConnection,
} from "./memory/providers/lore.ts";
import {
  createMemoryManager,
  MemoryManager,
  memoryRegistry,
  MemoryRegistry,
} from "./memory/registry.ts";

export {
  createMemoryManager,
  isPlainHttpAllowedHost,
  LORE_PLUGIN_VERSION,
  loreConnection,
  MemoryManager,
  memoryRegistry,
  MemoryRegistry,
  saveLoreConnection,
  testLoreConnection,
};

export type {
  MemoryBootPayload,
  MemoryExtensionSpec,
  MemoryProviderAdapter,
  MemoryProviderMeta,
  MemoryRouteContext,
  MemorySkillsCapability,
  MemoryToolInfo,
  MemoryToolKind,
  MemoryTurnContext,
} from "./memory/types.ts";

/** 薄委托至 MemoryRegistry.resolveProvider：保持单一事实源。 */
export function resolveMemoryProvider(
  explicit: MemoryProvider | undefined,
  loreConfigured: boolean,
  kiokuConfigured = false,
  kiokuDeployed = false,
): MemoryProvider {
  const registry = new MemoryRegistry(
    memoryRegistry.list().map((adapter) => ({
      ...adapter,
      isConfigured: () =>
        adapter.id === "lore"
          ? loreConfigured
          : adapter.id === "kioku"
            ? kiokuConfigured
            : adapter.isConfigured(""),
      isDeployed: () => (adapter.id === "kioku" ? kiokuDeployed : false),
    })),
  );
  return registry.resolveProvider(explicit, "");
}

export function isMemoryProvider(value: unknown): value is MemoryProvider {
  return memoryRegistry.isProvider(value);
}

/** 提示词里「记忆」一节的文案：直接委托注册表。 */
export function memoryPromptLines(provider: MemoryProvider, options?: { canWrite?: boolean }): string[] {
  return memoryRegistry.promptLines(provider, options);
}
