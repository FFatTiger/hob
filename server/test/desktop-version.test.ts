import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { REQUIRED_DESKTOP_VERSION } from "../../shared/desktop-version.ts";
import { needsDesktopUpdate } from "../src/desktop-version.ts";

const desktopPackage = JSON.parse(
  readFileSync(new URL("../../desktop/desktopd/package.json", import.meta.url), "utf8"),
) as { version?: unknown };

describe("云桌面版本", () => {
  it("共享的需要版本与 desktopd package.json 同步", () => {
    expect(desktopPackage.version).toBe(REQUIRED_DESKTOP_VERSION);
  });

  it("低版本、缺失版本和无法解析的版本需要更新", () => {
    expect(needsDesktopUpdate("1.29.9")).toBe(true);
    expect(needsDesktopUpdate(undefined)).toBe(true);
    expect(needsDesktopUpdate("legacy")).toBe(true);
    expect(needsDesktopUpdate("1.30.0-test")).toBe(true);
  });

  it("当前版本或更高版本不需要更新", () => {
    expect(needsDesktopUpdate("1.30.0")).toBe(false);
    expect(needsDesktopUpdate("1.31.0")).toBe(false);
  });
});
