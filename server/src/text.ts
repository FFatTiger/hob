import { isAbsolute, relative } from "node:path";
import { t } from "../../shared/i18n.ts";

/** 左栏头像下的小字：去掉多余空白，超过 max 个字符按 Unicode 码点截断（不劈开代理对，不补省略号）。 */
export function clampDuty(value: string, max = 8): string {
  const chars = [...value.replace(/\s+/g, " ").trim()];
  return chars.length > max ? chars.slice(0, max).join("").trimEnd() : chars.join("");
}

/** 活动流里的路径：在工作目录下的就显示相对路径。 */
export function showPath(path: string, cwd: string): string {
  if (!path || !cwd || !isAbsolute(path)) return path;
  const rel = relative(cwd, path);
  return rel && !rel.startsWith("..") ? rel : path;
}

/** 模型服务的报错压成一句：「my-proxy API error (429): {"message":"…"}」→「模型服务返回 429：…」。 */
export function briefModelError(raw: string | undefined): string {
  if (!raw) return "模型服务出错";
  const code = raw.match(/\((\d{3})\)/)?.[1];
  const detail = raw.match(/"message"\s*:\s*"([^"]+)"/)?.[1] ?? raw.replace(/\s+/g, " ");
  const short = detail.length > 120 ? `${detail.slice(0, 119)}…` : detail;
  return code ? `模型服务返回 ${code}：${short}` : short;
}

/** 拼出模型调用失败的用户提示：带模型名（有的话）和简短原因；forReply 为 true 时用于对话里「未能回复：…」。 */
export function modelCallFailureText(raw: string | undefined, modelName?: string, forReply = false): string {
  const error = briefModelError(raw);
  const name = modelName?.trim();
  const detail = name
    ? t("{model} 调用失败（{error}）", { model: name, error })
    : t("模型调用失败（{error}）", { error });
  return forReply ? t("未能回复：{detail}。可重新发送。", { detail }) : detail;
}

/** 上下文已满且自动整理对话也失败时的用户提示：告知原因并给出可行的恢复办法，不误导重发。 */
export function overflowCompactionFailureText(raw: string | undefined): string {
  return t("未能回复：对话已达到模型上下文上限，自动整理对话也未能完成（{error}）。请更换上下文更大的模型，或创建新话题继续。", {
    error: briefModelError(raw),
  });
}
