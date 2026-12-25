import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCurrentTools } from "@earendil-works/pi-ai";
import { createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ComputerLink } from "../src/computers/hub.ts";
import { computerTools, type SessionComputers } from "../src/computers/session-tools.ts";
import type { RemoteSandbox, Sandbox } from "../src/sandbox/index.ts";
import { sandboxFileTools } from "../src/sandbox/session-tools.ts";
import { guardUnreadWrite, WRITE_READ_FIRST_NOTE } from "../src/write-guard.ts";
import { call, makeHob, text } from "./helpers.ts";

let dir: string;
let remoteDir: string;

const localSandbox: Sandbox = {
  kind: "local",
  spawn: (file, args, options) => spawn(file, args, { cwd: options.cwd, env: options.env, stdio: [options.stdin ?? "ignore", "pipe", "pipe"] }),
  expose: async () => () => {},
  forward: async () => {},
  unforward: () => {},
};

function makeTools(cwd: string, options?: { sandbox?: Sandbox; computers?: SessionComputers }) {
  const sandbox = options?.sandbox ?? localSandbox;
  const names = ["read", "edit", "write"];
  const base = sandbox.kind === "container" ? sandboxFileTools(sandbox, cwd, names) : [];
  const routed = options?.computers ? computerTools(base, names, cwd, options.computers) : base;
  const tools = guardUnreadWrite(routed, names, cwd, { sandbox, computers: options?.computers });
  return {
    read: tools.find((tool) => tool.name === "read")!,
    edit: tools.find((tool) => tool.name === "edit")!,
    write: tools.find((tool) => tool.name === "write")!,
  };
}

function resultText(result: { content?: { type: string; text?: string }[] }): string {
  return (result.content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "").join("");
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "hob-write-guard-local-")));
  remoteDir = realpathSync(mkdtempSync(join(tmpdir(), "hob-write-guard-remote-")));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(remoteDir, { recursive: true, force: true });
});

describe("guardUnreadWrite", () => {
  it("工具说明包含先 read 再写的提示", () => {
    const { write } = makeTools(dir);
    expect(write.description).toContain(WRITE_READ_FIRST_NOTE);
  });

  it("新文件不受影响，可以直接 write", async () => {
    const { write } = makeTools(dir);
    const file = join(dir, "fresh.txt");
    const result = await write.execute("1", { path: "fresh.txt", content: "第一行\n第二行\n" });
    expect(result.isError).toBeFalsy();
    expect(readFileSync(file, "utf8")).toBe("第一行\n第二行\n");
  });

  it("空文件不受影响，可以直接 write", async () => {
    const { write } = makeTools(dir);
    const file = join(dir, "empty.txt");
    writeFileSync(file, "");
    const result = await write.execute("1", { path: "empty.txt", content: "填入内容" });
    expect(result.isError).toBeFalsy();
    expect(readFileSync(file, "utf8")).toBe("填入内容");
  });

  it("没看过的已有非空文件不写，返回带行数的精确报错", async () => {
    const { write } = makeTools(dir);
    const file = join(dir, "notes.md");
    writeFileSync(file, "第一行\n第二行\n第三行");
    const result = await write.execute("1", { path: "notes.md", content: "新内容" });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe("没有写：notes.md 已有 3 行，这次对话里还没看过。要在原来的基础上改，用 edit；确定整个换掉，先 read 再写。");
    expect(readFileSync(file, "utf8")).toBe("第一行\n第二行\n第三行");
  });

  it("read 只读了一部分也算看过，归一路径后允许 write", async () => {
    const { read, write } = makeTools(dir);
    mkdirSync(join(dir, "sub"));
    const file = join(dir, "plan.md");
    writeFileSync(file, "一\n二\n三\n四\n");
    // 越界失败的 read 不算看过
    await expect(read.execute("1", { path: "plan.md", offset: 99 })).rejects.toThrow();
    const blocked = await write.execute("2", { path: "plan.md", content: "换掉" });
    expect(blocked.isError).toBe(true);
    expect(resultText(blocked)).toContain("已有 4 行");

    // 成功读前 1 行即算看过
    const readRes = await read.execute("3", { path: "./sub/../plan.md", offset: 1, limit: 1 });
    expect(readRes.isError).toBeFalsy();
    const ok = await write.execute("4", { path: file, content: "整份换掉" });
    expect(ok.isError).toBeFalsy();
    expect(readFileSync(file, "utf8")).toBe("整份换掉");
  });

  it("自己这个会话里 write 过的文件可以再写", async () => {
    const { write } = makeTools(dir);
    const file = join(dir, "draft.txt");
    const first = await write.execute("1", { path: "draft.txt", content: "第一版\n第二行\n" });
    expect(first.isError).toBeFalsy();
    const second = await write.execute("2", { path: "./draft.txt", content: "第二版" });
    expect(second.isError).toBeFalsy();
    expect(readFileSync(file, "utf8")).toBe("第二版");
  });

  it("edit 成功碰过的文件可以再 write", async () => {
    const { edit, write } = makeTools(dir);
    const file = join(dir, "config.txt");
    writeFileSync(file, "mode=old\nport=3000\n");
    const edited = await edit.execute("1", { path: "config.txt", edits: [{ oldText: "mode=old", newText: "mode=new" }] });
    expect(edited.isError).toBeFalsy();
    const overwritten = await write.execute("2", { path: file, content: "mode=replaced\n" });
    expect(overwritten.isError).toBeFalsy();
    expect(readFileSync(file, "utf8")).toBe("mode=replaced\n");
  });

  it("不同执行位置算不同文件；电脑离线时不加拦截、保留原报错", async () => {
    let online = true;
    const fakeLink: ComputerLink = {
      info: { hostname: "workstation", platform: "linux", shell: "bash", user: "dev", home: remoteDir, version: "1" },
      spawn: (file, args, options) => spawn(file, args, { cwd: options.cwd, env: options.env, stdio: [options.stdin ?? "ignore", "pipe", "pipe"] }),
      tool: async (name, cwd, args, signal) => {
        const make = name === "write" ? createWriteToolDefinition : name === "edit" ? createEditToolDefinition : createReadToolDefinition;
        return await (make(cwd) as any).execute("remote", args, signal);
      },
      stat: async (path) => {
        try {
          const info = statSync(path);
          return { kind: info.isDirectory() ? "dir" : "file", size: info.size };
        } catch {
          return { kind: "none" };
        }
      },
      readFile: async (path) => readFileSync(path),
      writeFile: async () => { throw new Error("unused"); },
      connect: async () => { throw new Error("unused"); },
      expose: async () => { throw new Error("unused"); },
      freePort: async () => { throw new Error("unused"); },
    };
    const computers: SessionComputers = {
      list: [{ id: "workstation", name: "工作站", hostname: "workstation", platform: "linux", home: remoteDir, online: true, createdAt: new Date().toISOString() }],
      use: () => {
        if (!online) throw new Error("电脑 workstation 已离线");
        return fakeLink;
      },
      hobRoots: () => [],
    };
    const { read, write } = makeTools(dir, { computers });

    // 同一个绝对路径在 hob 看过，不代表在 workstation 看过
    const sharedFile = join(remoteDir, "same.txt");
    writeFileSync(sharedFile, "line1\nline2\n");
    await read.execute("1", { path: sharedFile, computer: "hob" });
    const blockedOnRemote = await write.execute("2", { path: sharedFile, content: "override", computer: "workstation" });
    expect(blockedOnRemote.isError).toBe(true);
    expect(resultText(blockedOnRemote)).toBe("没有写：same.txt 已有 2 行，这次对话里还没看过。要在原来的基础上改，用 edit；确定整个换掉，先 read 再写。");

    // 电脑离线时不加这道拦，让原来的报错出来
    online = false;
    const offlineResult = await write.execute("3", { path: sharedFile, content: "override", computer: "workstation" });
    expect(offlineResult.isError).toBe(true);
    expect(resultText(offlineResult)).toContain("电脑 workstation 已离线");
    expect(resultText(offlineResult)).not.toContain("这次对话里还没看过");
  });

  it("沙箱容器模式下同样拦住没看过的文件，read 后放行", async () => {
    const fakeContainer: RemoteSandbox = {
      kind: "container",
      running: true,
      spawn: (file, args, options) => spawn(file, args, { cwd: options.cwd, env: { ...options.env, PATH: process.env.PATH }, stdio: [options.stdin ?? "ignore", "pipe", "pipe"] }),
      expose: async () => () => {},
      forward: async () => {},
      unforward: () => {},
      readFile: async (path) => readFileSync(path),
      writeFile: async () => { throw new Error("unused"); },
      remove: async () => { throw new Error("unused"); },
      copyIn: async () => { throw new Error("unused"); },
      copyOut: async () => { throw new Error("unused"); },
      tool: async (name, cwd, args, signal) => {
        const make = name === "write" ? createWriteToolDefinition : name === "edit" ? createEditToolDefinition : createReadToolDefinition;
        return await (make(cwd) as any).execute("sandbox", args, signal);
      },
      connect: async () => { throw new Error("unused"); },
      stop: async () => {},
    };
    const { read, write } = makeTools(dir, { sandbox: fakeContainer });
    const file = join(dir, "box.txt");
    writeFileSync(file, "a\nb\n");
    const blocked = await write.execute("1", { path: "box.txt", content: "c" });
    expect(blocked.isError).toBe(true);
    expect(resultText(blocked)).toBe("没有写：box.txt 已有 2 行，这次对话里还没看过。要在原来的基础上改，用 edit；确定整个换掉，先 read 再写。");

    await read.execute("2", { path: "box.txt" });
    const allowed = await write.execute("3", { path: "box.txt", content: "c" });
    expect(allowed.isError).toBeFalsy();
    expect(readFileSync(file, "utf8")).toBe("c");
  });

  it("通过助手会话（PiHost.open）生效：先拦后放，工具说明完整", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const workDir = join(hob.home, "assistants", "hob", "work");
      mkdirSync(workDir, { recursive: true });
      const target = join(workDir, "existing.txt");
      writeFileSync(target, "旧第一行\n旧第二行\n");

      const toolResults: string[] = [];
      let sawWriteDescription = "";
      hob.faux.setResponses([
        (ctx) => {
          sawWriteDescription = getCurrentTools(ctx.messages).find((tool) => tool.name === "write")?.description ?? "";
          return call("write", { path: "existing.txt", content: "直接盖掉" });
        },
        (ctx) => {
          const last = ctx.messages.at(-1);
          if (last?.role === "toolResult") toolResults.push(resultText(last));
          return call("read", { path: "existing.txt", limit: 1 });
        },
        (ctx) => {
          const last = ctx.messages.at(-1);
          if (last?.role === "toolResult") toolResults.push(resultText(last));
          return call("write", { path: "existing.txt", content: "看过再盖掉" });
        },
        (ctx) => {
          const last = ctx.messages.at(-1);
          if (last?.role === "toolResult") toolResults.push(resultText(last));
          return text("改好了。");
        },
      ]);

      await hob.runtime.router.send("hob", { text: "改一下 existing.txt" });
      await hob.runtime.router.waitIdle("hob");

      expect(sawWriteDescription).toContain(WRITE_READ_FIRST_NOTE);
      expect(toolResults[0]).toBe("没有写：existing.txt 已有 2 行，这次对话里还没看过。要在原来的基础上改，用 edit；确定整个换掉，先 read 再写。");
      expect(toolResults[1]).toContain("旧第一行");
      expect(toolResults[2]).toContain("Successfully wrote");
      expect(readFileSync(target, "utf8")).toBe("看过再盖掉");
    } finally {
      hob.close();
    }
  });
});
