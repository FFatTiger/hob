import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { Bus } from "../src/bus.ts";
import { command, detect, install, CODING_AGENTS } from "../src/computers/coding-agents.ts";
import type { ComputerInfo, ComputerLink, ComputerSpawnOptions } from "../src/computers/hub.ts";
import { ComputerManager } from "../src/computers/manager.ts";
import { registerComputerRoutes } from "../src/computers/routes.ts";
import type { SandboxChild } from "../src/sandbox/index.ts";
import { closeDb } from "../src/db.ts";
import type { HobRuntime } from "../src/runtime.ts";

interface FakeReply {
  code?: number | null;
  stdout?: string;
  stderr?: string;
  error?: NodeJS.ErrnoException;
}

function makeFakeChild(reply: FakeReply): SandboxChild {
  const child = new EventEmitter() as unknown as SandboxChild & EventEmitter;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  Object.assign(child, {
    pid: 1234,
    stdin: null,
    stdout,
    stderr,
    exitCode: null,
    signalCode: null,
    kill: () => true,
  });
  queueMicrotask(() => {
    if (reply.error) {
      child.emit("error", reply.error);
      stdout.end();
      stderr.end();
      return;
    }
    if (reply.stdout) stdout.write(reply.stdout);
    if (reply.stderr) stderr.write(reply.stderr);
    stdout.end();
    stderr.end();
    const code = reply.code ?? 0;
    (child as { exitCode: number | null }).exitCode = code;
    child.emit("exit", code, null);
    child.emit("close", code, null);
  });
  return child;
}

function makeFakeLink(
  handler: (file: string, args: readonly string[], options: ComputerSpawnOptions) => FakeReply,
  info: Partial<ComputerInfo> = {},
): { link: ComputerLink; calls: { file: string; args: readonly string[]; options: ComputerSpawnOptions }[] } {
  const calls: { file: string; args: readonly string[]; options: ComputerSpawnOptions }[] = [];
  const fullInfo: ComputerInfo = {
    hostname: "dev-box",
    platform: "linux",
    shell: "bash",
    user: "tester",
    home: "/home/tester",
    version: "2.0.0",
    data: "/home/tester/.hob-connect/data/hob",
    ...info,
  };
  const link: ComputerLink = {
    info: fullInfo,
    spawn: (file, args, options) => {
      calls.push({ file, args, options });
      return makeFakeChild(handler(file, args, options));
    },
    tool: async () => ({}),
    stat: async () => ({ kind: "none" }),
    readFile: async () => Buffer.alloc(0),
    writeFile: async () => {},
    connect: async () => { throw new Error("unused"); },
    expose: async () => 0,
    freePort: async () => 0,
  };
  return { link, calls };
}

const cleanupDirs: string[] = [];
afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) {
    closeDb(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("coding-agents detect / install / command", () => {
  it("parses installed claude and codex (healthy, old version, logged out, ChatGPT stderr)", async () => {
    const { link } = makeFakeLink((file, args) => {
      if (file === "sh" && args[1] === "command -v claude") return { stdout: "/usr/local/bin/claude\n" };
      if (file === "sh" && args[1] === "command -v codex") return { stdout: "/usr/local/bin/codex\n" };
      if (file === "/usr/local/bin/claude" && args[0] === "--version") return { stdout: "2.1.354 (Claude Code)\n" };
      if (file === "/usr/local/bin/claude" && args[0] === "auth") return { stdout: JSON.stringify({ loggedIn: true, email: "secret@example.com" }) };
      if (file === "/usr/local/bin/codex" && args[0] === "--version") return { stdout: "codex-cli 0.166.0\n" };
      if (file === "/usr/local/bin/codex" && args[0] === "login") return { code: 0, stderr: "Logged in using ChatGPT (secret@example.com)\n" };
      return { code: 1 };
    });

    const allowed = await detect(link, { codexWithChatGpt: true });
    expect(allowed).toEqual([
      { id: "claude", name: "Claude Code", path: "/usr/local/bin/claude", version: "2.1.354" },
      { id: "codex", name: "Codex", path: "/usr/local/bin/codex", version: "0.166.0" },
    ]);
    // 绝不把登录命令原始输出带进结果
    expect(JSON.stringify(allowed)).not.toContain("secret@example.com");

    const blocked = await detect(link, { codexWithChatGpt: false });
    expect(blocked.find((item) => item.id === "codex")?.problem).toContain("ChatGPT");
    expect(blocked.find((item) => item.id === "claude")?.problem).toBeUndefined();
  });

  it("reports old versions and not-signed-in states cleanly", async () => {
    const { link } = makeFakeLink((file, args) => {
      if (file === "sh" && args[1] === "command -v claude") return { stdout: "/opt/bin/claude\n" };
      if (file === "sh" && args[1] === "command -v codex") return { stdout: "/opt/bin/codex\n" };
      if (file === "/opt/bin/claude" && args[0] === "--version") return { stdout: "2.1.299 (Claude Code)\n" };
      if (file === "/opt/bin/codex" && args[0] === "--version") return { stdout: "codex-cli 0.166.2\n" };
      if (file === "/opt/bin/codex" && args[0] === "login") return { code: 1, stderr: "Not logged in\n" };
      return { code: 1 };
    });

    const found = await detect(link);
    expect(found).toHaveLength(2);
    expect(found[0]).toMatchObject({ id: "claude", version: "2.1.299" });
    expect(found[0]!.problem).toContain("2.1.300");
    // Codex 接自己的接口地址时也报没登录，不能据此说它用不了
    expect(found[1]).toMatchObject({ id: "codex", version: "0.166.2" });
    expect(found[1]!.problem).toBeUndefined();

    // claude loggedIn: false
    const { link: claudeOut } = makeFakeLink((file, args) => {
      if (file === "sh" && args[1] === "command -v claude") return { stdout: "/opt/bin/claude\n" };
      if (file === "/opt/bin/claude" && args[0] === "--version") return { stdout: "2.1.300\n" };
      if (file === "/opt/bin/claude" && args[0] === "auth") return { code: 1, stdout: JSON.stringify({ loggedIn: false }) };
      return { code: 1 };
    });
    const claudeFound = await detect(claudeOut);
    expect(claudeFound).toHaveLength(1);
    expect(claudeFound[0]!.problem).toContain("未登录");

    // codex version too old
    const { link: codexOld } = makeFakeLink((file, args) => {
      if (file === "sh" && args[1] === "command -v codex") return { stdout: "/opt/bin/codex\n" };
      if (file === "/opt/bin/codex" && args[0] === "--version") return { stdout: "codex-cli 0.165.9\n" };
      return { code: 1 };
    });
    const codexFound = await detect(codexOld);
    expect(codexFound).toHaveLength(1);
    expect(codexFound[0]!.problem).toContain("0.166.0");
  });

  it("Antigravity CLI 看 login --status 的退出码，pi 不看登录；两个都自带协议，不装适配器", async () => {
    let signedIn = true;
    const { link, calls } = makeFakeLink((file, args) => {
      if (file === "sh" && args[1] === "command -v agy") return { stdout: "/usr/local/bin/agy\n" };
      if (file === "sh" && args[1] === "command -v pi") return { stdout: "/usr/local/bin/pi\n" };
      if (file === "/usr/local/bin/agy" && args[0] === "--version") return { stdout: "1.6.2\n" };
      if (file === "/usr/local/bin/agy" && args.join(" ") === "login --status") return { code: signedIn ? 0 : 1 };
      if (file === "/usr/local/bin/pi" && args[0] === "--version") return { stdout: "1.10.0\n" };
      return { code: 1 };
    });
    expect(await detect(link)).toEqual([
      { id: "agy", name: "Antigravity CLI", path: "/usr/local/bin/agy", version: "1.6.2" },
      { id: "pi", name: "pi", path: "/usr/local/bin/pi", version: "1.10.0" },
    ]);
    expect(await command(link, "agy")).toMatchObject({ file: "/usr/local/bin/agy", args: ["acp", "--process-per-session"], env: {} });
    expect(await command(link, "pi")).toMatchObject({ file: "/usr/local/bin/pi", args: ["--mode", "rpc"], env: {} });
    expect(calls.some(({ file }) => file === "npm" || file === "node")).toBe(false);

    signedIn = false;
    expect((await detect(link))[0]?.problem).toBe("未登录，请先在该电脑上登录");
  });

  it("returns empty on Windows without running commands", async () => {
    const { link, calls } = makeFakeLink(() => ({ code: 0 }), { platform: "win32", shell: "powershell" });
    expect(await detect(link)).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it("installs adapter when missing, skips when already at target version, and reports missing npm or old Node", async () => {
    let installed = false;
    const { link, calls } = makeFakeLink((file, args) => {
      if (file === "node" && args[0] === "-e") {
        return {
          stdout: JSON.stringify({
            nodeVersion: "22.13.0",
            major: 22,
            entry: installed ? "/data/coding-agents/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js" : null,
          }),
        };
      }
      if (file === "npm" && args[0] === "install") {
        installed = true;
        return { code: 0, stdout: "added 1 package\n" };
      }
      return { code: 1 };
    });

    const first = await install(link, "claude");
    expect(first).toBe("/data/coding-agents/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js");
    const npmCalls = calls.filter((c) => c.file === "npm");
    expect(npmCalls).toHaveLength(1);
    expect(npmCalls[0]!.options.data).toBe("coding-agents");
    expect(npmCalls[0]!.args).toEqual([
      "install",
      "--omit=optional",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      `${CODING_AGENTS[0]!.adapter!.pkg}@${CODING_AGENTS[0]!.adapter!.version}`,
    ]);

    // 已经是目标版本时跳过 npm install
    const second = await install(link, "claude");
    expect(second).toBe(first);
    expect(calls.filter((c) => c.file === "npm")).toHaveLength(1);

    // 缺少 npm
    const { link: noNpm } = makeFakeLink((file) => {
      if (file === "node") return { stdout: JSON.stringify({ nodeVersion: "22.13.0", major: 22, entry: null }) };
      if (file === "npm") return { error: Object.assign(new Error("spawn npm ENOENT"), { code: "ENOENT" }) };
      return { code: 1 };
    });
    await expect(install(noNpm, "claude")).rejects.toThrow("找不到 npm");

    // Node 版本太旧
    const { link: oldNode } = makeFakeLink((file) => {
      if (file === "node") return { stdout: JSON.stringify({ nodeVersion: "18.20.0", major: 18, entry: null }) };
      return { code: 1 };
    });
    await expect(install(oldNode, "claude")).rejects.toThrow("Node.js 版本过旧");
  });

  it("command returns adapter path and agent env, and rejects ChatGPT Codex when disabled", async () => {
    const { link } = makeFakeLink((file, args) => {
      if (file === "sh" && args[1] === "command -v claude") return { stdout: "/opt/claude\n" };
      if (file === "sh" && args[1] === "command -v codex") return { stdout: "/opt/codex\n" };
      if (file === "/opt/claude" && args[0] === "--version") return { stdout: "2.1.354\n" };
      if (file === "/opt/claude" && args[0] === "auth") return { stdout: JSON.stringify({ loggedIn: true }) };
      if (file === "/opt/codex" && args[0] === "--version") return { stdout: "0.166.0\n" };
      if (file === "/opt/codex" && args[0] === "login") return { code: 0, stderr: "Signed in with ChatGPT\n" };
      if (file === "node") {
        const pkg = args[2];
        return { stdout: JSON.stringify({ nodeVersion: "22.14.0", major: 22, entry: `/data/${pkg}/index.js` }) };
      }
      return { code: 1 };
    });

    const claudeCmd = await command(link, "claude");
    expect([claudeCmd.file, ...claudeCmd.args]).toEqual(["node", "/data/@agentclientprotocol/claude-agent-acp/index.js"]);
    expect(claudeCmd.env).toEqual({ CLAUDE_CODE_EXECUTABLE: "/opt/claude" });

    const codexCmd = await command(link, "codex", { codexWithChatGpt: true });
    expect([codexCmd.file, ...codexCmd.args]).toEqual(["node", "/data/@agentclientprotocol/codex-acp/index.js"]);
    expect(codexCmd.env).toEqual({ CODEX_PATH: "/opt/codex", NO_BROWSER: "1" });

    await expect(command(link, "codex", { codexWithChatGpt: false })).rejects.toThrow("ChatGPT");
  });
});

describe("ComputerManager + routes for coding agents", () => {
  it("omits agents in GET /api/computers, serves POST /agents, and refuses enabling on install failure", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-coding-agents-"));
    cleanupDirs.push(home);
    const bus = new Bus();
    const computers = new ComputerManager(home, bus, (id) => id);
    const toolsChanged = vi.fn();
    computers.onToolsChanged = toolsChanged;

    const pairing = computers.startPairing("http://127.0.0.1:30148");
    const paired = computers.pair({ code: pairing.code, hostname: "studio", platform: "linux" })!;
    expect(paired).toBeTruthy();

    let installShouldFail = true;
    const { link } = makeFakeLink((file, args) => {
      if (file === "sh" && args[1] === "command -v claude") return { stdout: "/usr/bin/claude\n" };
      if (file === "/usr/bin/claude" && args[0] === "--version") return { stdout: "2.1.354\n" };
      if (file === "/usr/bin/claude" && args[0] === "auth") return { stdout: JSON.stringify({ loggedIn: true }) };
      if (file === "node" && args[0] === "-e") {
        return { stdout: JSON.stringify({ nodeVersion: "22.13.0", major: 22, entry: installShouldFail ? null : "/data/claude-acp.js" }) };
      }
      if (file === "npm" && args[0] === "install") {
        if (installShouldFail) return { code: 1, stderr: "ERR! network timeout" };
        return { code: 0 };
      }
      return { code: 1 };
    });

    vi.spyOn(computers.hub, "link").mockImplementation((id) => (id === paired.id ? link : undefined));

    const app = new Hono();
    registerComputerRoutes(app, {
      computers,
      home,
      store: { assistants: () => [], groups: () => [], assistantTopics: () => [] },
      settings: { settings: {} },
    } as unknown as HobRuntime);

    // GET /api/computers 不带 agents
    const listRes = await app.request("/api/computers");
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json() as { computers: Record<string, unknown>[] };
    expect(listJson.computers).toHaveLength(1);
    expect("agents" in listJson.computers[0]!).toBe(false);

    // POST /api/computers/:id/agents 返回检测到的编程助手（未开启时没有 access）
    const detectRes = await app.request(`/api/computers/${paired.id}/agents`, { method: "POST" });
    expect(detectRes.status).toBe(200);
    const detected = await detectRes.json() as { id: string; access?: string }[];
    expect(detected).toEqual([{ id: "claude", name: "Claude Code", version: "2.1.354" }]);

    // PATCH 不认旧格式（数组）、未知编号、非法权限值
    toolsChanged.mockClear();
    for (const invalidAgents of [
      ["claude"],
      null,
      { claude: "auto" },
      { claude: true },
      { unknown: "full" },
      { claude: "full", unknown: "ask" },
    ]) {
      const badRes = await app.request(`/api/computers/${paired.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agents: invalidAgents }),
      });
      expect(badRes.status).toBe(400);
      expect(computers.allowedAgents(paired.id)).toEqual({});
    }
    expect(toolsChanged).not.toHaveBeenCalled();

    // PATCH 安装失败时不打开，返回原因
    toolsChanged.mockClear();
    const failPatch = await app.request(`/api/computers/${paired.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agents: { claude: "full" } }),
    });
    expect(failPatch.status).toBe(400);
    const failBody = await failPatch.json() as { error: string };
    expect(failBody.error).toContain("network timeout");
    expect(computers.allowedAgents(paired.id)).toEqual({});
    expect(toolsChanged).not.toHaveBeenCalled();

    // 安装成功后打开，记录对应权限
    installShouldFail = false;
    const okPatch = await app.request(`/api/computers/${paired.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agents: { claude: "full" } }),
    });
    expect(okPatch.status).toBe(200);
    expect(computers.allowedAgents(paired.id)).toEqual({ claude: "full" });
    expect(computers.agentAccess(paired.id, "claude")).toBe("full");
    expect(toolsChanged).toHaveBeenCalledTimes(1);

    // 再查一次 POST /agents，返回 access: "full"
    const detectAfter = await app.request(`/api/computers/${paired.id}/agents`, { method: "POST" });
    expect(await detectAfter.json()).toEqual([{ id: "claude", name: "Claude Code", version: "2.1.354", access: "full" }]);

    // 切换权限为 ask
    const askPatch = await app.request(`/api/computers/${paired.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agents: { claude: "ask" } }),
    });
    expect(askPatch.status).toBe(200);
    expect(computers.agentAccess(paired.id, "claude")).toBe("ask");
    const detectAsk = await app.request(`/api/computers/${paired.id}/agents`, { method: "POST" });
    expect(await detectAsk.json()).toEqual([{ id: "claude", name: "Claude Code", version: "2.1.354", access: "ask" }]);

    // 核对表里的模式编号
    expect(CODING_AGENTS.find((a) => a.id === "claude")?.modes).toEqual({ full: "bypassPermissions", ask: "default" });
    expect(CODING_AGENTS.find((a) => a.id === "codex")?.modes).toEqual({ full: "agent-full-access", ask: "read-only" });

    computers.close();
  });

  it("本机（hob）：here 开关决定 codingAgents/hereView，始终不进 list()，patch 持久化，DELETE 与 /folders 返回 404", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-coding-agents-here-"));
    cleanupDirs.push(home);
    const bus = new Bus();
    const computers = new ComputerManager(home, bus, (id) => id);

    const pairing = computers.startPairing("http://127.0.0.1:30148");
    const paired = computers.pair({ code: pairing.code, hostname: "studio", platform: "linux" })!;

    const app = new Hono();
    registerComputerRoutes(app, {
      computers,
      home,
      store: { assistants: () => [], groups: () => [], assistantTopics: () => [] },
      settings: { settings: {} },
    } as unknown as HobRuntime);

    // here 关闭时：codingAgents、hereView、GET /api/computers 都没有它；list() 也没有
    computers.here = false;
    expect(computers.hereView()).toBeUndefined();
    expect(computers.list().some((item) => item.id === "hob")).toBe(false);
    expect(computers.codingAgents("hob").some((item) => item.computer.id === "hob")).toBe(false);
    const offList = await (await app.request("/api/computers")).json() as { here?: unknown; computers: { id: string }[] };
    expect(offList.here).toBeUndefined();
    expect(offList.computers.map((item) => item.id)).toEqual([paired.id]);
    expect((await app.request("/api/computers/hob", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ agents: { pi: "full" } }) })).status).toBe(404);
    expect((await app.request("/api/computers/hob/agents", { method: "POST" })).status).toBe(404);

    // here 打开时：codingAgents 排在最前、所有助手都能用；list() 和 usable() 始终没有它
    computers.here = true;
    const hereView = computers.hereView();
    expect(hereView).toMatchObject({ id: "hob", online: true });
    expect(hereView?.name).toBe("本机");
    expect(hereView?.hostname).not.toMatch(/\.(local|lan|home)$/);
    expect(hereView?.home).toBeTruthy();
    expect(computers.list().some((item) => item.id === "hob")).toBe(false);
    expect(computers.usable("hob").some((item) => item.id === "hob")).toBe(false);

    const allAgents = computers.codingAgents("any-assistant");
    expect(allAgents.slice(0, CODING_AGENTS.length).every((item) => item.computer.id === "hob")).toBe(true);
    expect(allAgents.slice(CODING_AGENTS.length).every((item) => item.computer.id === paired.id)).toBe(true);

    const onList = await (await app.request("/api/computers")).json() as { here?: { id: string; online: boolean }; computers: { id: string }[] };
    expect(onList.here).toMatchObject({ id: "hob", online: true });
    expect(onList.computers.map((item) => item.id)).toEqual([paired.id]);

    // patch("hob") 只认 agents、忽略 name/assistants，存得下，重新打开还在
    const patched = await computers.patch("hob", { name: "", assistants: "invalid", agents: { claude: "ask", pi: "full" } }, async () => undefined);
    expect(patched).toMatchObject({ id: "hob", online: true });
    expect(computers.allowedAgents("hob")).toEqual({ claude: "ask", pi: "full" });
    expect(computers.agentAccess("hob", "claude")).toBe("ask");

    // DELETE 和 /folders 不认 hob
    expect((await app.request("/api/computers/hob", { method: "DELETE" })).status).toBe(404);
    expect((await app.request("/api/computers/hob/folders", { method: "POST" })).status).toBe(404);

    computers.close();

    // 重新打开 ComputerManager，配置仍在
    const reopened = new ComputerManager(home, new Bus(), (id) => id);
    reopened.here = true;
    expect(reopened.allowedAgents("hob")).toEqual({ claude: "ask", pi: "full" });
    expect(reopened.agentAccess("hob", "pi")).toBe("full");
    expect(reopened.codingAgents("hob").find((item) => item.id === "claude@hob")?.access).toBe("ask");
    expect(reopened.list().some((item) => item.id === "hob")).toBe(false);
    reopened.close();
  }, 20_000);
});
