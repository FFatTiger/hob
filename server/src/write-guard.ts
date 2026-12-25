// 保护已有内容的文件不被 write 整份盖掉：本会话里还没用 read、edit、write 成功碰过的非空文件，先拦下来让模型看一眼再决定。
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, posix, resolve } from "node:path";
import {
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { HOB_SIDE, slashPath } from "../../shared/computers.ts";
import type { ComputerLink } from "./computers/hub.ts";
import { locate, type SessionComputers } from "./computers/session-tools.ts";
import type { RemoteSandbox, Sandbox } from "./sandbox/index.ts";
import { writablePath } from "./write-protection.ts";

type AnyTool = ToolDefinition<any, any>;

const GUARDED_TOOLS: Record<"read" | "edit" | "write", (cwd: string) => AnyTool> = {
  read: createReadToolDefinition as (cwd: string) => AnyTool,
  edit: createEditToolDefinition as (cwd: string) => AnyTool,
  write: createWriteToolDefinition as (cwd: string) => AnyTool,
};

export const WRITE_READ_FIRST_NOTE = "已有内容的文件先 read 过才能整个写。";

export interface UnreadWriteGuardOptions {
  sandbox: Sandbox;
  computers?: SessionComputers;
  writeGuard?: { home: string; roots: () => string[] };
  touched?: Set<string>;
}

interface ResolvedTarget {
  place: string;
  path: string;
  key: string;
  name: string;
  link?: ComputerLink;
}

function countBufferLines(buf: Buffer): number | undefined {
  if (buf.length === 0) return undefined;
  let newlines = 0;
  for (let i = 0; i < buf.length; i++) if (buf[i] === 0x0a) newlines++;
  return buf[buf.length - 1] === 0x0a ? newlines : newlines + 1;
}

async function localFileLines(path: string, signal?: AbortSignal): Promise<number | undefined> {
  const info = await stat(path);
  if (!info.isFile() || info.size === 0) return undefined;
  return await new Promise<number | undefined>((done, fail) => {
    const stream = createReadStream(path);
    let newlines = 0;
    let last = -1;
    const abort = () => { stream.destroy(new Error("aborted")); };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    stream.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      if (!buf.length) return;
      for (let i = 0; i < buf.length; i++) if (buf[i] === 0x0a) newlines++;
      last = buf[buf.length - 1]!;
    });
    stream.on("error", (error) => { signal?.removeEventListener("abort", abort); fail(error); });
    stream.on("end", () => {
      signal?.removeEventListener("abort", abort);
      done(last === -1 ? undefined : last === 0x0a ? newlines : newlines + 1);
    });
  });
}

async function sandboxFileLines(sandbox: RemoteSandbox, path: string, signal?: AbortSignal): Promise<number | undefined> {
  const child = sandbox.spawn("sh", ["-c", 'if [ -f "$1" ] && [ -s "$1" ]; then awk "END{print NR}" "$1"; fi', "sh", path], { cwd: "/", env: {} });
  let out = "";
  const abort = () => { child.kill("SIGKILL"); };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  child.stdout?.on("data", (chunk: Buffer) => { out += chunk.toString(); });
  try {
    const code = await new Promise<number | null>((done, fail) => {
      child.on("error", fail);
      child.on("close", (value) => done(value));
    });
    if (code !== 0) return undefined;
    const lines = Number(out.trim());
    return Number.isInteger(lines) && lines > 0 ? lines : undefined;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

async function computerFileLines(link: ComputerLink, path: string): Promise<number | undefined> {
  const info = await link.stat(path);
  if (info.kind !== "file" || !info.size) return undefined;
  return countBufferLines(await link.readFile(path));
}

async function resolveTarget(
  args: Record<string, unknown>,
  baseCwd: string,
  sandbox: Sandbox,
  computers?: SessionComputers,
  needLink = false,
  writeGuardHome?: string,
): Promise<ResolvedTarget | undefined> {
  const rawPath = typeof args?.path === "string" ? args.path : undefined;
  if (!rawPath) return undefined;
  const computerArg = typeof args?.computer === "string" ? args.computer : undefined;
  const at = computers ? locate(computers, rawPath, computerArg) : { computer: undefined, path: rawPath };
  if (!at.computer || at.computer === HOB_SIDE) {
    let stripped = at.path.replace(/^@/, "");
    const homeDir = sandbox.kind === "container" ? writeGuardHome : homedir();
    if (homeDir) {
      if (stripped === "~") stripped = homeDir;
      else if (stripped.startsWith("~/")) stripped = join(homeDir, stripped.slice(2));
    }
    const abs = resolve(baseCwd, stripped);
    return { place: HOB_SIDE, path: abs, key: `${HOB_SIDE}\0${abs}`, name: basename(abs) };
  }
  const stripped = at.path.replace(/^@/, "");
  const view = computers!.list.find((item) => item.id === at.computer);
  let knownHome = view?.home;
  const boundDir = at.computer === computers!.bound?.computer ? slashPath(computers!.bound.path) : undefined;
  const isWin = view?.platform === "win32" || /^\/[A-Za-z]:/.test(boundDir ?? "");
  let normalized = slashPath(isWin ? stripped.replaceAll("\\", "/") : stripped);
  const needsHome = normalized === "~" || normalized.startsWith("~/");
  const isAbs = normalized.startsWith("/");
  let link: ComputerLink | undefined;
  if (needLink || (needsHome && !knownHome) || (!isAbs && !boundDir && !knownHome)) {
    link = await computers!.use(at.computer);
    knownHome = link.info.home;
    if (link.info.platform === "win32") normalized = slashPath(stripped.replaceAll("\\", "/"));
  }
  if (needsHome && knownHome) {
    const home = slashPath(knownHome);
    normalized = normalized === "~" ? home : posix.join(home, normalized.slice(2));
  }
  const dir = boundDir ?? (knownHome ? slashPath(knownHome) : "/");
  const abs = posix.resolve(dir, normalized);
  const keyPath = /^\/[A-Za-z]:(?:\/|$)/.test(abs) ? abs.toLowerCase() : abs;
  return { place: at.computer, path: abs, key: `${at.computer}\0${keyPath}`, name: posix.basename(abs), ...(link ? { link } : {}) };
}

/**
 * 装在会话最外层（本机、沙箱容器、用户的电脑共用一份）：
 * - 记录这个会话里 read、edit、write 成功碰过的归一后绝对路径（按执行位置分开）。
 * - write 遇到还没碰过的已有非空文件时拦下不写；看文件状态失败（比如电脑离线）不拦，交给原工具报真错。
 */
export function guardUnreadWrite(
  tools: AnyTool[],
  names: string[],
  cwd: string,
  options: UnreadWriteGuardOptions,
): AnyTool[] {
  if (!names.includes("write")) return tools;
  const touched = options.touched ?? new Set<string>();
  const wrapped = names.filter((name): name is keyof typeof GUARDED_TOOLS => name in GUARDED_TOOLS);
  const wrap = (name: keyof typeof GUARDED_TOOLS, base: AnyTool): AnyTool => ({
    ...base,
    ...(name === "write" ? { description: `${base.description} ${WRITE_READ_FIRST_NOTE}` } : {}),
    execute: async (id, args: Record<string, unknown>, signal, onUpdate, ctx) => {
      const baseCwd = ctx?.cwd || cwd;
      let target: ResolvedTarget | undefined;
      if (name === "write") {
        // 先检查受保护的数据目录，免得引导模型去 read 凭据/内部文件再写
        let probe: ResolvedTarget | undefined;
        try {
          probe = await resolveTarget(args ?? {}, baseCwd, options.sandbox, options.computers, false, options.writeGuard?.home);
        } catch {
          probe = undefined;
        }
        if (probe && probe.place === HOB_SIDE && options.writeGuard) {
          writablePath(options.writeGuard.home, options.writeGuard.roots(), probe.path);
        }
        if (!probe || !touched.has(probe.key)) {
          let lines: number | undefined;
          try {
            target = probe?.place === HOB_SIDE
              ? probe
              : await resolveTarget(args ?? {}, baseCwd, options.sandbox, options.computers, true, options.writeGuard?.home);
            if (target && !touched.has(target.key)) {
              lines = target.place !== HOB_SIDE
                ? await computerFileLines(target.link!, target.path)
                : options.sandbox.kind === "container"
                  ? await sandboxFileLines(options.sandbox, target.path, signal)
                  : await localFileLines(target.path, signal);
            }
          } catch {
            // 看文件状态失败（比如电脑离线、权限不足）：不加这道拦，让原工具报真错
            lines = undefined;
          }
          if (target && lines !== undefined) {
            return {
              content: [{ type: "text" as const, text: `没有写：${target.name} 已有 ${lines} 行，这次对话里还没看过。要在原来的基础上改，用 edit；确定整个换掉，先 read 再写。` }],
              details: undefined,
              isError: true,
            };
          }
        } else {
          target = probe;
        }
      }
      const result = await base.execute(id, args, signal, onUpdate, ctx);
      if (!result?.isError) {
        try {
          target ??= await resolveTarget(args ?? {}, baseCwd, options.sandbox, options.computers, false, options.writeGuard?.home);
          if (target) touched.add(target.key);
        } catch {
          // 路径解析失败时忽略记录
        }
      }
      return result;
    },
  });
  return [
    ...tools.filter((tool) => !wrapped.includes(tool.name as keyof typeof GUARDED_TOOLS)),
    ...wrapped.map((name) => wrap(name, tools.findLast((tool) => tool.name === name) ?? GUARDED_TOOLS[name](cwd))),
  ];
}
