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

const OAUTH_REFRESH_ERROR_RE =
  /OAuth refresh failed|OAuth refresh returned a token that expires too soon|OAuth auth derivation failed|token refresh (?:failed|error|request failed|returned invalid JSON)|refresh_token_reused|invalid_grant|OAuth 登录凭据已过期且自动刷新失败|登录凭据已过期且自动刷新失败|共享的本机 pi 登录凭据已过期|引用的本机 pi 登录凭据已过期|shared local pi credential is expired/i;

const SHARED_OAUTH_EXPIRED_RE =
  /shared local pi credential is expired|共享的本机 pi 登录凭据已过期|引用的本机 pi 登录凭据已过期/i;

/** 判断模型报错是不是 OAuth 凭据过期且自动刷新失败（或共享引用模式过期）。 */
export function isOAuthRefreshError(raw: string | undefined): boolean {
  return Boolean(raw && OAUTH_REFRESH_ERROR_RE.test(raw));
}

/** 判断模型报错是否明确属于共享引用本机 pi 登录凭据过期。 */
export function isSharedOAuthExpiredError(raw: string | undefined): boolean {
  return Boolean(raw && SHARED_OAUTH_EXPIRED_RE.test(raw));
}

/** OAuth 凭据过期且刷新失败（或共享引用模式过期）时的重新登录提示（不含令牌明文）。 */
export function oauthReloginHint(providerId?: string, mode: "shared" | "copy" = "copy"): string {
  const id = providerId?.trim();
  if (mode === "shared") {
    return id
      ? t("{provider} 引用的本机 pi 登录凭据已过期，请先在本机 pi 刷新或重新登录（刷新后自动生效，无需重新导入）。", { provider: id })
      : t("引用的本机 pi 登录凭据已过期，请先在本机 pi 刷新或重新登录（刷新后自动生效，无需重新导入）。");
  }
  return id
    ? t("{provider} 的 OAuth 登录凭据已过期且自动刷新失败，请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。", { provider: id })
    : t("OAuth 登录凭据已过期且自动刷新失败，请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。");
}

/** 拼出模型调用失败的用户提示：带模型名（有的话）和简短原因；forReply 为 true 时用于对话里「未能回复：…」。 */
export function modelCallFailureText(raw: string | undefined, modelName?: string, forReply = false): string {
  const name = modelName?.trim();
  if (isOAuthRefreshError(raw)) {
    if (isSharedOAuthExpiredError(raw)) {
      if (forReply) {
        return name
          ? t("未能回复：{model} 引用的本机 pi 登录凭据已过期。请先在本机 pi 刷新或重新登录，刷新后将自动生效。", { model: name })
          : t("未能回复：引用的本机 pi 登录凭据已过期。请先在本机 pi 刷新或重新登录，刷新后将自动生效。");
      }
      return name
        ? t("{model} 引用的本机 pi 登录凭据已过期，请先在本机 pi 刷新或重新登录，刷新后将自动生效。", { model: name })
        : t("引用的本机 pi 登录凭据已过期，请先在本机 pi 刷新或重新登录，刷新后将自动生效。");
    }
    if (forReply) {
      return name
        ? t("未能回复：{model} 的登录凭据已过期且自动刷新失败。请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。", { model: name })
        : t("未能回复：登录凭据已过期且自动刷新失败。请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。");
    }
    return name
      ? t("{model} 登录凭据已过期且自动刷新失败，请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。", { model: name })
      : t("登录凭据已过期且自动刷新失败，请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。");
  }
  const error = briefModelError(raw);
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
