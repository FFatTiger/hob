import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PKG_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist") continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) out.push(...walkFiles(full));
    else if (/\.(?:ts|tsx|js|mjs|cjs|css)$/.test(entry)) out.push(full);
  }
  return out.sort();
}

/** Extract static and dynamic module specifiers from TS/JS/CSS source files. */
function extractSpecifiers(file: string, content: string): string[] {
  const specifiers: string[] = [];
  if (file.endsWith(".css")) {
    for (const m of content.matchAll(/@import\s+(?:url\()?["']([^"']+)["']\)?/g)) {
      specifiers.push(m[1]!);
    }
    return specifiers;
  }
  const patterns = [
    /^[ \t]*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gm,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) {
    for (const m of content.matchAll(re)) specifiers.push(m[1]!);
  }
  return specifiers;
}

describe("package import boundaries", () => {
  it("never imports anything outside packages/simple-intelligent-ui", () => {
    const files = walkFiles(PKG_ROOT);
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const relFile = relative(PKG_ROOT, file);
      const specifiers = extractSpecifiers(file, readFileSync(file, "utf8"));
      for (const spec of specifiers) {
        if (spec.startsWith(".")) {
          const target = resolve(dirname(file), spec);
          const relTarget = relative(PKG_ROOT, target);
          expect(
            relTarget.startsWith("..") || relTarget === "..",
            `${relFile} imports "${spec}" which escapes the package root`,
          ).toBe(false);
          continue;
        }
        // Allowed non-relative imports per directory
        if (relFile.startsWith("src/react/")) {
          expect(
            spec === "react" || spec === "react-dom",
            `${relFile} has unexpected external import "${spec}"`,
          ).toBe(true);
        } else if (relFile.startsWith("src/")) {
          throw new Error(`Core/prompt file ${relFile} must have zero external dependencies, found "${spec}"`);
        } else if (relFile === "vitest.config.ts") {
          expect(spec, `${relFile} unexpected import`).toBe("vitest/config");
        } else if (relFile.startsWith("demo/")) {
          const allowed =
            spec === "react" ||
            spec === "react-dom" ||
            spec === "react-dom/client" ||
            spec === "vite" ||
            spec === "@vitejs/plugin-react" ||
            (relFile === "demo/vite.config.ts" && spec.startsWith("node:"));
          expect(allowed, `${relFile} has disallowed external import "${spec}"`).toBe(true);
        } else if (relFile.startsWith("test/")) {
          const allowed =
            spec === "vitest" ||
            spec === "react" ||
            spec === "react-dom" ||
            spec === "react-dom/server" ||
            spec.startsWith("node:");
          expect(allowed, `${relFile} has disallowed external import "${spec}"`).toBe(true);
        }
      }
    }
  });
});
