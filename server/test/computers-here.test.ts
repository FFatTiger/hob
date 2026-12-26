import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openHere, type HereLink } from "../src/computers/here.ts";
import type { SandboxChild } from "../src/sandbox/index.ts";

const tempDirs: string[] = [];
const links: HereLink[] = [];

afterEach(() => {
  for (const link of links.splice(0)) link.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function collect(child: SandboxChild): Promise<{ stdout: string; stderr: string; code: number | null; signal: NodeJS.Signals | null }> {
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
  child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ stdout, stderr, code, signal }));
  });
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("openHere（本机连接）", () => {
  it("起 node -e 程序：标准输入输出通、cwd 对、不带 HOB_ 环境变量、能杀掉、关掉后进程不在了", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "hob-here-home-")));
    const workDir = realpathSync(mkdtempSync(join(tmpdir(), "hob-here-work-")));
    tempDirs.push(home, workDir);

    const link = await openHere({ home });
    links.push(link);

    expect(link.info.data).toBe(join(home, "cache", "here", "data"));
    expect(Object.keys(link.env).filter((k) => k.startsWith("HOB_"))).toEqual([]);

    // 1. 标准输入输出、cwd、环境变量（没有 HOB_ 开头）
    const echo = link.spawn(
      process.execPath,
      [
        "-e",
        `let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  const hobVars = Object.keys(process.env).filter((k) => k.startsWith("HOB_"));
  process.stdout.write(JSON.stringify({ cwd: process.cwd(), input, hobVars }));
});`,
      ],
      { cwd: workDir, env: {}, stdin: "pipe" },
    );
    const echoDone = collect(echo);
    echo.stdin!.end("你好本机");
    const echoRes = await echoDone;
    expect(echoRes.code).toBe(0);
    expect(echoRes.stderr).toBe("");
    const parsed = JSON.parse(echoRes.stdout) as { cwd: string; input: string; hobVars: string[] };
    expect(realpathSync(parsed.cwd)).toBe(workDir);
    expect(parsed.input).toBe("你好本机");
    expect(parsed.hobVars).toEqual([]);

    // 2. 能杀掉正在运行的进程
    const waitPid = (child: SandboxChild): Promise<number> => new Promise((resolve, reject) => {
      let buf = "";
      child.once("error", reject);
      child.stdout?.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const match = /^(\d+)\n/.exec(buf);
        if (match) resolve(Number(match[1]));
      });
    });

    const killable = link.spawn(
      process.execPath,
      ["-e", "console.log(process.pid); setInterval(() => {}, 1000);"],
      { cwd: workDir, env: {} },
    );
    const killableDone = collect(killable);
    const killablePid = await waitPid(killable);
    expect(isAlive(killablePid)).toBe(true);
    killable.kill("SIGTERM");
    const killedRes = await killableDone;
    expect(killedRes.signal).toBe("SIGTERM");
    await vi.waitFor(() => expect(isAlive(killablePid)).toBe(false), { timeout: 5000 });

    // 3. 关掉连接后，里面还在跑的进程跟着结束
    const linger = link.spawn(
      process.execPath,
      ["-e", "console.log(process.pid); setInterval(() => {}, 1000);"],
      { cwd: workDir, env: {} },
    );
    const lingerDone = collect(linger);
    const lingerPid = await waitPid(linger);
    expect(isAlive(lingerPid)).toBe(true);

    link.close();
    await lingerDone;
    expect(link.closed).toBe(true);
    await vi.waitFor(() => expect(isAlive(lingerPid)).toBe(false), { timeout: 5000 });
  }, 30_000);
});
