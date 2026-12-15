import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SharedPiAuthReader, readJsonObjectSafeSync } from "../src/shared-pi-auth.ts";

describe("SharedPiAuthReader", () => {
  it("读取合法 OAuth 条目、忽略非 OAuth/残缺条目，并实时感知同毫秒同长度覆盖与原子重命名", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hob-shared-auth-"));
    const authPath = join(dir, "auth.json");
    try {
      const reader = new SharedPiAuthReader({ resolvePath: () => authPath, retryDelaysMs: [5, 10, 15] });

      // 不存在时返回 missing
      expect((await reader.readAll()).status).toBe("missing");
      expect(await reader.readOAuthCredential("google-ai-ultra")).toBeUndefined();

      const exp1 = Date.now() + 3600_000;
      const exp2 = exp1 + 1000;
      const exp3 = exp1 + 2000;
      writeFileSync(
        authPath,
        JSON.stringify({
          "google-ai-ultra": { type: "oauth", access: "tok-aaaa-0001", refresh: "rt-1", expires: exp1 },
          anthropic: { type: "api_key", key: "sk-ant" },
          broken: { type: "oauth", access: "", refresh: "rt-bad", expires: exp1 },
        }),
        { mode: 0o600 },
      );
      const beforeMtime = statSync(authPath).mtimeMs;
      const fp1 = reader.fingerprint();
      const snap1 = await reader.readAll();
      expect(snap1.status).toBe("ok");
      expect(Object.keys(snap1.credentials)).toEqual(["google-ai-ultra"]);
      expect(snap1.credentials["google-ai-ultra"]?.access).toBe("tok-aaaa-0001");
      // 只读：不改变来源文件 mtime
      expect(statSync(authPath).mtimeMs).toBe(beforeMtime);

      // 同毫秒、同字节长度原地覆盖也能立刻感知
      writeFileSync(
        authPath,
        JSON.stringify({
          "google-ai-ultra": { type: "oauth", access: "tok-bbbb-0002", refresh: "rt-2", expires: exp2 },
          anthropic: { type: "api_key", key: "sk-ant" },
          broken: { type: "oauth", access: "", refresh: "rt-bad", expires: exp1 },
        }),
        { mode: 0o600 },
      );
      const cred2 = await reader.readOAuthCredential("google-ai-ultra");
      expect(cred2?.access).toBe("tok-bbbb-0002");
      expect(cred2?.expires).toBe(exp2);

      // 原子 rename 写（切换 inode）同样自动感知且指纹变化
      const tmp = join(dir, "auth.json.tmp");
      writeFileSync(
        tmp,
        JSON.stringify({
          "google-ai-ultra": { type: "oauth", access: "tok-cccc-0003-atomic", refresh: "rt-3", expires: exp3 },
        }),
        { mode: 0o600 },
      );
      renameSync(tmp, authPath);
      expect(reader.fingerprint()).not.toBe(fp1);
      const cred3 = await reader.readOAuthCredential("google-ai-ultra");
      expect(cred3?.access).toBe("tok-cccc-0003-atomic");
      expect(cred3?.expires).toBe(exp3);

      // 文件被删除后立刻返回 missing，不再滞留旧缓存
      unlinkSync(authPath);
      expect((await reader.readAll()).status).toBe("missing");
      expect(await reader.readOAuthCredential("google-ai-ultra")).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("安全校验：拒绝符号链接（文件/父目录）、非普通文件、全局可写权限、无读权限与重叠目录，且不回退旧快照", async () => {
    const root = mkdtempSync(join(tmpdir(), "hob-shared-auth-sec-"));
    try {
      const piDir = join(root, "pi-agent");
      mkdirSync(piDir, { recursive: true, mode: 0o700 });
      const authPath = join(piDir, "auth.json");
      const exp = Date.now() + 3600_000;
      const validBody = JSON.stringify({
        anthropic: { type: "oauth", access: "tok-safe-v1", refresh: "rt-1", expires: exp },
      });

      const reader = new SharedPiAuthReader({
        resolvePath: () => authPath,
        forbiddenDir: join(root, "engine"),
        retryDelaysMs: [5, 5],
      });

      // 先成功读一次以填充 lastGood，确保后续安全失败绝不回退旧快照
      writeFileSync(authPath, validBody, { mode: 0o600 });
      expect((await reader.readAll()).status).toBe("ok");

      // 1. 符号链接 auth.json -> unsafe (symlink)，清空缓存不回退
      const external = join(root, "external.json");
      writeFileSync(external, validBody, { mode: 0o600 });
      unlinkSync(authPath);
      symlinkSync(external, authPath);
      const symSnap = await reader.readAll();
      expect(symSnap.status).toBe("unsafe");
      expect(symSnap.unsafeReason).toBe("symlink");
      expect(symSnap.credentials).toEqual({});
      expect(readJsonObjectSafeSync(authPath)).toBeUndefined();
      unlinkSync(authPath);

      // 2. 全局可写 auth.json (0666) -> unsafe (unsafe-permissions)
      writeFileSync(authPath, validBody, { mode: 0o600 });
      chmodSync(authPath, 0o666);
      const permSnap = await reader.readAll();
      expect(permSnap.status).toBe("unsafe");
      expect(permSnap.unsafeReason).toBe("unsafe-permissions");
      expect(permSnap.credentials).toEqual({});
      expect(readJsonObjectSafeSync(authPath)).toBeUndefined();

      // 3. 无读权限 (0000) -> unreadable
      chmodSync(authPath, 0o000);
      const unreadSnap = await reader.readAll();
      expect(unreadSnap.status).toBe("unreadable");
      expect(unreadSnap.credentials).toEqual({});
      chmodSync(authPath, 0o600);

      // 4. 非普通文件（目录冒充 auth.json）-> unsafe (not-regular)
      unlinkSync(authPath);
      mkdirSync(authPath);
      const dirSnap = await reader.readAll();
      expect(dirSnap.status).toBe("unsafe");
      expect(dirSnap.unsafeReason).toBe("not-regular");
      rmSync(authPath, { recursive: true, force: true });

      // 5. 父目录是符号链接 -> unsafe (symlink)
      const linkDir = join(root, "pi-link");
      symlinkSync(piDir, linkDir);
      writeFileSync(authPath, validBody, { mode: 0o600 });
      const linkDirReader = new SharedPiAuthReader({ resolvePath: () => join(linkDir, "auth.json") });
      const linkDirSnap = await linkDirReader.readAll();
      expect(linkDirSnap.status).toBe("unsafe");
      expect(linkDirSnap.unsafeReason).toBe("symlink");

      // 6. 与 forbiddenDir 重叠 -> unsafe (overlap)
      const engineDir = join(root, "engine");
      mkdirSync(engineDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(engineDir, "auth.json"), validBody, { mode: 0o600 });
      const overlapReader = new SharedPiAuthReader({
        resolvePath: () => join(engineDir, "auth.json"),
        forbiddenDir: engineDir,
      });
      const overlapSnap = await overlapReader.readAll();
      expect(overlapSnap.status).toBe("unsafe");
      expect(overlapSnap.unsafeReason).toBe("overlap");

      // 7. 全局可写父目录 (0777) -> unsafe (unsafe-permissions)
      const worldDir = join(root, "world-pi");
      mkdirSync(worldDir, { recursive: true });
      chmodSync(worldDir, 0o777);
      writeFileSync(join(worldDir, "auth.json"), validBody, { mode: 0o600 });
      const worldDirReader = new SharedPiAuthReader({ resolvePath: () => join(worldDir, "auth.json") });
      const worldDirSnap = await worldDirReader.readAll();
      expect(worldDirSnap.status).toBe("unsafe");
      expect(worldDirSnap.unsafeReason).toBe("unsafe-permissions");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("并发写安全：容忍 pi 原地写截断/半写 JSON 并在写入完成后读到新凭据；持续损坏时非严格模式回退最近快照", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hob-shared-auth-race-"));
    const authPath = join(dir, "auth.json");
    try {
      const reader = new SharedPiAuthReader({ resolvePath: () => authPath, retryDelaysMs: [15, 20, 30, 40] });
      const exp1 = Date.now() + 3600_000;
      const exp2 = Date.now() + 7200_000;

      writeFileSync(
        authPath,
        JSON.stringify({
          "google-ai-ultra": { type: "oauth", access: "tok-v1", refresh: "rt-v1", expires: exp1 },
        }),
        { mode: 0o600 },
      );
      expect((await reader.readOAuthCredential("google-ai-ultra"))?.access).toBe("tok-v1");

      // 模拟 pi 原地 writeFileSync：先截断/写半截 JSON，25ms 后写完新 JSON
      writeFileSync(authPath, '{"google-ai-ultra":{"type":"oau', { mode: 0o600 });
      const finishWrite = setTimeout(() => {
        writeFileSync(
          authPath,
          JSON.stringify({
            "google-ai-ultra": { type: "oauth", access: "tok-v2-refreshed", refresh: "rt-v2", expires: exp2 },
          }),
          { mode: 0o600 },
        );
      }, 25);
      try {
        const cred = await reader.readOAuthCredential("google-ai-ultra");
        expect(cred?.access).toBe("tok-v2-refreshed");
        expect(cred?.expires).toBe(exp2);
      } finally {
        clearTimeout(finishWrite);
      }

      // 模拟长时间截断（超出重试预算）：普通读取回退最近完整快照，strict 读取返回 corrupt
      const fastReader = new SharedPiAuthReader({ resolvePath: () => authPath, retryDelaysMs: [5, 5] });
      expect((await fastReader.readOAuthCredential("google-ai-ultra"))?.access).toBe("tok-v2-refreshed");
      writeFileSync(authPath, "", { mode: 0o600 });
      const fallbackSnap = await fastReader.readAll();
      expect(fallbackSnap.status).toBe("stale-fallback");
      expect(fallbackSnap.credentials["google-ai-ultra"]?.access).toBe("tok-v2-refreshed");

      const strictSnap = await fastReader.readAll({ strict: true });
      expect(strictSnap.status).toBe("corrupt");
      expect(strictSnap.credentials["google-ai-ultra"]).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("高并发读写压测：大量并行读取与原地/原子写交错时零报错且每次均返回完整合法令牌", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hob-shared-auth-stress-"));
    const authPath = join(dir, "auth.json");
    try {
      const reader = new SharedPiAuthReader({ resolvePath: () => authPath, retryDelaysMs: [5, 10, 15, 20, 25] });
      const exp = Date.now() + 3600_000;
      const validTokens = new Set<string>();
      const writeVersion = (i: number) => {
        const access = `tok-gen-${String(i).padStart(3, "0")}`;
        validTokens.add(access);
        const body = JSON.stringify({
          "google-ai-ultra": { type: "oauth", access, refresh: `rt-${i}`, expires: exp + i * 1000 },
        });
        if (i % 2 === 0) {
          writeFileSync(authPath, body, { mode: 0o600 });
        } else {
          const tmp = `${authPath}.${i}.tmp`;
          writeFileSync(tmp, body, { mode: 0o600 });
          renameSync(tmp, authPath);
        }
      };

      writeVersion(0);
      let stop = false;
      const writer = (async () => {
        for (let i = 1; i <= 25; i++) {
          writeVersion(i);
          await new Promise((r) => setTimeout(r, 2));
        }
        stop = true;
      })();

      const readTokens: string[] = [];
      const readers = Array.from({ length: 6 }, async () => {
        while (!stop) {
          const cred = await reader.readOAuthCredential("google-ai-ultra");
          if (cred) readTokens.push(cred.access);
          await new Promise((r) => setImmediate(r));
        }
        const finalCred = await reader.readOAuthCredential("google-ai-ultra");
        expect(finalCred?.access).toBe("tok-gen-025");
      });

      await Promise.all([writer, ...readers]);
      expect(readTokens.length).toBeGreaterThan(0);
      for (const token of readTokens) {
        expect(validTokens.has(token)).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
