// 关闭记忆（off）适配器：空实现。
import type { MemoryProviderAdapter } from "../types.ts";

export class OffMemoryAdapter implements MemoryProviderAdapter {
  readonly id = "off" as const;
  readonly meta = {};

  isConfigured(): boolean {
    return true;
  }

  promptLines(): string[] {
    return [];
  }

  allowedToolPatterns(): string[] {
    return [];
  }

  classifyTool() {
    return undefined;
  }
}

export function createOffMemoryAdapter(): OffMemoryAdapter {
  return new OffMemoryAdapter();
}
