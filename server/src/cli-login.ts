// hob login / hob logout：通过浏览器（多用户 PKCE）或密码（单用户）登录 Hob 服务器，令牌保存在 ~/.hob-login.json。
import { createHash, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { hostname } from "node:os";
import { createInterface } from "node:readline";
import type { AppSession, AuthInfo } from "../../shared/accounts.ts";
import {
  deleteSavedLogin,
  describeNetworkError,
  readLocalConfigSnapshot,
  readSavedLogin,
  writeSavedLogin,
} from "./cli-client.ts";
import { checkAddress } from "./computers/cli-connect.ts";
import { isPublicAddress } from "./sandbox/public-address.ts";

const CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
const cleanText = (text: string): string => text.replace(CONTROL_CHARS, "");

export interface RunLoginOptions {
  home: string;
  version: string;
  address?: string;
  env?: NodeJS.ProcessEnv;
  stdinIsTTY?: boolean;
  stdinText?: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  promptLine?: (question: string) => Promise<string>;
  promptSecret?: (question: string) => Promise<string>;
  fetchImpl?: typeof fetch;
}

export interface RunLogoutOptions {
  env?: NodeJS.ProcessEnv;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  fetchImpl?: typeof fetch;
}

/** 补全省略的协议（本机和内网用 http，其余用 https），再沿用 checkAddress 校验地址安全性。 */
export function normalizeLoginAddress(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("服务地址不能为空。");
  let candidate = trimmed;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    let probe: URL;
    try {
      probe = new URL(`http://${trimmed}`);
    } catch {
      throw new Error(`地址无效：${trimmed}`);
    }
    const host = probe.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const isLocalOrPrivate = host === "localhost" || host.endsWith(".local") || (isIP(host) > 0 && !isPublicAddress(host));
    candidate = `${isLocalOrPrivate ? "http" : "https"}://${trimmed}`;
  }
  try {
    return checkAddress(candidate);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("地址无效：")) throw new Error(`地址无效：${trimmed}`);
    throw new Error(message);
  }
}

async function readSingleLine(stream: NodeJS.ReadableStream): Promise<string> {
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  return await new Promise<string>((resolve) => {
    let settled = false;
    const finish = (line: string) => {
      if (settled) return;
      settled = true;
      rl.close();
      resolve(line);
    };
    rl.once("line", (line) => finish(line));
    rl.once("close", () => finish(""));
  });
}

async function defaultPromptSecret(question: string, stdout: (text: string) => void): Promise<string> {
  stdout(question);
  const stdin = process.stdin;
  const wasRaw = Boolean(stdin.isRaw);
  stdin.setRawMode?.(true);
  stdin.resume();
  return await new Promise<string>((resolve, reject) => {
    let value = "";
    const cleanup = () => {
      stdin.off("data", onData);
      stdin.setRawMode?.(wasRaw);
      stdin.pause();
    };
    const onData = (buf: Buffer) => {
      const chunk = buf.toString("utf8");
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          cleanup();
          stdout("\n");
          resolve(value);
          return;
        }
        if (ch === "\u0003") {
          cleanup();
          stdout("\n");
          reject(new Error("已取消登录。"));
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          value = value.slice(0, -1);
        } else if (ch >= " ") {
          value += ch;
        }
      }
    };
    stdin.on("data", onData);
  });
}

function parseJsonSafe(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    return undefined;
  } catch {
    return undefined;
  }
}

async function readServerError(response: Response): Promise<string> {
  const body = parseJsonSafe(await response.text().catch(() => ""));
  if (typeof body?.error === "string" && body.error.trim()) return cleanText(body.error.trim());
  return `HTTP ${response.status}`;
}

export async function runLogin(options: RunLoginOptions): Promise<number> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const stdinIsTTY = options.stdinIsTTY ?? Boolean(process.stdin.isTTY);

  // 决定登录目标地址：参数 > 上次登录 > 本机 config.json > 报用法
  let targetUrl: string;
  if (options.address !== undefined) {
    try {
      targetUrl = normalizeLoginAddress(options.address);
    } catch (error) {
      options.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  } else {
    const saved = readSavedLogin(env);
    if (saved?.url) {
      targetUrl = saved.url;
    } else {
      const localConfig = readLocalConfigSnapshot(options.home, env);
      if (localConfig.exists && localConfig.valid) {
        targetUrl = localConfig.url.replace(/\/+$/, "");
      } else {
        options.stderr("请指定要登录的 Hob 地址。用法：hob login <地址>（例如 hob login https://hob.example.com）\n");
        return 1;
      }
    }
  }

  let infoResponse: Response;
  try {
    infoResponse = await fetchImpl(`${targetUrl}/api/auth/info`, {
      method: "GET",
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    options.stderr(`无法连接 ${targetUrl}：${describeNetworkError(error)}\n`);
    return 1;
  }

  const infoRaw = await infoResponse.text().catch(() => "");
  const infoDoc = parseJsonSafe(infoRaw);
  const mode = infoDoc?.mode;
  if (!infoResponse.ok || (mode !== "single" && mode !== "multi") || typeof infoDoc?.serverVersion !== "string") {
    options.stderr(`${targetUrl} 不是有效的 Hob 服务器，或版本过旧（HTTP ${infoResponse.status}）。\n`);
    return 1;
  }
  const info = infoDoc as unknown as AuthInfo;

  const device = { name: hostname(), appVersion: options.version };

  if (info.mode === "single") {
    let password: string;
    try {
      if (options.promptSecret) {
        password = await options.promptSecret("请输入密码：");
      } else if (options.stdinText !== undefined) {
        password = options.stdinText.split(/\r?\n/, 1)[0] ?? "";
      } else if (stdinIsTTY) {
        password = await defaultPromptSecret("请输入密码：", options.stdout);
      } else {
        password = await readSingleLine(process.stdin);
      }
    } catch (error) {
      options.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
    if (!password) {
      options.stderr("密码不能为空。\n");
      return 1;
    }

    let reply: Response;
    try {
      reply = await fetchImpl(`${targetUrl}/api/auth/app/password`, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password, device }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      options.stderr(`登录失败：无法连接 ${targetUrl}（${describeNetworkError(error)}）。\n`);
      return 1;
    }

    if (!reply.ok) {
      options.stderr(`登录失败：${await readServerError(reply)}\n`);
      return 1;
    }

    const session = parseJsonSafe(await reply.text().catch(() => "")) as Partial<AppSession> | undefined;
    if (typeof session?.token !== "string" || !session.token) {
      options.stderr(`登录失败：${targetUrl} 返回的登录响应无效。\n`);
      return 1;
    }

    writeSavedLogin({ url: targetUrl, token: session.token }, env);
    options.stdout(`已登录 ${targetUrl}。之后的 hob 命令默认连接该服务器，运行 hob logout 退出。\n`);
    return 0;
  }

  // 多用户
  if (!info.cliLogin) {
    options.stderr("服务器版本较旧，暂不支持命令行登录。请将服务器升级到 2.0.1 或以上。\n");
    return 1;
  }

  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(16).toString("base64url");
  const startUrl = `${targetUrl}/api/auth/app/start?client=cli&challenge=${challenge}&state=${state}`;

  options.stdout(`在浏览器中打开以下链接并登录：\n\n  ${startUrl}\n\n`);
  const codePrompt = "将网页上显示的代码粘贴到这里：";
  let rawCode: string;
  if (options.promptLine) {
    rawCode = await options.promptLine(codePrompt);
  } else if (options.stdinText !== undefined) {
    options.stdout(codePrompt);
    rawCode = options.stdinText.split(/\r?\n/, 1)[0] ?? "";
  } else {
    options.stdout(codePrompt);
    rawCode = await readSingleLine(process.stdin);
  }
  const code = rawCode.trim();
  if (!code) {
    options.stderr("未输入代码，已取消登录。\n");
    return 1;
  }

  let tokenResponse: Response;
  try {
    tokenResponse = await fetchImpl(`${targetUrl}/api/auth/app/token`, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, verifier, device }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    options.stderr(`登录失败：无法连接 ${targetUrl}（${describeNetworkError(error)}）。\n`);
    return 1;
  }

  if (!tokenResponse.ok) {
    options.stderr(`登录失败：${await readServerError(tokenResponse)}\n`);
    return 1;
  }

  const session = parseJsonSafe(await tokenResponse.text().catch(() => "")) as Partial<AppSession> | undefined;
  if (typeof session?.token !== "string" || !session.token) {
    options.stderr(`登录失败：${targetUrl} 返回的登录响应无效。\n`);
    return 1;
  }

  const email = typeof session.user?.email === "string" ? cleanText(session.user.email.trim()) : undefined;
  writeSavedLogin({ url: targetUrl, token: session.token, ...(email !== undefined ? { email } : {}) }, env);
  options.stdout(`已登录 ${targetUrl}${email ? `（${email}）` : ""}。之后的 hob 命令默认连接该服务器，运行 hob logout 退出。\n`);
  return 0;
}

export async function runLogout(options: RunLogoutOptions): Promise<number> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const saved = readSavedLogin(env);
  if (!saved) {
    options.stdout("尚未登录。\n");
    return 0;
  }

  let notified = false;
  try {
    const response = await fetchImpl(`${saved.url}/api/logout`, {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: `Bearer ${saved.token}`,
        "content-type": "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(10_000),
    });
    // 200 或 401（服务器上会话本来就已经失效）都说明不需要再到设备列表里退出
    notified = response.ok || response.status === 401;
  } catch {
    notified = false;
  }

  deleteSavedLogin(env);

  if (notified) {
    options.stdout(`已退出 ${saved.url}。\n`);
  } else if (saved.email !== undefined) {
    options.stdout("已删除本机的登录信息，但未能通知服务器。可在 设置 → 账号 → 已登录的设备 中退出这台设备。\n");
  } else {
    options.stdout("已删除本机的登录信息，但未能通知服务器。\n");
  }
  return 0;
}
