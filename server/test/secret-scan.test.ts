import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  FORBIDDEN_EXT_RE,
  FORBIDDEN_FILES,
  SECRET_PATTERNS,
  scanPersonalInfoInFiles,
  scanSecretsInFiles,
} from "../src/secret-scan.ts";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hob-secret-scan-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function findHobPluginsValidate(): string | undefined {
  const candidates = [
    resolve(import.meta.dirname, "../../../../../hob-plugins/.worktrees/lane-366/scripts/validate-apps.mjs"),
    resolve(import.meta.dirname, "../../../../../hob-plugins/scripts/validate-apps.mjs"),
    resolve(import.meta.dirname, "../../../../hob-plugins/.worktrees/lane-366/scripts/validate-apps.mjs"),
    resolve(import.meta.dirname, "../../../../hob-plugins/scripts/validate-apps.mjs"),
    resolve(import.meta.dirname, "../../../hob-plugins/.worktrees/lane-366/scripts/validate-apps.mjs"),
    resolve(import.meta.dirname, "../../../hob-plugins/scripts/validate-apps.mjs"),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

describe("secret-scan rules and scanners", () => {
  it("blocks every secret pattern with filename and line number, and blocks forbidden credential files", () => {
    const dir = tempDir();
    const cases: { filename: string; line: number; content: string; expectedKind: string }[] = [
      { filename: "pk.txt", line: 2, content: "ok\n-----BEGIN RSA PRIVATE KEY-----\n", expectedKind: "private key" },
      { filename: "openai.js", line: 1, content: `const k = "sk-${"a".repeat(24)}";`, expectedKind: "sk-* API key" },
      { filename: "anthropic.js", line: 1, content: `const k = "sk-ant-${"b".repeat(24)}";`, expectedKind: "sk-* API key" },
      { filename: "gh.js", line: 2, content: "// ok\nconst g = 'ghp_1234567890abcdefghij12345';", expectedKind: "GitHub token" },
      { filename: "aws.js", line: 1, content: `const aws = "AKIA1234567890ABCDEF";`, expectedKind: "AWS access key" },
      { filename: "slack.js", line: 1, content: `const s = "xoxb-12345678901-abcdefghij";`, expectedKind: "Slack token" },
      { filename: "google.js", line: 1, content: `const g = "AIza${"X".repeat(35)}";`, expectedKind: "Google API key" },
      { filename: "gitlab.js", line: 1, content: `const gl = "glpat-${"x".repeat(22)}";`, expectedKind: "GitLab token" },
      { filename: "npm.js", line: 1, content: `const n = "npm_${"z".repeat(24)}";`, expectedKind: "npm token" },
      { filename: "bearer.js", line: 1, content: `const h = "Bearer ${"q".repeat(28)}";`, expectedKind: "Bearer token" },
      { filename: "assign.js", line: 3, content: "\n\nconst password = \"mySuperSecretValue987\";", expectedKind: "hardcoded secret" },
      { filename: "token.js", line: 1, content: `const cfg = { token: "randomTokenValue1234567" };`, expectedKind: "hardcoded secret" },
    ];

    const files = cases.map((c) => {
      const absPath = join(dir, c.filename);
      writeFileSync(absPath, c.content);
      return { relPath: c.filename, absPath };
    });
    const forbiddenPath = join(dir, "secrets.json");
    writeFileSync(forbiddenPath, "{}");
    files.push({ relPath: "secrets.json", absPath: forbiddenPath });

    const hits = scanSecretsInFiles(files);
    for (const c of cases) {
      expect(hits).toContainEqual({ file: c.filename, line: c.line, kind: c.expectedKind });
    }
    expect(hits).toContainEqual({
      file: "secrets.json",
      line: 0,
      kind: "forbidden secret/credential file",
      forbiddenFile: true,
    });
  });

  it("ignores template placeholders and non-secret strings", () => {
    const dir = tempDir();
    const safePath = join(dir, "safe.js");
    writeFileSync(
      safePath,
      [
        `const token = process.env.API_TOKEN;`,
        `const auth = "Bearer \${process.env.TOKEN}";`,
        `const password = "your_password_placeholder_here";`,
        `const publicIp = "127.0.0.1";`,
      ].join("\n"),
    );
    expect(scanSecretsInFiles([{ relPath: "safe.js", absPath: safePath }])).toEqual([]);
  });

  it("warns on HOB_HOME, user home, emails, and private IPs without blocking", () => {
    const dir = tempDir();
    const hobHome = join(dir, "hob-home");
    const userHome = join(dir, "user-home");
    mkdirSync(hobHome, { recursive: true });
    mkdirSync(userHome, { recursive: true });
    const file = join(dir, "app.js");
    writeFileSync(
      file,
      [
        `const data = "${hobHome}/data";`,
        `const cfg = "${userHome}/.config";`,
        `const contact = "alice@company.example";`,
        `const lan = "http://192.168.1.42:8080";`,
        `const loopback = "http://127.0.0.1:3000";`,
      ].join("\n"),
    );

    const files = [{ relPath: "app.js", absPath: file }];
    expect(scanSecretsInFiles(files)).toEqual([]);
    const warnings = scanPersonalInfoInFiles(files, { hobHome, userHome });
    expect(warnings.map((w) => [w.kind, w.file, w.line])).toEqual([
      ["hob_home", "app.js", 1],
      ["user_home", "app.js", 2],
      ["email", "app.js", 3],
      ["private_ip", "app.js", 4],
    ]);
  });

  const validatePath = findHobPluginsValidate();
  it.skipIf(!validatePath)("matches the secret scan rule list in hob-plugins/scripts/validate-apps.mjs", async () => {
    expect(validatePath).toBeTruthy();
    const mod = (await import(pathToFileURL(validatePath!).href)) as {
      FORBIDDEN_FILES: Set<string>;
      FORBIDDEN_EXT_RE: RegExp;
      SECRET_PATTERNS: { name: string; re: RegExp }[];
    };
    expect([...mod.FORBIDDEN_FILES]).toEqual([...FORBIDDEN_FILES]);
    expect(mod.FORBIDDEN_EXT_RE.source).toBe(FORBIDDEN_EXT_RE.source);
    expect(mod.FORBIDDEN_EXT_RE.flags).toBe(FORBIDDEN_EXT_RE.flags);
    expect(mod.SECRET_PATTERNS.map((p) => ({ name: p.name, source: p.re.source, flags: p.re.flags }))).toEqual(
      SECRET_PATTERNS.map((p) => ({ name: p.name, source: p.re.source, flags: p.re.flags })),
    );
  });
});
