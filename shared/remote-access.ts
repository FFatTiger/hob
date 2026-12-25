// 远程访问地址的校验与规范化（服务端、网页、演示模式和电脑连接程序共用）。
import { t } from "./i18n.ts";

/** 规范化后的整条地址只允许这些字符：接入电脑时会拼进 shell / PowerShell 命令。 */
export const REMOTE_ACCESS_URL_CHARS = /^[A-Za-z0-9._~:/[\]-]+$/;

/** 校验并规范化手动远程访问地址：仅允许 http/https，拒绝账号密码、query、fragment 与不安全字符，去掉末尾斜杠。 */
export function normalizeRemoteAccessUrl(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(t("请填写远程访问地址（以 http:// 或 https:// 开头）。"));
  }
  const trimmed = raw.trim();
  if (trimmed.includes("?") || trimmed.includes("#")) {
    throw new Error(t("远程访问地址不能包含查询参数或锚点（? 或 #）。"));
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(t("远程访问地址无效，请填完整的 http:// 或 https:// 地址。"));
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(t("远程访问地址仅支持 http:// 或 https:// 协议。"));
  }
  if (parsed.username || parsed.password) {
    throw new Error(t("远程访问地址不能包含用户名或密码。"));
  }
  if (parsed.search || parsed.hash) {
    throw new Error(t("远程访问地址不能包含查询参数或锚点（? 或 #）。"));
  }
  if (!parsed.hostname) {
    throw new Error(t("远程访问地址无效，请填完整的 http:// 或 https:// 地址。"));
  }
  const normalized = parsed.toString().replace(/\/+$/, "");
  if (!REMOTE_ACCESS_URL_CHARS.test(normalized)) {
    throw new Error(t("远程访问地址只能包含字母、数字和 . _ ~ - / : 这些字符。"));
  }
  return normalized;
}
