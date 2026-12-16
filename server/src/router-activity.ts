import { t } from "../../shared/i18n.ts";
import { commandSummary } from "../../shared/command.ts";
import { redactWebhookSecrets } from "../../shared/redact.ts";
import { basename } from "node:path";
import { memoryRegistry, type MemoryRegistry } from "./memory/registry.ts";
import { browserCommandLabel, desktopFilesLabel, desktopScreenLabel, mcpToolDisplay, shellWords } from "./transcript.ts";
import { desktopActionLabel, desktopScreenshotLabel, desktopWindowLabel } from "./desktop-windows.ts";

const GIT_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"]);
const NODE_VALUE_FLAGS = new Set(["-r", "--require", "--import", "--loader", "--env-file", "-C", "--conditions"]);
const CURL_VALUE_FLAGS = new Set([
  "-X", "--request", "-H", "--header", "-d", "--data", "--data-raw", "--data-binary", "--data-urlencode", "--json",
  "-F", "--form", "-u", "--user", "-A", "--user-agent", "-e", "--referer", "-b", "--cookie", "-c", "--cookie-jar",
  "-o", "--output", "-w", "--write-out", "-m", "--max-time", "--connect-timeout", "-x", "--proxy", "-U", "--proxy-user",
  "-T", "--upload-file", "-K", "--config", "-r", "--range", "--resolve", "--cacert", "--cert", "--key", "-E",
  "--retry", "--retry-delay", "--interface", "--limit-rate",
]);
const WGET_VALUE_FLAGS = new Set([
  "-O", "--output-document", "-P", "--directory-prefix", "-o", "--output-file", "-a", "--append-output",
  "-T", "--timeout", "-t", "--tries", "-U", "--user-agent", "--header", "--post-data", "--post-file",
  "--user", "--password", "--http-user", "--http-password", "-i", "--input-file", "--limit-rate", "-e", "--execute",
]);

function firstPositional(words: string[], from: number): string | undefined {
  for (let i = from; i < words.length; i++) {
    if (words[i] === "--") return words[i + 1];
    if (!words[i].startsWith("-")) return words[i];
  }
  return undefined;
}

function scriptFile(bin: string, words: string[]): string | undefined {
  if (bin === "python" || bin === "python3") {
    let i = 1;
    while (i < words.length && words[i].startsWith("-")) {
      const flag = words[i];
      if (flag === "--") { i += 1; break; }
      if (flag === "-c" || flag === "-m") return undefined;
      i += flag === "-W" || flag === "-X" ? 2 : 1;
    }
    const target = words[i];
    return target && /\.py$/i.test(target) ? target : undefined;
  }
  if (bin === "node") {
    let i = 1;
    while (i < words.length && words[i].startsWith("-")) {
      const flag = words[i];
      if (flag === "--") { i += 1; break; }
      if (flag === "-e" || flag === "--eval" || flag === "-p" || flag === "--print") return undefined;
      i += NODE_VALUE_FLAGS.has(flag) ? 2 : 1;
    }
    const target = words[i];
    return target && /\.(?:[cm]?js|[cm]?ts)$/i.test(target) ? target : undefined;
  }
  if (bin === "bash" || bin === "sh") {
    let i = 1;
    while (i < words.length && (words[i].startsWith("-") || words[i].startsWith("+"))) {
      const flag = words[i];
      if (flag === "--") { i += 1; break; }
      if (/^-[a-zA-Z]*c/.test(flag)) return undefined;
      i += flag === "-o" || flag === "+o" || /^-[a-zA-Z]*o$/.test(flag) ? 2 : 1;
    }
    const target = words[i];
    return target && /\.sh$/i.test(target) ? target : undefined;
  }
  return undefined;
}

function urlHost(raw: string): string | undefined {
  if (!raw || raw.startsWith("$") || raw.startsWith("/") || raw.startsWith(".")) return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  try {
    const host = new URL(withScheme).hostname;
    if (!host || /[$%{}]/.test(host)) return undefined;
    if (withScheme !== raw && !host.includes(".") && host !== "localhost") return undefined;
    return host;
  } catch {
    return undefined;
  }
}

function requestHost(bin: "curl" | "wget", words: string[]): string | undefined {
  const valueFlags = bin === "curl" ? CURL_VALUE_FLAGS : WGET_VALUE_FLAGS;
  for (let i = 1; i < words.length; i++) {
    const word = words[i];
    if (bin === "curl" && word === "--url" && words[i + 1]) return urlHost(words[i + 1]);
    if (bin === "curl" && word.startsWith("--url=")) return urlHost(word.slice("--url=".length));
    if (word === "--") return urlHost(words[i + 1] ?? "");
    if (valueFlags.has(word)) { i += 1; continue; }
    if (word.startsWith("-")) continue;
    const host = urlHost(word);
    if (host) return host;
  }
  return undefined;
}

/** 识别常见命令的用途；认不出来时返回 undefined，交回原命令展示。 */
function bashCommandLabel(command: string, withValue: (label: string, text: string) => string): string | undefined {
  const firstLine = commandSummary(command).replace(/\\\r?\n/g, " ").split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (!firstLine) return undefined;
  const allWords = shellWords(firstLine);
  const opIndex = allWords.findIndex((word) => word === "&&" || word === "||" || word === "|" || word === ";");
  const segment = opIndex >= 0 ? allWords.slice(0, opIndex) : allWords;
  let start = 0;
  while (start < segment.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(segment[start])) start += 1;
  const words = segment.slice(start);
  if (!words.length) return undefined;
  const bin = basename(words[0]);

  if (bin === "git") {
    let i = 1;
    while (i < words.length && words[i].startsWith("-")) {
      i += GIT_VALUE_FLAGS.has(words[i]) ? 2 : 1;
    }
    const sub = words[i]?.replace(/;+$/, "");
    return sub && /^[a-z][a-z0-9-]*$/i.test(sub) ? `Git · ${sub}` : undefined;
  }
  if (
    bin === "pytest"
    || bin === "vitest"
    || (bin === "npm" && (words[1] === "test" || (words[1] === "run" && Boolean(words[2]?.startsWith("test")))))
    || (bin === "pnpm" && (words[1] === "test" || words[1] === "vitest" || (words[1] === "run" && Boolean(words[2]?.startsWith("test"))) || (words[1] === "exec" && words[2] === "vitest")))
    || (bin === "npx" && firstPositional(words, 1) === "vitest")
    || ((bin === "python" || bin === "python3") && words[1] === "-m" && words[2] === "pytest")
    || (bin === "go" && words[1] === "test")
    || (bin === "cargo" && words[1] === "test")
  ) return t("跑测试");
  if (
    (bin === "npm" && (words[1] === "install" || words[1] === "i" || words[1] === "ci"))
    || (bin === "pnpm" && (words[1] === "install" || words[1] === "i"))
    || ((bin === "pip" || bin === "pip3") && words[1] === "install")
    || ((bin === "python" || bin === "python3") && words[1] === "-m" && words[2] === "pip" && words[3] === "install")
  ) return t("安装依赖");
  const script = scriptFile(bin, words);
  if (script) return withValue(t("运行脚本"), basename(script));
  if (bin === "curl" || bin === "wget") {
    const host = requestHost(bin, words);
    return host ? withValue(t("请求网址"), host) : undefined;
  }
  return undefined;
}

/** 把 Router 工具和流式参数压成界面上的一句话。 */
export function activityLabel(
  name: string,
  args: Record<string, unknown> = {},
  assistantName?: (id: string) => string | undefined,
  memory: MemoryRegistry = memoryRegistry,
  mcpServers?: Record<string, string>,
): string {
  const value = (key: string) => typeof args[key] === "string" ? (args[key] as string).trim() : "";
  const withValue = (label: string, text: string) => text ? t("{label}：{text}", { label, text }) : label;
  let labelText: string;
  switch (name) {
    case "read": labelText = withValue(t("正在读取"), basename(value("path"))); break;
    case "bash": {
      const command = value("command");
      labelText = browserCommandLabel(command) ?? bashCommandLabel(command, withValue) ?? withValue(t("正在运行"), command);
      break;
    }
    case "desktop_exec": labelText = withValue(t("云桌面运行"), commandSummary(value("command")).split(/\r?\n/, 1)[0]?.trim() ?? ""); break;
    case "edit": labelText = withValue(t("正在修改"), basename(value("path"))); break;
    case "write": labelText = withValue(t("正在写入"), basename(value("path"))); break;
    case "grep": labelText = withValue(t("正在查找"), value("pattern")); break;
    case "find": labelText = withValue(t("正在找文件"), value("pattern")); break;
    case "ls": { const dir = basename(value("path")); labelText = withValue(t("正在翻看"), dir === "." ? "" : dir); break; }
    case "start_job": labelText = withValue(t("分派任务"), value("title")); break;
    case "check_job": labelText = t("查看任务"); break;
    case "save_skill": labelText = t("改技能"); break;
    case "reply_job": labelText = t("补充任务要求"); break;
    case "stop_job": labelText = t("停止任务"); break;
    case "ask_user": labelText = t("准备提问"); break;
    case "submit_app_release": labelText = t("提交应用发布确认"); break;
    case "login": labelText = withValue(t("登录"), value("site")); break;
    case "set_rule": case "remove_rule": labelText = t("编辑规则"); break;
    case "create_routine": case "update_routine": case "delete_routine": labelText = withValue(t("设置定时任务"), value("name")); break;
    case "show_webhook": labelText = t("查看 Webhook"); break;
    case "create_webhook": case "update_webhook": case "delete_webhook": labelText = withValue(t("设置 Webhook"), value("name")); break;
    case "send_file": labelText = withValue(t("发送文件"), basename(value("path"))); break;
    case "set_avatar": labelText = t("更换头像"); break;
    case "create_assistant": labelText = t("新建助手"); break;
    case "message_assistant": { const id = value("assistantId"); labelText = id ? t("交给「{name}」", { name: assistantName?.(id) ?? id }) : t("交给助手"); break; }
    case "hand_back": labelText = t("交回"); break;
    case "report_back": labelText = t("汇报"); break;
    case "show_page": labelText = withValue(t("生成页面"), value("title")); break;
    case "find_knowledge": labelText = withValue(t("正在查找资料"), value("query")); break;
    case "search_knowledge": labelText = withValue(t("正在搜索知识库"), value("query")); break;
    case "web_search": labelText = withValue(t("搜索"), value("query")); break;
    case "web_fetch": labelText = t("读取网页"); break;
    case "browser_open": { let target = value("url"); try { target = new URL(target).hostname; } catch { /* 保留原地址 */ } labelText = t("浏览器 · 打开 {target}", { target }); break; }
    case "browser_snapshot": labelText = t("浏览器 · 读取页面"); break;
    case "browser_click": labelText = t("浏览器 · 点击"); break;
    case "browser_type": labelText = t("浏览器 · 输入"); break;
    case "browser_press": labelText = t("浏览器 · 按键"); break;
    case "browser_back": labelText = t("浏览器 · 返回"); break;
    case "browser_screenshot": labelText = t("浏览器 · 截图"); break;
    case "desktop_window": labelText = desktopWindowLabel(args); break;
    case "desktop_screenshot": labelText = desktopScreenshotLabel(args); break;
    case "desktop_action": labelText = desktopActionLabel(args); break;
    case "desktop_app": {
      const action = value("action");
      const target = value("name") || value("id");
      if (action === "start") labelText = withValue(t("启动桌面应用"), target);
      else if (action === "stop") labelText = withValue(t("停止桌面应用"), target);
      else if (action === "restart") labelText = withValue(t("重启桌面应用"), target);
      else if (action === "remove") labelText = withValue(t("移除桌面应用"), target);
      else if (action === "logs") labelText = withValue(t("查看桌面应用日志"), target);
      else labelText = t("查看桌面应用");
      break;
    }
    case "desktop_files": labelText = desktopFilesLabel(args); break;
    case "desktop_screen": labelText = desktopScreenLabel(args); break;
    case "generate_image": labelText = t("生成图片"); break;
    case "overview": labelText = t("查看工作概况"); break;
    case "show_settings": labelText = t("查看设置"); break;
    case "update_settings": labelText = t("修改设置"); break;
    case "request_secret": labelText = t("请求填写密钥"); break;
    case "search_market_apps": labelText = withValue(t("搜索市场应用"), value("query")); break;
    case "install_market_app": labelText = withValue(t("准备安装应用"), value("appId")); break;
    case "show_app_env": labelText = t("查看应用环境变量"); break;
    case "update_app_env": labelText = t("修改应用环境变量"); break;
    case "request_app_secrets": labelText = t("请求填写应用密钥"); break;
    case "read_skill": labelText = withValue(t("查看技能"), value("name")); break;
    case "review_job": labelText = t("沉淀技能"); break;
    default: {
      const mcp = mcpToolDisplay(name, mcpServers);
      if (mcp) { labelText = mcp; break; }
      const mem = memory.classifyTool(name);
      labelText = mem ? mem.activityLabel() : t("调用工具");
      break;
    }
  }
  const safeLabel = redactWebhookSecrets(labelText);
  return [...safeLabel].length > 24 ? `${[...safeLabel].slice(0, 23).join("")}…` : safeLabel;
}

/**
 * 思考中那一行：模型当前思考的最后一段压成一行（照 Pix 的 Codex 模式，只在想的时候显示，不进对话记录）。
 * 最后一段太短（如「写吧。」）就带上前一段；太长就留最新的尾巴，前面用 … 代替。
 */
export function thinkingLine(thinking: string): string | undefined {
  const parts = redactWebhookSecrets(thinking)
    .split(/\n+/)
    .map((part) => part.replace(/^\s*(?:[-*#>]+|\d+[.)])\s*/, "").replace(/\*\*|__|`/g, "").replace(/\s+/g, " ").trim())
    .filter(Boolean);
  let line = parts.pop();
  if (!line) return undefined;
  while ([...line].length < 12 && parts.length) line = `${parts.pop()} ${line}`;
  const chars = [...line];
  return chars.length > 110 ? `…${chars.slice(-109).join("")}` : line;
}
