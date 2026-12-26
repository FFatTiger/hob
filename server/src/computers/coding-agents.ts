// 电脑上装着的编程助手（Claude Code / Codex）：检测、安装官方 ACP 适配器、给出启动命令。
// 所有检测与安装都通过 link.spawn 在那台电脑上执行，不在连上时自动跑，也不存或打印登录命令的原始输出。
import type { CodingAgentAccess } from "../../../shared/computers.ts";
import { t } from "../../../shared/i18n.ts";
import { redactSensitiveText } from "../../../shared/redact.ts";
import { codexWithChatGpt as defaultCodexWithChatGpt } from "../../../shared/service.ts";
import type { ComputerLink } from "./hub.ts";

export interface CodingAgentSpec {
  readonly id: "claude" | "codex";
  readonly name: string;
  readonly pkg: string;
  readonly pkgVersion: string;
  readonly bin: string;
  readonly envVar: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly minVersion: string;
  readonly authArgs: readonly string[];
  readonly modes: Readonly<Record<CodingAgentAccess, string>>;
}

export const CODING_AGENTS: readonly CodingAgentSpec[] = [
  {
    id: "claude",
    name: "Claude Code",
    pkg: "@agentclientprotocol/claude-agent-acp",
    pkgVersion: "0.119.2",
    bin: "claude",
    envVar: "CLAUDE_CODE_EXECUTABLE",
    minVersion: "2.1.300",
    authArgs: ["auth", "status"],
    modes: { full: "bypassPermissions", ask: "default" },
  },
  {
    id: "codex",
    name: "Codex",
    pkg: "@agentclientprotocol/codex-acp",
    pkgVersion: "2.18.0",
    bin: "codex",
    envVar: "CODEX_PATH",
    extraEnv: { NO_BROWSER: "1" },
    minVersion: "0.166.0",
    authArgs: ["login", "status"],
    modes: { full: "agent-full-access", ask: "read-only" },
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

  // 登录命令的输出里含账号信息，只判断状态，不保存也不写日志
  const auth = await runOnComputer(link, exePath, spec.authArgs, timeoutMs);
  if (spec.id === "claude") {
    const loggedIn = !auth.error && !auth.timedOut && parseClaudeLoggedIn(auth.stdout);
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
  spec: CodingAgentSpec,
  timeoutMs: number,
): Promise<{ nodeVersion: string; major: number; entry: string | null }> {
  const res = await runOnComputer(link, "node", ["-e", INSPECT_ADAPTER_SCRIPT, spec.pkg, spec.pkgVersion], timeoutMs);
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

/** 在电脑的应用数据目录（coding-agents）安装指定适配器；已是目标版本则跳过，返回入口文件路径。 */
export async function install(
  link: ComputerLink,
  id: string,
  options: { timeoutMs?: number; installTimeoutMs?: number } = {},
): Promise<string> {
  const spec = codingAgentSpec(id);
  if (!spec) throw new Error(t("不支持的编程助手：{id}", { id }));
  if (link.info.platform === "win32") throw new Error(t("暂不支持在 Windows 电脑上使用编程助手。"));
  const checkTimeout = options.timeoutMs ?? COMMAND_TIMEOUT_MS;
  const before = await inspectAdapter(link, spec, checkTimeout);
  if (before.entry) return before.entry;

  const res = await runOnComputer(
    link,
    "npm",
    ["install", "--omit=optional", "--ignore-scripts", "--no-audit", "--no-fund", `${spec.pkg}@${spec.pkgVersion}`],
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
  const after = await inspectAdapter(link, spec, checkTimeout);
  if (!after.entry) {
    throw new Error(t("安装 {name} 连接组件后未找到入口文件。", { name: spec.name }));
  }
  return after.entry;
}

/** 启动任务时用：确认程序存在、版本和登录都正常，确保适配器已安装，返回 node 入口文件和额外环境变量。 */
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
  const file = await install(link, id, options);
  const env: Record<string, string> = {
    [spec.envVar]: probe.path,
    ...(spec.extraEnv ?? {}),
  };
  return {
    agent: spec,
    file,
    env,
    path: probe.path,
    ...(probe.version ? { version: probe.version } : {}),
  };
}
