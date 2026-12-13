import { Type } from "typebox";
import { WebSocket } from "ws";
import type {
  ApprovalOption,
  BrowserNativeUiApproval,
  BrowserNativeUiFedCmAccount,
  BrowserPermissionName,
  FillLoginCandidate,
} from "../../shared/types.ts";
import { DesktopToolSession, pageFunction } from "./desktop-tools.ts";
import { credentialCandidates } from "./login.ts";
import { passkeysAvailable } from "./passkey.ts";
import type { HobRuntime } from "./runtime.ts";

export const ALLOWED_BROWSER_PERMISSIONS: readonly BrowserPermissionName[] = [
  "notifications",
  "geolocation",
  "camera",
  "microphone",
  "clipboard-read",
  "clipboard-write",
];

const PERMISSION_LABEL: Record<BrowserPermissionName, string> = {
  notifications: "通知",
  geolocation: "定位",
  camera: "摄像头",
  microphone: "麦克风",
  "clipboard-read": "剪贴板读取",
  "clipboard-write": "剪贴板写入",
};

export interface FedCmDialogInfo {
  dialogId: string;
  dialogType: "AccountChooser" | "AutoReauthn" | "ConfirmIdpLogin" | "Error";
  title: string;
  subtitle?: string;
  accounts: BrowserNativeUiFedCmAccount[];
}

export interface FetchAuthChallengeInfo {
  requestId: string;
  origin: string;
  scheme: string;
  realm?: string;
  source: string;
}

export interface BrowserNativeUiSnapshot {
  pageUrl: string;
  origin?: string;
  fedcm?: FedCmDialogInfo;
  permissions?: Record<string, string>;
  mediaDevices?: { videoInputs: number; audioInputs: number };
  authErrorPage?: boolean;
  passkeyHint?: string;
}

export interface BrowserUiApprovalSpec {
  title: string;
  detail: string;
  options: ApprovalOption[];
  recommended?: ApprovalOption["key"];
  browserUi: BrowserNativeUiApproval;
  endTurn: string;
}

export const DESKTOP_BROWSER_UI_DESCRIPTION =
  "查看或处理云桌面浏览器自己画的原生界面（DOM 之外、`playwright-cli` 碰不到的界面）：FedCM 联合登录账号选择/确认框、网页权限授权（通知/定位/摄像头/麦克风/剪贴板）、HTTP 基本认证弹窗，以及查看当前页面权限与硬件/通行密钥提示。" +
  "action=inspect 查看当前页面是否有正在等待的 FedCM 弹窗、各权限当前状态、摄像头/麦克风设备情况与通行密钥提示；" +
  "request_fedcm 把当前打开的 FedCM 弹窗整理成用户批准卡，等用户选账号或确认后再由 Hob 代为点选；" +
  "dismiss_fedcm 关闭当前打开的 FedCM 弹窗；" +
  "request_permission 出批准卡请用户允许或拒绝授予当前站点的网页权限（批准后由 Hob 通过 CDP 生效）；" +
  "request_http_auth 为当前已触发 401 的页面出批准卡，匹配密码库条目或请用户在云桌面完成认证。" +
  "说明：这类批准卡是让用户知情并替用户点选的入口，并非技术安全边界（拥有云桌面命令权限时 `playwright-cli run-code` 仍可直接访问 CDP）。" +
  "网站自带的 JS 对话框和普通文件框仍用 playwright-cli 的 dialog-accept / upload；各原生界面的边界与做法见技能「Hob 使用手册」（hob-guide）的云桌面与填写登录一篇。";

export const DESKTOP_BROWSER_UI_PARAMS = Type.Object({
  action: Type.Union(
    [
      Type.Literal("inspect"),
      Type.Literal("request_fedcm"),
      Type.Literal("dismiss_fedcm"),
      Type.Literal("request_permission"),
      Type.Literal("request_http_auth"),
    ],
    { description: "操作：inspect / request_fedcm / dismiss_fedcm / request_permission / request_http_auth。" },
  ),
  reason: Type.Optional(Type.String({ description: "为什么要执行此身份或权限操作（request_* 必填，一句话，显示在批准卡上）。" })),
  permissions: Type.Optional(
    Type.Array(
      Type.Union([
        Type.Literal("notifications"),
        Type.Literal("geolocation"),
        Type.Literal("camera"),
        Type.Literal("microphone"),
        Type.Literal("clipboard-read"),
        Type.Literal("clipboard-write"),
      ]),
      { description: "request_permission 要请求的权限名列表。", minItems: 1, maxItems: 6 },
    ),
  ),
  setting: Type.Optional(
    Type.Union([Type.Literal("granted"), Type.Literal("denied")], {
      description: "request_permission 目标状态，默认 granted。",
    }),
  ),
  url: Type.Optional(Type.String({ description: "request_http_auth 的目标网址（不填则取当前页地址）。" })),
  origin: Type.Optional(Type.String({ description: "request_permission 的目标源（不填则取当前页面源）。" })),
});

/** 解析 CDP FedCm.dialogShown 事件为结构化对象；缺必要字段时返回 undefined。 */
export function parseFedCmDialogShown(raw: unknown): FedCmDialogInfo | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const ev = raw as Record<string, unknown>;
  const dialogId = typeof ev.dialogId === "string" && ev.dialogId.trim() ? ev.dialogId : undefined;
  const rawType = typeof ev.dialogType === "string" ? ev.dialogType : "";
  const dialogType = (["AccountChooser", "AutoReauthn", "ConfirmIdpLogin", "Error"] as const).includes(rawType as any)
    ? (rawType as FedCmDialogInfo["dialogType"])
    : undefined;
  if (!dialogId || !dialogType) return undefined;
  const title = typeof ev.title === "string" ? ev.title : "";
  const subtitle = typeof ev.subtitle === "string" && ev.subtitle.trim() ? ev.subtitle : undefined;
  const rawAccounts = Array.isArray(ev.accounts) ? ev.accounts : [];
  const accounts: BrowserNativeUiFedCmAccount[] = rawAccounts
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((acc, index) => ({
      index,
      accountId: typeof acc.accountId === "string" ? acc.accountId : String(index),
      name: typeof acc.name === "string" ? acc.name : "",
      email: typeof acc.email === "string" ? acc.email : "",
      ...(typeof acc.idpConfigUrl === "string" && acc.idpConfigUrl ? { idpConfigUrl: acc.idpConfigUrl } : {}),
      ...(typeof acc.idpLoginUrl === "string" && acc.idpLoginUrl ? { idpLoginUrl: acc.idpLoginUrl } : {}),
      ...(typeof acc.loginState === "string" && acc.loginState ? { loginState: acc.loginState } : {}),
    }));
  return { dialogId, dialogType, title, ...(subtitle ? { subtitle } : {}), accounts };
}

/** 解析 CDP Fetch.authRequired 事件为结构化挑战信息。 */
export function parseFetchAuthChallenge(raw: unknown): FetchAuthChallengeInfo | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const ev = raw as Record<string, unknown>;
  const requestId = typeof ev.requestId === "string" && ev.requestId ? ev.requestId : undefined;
  const ch = ev.authChallenge && typeof ev.authChallenge === "object" ? (ev.authChallenge as Record<string, unknown>) : undefined;
  if (!requestId || !ch) return undefined;
  const origin = typeof ch.origin === "string" && ch.origin ? ch.origin : "";
  const scheme = typeof ch.scheme === "string" && ch.scheme ? ch.scheme : "basic";
  const realm = typeof ch.realm === "string" && ch.realm ? ch.realm : undefined;
  const source = typeof ch.source === "string" && ch.source ? ch.source : "Server";
  if (!origin) return undefined;
  return { requestId, origin, scheme, ...(realm ? { realm } : {}), source };
}

function originOfUrl(raw: string): string | undefined {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.origin;
  } catch {}
  return undefined;
}

export function formatPermissionNames(permissions: BrowserPermissionName[]): string {
  return permissions.map((p) => `${PERMISSION_LABEL[p] ?? p}（${p}）`).join("、");
}

function formatFedCmAccountLabel(account: BrowserNativeUiFedCmAccount): string {
  const parts = [account.name.trim(), account.email.trim()].filter(Boolean);
  return parts.length === 2 && parts[0] !== parts[1] ? `${parts[0]}（${parts[1]}）` : (parts[0] || account.accountId);
}

/** 把 FedCM 弹窗映射成 Hob 审批卡规格（供用户批准后再执行 selectAccount / clickDialogButton）。 */
export function buildFedCmApprovalSpec(
  dialog: FedCmDialogInfo,
  pageUrl: string,
  reason: string,
  screenId?: string,
): BrowserUiApprovalSpec {
  const origin = originOfUrl(pageUrl) ?? pageUrl;
  const browserUi: BrowserNativeUiApproval = {
    kind: "fedcm",
    ...(screenId ? { screenId } : {}),
    origin,
    pageUrl,
    reason,
    fedcm: {
      dialogId: dialog.dialogId,
      dialogType: dialog.dialogType,
      title: dialog.title,
      ...(dialog.subtitle ? { subtitle: dialog.subtitle } : {}),
      accounts: dialog.accounts,
    },
    state: "pending",
  };

  if (dialog.dialogType === "ConfirmIdpLogin") {
    return {
      title: `确认浏览器联合登录：${origin}`,
      detail: `${dialog.title || "浏览器弹出身份提供方登录确认框"}。原因：${reason}。批准后 Hob 将点击继续以打开身份提供方登录页；也可以随时接管云桌面自己点。`,
      options: [
        { key: "A", label: "继续打开身份提供方登录页" },
        { key: "B", label: "取消" },
      ],
      recommended: "A",
      browserUi,
      endTurn: "已发出联合登录确认卡，等用户批准后由 Hob 处理该浏览器弹窗。",
    };
  }

  if (dialog.dialogType === "Error") {
    return {
      title: `浏览器联合登录提示：${origin}`,
      detail: `${dialog.title || "联合登录出错"}${dialog.subtitle ? `（${dialog.subtitle}）` : ""}。原因：${reason}。`,
      options: [
        { key: "A", label: "关闭提示" },
        { key: "B", label: "保持打开（我自己在云桌面查看）" },
      ],
      recommended: "A",
      browserUi,
      endTurn: "已发出联合登录错误提示卡，等用户决定是否关闭。",
    };
  }

  const options: ApprovalOption[] = [];
  if (dialog.accounts.length === 1) {
    options.push(
      { key: "A", label: `使用 ${formatFedCmAccountLabel(dialog.accounts[0])}` },
      { key: "B", label: "取消" },
    );
  } else if (dialog.accounts.length === 2) {
    options.push(
      { key: "A", label: `使用 ${formatFedCmAccountLabel(dialog.accounts[0])}` },
      { key: "B", label: `使用 ${formatFedCmAccountLabel(dialog.accounts[1])}` },
      { key: "C", label: "取消" },
    );
  } else if (dialog.accounts.length > 2) {
    options.push(
      { key: "A", label: `使用 ${formatFedCmAccountLabel(dialog.accounts[0])}` },
      { key: "B", label: `使用 ${formatFedCmAccountLabel(dialog.accounts[1])}` },
      { key: "C", label: "取消（或我在云桌面里自选其他账号）" },
    );
  } else {
    options.push(
      { key: "A", label: "关闭弹窗" },
      { key: "B", label: "保持打开（我自己在云桌面处理）" },
    );
  }

  const accountSummary = dialog.accounts.length
    ? `可选账号：${dialog.accounts.map((a, i) => `${i + 1}. ${formatFedCmAccountLabel(a)}`).join("；")}。`
    : "";
  return {
    title: `选择联合登录账号：${origin}`,
    detail: `${dialog.title || "浏览器弹出 FedCM 账号选择框"}。${accountSummary}原因：${reason}。批准后 Hob 代为选定该账号；你也可以直接接管云桌面自己点。`,
    options,
    ...(dialog.accounts.length ? { recommended: "A" as const } : {}),
    browserUi,
    endTurn: "已发出联合登录账号选择批准卡，等用户选定后由 Hob 完成浏览器 FedCM 选择。",
  };
}

/** 把网页权限授权请求映射成 Hob 审批卡规格。 */
export function buildPermissionApprovalSpec(
  origin: string,
  permissions: BrowserPermissionName[],
  setting: "granted" | "denied",
  reason: string,
  pageUrl?: string,
  screenId?: string,
): BrowserUiApprovalSpec {
  const unique = [...new Set(permissions)];
  const label = formatPermissionNames(unique);
  const actionText = setting === "denied" ? "拒绝" : "允许";
  const browserUi: BrowserNativeUiApproval = {
    kind: "permission",
    ...(screenId ? { screenId } : {}),
    origin,
    ...(pageUrl ? { pageUrl } : {}),
    reason,
    permission: { permissions: unique, setting },
    state: "pending",
  };
  return {
    title: `${actionText}网站权限：${origin}`,
    detail: `将 ${origin} 的以下浏览器权限设为「${setting === "denied" ? "拒绝" : "允许"}」：${label}。原因：${reason}。`,
    options: [
      { key: "A", label: setting === "denied" ? `确认拒绝（${label}）` : `允许（${label}）` },
      { key: "B", label: "不修改权限" },
    ],
    recommended: "A",
    browserUi,
    endTurn: `已发出网页权限批准卡（${origin}：${label}），等用户批准后再通过浏览器协议设置。`,
  };
}

/** 把 HTTP Basic/Digest 认证请求映射成 Hob 审批卡规格。 */
export function buildHttpAuthApprovalSpec(
  challenge: Omit<FetchAuthChallengeInfo, "requestId">,
  url: string,
  reason: string,
  candidates: FillLoginCandidate[],
  screenId?: string,
): BrowserUiApprovalSpec {
  const realmText = challenge.realm ? `（区域：${challenge.realm}）` : "";
  const browserUi: BrowserNativeUiApproval = {
    kind: "http_auth",
    ...(screenId ? { screenId } : {}),
    origin: challenge.origin,
    pageUrl: url,
    reason,
    httpAuth: {
      url,
      scheme: challenge.scheme,
      ...(challenge.realm ? { realm: challenge.realm } : {}),
      ...(candidates.length ? { candidates } : {}),
    },
    state: "pending",
  };

  if (candidates.length === 1) {
    const c = candidates[0];
    return {
      title: `HTTP 认证登录：${challenge.origin}`,
      detail: `${url} 需要 HTTP ${challenge.scheme} 认证${realmText}。原因：${reason}。密码库中找到账号「${c.username || c.name}」（${c.providerName}），批准后 Hob 直接填入浏览器认证通道，密码不经过助手。`,
      options: [
        { key: "A", label: `使用 ${c.username || c.name} 认证` },
        { key: "B", label: "取消" },
      ],
      recommended: "A",
      browserUi,
      endTurn: `已发出 HTTP 认证批准卡（${challenge.origin}），等用户批准后由 Hob 完成浏览器认证。`,
    };
  }

  if (candidates.length >= 2) {
    const c0 = candidates[0];
    const c1 = candidates[1];
    return {
      title: `HTTP 认证登录：${challenge.origin}`,
      detail: `${url} 需要 HTTP ${challenge.scheme} 认证${realmText}。原因：${reason}。密码库中找到多个匹配账号，批准后 Hob 直接填入浏览器认证通道，密码不经过助手。`,
      options: [
        { key: "A", label: `使用 ${c0.username || c0.name}（${c0.providerName}）` },
        { key: "B", label: `使用 ${c1.username || c1.name}（${c1.providerName}）` },
        { key: "C", label: "取消" },
      ],
      recommended: "A",
      browserUi,
      endTurn: `已发出 HTTP 认证批准卡（${challenge.origin}），等用户选择账号后由 Hob 完成浏览器认证。`,
    };
  }

  return {
    title: `HTTP 认证登录：${challenge.origin}`,
    detail: `${url} 需要 HTTP ${challenge.scheme} 认证${realmText}。原因：${reason}。当前密码库里没有匹配条目：你可以在云桌面浏览器中接管并填入用户名密码（或通过接口随本次答复直接提交凭据），完成后点确认。`,
    options: [
      { key: "A", label: "我已完成认证 / 提交凭据" },
      { key: "B", label: "取消" },
    ],
    recommended: "A",
    browserUi,
    endTurn: `已发出 HTTP 认证确认卡（${challenge.origin}），等用户完成或提供凭据后再继续。`,
  };
}

/** 根据 playwright-cli 输出与当前探测到的 FedCM 状态，生成给助手的原生界面提示。 */
export function detectPlaywrightOutputNativeUiHints(stdout: string, fedcm?: FedCmDialogInfo): string | undefined {
  const hints: string[] = [];

  if (fedcm) {
    const accountText = fedcm.accounts.length
      ? `；可选账号：${fedcm.accounts.map((a, i) => `${i}: ${formatFedCmAccountLabel(a)}`).join("，")}`
      : "";
    hints.push(
      `检测到浏览器正在显示原生 FedCM 弹窗（类型=${fedcm.dialogType}，标题=「${fedcm.title || "联合登录"}」${accountText}）。DOM 快照看不到该弹窗，可调用 desktop_browser_ui(action="request_fedcm", reason="...") 让用户确认并代为点选，或用 action="dismiss_fedcm" 关闭。`,
    );
  }

  if (/ERR_INVALID_AUTH_CREDENTIALS/i.test(stdout)) {
    hints.push(
      `检测到 HTTP 基本/摘要认证失败（ERR_INVALID_AUTH_CREDENTIALS），浏览器原生认证弹窗无法由 playwright-cli 填写。请调用 desktop_browser_ui(action="request_http_auth", url="...", reason="...") 探测认证域并请用户批准或提供凭据。`,
    );
  }

  if (/Intercepted by Page\.setInterceptFileChooserDialog/i.test(stdout)) {
    hints.push(
      `检测到页面调用了新式 showOpenFilePicker()：Chromium 在 CDP 拦截模式下不支持给它传文件。请改用页面上的普通上传控件（<input type="file">），或说明限制交由用户处理。`,
    );
  }

  if (/ENOENT:.*stat\s+['"]\/(?:tmp|data|home)\//i.test(stdout)) {
    hints.push(
      `playwright-cli upload 读取的是 Hob 本机路径，不是云桌面容器内路径。容器内的文件请先用 desktop_files(action="pull") 拉到本机，再用本机路径调用 upload。`,
    );
  }

  if (!hints.length) return undefined;
  return `\n[Hob 浏览器原生界面提示]\n${hints.map((h) => `- ${h}`).join("\n")}\n`;
}

/** 格式化 inspect 结果文本。 */
export function formatBrowserNativeUiState(snapshot: BrowserNativeUiSnapshot): string {
  const lines: string[] = [`当前页面：${snapshot.pageUrl || "（无页面）"}`];

  if (snapshot.fedcm) {
    const f = snapshot.fedcm;
    lines.push(`- 正在等待的 FedCM 弹窗：类型=${f.dialogType}，标题=「${f.title}」${f.subtitle ? `，副标题=「${f.subtitle}」` : ""}`);
    if (f.accounts.length) {
      for (const acc of f.accounts) {
        lines.push(`  - [${acc.index}] ${formatFedCmAccountLabel(acc)}（id=${acc.accountId}${acc.loginState ? `，状态=${acc.loginState}` : ""}）`);
      }
    }
    lines.push(`  处理方式：调用 desktop_browser_ui(action="request_fedcm", reason="...") 请用户批准，或 action="dismiss_fedcm" 关闭。`);
  } else {
    lines.push("- FedCM 弹窗：当前无正在等待的 FedCM 对话框。");
  }

  if (snapshot.permissions && Object.keys(snapshot.permissions).length) {
    const parts = Object.entries(snapshot.permissions).map(([k, v]) => `${k}=${v}`);
    lines.push(`- 当前站点权限：${parts.join("，")}（需要修改时调用 desktop_browser_ui(action="request_permission", permissions=[...], reason="...") 请用户批准）。`);
  }

  if (snapshot.mediaDevices) {
    const { videoInputs, audioInputs } = snapshot.mediaDevices;
    lines.push(`- 容器媒体设备：摄像头=${videoInputs}，麦克风=${audioInputs}${videoInputs === 0 && audioInputs === 0 ? "（容器无物理音视频输入设备，getUserMedia 会报 NotFoundError）" : ""}。`);
  }

  if (snapshot.authErrorPage) {
    lines.push(`- HTTP 认证状态：当前停在错误页（可能是 HTTP Basic/Digest 401 认证被拒）。请调用 desktop_browser_ui(action="request_http_auth", url="<目标网址>", reason="...")。`);
  }

  if (snapshot.passkeyHint) {
    lines.push(`- 通行密钥提示：${snapshot.passkeyHint}`);
  }

  return lines.join("\n");
}

/**
 * 通过轻量原生 WebSocket CDP 探测某块屏幕上是否有已打开的 FedCM 对话框。
 * 不经过 Playwright（不触发 setInterceptFileChooserDialog），断连不关闭弹窗，超时/失败静默返回 undefined。
 */
export async function probeFedCmOverRawCdp(
  runtime: HobRuntime,
  screenId: string,
  timeoutMs = 500,
): Promise<FedCmDialogInfo | undefined> {
  let ws: WebSocket | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    const connection = runtime.desktop.connection();
    const endpoint = new URL(`/cdp/${screenId}`, connection.url);
    endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";

    return await new Promise<FedCmDialogInfo | undefined>((resolve) => {
      let settled = false;
      const done = (value: FedCmDialogInfo | undefined) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        try { ws?.close(); } catch {}
        resolve(value);
      };

      timer = setTimeout(() => done(undefined), timeoutMs);
      timer.unref?.();

      ws = new WebSocket(endpoint.toString(), {
        headers: { Authorization: `Bearer ${connection.token}` },
        perMessageDeflate: false,
      });

      let nextId = 1;
      const pending = new Map<number, (result: any) => void>();
      const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> =>
        new Promise((res) => {
          const id = nextId++;
          pending.set(id, res);
          if (ws?.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
          } else {
            res(undefined);
          }
        });

      ws.on("error", () => done(undefined));
      ws.on("close", () => done(undefined));
      ws.on("message", (raw) => {
        let msg: any;
        try { msg = JSON.parse(String(raw)); } catch { return; }
        if (typeof msg.id === "number") {
          const cb = pending.get(msg.id);
          if (cb) {
            pending.delete(msg.id);
            cb(msg.error ? undefined : msg.result);
          }
          return;
        }
        if (msg.method === "FedCm.dialogShown") {
          const parsed = parseFedCmDialogShown(msg.params);
          if (parsed) done(parsed);
        }
      });

      ws.once("open", () => {
        void (async () => {
          const targetsRes = await send("Target.getTargets");
          const pageTargets = Array.isArray(targetsRes?.targetInfos)
            ? targetsRes.targetInfos.filter((t: any) => t?.type === "page" && typeof t.targetId === "string" && !String(t.url || "").startsWith("devtools://"))
            : [];
          if (!pageTargets.length) {
            done(undefined);
            return;
          }
          // 防护 Chrome 159 崩溃：当浏览器为 FedCM active 模式打开了独立的 IdP login_url 弹窗窗口时
          // （多个不同 windowId 且存在无 openerId 的页面目标），此时对主页面调用 FedCm.enable 会触发
          // Chromium IdentityRequestDialogController 断言崩溃；等 IdP 登录弹窗关闭后再探测。
          if (pageTargets.length > 1) {
            const windowIds = new Set<number>();
            let hasUnopenedPopup = false;
            for (const target of pageTargets.slice(0, 6)) {
              const win = await send("Browser.getWindowForTarget", { targetId: target.targetId });
              if (typeof win?.windowId === "number") windowIds.add(win.windowId);
              if (!target.openerId) hasUnopenedPopup = true;
            }
            if (windowIds.size > 1 && hasUnopenedPopup) {
              done(undefined);
              return;
            }
          }
          for (const target of pageTargets.slice(0, 4)) {
            if (settled) return;
            const attached = await send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
            const sid = typeof attached?.sessionId === "string" ? attached.sessionId : undefined;
            if (!sid) continue;
            await send("FedCm.enable", { disableRejectionDelay: false }, sid);
          }
          // Chrome 对已打开的 FedCM 对话框在 FedCm.enable 后立刻补发 dialogShown；稍等 120ms 收尾
          setTimeout(() => done(undefined), 120).unref?.();
        })().catch(() => done(undefined));
      });
    });
  } catch {
    return undefined;
  }
}

/** 检查当前打开页面上的原生界面状态（FedCM、权限、硬件、错误页、通行密钥指引）。 */
export async function inspectBrowserNativeUi(
  runtime: HobRuntime,
  assistantId: string,
  screenId: string,
  ownerJobId?: string,
): Promise<BrowserNativeUiSnapshot> {
  const fedcm = await probeFedCmOverRawCdp(runtime, screenId, 700);
  const session = new DesktopToolSession(runtime, assistantId, false, undefined, false, undefined, undefined, {
    screenId,
    ...(ownerJobId ? { ownerJobId } : {}),
  });
  try {
    return await session.withCurrentPage(async (page) => {
      const pageUrl = page.url();
      const origin = originOfUrl(pageUrl);
      const authErrorPage = pageUrl.startsWith("chrome-error://");

      let permissions: Record<string, string> | undefined;
      let mediaDevices: { videoInputs: number; audioInputs: number } | undefined;

      if (origin) {
        try {
          const probed = await Promise.race([
            page.evaluate(pageFunction(async () => {
              const names = ["notifications", "geolocation", "camera", "microphone", "clipboard-read", "clipboard-write"];
              const perms: Record<string, string> = {};
              for (const name of names) {
                try {
                  const st = await navigator.permissions.query({ name: name as PermissionName });
                  perms[name] = st.state;
                } catch {
                  perms[name] = "unsupported";
                }
              }
              let videoInputs = 0;
              let audioInputs = 0;
              try {
                const devs = await navigator.mediaDevices?.enumerateDevices?.();
                if (Array.isArray(devs)) {
                  videoInputs = devs.filter((d) => d.kind === "videoinput").length;
                  audioInputs = devs.filter((d) => d.kind === "audioinput").length;
                }
              } catch {}
              return { perms, mediaDevices: { videoInputs, audioInputs } };
            })),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000)),
          ]);
          if (probed) {
            permissions = probed.perms;
            mediaDevices = probed.mediaDevices;
          }
        } catch {
          // 页面若被原生模态框阻塞，不报错，照样返回已探到的信息
        }
      }

      const passkeyReady = passkeysAvailable(runtime, assistantId);
      const passkeyHint = passkeyReady
        ? "若网站主动弹出了「插入安全密钥」系统框，Chromium 无法在弹框打开后中途注入虚拟认证器；请先取消/刷新页面，再调 login(passkey=true) 或 add_passkey 由 Hob 批准后预挂认证器，再点击网站按钮。"
        : "云桌面容器无物理安全密钥或蓝牙；若网站要求通行密钥，需在密码管理插件开启「使用通行密钥」并通过 login / add_passkey 预挂虚拟认证器。";

      return {
        pageUrl,
        ...(origin ? { origin } : {}),
        ...(fedcm ? { fedcm } : {}),
        ...(permissions ? { permissions } : {}),
        ...(mediaDevices ? { mediaDevices } : {}),
        ...(authErrorPage ? { authErrorPage: true } : {}),
        passkeyHint,
      };
    });
  } finally {
    await session.dispose();
  }
}

export function verifyFedCmDialogMatch(current: FedCmDialogInfo | undefined, expectedDialogId?: string): string | undefined {
  if (!current) return "当前页面上已经没有打开的 FedCM 弹窗了（可能已关闭或超时）。";
  if (expectedDialogId && current.dialogId !== expectedDialogId) {
    return "弹窗已经换了，请重新查看当前页面。";
  }
  return undefined;
}

/** 在用户批准后，通过 CDP 执行 FedCM 账号选择、确认继续或关闭弹窗。 */
export async function applyFedCmDecision(
  runtime: HobRuntime,
  assistantId: string,
  screenId: string,
  decision:
    | { action: "select"; accountId?: string; accountIndex?: number; expectedDialogId?: string }
    | { action: "confirm_idp_login"; expectedDialogId?: string }
    | { action: "dismiss"; expectedDialogId?: string },
  ownerJobId?: string,
): Promise<{ ok: true; summary: string } | { ok: false; error: string }> {
  const session = new DesktopToolSession(runtime, assistantId, false, undefined, false, undefined, undefined, {
    screenId,
    ...(ownerJobId ? { ownerJobId } : {}),
  });
  try {
    return await session.withCurrentPage(async (page) => {
      const cdp = await page.context().newCDPSession(page);
      try {
        let dialog: FedCmDialogInfo | undefined;
        let resolveDialog: ((d: FedCmDialogInfo) => void) | undefined;
        const dialogPromise = new Promise<FedCmDialogInfo | undefined>((resolve) => {
          resolveDialog = resolve;
          setTimeout(() => resolve(undefined), 1500).unref?.();
        });
        cdp.on("FedCm.dialogShown", (raw: unknown) => {
          const parsed = parseFedCmDialogShown(raw);
          if (parsed && !dialog) {
            dialog = parsed;
            resolveDialog?.(parsed);
          }
        });
        await cdp.send("FedCm.enable", { disableRejectionDelay: false });
        dialog = dialog ?? await dialogPromise;
        const mismatchError = verifyFedCmDialogMatch(dialog, decision.expectedDialogId);
        if (mismatchError || !dialog) {
          return { ok: false as const, error: mismatchError ?? "当前页面上已经没有打开的 FedCM 弹窗了（可能已关闭或超时）。" };
        }

        if (decision.action === "dismiss") {
          await cdp.send("FedCm.dismissDialog", { dialogId: dialog.dialogId });
          return { ok: true as const, summary: `已关闭 FedCM 弹窗（${dialog.title || dialog.dialogType}）。` };
        }

        if (decision.action === "confirm_idp_login") {
          if (dialog.dialogType !== "ConfirmIdpLogin") {
            return { ok: false as const, error: `当前 FedCM 弹窗类型已变为 ${dialog.dialogType}，不是身份提供方登录确认框。` };
          }
          await cdp.send("FedCm.clickDialogButton", {
            dialogId: dialog.dialogId,
            dialogButton: "ConfirmIdpLoginContinue",
          });
          return { ok: true as const, summary: "已点击继续，浏览器正在打开身份提供方登录页。" };
        }

        const idx = decision.accountId
          ? dialog.accounts.findIndex((a) => a.accountId === decision.accountId)
          : (decision.accountIndex ?? 0);
        if (idx < 0 || idx >= dialog.accounts.length) {
          return { ok: false as const, error: "批准的账号在当前 FedCM 弹窗列表中已找不到，请重新检查页面。" };
        }
        const chosen = dialog.accounts[idx];
        await cdp.send("FedCm.selectAccount", { dialogId: dialog.dialogId, accountIndex: idx });
        await new Promise((r) => setTimeout(r, 400));
        return { ok: true as const, summary: `已在浏览器 FedCM 弹窗中选择账号：${formatFedCmAccountLabel(chosen)}。` };
      } finally {
        await cdp.detach().catch(() => {});
      }
    });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    await session.dispose();
  }
}

/**
 * Chromium CDP 的 Browser.setPermission 覆盖绑定在建立该覆盖的 CDP WebSocket 连接生命周期上：
 * 连接一断开，BrowserHandler::Disable() 会立即重置权限为默认值。
 * 因此每块屏幕按需维护一条轻量浏览器级原始 WebSocket 连接（不经过 Playwright），持有已批准的权限覆盖，
 * 空闲超时或进程退出时自动释放。
 */
export function permissionHoldMs(): number {
  const value = Number(process.env.HOB_PERMISSION_HOLD_MS);
  return Number.isInteger(value) && value > 0 ? value : 15 * 60_000;
}

class BrowserPermissionHold {
  private ws?: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (value: any) => void; reject: (err: Error) => void }>();
  private timer?: NodeJS.Timeout;
  private readonly grants = new Map<string, Map<BrowserPermissionName, "granted" | "denied" | "prompt">>();
  private closed = false;

  constructor(
    private readonly runtime: HobRuntime,
    private readonly screenId: string,
    private readonly onClose: () => void,
  ) {}

  private resetTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.dispose(); }, permissionHoldMs());
    this.timer.unref?.();
  }

  private async ensureOpen(): Promise<void> {
    if (this.closed) throw new Error("权限会话已关闭。");
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    await this.runtime.desktopScreens.ensureScreenReady(this.screenId, "browser");
    const connection = this.runtime.desktop.connection();
    const endpoint = new URL(`/cdp/${this.screenId}`, connection.url);
    endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(endpoint.toString(), {
      headers: { Authorization: `Bearer ${connection.token}` },
      perMessageDeflate: false,
    });
    await new Promise<void>((resolve, reject) => {
      const fail = (err: Error) => { ws.off("open", ready); reject(err); };
      const ready = () => { ws.off("error", fail); resolve(); };
      ws.once("error", fail);
      ws.once("open", ready);
    });
    this.ws = ws;
    ws.on("message", (raw) => {
      let msg: any;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      if (typeof msg.id !== "number") return;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else entry.resolve(msg.result);
    });
    const onDown = () => {
      if (this.ws === ws) this.ws = undefined;
      for (const [, p] of this.pending) p.reject(new Error("浏览器连接已断开。"));
      this.pending.clear();
      if (!this.closed) {
        this.closed = true;
        if (this.timer) clearTimeout(this.timer);
        this.onClose();
      }
    };
    ws.once("close", onDown);
    ws.once("error", onDown);
  }

  private send(method: string, params: Record<string, unknown>): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error("浏览器 CDP 连接未就绪。"));
        return;
      }
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async setPermissions(origin: string, permissions: BrowserPermissionName[], setting: "granted" | "denied" | "prompt"): Promise<void> {
    await this.ensureOpen();
    let originMap = this.grants.get(origin);
    if (!originMap) {
      originMap = new Map();
      this.grants.set(origin, originMap);
    }
    for (const name of permissions) {
      await this.send("Browser.setPermission", {
        origin,
        permission: { name },
        setting,
      });
      originMap.set(name, setting);
    }
    this.resetTimer();
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const [, p] of this.pending) p.reject(new Error("权限会话已关闭。"));
    this.pending.clear();
    try { this.ws?.close(); } catch {}
    this.ws = undefined;
    this.onClose();
  }
}

const permissionHolds = new WeakMap<HobRuntime, Map<string, BrowserPermissionHold>>();

export function stopPermissionHolds(runtime: HobRuntime): void {
  const map = permissionHolds.get(runtime);
  if (!map) return;
  const holds = [...map.values()];
  map.clear();
  for (const hold of holds) hold.dispose();
}

/** 在用户批准后，通过持久浏览器级 CDP Browser.setPermission 为指定源设置权限。 */
export async function applyBrowserPermissions(
  runtime: HobRuntime,
  _assistantId: string,
  screenId: string,
  origin: string,
  permissions: BrowserPermissionName[],
  setting: "granted" | "denied" | "prompt",
  _ownerJobId?: string,
): Promise<{ ok: true; applied: BrowserPermissionName[] } | { ok: false; error: string }> {
  const valid = [...new Set(permissions)].filter((p): p is BrowserPermissionName => ALLOWED_BROWSER_PERMISSIONS.includes(p));
  if (!valid.length) return { ok: false, error: "没有有效的权限名。" };
  const parsedOrigin = originOfUrl(origin);
  if (!parsedOrigin) return { ok: false, error: `无效的站点源：${origin}` };

  let map = permissionHolds.get(runtime);
  if (!map) {
    map = new Map();
    permissionHolds.set(runtime, map);
  }
  let hold = map.get(screenId);
  if (!hold) {
    hold = new BrowserPermissionHold(runtime, screenId, () => {
      if (permissionHolds.get(runtime)?.get(screenId) === hold) {
        permissionHolds.get(runtime)?.delete(screenId);
      }
    });
    map.set(screenId, hold);
  }
  try {
    await hold.setPermissions(parsedOrigin, valid, setting);
    return { ok: true, applied: valid };
  } catch (error) {
    hold.dispose();
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** 通过 CDP Fetch.enable({ handleAuthRequests: true }) 探测目标 URL 的 HTTP 认证挑战（探测完立即取消认证，不阻塞页面）。 */
export async function probeHttpAuthChallenge(
  runtime: HobRuntime,
  assistantId: string,
  screenId: string,
  targetUrl: string,
  ownerJobId?: string,
): Promise<{ challenge?: Omit<FetchAuthChallengeInfo, "requestId">; noChallenge?: boolean; error?: string }> {
  const parsed = originOfUrl(targetUrl);
  if (!parsed) return { error: `无效的网址：${targetUrl}` };

  const session = new DesktopToolSession(runtime, assistantId, false, undefined, false, undefined, undefined, {
    screenId,
    ...(ownerJobId ? { ownerJobId } : {}),
  });
  try {
    return await session.withCurrentPage(async (page) => {
      const cdp = await page.context().newCDPSession(page);
      let seen: FetchAuthChallengeInfo | undefined;
      try {
        await cdp.send("Fetch.enable", { handleAuthRequests: true, patterns: [{ urlPattern: "*" }] });
        cdp.on("Fetch.requestPaused", (ev: { requestId: string }) => {
          void cdp.send("Fetch.continueRequest", { requestId: ev.requestId }).catch(() => {});
        });
        cdp.on("Fetch.authRequired", (raw: unknown) => {
          const parsedChallenge = parseFetchAuthChallenge(raw);
          if (parsedChallenge && !seen) seen = parsedChallenge;
          const reqId = parsedChallenge?.requestId ?? (raw as { requestId?: string })?.requestId;
          if (reqId) {
            void cdp.send("Fetch.continueWithAuth", {
              requestId: reqId,
              authChallengeResponse: { response: "CancelAuth" },
            }).catch(() => {});
          }
        });
        await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 10_000 }).catch(() => {});
        if (seen) {
          const { requestId: _reqId, ...rest } = seen;
          return { challenge: rest };
        }
        return { noChallenge: true };
      } finally {
        await cdp.send("Fetch.disable").catch(() => {});
        await cdp.detach().catch(() => {});
      }
    });
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    await session.dispose();
  }
}

/**
 * 在用户批准/提供凭据后，通过 CDP Fetch.authRequired + Fetch.continueWithAuth 为浏览器当前标签页完成 HTTP 认证。
 * 最多响应一次 authRequired 防止错误凭据导致死循环；密码只在内存里传递，不写入日志或返回值。
 */
export async function authenticateHttpAuthViaCdp(
  runtime: HobRuntime,
  assistantId: string,
  screenId: string,
  targetUrl: string,
  username: string,
  password: string,
  ownerJobId?: string,
): Promise<{ ok: true; url: string; status: number } | { ok: false; error: string }> {
  const expectedOrigin = originOfUrl(targetUrl);
  if (!expectedOrigin) return { ok: false, error: `无效的网址：${targetUrl}` };

  const session = new DesktopToolSession(runtime, assistantId, false, undefined, false, undefined, undefined, {
    screenId,
    ...(ownerJobId ? { ownerJobId } : {}),
  });
  try {
    return await session.withCurrentPage(async (page) => {
      const cdp = await page.context().newCDPSession(page);
      let supplied = 0;
      let rejectedAfterSupply = false;
      try {
        await cdp.send("Fetch.enable", { handleAuthRequests: true, patterns: [{ urlPattern: "*" }] });
        cdp.on("Fetch.requestPaused", (ev: { requestId: string }) => {
          void cdp.send("Fetch.continueRequest", { requestId: ev.requestId }).catch(() => {});
        });
        cdp.on("Fetch.authRequired", (raw: unknown) => {
          const ch = parseFetchAuthChallenge(raw);
          const reqId = ch?.requestId ?? (raw as { requestId?: string })?.requestId;
          if (!reqId) return;
          if (ch && ch.origin === expectedOrigin && supplied === 0) {
            supplied += 1;
            void cdp.send("Fetch.continueWithAuth", {
              requestId: reqId,
              authChallengeResponse: { response: "ProvideCredentials", username, password },
            }).catch(() => {});
          } else {
            if (supplied > 0) rejectedAfterSupply = true;
            void cdp.send("Fetch.continueWithAuth", {
              requestId: reqId,
              authChallengeResponse: { response: "CancelAuth" },
            }).catch(() => {});
          }
        });
        const response = await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 15_000 });
        const status = response?.status() ?? 0;
        if (rejectedAfterSupply || status === 401 || status === 407) {
          return { ok: false as const, error: `网站拒绝了提供的 HTTP 认证凭据（HTTP ${status || 401}）。` };
        }
        return { ok: true as const, url: page.url(), status };
      } finally {
        await cdp.send("Fetch.disable").catch(() => {});
        await cdp.detach().catch(() => {});
      }
    });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    await session.dispose();
  }
}

export type BrowserUiPrepareResult =
  | { kind: "message"; text: string }
  | { kind: "failed"; text: string }
  | { kind: "approval"; spec: BrowserUiApprovalSpec };

/** 供 Router 和 Worker 共用的 desktop_browser_ui 准备逻辑。 */
export async function prepareDesktopBrowserUi(
  runtime: HobRuntime,
  assistantId: string,
  screenId: string,
  params: Record<string, unknown>,
  ownerJobId?: string,
): Promise<BrowserUiPrepareResult> {
  const action = typeof params.action === "string" ? params.action : "";
  const reason = typeof params.reason === "string" ? params.reason.trim() : "";

  if (action === "inspect") {
    const snap = await inspectBrowserNativeUi(runtime, assistantId, screenId, ownerJobId);
    return { kind: "message", text: formatBrowserNativeUiState(snap) };
  }

  if (action === "dismiss_fedcm") {
    const res = await applyFedCmDecision(runtime, assistantId, screenId, { action: "dismiss" }, ownerJobId);
    return res.ok ? { kind: "message", text: res.summary } : { kind: "failed", text: res.error };
  }

  if (action === "request_fedcm") {
    if (!reason) return { kind: "failed", text: "请用 reason 一句话说明为什么要进行联合登录。" };
    const snap = await inspectBrowserNativeUi(runtime, assistantId, screenId, ownerJobId);
    if (!snap.fedcm) {
      return { kind: "failed", text: "当前页面没有正在等待的 FedCM 弹窗。先点击页面上的联合登录按钮，或用 action=inspect 核对页面状态。" };
    }
    return { kind: "approval", spec: buildFedCmApprovalSpec(snap.fedcm, snap.pageUrl, reason, screenId) };
  }

  if (action === "request_permission") {
    if (!reason) return { kind: "failed", text: "请用 reason 一句话说明为什么要申请这些网页权限。" };
    const rawPerms = Array.isArray(params.permissions) ? params.permissions : [];
    const perms = rawPerms.filter((p): p is BrowserPermissionName => typeof p === "string" && ALLOWED_BROWSER_PERMISSIONS.includes(p as BrowserPermissionName));
    if (!perms.length) {
      return { kind: "failed", text: `请传入有效的 permissions 列表（可选：${ALLOWED_BROWSER_PERMISSIONS.join(", ")}）。` };
    }
    const setting = params.setting === "denied" ? "denied" : "granted";
    const snap = await inspectBrowserNativeUi(runtime, assistantId, screenId, ownerJobId);
    const targetOrigin = (typeof params.origin === "string" && originOfUrl(params.origin)) || snap.origin;
    if (!targetOrigin) {
      return { kind: "failed", text: "当前页面没有有效的 http(s) 站点源，请先打开目标网页或传入 origin。" };
    }
    return {
      kind: "approval",
      spec: buildPermissionApprovalSpec(targetOrigin, perms, setting, reason, snap.pageUrl, screenId),
    };
  }

  if (action === "request_http_auth") {
    if (!reason) return { kind: "failed", text: "请用 reason 一句话说明为什么要进行 HTTP 认证。" };
    const snap = await inspectBrowserNativeUi(runtime, assistantId, screenId, ownerJobId);
    const targetUrl = (typeof params.url === "string" && params.url.trim()) || snap.pageUrl;
    const origin = originOfUrl(targetUrl);
    if (!origin) {
      return { kind: "failed", text: "请传入有效的 http(s) 网址（url）用于 HTTP 认证。" };
    }
    const probed = await probeHttpAuthChallenge(runtime, assistantId, screenId, targetUrl, ownerJobId);
    if (probed.error) return { kind: "failed", text: `探测 HTTP 认证失败：${probed.error}` };
    if (probed.noChallenge || !probed.challenge) {
      return { kind: "message", text: `访问 ${targetUrl} 没有触发 HTTP 认证弹窗（可能已认证或页面不需要 HTTP 认证）。` };
    }
    const candidates = runtime.plugins.hasCredentialProvider(assistantId)
      ? await credentialCandidates(runtime, assistantId, targetUrl, undefined, targetUrl).catch(() => [])
      : [];
    return {
      kind: "approval",
      spec: buildHttpAuthApprovalSpec(probed.challenge, targetUrl, reason, candidates, screenId),
    };
  }

  return { kind: "failed", text: `不支持的 action：${action}` };
}
