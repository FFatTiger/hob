// 保护已有内容的文件不被 write 整份盖掉：本会话里还没用 read、edit、write 成功碰过的非空文件，先拦下来让模型看一眼再决定。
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
import type { Sandbox } from "./sandbox/index.ts";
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

/** 这个文件已经有内容了吗。看不成（离线、没权限）就抛错，由调用处放行，让原工具报真错。 */
async function hasContent(target: ResolvedTarget, sandbox: Sandbox): Promise<boolean> {
  if (target.link) {
    const info = await target.link.stat(target.path);
    return info.kind === "file" && Boolean(info.size);
  }
  if (sandbox.kind !== "container") {
    const info = await stat(target.path);
    return info.isFile() && info.size > 0;
  }
  const child = sandbox.spawn("sh", ["-c", '[ -f "$1" ] && [ -s "$1" ]', "sh", target.path], { cwd: "/", env: {} });
  return await new Promise((done, fail) => { child.on("error", fail); child.on("close", (code) => done(code === 0)); });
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
          let filled = false;
          try {
            target = probe?.place === HOB_SIDE
              ? probe
              : await resolveTarget(args ?? {}, baseCwd, options.sandbox, options.computers, true, options.writeGuard?.home);
            filled = Boolean(target && !touched.has(target.key)) && await hasContent(target!, options.sandbox);
          } catch {
            // 看文件状态失败（比如电脑离线、权限不足）：不加这道拦，让原工具报真错
          }
          if (filled) {
            return {
              content: [{ type: "text" as const, text: `没有写：${target!.name} 已经有内容，这次对话里还没看过。要在原来的基础上改，用 edit；确定整个换掉，先 read 再写。` }],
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
