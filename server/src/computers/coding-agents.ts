// 电脑上装着的编程助手（Claude Code、Codex、Antigravity CLI、pi）：检测、安装要用的适配器、给出启动命令。
// 所有检测与安装都通过 link.spawn 在那台电脑上执行，不在连上时自动跑，也不存或打印登录命令的原始输出。
import type { CodingAgentAccess } from "../../../shared/computers.ts";
import { t } from "../../../shared/i18n.ts";
import { redactSensitiveText } from "../../../shared/redact.ts";
import { codexWithChatGpt as defaultCodexWithChatGpt } from "../../../shared/service.ts";
import type { ComputerLink } from "./hub.ts";

export interface CodingAgentSpec {
  readonly id: "claude" | "codex" | "agy" | "pi";
  readonly name: string;
  readonly bin: string;
  readonly minVersion: string;
  /** 和它说话用的协议：acp 见 agent-session.ts，pi 是 pi 自带的 RPC，见 pi-session.ts */
  readonly protocol: "acp" | "pi";
  /** 自己不讲 ACP 的，要在那台电脑上装的适配器；env 是告诉适配器程序在哪的变量 */
  readonly adapter?: { readonly pkg: string; readonly version: string; readonly env: string; readonly extraEnv?: Readonly<Record<string, string>> };
  /** 自带协议的，用什么参数启动 */
  readonly args?: readonly string[];
  /** 完全访问要另加的启动参数 */
  readonly fullArgs?: readonly string[];
  /** 看登录状态的命令 */
  readonly authArgs?: readonly string[];
  /** 开会话后要切到的 ACP 模式；没写的那一档不用切 */
  readonly modes?: Readonly<Partial<Record<CodingAgentAccess, string>>>;
}

export const CODING_AGENTS: readonly CodingAgentSpec[] = [
  {
    id: "claude",
    name: "Claude Code",
    bin: "claude",
    minVersion: "2.1.300",
    protocol: "acp",
    adapter: { pkg: "@agentclientprotocol/claude-agent-acp", version: "0.119.2", env: "CLAUDE_CODE_EXECUTABLE" },
    authArgs: ["auth", "status"],
    modes: { full: "bypassPermissions", ask: "default" },
  },
  {
    id: "codex",
    name: "Codex",
    bin: "codex",
    minVersion: "0.166.0",
    protocol: "acp",
    adapter: { pkg: "@agentclientprotocol/codex-acp", version: "2.18.0", env: "CODEX_PATH", extraEnv: { NO_BROWSER: "1" } },
    authArgs: ["login", "status"],
    modes: { full: "agent-full-access", ask: "read-only" },
  },
  {
    // 1.5.28 起有 login --status，1.5.30 起 ACP 会照用户自己存的允许、禁止规则来
    id: "agy",
    name: "Antigravity CLI",
    bin: "agy",
    minVersion: "1.5.30",
    protocol: "acp",
    args: ["acp", "--process-per-session"],
    fullArgs: ["--dangerously-skip-permissions"],
    authArgs: ["login", "--status"],
    modes: { ask: "default" },
  },
  {
    id: "pi",
    name: "pi",
    bin: "pi",
    minVersion: "0.99.0",
    protocol: "pi",
    args: ["--mode", "rpc"],
  },
];

export const CODING_AGENTS_DATA_DIR = "coding-agents";
const COMMAND_TIMEOUT_MS = 20_000;
const INSTALL_TIMEOUT_MS = 180_000;
const MIN_NODE_MAJOR = 22;

export interface DetectedCodingAgent {
  id: CodingAgentSpec["id"];
  name: string;
  path: string;
  version?: string;
  problem?: string;
}

export interface CodingAgentCommand {
  agent: CodingAgentSpec;
  file: string;
  args: readonly string[];
  env: Record<string, string>;
  path: string;
  version?: string;
}

export function codingAgentSpec(id: string): CodingAgentSpec | undefined {
  return CODING_AGENTS.find((item) => item.id === id);
}

interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  error?: NodeJS.ErrnoException;
}

function runOnComputer(
  link: ComputerLink,
  file: string,
  args: readonly string[],
  timeoutMs = COMMAND_TIMEOUT_MS,
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = link.spawn(file, args, { cwd: "", env: {}, data: CODING_AGENTS_DATA_DIR });
    let stdout = "";
    let stderr = "";
    let done = false;
    let timedOut = false;
    const finish = (result: ExecResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
      finish({ code: null, stdout, stderr, timedOut: true });
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 64 * 1024) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-8 * 1024);
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      finish({ code: null, stdout, stderr, error });
    });
    child.once("close", (code) => {
      finish({ code, stdout, stderr, timedOut });
    });
  });
}

function parseSemver(text: string): string | undefined {
  return /(\d+\.\d+\.\d+)/.exec(text)?.[1];
}

function compareSemver(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function parseClaudeLoggedIn(stdout: string): boolean {
  const trimmed = stdout.trim();
  if (!trimmed) return false;
  try {
    const parsed = JSON.parse(trimmed) as { loggedIn?: unknown };
    return parsed?.loggedIn === true;
  } catch {
    const match = /\{[\s\S]*\}/.exec(trimmed);
    if (!match) return false;
    try {
      const parsed = JSON.parse(match[0]) as { loggedIn?: unknown };
      return parsed?.loggedIn === true;
    } catch {
      return false;
    }
  }
}

async function probeAgent(
  link: ComputerLink,
  spec: CodingAgentSpec,
  options: { codexWithChatGpt?: boolean; timeoutMs?: number } = {},
): Promise<DetectedCodingAgent | undefined> {
  const timeoutMs = options.timeoutMs ?? COMMAND_TIMEOUT_MS;
  const located = await runOnComputer(link, "sh", ["-c", `command -v ${spec.bin}`], timeoutMs);
  if (located.error || located.timedOut || located.code !== 0) return undefined;
  const exePath = located.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
  if (!exePath) return undefined;

  const ver = await runOnComputer(link, exePath, ["--version"], timeoutMs);
  const version = !ver.error && !ver.timedOut ? parseSemver(`${ver.stdout}\n${ver.stderr}`) : undefined;
  if (version && compareSemver(version, spec.minVersion) < 0) {
    return {
      id: spec.id,
      name: spec.name,
      path: exePath,
      version,
      problem: t("版本过旧，请更新到 {version} 或更高版本", { version: spec.minVersion }),
    };
  }

  // pi 用的是用户自己配的模型服务，没有登录这一说；配没配好，开会话时才知道
  if (!spec.authArgs) return { id: spec.id, name: spec.name, path: exePath, ...(version ? { version } : {}) };
  // 登录命令的输出里含账号信息，只判断状态，不保存也不写日志
  const auth = await runOnComputer(link, exePath, spec.authArgs, timeoutMs);
  if (spec.id !== "codex") {
    const loggedIn = !auth.error && !auth.timedOut && (spec.id === "claude" ? parseClaudeLoggedIn(auth.stdout) : auth.code === 0);
    return {
      id: spec.id,
      name: spec.name,
      path: exePath,
      ...(version ? { version } : {}),
      ...(loggedIn ? {} : { problem: t("未登录，请先在该电脑上登录") }),
    };
  }

  // Codex 接自己的接口地址时不需要登录，这条命令仍说没登录；真没登录时开始任务会报出来，这里不拦
  const allowChatGpt = options.codexWithChatGpt ?? defaultCodexWithChatGpt;
  const mayUseChatGpt = Boolean(auth.error || auth.timedOut) || /\bchatgpt\b/i.test(`${auth.stdout}\n${auth.stderr}`);
  if (mayUseChatGpt && !allowChatGpt) {
    return {
      id: spec.id,
      name: spec.name,
      path: exePath,
      ...(version ? { version } : {}),
      problem: t("此服务不支持用 ChatGPT 账号登录的 Codex"),
    };
  }
  return {
    id: spec.id,
    name: spec.name,
    path: exePath,
    ...(version ? { version } : {}),
  };
}

/** 检测这台电脑上安装了哪些受支持的编程助手以及是否可用。Windows 暂不支持，返回空。 */
export async function detect(
  link: ComputerLink,
  options: { codexWithChatGpt?: boolean; timeoutMs?: number } = {},
): Promise<DetectedCodingAgent[]> {
  if (link.info.platform === "win32") return [];
  const results = await Promise.all(CODING_AGENTS.map((spec) => probeAgent(link, spec, options)));
  return results.filter((item): item is DetectedCodingAgent => Boolean(item));
}

const INSPECT_ADAPTER_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const [pkg, want] = process.argv.slice(1);
const nodeVersion = process.versions.node;
const major = Number(nodeVersion.split(".")[0]);
if (!fs.existsSync("package.json")) fs.writeFileSync("package.json", '{"private":true}\\n');
let entry = null;
try {
  const pkgPath = path.resolve("node_modules", pkg, "package.json");
  const data = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  if (data.version === want) {
    const bin = typeof data.bin === "string"
      ? data.bin
      : (data.bin && typeof data.bin === "object" ? Object.values(data.bin)[0] : data.main);
    if (typeof bin === "string" && bin) {
      const candidate = path.resolve("node_modules", pkg, bin);
      if (fs.existsSync(candidate)) entry = candidate;
    }
  }
} catch {}
process.stdout.write(JSON.stringify({ nodeVersion, major, entry }));
`.trim();

async function inspectAdapter(
  link: ComputerLink,
  adapter: NonNullable<CodingAgentSpec["adapter"]>,
  timeoutMs: number,
): Promise<{ nodeVersion: string; major: number; entry: string | null }> {
  const res = await runOnComputer(link, "node", ["-e", INSPECT_ADAPTER_SCRIPT, adapter.pkg, adapter.version], timeoutMs);
  if (res.error?.code === "ENOENT") {
    throw new Error(t("这台电脑上找不到 node，请安装 Node.js {min} 或更高版本。", { min: MIN_NODE_MAJOR }));
  }
  if (res.timedOut) throw new Error(t("检查连接组件超时，请稍后重试。"));
  if (res.error) throw new Error(res.error.message);
  if (res.code !== 0) {
    const detail = redactSensitiveText(res.stderr.trim(), undefined, true).slice(-500);
    throw new Error(detail || t("检查连接组件失败（退出码 {code}）。", { code: String(res.code ?? "") }));
  }
  const parsed = JSON.parse(res.stdout.trim()) as { nodeVersion: string; major: number; entry: string | null };
  if (!Number.isFinite(parsed.major) || parsed.major < MIN_NODE_MAJOR) {
    throw new Error(t("这台电脑上的 Node.js 版本过旧（{version}），需要 Node.js {min} 或更高版本。", { version: parsed.nodeVersion, min: MIN_NODE_MAJOR }));
  }
  return parsed;
}

/** 在电脑的应用数据目录（coding-agents）安装它的适配器，返回入口文件路径；已是目标版本就跳过，不用适配器的什么都不做。 */
export async function install(
  link: ComputerLink,
  id: string,
  options: { timeoutMs?: number; installTimeoutMs?: number } = {},
): Promise<string | undefined> {
  const spec = codingAgentSpec(id);
  if (!spec) throw new Error(t("不支持的编程助手：{id}", { id }));
  if (link.info.platform === "win32") throw new Error(t("暂不支持在 Windows 电脑上使用编程助手。"));
  const { adapter } = spec;
  if (!adapter) return undefined;
  const checkTimeout = options.timeoutMs ?? COMMAND_TIMEOUT_MS;
  const before = await inspectAdapter(link, adapter, checkTimeout);
  if (before.entry) return before.entry;

  const res = await runOnComputer(
    link,
    "npm",
    ["install", "--omit=optional", "--ignore-scripts", "--no-audit", "--no-fund", `${adapter.pkg}@${adapter.version}`],
    options.installTimeoutMs ?? INSTALL_TIMEOUT_MS,
  );
  if (res.error?.code === "ENOENT") {
    throw new Error(t("这台电脑上找不到 npm，无法安装连接组件。"));
  }
  if (res.timedOut) {
    throw new Error(t("安装 {name} 连接组件超时，请检查该电脑的网络后重试。", { name: spec.name }));
  }
  if (res.error) {
    throw new Error(t("安装 {name} 连接组件失败：{reason}", { name: spec.name, reason: redactSensitiveText(res.error.message, undefined, true) }));
  }
  if (res.code !== 0) {
    const detail = redactSensitiveText((res.stderr || res.stdout).trim(), undefined, true).slice(-1000);
    throw new Error(t("安装 {name} 连接组件失败：{reason}", { name: spec.name, reason: detail || `exit ${res.code}` }));
  }
  const after = await inspectAdapter(link, adapter, checkTimeout);
  if (!after.entry) {
    throw new Error(t("安装 {name} 连接组件后未找到入口文件。", { name: spec.name }));
  }
  return after.entry;
}

/** 启动任务时用：确认程序存在、版本和登录都正常，适配器已安装，返回怎么启动它。 */
export async function command(
  link: ComputerLink,
  id: string,
  options: { codexWithChatGpt?: boolean; timeoutMs?: number; installTimeoutMs?: number } = {},
): Promise<CodingAgentCommand> {
  const spec = codingAgentSpec(id);
  if (!spec) throw new Error(t("不支持的编程助手：{id}", { id }));
  if (link.info.platform === "win32") throw new Error(t("暂不支持在 Windows 电脑上使用编程助手。"));
  const probe = await probeAgent(link, spec, options);
  if (!probe) throw new Error(t("电脑上找不到 {name}，请先在该电脑上安装后再试。", { name: spec.name }));
  if (probe.problem) throw new Error(`${spec.name}：${probe.problem}`);
  const entry = await install(link, id, options);
  const { adapter } = spec;
  return {
    agent: spec,
    file: entry ? "node" : probe.path,
    args: entry ? [entry] : spec.args ?? [],
    env: adapter ? { [adapter.env]: probe.path, ...adapter.extraEnv } : {},
    path: probe.path,
    ...(probe.version ? { version: probe.version } : {}),
  };
}
