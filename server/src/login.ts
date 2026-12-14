import type { Frame, Page } from "playwright-core";
import { t } from "../../shared/i18n.ts";
import type { Approval, ApprovalOption, CredentialUri, FillLoginApproval, FillLoginCandidate, LoginApprovalScope, LoginAuthorizedMethod, LoginAutoEntry, LoginEntryApproval, LoginFlowState, LoginTargetBinding, PasskeyCredential, Place } from "../../shared/types.ts";
import type { HobRuntime } from "./runtime.ts";
import {
  clearScreenBrowserAuthTrackers,
  desktopProfile,
  DesktopToolSession,
  observeScreenBrowserAuth,
  openDesktopBrowserScreen,
  pageFunction,
  parseObservedSiteTarget,
  resolveLoginPage,
  sanitizeUrlPathname,
  type BrowserAuthObservation,
} from "./desktop-tools.ts";
import { readLoginAuto, saveLoginAuto, savedLoginScope, restrictLoginScope } from "./login-auto.ts";
import {
  canUseForPasskeyLogin,
  canUseForPasswordLogin,
  canUseForTotpLogin,
  clearLoginSuccessCache,
  formatProviderIssueText,
  formatUnavailableNote,
  groupFillCandidates,
  isBlockingUnavailableStatus,
  queryCredentialCandidates,
  rememberLoginSuccess,
  resolveEntryProvider,
  secretDisabledQueriedProviders,
  selectEntryProviders,
  summarizeInapplicablePasskeyCandidates,
  summarizeInapplicablePasswordCandidates,
  summarizeInapplicableTotpCandidates,
  summarizeQueryFailure,
  summarizeRequestedProviderFailure,
  type CredentialQueryIntent,
  type CredentialQueryOptions,
  type CredentialQueryResult,
} from "./login-credentials.ts";
import {
  buildPasskeySettlement,
  cancelLoginFlowsForScreen,
  captureTargetBinding,
  requireFrameOf,
  runLoginProgression,
  type LoginExecutionAuthorization,
} from "./login-flow.ts";
import {
  PasskeySession,
  decodePasskeyCredentialId,
  decodePasskeyPrivateKey,
  decodePasskeyUserHandle,
  fromCdpCredential,
  normalizePasskeyRpId,
  passkeyWaitMs,
  samePasskeyCredentialId,
  trackPasskeySession,
  type CdpCredential,
  type PasskeyOutcome,
} from "./passkey.ts";
import {
  URI_MATCH_NEVER,
  URI_MATCH_REGEX,
  credentialUriText,
  displayHostOf,
  effectiveMatchMode,
  hostnameOf,
  hostsMatch,
  matchCandidateUris,
  normalizeCredentialUris,
  parseUrl,
  portOfUrl,
  urisMatchUrl,
} from "./uri-match.ts";

export {
  canUseForPasskeyLogin,
  canUseForPasswordLogin,
  canUseForTotpLogin,
  groupFillCandidates,
  hostsMatch,
  queryCredentialCandidates,
  rememberLoginSuccess,
  resolveEntryProvider,
  selectEntryProviders,
  type CredentialQueryIntent,
  type CredentialQueryOptions,
  type CredentialQueryResult,
};

/** login 工具的参数说明（单聊、群和任务共用，保证三端口径一致）。 */
export const LOGIN_PARAM_DESCRIPTIONS = {
  site: "网站网址或名称",
  reason: "为什么要登录，一句话",
  account: "用户名或邮箱，不确定就不填",
  self: "用户要自己登录，或确认当前步骤只能由用户本人完成／授权时填 true",
  passkey: "页面要用通行密钥或安全密钥登录时填 true；页面明确显示通行密钥入口时可不填",
} as const;
export type { LoginExecutionAuthorization };

/** login 工具的说明（单聊、群和任务同一句）：只写做什么、参数怎么填。有凭据插件时 Hob 看过页面和密码管理器以后决定出哪张卡。 */
export const LOGIN_DESCRIPTION = "登录云桌面浏览器里当前打开的网站，先打开登录页再调用。密码管理器里存了账号时，Hob 核对网址、请用户批准后直接填进页面；没存时请用户在卡片上填一次并保存。页面要验证器动态口令（TOTP）时也交给 login（存了密钥且开了「代填两步验证码」就代填，否则出卡说明原因）；短信或邮件验证码不能用验证器密钥代填。页面要用通行密钥或安全密钥时也交给 login（存了密钥且开了「使用通行密钥」就挂到页面由你点登录按钮，否则出卡说明原因）。遇到加载中、空白弹窗、只有第三方按钮、隐藏入口、来源不明的验证码或非登录表单（注册、改密、优惠码等）时，login 返回脱敏的页面状态而不自动转给用户，你先在外部检查非敏感页面和关联页签，有进展再续调。密码和验证码不经过你。Hob 在批准范围内自动提交明确的登录步骤，返回已填写、已提交或网站验证结果。site 写网址或名称；account 写用户名或邮箱（不确定就不填）；reason 一句话写原因；仅在用户要自己登录、或确认当前步骤只能由用户本人完成／授权时 self 填 true；页面明确要通行密钥且未自动识别时 passkey 填 true。";
/** 没有凭据插件时的说明：只请用户自己登录。 */
export const LOGIN_DESCRIPTION_PLAIN = "请用户在云桌面里登录一个网站：会出一张卡，用户登录完会告诉你；共享登录屏幕之间共用登录态，独立登录屏幕各自单独保存。site 写哪个网站，reason 一句话写为什么要登录。";

/**
 * login 工具看过当前页面和密码管理器以后的决定。该出哪张卡只有 Hob 知道（页面上有什么框、密码管理器里有没有这个网站），模型只管「登录这个网站」：
 * - approval：存了账号、网址对得上 → 批准卡（验证码页上存了两步验证密钥、插件开了代填时也是它，totp: true；页面上没有账号密码框、这条登录存了通行密钥、插件开了「使用通行密钥」时也是它，passkey: true）；entry：没存 → 录入卡；self：只能用户本人完成（扫码、第三方账号、存了密钥却没开代填的验证码、存了通行密钥却没开开关）→ 自己登录卡，why 写给模型的原因；
 * - message / failed：直接回模型一句话；mismatch：有候选但页面对不上（仿冒页），出「没有填写密码」卡。
 */
export type LoginPreparation =
  | { kind: "message"; text: string }
  | { kind: "failed"; text: string }
  | { kind: "mismatch"; text: string; approval: FillLoginApproval }
  | { kind: "approval"; approval: FillLoginApproval; title: string; detail: string; totp?: boolean; passkey?: boolean; isolated?: boolean }
  | { kind: "entry"; approval: LoginEntryApproval; title: string; detail: string }
  | { kind: "self"; title: string; note?: string; why?: string; detail?: string; endTurn?: string };

export type LoginCredentials = { username: string; password: string; totp?: string };
export type FillLoginResult = {
  kind: "filled" | "username" | "totp";
  host: string;
  scope: string;
  username: string;
  text: string;
  flow?: LoginFlowState;
  steps?: string[];
};
export interface LoginDesktopTarget {
  screenId?: string;
  ownerJobId?: string;
  place?: Place;
  /** 审批触发的执行用于绑定与失效清理。 */
  approvalId?: string;
  /** 审批出卡或已有授权检查起点采集的脱敏目标上下文（页签、文档、frame、表单与账号），执行期严格核对。 */
  targetBinding?: LoginTargetBinding;
  /** 本次批准/预期的目标账号（用于前后页面与凭据库返回账号一致性核对）。 */
  expectedUsername?: string;
  /** 本次调用获准的纯代码推进范围；缺省时沿用当前能力做自动推进（旧版无 scope 审批卡在 actions.ts 显式传 autoSubmit: false）。 */
  authorization?: LoginExecutionAuthorization;
  /** 可选：调用方在异步步骤后复核会话是否已切屏或屏幕已失效，避免对旧屏继续操作或出卡。 */
  assertScreenUnchanged?: () => void;
}
export interface LoginDecisionOptions {
  passkey?: boolean;
  place?: Place;
  screenId?: string;
  ownerJobId?: string;
  assertScreenUnchanged?: () => void;
  /** 显式限定只从指定凭据提供者查询（不可用时绝不擅自换库） */
  providerId?: string;
  /** 本流程中用户已明确选过的候选（仅同授权边界内用于排序，不扩大授权） */
  preferredCandidate?: { provider: string; id: string };
  /** 可选页签/文档上下文键，用于收窄上次成功来源的复用边界 */
  tabKey?: string;
  /** 单个凭据提供者的独立查询超时（毫秒） */
  timeoutMs?: number;
}

export type LoginPageKind =
  | "login"
  | "totp"
  | "sms_code"
  | "email_code"
  | "unknown_code"
  | "passkey"
  | "qr"
  | "device_confirm"
  | "federated_only"
  | "signup"
  | "password_reset"
  | "business_form"
  | "loading"
  | "blank"
  | "no_form";

export type OtpChannel = "totp" | "sms" | "email" | "unknown";

export interface RelatedLoginTab {
  url: string;
  host?: string;
  state: "blank" | "loading" | "form" | "other";
  sameSite: boolean;
  active: boolean;
}

export interface LoginPageSignals {
  hasLoginTrigger?: boolean;
  hasFederatedTrigger?: boolean;
  hasPasskeyTrigger?: boolean;
  hasQrPrompt?: boolean;
  hasDevicePrompt?: boolean;
  hasAltMethodTrigger?: boolean;
  hasVisibleError?: boolean;
  hasCaptcha?: boolean;
  formPurpose?: "login" | "signup" | "password_reset" | "business" | "unknown";
  otpChannel?: OtpChannel;
  readyState?: "loading" | "interactive" | "complete";
  relatedTabs?: RelatedLoginTab[];
  /** 来自服务端只读 CDP/窗口关联的脱敏观察结果（不含账号 ID/姓名/邮箱/Cookie/查询参数/路径令牌）。 */
  browserObservation?: BrowserAuthObservation;
}

/**
 * 当前页面的登录框。跨域的进程外 iframe 也要看：url / host / port 都是装着登录框的那个 frame 的（密码只会进这个 frame），
 * pageUrl 是最外层页面；frameUrl + frameOrdinal 用来在填写时找回同一个 frame，inputs 的下标也按那个 frame 算。
 * pageKind / signals 为脱敏的有限分类结果，不含原始页面正文或敏感值。
 */
export type PageInfo = {
  url: string;
  pageUrl: string;
  host: string;
  port: string;
  frameUrl: string;
  frameOrdinal: number;
  inputs: InputInfo[];
  usernameIndex?: number;
  passwordIndex?: number;
  otpIndex?: number;
  pageKind?: LoginPageKind;
  signals?: LoginPageSignals;
  /** 脱敏的目标页面、文档、登录区域 frame、表单与账号上下文（仅在真实页面扫描时采集）。 */
  targetBinding?: LoginTargetBinding;
};
export type InputInfo = { index: number; type: string; autocomplete: string; name: string; id: string; value: string; beforePassword: boolean };

/** 登录备注的长度上限（录入卡、抓到的登录、插件详情页共用）。 */
export const MAX_LOGIN_NOTES = 2000;

const RECENT_MS = 10 * 60 * 1000;
/** 10 分钟内批准过（或两步登录填过用户名）的屏幕 + 提供者条目 + 匹配作用域 → 到期时间 */
const recentAllowed = new WeakMap<HobRuntime, Map<string, { until: number; grant: LoginApprovalScope }>>();
/** 记录同屏幕最近一次未识别到登录表单的脱敏状态，仅用于提示助手“页面状态未见变化、勿循环盲点”，绝不自动转为 self 卡。 */
const noFieldsState = new WeakMap<HobRuntime, Map<string, { sig: string; count: number; until: number }>>();

function resolveScreenId(runtime: HobRuntime, assistantId: string, screenId?: string): string {
  return screenId ?? runtime.desktopScreens?.primaryScreenId(assistantId) ?? desktopProfile(assistantId);
}

/** 当前屏幕是否启用独立登录隔离：独立屏跳过跨屏「以后都允许」（autoFor），防止误填主账号。 */
export function isIsolatedScreen(runtime: HobRuntime, screenId: string): boolean {
  return runtime.desktopScreens?.resolve(screenId)?.loginIsolation === "isolated";
}

/** 校验目标屏幕仍存在且归属当前助手（测试里的轻量 mock 无 desktopScreens 时跳过）。 */
export function assertScreenBelongsToAssistant(runtime: HobRuntime, assistantId: string, screenId: string): void {
  const screens = runtime.desktopScreens;
  if (!screens) return;
  const meta = screens.resolve(screenId);
  if (!meta || meta.assistantId !== assistantId) {
    throw new Error("目标云桌面屏幕不存在或不属于当前助手。");
  }
}

/** 清理屏幕授权和窗口缓存，并中止在途登录。 */
export function clearLoginScreenCache(runtime: HobRuntime, screenId: string): void {
  cancelLoginFlowsForScreen(runtime, screenId, "screen_changed");
  const prefix = `${screenId}:`;
  for (const store of [recentAllowed.get(runtime), noFieldsState.get(runtime)]) {
    if (!store) continue;
    for (const key of [...store.keys()]) {
      if (key.startsWith(prefix)) store.delete(key);
    }
  }
  clearScreenBrowserAuthTrackers(runtime, screenId);
  clearLoginSuccessCache(runtime, screenId);
}

function desktopSessionOptions(screenId: string, ownerJobId?: string): { screenId: string; ownerJobId?: string } {
  return ownerJobId ? { screenId, ownerJobId } : { screenId };
}

function candidateKey(candidate: Pick<FillLoginCandidate, "provider" | "id">): string {
  return `${candidate.provider}:${candidate.id}`;
}

function recentKey(screenId: string, candidate: Pick<FillLoginCandidate, "provider" | "id">, scope: string, username = ""): string {
  return `${screenId}:${JSON.stringify([candidate.provider, candidate.id, username, scope])}`;
}

function autoFor(home: string, candidate: FillLoginCandidate, scope: string): LoginAutoEntry | undefined {
  return readLoginAuto(home).find((entry) => entry.provider === candidate.provider && entry.itemId === candidate.id && entry.host === scope && entry.username === candidate.username);
}

function markRecent(runtime: HobRuntime, screenId: string, candidate: Pick<FillLoginCandidate, "provider" | "id">, scope: string, username = "", grant: LoginApprovalScope = { methods: ["password"], autoSubmit: false }): void {
  let entries = recentAllowed.get(runtime);
  if (!entries) recentAllowed.set(runtime, entries = new Map());
  entries.set(recentKey(screenId, candidate, scope, username), { until: Date.now() + RECENT_MS, grant });
}

/** 通行密钥的批准卡答了「这次允许」或「以后都允许」以后记下来：和填密码一样，10 分钟内、「以后都允许」的网站不再问（独立屏不写跨屏以后都允许）。 */
export function rememberPasskeyApproval(runtime: HobRuntime, candidate: FillLoginCandidate, scope: string, always: boolean, screenId: string): void {
  const isolated = isIsolatedScreen(runtime, screenId);
  const grant: LoginApprovalScope = { methods: ["passkey"], autoSubmit: false };
  if (always && !isolated) rememberAutoLogin(runtime, candidate, scope, grant);
  markRecent(runtime, screenId, candidate, scope, candidate.username, grant);
}

function recentGrant(runtime: HobRuntime, screenId: string, candidate: Pick<FillLoginCandidate, "provider" | "id" | "username">, scope: string): LoginApprovalScope | undefined {
  const entries = recentAllowed.get(runtime);
  const key = recentKey(screenId, candidate, scope, candidate.username);
  const entry = entries?.get(key);
  if (entry && entry.until > Date.now()) return entry.grant;
  entries?.delete(key);
  return undefined;
}

function recentFor(runtime: HobRuntime, screenId: string, candidate: Pick<FillLoginCandidate, "provider" | "id" | "username">, scope: string): boolean {
  return !!recentGrant(runtime, screenId, candidate, scope);
}

/** 只复用同一条目的一次完整批准。近期单次批准优先，不能拼接永久授权补齐缺少的方式。 */
function executionForGrant(grant: LoginApprovalScope): LoginExecutionAuthorization {
  return { autoSubmit: grant.autoSubmit === true, allowTotp: grant.methods.includes("totp"), allowPassword: grant.methods.includes("password") };
}

function approvedCandidates(runtime: HobRuntime, screenId: string, candidates: FillLoginCandidate[], info: PageInfo, method: LoginAuthorizedMethod) {
  const isolated = isIsolatedScreen(runtime, screenId);
  return candidates.flatMap((candidate) => {
    const hit = matchCandidateUris(candidate.uris, info.url);
    if (!hit) return [];
    let scope = recentGrant(runtime, screenId, candidate, hit.scope);
    if (!scope && !isolated) {
      const prior = autoFor(runtime.home, candidate, hit.scope);
      if (prior) scope = savedLoginScope(prior, method);
    }
    if (!scope) return [];
    const grant = restrictLoginScope(scope, candidate);
    if (!grant.methods.includes(method)) return [];
    if (method === "totp" && (info.usernameIndex !== undefined || info.passwordIndex !== undefined) && !grant.methods.includes("password")) return [];
    return [{ candidate, grant }];
  });
}

/** 脱敏登录地址：去掉 userinfo、查询参数、hash 片段以及路径中的令牌段与身份标识段，避免把 OAuth code/token/state/魔术链接或账号标识送给模型。 */
export function sanitizeLoginUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed === "about:blank") return "about:blank";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "[无效地址]";
  }
  if (parsed.protocol === "about:") {
    return `${parsed.protocol}${parsed.pathname || "blank"}`;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `${parsed.protocol}[已省略]`;
  }
  return `${parsed.origin}${sanitizeUrlPathname(parsed.pathname)}`;
}

/** 记录同一屏幕在无可用登录表单状态下的连续观察次数（仅提示助手避免无进展循环，绝不自动切换为 self 卡）。 */
function recordNoFieldsRepeat(runtime: HobRuntime, screenId: string, scopeKey: string, signature: string): number {
  let entries = noFieldsState.get(runtime);
  if (!entries) noFieldsState.set(runtime, entries = new Map());
  const now = Date.now();
  const key = `${screenId}:${scopeKey}`;
  const prev = entries.get(key);
  const count = prev && prev.until >= now && prev.sig === signature ? prev.count + 1 : 1;
  entries.set(key, { sig: signature, count, until: now + RECENT_MS });
  return count;
}

/** 页面的 frame，最外层在前；frameOrdinal 就是在这个顺序里的位置（同一个网址出现几次也能对回去）。 */
function orderedFrames(page: Page): Frame[] {
  const main = page.mainFrame();
  return [main, ...page.frames().filter((frame) => frame !== main)];
}

/** 按 PageInfo 记下的 frameUrl + frameOrdinal 严格找回原 frame；原 frame 消失时直接抛错停止，绝不回退主页面或其它 frame。 */
export function frameOf(page: Page, info: Pick<PageInfo, "frameUrl" | "frameOrdinal"> & { pageUrl?: string }): Frame {
  return requireFrameOf(page, info);
}

/** 在一个 frame 里按 PageInfo 的下标填一个框。 */
export async function fillInputAt(page: Page, info: Pick<PageInfo, "frameUrl" | "frameOrdinal"> & { pageUrl?: string }, index: number, value: string): Promise<void> {
  await frameOf(page, info).locator("input").nth(index).fill(value);
}

const BUSINESS_CODE_RE = /优惠码|优惠券|折扣码|兑换码|邀请码|推荐码|推广码|礼品卡|卡密|代金券|核销码|团购码|激活码|序列号|注册码|邮编|邮政编码|区号|国家代码|订单号|运单号|快递单号|商品编码|货号|员工号|工号|学号|口令红包|\b(?:coupon|promo|promotion|discount|voucher|gift|redeem|referral|invite|invitation|affiliate|zip|postal|postcode|area|country|dial|currency|product|item|sku|order|tracking|invoice|license|serial|activation|branch|store|merchant|employee|student|course|room|meeting)\s*[-_]?\s*(?:code|id|no|num|number)?\b|couponcode|promocode|discountcode|invitecode|referralcode|zipcode|postalcode|giftcode|vouchercode|redeemcode|licensekey|productcode|areacode|countrycode/i;
const CAPTCHA_RE = /图形验证码|图片验证码|人机验证|滑动验证|安全校验码|图灵|看不清|换一张|captcha|recaptcha|hcaptcha|turnstile|vcode[-_]?img|img[-_]?code|pic[-_]?code|checkcode|security[-_]?image/i;
const NON_LOGIN_TEXT_INPUT_RE = /newsletter|subscribe|订阅|搜索|查找|筛选|评论|留言|备注|comment|message|feedback|note|subject|title|address|city|street|company|first[-_]?name|last[-_]?name|full[-_]?name|姓名|地址|公司|城市/i;
const SMS_RE = /短信|手机验证码|手机短信|发至手机|发送到(?:您的)?手机|尾号|手机收到的|\bsms\b|text\s*message|sent\s*(?:a\s*)?(?:code\s*)?to\s*(?:your\s*)?(?:phone|mobile|number)|\bmobile\s*(?:verification\s*)?code\b|\bphone\s*(?:verification\s*)?code\b|via\s*text/i;
const EMAIL_CODE_RE = /邮件验证码|邮箱验证码|邮件中|邮箱中|发至(?:您的)?邮箱|发送到(?:您的)?邮箱|查收邮件|检查(?:您的)?邮箱|电子邮箱.*验证|邮件.*验证码|\bemail\s*(?:verification\s*|security\s*|one[- ]time\s*)?code\b|\bmail\s*(?:verification\s*)?code\b|sent\s*(?:a\s*)?(?:code\s*)?to\s*(?:your\s*)?email|check\s*(?:your\s*)?(?:email|inbox)|emailed\s*(?:you\s*)?(?:a\s*)?code|via\s*email/i;
const TOTP_RE = /验证器|身份验证器|动态码|动态口令|动态密码|两步验证|双重验证|二次验证|安全令牌|令牌码|口令卡|谷歌验证|微软验证|身份验证应用|\btotp\b|authenticator|\b2fa\b|\bmfa\b|two[- ]factor|two[- ]step|app\s*code|verification\s*app|security\s*app|google\s*auth|authy|microsoft\s*auth|one[- ]time\s*password\s*app/i;
const STRONG_TOTP_ATTR_RE = /totp|authenticator|2fa|mfa/i;
const CODE_CANDIDATE_ATTR_RE = /(?:^|[-_])(?:otp|totp|2fa|mfa|passcode|token[-_]?code|auth[-_]?code|verify[-_]?code|verification[-_]?code|security[-_]?code|sms[-_]?code|email[-_]?code|mail[-_]?code)(?:$|[-_])|totp|2fa|mfa/i;
const CODE_CANDIDATE_TEXT_RE = /\bcode\b|验证码|动态码|动态口令|校验码|安全码|口令/i;
const SIGNUP_FORM_RE = /注册|创建账号|创建帐号|创建账户|立即注册|免费注册|新用户注册|开通账号|sign\s*up|create\s*(?:an?\s*)?account|register|join\s*now/i;
const RESET_FORM_RE = /重置密码|重设密码|找回密码|忘记密码|修改密码|更改密码|更新密码|设置新密码|发送重置|reset\s*(?:your\s*)?password|forgot\s*(?:your\s*)?password|recover\s*(?:your\s*)?(?:account|password)|change\s*(?:your\s*)?password|update\s*(?:your\s*)?password|set\s*(?:a\s*)?new\s*password/i;
const LOGIN_FORM_RE = /登录|登入|登陆|立即登录|账号登录|密码登录|sign\s*in|log\s*in|login|signin|continue|下一步|验证|authenticate/i;
const CONFIRM_PASSWORD_ATTR_RE = /confirm|retype|repeat|again|确认密码|重复密码|再次输入密码/i;
const ACCOUNT_INPUT_CUE_RE = /user|email|login|account|acct|handle|identifier|phone|mobile|member|nick|账号|帐号|用户名|邮箱|手机/i;
const SIGNUP_URL_RE = /\/(?:register|signup|sign-up|create-account|join)(?:\/|$)/i;
const RESET_URL_RE = /\/(?:reset[-_]?password|forgot[-_]?password|password[-_]?reset|change[-_]?password|account\/password|recover)(?:\/|$)/i;

type ScannedInputRaw = Omit<InputInfo, "beforePassword"> & {
  formIndex?: number;
  isSearch?: boolean;
  inputMode?: string;
  maxLength?: number;
  placeholder?: string;
  ariaLabel?: string;
  labelText?: string;
  headingText?: string;
  submitText?: string;
  formAction?: string;
  nearbyText?: string;
};

type FrameDomSummary = {
  readyState: "loading" | "interactive" | "complete";
  isEmptyBody: boolean;
  isLoading: boolean;
  hasLoginTrigger: boolean;
  hasFederatedTrigger: boolean;
  hasPasskeyTrigger: boolean;
  hasQrPrompt: boolean;
  hasDevicePrompt: boolean;
  hasAltMethodTrigger: boolean;
  hasVisibleError: boolean;
  pageHeadingText: string;
};

function classifyOtpChannel(directText: string, formText: string, attrText: string): OtpChannel {
  const resolve = (text: string, allowAttrTotp: boolean): OtpChannel | undefined => {
    const sms = SMS_RE.test(text);
    const email = EMAIL_CODE_RE.test(text);
    const totp = TOTP_RE.test(text) || (allowAttrTotp && STRONG_TOTP_ATTR_RE.test(attrText));
    const hits = Number(sms) + Number(email) + Number(totp);
    if (hits === 1) return sms ? "sms" : email ? "email" : "totp";
    if (hits > 1) return "unknown";
    return undefined;
  };
  return resolve(directText, true) ?? resolve(formText, false) ?? "unknown";
}

function classifyFormPurpose(
  formInputs: ScannedInputRaw[],
  headingText: string,
  submitText: string,
  formAction: string,
  urlPath: string,
): "login" | "signup" | "password_reset" | "business" | "unknown" {
  const passwords = formInputs.filter((input) => input.type === "password");
  const hasNewPassword = passwords.some((input) => input.autocomplete === "new-password");
  const hasCurrentPassword = passwords.some((input) => input.autocomplete === "current-password");
  const hasConfirmPassword = passwords.some((input) => CONFIRM_PASSWORD_ATTR_RE.test(`${input.name} ${input.id} ${input.placeholder ?? ""} ${input.ariaLabel ?? ""} ${input.labelText ?? ""}`));
  const structuralText = `${headingText} ${submitText} ${formAction} ${urlPath}`;
  const isResetText = RESET_FORM_RE.test(headingText) || RESET_FORM_RE.test(submitText) || RESET_FORM_RE.test(formAction) || RESET_URL_RE.test(urlPath);
  const isSignupText = SIGNUP_FORM_RE.test(headingText) || SIGNUP_FORM_RE.test(submitText) || SIGNUP_FORM_RE.test(formAction) || SIGNUP_URL_RE.test(urlPath);
  const isLoginSubmit = LOGIN_FORM_RE.test(submitText) && !SIGNUP_FORM_RE.test(submitText) && !RESET_FORM_RE.test(submitText);

  if (passwords.length >= 3 || (hasCurrentPassword && hasNewPassword)) return "password_reset";
  if (hasNewPassword) return isResetText ? "password_reset" : "signup";
  if (passwords.length >= 2 || hasConfirmPassword) return isResetText ? "password_reset" : "signup";
  if (isResetText && !isLoginSubmit) return "password_reset";
  if (isSignupText && !isLoginSubmit) return "signup";
  if (passwords.length === 1) return "login";
  if (BUSINESS_CODE_RE.test(structuralText) || NON_LOGIN_TEXT_INPUT_RE.test(submitText)) return "business";
  return isLoginSubmit || LOGIN_FORM_RE.test(headingText) ? "login" : "unknown";
}

/** 一个 frame 里的可见输入框、账号/密码/验证码框下标，以及脱敏的页面/表单分类信号。 */
async function scanFrame(frame: Frame): Promise<{
  inputs: InputInfo[];
  usernameIndex?: number;
  passwordIndex?: number;
  otpIndex?: number;
  pageKind?: LoginPageKind;
  signals?: LoginPageSignals;
}> {
  let inputs: ScannedInputRaw[];
  try {
    // index 是在这个 frame 全部 input 里的位置（含隐藏的），填写时用 locator("input").nth(index) 按它找回同一个框
    inputs = await frame.locator("input").evaluateAll(pageFunction((elements: Element[]) => {
      const forms: HTMLFormElement[] = [];
      const clean = (value: string | null | undefined, max = 200) => (value ?? "").replace(/\s+/g, " ").trim().toLowerCase().slice(0, max);
      const isVisible = (el: Element) => {
        const s = window.getComputedStyle(el);
        return s.display !== "none" && s.visibility !== "hidden" && el.getClientRects().length > 0;
      };
      const altSwitchRe = /其他(?:验证)?方式|换一种(?:验证)?方式|改用|切换验证|try\s*another\s*way|other\s*(?:ways|options)|choose\s*another|use\s*another|switch\s*(?:method|verification)|instead/i;
      const textExcludingAlt = (root: Element | null, max = 360) => {
        if (!root) return "";
        const parts: string[] = [];
        const nodes = root.querySelectorAll("h1, h2, h3, h4, legend, label, p, [role='heading'], [role='status'], [role='alert'], .help, .hint, .description, .subtitle");
        for (const node of Array.from(nodes)) {
          if (!isVisible(node)) continue;
          if (node.closest("a, button, [role='button'], [role='link']")) continue;
          const t = (node.textContent ?? "").replace(/\s+/g, " ").trim();
          if (!t || altSwitchRe.test(t)) continue;
          parts.push(t);
          if (parts.join(" ").length >= max) break;
        }
        return clean(parts.join(" "), max);
      };
      return elements.flatMap((element, index) => {
        const input = element as HTMLInputElement;
        const style = window.getComputedStyle(input);
        if (input.type === "hidden" || input.disabled || style.display === "none" || style.visibility === "hidden" || input.getClientRects().length === 0) return [];
        let formIndex = -1;
        if (input.form) {
          formIndex = forms.indexOf(input.form);
          if (formIndex === -1) { formIndex = forms.length; forms.push(input.form); }
        }
        const type = input.type.toLowerCase();
        const isSearch = type === "search" || input.getAttribute("role")?.toLowerCase() === "searchbox" || Boolean(input.closest('[role="search"]'));
        const labelParts: string[] = [];
        if (input.labels) {
          for (const label of Array.from(input.labels)) labelParts.push(label.textContent ?? "");
        }
        if (!labelParts.length) {
          const parentLabel = input.closest("label");
          if (parentLabel) labelParts.push(parentLabel.textContent ?? "");
        }
        for (const attr of ["aria-labelledby", "aria-describedby"]) {
          const ids = (input.getAttribute(attr) ?? "").split(/\s+/).filter(Boolean);
          for (const refId of ids) {
            const refEl = document.getElementById(refId);
            if (refEl) labelParts.push(refEl.textContent ?? "");
          }
        }
        const container = input.form ?? input.closest("fieldset, [role='dialog'], [role='main'], main, section") ?? document.body;
        const headingParts: string[] = [];
        if (container) {
          for (const heading of Array.from(container.querySelectorAll("h1, h2, h3, h4, legend, [role='heading']"))) {
            if (isVisible(heading)) headingParts.push(heading.textContent ?? "");
            if (headingParts.length >= 3) break;
          }
        }
        const submitParts: string[] = [];
        if (input.form) {
          for (const btn of Array.from(input.form.querySelectorAll("button, input[type='submit']"))) {
            if (!isVisible(btn)) continue;
            const tag = btn.tagName.toLowerCase();
            const btnType = (btn.getAttribute("type") ?? "").toLowerCase();
            if (tag === "input" || btnType === "submit" || !btnType) {
              submitParts.push(`${btn.textContent ?? ""} ${(btn as HTMLInputElement).value ?? ""} ${btn.getAttribute("aria-label") ?? ""}`);
            }
          }
        }
        return [{
          type,
          autocomplete: input.autocomplete.toLowerCase(),
          name: input.name.toLowerCase(),
          id: input.id.toLowerCase(),
          value: type === "password" ? "" : input.value,
          index,
          formIndex,
          isSearch,
          inputMode: clean(input.getAttribute("inputmode"), 32),
          maxLength: input.maxLength,
          placeholder: clean(input.placeholder, 120),
          ariaLabel: clean(input.getAttribute("aria-label"), 120),
          labelText: clean(labelParts.join(" "), 200),
          headingText: clean(headingParts.join(" "), 160),
          submitText: clean(submitParts.join(" "), 120),
          formAction: clean(input.form?.getAttribute("action"), 160),
          nearbyText: textExcludingAlt(container, 320),
        }];
      });
    }));
  } catch { return { inputs: [] }; } // frame 在扫描时跳走（或已卸载）就当没有

  let summary: FrameDomSummary | undefined;
  if (typeof frame.evaluate === "function") {
    try {
      const evaluated = await frame.evaluate(pageFunction(() => {
        const isVisible = (el: Element) => {
          const s = window.getComputedStyle(el);
          return s.display !== "none" && s.visibility !== "hidden" && el.getClientRects().length > 0;
        };
        const body = document.body;
        const rawBodyText = (body?.innerText ?? "").replace(/\s+/g, " ").trim();
        const visibleTextLen = rawBodyText.length;
        const visibleInteractiveCount = body ? Array.from(body.querySelectorAll("button, a, input, select, textarea, [role='button'], [role='link'], [role='tab']")).filter(isVisible).length : 0;
        const visibleMediaCount = body ? Array.from(body.querySelectorAll("canvas, img, svg, iframe")).filter(isVisible).length : 0;
        const isEmptyBody = visibleTextLen === 0 && visibleInteractiveCount === 0 && visibleMediaCount === 0;

        const loadingTextRe = /正在加载|加载中|请稍候|跳转中|正在跳转|loading|please\s*wait|redirecting|signing\s*in|initializing|初始化/i;
        const loadingOnlyRe = /^(?:正在加载|加载中|请稍候|跳转中|正在跳转|loading|please\s*wait|redirecting|signing\s*in|verifying|checking\s*your\s*browser)[\s.。…!！]*$/i;
        const statusNodes = body ? Array.from(body.querySelectorAll("[role='status'], [role='progressbar'], [aria-busy='true'], .spinner, .loading, [data-loading='true']")).filter(isVisible) : [];
        const hasLoadingNode = statusNodes.some((el) =>
          el.getAttribute("role") === "progressbar"
          || el.getAttribute("aria-busy") === "true"
          || loadingTextRe.test((el.textContent ?? "").trim()),
        );
        const isLoading = document.readyState === "loading" || hasLoadingNode || (visibleTextLen > 0 && visibleTextLen <= 120 && visibleInteractiveCount === 0 && loadingOnlyRe.test(rawBodyText));

        const passkeyRe = /通行密钥|安全密钥|生物识别|指纹登录|面容登录|passkey|security\s*key|webauthn|fido2?|hardware\s*key|biometric/i;
        const federatedRe = /(?:使用|通过|用).{0,16}(?:账号|帐号|账户)\s*(?:登录|登入|继续)|(?:sign\s*in|log\s*in|continue)\s*with\s+(?:google|github|microsoft|apple|sso|okta|saml|oidc|wechat|weixin|qq|dingtalk|feishu|lark|slack|facebook|x|twitter|linkedin|enterprise|organization|company|institution|corp|single\s*sign[- ]on)|单点登录|\bsso\b|第三方(?:账号|登录)|微信登录|企业微信|钉钉登录|飞书登录|机构账号|学校账号|组织账号/i;
        const signupBtnRe = /注册|创建账号|创建帐号|sign\s*up|register|create\s*account/i;
        const loginBtnRe = /登录|登入|登陆|账号登录|密码登录|邮箱登录|使用密码|使用邮箱|改用密码|sign\s*in|log\s*in|use\s*password|use\s*email/i;
        const altMethodRe = /其他(?:验证)?方式|换一种(?:验证)?方式|改用|切换验证|使用验证器|使用动态码|使用密码|使用通行密钥|try\s*another\s*way|other\s*(?:ways|options)|choose\s*another|use\s*(?:an?\s*)?(?:authenticator|app|password|passkey|different\s*method)|switch\s*(?:method|verification)|more\s*(?:options|ways)/i;
        const qrRe = /扫码|扫描二维码|二维码登录|扫一扫|scan\s*(?:the\s*)?qr(?:\s*code)?|qr\s*code\s*(?:to\s*)?(?:sign\s*in|log\s*in|continue)|login\s*with\s*qr/i;
        const deviceRe = /在(?:您的)?(?:手机|设备|客户端|app|应用)上?(?:确认|点击|批准|同意|验证|允许)|请在手机上|打开.{0,12}(?:点击|确认|批准).{0,10}(?:是|登录)|approve\s*(?:this\s*)?(?:sign[- ]in|request|login)\s*on\s*(?:your\s*)?(?:phone|device|app)|tap\s*(?:yes|approve)\s*on\s*(?:your\s*)?(?:phone|device)|check\s*your\s*(?:phone|device)\s*to\s*(?:approve|confirm|verify)/i;
        const errorRe = /登录失败|加载失败|页面出错|授权已过期|会话已过期|无法加载|网络错误|请求被拒绝|verification\s*failed|sign[- ]in\s*failed|something\s*went\s*wrong|session\s*expired|access\s*denied|unable\s*to\s*load/i;

        let hasLoginTrigger = false;
        let hasFederatedTrigger = false;
        let hasPasskeyTrigger = false;
        let hasAltMethodTrigger = false;
        if (body) {
          for (const ctrl of Array.from(body.querySelectorAll("button, [role='button'], a[href], [role='link'], [role='tab'], input[type='button'], input[type='submit']"))) {
            if (!isVisible(ctrl)) continue;
            const label = `${ctrl.textContent ?? ""} ${(ctrl as HTMLInputElement).value ?? ""} ${ctrl.getAttribute("aria-label") ?? ""} ${ctrl.getAttribute("title") ?? ""}`.replace(/\s+/g, " ").trim();
            if (!label || label.length > 100) continue;
            if (altMethodRe.test(label)) hasAltMethodTrigger = true;
            if (passkeyRe.test(label)) { hasPasskeyTrigger = true; continue; }
            if (federatedRe.test(label)) { hasFederatedTrigger = true; continue; }
            if (loginBtnRe.test(label) && !signupBtnRe.test(label)) hasLoginTrigger = true;
          }
        }

        const headings = body ? Array.from(body.querySelectorAll("h1, h2, h3, [role='heading']")).filter(isVisible).map((el) => (el.textContent ?? "").replace(/\s+/g, " ").trim()).join(" ").slice(0, 180) : "";
        const hasQrVisual = Boolean(body && (
          Array.from(body.querySelectorAll("canvas, img, svg")).some(isVisible)
          || body.querySelector("[class*='qr' i], [id*='qr' i], [alt*='二维码'], [alt*='qr' i]")
        ));
        const hasQrPrompt = qrRe.test(rawBodyText.slice(0, 1200)) && (hasQrVisual || qrRe.test(headings));
        const hasDevicePrompt = deviceRe.test(rawBodyText.slice(0, 1200));
        const hasVisibleError = Boolean(body && (
          Array.from(body.querySelectorAll("[role='alert'], .error, .alert-danger, [aria-invalid='true']")).some((el) => isVisible(el) && ((el.textContent ?? "").trim().length > 0 || el.getAttribute("aria-invalid") === "true"))
          || errorRe.test(rawBodyText.slice(0, 1200))
        ));

        return {
          readyState: (document.readyState === "loading" || document.readyState === "interactive" ? document.readyState : "complete") as "loading" | "interactive" | "complete",
          isEmptyBody,
          isLoading,
          hasLoginTrigger,
          hasFederatedTrigger,
          hasPasskeyTrigger,
          hasQrPrompt,
          hasDevicePrompt,
          hasAltMethodTrigger,
          hasVisibleError,
          pageHeadingText: headings.toLowerCase(),
        };
      }));
      if (evaluated && typeof evaluated === "object" && typeof evaluated.readyState === "string") {
        summary = evaluated;
      }
    } catch { /* frame 跳走或非真实 Playwright frame 时忽略 */ }
  }

  let urlPath = "";
  try { urlPath = new URL(frame.url()).pathname.toLowerCase(); } catch { /* ignore */ }

  const attrOf = (input: ScannedInputRaw) => `${input.name} ${input.id} ${input.placeholder ?? ""} ${input.ariaLabel ?? ""} ${input.labelText ?? ""}`;
  const isCaptchaInput = (input: ScannedInputRaw) => CAPTCHA_RE.test(attrOf(input));
  const isBusinessInput = (input: ScannedInputRaw) => BUSINESS_CODE_RE.test(attrOf(input));

  const hasCaptcha = inputs.some(isCaptchaInput);
  const password = inputs.find((input) => input.type === "password" && input.autocomplete === "current-password")
    ?? inputs.find((input) => input.type === "password" && input.autocomplete !== "new-password")
    ?? inputs.find((input) => input.type === "password");
  const passwordIndex = password?.index;

  const targetFormIndex = password ? (password.formIndex ?? -1) : -1;
  const sameFormInputs = password
    ? (targetFormIndex >= 0 ? inputs.filter((input) => input.formIndex === targetFormIndex) : inputs)
    : inputs;
  const primaryAnchor = password ?? inputs[0];
  const formHeading = primaryAnchor?.headingText || summary?.pageHeadingText || "";
  const formSubmit = primaryAnchor?.submitText || "";
  const formAction = primaryAnchor?.formAction || "";
  const formPurpose = inputs.length ? classifyFormPurpose(sameFormInputs, formHeading, formSubmit, formAction, urlPath) : "unknown";

  // 验证码候选框：排除优惠码/业务码、图形验证码、搜索框；识别具体渠道（totp / sms / email / unknown）
  const codeCandidate = inputs.find((input) => {
    if (input.isSearch || isCaptchaInput(input) || isBusinessInput(input)) return false;
    if (input.type === "checkbox" || input.type === "radio" || input.type === "submit" || input.type === "button" || input.type === "file") return false;
    if (input.type === "password" && input.autocomplete !== "one-time-code" && !STRONG_TOTP_ATTR_RE.test(`${input.name} ${input.id}`)) return false;
    const direct = attrOf(input);
    const formCtx = `${input.headingText ?? ""} ${input.submitText ?? ""} ${input.nearbyText ?? ""}`;
    if (BUSINESS_CODE_RE.test(formCtx) && !TOTP_RE.test(direct) && !SMS_RE.test(direct) && !EMAIL_CODE_RE.test(direct)) return false;
    if (input.autocomplete === "one-time-code") return true;
    if (CODE_CANDIDATE_ATTR_RE.test(`${input.name} ${input.id}`)) return true;
    if (password === undefined && CODE_CANDIDATE_TEXT_RE.test(direct)) return true;
    return false;
  });

  let otpChannel: OtpChannel | undefined;
  let otpIndex: number | undefined;
  if (codeCandidate) {
    const direct = attrOf(codeCandidate);
    const formCtx = `${codeCandidate.headingText ?? ""} ${codeCandidate.submitText ?? ""} ${codeCandidate.nearbyText ?? ""} ${codeCandidate.formAction ?? ""} ${urlPath}`;
    const isLegacyMinimalMock = summary === undefined && codeCandidate.labelText === undefined && codeCandidate.nearbyText === undefined;
    otpChannel = classifyOtpChannel(direct, formCtx, `${codeCandidate.name} ${codeCandidate.id}`);
    if (otpChannel === "unknown" && isLegacyMinimalMock && (codeCandidate.autocomplete === "one-time-code" || /\botp\b/i.test(`${codeCandidate.name} ${codeCandidate.id}`))) {
      otpChannel = "totp";
    }
    // 只有明确证据指向验证器动态口令（TOTP）时才暴露 otpIndex，防止短信/邮件/来源不明码被误填
    if (otpChannel === "totp") otpIndex = codeCandidate.index;
  }

  const textInputs = inputs.filter((input) =>
    (input.type === "text" || input.type === "email" || input.type === "tel")
    && !input.isSearch
    && input.autocomplete !== "one-time-code"
    && input !== codeCandidate
    && !isCaptchaInput(input)
    && !isBusinessInput(input),
  );
  const pool = (() => {
    if (!password) return textInputs;
    const sameForm = (password.formIndex ?? -1) >= 0 ? textInputs.filter((input) => input.formIndex === password.formIndex) : [];
    const sameFormBefore = sameForm.filter((input) => input.index < password.index);
    if (sameFormBefore.length) return sameFormBefore;
    const allBefore = textInputs.filter((input) => input.index < password.index);
    return allBefore.length ? allBefore : sameForm;
  })();
  const nonSearch = pool.filter((input) => input.autocomplete === "username" || !(/\b(?:q|search|query)\b|search/i.test(`${input.name} ${input.id}`)));
  const usernameCandidates = password
    ? (nonSearch.length ? nonSearch : pool)
    : nonSearch.filter((input) => {
      const text = attrOf(input);
      if (input.autocomplete === "username") return true;
      if (NON_LOGIN_TEXT_INPUT_RE.test(text)) return false;
      if (codeCandidate && otpChannel && otpChannel !== "totp") return false;
      if (input.type === "email" || input.type === "tel") return formPurpose !== "business";
      return ACCOUNT_INPUT_CUE_RE.test(text);
    });
  const username = usernameCandidates.find((input) => input.autocomplete === "username" || input.type === "email")
    ?? usernameCandidates.filter((input) => ACCOUNT_INPUT_CUE_RE.test(attrOf(input))).at(-1)
    ?? (password ? usernameCandidates.at(-1) : undefined);

  const hasBusinessInput = inputs.some((input) => isBusinessInput(input) || NON_LOGIN_TEXT_INPUT_RE.test(attrOf(input)));
  let pageKind: LoginPageKind | undefined;
  if (formPurpose === "signup") {
    pageKind = "signup";
  } else if (formPurpose === "password_reset") {
    pageKind = "password_reset";
  } else if (codeCandidate && otpChannel === "sms" && !password) {
    pageKind = "sms_code";
  } else if (codeCandidate && otpChannel === "email" && !password) {
    pageKind = "email_code";
  } else if (codeCandidate && otpChannel === "unknown" && !password) {
    pageKind = "unknown_code";
  } else if (otpIndex !== undefined && !password && !username) {
    pageKind = "totp";
  } else if (password || username) {
    pageKind = "login";
  } else if (formPurpose === "business" || (hasBusinessInput && !summary?.hasLoginTrigger && !summary?.hasFederatedTrigger && !summary?.hasPasskeyTrigger)) {
    pageKind = "business_form";
  } else if (summary) {
    if (summary.isEmptyBody) pageKind = "blank";
    else if (summary.isLoading) pageKind = "loading";
    else if (summary.hasQrPrompt) pageKind = "qr";
    else if (summary.hasDevicePrompt) pageKind = "device_confirm";
    else if (summary.hasPasskeyTrigger && !summary.hasFederatedTrigger) pageKind = "passkey";
    else if (summary.hasFederatedTrigger) pageKind = "federated_only";
    else if (hasCaptcha) pageKind = "no_form";
    else pageKind = "no_form";
  }

  const signals: LoginPageSignals | undefined = (summary || otpChannel || hasCaptcha || formPurpose !== "unknown")
    ? {
      ...(summary?.hasLoginTrigger ? { hasLoginTrigger: true } : {}),
      ...(summary?.hasFederatedTrigger ? { hasFederatedTrigger: true } : {}),
      ...(summary?.hasPasskeyTrigger ? { hasPasskeyTrigger: true } : {}),
      ...(summary?.hasQrPrompt ? { hasQrPrompt: true } : {}),
      ...(summary?.hasDevicePrompt ? { hasDevicePrompt: true } : {}),
      ...(summary?.hasAltMethodTrigger ? { hasAltMethodTrigger: true } : {}),
      ...(summary?.hasVisibleError ? { hasVisibleError: true } : {}),
      ...(hasCaptcha ? { hasCaptcha: true } : {}),
      ...(formPurpose !== "unknown" ? { formPurpose } : {}),
      ...(otpChannel ? { otpChannel } : {}),
      ...(summary?.readyState ? { readyState: summary.readyState } : {}),
    }
    : undefined;

  return {
    inputs: inputs.map(({
      formIndex: _formIndex,
      isSearch: _isSearch,
      inputMode: _inputMode,
      maxLength: _maxLength,
      placeholder: _placeholder,
      ariaLabel: _ariaLabel,
      labelText: _labelText,
      headingText: _headingText,
      submitText: _submitText,
      formAction: _formAction,
      nearbyText: _nearbyText,
      ...input
    }) => ({ ...input, beforePassword: passwordIndex === undefined || input.index < passwordIndex })),
    ...(username ? { usernameIndex: username.index } : {}),
    ...(password ? { passwordIndex } : {}),
    ...(otpIndex !== undefined ? { otpIndex } : {}),
    ...(pageKind ? { pageKind } : {}),
    ...(signals ? { signals } : {}),
  };
}

/** 扫描同浏览器上下文中的其他关联标签页／弹窗，只返回脱敏后的地址与轻量状态。 */
async function inspectRelatedTabs(page: Page, currentHost: string): Promise<RelatedLoginTab[] | undefined> {
  const context = typeof page.context === "function" ? page.context() : undefined;
  const pages = typeof context?.pages === "function" ? context.pages() : [];
  if (pages.length <= 1) return undefined;
  const others = pages.filter((candidate) => candidate !== page && !(typeof candidate.isClosed === "function" && candidate.isClosed())).slice(0, 6);
  if (!others.length) return undefined;
  const tabs: RelatedLoginTab[] = [];
  for (const other of others) {
    const rawUrl = typeof other.url === "function" ? other.url() : "";
    const parsed = parseUrl(rawUrl);
    const otherHost = parsed && /^https?:$/.test(parsed.protocol) ? parsed.hostname.toLowerCase().replace(/\.$/, "") || undefined : undefined;
    let state: RelatedLoginTab["state"] = !otherHost ? "blank" : "other";
    if (otherHost && typeof other.evaluate === "function") {
      try {
        const probe = await Promise.race([
          other.evaluate(pageFunction(() => {
            const isVisible = (el: Element) => {
              const s = window.getComputedStyle(el);
              return s.display !== "none" && s.visibility !== "hidden" && el.getClientRects().length > 0;
            };
            if (document.readyState === "loading") return { tabState: "loading" as const };
            const inputs = Array.from(document.querySelectorAll("input")).filter((el) => {
              const input = el as HTMLInputElement;
              return input.type !== "hidden" && !input.disabled && isVisible(input);
            });
            const hasForm = inputs.some((el) => {
              const input = el as HTMLInputElement;
              const type = input.type.toLowerCase();
              return type === "password" || input.autocomplete.toLowerCase() === "username" || input.autocomplete.toLowerCase() === "one-time-code" || type === "email";
            });
            if (hasForm) return { tabState: "form" as const };
            const textLen = (document.body?.innerText ?? "").replace(/\s+/g, " ").trim().length;
            if (textLen === 0 && inputs.length === 0) return { tabState: "blank" as const };
            return { tabState: "other" as const };
          })),
          new Promise<{ tabState: "other" }>((resolve) => setTimeout(() => resolve({ tabState: "other" }), 800)),
        ]);
        if (probe && typeof probe === "object" && (probe.tabState === "blank" || probe.tabState === "loading" || probe.tabState === "form" || probe.tabState === "other")) {
          state = probe.tabState;
        }
      } catch { /* 其他页签正在跳转或已关闭 */ }
    }
    tabs.push({
      url: sanitizeLoginUrl(rawUrl),
      ...(otherHost ? { host: otherHost } : {}),
      state,
      sameSite: Boolean(currentHost && otherHost && sameSite(currentHost, otherHost)),
      active: false,
    });
  }
  return tabs.length ? tabs : undefined;
}

/**
 * 看页面所有 frame（含跨域的进程外 iframe）：最外层有账号或密码框就用最外层，没有就用第一个有可见密码框的 frame，
 * 再没有就用第一个有可见验证码/用户名框或特定登录状态的 frame。网址核对用这个 frame 的网址。
 * 遇到空白弹窗（about:blank）返回 pageKind="blank" 而不是抛错，让助手能观察并接续处理。
 */
export async function pageInfo(page: Page): Promise<PageInfo> {
  const frames = orderedFrames(page);
  const scans = await Promise.all(frames.map(async (frame) => ({ frame, ...(await scanFrame(frame)) })));
  const main = scans[0]!;
  const isSpecificAuth = (scan: (typeof scans)[number]) =>
    scan.pageKind === "sms_code" || scan.pageKind === "email_code" || scan.pageKind === "unknown_code"
    || scan.pageKind === "passkey" || scan.pageKind === "qr" || scan.pageKind === "device_confirm"
    || scan.pageKind === "federated_only";
  const chosen = (main.usernameIndex !== undefined || main.passwordIndex !== undefined) ? main
    : scans.find((scan) => scan.passwordIndex !== undefined && scan.pageKind === "login")
    ?? scans.find((scan) => scan.passwordIndex !== undefined)
    ?? scans.find((scan) => scan.otpIndex !== undefined)
    ?? scans.find((scan) => scan.usernameIndex !== undefined)
    ?? scans.find(isSpecificAuth)
    ?? main;
  const rawUrl = chosen.frame.url() || page.url();
  const parsed = parseUrl(rawUrl);
  const host = parsed && /^https?:$/.test(parsed.protocol) ? parsed.hostname.toLowerCase().replace(/\.$/, "") || "" : "";
  const port = parsed && host ? portOfUrl(parsed) : "";
  const ordinal = frames.filter((frame) => frame.url() === chosen.frame.url()).indexOf(chosen.frame);
  const pageKind: LoginPageKind | undefined = !host ? "blank" : chosen.pageKind;
  const needsTabs = !host || (pageKind !== undefined && pageKind !== "login" && pageKind !== "totp");
  const relatedTabs = needsTabs ? await inspectRelatedTabs(page, host) : undefined;
  const signals: LoginPageSignals | undefined = (chosen.signals || relatedTabs)
    ? { ...(chosen.signals ?? {}), ...(relatedTabs ? { relatedTabs } : {}) }
    : undefined;
  return {
    url: rawUrl,
    pageUrl: page.url(),
    host,
    port,
    frameUrl: chosen.frame.url(),
    frameOrdinal: Math.max(ordinal, 0),
    inputs: chosen.inputs,
    ...(chosen.usernameIndex === undefined ? {} : { usernameIndex: chosen.usernameIndex }),
    ...(chosen.passwordIndex === undefined ? {} : { passwordIndex: chosen.passwordIndex }),
    ...(chosen.otpIndex === undefined ? {} : { otpIndex: chosen.otpIndex }),
    ...(pageKind ? { pageKind } : {}),
    ...(signals ? { signals } : {}),
  };
}

function assertDesktopNotTaken(runtime: HobRuntime, screenId: string): void {
  if (runtime.desktopControl?.state("", screenId).taken) {
    throw new Error("用户正在操作云桌面，等用户操作完再试；着急的话，用 ask_user 问一声。");
  }
}

function buildObservationOnlyPageInfo(obs: BrowserAuthObservation): PageInfo {
  const rawUrl = obs.originTarget?.sanitizedUrl ?? "about:blank";
  const parsed = parseUrl(rawUrl);
  const host = parsed && /^https?:$/.test(parsed.protocol) ? parsed.hostname.toLowerCase().replace(/\.$/, "") || "" : "";
  const port = parsed && host ? portOfUrl(parsed) : "";
  const pageKind: LoginPageKind = !host ? "blank" : "no_form";
  return {
    url: rawUrl,
    pageUrl: rawUrl,
    host,
    port,
    frameUrl: rawUrl,
    frameOrdinal: 0,
    inputs: [],
    pageKind,
    signals: { browserObservation: obs },
  };
}

/** 在无法走 raw-CDP（如纯 Playwright 上下文测试）时，仍用真实页面列表与 opener 拦截同域多页或多弹窗歧义。 */
async function detectPlaywrightPageAmbiguity(
  page: Page,
  site: string | undefined,
  screenId: string,
): Promise<BrowserAuthObservation | undefined> {
  const context = typeof page.context === "function" ? page.context() : undefined;
  const rawPages = typeof context?.pages === "function" ? context.pages() : [];
  const openPages = rawPages.filter((candidate) => !(typeof candidate.isClosed === "function" && candidate.isClosed()));
  if (openPages.length <= 1) return undefined;

  const resolved = await resolveLoginPage(openPages, { site, rejectAmbiguous: true, followCorrelatedPopup: true });
  const now = Date.now();
  if (resolved.status === "ambiguous") {
    const reason = resolved.reason === "multiple_correlated_popups"
      ? "multiple_correlated_popups" as const
      : "multiple_origin_targets" as const;
    const summaryText = reason === "multiple_correlated_popups"
      ? `检测到多窗口/多标签歧义（原站同时关联了 ${resolved.candidateCount} 个弹窗）。已停止猜测与填写，也未扩大授权，请先明确目标标签或关闭多余窗口，避免跨窗口预授权、误点或误填。`
      : `检测到多窗口/多标签歧义（存在 ${resolved.candidateCount} 个候选原站页面且缺少唯一关联证明）。已停止猜测与填写，也未扩大授权，请先明确目标标签或关闭多余窗口，避免跨窗口预授权、误点或误填。`;
    return {
      screenId,
      observedAt: now,
      phase: "ambiguous",
      fedcmProbe: { status: "not_requested" },
      ambiguity: { reason, candidateCount: resolved.candidateCount, distinctWindowCount: 1 },
      uncorrelatedTargetCount: Math.max(0, openPages.length - resolved.candidateCount),
      totalTargetCount: openPages.length,
      summaryText,
    };
  }
  if (resolved.status === "none" && !parseObservedSiteTarget(site)) {
    return {
      screenId,
      observedAt: now,
      phase: "ambiguous",
      fedcmProbe: { status: "not_requested" },
      ambiguity: { reason: "multiple_unclear_pages", candidateCount: openPages.length, distinctWindowCount: 1 },
      uncorrelatedTargetCount: openPages.length,
      totalTargetCount: openPages.length,
      summaryText: `检测到多窗口/多标签歧义（存在 ${openPages.length} 个不明目的的页面且缺少唯一关联证明）。已停止猜测与填写，也未扩大授权，请先明确目标标签或关闭多余窗口，避免跨窗口预授权、误点或误填。`,
    };
  }
  return undefined;
}

export async function inspectCurrentPage(runtime: HobRuntime, assistantId: string, target: LoginDesktopTarget = {}, site?: string): Promise<PageInfo> {
  const screenId = resolveScreenId(runtime, assistantId, target.screenId);
  assertScreenBelongsToAssistant(runtime, assistantId, screenId);
  target.assertScreenUnchanged?.();
  assertDesktopNotTaken(runtime, screenId);

  const trackerKey = `login:${assistantId}:${screenId}`;
  const desktop = runtime.desktop?.view?.();
  const desktopReady = Boolean(desktop?.enabled && desktop.url && desktop.tokenConfigured);

  let obs: BrowserAuthObservation | undefined;
  if (desktopReady) {
    const initial = await observeScreenBrowserAuth(runtime, assistantId, screenId, {
      originSite: site,
      ownerJobId: target.ownerJobId,
      probeFedCm: false,
      trackerKey,
    });
    target.assertScreenUnchanged?.();
    assertDesktopNotTaken(runtime, screenId);
    if (initial.totalTargetCount > 0) {
      // 多页面且无任何页面能证实与目标站点关联（多个不明目的页或纯站点名下有多个独立标签）：不猜测，直接按多页歧义停止
      if (initial.phase === "idle" && initial.totalTargetCount > 1) {
        obs = {
          ...initial,
          phase: "ambiguous",
          ambiguity: {
            reason: "multiple_unclear_pages",
            candidateCount: initial.totalTargetCount,
            distinctWindowCount: 1,
          },
          summaryText: `检测到多窗口/多标签歧义（存在 ${initial.totalTargetCount} 个不明目的的页面且缺少唯一关联证明）。已停止猜测与填写，也未扩大授权，请先明确目标标签或关闭多余窗口，避免跨窗口预授权、误点或误填。`,
        };
      } else {
        obs = initial;
      }
    }
  }

  // 明确存在多页歧义、关联弹窗进行中（空白/加载/停滞/外部弹窗）或刚回跳到原站待核实：
  // 直接返回只读脱敏观察结果，无需附加 Playwright、不猜测标签、不扫描敏感页内容、不填凭据。
  if (obs && (
    obs.phase === "ambiguous"
    || obs.phase === "popup_blank_loading"
    || obs.phase === "popup_blank_stalled"
    || obs.phase === "popup_active"
    || (obs.phase === "returned_to_origin" && obs.returnConfirmation?.signal !== "same_target_returned")
  )) {
    return buildObservationOnlyPageInfo(obs);
  }

  const session = new DesktopToolSession(runtime, assistantId, false, undefined, false, undefined, undefined, desktopSessionOptions(screenId, target.ownerJobId));
  try {
    const info = await session.withCurrentPage(async (page) => {
      target.assertScreenUnchanged?.();
      assertDesktopNotTaken(runtime, screenId);
      if (!obs) {
        const pwAmbiguity = await detectPlaywrightPageAmbiguity(page, site, screenId);
        if (pwAmbiguity) return buildObservationOnlyPageInfo(pwAmbiguity);
      }
      const scanned = await pageInfo(page);
      if (!scanned.host) return scanned;
      const snap = await captureTargetBinding(page, scanned);
      return snap.frameMissing ? scanned : { ...scanned, targetBinding: snap.binding };
    }, site);

    target.assertScreenUnchanged?.();
    assertDesktopNotTaken(runtime, screenId);

    // 按需探测原生 FedCM：仅在无直接可填表单且当前尚未发现弹窗/歧义/回跳时触发，普通密码页零额外等待
    const hasDirectForm = info.usernameIndex !== undefined || info.passwordIndex !== undefined || info.otpIndex !== undefined;
    // 普通纯密码/验证码表单页（无第三方登录入口）不保留跨页“同标签外部跳转”追踪，避免同标签后续切去其他站点时误判为 OAuth 跳转
    if (hasDirectForm && !info.signals?.hasFederatedTrigger && obs?.phase === "on_origin") {
      clearScreenBrowserAuthTrackers(runtime, screenId);
    }
    if (
      desktopReady
      && obs
      && !hasDirectForm
      && obs.phase === "on_origin"
      && obs.fedcmProbe.status === "not_requested"
    ) {
      const fedcmObs = await observeScreenBrowserAuth(runtime, assistantId, screenId, {
        originSite: site,
        ...(obs.originTarget ? { originTargetId: obs.originTarget.targetId } : {}),
        ownerJobId: target.ownerJobId,
        probeFedCm: true,
        trackerKey,
      });
      target.assertScreenUnchanged?.();
      assertDesktopNotTaken(runtime, screenId);
      if (fedcmObs.totalTargetCount > 0) obs = fedcmObs;
    }

    if (!obs) return info;
    return {
      ...info,
      signals: {
        ...(info.signals ?? {}),
        browserObservation: obs,
      },
    };
  } finally {
    await session.dispose();
  }
}

function withTargetKind(binding: LoginTargetBinding | undefined, expectedKind: NonNullable<LoginTargetBinding["expectedKind"]>): LoginTargetBinding | undefined {
  return binding ? { ...binding, expectedKind } : undefined;
}

const inspect = inspectCurrentPage;

export async function credentialCandidates(
  runtime: HobRuntime,
  assistantId: string,
  site: string,
  account?: string,
  pageUrl?: string,
  options?: CredentialQueryOptions,
): Promise<FillLoginCandidate[]> {
  const result = await queryCredentialCandidates(runtime, assistantId, site, account, pageUrl, options);
  return result.candidates;
}

async function querySiteCredentials(
  runtime: HobRuntime,
  assistantId: string,
  site: string,
  account: string | undefined,
  info: PageInfo,
  options: CredentialQueryOptions,
): Promise<CredentialQueryResult> {
  const first = await queryCredentialCandidates(runtime, assistantId, site, account, info.url, options);
  // 登录框在别的网站的 iframe 里（统一登录这类）：用户说的网站名对不上 frame 的网址时，按 frame 的网址再找一次
  if (!first.candidates.length && !first.requestedProviderFailure && info.frameUrl !== info.pageUrl) {
    const byHost = await queryCredentialCandidates(runtime, assistantId, info.host, account, info.url, options);
    if (byHost.candidates.length || !first.providerReports.length) return byHost;
  }
  return first;
}

function approvalQueryMeta(candidates: FillLoginCandidate[], query?: CredentialQueryResult): Pick<FillLoginApproval, "providerReports" | "queryCompleteness" | "groups"> {
  if (!query) return {};
  return {
    ...(query.providerReports.length ? { providerReports: query.providerReports } : {}),
    queryCompleteness: query.completeness,
    ...(candidates.length ? { groups: groupFillCandidates(candidates) } : {}),
  };
}

function appendUnavailableNote(text: string, query?: CredentialQueryResult): string {
  const note = query ? formatUnavailableNote(query.providerReports) : undefined;
  return note ? `${text} ${note}` : text;
}

export function matchingCandidates(candidates: FillLoginCandidate[], pageUrl: string): FillLoginCandidate[] {
  return candidates.filter((candidate) => urisMatchUrl(candidate.uris, pageUrl));
}

function providerNamesOf(candidates: FillLoginCandidate[]): string {
  return [...new Set(candidates.map((candidate) => candidate.providerName))].join("、");
}

/** 存了几条登录却说不清填哪条时回给模型的几种原因（验证码页用）。 */
function savedHostsOf(candidates: FillLoginCandidate[]): string {
  return [...new Set(candidates.flatMap((candidate) => candidate.uris.map((entry) => displayHostOf(credentialUriText(entry)) ?? credentialUriText(entry)).filter(Boolean)))].join("、");
}

export function loginSiteLabel(site: string): string {
  return /^https?:\/\//i.test(site) ? sanitizeLoginUrl(site) : site;
}

function selfTitle(site: string): string {
  return t("需要登录：{site}", { site: loginSiteLabel(site) });
}

function formatRelatedTabsNote(tabs: RelatedLoginTab[] | undefined): string {
  if (!tabs?.length) return "";
  const labelOf = (state: RelatedLoginTab["state"]) =>
    state === "form" ? "已出现表单输入框" : state === "loading" ? "加载中" : state === "blank" ? "空白页" : "非表单页";
  const parts = tabs.map((tab) => `${tab.url}（${labelOf(tab.state)}）`);
  return `同浏览器中另开有其他标签页／弹窗：${parts.join("；")}。`;
}

/** 页面未识别到可直接填写的登录表单，或存在需助手先处理的跨窗口/原生弹窗/回跳/歧义状态时，向当前助手返回脱敏、最少必要信息的进度说明（不自动转 self 卡）。 */
function buildHandoffText(
  runtime: HobRuntime,
  screenId: string,
  site: string,
  info: PageInfo,
  kind: LoginPageKind,
  extra: { hasSavedPasskey?: boolean; query?: CredentialQueryResult } = {},
): string {
  const safeUrl = sanitizeLoginUrl(info.url);
  const signals = info.signals;
  const obs = signals?.browserObservation;

  // 有服务端只读浏览器观察结论且处于跨窗口/空白弹窗/原生 FedCM/回跳/多页歧义阶段：
  // 只返回已证实关联的最少必要脱敏状态，不泄露无关标签页 URL，不猜测、不填、不误报登录成功。
  if (obs && (
    obs.phase === "ambiguous"
    || obs.phase === "popup_blank_loading"
    || obs.phase === "popup_blank_stalled"
    || obs.phase === "popup_active"
    || obs.phase === "fedcm_dialog"
    || obs.phase === "returned_to_origin"
    || obs.phase === "redirecting_same_tab"
  )) {
    const obsSig = [
      obs.phase,
      obs.originTarget?.sanitizedUrl ?? safeUrl,
      obs.correlatedPopup?.sanitizedUrl ?? "",
      obs.fedcm?.dialogType ?? "",
      obs.fedcm?.accountCount ?? "",
      obs.returnConfirmation?.signal ?? "",
      obs.ambiguity?.reason ?? "",
    ].join("|");
    const repeatCount = obs.phase === "returned_to_origin"
      ? 1
      : recordNoFieldsRepeat(runtime, screenId, info.host || site, `obs:${obsSig}`);
    const repeatNote = repeatCount >= 2
      ? "与上次检查相比状态未见变化：不要反复点击同一入口或盲调 login；若确认需要用户本人操作、选号或授权，再传 self: true 调用 login 请用户介入。"
      : "";
    return [obs.summaryText, repeatNote].filter(Boolean).join("");
  }

  // 当已由服务端真实窗口观察确认原页状态时，不把未证实关联的其他标签页 URL 泄露给助手；
  // 仅在无服务端观察（如纯页面单元测试）时保留既有 relatedTabs 提示。
  const tabsNote = obs ? "" : formatRelatedTabsNote(signals?.relatedTabs);
  const guardNote = obs?.fedcmProbe.status === "skipped" && obs.fedcmProbe.reason === "multi_window_popup_guard"
    ? "检测到另有独立浏览器窗口，已跳过原生 FedCM 探测以避免多窗口异常，请勿跨窗口猜测。"
    : "";
  const errorNote = signals?.hasVisibleError ? "页面上检测到错误或失败提示。" : "";
  const passkeyNote = extra.hasSavedPasskey
    ? "密码管理器中存有该站通行密钥，如页面提供通行密钥入口，进入后可调 login（必要时传 passkey: true）。"
    : "";
  const blockingReports = (extra.query?.providerReports ?? []).filter((r) => isBlockingUnavailableStatus(r.status));
  const blockingText = blockingReports.map(formatProviderIssueText).filter(Boolean).join("；");
  const secretDisabledNames = extra.query ? secretDisabledQueriedProviders(extra.query) : [];
  const providerNote = blockingText
    ? (kind === "passkey"
        ? `部分凭据来源未就绪（${blockingText}），暂时无法确认其中是否存有该站通行密钥。`
        : `部分凭据来源未就绪（${blockingText}）。`)
    : secretDisabledNames.length > 0
      ? `${secretDisabledNames.join("、")} 的凭据读取工具已关闭，无法读取或代填该站凭据。`
      : "";
  const providerSig = `${blockingReports.map((r) => `${r.provider}:${r.status}`).join(",")}|${secretDisabledNames.join(",")}`;
  const tabsSig = obs ? "" : (signals?.relatedTabs ?? []).map((tab) => `${tab.url}:${tab.state}`).join(",");
  const sig = `${safeUrl}|${kind}|${Number(Boolean(signals?.hasLoginTrigger))}|${Number(Boolean(signals?.hasFederatedTrigger))}|${Number(Boolean(signals?.hasAltMethodTrigger))}|${Number(Boolean(signals?.hasVisibleError))}|${tabsSig}|${guardNote}|${providerSig}`;
  const repeatCount = recordNoFieldsRepeat(runtime, screenId, info.host || site, sig);
  const repeatNote = repeatCount >= 2
    ? "与上次检查相比页面状态未见变化：不要反复点击同一无进展入口或重复盲调 login；请换一条安全可行的入口、检查其他页签或错误提示，若确认只能由用户本人操作或需要授权，再传 self: true 调用 login 请用户介入。"
    : "";

  let lead: string;
  let guidance: string;
  if (kind === "blank") {
    lead = `当前页面（${safeUrl}）为空白页或尚未加载出内容。`;
    guidance = "请先稍等跳转完成，检查原窗口和其他已打开标签页／弹窗是否已出现登录表单或错误提示；确认停滞后再安全重试一次入口，不要循环点击；确实需要用户处理时再传 self: true 调用 login。";
  } else if (kind === "loading") {
    lead = `当前页面（${safeUrl}）仍在加载或跳转中，尚未出现可填写的登录表单。`;
    guidance = "请等待页面加载或跳转完成，并检查关联页签／弹窗是否已打开登录页，出现表单后再调 login；不要循环盲点，确认卡死或需用户处理时再传 self: true。";
  } else if (kind === "federated_only") {
    lead = `当前页面（${safeUrl}）上没有账号密码框，仅检测到第三方账号登录入口。`;
    guidance = "请先在 login 外部检查非敏感页面内容、折叠入口或已打开的关联弹窗／页签，确认是否有账号密码／通行密钥切换入口，或在已有授权范围内进入登录表单后再调 login；若需要用户选择第三方账号、同意授权或本人验证，传 self: true 调用 login 请用户介入。";
  } else if (kind === "passkey") {
    lead = `当前页面（${safeUrl}）检测到通行密钥／安全密钥登录入口，未发现账号密码框。`;
    guidance = blockingText
      ? "请先让用户恢复或解锁未就绪的凭据来源后再调 login（必要时传 passkey: true）；也可先在 login 外部检查页面是否有账号密码等其他登录切换入口，若确认只能由用户本人操作再传 self: true 调用 login。"
      : secretDisabledNames.length > 0
        ? `请到「插件 → ${secretDisabledNames.join("、")}」启用凭据读取工具后再调 login（必要时传 passkey: true）；也可先在 login 外部检查页面是否有其他登录切换入口，若确认只能由用户本人操作再传 self: true 调用 login。`
        : "请先在 login 外部检查页面是否有账号密码等其他登录切换入口或已打开的关联页签；若确认只能由用户本人使用设备或硬件安全密钥完成登录，再传 self: true 调用 login。";
  } else if (kind === "qr") {
    lead = `当前页面（${safeUrl}）显示扫码登录，同时检测到可切换其他登录方式的入口。`;
    guidance = "请先检查能否切到账号密码或通行密钥登录入口，出现表单后再调 login；若确认只能由用户本人扫码，传 self: true 调用 login 请用户在云桌面扫码。";
  } else if (kind === "device_confirm") {
    lead = `当前页面（${safeUrl}）提示设备确认，同时检测到可切换其他登录或验证方式的入口。`;
    guidance = "请先检查能否改用已授权的密码、验证器动态口令或通行密钥；若确认只能由用户本人在手机或设备上确认，传 self: true 调用 login 请用户介入。";
  } else if (kind === "sms_code" || kind === "email_code") {
    const channelName = kind === "sms_code" ? "手机短信验证码" : "邮件验证码";
    lead = `当前页面（${safeUrl}）需要${channelName}（不是验证器动态口令，未触发密码管理器代填），同时检测到可切换其他验证或登录方式的入口。`;
    guidance = `请先检查能否切到验证器动态口令、密码或通行密钥；若确认只能由用户本人完成${channelName}，传 self: true 调用 login 请用户在云桌面完成。`;
  } else if (kind === "business_form") {
    lead = `当前页面（${safeUrl}）上只有非登录业务表单（如优惠码、邀请码、搜索或订阅输入），没有登录或验证器动态口令框，Hob 没有触发填写。`;
    guidance = "请先在 login 外部打开真正的登录页、查找隐藏登录入口或检查关联页签后再调 login；不要对业务表单误用登录填写。";
  } else if (kind === "unknown_code") {
    lead = `当前页面（${safeUrl}）检测到验证码类输入框，但上下文无法确认是验证器动态口令、短信／邮件验证码还是非登录业务码，Hob 未猜测或触发代填。`;
    guidance = "请先在 login 外部检查非敏感页面提示与可用验证方式；若确认是其他方式可先切换，若确认只能由用户本人填写验证码，传 self: true 调用 login 请用户完成。";
  } else if (signals?.hasLoginTrigger) {
    lead = `当前页面（${safeUrl}）上没有账号密码框，但检测到可展开或进入登录的页面入口。`;
    guidance = "请先在 login 外部展开或打开真正的登录表单，或切换到已打开的登录页签／弹窗后再调 login；若确认只能由用户本人完成登录，再传 self: true 调用 login。";
  } else {
    lead = `当前页面（${safeUrl}）上没有账号密码框。`;
    guidance = "请先在 login 外部检查页面上的隐藏登录入口、导航菜单或已打开的关联页签／弹窗，打开真正的登录表单后再调 login；若确认只能由用户本人完成登录或授权，再传 self: true 调用 login。";
  }
  return [lead, errorNote, guardNote, tabsNote, passkeyNote, providerNote, repeatNote || guidance].filter(Boolean).join("");
}

/** 录入卡、抓到的登录存到哪：自带密码库（id 是 vault）排第一当默认，其余照插件顺序；同一个插件只列一次。 */
export function entryProviders(runtime: HobRuntime, assistantId: string, preferredProvider?: string): LoginEntryApproval["providers"] {
  return selectEntryProviders(runtime, assistantId, preferredProvider ? { preferredProvider } : {});
}

/** 两个主机是不是同一个网站：一个是另一个的子域名，或者最后两段相同（accounts.example.com 和 docs.example.com）。 */
function sameSite(a: string, b: string): boolean {
  // ponytail: 只比最后两段，co.uk 这类公共后缀下的不同网站会被当成同一个（只是少开一个标签页），要准再接公共后缀表
  return hostsMatch(a, b) || hostsMatch(b, a) || a.split(".").slice(-2).join(".") === b.split(".").slice(-2).join(".");
}

/**
 * 自己登录卡出卡前，把要登录的网站在助手的浏览器里打开并提到最前，用户点「去登录」看到的就是这个页面。
 * 当前页面已经在这个网站上（助手先打开了登录页）就不动；空白页直接用，否则开一个新标签页，不冲掉助手正在看的页面。
 * 打不开时返回原因，卡照出，原因交给模型转告用户。
 */
async function openSiteForLogin(runtime: HobRuntime, assistantId: string, site: string, target: LoginDesktopTarget = {}): Promise<string | undefined> {
  const parsed = parseUrl(site);
  const host = parsed && /^https?:$/.test(parsed.protocol) && parsed.hostname.includes(".") ? parsed.hostname.toLowerCase() : undefined;
  const screenId = resolveScreenId(runtime, assistantId, target.screenId);
  assertScreenBelongsToAssistant(runtime, assistantId, screenId);
  const session = new DesktopToolSession(runtime, assistantId, false, undefined, false, undefined, undefined, desktopSessionOptions(screenId, target.ownerJobId));
  try {
    await session.withCurrentPage(async (page) => {
      target.assertScreenUnchanged?.();
      if (!host) return;
      const current = parseUrl(page.url());
      const web = current !== undefined && /^https?:$/.test(current.protocol);
      if (web && sameSite(current.hostname.toLowerCase(), host)) {
        if (typeof page.bringToFront === "function") await page.bringToFront().catch(() => {});
        return;
      }
      const tab = web ? await page.context().newPage() : page;
      await tab.goto(parsed!.href, { waitUntil: "commit", timeout: 20_000 });
      await tab.bringToFront();
    }, site);
    target.assertScreenUnchanged?.();
    await openDesktopBrowserScreen(runtime, screenId);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally { await session.dispose(); }
}

export async function prepareLogin(
  runtime: HobRuntime,
  assistantId: string,
  site: string,
  account?: string,
  self = false,
  options: LoginDecisionOptions = {},
): Promise<LoginPreparation> {
  const screenId = resolveScreenId(runtime, assistantId, options.screenId);
  assertScreenBelongsToAssistant(runtime, assistantId, screenId);
  options.assertScreenUnchanged?.();
  const target: LoginDesktopTarget = {
    screenId,
    ...(options.ownerJobId ? { ownerJobId: options.ownerJobId } : {}),
    ...(options.place ? { place: options.place } : {}),
    ...(options.assertScreenUnchanged ? { assertScreenUnchanged: options.assertScreenUnchanged } : {}),
  };
  if (self || (!options.providerId?.trim() && !runtime.plugins.hasCredentialProvider(assistantId))) {
    const failed = await openSiteForLogin(runtime, assistantId, site, target);
    assertScreenBelongsToAssistant(runtime, assistantId, screenId);
    options.assertScreenUnchanged?.();
    return { kind: "self", title: selfTitle(site), note: failed ? `但没能在云桌面里打开它：${failed}。把这个情况告诉用户` : "页面已在云桌面的浏览器里打开" };
  }
  assertDesktopNotTaken(runtime, screenId);
  return decideLogin(runtime, assistantId, site, account, await inspect(runtime, assistantId, target, site), { ...options, screenId });
}

/** 看过页面以后的决定。读页面那一步在 prepareLogin 里，这里直接给页面信息，测试不用真浏览器。 */
export async function decideLogin(
  runtime: HobRuntime,
  assistantId: string,
  site: string,
  account: string | undefined,
  info: PageInfo,
  options: LoginDecisionOptions = {},
): Promise<LoginPreparation> {
  const screenId = resolveScreenId(runtime, assistantId, options.screenId);
  assertScreenBelongsToAssistant(runtime, assistantId, screenId);
  options.assertScreenUnchanged?.();
  const target: LoginDesktopTarget = {
    screenId,
    ...(options.ownerJobId ? { ownerJobId: options.ownerJobId } : {}),
    ...(options.place ? { place: options.place } : {}),
    ...(options.assertScreenUnchanged ? { assertScreenUnchanged: options.assertScreenUnchanged } : {}),
  };
  const isolated = isIsolatedScreen(runtime, screenId);
  const queryBase: CredentialQueryOptions = {
    screenId,
    isolated,
    isRecent: (candidate, scope) => recentFor(runtime, screenId, candidate, scope),
    ...(options.providerId ? { providerId: options.providerId } : {}),
    ...(options.preferredCandidate ? { preferredCandidate: options.preferredCandidate } : {}),
    ...(options.tabKey ? { tabKey: options.tabKey } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  };
  // 服务端只读浏览器观察优先拦截：多窗口/同域多页/不明目的多页歧义、已证实关联弹窗、原生 FedCM 对话框、原站回跳待核实与无表单同页跳转，
  // 绝不猜测窗口、不误填、不扩大授权，也不误报登录成功。
  const obs = info.signals?.browserObservation;
  if (obs) {
    const hasDirectForm = info.usernameIndex !== undefined || info.passwordIndex !== undefined || info.otpIndex !== undefined;
    const isPopupReturn = obs.phase === "returned_to_origin" && obs.returnConfirmation?.signal !== "same_target_returned";
    const isSameTabReturnWithoutForm = obs.phase === "returned_to_origin" && obs.returnConfirmation?.signal === "same_target_returned" && !hasDirectForm;
    if (
      obs.phase === "ambiguous"
      || obs.phase === "popup_blank_loading"
      || obs.phase === "popup_blank_stalled"
      || obs.phase === "popup_active"
      || obs.phase === "fedcm_dialog"
      || isPopupReturn
      || isSameTabReturnWithoutForm
      || (obs.phase === "redirecting_same_tab" && !hasDirectForm)
    ) {
      return { kind: "message", text: buildHandoffText(runtime, screenId, site, info, info.pageKind ?? "no_form") };
    }
  }
  // 助手明说这个页面要用通行密钥 / 安全密钥：空白页先返回脱敏状态，其余按通行密钥走
  if (options.passkey) {
    if (!info.host || info.pageKind === "blank") return { kind: "message", text: buildHandoffText(runtime, screenId, site, info, "blank") };
    return preparePasskeyLogin(runtime, assistantId, site, account, info, undefined, options.place, target, undefined, queryBase);
  }
  const safeUrl = sanitizeLoginUrl(info.url);
  // 明确识别为注册、重置／修改密码或非登录业务表单（优惠码、邀请码、订阅等）：绝不触发登录审批或密码库 TOTP
  if (info.pageKind === "signup") {
    return { kind: "message", text: `当前页面（${safeUrl}）是注册新账号表单，不是已有账号的登录页，Hob 没有触发登录填写。如果要注册新账号，请改用 fill_new_password；如果本来要登录已有账号，请先切回登录页面再调 login。` };
  }
  if (info.pageKind === "password_reset") {
    return { kind: "message", text: `当前页面（${safeUrl}）是重置或修改密码表单，不是登录页，Hob 没有触发登录填写。如果要设置或修改密码，请改用 fill_new_password；如果本来要登录，请先回到登录页面再调 login。` };
  }
  if (info.pageKind === "business_form") {
    return { kind: "message", text: buildHandoffText(runtime, screenId, site, info, "business_form") };
  }
  // 短信／邮件验证码：不能用密码管理器的验证器 TOTP 代填；有切换其他验证方式入口时先交回助手，纯本人验证直接请用户完成
  if (info.pageKind === "sms_code" || info.pageKind === "email_code") {
    if (info.signals?.hasAltMethodTrigger || info.signals?.hasLoginTrigger || info.signals?.hasPasskeyTrigger) {
      return { kind: "message", text: buildHandoffText(runtime, screenId, site, info, info.pageKind) };
    }
    const channelLabel = info.pageKind === "sms_code" ? "手机短信验证码" : "邮件验证码";
    const why = `当前页面需要${channelLabel}，不能用密码管理器的验证器动态口令代填，需用户本人完成。`;
    return {
      kind: "self",
      title: selfTitle(site),
      detail: info.pageKind === "sms_code"
        ? t("当前页面需要手机短信验证码，不是验证器动态口令，Hob 无法代填，请你在云桌面里完成验证。")
        : t("当前页面需要邮件验证码，不是验证器动态口令，Hob 无法代填，请你在云桌面里完成验证。"),
      why,
      endTurn: `${why}已请用户在云桌面里自己完成这一步验证，这一轮先到这里；用户完成后会告诉你。`,
    };
  }
  // 来源不明的验证码框：证据不足时不猜测、不填 TOTP，交回助手查证非敏感上下文
  if (info.pageKind === "unknown_code") {
    return { kind: "message", text: buildHandoffText(runtime, screenId, site, info, "unknown_code") };
  }
  // 页面上有明确的验证器 TOTP 验证码框（或旧测试直接传入 otpIndex）：走两步验证码流程
  if (info.otpIndex !== undefined) return prepareTotpLogin(runtime, assistantId, site, account, info, target, queryBase);
  // 空白弹窗或加载中：先返回脱敏状态与关联页签，绝不按十分钟二次自动转 self
  if (!info.host || info.pageKind === "blank") {
    return { kind: "message", text: buildHandoffText(runtime, screenId, site, info, "blank") };
  }
  if (info.pageKind === "loading") {
    return { kind: "message", text: buildHandoffText(runtime, screenId, site, info, "loading") };
  }
  const siteHost = displayHostOf(info.url) ?? info.host;
  const query = await querySiteCredentials(runtime, assistantId, site, account, info, { ...queryBase, intent: "password" });
  target.assertScreenUnchanged?.();
  if (query.requestedProviderFailure) {
    return { kind: "failed", text: summarizeRequestedProviderFailure(query.requestedProviderFailure, query.alternativeProviders) };
  }
  const { candidates, matched } = query;
  const hasFields = info.usernameIndex !== undefined || info.passwordIndex !== undefined;
  // 没有账号密码框的页面（起始页、别的网站的普通页面）骗不走密码，只是还没打开登录页，不按仿冒处理
  if (candidates.length && !matched.length && !hasFields) {
    const tabsNote = formatRelatedTabsNote(info.signals?.relatedTabs);
    return { kind: "message", text: `当前页面（${safeUrl}）不是 ${site} 的登录页，上面也没有账号密码框。先打开 ${site} 的登录页再调 login。${tabsNote}` };
  }
  if (candidates.length && !matched.length) {
    return {
      kind: "mismatch",
      text: appendUnavailableNote(`没有填写：当前页面是 ${siteHost}，和密码管理器里保存的网址（${savedHostsOf(candidates)}）对不上，可能是仿冒的页面。把情况告诉用户。`, query),
      approval: { host: siteHost, pageUrl: sanitizeLoginUrl(info.url), currentHost: siteHost, candidates, ...approvalQueryMeta(candidates, query), state: "mismatch" },
    };
  }
  if (!hasFields) {
    const hasAltSwitch = Boolean(info.signals?.hasLoginTrigger || info.signals?.hasAltMethodTrigger || info.signals?.hasPasskeyTrigger);
    const hasRelatedFormTab = Boolean(info.signals?.relatedTabs?.some((tab) => tab.state === "form"));
    // 明确仅提供扫码或设备确认、且无其他登录切换入口和已打开表单页签：属于明确本人操作，直接请用户完成
    if (info.pageKind === "qr" && !hasAltSwitch && !hasRelatedFormTab) {
      const why = "当前页面仅提供二维码扫码登录，需要用户本人扫码完成。";
      return {
        kind: "self",
        title: selfTitle(site),
        detail: t("当前页面需要扫描二维码登录，请你在云桌面里完成扫码。"),
        why,
        endTurn: `${why}已请用户在云桌面里自己登录 ${site}，这一轮先到这里；用户登录完会告诉你。`,
      };
    }
    if (info.pageKind === "device_confirm" && !hasAltSwitch && !hasRelatedFormTab) {
      const why = "当前页面需要用户在手机或受信任设备上本人确认登录。";
      return {
        kind: "self",
        title: selfTitle(site),
        detail: t("请在手机或受信任设备上确认这次登录，操作后点「完成」交还。"),
        why,
        endTurn: `${why}已请用户在云桌面里自己登录 ${site}，这一轮先到这里；用户登录完会告诉你。`,
      };
    }
    const hasSavedPasskey = matched.some((candidate) => candidate.hasPasskey);
    // 只有在页面明确出现通行密钥入口（或调用方未提供 pageKind 的旧轻量 PageInfo）时，才按通行密钥路径走；避免普通无框页误弹通行密钥卡
    const allowImplicitPasskey = hasSavedPasskey && (info.pageKind === "passkey" || info.signals?.hasPasskeyTrigger === true || info.pageKind === undefined);
    if (allowImplicitPasskey) return preparePasskeyLogin(runtime, assistantId, site, account, info, matched, options.place, target, query, queryBase);
    return { kind: "message", text: buildHandoffText(runtime, screenId, site, info, info.pageKind ?? "no_form", { hasSavedPasskey, query }) };
  }
  if (matched.length) {
    // 明确 hasPassword === false（如仅通行密钥/仅动态口令）或无 secret 能力的条目不当成密码登录；未声明（undefined）兼容老插件
    const passwordCandidates = matched.filter(canUseForPasswordLogin);
    if (!passwordCandidates.length) {
      const guidance = summarizeInapplicablePasswordCandidates(matched, runtime, siteHost, query);
      if (guidance.kind === "message") return guidance;
      return { kind: "self", title: selfTitle(site), detail: guidance.detail, why: guidance.why };
    }
    const auto = approvedCandidates(runtime, screenId, passwordCandidates, info, "password");
    if (auto.length === 1) {
      const approved = auto[0]!;
      try {
        target.assertScreenUnchanged?.();
        const filled = await fillCandidate(runtime, assistantId, approved.candidate, siteHost, info.url, {
          ...target,
          targetBinding: withTargetKind(info.targetBinding, "password"),
          expectedUsername: approved.candidate.username,
          authorization: executionForGrant(approved.grant),
        });
        if (filled.flow?.phase === "completed") rememberLoginSuccess(runtime, { assistantId, screenId, scope: filled.scope, candidate: approved.candidate, tabKey: options.tabKey });
        return { kind: "message", text: filled.text };
      } catch (error) { return { kind: "failed", text: `没有填写：${error instanceof Error ? error.message : String(error)}` }; }
    }
    const approvalTarget = withTargetKind(info.targetBinding, "password");
    return {
      kind: "approval",
      approval: { host: siteHost, pageUrl: sanitizeLoginUrl(info.url), candidates: passwordCandidates, ...approvalQueryMeta(passwordCandidates, query), state: "pending", scope: { methods: passwordCandidates.some((c) => canUseForTotpLogin(c, runtime)) ? ["password", "totp"] : ["password"], autoSubmit: true }, ...(approvalTarget ? { target: approvalTarget } : {}) },
      title: `在 ${siteHost} 登录`,
      detail: appendUnavailableNote(t("Hob 只用所选账号填写并提交登录。助手看不到密码或验证码。"), query),
      ...(isolated ? { isolated: true } : {}),
    };
  }
  // 区分「确认无记录」与「部分或全部凭据库未就绪/失败」：存在未就绪或失败的已启用库时不误导用户重新录入
  if (query.hasUnavailableProviders || (query.completeness === "unknown" && query.providerReports.length > 0)) {
    return { kind: "failed", text: summarizeQueryFailure(siteHost, query) };
  }
  const secretDisabledNames = secretDisabledQueriedProviders(query);
  if (secretDisabledNames.length > 0) {
    const names = secretDisabledNames.join("、");
    return {
      kind: "failed",
      text: `${names} 中没有找到 ${siteHost} 的登录，且其凭据读取工具已关闭，无法读取或代填凭据。请到「插件 → ${names}」启用凭据读取工具后再试，或传 self: true 请用户自己登录。`,
    };
  }
  // 密码管理器里没有这个网站：有能填的框、又有能存的提供者，就请用户在卡上填一次
  const providers = entryProviders(runtime, assistantId, options.providerId);
  if (providers.length) {
    const entryTarget = withTargetKind(info.targetBinding, "password");
    return { kind: "entry", approval: { host: siteHost, pageUrl: sanitizeLoginUrl(info.url), ...(account ? { account } : {}), providers, state: "pending", scope: { methods: ["password"], autoSubmit: true }, ...(entryTarget ? { target: entryTarget } : {}) }, title: `在 ${siteHost} 登录`, detail: entryDetail(providers[0]!.providerName) };
  }
  return { kind: "self", title: selfTitle(site) };
}

/**
 * 页面上有验证码框：候选和填密码时一样找；对得上的登录里存了两步验证密钥、插件又开了「代填两步验证码」的，照填密码一样走
 * （同一套批准、「以后都允许」、10 分钟内不重复问），由 Hob 算出验证码填进框。其余情况照旧请用户自己填：detail 是给用户看的（写在卡上，这一轮到卡就结束，模型没机会转述），
 * why 是给模型的原因，用户后来问起时它照实说。
 */
export async function prepareTotpLogin(
  runtime: HobRuntime,
  assistantId: string,
  site: string,
  account: string | undefined,
  info: PageInfo,
  target: LoginDesktopTarget = {},
  queryOptions: CredentialQueryOptions = {},
): Promise<LoginPreparation> {
  const screenId = resolveScreenId(runtime, assistantId, target.screenId);
  const resolvedTarget: LoginDesktopTarget = { ...target, screenId };
  const isolated = isIsolatedScreen(runtime, screenId);
  const siteHost = displayHostOf(info.url) ?? info.host;
  const self = (detail: string, why: string): LoginPreparation => ({ kind: "self", title: selfTitle(site), detail, why });
  const query = await querySiteCredentials(runtime, assistantId, site, account, info, {
    screenId,
    isolated,
    isRecent: (candidate, scope) => recentFor(runtime, screenId, candidate, scope),
    ...queryOptions,
    intent: "totp",
  });
  resolvedTarget.assertScreenUnchanged?.();
  if (query.requestedProviderFailure) {
    return { kind: "failed", text: summarizeRequestedProviderFailure(query.requestedProviderFailure, query.alternativeProviders) };
  }
  const { candidates, matched } = query;
  if (!matched.length) {
    if (!candidates.length) {
      if (query.hasUnavailableProviders || (query.completeness === "unknown" && query.providerReports.length > 0)) {
        return { kind: "failed", text: summarizeQueryFailure(siteHost, query) };
      }
      const secretDisabledNames = secretDisabledQueriedProviders(query);
      if (secretDisabledNames.length > 0) {
        const names = secretDisabledNames.join("、");
        return {
          kind: "failed",
          text: `${names} 中没有找到 ${siteHost} 的登录，且其凭据读取工具已关闭，无法代填两步验证码。请到「插件 → ${names}」启用凭据读取工具后再试，或传 self: true 请用户自己填。`,
        };
      }
      return self(t("密码管理器里没有 {site} 的登录，两步验证码只能你自己填。", { site: siteHost }), `密码管理器里没有 ${siteHost} 的登录，两步验证码只能用户自己填。`);
    }
    return self(
      appendUnavailableNote(t("密码管理器里保存的网址和这个验证码页对不上，Hob 没有填验证码，请你自己填。"), query),
      appendUnavailableNote(`密码管理器里有 ${site} 的登录，但保存的网址（${savedHostsOf(candidates)}）和验证码页 ${siteHost} 对不上，没有填验证码，请用户自己填。`, query),
    );
  }
  const ready = matched.filter((candidate) => canUseForTotpLogin(candidate, runtime));
  if (!ready.length) {
    const stored = matched.filter((candidate) => candidate.hasTotp);
    if (stored.length) {
      const guidance = summarizeInapplicableTotpCandidates(stored, runtime, siteHost, query);
      return self(guidance.detail, guidance.why);
    }
    const entries = [...new Set(matched.map((candidate) => `${candidate.providerName}里的 ${candidate.username}`))].join("、");
    return self(
      appendUnavailableNote(t("{names}里的这条登录没有存两步验证密钥，两步验证码只能你自己填。", { names: providerNamesOf(matched) }), query),
      appendUnavailableNote(`密码管理器里 ${siteHost} 的登录（${entries}）没有存两步验证密钥，验证码只能用户自己填；把密钥存进密码管理器、在插件里打开「代填两步验证码」以后 Hob 才能代填。`, query),
    );
  }
  const hasLoginInputs = info.usernameIndex !== undefined || info.passwordIndex !== undefined;
  const totpExpectedKind = hasLoginInputs ? "password_totp" : "totp";
  const totpTarget = withTargetKind(info.targetBinding, totpExpectedKind);
  const auto = approvedCandidates(runtime, screenId, ready, info, "totp");
  if (auto.length === 1) {
    const approved = auto[0]!;
    try {
      resolvedTarget.assertScreenUnchanged?.();
      const filled = await fillCandidate(runtime, assistantId, approved.candidate, siteHost, info.url, {
        ...resolvedTarget,
        targetBinding: totpTarget,
        expectedUsername: approved.candidate.username,
        authorization: executionForGrant(approved.grant),
      });
      if (filled.flow?.phase === "completed") rememberLoginSuccess(runtime, { assistantId, screenId, scope: filled.scope, candidate: approved.candidate, tabKey: queryOptions.tabKey });
      return { kind: "message", text: filled.text };
    } catch (error) { return { kind: "failed", text: `没有填写：${error instanceof Error ? error.message : String(error)}` }; }
  }
  const totpScope: LoginApprovalScope = { methods: hasLoginInputs ? ["password", "totp"] : ["totp"], autoSubmit: true };
  return {
    kind: "approval",
    approval: { host: siteHost, pageUrl: sanitizeLoginUrl(info.url), candidates: ready, ...approvalQueryMeta(ready, query), state: "pending", scope: totpScope, ...(totpTarget ? { target: totpTarget } : {}) },
    title: t("在 {site} 填两步验证码", { site: siteHost }),
    detail: appendUnavailableNote(hasLoginInputs
      ? t("Hob 从 {providers} 取出密码和两步验证密钥，在当前登录页自动填写并提交验证，助手看不到凭据。", { providers: providerNamesOf(ready) })
      : t("Hob 从 {providers} 取出两步验证密钥，算出当前的验证码并在当前验证页自动填写提交，助手看不到。", { providers: providerNamesOf(ready) }), query),
    totp: true,
    ...(isolated ? { isolated: true } : {}),
  };
}

/** 凭据插件 secret 返回的 passkeys 里形状对的那些（字段名对齐 Bitwarden 的 fido2Credentials）。 */
export function readPasskeys(value: unknown): PasskeyCredential[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const item = entry as Record<string, unknown>;
    if (typeof item.credentialId !== "string" || !item.credentialId || typeof item.rpId !== "string" || !item.rpId || typeof item.keyValue !== "string" || !item.keyValue) return [];
    const userHandle = item.userHandle === undefined || item.userHandle === null ? "" : item.userHandle;
    if (typeof userHandle !== "string" || !Number.isInteger(item.counter) || Number(item.counter) < 0) return [];
    return [{ credentialId: item.credentialId, rpId: item.rpId, userHandle, keyValue: item.keyValue, counter: Number(item.counter), discoverable: item.discoverable !== false, ...(typeof item.userName === "string" && item.userName ? { userName: item.userName } : {}) }];
  });
}

/** 挂上通行密钥以后回给模型的那句（批准卡和直接出示共用）。 */
export function passkeyMountedText(username: string, host: string): string {
  const minutes = Math.max(1, Math.round(passkeyWaitMs() / 60_000));
  return `用户允许了用 ${username} 的通行密钥登录 ${host}，Hob 已把通行密钥挂到这个页面上（${minutes} 分钟内有效）。现在去点页面上的登录或验证按钮，网站发起验证时由 Hob 回应；验证完或 ${minutes} 分钟后 Hob 会把通行密钥摘掉，没等到验证会告诉你。`;
}

/** 直接出示（「以后都允许」或 10 分钟内批准过）时回给模型的那句。 */
function passkeyAutoText(username: string, host: string): string {
  const minutes = Math.max(1, Math.round(passkeyWaitMs() / 60_000));
  return `已按你之前的允许，用 ${username} 的通行密钥登录 ${host}：Hob 把通行密钥挂到了这个页面上（${minutes} 分钟内有效）。现在去点页面上的登录或验证按钮，网站发起验证时由 Hob 回应；验证完或 ${minutes} 分钟后 Hob 会把通行密钥摘掉，没等到验证会告诉你。`;
}

/**
 * 用这条登录的通行密钥登录：取出通行密钥、核对页面、挂上认证器（只装这个网站的钥匙），网站发起验证时由认证器回应。
 * 私钥只在这次调用的内存里经过。网站回应或超时以后调 onOutcome（存计数、改卡、告诉模型），key 用来登记这一轮（按审批 id）。
 */
export async function presentPasskeyLogin(
  runtime: HobRuntime,
  assistantId: string,
  candidate: FillLoginCandidate,
  host: string,
  expectedUrl: string | undefined,
  key: string,
  onOutcome: (outcome: PasskeyOutcome) => Promise<void>,
  target: LoginDesktopTarget = {},
): Promise<{ scope: string; text: string }> {
  const reader = runtime.plugins.credentialProviders(assistantId, "secret").find((item) => item.pluginId === candidate.provider);
  if (!reader) throw new Error(`${candidate.providerName} 的凭据工具现在不可用。`);
  const screenId = resolveScreenId(runtime, assistantId, target.screenId);
  assertScreenBelongsToAssistant(runtime, assistantId, screenId);
  target.assertScreenUnchanged?.();
  const session = await PasskeySession.mount(runtime, assistantId, {
    uris: candidate.uris,
    expectedUrl,
    host,
    passkeys: [],
    loadPasskeys: async () => {
      const secret = await runtime.plugins.callCredential(reader, { id: candidate.id });
      const passkeys = readPasskeys(secret.passkeys);
      if (!passkeys.length) throw new Error(`${candidate.providerName} 里这条登录没有存通行密钥。`);
      return {
        passkeys,
        ...(typeof secret.username === "string" && secret.username.trim() ? { username: secret.username } : {}),
      };
    },
    purpose: "present",
    expectedUsername: target.expectedUsername ?? candidate.username,
    ...(target.targetBinding ? { targetBinding: target.targetBinding } : {}),
    screenId,
    readPageInfo: pageInfo,
    ...(target.ownerJobId ? { ownerJobId: target.ownerJobId } : {}),
    ...(target.place ? { place: target.place } : {}),
    ...(target.assertScreenUnchanged ? { assertScreenUnchanged: target.assertScreenUnchanged } : {}),
  });
  const scope = matchCandidateUris(candidate.uris, expectedUrl ?? host)?.scope ?? host;
  const settled = session.done
    .then(async (outcome) => {
      await session.dispose().catch(() => {});
      await onOutcome(outcome);
    })
    .catch((error) => console.error("通行密钥这一轮收尾失败：", error instanceof Error ? error.message : error));
  trackPasskeySession(runtime, key, session, settled);
  return { scope, text: passkeyMountedText(candidate.username, host) };
}

/** 给网站添加通行密钥（add_passkey）：批准后挂上空的认证器，网站创建新钥匙时由它生成私钥，Hob 收到以后存进这条登录。 */
export async function registerPasskey(
  runtime: HobRuntime,
  assistantId: string,
  candidate: FillLoginCandidate,
  host: string,
  expectedUrl: string | undefined,
  key: string,
  onOutcome: (outcome: PasskeyOutcome) => Promise<void>,
  target: LoginDesktopTarget = {},
): Promise<string> {
  const screenId = resolveScreenId(runtime, assistantId, target.screenId);
  assertScreenBelongsToAssistant(runtime, assistantId, screenId);
  target.assertScreenUnchanged?.();
  const session = await PasskeySession.mount(runtime, assistantId, {
    uris: candidate.uris,
    expectedUrl,
    host,
    passkeys: [],
    purpose: "create",
    expectedUsername: target.expectedUsername ?? candidate.username,
    ...(target.targetBinding ? { targetBinding: target.targetBinding } : {}),
    screenId,
    readPageInfo: pageInfo,
    ...(target.ownerJobId ? { ownerJobId: target.ownerJobId } : {}),
    ...(target.place ? { place: target.place } : {}),
    ...(target.assertScreenUnchanged ? { assertScreenUnchanged: target.assertScreenUnchanged } : {}),
  });
  const settled = session.done
    .then(async (outcome) => {
      await session.dispose().catch(() => {});
      await onOutcome(outcome);
    })
    .catch((error) => console.error("通行密钥这一轮收尾失败：", error instanceof Error ? error.message : error));
  trackPasskeySession(runtime, key, session, settled);
  const minutes = Math.max(1, Math.round(passkeyWaitMs() / 60_000));
  return `用户允许了在 ${host} 给 ${candidate.username} 添加通行密钥，Hob 已在这个页面上挂好临时的认证器（${minutes} 分钟内有效）。现在去点页面上的「添加通行密钥」按钮，网站让给密钥起名时填「Hob」；网站要先验证身份（密码或已有的通行密钥）时用 login 完成那一步。网站创建好以后 Hob 会把新钥匙存进 ${candidate.providerName} 的这条登录并摘掉认证器，没等到会告诉你。`;
}

function credentialUriKey(entry: CredentialUri): string {
  return `${effectiveMatchMode(entry)}:${credentialUriText(entry).trim()}`;
}

function liveUrisMatchAssertedSite(
  liveUris: readonly CredentialUri[],
  candidateUris: readonly CredentialUri[],
  rawHost: string,
  pageHost: string,
  assertedRpId: string,
): boolean {
  const activeLive = liveUris.filter((entry) => effectiveMatchMode(entry) !== URI_MATCH_NEVER);
  if (!activeLive.length) return false;
  const trimmedHost = rawHost.trim().toLowerCase().replace(/\.$/, "");
  const probeHosts = [trimmedHost, pageHost].filter(Boolean);
  if (!probeHosts.length && assertedRpId) probeHosts.push(assertedRpId);
  const probeUrls = new Set<string>();
  for (const h of probeHosts) {
    probeUrls.add(`https://${h}/`);
    probeUrls.add(`http://${h}/`);
  }
  for (const url of probeUrls) {
    if (urisMatchUrl(activeLive, url)) return true;
  }
  // 兼容带路径、端口或精确/前缀/正则规则的未变更原网址：要求仍属于原候选且主机未漂移到其他站点
  const origKeys = new Set(
    candidateUris
      .filter((entry) => effectiveMatchMode(entry) !== URI_MATCH_NEVER)
      .map(credentialUriKey),
  );
  return activeLive.some((entry) => {
    if (!origKeys.has(credentialUriKey(entry))) return false;
    if (effectiveMatchMode(entry) === URI_MATCH_REGEX) return true;
    const uriHost = hostnameOf(credentialUriText(entry));
    if (!uriHost) return false;
    return pageHost ? hostsMatch(pageHost, uriHost) : hostsMatch(uriHost, assertedRpId);
  });
}

/**
 * 把通行密钥存回这条登录：
 * - asserted（计数写回）：先重查列表与私钥，基于原始挂载凭据与实际出示凭据双重核对（条目唯一存在、网址未换站、账号未变、
 *   RP/私钥/userHandle/discoverable 一致、精确 ID 无冲突且归属唯一），只更新原条目计数并保留原编码与实时元数据；任一项不符安全跳过。
 * - created（注册保存）：若撞上同原始字节 ID 则复用原 ID 合并，避免重复追加。
 * 密码与私钥只在这次调用的内存里经过，报错经脱敏不泄露敏感值。
 */
async function savePasskeys(
  runtime: HobRuntime,
  assistantId: string,
  candidate: FillLoginCandidate,
  host: string,
  update:
    | { mode: "created"; credential: CdpCredential }
    | { mode: "asserted"; credential: CdpCredential; original?: PasskeyCredential },
): Promise<void> {
  const writer = runtime.plugins.credentialProviders(assistantId, "save").find((item) => item.pluginId === candidate.provider);
  const reader = runtime.plugins.credentialProviders(assistantId, "secret").find((item) => item.pluginId === candidate.provider);
  const lister = runtime.plugins.credentialProviders(assistantId, "list").find((item) => item.pluginId === candidate.provider);
  if (!writer || !reader || (update.mode === "asserted" && !lister)) {
    throw new Error(`${candidate.providerName} 的凭据工具现在不可用。`);
  }

  let liveMeta: { name: string; uris: CredentialUri[]; folder?: string } | undefined;
  const secretValues: string[] = [
    update.credential.privateKey,
    update.credential.credentialId,
    update.credential.userHandle,
    ...(update.mode === "asserted" && update.original
      ? [update.original.keyValue, update.original.credentialId, update.original.userHandle]
      : []),
  ];

  let secret: Record<string, unknown>;
  let toSave: PasskeyCredential;

  if (update.mode === "asserted") {
    const assertedCredId = decodePasskeyCredentialId(update.credential.credentialId);
    const assertedRpId = normalizePasskeyRpId(update.credential.rpId);
    const assertedKeyDer = decodePasskeyPrivateKey(update.credential.privateKey);
    const assertedUserHandle = decodePasskeyUserHandle(update.credential.userHandle);
    if (!assertedCredId || !assertedRpId || !assertedKeyDer || assertedUserHandle === undefined) {
      throw new Error("本次签名的通行密钥信息不完整，已跳过计数写回。");
    }
    const pageHost = hostnameOf(host) ?? normalizePasskeyRpId(host);
    if (pageHost && !hostsMatch(pageHost, assertedRpId)) {
      throw new Error("通行密钥域名与当前登录站点不一致，已跳过计数写回。");
    }
    const assertedResident = update.credential.isResidentCredential !== false;
    const assertedUserName = update.credential.userName?.trim().toLowerCase() ?? "";

    if (update.original) {
      const origCredId = decodePasskeyCredentialId(update.original.credentialId);
      const origRpId = normalizePasskeyRpId(update.original.rpId);
      const origKeyDer = decodePasskeyPrivateKey(update.original.keyValue);
      const origUserHandle = decodePasskeyUserHandle(update.original.userHandle);
      const origResident = update.original.discoverable !== false;
      if (
        !origCredId || !origCredId.equals(assertedCredId)
        || origRpId !== assertedRpId
        || !origKeyDer || !origKeyDer.equals(assertedKeyDer)
        || origUserHandle === undefined || !origUserHandle.equals(assertedUserHandle)
        || origResident !== assertedResident
      ) {
        throw new Error("本次签名的通行密钥与原挂载凭据不一致，已跳过计数写回。");
      }
    }

    const expectedAccount = candidate.username.trim().toLowerCase();
    const listResult = await runtime.plugins.callCredential(lister!, {});
    if (!listResult || typeof listResult !== "object" || !Array.isArray(listResult.logins)) {
      throw new Error(`${candidate.providerName} 返回了格式无效的凭据列表，已跳过计数写回。`);
    }
    const liveItems = listResult.logins.filter(
      (entry): entry is Record<string, unknown> =>
        Boolean(entry) && typeof entry === "object" && String((entry as Record<string, unknown>).id ?? "") === candidate.id,
    );
    if (liveItems.length === 0) {
      throw new Error("原登录条目已被删除或不存在，已跳过计数写回。");
    }
    if (liveItems.length > 1) {
      throw new Error("原登录条目编号不唯一，已跳过计数写回。");
    }
    const liveItem = liveItems[0]!;
    const liveListUsernameRaw = typeof liveItem.username === "string" ? liveItem.username.trim() : undefined;
    if (liveListUsernameRaw && liveListUsernameRaw.toLowerCase() !== expectedAccount) {
      secretValues.push(liveListUsernameRaw);
      throw new Error("原登录条目的账号已发生变化，已跳过计数写回。");
    }
    if (liveListUsernameRaw !== undefined && liveListUsernameRaw.toLowerCase() !== expectedAccount) {
      throw new Error("原登录条目的账号已发生变化，已跳过计数写回。");
    }
    const liveUris = normalizeCredentialUris(liveItem.uris);
    if (!liveUrisMatchAssertedSite(liveUris, candidate.uris, host, pageHost, assertedRpId)) {
      throw new Error("原登录条目的网址已变更为其他站点，已跳过计数写回。");
    }
    liveMeta = {
      name: typeof liveItem.name === "string" && liveItem.name ? liveItem.name : candidate.name,
      uris: liveUris,
      ...(typeof liveItem.folder === "string" && liveItem.folder.trim() ? { folder: liveItem.folder.trim() } : {}),
    };

    secret = await runtime.plugins.callCredential(reader, { id: candidate.id });
    if (typeof secret.password === "string" && secret.password) secretValues.push(secret.password);
    if (typeof secret.totp === "string" && secret.totp) secretValues.push(secret.totp);
    const liveSecretUsernameRaw = typeof secret.username === "string" ? secret.username.trim() : undefined;
    if (liveSecretUsernameRaw && liveSecretUsernameRaw.toLowerCase() !== expectedAccount) {
      secretValues.push(liveSecretUsernameRaw);
      throw new Error("原登录条目的账号已发生变化，已跳过计数写回。");
    }
    if (liveSecretUsernameRaw !== undefined && liveSecretUsernameRaw.toLowerCase() !== expectedAccount) {
      throw new Error("原登录条目的账号已发生变化，已跳过计数写回。");
    }

    const rawPasskeyList = Array.isArray(secret.passkeys) ? secret.passkeys : [];
    const rawExactIdCounts = new Map<string, number>();
    for (const entry of rawPasskeyList) {
      if (!entry || typeof entry !== "object") continue;
      const rawId = (entry as Record<string, unknown>).credentialId;
      if (typeof rawId === "string" && rawId) {
        rawExactIdCounts.set(rawId, (rawExactIdCounts.get(rawId) ?? 0) + 1);
      }
    }

    const existing = readPasskeys(secret.passkeys);
    const origUserName = update.original?.userName?.trim().toLowerCase() ?? "";
    const matchesAssertedPasskey = (entry: PasskeyCredential): boolean => {
      const entryCredId = decodePasskeyCredentialId(entry.credentialId);
      if (!entryCredId || !entryCredId.equals(assertedCredId)) return false;
      if (normalizePasskeyRpId(entry.rpId) !== assertedRpId) return false;
      const entryKeyDer = decodePasskeyPrivateKey(entry.keyValue);
      if (!entryKeyDer || !entryKeyDer.equals(assertedKeyDer)) return false;
      const entryUserHandle = decodePasskeyUserHandle(entry.userHandle);
      if (entryUserHandle === undefined || !entryUserHandle.equals(assertedUserHandle)) return false;
      if ((entry.discoverable !== false) !== assertedResident) return false;
      const entryUserName = entry.userName?.trim().toLowerCase() ?? "";
      if (expectedAccount && entryUserName && entryUserName !== expectedAccount) return false;
      if (origUserName && entryUserName !== origUserName) return false;
      if (assertedUserName && entryUserName && entryUserName !== assertedUserName) return false;
      return true;
    };

    const verifiedMatches = existing.filter(matchesAssertedPasskey);
    const conflictingSameRawId = existing.some(
      (entry) => samePasskeyCredentialId(entry.credentialId, update.credential.credentialId)
        && normalizePasskeyRpId(entry.rpId) === assertedRpId
        && !matchesAssertedPasskey(entry),
    );

    let matched: PasskeyCredential | undefined;
    if (update.original) {
      const origId = update.original.credentialId;
      const rawExactCount = rawExactIdCounts.get(origId) ?? 0;
      if (rawExactCount > 1) {
        throw new Error("原登录条目中存在重复或冲突的通行密钥编号，已跳过计数写回。");
      }
      if (rawExactCount === 1) {
        const exactEntry = existing.find((entry) => entry.credentialId === origId);
        if (!exactEntry || !matchesAssertedPasskey(exactEntry)) {
          throw new Error("原通行密钥的域名、密钥、用户标识或账号已发生变化，已跳过计数写回。");
        }
        if (conflictingSameRawId) {
          throw new Error("原登录条目中存在同编号冲突通行密钥，已跳过计数写回。");
        }
        matched = exactEntry;
      } else {
        if (conflictingSameRawId) {
          throw new Error("原登录条目中存在同编号冲突通行密钥，已跳过计数写回。");
        }
        if (verifiedMatches.length > 1) {
          throw new Error("原登录条目中存在多条匹配的通行密钥，归属不唯一，已跳过计数写回。");
        }
        if (verifiedMatches.length === 1) {
          const unique = verifiedMatches[0]!;
          if ((rawExactIdCounts.get(unique.credentialId) ?? 0) !== 1) {
            throw new Error("原登录条目中存在重复或冲突的通行密钥编号，已跳过计数写回。");
          }
          matched = unique;
        }
      }
    } else {
      if (conflictingSameRawId) {
        throw new Error("原登录条目中存在同编号冲突通行密钥，已跳过计数写回。");
      }
      if (verifiedMatches.length > 1) {
        throw new Error("原登录条目中存在多条匹配的通行密钥，归属不唯一，已跳过计数写回。");
      }
      if (verifiedMatches.length === 1) {
        const unique = verifiedMatches[0]!;
        if ((rawExactIdCounts.get(unique.credentialId) ?? 0) !== 1) {
          throw new Error("原登录条目中存在重复或冲突的通行密钥编号，已跳过计数写回。");
        }
        matched = unique;
      }
    }

    if (!matched) {
      throw new Error("原登录条目中已找不到对应的通行密钥，未写入重复记录。");
    }
    toSave = {
      ...matched,
      counter: Math.max(matched.counter, update.credential.signCount),
    };
  } else {
    secret = await runtime.plugins.callCredential(reader, { id: candidate.id });
    if (typeof secret.password === "string" && secret.password) secretValues.push(secret.password);
    if (typeof secret.totp === "string" && secret.totp) secretValues.push(secret.totp);
    const existing = readPasskeys(secret.passkeys);
    const fresh = fromCdpCredential(update.credential);
    const targetRp = normalizePasskeyRpId(fresh.rpId);
    const duplicate = existing.find((entry) => samePasskeyCredentialId(entry.credentialId, fresh.credentialId) && normalizePasskeyRpId(entry.rpId) === targetRp);
    toSave = duplicate
      ? {
          ...duplicate,
          ...fresh,
          credentialId: duplicate.credentialId,
          counter: Math.max(duplicate.counter, fresh.counter),
        }
      : fresh;
  }

  secretValues.push(toSave.keyValue, toSave.credentialId, toSave.userHandle);
  const saveName = liveMeta ? liveMeta.name : candidate.name;
  const saveUris = (liveMeta ? liveMeta.uris : candidate.uris).map((entry) => credentialUriText(entry));
  const saveFolder = liveMeta ? liveMeta.folder : candidate.folder;
  try {
    await runtime.plugins.callCredential(writer, {
      id: candidate.id,
      name: saveName,
      uris: saveUris,
      username: typeof secret.username === "string" && secret.username ? secret.username : candidate.username,
      password: typeof secret.password === "string" ? secret.password : "",
      ...(saveFolder ? { folder: saveFolder } : {}),
      ...(typeof secret.notes === "string" ? { notes: secret.notes } : {}),
      passkeys: [toSave],
    });
  } catch (error) {
    throw new Error(hideSecrets(error, secretValues));
  }
}

/**
 * 网站回应了或者超时以后：出示 → 把新的计数存回密码管理器并结合页面回查给出真实结论（绝不把浏览器签名等同于网站已登录）；
 * 注册 → 把网站刚创建的钥匙存进这条登录；超时、连接断了 → 摘掉并汇报；显式取消 → 仅摘掉不打扰。
 */
export async function settlePasskeyOutcome(
  runtime: HobRuntime,
  assistantId: string,
  candidate: FillLoginCandidate,
  host: string,
  outcome: PasskeyOutcome,
  purpose: "present" | "register" = "present",
): Promise<{ result: string; tell?: string; flow: LoginFlowState }> {
  const minutes = Math.max(1, Math.round(passkeyWaitMs() / 60_000));
  const updatedAt = new Date().toISOString();
  if (outcome.kind === "cancelled") {
    return {
      result: "通行密钥已摘掉",
      flow: { phase: "cancelled", reason: "approval_expired", host, username: candidate.username, updatedAt },
    };
  }
  if (outcome.kind === "created") {
    try {
      await savePasskeys(runtime, assistantId, candidate, host, { mode: "created", credential: outcome.credential });
      if (purpose === "register") {
        return {
          result: `新的通行密钥已存进 ${candidate.providerName}`,
          tell: `Hob 已把 ${host} 新创建的通行密钥存进 ${candidate.providerName} 的这条登录（${candidate.name} · ${candidate.username}），认证器已摘掉。接下来按页面上的提示做完（有的网站要再验证一次）。`,
          flow: { phase: "completed", reason: "ok", host, username: candidate.username, updatedAt },
        };
      }
      return {
        result: `网站创建了一把新的通行密钥 · 已存进 ${candidate.providerName}`,
        tell: `${host} 没有发起验证，而是创建了一把新的通行密钥（点到的可能是「添加通行密钥」而不是登录），Hob 已把它存进 ${candidate.providerName} 的这条登录，认证器已摘掉。要登录的话回到登录页再调一次 login。`,
        flow: { phase: "needs_assistant", reason: "passkey_created_instead", host, username: candidate.username, updatedAt },
      };
    } catch (error) {
      const reason = hideSecrets(error, [outcome.credential.privateKey, outcome.credential.credentialId, outcome.credential.userHandle]);
      return {
        result: `网站创建了新的通行密钥，但没存进密码管理器：${reason}`,
        tell: `${host} 创建了一把新的通行密钥，但没存进 ${candidate.providerName}：${reason}。告诉用户在网站上删掉这把密钥，再试一次。`,
        flow: { phase: "failed", reason: "passkey_save_failed", host, username: candidate.username, siteError: reason, updatedAt },
      };
    }
  }
  if (outcome.kind === "asserted") {
    const { credential, original, check } = outcome;
    let counterSaved = false;
    let saveError: string | undefined;
    try {
      await savePasskeys(runtime, assistantId, candidate, host, { mode: "asserted", credential, ...(original ? { original } : {}) });
      counterSaved = true;
    } catch (error) {
      saveError = hideSecrets(error, [
        credential.privateKey,
        credential.credentialId,
        credential.userHandle,
        original?.keyValue ?? "",
        original?.credentialId ?? "",
        original?.userHandle ?? "",
      ]);
    }
    return buildPasskeySettlement({ candidate, host, check, counterSaved, saveError });
  }
  if (outcome.kind === "timeout") {
    return purpose === "register"
      ? {
          result: `${minutes} 分钟内网站没有创建通行密钥 · 已摘掉`,
          tell: `Hob 等了 ${minutes} 分钟，${host} 没有创建新的通行密钥，认证器已摘掉。网站要先验证身份（密码或已有的通行密钥）的话，先用 login 完成那一步，回到添加通行密钥的页面再调一次 add_passkey。`,
          flow: { phase: "failed", reason: "passkey_timeout", host, username: candidate.username, updatedAt },
        }
      : {
          result: `${minutes} 分钟内网站没有发起通行密钥验证 · 已摘掉`,
          tell: `Hob 等了 ${minutes} 分钟，${host} 没有发起通行密钥验证，通行密钥已经摘掉。要再试一次就再调一次 login；网站用的是别的登录方式就照常继续。`,
          flow: { phase: "failed", reason: "passkey_timeout", host, username: candidate.username, updatedAt },
        };
  }
  return {
    result: "连接断了 · 通行密钥已摘掉",
    tell: `${outcome.reason}，${host} 的通行密钥已经摘掉。用户在接管云桌面的话等他登完；要 Hob 再出示就再调一次 login。`,
    flow: { phase: "cancelled", reason: "passkey_disconnected", host, username: candidate.username, siteError: outcome.reason, updatedAt },
  };
}

/** 直接出示那一路的收尾：需要告知调用方的结果（站点拒绝、仍需验证、超时、存不回去、断了）精准送回原任务或原会话，且按键去重不重复唤醒。 */
async function autoPasskeyOutcome(
  runtime: HobRuntime,
  assistantId: string,
  candidate: FillLoginCandidate,
  host: string,
  place: Place | undefined,
  outcome: PasskeyOutcome,
  meta: { ownerJobId?: string; key: string },
): Promise<void> {
  const { tell } = await settlePasskeyOutcome(runtime, assistantId, candidate, host, outcome);
  if (!tell) return;
  const deliveryKey = `auto-passkey:${meta.key}:${outcome.kind}`;
  if (meta.ownerJobId) {
    runtime.jobs?.deliverLoginOutcome?.(meta.ownerJobId, tell, { deliveryKey });
    return;
  }
  if (place) {
    void runtime.router.answerEvent(assistantId, tell, place, deliveryKey).catch((error) => {
      console.error("自动通行密钥结果回送失败：", error instanceof Error ? error.message : error);
    });
  }
}

/**
 * 页面上没有账号密码框（或者助手明说要用通行密钥）、对得上的登录存了通行密钥：插件开了「使用通行密钥」的照填密码一样走
 * （同一套批准、「以后都允许」、10 分钟内不重复问），批准后 Hob 把通行密钥挂到云桌面的浏览器上等网站发起验证。
 * 其余情况照旧请用户自己登录：detail 是给用户看的（写在卡上），why 是给模型的原因。matched 是外面已经找好的候选，不重复找。
 */
export async function preparePasskeyLogin(
  runtime: HobRuntime,
  assistantId: string,
  site: string,
  account: string | undefined,
  info: PageInfo,
  matchedKnown: FillLoginCandidate[] | undefined,
  place?: Place,
  target: LoginDesktopTarget = {},
  knownQuery?: CredentialQueryResult,
  queryOptions: CredentialQueryOptions = {},
): Promise<LoginPreparation> {
  const screenId = resolveScreenId(runtime, assistantId, target.screenId);
  const isolated = isIsolatedScreen(runtime, screenId);
  const resolvedTarget: LoginDesktopTarget = {
    ...target,
    screenId,
    ...(place && !target.place ? { place } : {}),
  };
  const siteHost = displayHostOf(info.url) ?? info.host;
  const self = (detail: string, why: string): LoginPreparation => ({ kind: "self", title: selfTitle(site), detail, why, endTurn: `${why}已请用户在云桌面里自己登录 ${site}，这一轮先到这里；用户登录完会告诉你。` });
  let query = knownQuery;
  let matched = matchedKnown;
  if (!matched) {
    query = await querySiteCredentials(runtime, assistantId, site, account, info, {
      screenId,
      isolated,
      isRecent: (candidate, scope) => recentFor(runtime, screenId, candidate, scope),
      ...queryOptions,
      intent: "passkey",
    });
    if (query.requestedProviderFailure) {
      return { kind: "failed", text: summarizeRequestedProviderFailure(query.requestedProviderFailure, query.alternativeProviders) };
    }
    const { candidates } = query;
    matched = query.matched;
    if (!matched.length) {
      if (!candidates.length) {
        if (query.hasUnavailableProviders || (query.completeness === "unknown" && query.providerReports.length > 0)) {
          return { kind: "failed", text: summarizeQueryFailure(siteHost, query) };
        }
        const secretDisabledNames = secretDisabledQueriedProviders(query);
        if (secretDisabledNames.length > 0) {
          const names = secretDisabledNames.join("、");
          return {
            kind: "failed",
            text: `${names} 中没有找到 ${siteHost} 的登录，且其凭据读取工具已关闭，无法读取或出示通行密钥。请到「插件 → ${names}」启用凭据读取工具后再试，或传 self: true 请用户自己登录。`,
          };
        }
        return self(t("密码管理器里没有 {site} 的登录，通行密钥登录 Hob 帮不上，请你自己登录。", { site: siteHost }), `密码管理器里没有 ${siteHost} 的登录，Hob 没有通行密钥可用，请用户自己登录。`);
      }
      return self(
        appendUnavailableNote(t("密码管理器里保存的网址和这个页面配不上，Hob 没有出示通行密钥，请你自己登录。"), query),
        appendUnavailableNote(`密码管理器里有 ${site} 的登录，但保存的网址（${savedHostsOf(candidates)}）和页面 ${siteHost} 对不上，没有出示通行密钥，请用户自己登录。`, query),
      );
    }
  }
  const ready = matched.filter((candidate) => canUseForPasskeyLogin(candidate, runtime));
  if (!ready.length) {
    const stored = matched.filter((candidate) => candidate.hasPasskey);
    if (stored.length) {
      const guidance = summarizeInapplicablePasskeyCandidates(stored, runtime, siteHost, query);
      return self(guidance.detail, guidance.why);
    }
    const entries = [...new Set(matched.map((candidate) => `${candidate.providerName}里的 ${candidate.username}`))].join("、");
    return self(
      appendUnavailableNote(t("{names}里的这条登录没有存通行密钥，请你自己登录。", { names: providerNamesOf(matched) }), query),
      appendUnavailableNote(`密码管理器里 ${siteHost} 的登录（${entries}）没有存通行密钥，Hob 没有钥匙可用，请用户自己登录；在网站上添加通行密钥时让助手用 add_passkey 办，新钥匙存进密码管理器以后 Hob 才能代办。`, query),
    );
  }
  const passkeyTarget = withTargetKind(info.targetBinding, "passkey");
  const auto = approvedCandidates(runtime, screenId, ready, info, "passkey");
  if (auto.length === 1) {
    const approved = auto[0]!;
    try {
      resolvedTarget.assertScreenUnchanged?.();
      const candidate = approved.candidate;
      const autoKey = `auto:${screenId}:${candidateKey(candidate)}:${siteHost}`;
      const deliveryScope = `${autoKey}:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      await presentPasskeyLogin(
        runtime,
        assistantId,
        candidate,
        siteHost,
        info.url,
        autoKey,
        (outcome) => autoPasskeyOutcome(runtime, assistantId, candidate, siteHost, place, outcome, { ownerJobId: resolvedTarget.ownerJobId, key: deliveryScope }),
        {
          ...resolvedTarget,
          ...(passkeyTarget ? { targetBinding: passkeyTarget } : {}),
          expectedUsername: candidate.username,
        },
      );
      return { kind: "message", text: passkeyAutoText(candidate.username, siteHost) };
    } catch (error) { return { kind: "failed", text: `没有出示通行密钥：${error instanceof Error ? error.message : String(error)}` }; }
  }
  return {
    kind: "approval",
    approval: {
      host: siteHost,
      pageUrl: sanitizeLoginUrl(info.url),
      candidates: ready,
      ...approvalQueryMeta(ready, query),
      state: "pending",
      scope: { methods: ["passkey"], autoSubmit: false },
      ...(passkeyTarget ? { target: passkeyTarget } : {}),
      passkey: { rpIds: [...new Set(ready.flatMap((candidate) => candidate.rpIds ?? []))] },
    },
    title: t("用通行密钥登录 {site}", { site: siteHost }),
    detail: appendUnavailableNote(t("Hob 从 {providers} 取出 {site} 的通行密钥，批准后交给云桌面的浏览器代为验证，助手看不到。", { providers: providerNamesOf(ready), site: siteHost }), query),
    passkey: true,
    ...(isolated ? { isolated: true } : {}),
  };
}

/** add_passkey 工具的说明（单聊、群和任务同一句）：只写做什么、参数怎么填。 */
export const ADD_PASSKEY_DESCRIPTION = "用户让你在网站上给他添加通行密钥（或安全密钥）时用：先打开网站的「添加通行密钥 / 安全密钥」页面再调用，Hob 请用户批准后给这个页面挂上临时的认证器，你去点页面上的添加按钮，网站让给密钥起名时填一个认得出来的名字（比如 Hob）。网站创建好以后 Hob 把新的通行密钥存进密码管理器里这个网站的登录并摘掉认证器，私钥不经过你。网站要先验证身份（密码或已有的通行密钥）时，先用 login 完成那一步。site 写网站网址或名称，不填就按当前页面的网址找；同一个网站存了几个账号时 account 写用户名。";

/**
 * add_passkey 的决定：要有能存通行密钥的密码管理插件，并且开了「使用通行密钥」；密码管理器里要有这个网站的登录（新钥匙存到它上面）。
 * 每次都要用户批准（不给「以后都允许」）：批准卡上写清在哪个网站、给哪个账号、存进哪。site 不给就按当前页面的网址找。
 */
export async function preparePasskeyAdd(
  runtime: HobRuntime,
  assistantId: string,
  site: string | undefined,
  account: string | undefined,
  target: LoginDesktopTarget = {},
  queryOptions: CredentialQueryOptions = {},
): Promise<LoginPreparation> {
  const providers = runtime.plugins.credentialProviders(assistantId, "list").filter((provider) => runtime.plugins.credentialRolesForPlugin(provider.pluginId).includes("save") && runtime.plugins.supportsPasskeys(provider.pluginId));
  if (!providers.length) return { kind: "message", text: "没有能存通行密钥的密码管理插件，Hob 存不了新的通行密钥。请用户在网站上自己添加，用手机或 USB 安全密钥。" };
  const ready = providers.filter((provider) => runtime.plugins.usesPasskeys(provider.pluginId));
  if (!ready.length) {
    const names = [...new Set(providers.map((provider) => provider.providerName))].join("、");
    return { kind: "message", text: `${names}没开「使用通行密钥」，Hob 不能替用户注册通行密钥。告诉用户：要 Hob 代办，到「插件 → ${names}」打开「使用通行密钥」；不打开就请用户自己在网站上添加，用手机或 USB 安全密钥。` };
  }
  const info = await inspect(runtime, assistantId, target, site);
  if (!info.host) return { kind: "message", text: `当前页面（${sanitizeLoginUrl(info.url)}）没有网站地址。先打开网站添加通行密钥的页面再调一次。` };
  const siteHost = displayHostOf(info.url) ?? info.host;
  const screenId = resolveScreenId(runtime, assistantId, target.screenId);
  const query = await querySiteCredentials(runtime, assistantId, (site ?? "").trim() || info.host, account, info, {
    screenId,
    isolated: isIsolatedScreen(runtime, screenId),
    ...queryOptions,
    intent: "passkey",
  });
  if (query.requestedProviderFailure) {
    return { kind: "failed", text: summarizeRequestedProviderFailure(query.requestedProviderFailure, query.alternativeProviders) };
  }
  const { candidates } = query;
  const matched = query.matched.filter((candidate) => ready.some((provider) => provider.pluginId === candidate.provider));
  if (!matched.length) {
    if (candidates.length) return { kind: "message", text: appendUnavailableNote(`密码管理器里有 ${site} 的登录，但保存的网址（${savedHostsOf(candidates)}）和当前页面 ${siteHost} 对不上，Hob 没有挂认证器。先把网站添加通行密钥的页面打开再调一次。`, query) };
    if (query.hasUnavailableProviders) return { kind: "failed", text: summarizeQueryFailure(siteHost, query) };
    return { kind: "message", text: `密码管理器里没有 ${siteHost} 的登录，不知道把新的通行密钥存到哪一条。先用 login 登录一次（没存账号时 Hob 会请用户在卡片上填，存进密码管理器），再回到添加通行密钥的页面调一次。` };
  }
  const registerTarget = withTargetKind(info.targetBinding, "passkey_register");
  return {
    kind: "approval",
    approval: {
      host: siteHost,
      pageUrl: sanitizeLoginUrl(info.url),
      candidates: matched,
      ...approvalQueryMeta(matched, query),
      state: "pending",
      ...(registerTarget ? { target: registerTarget } : {}),
      passkey: { rpIds: [], register: true },
    },
    title: t("在 {site} 添加通行密钥", { site: siteHost }),
    detail: appendUnavailableNote(t("Hob 在你批准后给这个页面挂上临时的认证器，助手去点网站的「添加通行密钥」；网站创建好以后 Hob 把新钥匙存进 {providers} 里的这条登录，助手看不到私钥。", { providers: providerNamesOf(matched) }), query),
    passkey: true,
  };
}

export function entryDetail(providerName: string): string {
  return t("密码管理器里还没有这个网站的账号。在这里填一次，Hob 会存进{provider}，并在当前登录页自动填写并提交登录，助手看不到密码。", { provider: providerName });
}

/** 存进密码管理器的名称：助手写的网站名去掉「」这类引号；写的是网址时用主机名。 */
export function siteNameOf(site: string, fallback: string): string {
  const text = site.trim().replace(/^[「『"'“]+|[」』"'”]+$/g, "");
  const parsed = text ? parseUrl(text) : undefined;
  if (parsed && /^https?:$/.test(parsed.protocol) && parsed.hostname) return parsed.hostname.toLowerCase();
  return text || fallback;
}

/** 存进密码管理器的网址：有非标准端口时保留协议和端口，否则用 https://主机名。 */
export function savedUriFor(host: string, pageUrl?: string): string {
  const parsed = pageUrl ? parseUrl(pageUrl) : undefined;
  return parsed?.port ? parsed.origin : `https://${host}`;
}

/** 出卡的三种情况和回模型的那句（结束这一轮）。 */
export function loginCard(
  prepared: Exclude<LoginPreparation, { kind: "message" | "failed" | "mismatch" }>,
  site: string,
  reason: string,
  screenId?: string,
  isolated?: boolean,
): { title: string; detail?: string; options: ApprovalOption[]; login: NonNullable<Approval["login"]>; endTurn: string } {
  const screen = screenId ? { screenId } : {};
  if (prepared.kind === "approval") {
    const register = Boolean(prepared.approval.passkey?.register);
    const isIsolated = isolated ?? Boolean(prepared.isolated);
    const options: ApprovalOption[] = register
      ? [{ key: "A", label: "不允许" }, { key: "B", label: "允许" }]
      : isIsolated
        ? [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }]
        : [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }, { key: "C", label: "这个网站以后都允许", always: true }];
    return {
      title: prepared.title,
      detail: prepared.detail,
      options,
      login: { site: loginSiteLabel(site), reason, ...screen, fillLogin: prepared.approval },
      endTurn: prepared.passkey
        ? register
          ? `已请用户批准在 ${prepared.approval.host} 添加通行密钥，这一轮先到这里；用户批准后 Hob 会挂上认证器并告诉你。`
          : `已请用户批准用通行密钥登录 ${prepared.approval.host}，这一轮先到这里；用户批准后 Hob 会把通行密钥挂到页面上并告诉你。`
        : prepared.totp
          ? `已请用户批准在 ${prepared.approval.host} 填两步验证码，这一轮先到这里；用户批准后 Hob 会填好并告诉你。`
          : `已请用户批准在 ${prepared.approval.host} 填写登录，这一轮先到这里；用户批准后 Hob 会填好并告诉你。`,
    };
  }
  if (prepared.kind === "entry") {
    return {
      title: prepared.title,
      detail: prepared.detail,
      options: [{ key: "A", label: "不登录" }, { key: "B", label: "保存并登录" }],
      login: { site: loginSiteLabel(site), reason, ...screen, entry: prepared.approval },
      endTurn: `密码管理器里没有 ${prepared.approval.host} 的账号，已请用户在卡片上填写，这一轮先到这里；用户填好后 Hob 会存进密码管理器、填进页面并告诉你。`,
    };
  }
  if (prepared.why) {
    return {
      title: prepared.title,
      detail: prepared.detail ?? reason,
      options: [{ key: "A", label: "已登录" }],
      login: { site: loginSiteLabel(site), reason, ...screen },
      endTurn: prepared.endTurn ?? `${prepared.why}已请用户在云桌面里自己完成这一步两步验证，这一轮先到这里；用户完成后会告诉你。`,
    };
  }
  return {
    title: prepared.title,
    detail: reason,
    options: [{ key: "A", label: "已登录" }],
    login: { site: loginSiteLabel(site), reason, ...screen },
    endTurn: `已请用户在云桌面里自己登录 ${site}${prepared.note ? `（${prepared.note}）` : ""}，这一轮先到这里；用户登录完会告诉你。`,
  };
}

/** 错误原因里不能带出密码：取到的密码和页面上的值都可能出现在浏览器的报错里。 */
export function hideSecrets(error: unknown, secrets: string[]): string {
  return secrets.filter(Boolean).reduce((text, secret) => text.split(secret).join("[已隐藏]"), error instanceof Error ? error.message : String(error));
}

/** 填完后读回核对：用户名值对、密码框长度对、提交按钮不再 disabled；只返回长度与状态，不把密码带出浏览器。 */
async function verifyLoginFill(
  page: Page,
  info: Pick<PageInfo, "frameUrl" | "frameOrdinal"> & { pageUrl?: string },
  fields: Pick<PageInfo, "usernameIndex" | "passwordIndex">,
  expectedUsername: string,
  expectedPasswordLength: number,
): Promise<string | undefined> {
  const frame = frameOf(page, info);
  const read = () => frame.locator("input").evaluateAll(pageFunction((elements: Element[], arg: { usernameIndex?: number; passwordIndex?: number }) => {
    const list = elements as HTMLInputElement[];
    const usernameEl = arg.usernameIndex === undefined ? undefined : list[arg.usernameIndex];
    const passwordEl = arg.passwordIndex === undefined ? undefined : list[arg.passwordIndex];
    const targetEl = passwordEl ?? usernameEl;
    const form = targetEl?.form ?? null;
    const root = form ?? targetEl?.ownerDocument ?? document;
    let candidates = Array.from(root.querySelectorAll("button, input[type=submit], [role=button]")).filter((el) => {
      const style = window.getComputedStyle(el);
      return style.display !== "none" && style.visibility !== "hidden" && el.getClientRects().length > 0;
    });
    if (!form && targetEl) {
      // 没有 <form> 时只看目标框之后的按钮，避免把页头搜索按钮算进来
      const after = candidates.filter((el) => Boolean(targetEl.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING));
      if (after.length) candidates = after;
    }
    const submitBtn = candidates.find((el) => {
      const tag = el.tagName.toLowerCase();
      if (tag === "input") return (el as HTMLInputElement).type.toLowerCase() === "submit";
      if (tag !== "button") return false;
      const type = (el.getAttribute("type") ?? "").toLowerCase();
      return type === "submit" || (Boolean(form) && !type);
    }) ?? candidates.find((el) => /登录|登入|登陆|sign\s*in|log\s*in|continue|next|submit|继续|下一步/i.test(`${el.textContent ?? ""} ${(el as HTMLInputElement).value ?? ""} ${el.getAttribute("aria-label") ?? ""}`));
    return {
      username: usernameEl ? usernameEl.value : undefined,
      passwordLength: passwordEl && passwordEl.type.toLowerCase() === "password" ? passwordEl.value.length : undefined,
      submitDisabled: submitBtn ? (submitBtn as HTMLButtonElement).disabled === true || submitBtn.getAttribute("aria-disabled") === "true" : false,
    };
  }), { usernameIndex: fields.usernameIndex, passwordIndex: fields.passwordIndex });

  const diagnose = (state: { username?: string; passwordLength?: number; submitDisabled?: boolean }): string | undefined => {
    const missing: string[] = [];
    if (fields.usernameIndex !== undefined && state.username !== expectedUsername) missing.push("用户名框");
    if (fields.passwordIndex !== undefined && state.passwordLength !== expectedPasswordLength) missing.push("密码框");
    if (missing.length) return `${missing.join("和")}没填上${state.submitDisabled ? "，登录按钮仍不可点" : ""}`;
    if (state.submitDisabled) {
      return fields.passwordIndex === undefined
        ? "用户名框已填入，但下一步按钮仍不可点"
        : "账号和密码框已有值，但登录按钮仍不可点";
    }
    return undefined;
  };

  let problem = diagnose(await read());
  if (problem) {
    await new Promise((resolve) => setTimeout(resolve, 60));
    problem = diagnose(await read());
  }
  return problem;
}

/**
 * 把账号、密码（以及获准时的两步验证码）填进当前页面并按授权范围纯代码推进连续步骤与结果回查：
 * - 每步前复核网址匹配、屏幕归属与接管状态，对不上按仿冒页或来源变更停止；
 * - credentials 在核对通过以后才取，密码和两步验证密钥只在这次调用的内存里经过；
 * - 保留原有入口签名与返回接口，额外附带脱敏 flow 与 steps 供调用方和卡片记录。
 */
export async function fillLoginPage(
  runtime: HobRuntime,
  assistantId: string,
  candidate: Pick<FillLoginCandidate, "provider" | "id" | "providerName" | "uris"> & { hasTotp?: boolean; username?: string },
  host: string,
  credentials: () => Promise<LoginCredentials>,
  expectedUrl?: string,
  target: LoginDesktopTarget = {},
): Promise<FillLoginResult> {
  const screenId = resolveScreenId(runtime, assistantId, target.screenId);
  assertScreenBelongsToAssistant(runtime, assistantId, screenId);
  const authorization: LoginExecutionAuthorization = target.authorization ?? { autoSubmit: false, allowTotp: false };
  return await runLoginProgression({
    runtime,
    assistantId,
    screenId,
    ...(target.ownerJobId ? { ownerJobId: target.ownerJobId } : {}),
    ...(target.approvalId ? { approvalId: target.approvalId } : {}),
    ...(target.assertScreenUnchanged ? { assertScreenUnchanged: target.assertScreenUnchanged } : {}),
    ...(target.targetBinding ? { targetBinding: target.targetBinding } : {}),
    ...(target.expectedUsername ?? candidate.username ? { expectedUsername: target.expectedUsername ?? candidate.username } : {}),
    candidate,
    host,
    expectedUrl,
    authorization,
    credentials,
    readPageInfo: pageInfo,
    fillInputAt,
    verifyLoginFill,
    markRecent: (rt, screen, item, scope, username) => markRecent(rt, screen, item, scope, username, {
      methods: authorization.allowTotp ? ["password", "totp"] : ["password"], autoSubmit: authorization.autoSubmit,
    }),
    hideSecrets,
  });
}

export async function fillCandidate(
  runtime: HobRuntime,
  assistantId: string,
  candidate: FillLoginCandidate,
  host: string,
  expectedUrl?: string,
  target: LoginDesktopTarget = {},
): Promise<FillLoginResult> {
  const provider = runtime.plugins.credentialProviders(assistantId, "secret").find((item) => item.pluginId === candidate.provider);
  if (!provider) throw new Error(`${candidate.providerName} 的凭据工具现在不可用。`);
  return fillLoginPage(runtime, assistantId, candidate, host, async () => {
    const secret = await runtime.plugins.callCredential(provider, { id: candidate.id });
    return { username: typeof secret.username === "string" && secret.username ? secret.username : candidate.username, password: typeof secret.password === "string" ? secret.password : "", ...(typeof secret.totp === "string" && secret.totp ? { totp: secret.totp } : {}) };
  }, expectedUrl, {
    ...target,
    expectedUsername: target.expectedUsername ?? candidate.username,
  });
}

export function candidateId(candidate: FillLoginCandidate): string { return candidateKey(candidate); }
export function rememberAutoLogin(runtime: HobRuntime, candidate: FillLoginCandidate, scope: string, grant?: LoginApprovalScope): LoginAutoEntry {
  return saveLoginAuto(runtime.home, { provider: candidate.provider, itemId: candidate.id, host: scope, username: candidate.username, ...(grant ? { scope: grant } : {}) });
}

/** 在指定凭据插件里按当前网址匹配规则查找同网站、同用户名的已有条目（限定单库、带独立超时与故障隔离）。 */
export async function findMatchingCredential(
  runtime: HobRuntime,
  assistantId: string,
  pluginId: string,
  pageUrl: string | undefined,
  host: string,
  username: string,
): Promise<{ id: string; name: string; uris: import("../../shared/types.ts").CredentialUri[] } | undefined> {
  const cleanUser = username.trim().toLowerCase();
  if (!cleanUser) return undefined;
  const targetUrl = pageUrl || savedUriFor(host);
  const query = await queryCredentialCandidates(runtime, assistantId, "", username, targetUrl, { providerId: pluginId });
  const hit = query.matched.find((candidate) => candidate.provider === pluginId && candidate.username.trim().toLowerCase() === cleanUser);
  return hit ? { id: hit.id, name: hit.name, uris: hit.uris } : undefined;
}
