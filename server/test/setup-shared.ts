import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, vi } from "vitest";

const ENGINE_MANAGED_ENV = new Set([
  "NODE_ENV",
  "HOB_LOCAL_PI_DIR",
  "PI_CODING_AGENT_DIR",
  "PI_MEMORY_DIR",
  "PI_MEMORY_BACKEND",
  "PI_MEMORY_RECALL_INJECT",
  "PI_MEMORY_WATCH",
  "PI_MEMORY_IMPORT_LEGACY",
  "PI_MEMORY_AUTO_CAPTURE",
  "PI_MEMORY_AUTO_DREAM",
  "PI_MEMORY_EPISODE_TTL_DAYS",
  "PI_MEMORY_EPISODE_AUTO_CLEANUP",
  "PI_MEMORY_LONG_TERM_EXPIRY",
  "PI_MEMORY_EMBEDDING_BASE_URL",
  "PI_MEMORY_EMBEDDING_MODEL",
  "PI_MEMORY_EMBEDDING_API_KEY",
  "PI_MEMORY_EMBEDDING_TIMEOUT_MS",
  "PI_MEMORY_CAPTURE_EXTRACTOR_BASE_URL",
  "PI_MEMORY_CAPTURE_EXTRACTOR_MODEL",
  "PI_MEMORY_CAPTURE_EXTRACTOR_API_KEY_ENV",
  "PI_MEMORY_CAPTURE_EXTRACTOR_TIMEOUT_MS",
  "MEM0_API_KEY",
  "MEM0_ORG_ID",
  "MEM0_PROJECT_ID",
  "MEM0_OSS_BASE_URL",
  "MEM0_OSS_API_KEY",
  "HOB_LOCAL_LORE_HOME",
  "LORE_HOME",
  "HOB_LOCAL_KIOKU_CONFIG_DIR",
]);

const FORBIDDEN_PATTERNS: { label: string; re: RegExp }[] = [
  { label: "vi.mock / vi.doMock", re: /\bvi\.(?:do)?mock\b/ },
  { label: "vi.stubEnv", re: /\bvi\.stubEnv\b/ },
  { label: "vi.stubGlobal", re: /\bvi\.stubGlobal\b/ },
  { label: "vi.resetModules", re: /\bvi\.resetModules\b/ },
  { label: "vi.useFakeTimers", re: /\bvi\.useFakeTimers\b/ },
  {
    label: "process.env mutation",
    re: /process\.env(?:\.[A-Z0-9_]+|\[[^\]]+\])\s*=|delete\s+process\.env|Object\.assign\s*\(\s*process\.env/,
  },
];

const GUARD_KEY = Symbol.for("hob.sharedTestGuard");
if (!(vi as unknown as Record<symbol, boolean>)[GUARD_KEY]) {
  (vi as unknown as Record<symbol, boolean>)[GUARD_KEY] = true;
  for (const method of ["mock", "doMock", "stubEnv", "stubGlobal", "resetModules", "useFakeTimers"] as const) {
    try {
      Object.defineProperty(vi, method, {
        configurable: true,
        writable: true,
        value: () => {
          throw new Error(
            `server-shared (isolate: false) does not allow vi.${method}(). Move this file to ISOLATED_SERVER_TESTS in vitest.config.ts.`,
          );
        },
      });
    } catch {
      // Ignore if Vitest marks a helper non-configurable; beforeAll source check still catches it.
    }
  }
}

const checkedFiles = new Set<string>();
let envSnapshot: Map<string, string | undefined> | undefined;

beforeAll(() => {
  const filePath = expect.getState().testPath;
  if (filePath && !checkedFiles.has(filePath)) {
    checkedFiles.add(filePath);
    const source = readFileSync(filePath, "utf8");
    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.re.test(source)) {
        throw new Error(
          `server-shared (isolate: false) forbids ${rule.label} in ${filePath}. Move this file to ISOLATED_SERVER_TESTS in vitest.config.ts.`,
        );
      }
    }
  }
  envSnapshot = new Map(
    Object.entries(process.env).filter(([key]) => !ENGINE_MANAGED_ENV.has(key)),
  );
});

afterAll(() => {
  if (!envSnapshot) return;
  const changed: string[] = [];
  const current = new Map(
    Object.entries(process.env).filter(([key]) => !ENGINE_MANAGED_ENV.has(key)),
  );
  for (const [key, prev] of envSnapshot) {
    if (current.get(key) !== prev) changed.push(key);
  }
  for (const [key] of current) {
    if (!envSnapshot.has(key)) changed.push(key);
  }
  if (changed.length > 0) {
    throw new Error(
      `server-shared (isolate: false) detected process.env mutation (${changed.join(", ")}) in ${expect.getState().testPath}. Move this file to ISOLATED_SERVER_TESTS in vitest.config.ts.`,
    );
  }
});
