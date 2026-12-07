import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseAppManifest } from "../src/app-manifest.ts";
import { appTools } from "../src/apps-tools.ts";
import { assistantAppDataDir } from "../src/config.ts";
import { makeHob } from "./helpers.ts";

describe("app.json manifest validation & HOB_APP_DATA", () => {
  it("accepts a valid manifest with config and icon", () => {
    const dir = mkdtempSync(join(tmpdir(), "hob-manifest-"));
    try {
      writeFileSync(join(dir, "icon.svg"), "<svg/>");
      const manifest = parseAppManifest(
        {
          id: "habit-tracker",
          version: "1.2.0",
          name: "习惯打卡",
          description: "记录每天要做的事",
          icon: "icon.svg",
          run: "node server.mjs",
          setup: "npm ci --omit=dev",
          web: true,
          autostart: true,
          config: {
            API_TOKEN: { type: "string", title: "令牌", required: true, sensitive: true },
            PORT_TITLE: { type: "string", default: "打卡" },
          },
          minHobVersion: "1.24.0",
          license: "MIT",
          homepage: "https://example.com/habit-tracker",
        },
        dir,
      );
      expect(manifest.id).toBe("habit-tracker");
      expect(manifest.version).toBe("1.2.0");
      expect(manifest.config?.API_TOKEN?.sensitive).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects missing required fields, bad id, unknown fields, and path traversal clearly", () => {
    expect(() => parseAppManifest({ id: "Bad_Id" })).toThrow(/id/);
    expect(() => parseAppManifest({ id: "-bad", version: "1.0.0", name: "a", description: "b", web: true, autostart: true, license: "MIT" })).toThrow(/id/);
    expect(() => parseAppManifest({ id: "good-id", version: "not-semver", name: "a", description: "b", web: true, autostart: true, license: "MIT" })).toThrow(/version/);
    expect(() => parseAppManifest({ id: "good-id", version: "1.0.0", name: "", description: "b", web: true, autostart: true, license: "MIT" })).toThrow(/name/);
    expect(() => parseAppManifest({ id: "good-id", version: "1.0.0", name: "a", description: "", web: true, autostart: true, license: "MIT" })).toThrow(/description/);
    expect(() => parseAppManifest({ id: "good-id", version: "1.0.0", name: "a", description: "b", web: false, autostart: true, license: "MIT" })).toThrow(/run/);
    expect(() => parseAppManifest({ id: "good-id", version: "1.0.0", name: "a", description: "b", web: true, autostart: true, license: "MIT", icon: "../secret.png" })).toThrow(/icon/);
    expect(() => parseAppManifest({ id: "good-id", version: "1.0.0", name: "a", description: "b", web: true, autostart: true, license: "MIT", extra: 1 })).toThrow(/extra/);

    const dir = mkdtempSync(join(tmpdir(), "hob-manifest-dir-"));
    const outside = mkdtempSync(join(tmpdir(), "hob-manifest-out-"));
    try {
      writeFileSync(join(outside, "leak.png"), "png");
      symlinkSync(join(outside, "leak.png"), join(dir, "icon.png"));
      expect(() =>
        parseAppManifest(
          { id: "good-id", version: "1.0.0", name: "a", description: "b", web: true, autostart: true, license: "MIT", run: "node a.js", icon: "icon.png" },
          dir,
        ),
      ).toThrow(/符号链接|越出/);
      expect(() =>
        parseAppManifest(
          { id: "good-id", version: "1.0.0", name: "a", description: "b", web: true, autostart: true, license: "MIT" },
          dir,
        ),
      ).toThrow(/index\.html/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("injects HOB_APP_DATA for assistant-created apps and keeps data dir after delete_app", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const appDir = join(hob.home, "assistants", "hob", "work", "my-probe");
      mkdirSync(appDir, { recursive: true });
      writeFileSync(
        join(appDir, "server.mjs"),
        `import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:http";
const dataDir = process.env.HOB_APP_DATA;
writeFileSync(join(dataDir, "probe.txt"), dataDir, "utf8");
createServer((_req, res) => res.end("ok")).listen(Number(process.env.PORT), "127.0.0.1");
`,
      );
      const tools = appTools(hob.runtime, "hob", undefined, join(hob.home, "assistants", "hob", "work"));
      const start = tools.find((t) => t.name === "start_app")!;
      const del = tools.find((t) => t.name === "delete_app")!;
      const res = await start.execute("call-1", {
        name: "My Probe",
        summary: "writes HOB_APP_DATA",
        dir: "my-probe",
        command: "node server.mjs",
        web: true,
      });
      expect(res.isError).not.toBe(true);
      const expectedData = assistantAppDataDir(hob.home, "hob", "my-probe");
      expect(existsSync(expectedData)).toBe(true);
      expect(readFileSync(join(expectedData, "probe.txt"), "utf8")).toBe(expectedData);

      await del.execute("call-2", { app: "my-probe" });
      expect(existsSync(join(expectedData, "probe.txt"))).toBe(true);
    } finally {
      hob.close();
    }
  });
});
