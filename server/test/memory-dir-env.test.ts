import { afterEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { memoryDir } from "../src/config.ts";
import { LocalMemoryAdapter } from "../src/memory/providers/local.ts";

describe("PI_MEMORY_DIR 外部传入", () => {
  const saved = process.env.PI_MEMORY_DIR;
  afterEach(() => {
    if (saved === undefined) delete process.env.PI_MEMORY_DIR;
    else process.env.PI_MEMORY_DIR = saved;
  });

  it("未设置时落到 HOB_HOME/system/memory", () => {
    delete process.env.PI_MEMORY_DIR;
    expect(memoryDir("/tmp/hob-home")).toBe(join("/tmp/hob-home", "system", "memory"));
  });

  it("已设置时尊重外部值（共享记忆根）", () => {
    process.env.PI_MEMORY_DIR = "/shared/memory";
    expect(memoryDir("/tmp/hob-home")).toBe("/shared/memory");
  });

  it("applyBootEnv 不覆写外部值，未设置时补默认", () => {
    const adapter = new LocalMemoryAdapter();
    const env1: NodeJS.ProcessEnv = { PI_MEMORY_DIR: "/shared/memory" };
    adapter.applyBootEnv("/tmp/hob-home", env1);
    expect(env1.PI_MEMORY_DIR).toBe("/shared/memory");
    delete process.env.PI_MEMORY_DIR;
    const env2: NodeJS.ProcessEnv = {};
    adapter.applyBootEnv("/tmp/hob-home", env2);
    expect(env2.PI_MEMORY_DIR).toBe(join("/tmp/hob-home", "system", "memory"));
  });
});
