import { describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, setPassword } from "../src/config.ts";

describe("config.json", () => {
  it("只给自己读写：首次创建和改密码后都是 0600", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-config-"));
    try {
      const config = loadConfig(home, { HOB_PASSWORD: "first-pass" });
      const mode = () => statSync(join(home, "system", "config.json")).mode & 0o777;
      expect(mode()).toBe(0o600);
      setPassword(home, config, "secret-pass");
      expect(mode()).toBe(0o600);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("数据目录只给自己：已有的 0755 目录启动时也收紧成 0700", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-config-"));
    try {
      chmodSync(home, 0o755);
      loadConfig(home, { HOB_PASSWORD: "first-pass" });
      expect(statSync(home).mode & 0o777).toBe(0o700);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("缺少密码时给出可以直接复制的启动命令", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-config-"));
    try {
      expect(() => loadConfig(home, {})).toThrow(/HOB_PASSWORD='.*' hob/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("旧配置里有已移除的未知字段时照常加载，下次写回时不再保留", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-config-"));
    try {
      const initial = loadConfig(home, { HOB_PASSWORD: "first-pass" });
      const file = join(home, "system", "config.json");
      const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      raw.removedLegacyOption = 30;
      writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);

      const loaded = loadConfig(home, {});
      expect(loaded.port).toBe(initial.port);
      expect("removedLegacyOption" in (loaded as unknown as Record<string, unknown>)).toBe(false);

      setPassword(home, loaded, "second-pass");
      const saved = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      expect("removedLegacyOption" in saved).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
