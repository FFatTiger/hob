import { createHash } from "node:crypto";
import { sanitizeObservedUrl, sanitizeUrlPathname } from "./desktop-browser-observe.ts";
import type { Frame, Page, Response } from "playwright-core";
import type {
  Approval,
  CredentialUri,
  FillLoginCandidate,
  LoginFlowPhase,
  LoginFlowReason,
  LoginFlowState,
  LoginTargetBinding,
} from "../../shared/types.ts";
import {
  assertBoundPageExclusive,
  DesktopToolSession,
  hasLiveWindowOpener,
  inspectPageFrameTreeMeta,
  inspectPageTargetIdentity,
  pageFunction,
  rememberFilledSecret,
} from "./desktop-tools.ts";
import type { HobRuntime } from "./runtime.ts";
import { totpCode } from "./totp.ts";
import { displayHostOf, hostsMatch, matchCandidateUris, parseUrl, portOfUrl } from "./uri-match.ts";

/** 本次登录执行获准的纯代码动作范围（必须来自明确批准卡范围或已有授权，不静默扩权）。 */
export interface LoginExecutionAuthorization {
  /** 是否允许在已核对的目标登录页内自动点击明确的下一步/登录/验证按钮并推进连续步骤 */
  autoSubmit: boolean;
  /** 是否允许推进两步验证器动态口令步骤（仍需插件开启 fillsTotp 且页面不是短信/邮件/优惠码/图形码） */
  allowTotp: boolean;
  /** 仅动态口令的授权不能填账号和密码。 */
  allowPassword?: boolean;
  /** 单次调用最多自动推进的步数（默认 3：用户名 → 密码 → 验证器） */
  maxSteps?: number;
}

export type OtpSourceHint = "sms" | "email" | "coupon" | "captcha" | "totp" | "unknown";
export type LoginStepKind = "username" | "password" | "totp" | "password_totp";

/** 单次 DOM 扫描的脱敏页面信号（绝不读取密码框或验证码框的值，也不导出长页面正文）。 */
export interface LoginPageSignals {
  identity?: "match" | "mismatch" | "unknown";
  hasAccountContent?: boolean;
  url: string;
  frameUrl: string;
  readyState: string;
  isBlank: boolean;
  visibleTextLength: number;
  statusText: string;
  negativeEvidence?: string;
  challengeEvidence?: string;
  hasRegistrationForm: boolean;
  hasUnsafeIntent: boolean;
  unsafeIntentLabel?: string;
  hasPasskeyLoginTrigger: boolean;
  hasOauthLoginOnly: boolean;
  otpSource: OtpSourceHint;
  fingerprint: string;
}

export interface HttpErrorRecord {
  status: number;
  url: string;
  method: string;
}

/** 通行密钥签名后的脱敏页面回查结论（供 PasskeyOutcome 和 settlePasskeyOutcome 使用）。 */
export interface PasskeyPostCheck {
  phase: LoginFlowPhase;
  reason: LoginFlowReason;
  pageUrl?: string;
  host?: string;
  httpStatus?: number;
  siteError?: string;
}

export interface SafeSubmitMatch {
  status: "found" | "disabled" | "unsafe" | "not_found" | "mock";
  index?: number;
  label?: string;
  reason?: string;
}

export interface LoginPageInfoLike {
  pageKind?: string;
  url: string;
  pageUrl: string;
  host: string;
  port: string;
  frameUrl: string;
  frameOrdinal: number;
  inputs: Array<{ index: number; type: string; autocomplete: string; name: string; id: string; value: string; beforePassword: boolean }>;
  usernameIndex?: number;
  passwordIndex?: number;
  otpIndex?: number;
}

export interface LoginFlowCredentials {
  username: string;
  password: string;
  totp?: string;
}

export interface LoginFlowRunResult {
  kind: "filled" | "username" | "totp";
  host: string;
  scope: string;
  username: string;
  text: string;
  flow: LoginFlowState;
  steps: string[];
}

export interface SelfLoginRecheckResult {
  flow: LoginFlowState;
  reply: string;
  completed: boolean;
}

/** 仅用于内部中止正在进行的自动推进流程（例如用户接管、审批失效、任务停止）。 */
export class LoginFlowAbortError extends Error {
  constructor(
    public readonly reason: Extract<LoginFlowReason, "user_takeover" | "approval_expired" | "job_stopped" | "screen_changed">,
    message: string,
  ) {
    super(message);
    this.name = "LoginFlowAbortError";
  }
}

/** 执行期目标一致性校验失败（目标页签/文档/原 frame/表单/账号不一致）：绝不静默继续或回退其他 frame。 */
export class LoginTargetMismatchError extends Error {
  constructor(
    public readonly reason: Extract<LoginFlowReason, "target_changed" | "account_mismatch" | "origin_changed">,
    message: string,
  ) {
    super(message);
    this.name = "LoginTargetMismatchError";
  }
}

export interface LiveTargetSnapshot {
  binding: LoginTargetBinding;
  /** 仅留在本次执行内存中的页面账号规范化值（小写），绝不落盘或拼进报错/日志。 */
  detectedAccount?: string;
  isLockedAccount?: boolean;
  frameMissing?: boolean;
}

interface ActiveLoginFlow {
  screenId: string;
  approvalId?: string;
  jobId?: string;
  controller: AbortController;
}

const activeFlows = new WeakMap<HobRuntime, Set<ActiveLoginFlow>>();

function flowSet(runtime: HobRuntime): Set<ActiveLoginFlow> {
  let set = activeFlows.get(runtime);
  if (!set) activeFlows.set(runtime, set = new Set());
  return set;
}

function abortFlow(entry: ActiveLoginFlow, reason: LoginFlowAbortError["reason"], message: string): void {
  if (!entry.controller.signal.aborted) {
    entry.controller.abort(new LoginFlowAbortError(reason, message));
  }
}

/** 登记正在进行的纯代码登录推进，便于用户接管、删屏、审批失效或任务停止时立刻中止。 */
export function registerActiveLoginFlow(
  runtime: HobRuntime,
  meta: { screenId: string; approvalId?: string; jobId?: string },
): { controller: AbortController; dispose: () => void } {
  const entry: ActiveLoginFlow = { ...meta, controller: new AbortController() };
  const set = flowSet(runtime);
  set.add(entry);
  return {
    controller: entry.controller,
    dispose: () => { set.delete(entry); },
  };
}

export function cancelLoginFlowsForScreen(runtime: HobRuntime, screenId: string, reason: LoginFlowAbortError["reason"] = "user_takeover"): void {
  const set = activeFlows.get(runtime);
  if (!set) return;
  const message = reason === "screen_changed"
    ? "目标云桌面屏幕已变更或关闭，已停止自动登录。"
    : "用户正在接管云桌面，已暂停自动登录操作。";
  for (const entry of [...set]) {
    if (entry.screenId === screenId) abortFlow(entry, reason, message);
  }
}

export function cancelLoginFlowForApproval(runtime: HobRuntime, approvalId: string): void {
  const set = activeFlows.get(runtime);
  if (!set) return;
  for (const entry of [...set]) {
    if (entry.approvalId === approvalId) abortFlow(entry, "approval_expired", "这个登录审批已失效，已停止自动登录。");
  }
}

export function cancelLoginFlowsForJob(runtime: HobRuntime, jobId: string): void {
  const set = activeFlows.get(runtime);
  if (!set) return;
  for (const entry of [...set]) {
    if (entry.jobId === jobId) abortFlow(entry, "job_stopped", "关联任务已停止，已取消自动登录。");
  }
}

const DEFAULT_MAX_STEPS = 3;
const STEP_WAIT_TIMEOUT_MS = 2_800;
const STEP_POLL_INTERVAL_MS = 90;
const PASSKEY_POST_WAIT_MS = 1_500;
const TAKEOVER_GRACE_MS = 300;

const NEGATIVE_EVIDENCE_RE = /登录失败|登入失败|登陆失败|验证失败|认证失败|校验失败|密码错误|密码不对|用户名或密码不对|账号或密码错误|验证码错误|验证码不对|验证码无效|验证码已过期|验证请求已失效|口令错误|口令无效|已拒绝|拒绝登录|无权访问|账号已锁定|账户被锁定|账号不存在|没有验成|无效的凭据|login\s*failed|sign[\s-]*in\s*failed|authentication\s*failed|verification\s*failed|invalid\s*(?:credentials|password|username|email|code|otp|token|passkey|challenge|signature)|incorrect\s*(?:password|username|code|otp)|wrong\s*(?:password|username|code)|expired|rejected|denied|unauthorized|forbidden|locked\s*out|too\s*many\s*attempts|try\s*again/i;

/** 通用正文（非告警/错误容器）只认明确与登录/验证失败相关的短语，避免登录后正常内容里的普通词误伤。 */
const BODY_NEGATIVE_EVIDENCE_RE = /无权访问|没有访问权限|access denied|登录失败|登入失败|登陆失败|验证失败|认证失败|校验失败|密码错误|密码不对|用户名或密码不对|账号或密码错误|验证码错误|验证码不对|验证码无效|验证码已过期|验证请求已失效|口令错误|口令无效|拒绝登录|账号已锁定|账户被锁定|账号不存在|没有验成|无效的凭据|login\s*failed|sign[\s-]*in\s*failed|authentication\s*failed|verification\s*failed|invalid\s*(?:credentials|password|username|email|code|otp|token|passkey|challenge|signature)|incorrect\s*(?:password|username|code|otp)|wrong\s*(?:password|username|code)|account\s*(?:is\s*)?locked|too\s*many\s*(?:failed\s*)?(?:attempts|tries)|access\s*denied|unauthorized/i;

const HUMAN_CHALLENGE_RE = /请在手机上确认|手机上确认|设备确认|扫码登录|扫描二维码|扫一扫|人机验证|图形验证码|approve\s*on\s*your\s*(?:phone|device)|tap\s*yes|scan\s*(?:the\s*)?qr|captcha|verify\s*you\s*are\s*human|insert\s*(?:your\s*)?security\s*key/i;

const SMS_OTP_RE = /短信验证码|短信口令|手机验证码|发送到手机|发送至手机|手机短信|\bsms\b|text\s*message|mobile\s*code|phone\s*code|sent\s*(?:to|via)\s*(?:your\s*)?(?:phone|mobile|sms)/i;
const EMAIL_OTP_RE = /邮箱验证码|邮件验证码|发送到邮箱|发送至邮箱|查收邮件|email\s*(?:verification\s*)?code|verification\s*email|check\s*your\s*email|sent\s*(?:to|via)\s*(?:your\s*)?email|inbox\s*code/i;
const COUPON_OTP_RE = /优惠码|折扣码|兑换码|礼品卡|邀请码|促销码|\bcoupon\b|\bpromo\b|\bvoucher\b|gift\s*code|referral\s*code|discount\s*code/i;
const CAPTCHA_OTP_RE = /图形验证码|图片验证码|人机验证码|\bcaptcha\b|滑块验证/i;
const TOTP_EXPLICIT_RE = /验证器|动态口令|身份验证应用|authenticator|\btotp\b|two-factor|2fa|one-time\s*code|两步验证/i;

const UNSAFE_BUTTON_RE = /注册|创建账号|新建账号|免费注册|免费试用|开始试用|sign\s*up|register|create\s*account|join\s*now|忘记密码|找回密码|重置密码|forgot|reset\s*password|recover|授权|同意并继续|允许访问|授予权限|authorize|allow\s*access|grant\b|consent|accept\s*(?:all|permissions|terms)|continue\s*with\s*(?:google|github|apple|microsoft|wechat|qq|facebook|twitter|x|sso)|(?:sign|log)\s*in\s*with\s*(?:google|github|apple|microsoft|wechat|qq|facebook|twitter|x|sso)|使用.+账号登录|使用\s*(?:google|github|apple|microsoft|微信|wechat|qq|微博|支付宝|钉钉|飞书|企业微信|facebook|twitter|x|sso|第三方).*(?:登录|登入|继续)|用\s*(?:google|github|apple|microsoft|微信|wechat|qq|微博|支付宝|钉钉|飞书|企业微信).*(?:登录|登入|继续)|支付|付款|立即购买|结账|确认支付|确认下单|立即下单|提交订单|订阅|充值|删除账号|注销|pay\b|purchase|checkout|buy\s*now|subscribe|delete\s*account|close\s*account|发送验证码|获取验证码|重新发送|重发|send\s*code|resend|取消|返回|跳过|\bcancel\b|\bback\b|\bskip\b|try\s*another\s*way|其他方式|通行密钥|安全密钥|passkey|security\s*key|扫码|qr/i;

const SAFE_USERNAME_BUTTON_RE = /下一步|继续|next|continue|登录|登入|登陆|sign\s*in|log\s*in|submit|确定|确认/i;
const SAFE_PASSWORD_BUTTON_RE = /登录|登入|登陆|sign\s*in|log\s*in|submit|continue|继续|下一步|next|提交|确认|确定/i;
const SAFE_TOTP_BUTTON_RE = /验证|确认|提交|登录|登入|继续|下一步|verify|confirm|submit|sign\s*in|log\s*in|continue|next/i;

const UNSAFE_FORM_INTENT_RE = /授权应用|授予以下权限|请求访问你的|允许此应用|第三方授权|grant\s*access|authorize\s*application|permissions?\s*requested|oauth\s*consent|确认支付|收银台|订单结算|立即付款|payment\s*details|checkout|billing\s*information|删除账号|永久注销|delete\s*your\s*account/i;
const REGISTER_FORM_INTENT_RE = /创建新账号|注册新账号|新用户注册|免费注册|create\s*(?:an?\s*)?account|sign\s*up\s*for|register\s*(?:an?\s*)?account/i;
const PASSKEY_LOGIN_TRIGGER_RE = /用通行密钥登录|通行密钥登录|使用通行密钥|sign\s*in\s*with\s*(?:a\s*)?passkey|log\s*in\s*with\s*(?:a\s*)?passkey|use\s*(?:a\s*)?passkey|continue\s*with\s*passkey/i;
const OAUTH_LOGIN_ONLY_RE = /使用.+账号登录|用以下账号继续|sign\s*in\s*with\s+\S+|log\s*in\s*with\s+\S+|continue\s*with\s+\S+/i;

const LOGIN_PATH_HINT_RE = /\/(login|signin|sign-in|log-in|auth|oauth|verify|2fa|mfa|otp|challenge|checkpoint)(\/|$)/i;

function nowIso(): string {
  return new Date().toISOString();
}

function sanitizeText(raw: string, secrets: string[] = [], maxLen = 120): string {
  let clean = raw.replace(/\s+/g, " ").trim();
  for (const secret of secrets) {
    if (secret) clean = clean.split(secret).join("[已隐藏]");
  }
  if (clean.length > maxLen) clean = `${clean.slice(0, maxLen - 1)}…`;
  return clean;
}

/** 仅按周边非敏感文字与字段名判断验证码来源（纯代码规则，防止把短信/邮件/优惠码/图形码当验证器）。 */
export function classifyOtpSource(contextText: string, fieldMeta = ""): OtpSourceHint {
  const combined = `${fieldMeta} ${contextText}`.trim();
  if (!combined) return "unknown";
  if (COUPON_OTP_RE.test(combined)) return "coupon";
  if (CAPTCHA_OTP_RE.test(combined)) return "captcha";
  const hasExplicitTotp = /验证器|动态口令|身份验证应用|authenticator|\btotp\b/i.test(combined);
  if (SMS_OTP_RE.test(combined) && !hasExplicitTotp) return "sms";
  if (EMAIL_OTP_RE.test(combined) && !hasExplicitTotp) return "email";
  if (TOTP_EXPLICIT_RE.test(combined)) return "totp";
  return "unknown";
}

/** 纯代码校验某个按钮文案在给定步骤下是否安全可自动点击（拒绝注册、授权、支付、重发、改密、切方式等）。 */
export function isSafeSubmitLabel(label: string, stepKind: LoginStepKind, isExplicitSubmit = false): { safe: boolean; unsafe?: boolean } {
  const normalized = label.replace(/\s+/g, " ").trim();
  if (normalized && UNSAFE_BUTTON_RE.test(normalized)) return { safe: false, unsafe: true };
  if (!normalized) return { safe: false };
  if (stepKind === "username") return { safe: SAFE_USERNAME_BUTTON_RE.test(normalized) };
  if (stepKind === "totp") return { safe: SAFE_TOTP_BUTTON_RE.test(normalized) };
  if (stepKind === "password_totp") return { safe: SAFE_PASSWORD_BUTTON_RE.test(normalized) || SAFE_TOTP_BUTTON_RE.test(normalized) };
  return { safe: SAFE_PASSWORD_BUTTON_RE.test(normalized) || (isExplicitSubmit && normalized.length <= 16 && /^(ok|go|进入|确定|确认)$/i.test(normalized)) };
}

function reportUrl(url: string): string {
  return sanitizeObservedUrl(url).sanitizedUrl;
}

function sameSiteLoose(a: string, b: string): boolean {
  const cleanA = a.toLowerCase().replace(/\.$/, "");
  const cleanB = b.toLowerCase().replace(/\.$/, "");
  if (!cleanA || !cleanB) return false;
  return hostsMatch(cleanA, cleanB) || hostsMatch(cleanB, cleanA) || cleanA.split(".").slice(-2).join(".") === cleanB.split(".").slice(-2).join(".");
}

function orderedFrames(page: Page): Frame[] {
  const main = page.mainFrame();
  return [main, ...page.frames().filter((frame) => frame !== main)];
}

/** 严格按 frameUrl + frameOrdinal（以及子框标记）定位原 frame；找不到返回 undefined，绝不回退主页面或其它 frame。 */
export function strictFrameOf(
  page: Page,
  info: Pick<LoginPageInfoLike, "frameUrl" | "frameOrdinal"> & { pageUrl?: string; inSubframe?: boolean },
): Frame | undefined {
  if (typeof page.mainFrame !== "function" || typeof page.frames !== "function") return undefined;
  const main = page.mainFrame();
  const expectSubframe = info.inSubframe ?? Boolean(info.pageUrl && info.frameUrl && info.frameUrl !== info.pageUrl);
  const frames = orderedFrames(page);
  const same = frames.filter((frame) => frame.url() === info.frameUrl);
  const matched = same[info.frameOrdinal];
  if (!matched) return undefined;
  if (expectSubframe && matched === main) return undefined;
  if (!expectSubframe && matched !== main) return undefined;
  return matched;
}

/** 要求原登录 frame 必须仍然存在；消失或变化时立刻拒停，绝不回落主页。 */
export function requireFrameOf(
  page: Page,
  info: Pick<LoginPageInfoLike, "frameUrl" | "frameOrdinal"> & { pageUrl?: string; inSubframe?: boolean },
): Frame {
  const frame = strictFrameOf(page, info);
  if (!frame) {
    throw new LoginTargetMismatchError("target_changed", "原登录区域（frame）已消失或发生变化，已停止操作。");
  }
  return frame;
}

function hashOpaque(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function normalizeRawUrlForHash(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  const parsed = parseUrl(trimmed);
  if (!parsed) return trimmed;
  const cleanHash = parsed.hash === "#" ? "" : parsed.hash;
  return `${parsed.origin}${parsed.pathname}${parsed.search}${cleanHash}`;
}

function originAndPathOf(rawUrl: string): { origin?: string; path?: string; urlHash?: string } {
  const parsed = parseUrl(rawUrl);
  if (!parsed || !/^https?:$/.test(parsed.protocol)) {
    return rawUrl ? { urlHash: hashOpaque(rawUrl) } : {};
  }
  return {
    origin: parsed.origin.toLowerCase(),
    path: sanitizeUrlPathname(parsed.pathname),
    urlHash: hashOpaque(normalizeRawUrlForHash(rawUrl)),
  };
}

function normalizeAccountValue(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const clean = raw.trim().replace(/[。！？，,;；:：]+$/, "").trim().toLowerCase();
  return clean || undefined;
}

interface CdpFrameTreeNode {
  frame?: { id?: string; loaderId?: string; url?: string };
  childFrames?: CdpFrameTreeNode[];
}

function flattenFrameTree(node: CdpFrameTreeNode | undefined, out: Array<{ id: string; loaderId: string; url: string }> = []): Array<{ id: string; loaderId: string; url: string }> {
  if (!node) return out;
  const f = node.frame;
  if (f && typeof f.id === "string" && typeof f.loaderId === "string") {
    out.push({ id: f.id, loaderId: f.loaderId, url: typeof f.url === "string" ? f.url : "" });
  }
  if (Array.isArray(node.childFrames)) {
    for (const child of node.childFrames) flattenFrameTree(child, out);
  }
  return out;
}

type OpenerBindingFields = Pick<
  LoginTargetBinding,
  "openerTargetId" | "openerPageOrigin" | "openerPageDocId" | "openerFrameId" | "openerFrameOrigin" | "openerFrameDocId"
>;

function extractOpenerBinding(binding: LoginTargetBinding | undefined): OpenerBindingFields | undefined {
  if (!binding) return undefined;
  const picked: OpenerBindingFields = {
    ...(binding.openerTargetId !== undefined ? { openerTargetId: binding.openerTargetId } : {}),
    ...(binding.openerPageOrigin !== undefined ? { openerPageOrigin: binding.openerPageOrigin } : {}),
    ...(binding.openerPageDocId !== undefined ? { openerPageDocId: binding.openerPageDocId } : {}),
    ...(binding.openerFrameId !== undefined ? { openerFrameId: binding.openerFrameId } : {}),
    ...(binding.openerFrameOrigin !== undefined ? { openerFrameOrigin: binding.openerFrameOrigin } : {}),
    ...(binding.openerFrameDocId !== undefined ? { openerFrameDocId: binding.openerFrameDocId } : {}),
  };
  return Object.keys(picked).length ? picked : undefined;
}

async function readPageAndFrameCdpMeta(
  page: Page,
  targetFrame: Frame | undefined,
  frameUrl: string,
  frameOrdinal: number,
): Promise<{
  targetId?: string;
  openerId?: string;
  openerFrameId?: string;
  browserContextId?: string;
  pageDocId?: string;
  frameId?: string;
  frameDocId?: string;
}> {
  if (typeof page.context !== "function") return {};
  const ctx = page.context();
  if (typeof ctx.newCDPSession !== "function" || typeof ctx.pages !== "function") return {};
  let targetId: string | undefined;
  let openerId: string | undefined;
  let openerFrameId: string | undefined;
  let browserContextId: string | undefined;
  let pageDocId: string | undefined;
  let frameId: string | undefined;
  let frameDocId: string | undefined;
  let mainTreeNodes: Array<{ id: string; loaderId: string; url: string }> = [];

  let pageCdp: Awaited<ReturnType<typeof ctx.newCDPSession>> | undefined;
  try {
    pageCdp = await ctx.newCDPSession(page);
    const tRes = await pageCdp.send("Target.getTargetInfo").catch(() => undefined) as {
      targetInfo?: { targetId?: unknown; openerId?: unknown; openerFrameId?: unknown; browserContextId?: unknown };
    } | undefined;
    if (typeof tRes?.targetInfo?.targetId === "string" && tRes.targetInfo.targetId) {
      targetId = tRes.targetInfo.targetId;
    }
    if (typeof tRes?.targetInfo?.openerId === "string" && tRes.targetInfo.openerId) {
      openerId = tRes.targetInfo.openerId;
    }
    if (typeof tRes?.targetInfo?.openerFrameId === "string" && tRes.targetInfo.openerFrameId) {
      openerFrameId = tRes.targetInfo.openerFrameId;
    }
    if (typeof tRes?.targetInfo?.browserContextId === "string" && tRes.targetInfo.browserContextId) {
      browserContextId = tRes.targetInfo.browserContextId;
    }
    const fRes = await pageCdp.send("Page.getFrameTree").catch(() => undefined) as { frameTree?: CdpFrameTreeNode } | undefined;
    const root = fRes?.frameTree?.frame;
    if (root && typeof root.loaderId === "string" && root.loaderId) {
      pageDocId = hashOpaque(`loader:${root.loaderId}`);
    }
    mainTreeNodes = flattenFrameTree(fRes?.frameTree);
    if (targetFrame && typeof page.mainFrame === "function" && targetFrame === page.mainFrame()) {
      frameId = typeof root?.id === "string" && root.id ? root.id : targetId;
      frameDocId = pageDocId;
    }
  } catch {
    /* 轻量 mock 或非标准 CDP 忽略 */
  } finally {
    await pageCdp?.detach().catch(() => {});
  }

  if (targetFrame && typeof page.mainFrame === "function" && targetFrame !== page.mainFrame()) {
    // 跨源 OOPIF 拥有独立 CDP session；同进程 iframe 在主 frameTree 中
    let frameCdp: Awaited<ReturnType<typeof ctx.newCDPSession>> | undefined;
    try {
      frameCdp = await ctx.newCDPSession(targetFrame);
      const subRes = await frameCdp.send("Page.getFrameTree").catch(() => undefined) as { frameTree?: CdpFrameTreeNode } | undefined;
      const sub = subRes?.frameTree?.frame;
      if (sub && typeof sub.id === "string" && sub.id) frameId = sub.id;
      if (sub && typeof sub.loaderId === "string" && sub.loaderId) frameDocId = hashOpaque(`loader:${sub.loaderId}`);
    } catch {
      // 同进程子 frame 不支持独立 newCDPSession，改从主 frameTree 按 url + ordinal 匹配
      const sameUrlChildren = mainTreeNodes.slice(1).filter((n) => n.url === frameUrl);
      const hit = sameUrlChildren[frameOrdinal] ?? sameUrlChildren[0];
      if (hit) {
        frameId = hit.id;
        frameDocId = hashOpaque(`loader:${hit.loaderId}`);
      }
    } finally {
      await frameCdp?.detach().catch(() => {});
    }
  }

  return { targetId, openerId, openerFrameId, browserContextId, pageDocId, frameId, frameDocId };
}

/**
 * 为顶层 IdP 弹窗采集可验证的跨源来源页与内嵌登录入口框架证据（纯脱敏元数据）：
 * 仅在 opener 为跨源父页、原站内嵌同域 IdP iframe 且原 opener frame 仍存活时返回绑定；
 * 父窗口本身同域、无 opener、noopener、来源页已关闭/导航或入口框架已变更时返回 undefined。
 */
async function captureVerifiedOpenerBinding(
  page: Page,
  pageUrl: string,
  cdpMeta: { openerId?: string; openerFrameId?: string; browserContextId?: string },
): Promise<OpenerBindingFields | undefined> {
  if (!cdpMeta.openerId || !cdpMeta.openerFrameId || typeof page.context !== "function") return undefined;
  const ctx = page.context();
  if (typeof ctx.pages !== "function") return undefined;
  const popupHost = parseUrl(pageUrl)?.hostname.toLowerCase().replace(/\.$/, "");
  if (!popupHost) return undefined;

  let openerPage: Page | undefined;
  for (const candidate of ctx.pages()) {
    if (candidate === page) continue;
    if (typeof candidate.isClosed === "function" && candidate.isClosed()) continue;
    const identity = await inspectPageTargetIdentity(candidate);
    if (!identity || identity.targetId !== cdpMeta.openerId) continue;
    if (cdpMeta.browserContextId && identity.browserContextId && identity.browserContextId !== cdpMeta.browserContextId) continue;
    openerPage = candidate;
    break;
  }
  if (!openerPage) return undefined;

  const openerUrl = openerPage.url();
  const openerHost = parseUrl(openerUrl)?.hostname.toLowerCase().replace(/\.$/, "");
  // 父窗口本身同域：绝不绑定为跨源关联来源页
  if (!openerHost || openerHost === popupHost) return undefined;

  const openerTree = await inspectPageFrameTreeMeta(openerPage);
  const openerPageOrigin = originAndPathOf(openerUrl).origin;
  const openerPageDocId = openerTree.pageDocId;

  const matchingChild = openerTree.childFrames.find((child) => child.frameId === cdpMeta.openerFrameId);
  if (matchingChild) {
    const childHost = parseUrl(matchingChild.url)?.hostname.toLowerCase().replace(/\.$/, "");
    if (childHost !== popupHost) return undefined;
    const childOrigin = originAndPathOf(matchingChild.url).origin;
    return {
      openerTargetId: cdpMeta.openerId,
      ...(openerPageOrigin ? { openerPageOrigin } : {}),
      ...(openerPageDocId ? { openerPageDocId } : {}),
      openerFrameId: matchingChild.frameId,
      ...(childOrigin ? { openerFrameOrigin: childOrigin } : {}),
      ...(matchingChild.frameDocId ? { openerFrameDocId: matchingChild.frameDocId } : {}),
    };
  }

  if (openerTree.mainFrameId && cdpMeta.openerFrameId === openerTree.mainFrameId) {
    const hasEmbeddedIdpChild = openerTree.childFrames.some(
      (child) => parseUrl(child.url)?.hostname.toLowerCase().replace(/\.$/, "") === popupHost,
    );
    if (!hasEmbeddedIdpChild) return undefined;
    if (!(await hasLiveWindowOpener(page))) return undefined;
    return {
      openerTargetId: cdpMeta.openerId,
      ...(openerPageOrigin ? { openerPageOrigin } : {}),
      ...(openerPageDocId ? { openerPageDocId } : {}),
      openerFrameId: openerTree.mainFrameId,
      ...(openerPageOrigin ? { openerFrameOrigin: openerPageOrigin } : {}),
      ...(openerPageDocId ? { openerFrameDocId: openerPageDocId } : {}),
    };
  }

  return undefined;
}

/**
 * 采集当前目标页面、文档、frame、表单与页面账号提示的脱敏绑定快照。
 * 绝不读取密码或验证码值，绝不将地址参数或页面账号明文写入返回的 binding。
 */
export async function captureTargetBinding(
  page: Page,
  info: LoginPageInfoLike,
  options: {
    expectedKind?: LoginTargetBinding["expectedKind"];
    expectSubframe?: boolean;
  } = {},
): Promise<LiveTargetSnapshot> {
  const pageUrl = typeof page.url === "function" ? page.url() : info.pageUrl;
  const inSubframe = options.expectSubframe ?? Boolean(info.frameUrl && info.pageUrl && info.frameUrl !== info.pageUrl);
  const hasRealFrames = typeof page.mainFrame === "function" && typeof page.frames === "function";
  const targetFrame = hasRealFrames
    ? strictFrameOf(page, { frameUrl: info.frameUrl, frameOrdinal: info.frameOrdinal, pageUrl: info.pageUrl, inSubframe })
    : undefined;

  if (hasRealFrames && !targetFrame) {
    const pMeta = originAndPathOf(pageUrl);
    return {
      frameMissing: true,
      binding: {
        ...(pMeta.origin ? { pageOrigin: pMeta.origin } : {}),
        ...(pMeta.path ? { pagePath: pMeta.path } : {}),
        ...(pMeta.urlHash ? { pageUrlHash: pMeta.urlHash } : {}),
        inSubframe,
        ...(options.expectedKind ? { expectedKind: options.expectedKind } : {}),
      },
    };
  }

  const pMeta = originAndPathOf(pageUrl);
  const fMeta = originAndPathOf(info.frameUrl || info.url);
  const cdpMeta = hasRealFrames
    ? await readPageAndFrameCdpMeta(page, targetFrame, info.frameUrl, info.frameOrdinal)
    : {};

  let pageDocId = cdpMeta.pageDocId;
  let frameDocId = cdpMeta.frameDocId;
  let formSignature: string | undefined;
  let detectedAccount: string | undefined;
  let isLockedAccount = false;

  if (targetFrame && typeof targetFrame.evaluate === "function") {
    try {
      const dom = await targetFrame.evaluate(pageFunction((arg: { usernameIndex?: number; passwordIndex?: number; otpIndex?: number }) => {
        const inputs = Array.from(document.querySelectorAll("input")) as HTMLInputElement[];
        const usernameEl = arg.usernameIndex !== undefined ? inputs[arg.usernameIndex] : undefined;
        const targetEl = (arg.otpIndex !== undefined ? inputs[arg.otpIndex] : undefined)
          ?? (arg.passwordIndex !== undefined ? inputs[arg.passwordIndex] : undefined)
          ?? usernameEl;
        const form = targetEl?.form ?? targetEl?.closest("form, [role=form]") ?? null;
        const formAction = form && form.tagName.toLowerCase() === "form"
          ? ((form as HTMLFormElement).getAttribute("action") ?? "")
          : "";
        const formMethod = form && form.tagName.toLowerCase() === "form"
          ? ((form as HTMLFormElement).getAttribute("method") ?? "get").toLowerCase()
          : "";
        const isVisible = (el: Element | null): boolean => {
          if (!el) return false;
          const style = window.getComputedStyle(el);
          return style.display !== "none" && style.visibility !== "hidden" && el.getClientRects().length > 0;
        };
        const visibleButtons = Array.from(document.querySelectorAll("button, input[type=submit], [role=button]"))
          .filter((el) => isVisible(el) && !el.closest("header, nav, footer"))
          .slice(0, 10)
          .map((el) => `${el.tagName.toLowerCase()}:${el.id}:${el.getAttribute("type") ?? ""}:${(el.textContent ?? (el as HTMLInputElement).value ?? "").replace(/\s+/g, " ").trim().slice(0, 40)}`);
        const hiddenUserEl = (form ?? document).querySelector('input[autocomplete="username"]') as HTMLInputElement | null;
        const userInputVal = usernameEl && usernameEl.type.toLowerCase() !== "password" ? usernameEl.value.trim() : "";
        const userInputLocked = Boolean(usernameEl && (usernameEl.readOnly || usernameEl.disabled));
        const hiddenUserVal = !userInputVal && hiddenUserEl && hiddenUserEl.type.toLowerCase() !== "password" ? hiddenUserEl.value.trim() : "";
        const scopeRoot = form?.closest("main, [role=main], dialog, section") ?? targetEl?.closest("main, [role=main], dialog, section") ?? document.querySelector("main, [role=main], dialog") ?? document.body;
        let scopeText = "";
        if (scopeRoot) {
          const clone = scopeRoot.cloneNode(true) as HTMLElement;
          for (const junk of Array.from(clone.querySelectorAll("header, nav, footer, script, style, noscript"))) junk.remove();
          scopeText = (clone.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 800);
        }
        return {
          timeOrigin: typeof performance !== "undefined" && typeof performance.timeOrigin === "number" ? String(performance.timeOrigin) : "",
          hasForm: Boolean(form),
          formAction,
          formMethod,
          visibleButtons,
          userInputVal,
          userInputLocked,
          hiddenUserVal,
          scopeText,
        };
      }), { usernameIndex: info.usernameIndex, passwordIndex: info.passwordIndex, otpIndex: info.otpIndex });

      if (!frameDocId && dom.timeOrigin) {
        frameDocId = hashOpaque(`to:${dom.timeOrigin}`);
      }
      if (!pageDocId && !inSubframe && dom.timeOrigin) {
        pageDocId = frameDocId;
      }

      let safeFormAction = dom.hasForm ? "same" : "no-form";
      if (dom.hasForm && dom.formAction) {
        try {
          const resolvedAction = new URL(dom.formAction, info.frameUrl || info.url);
          safeFormAction = `${resolvedAction.origin.toLowerCase()}${sanitizeUrlPathname(resolvedAction.pathname)}`;
        } catch {
          safeFormAction = "invalid-action";
        }
      }
      const inputSig = info.inputs.map((i) => `${i.index}:${i.type}:${i.autocomplete}:${i.name}:${i.id}`).join(",");
      const slotsSig = `u=${info.usernameIndex ?? "-"}|p=${info.passwordIndex ?? "-"}|o=${info.otpIndex ?? "-"}|k=${info.pageKind ?? ""}`;
      const hasInputs = info.usernameIndex !== undefined || info.passwordIndex !== undefined || info.otpIndex !== undefined;
      const buttonSig = hasInputs ? "" : dom.visibleButtons.join("|");
      formSignature = hashOpaque([safeFormAction, dom.formMethod, slotsSig, inputSig, buttonSig].join("||"));

      // 账号上下文提取（只读、纯内存比对、绝不输出其他账号明文）
      const fromInput = normalizeAccountValue(dom.userInputVal);
      const fromHidden = normalizeAccountValue(dom.hiddenUserVal);
      if (fromInput) {
        detectedAccount = fromInput;
        isLockedAccount = dom.userInputLocked;
      } else if (fromHidden && info.usernameIndex === undefined) {
        detectedAccount = fromHidden;
        isLockedAccount = true;
      } else if (dom.scopeText) {
        const found = new Set<string>();
        const labelRe = /(?:当前(?:登录)?(?:账号|账户|用户)|正在登录|登录账号|验证账号|已登录(?:为)?|欢迎(?:回来)?|signing\s+in\s+as|logging\s+in\s+as|continue\s+as|signed\s+in\s+as|logged\s+in\s+as|verify(?:ing)?\s+(?:account|identity)?(?:\s+for)?)\s*[：:,\s]\s*([^\s，。！？、,;!<>()（）]+)/giu;
        const skipWords = new Set(["登录", "密码", "验证", "验证码", "账号", "账户", "用户", "your", "account", "user", "here", "continue", "next", "submit", "please", "sign", "login"]);
        for (const m of dom.scopeText.matchAll(labelRe)) {
          const candidateText = normalizeAccountValue(m[1]);
          if (!candidateText || skipWords.has(candidateText)) continue;
          if (/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(candidateText) || /^[a-z0-9._-]{3,64}$/i.test(candidateText)) {
            found.add(candidateText);
          }
        }
        if (found.size === 0 && info.usernameIndex === undefined) {
          const emailRe = /\b([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})\b/gi;
          const ignoredEmailPrefix = /^(?:support|help|contact|noreply|no-reply|info|privacy|abuse|security|postmaster)@/i;
          for (const m of dom.scopeText.matchAll(emailRe)) {
            const addr = normalizeAccountValue(m[1]);
            if (addr && !ignoredEmailPrefix.test(addr)) found.add(addr);
          }
        }
        if (found.size === 1) {
          detectedAccount = [...found][0];
          isLockedAccount = true;
        }
      }
    } catch {
      /* 忽略评估失败，由上层按缺失或原校验兜底 */
    }
  }

  const openerBinding = !inSubframe && hasRealFrames && cdpMeta.openerId && cdpMeta.openerFrameId
    ? await captureVerifiedOpenerBinding(page, pageUrl, cdpMeta)
    : undefined;

  const binding: LoginTargetBinding = {
    ...(cdpMeta.targetId ? { targetId: cdpMeta.targetId } : {}),
    ...(pMeta.origin ? { pageOrigin: pMeta.origin } : {}),
    ...(pMeta.path ? { pagePath: pMeta.path } : {}),
    ...(pageDocId ? { pageDocId } : {}),
    ...(pMeta.urlHash ? { pageUrlHash: pMeta.urlHash } : {}),
    ...(cdpMeta.frameId ? { frameId: cdpMeta.frameId } : {}),
    ...(fMeta.origin ? { frameOrigin: fMeta.origin } : {}),
    ...(fMeta.path ? { framePath: fMeta.path } : {}),
    frameOrdinal: info.frameOrdinal,
    inSubframe,
    ...(frameDocId ? { frameDocId } : {}),
    ...(fMeta.urlHash ? { frameUrlHash: fMeta.urlHash } : {}),
    ...(formSignature ? { formSignature } : {}),
    ...(detectedAccount ? { pageAccountHash: hashOpaque(detectedAccount) } : {}),
    ...(options.expectedKind ? { expectedKind: options.expectedKind } : {}),
    ...(openerBinding ?? {}),
  };

  return {
    binding,
    ...(detectedAccount ? { detectedAccount } : {}),
    isLockedAccount,
  };
}

/** 校验密码库取回的真实账号名与用户批准时选定的账号名一致（绝不暴露另一个账号名或密码）。 */
export function assertCredentialAccountMatches(approvedUsername: string | undefined, fetchedUsername: string | undefined): void {
  const expected = normalizeAccountValue(approvedUsername);
  const actual = normalizeAccountValue(fetchedUsername);
  if (expected && actual && expected !== actual) {
    throw new LoginTargetMismatchError("account_mismatch", "凭据库返回的账号与本次批准的账号不一致，已停止操作。");
  }
}

/**
 * 校验实时页面快照与绑定的目标上下文一致：
 * - allowForwardStep=false（授权等待后首步、取凭据等待后、独立 OTP/Passkey 页）：严格校验页签、来源、路径、URL 哈希、文档实例、原 frame、表单结构与账号一致；
 * - allowForwardStep=true（同一登录的连续向前步骤）：允许同 origin 内合法导航换文档与新表单，但仍严守页签、顶层/frame origin、子框不漂移与账号一致。
 */
export function verifyTargetConsistency(params: {
  expectedBinding?: LoginTargetBinding;
  live: LiveTargetSnapshot;
  expectedUsername?: string;
  allowForwardStep?: boolean;
}): void {
  const { expectedBinding, live, expectedUsername, allowForwardStep = false } = params;
  const expectedUserNorm = normalizeAccountValue(expectedUsername);

  if (live.frameMissing) {
    throw new LoginTargetMismatchError("target_changed", "原登录区域（frame）已消失或发生变化，已停止操作。");
  }

  // 账号一致性：任何阶段只要页面明确显示/锁定了与本次批准不一致的账号，立即拦截（绝不输出另一账号名）
  if (expectedUserNorm && live.detectedAccount && live.detectedAccount !== expectedUserNorm) {
    throw new LoginTargetMismatchError("account_mismatch", "当前页面显示或预填的账号与本次批准的账号不一致，已停止操作。");
  }

  if (!expectedBinding) return;

  // 只比较原授权已绑定的证据。重查时无法取得这些证据，也要停下。

  if (expectedBinding.targetId !== undefined && live.binding.targetId !== expectedBinding.targetId) {
    throw new LoginTargetMismatchError("target_changed", "目标标签页已变更，无法复用旧授权，已停止操作。");
  }
  if (expectedBinding.inSubframe !== undefined && live.binding.inSubframe !== expectedBinding.inSubframe) {
    throw new LoginTargetMismatchError("target_changed", "登录区域结构已发生变化，已停止操作。");
  }
  if (expectedBinding.pageOrigin !== undefined && live.binding.pageOrigin !== expectedBinding.pageOrigin) {
    throw new LoginTargetMismatchError("origin_changed", "页面来源已发生变化，已停止自动操作。");
  }
  if (expectedBinding.frameOrigin !== undefined && live.binding.frameOrigin !== expectedBinding.frameOrigin) {
    throw new LoginTargetMismatchError("origin_changed", "登录表单来源已发生变化，已停止自动操作。");
  }
  if (expectedBinding.openerTargetId !== undefined && live.binding.openerTargetId !== expectedBinding.openerTargetId) {
    throw new LoginTargetMismatchError("target_changed", "原关联来源页已关闭或变更，无法复用旧授权，已停止操作。");
  }
  if (expectedBinding.openerPageOrigin !== undefined && live.binding.openerPageOrigin !== expectedBinding.openerPageOrigin) {
    throw new LoginTargetMismatchError("target_changed", "原关联来源页来源已变更，无法复用旧授权，已停止操作。");
  }
  if (expectedBinding.openerPageDocId !== undefined && live.binding.openerPageDocId !== expectedBinding.openerPageDocId) {
    throw new LoginTargetMismatchError("target_changed", "原关联来源页已刷新或导航，无法复用旧授权，已停止操作。");
  }
  if (expectedBinding.openerFrameId !== undefined && live.binding.openerFrameId !== expectedBinding.openerFrameId) {
    throw new LoginTargetMismatchError("target_changed", "原关联登录入口框架已消失或变更，无法复用旧授权，已停止操作。");
  }
  if (expectedBinding.openerFrameOrigin !== undefined && live.binding.openerFrameOrigin !== expectedBinding.openerFrameOrigin) {
    throw new LoginTargetMismatchError("target_changed", "原关联登录入口框架来源已变更，无法复用旧授权，已停止操作。");
  }
  if (expectedBinding.openerFrameDocId !== undefined && live.binding.openerFrameDocId !== expectedBinding.openerFrameDocId) {
    throw new LoginTargetMismatchError("target_changed", "原关联登录入口框架已刷新或导航，无法复用旧授权，已停止操作。");
  }

  if (allowForwardStep) return;

  if ((expectedBinding.frameId !== undefined && live.binding.frameId !== expectedBinding.frameId)
      || (expectedBinding.frameOrdinal !== undefined && live.binding.frameOrdinal !== expectedBinding.frameOrdinal)) {
    throw new LoginTargetMismatchError("target_changed", "原登录区域已重新创建或变更，无法复用旧授权，已停止操作。");
  }
  if (expectedBinding.pagePath !== undefined && live.binding.pagePath !== expectedBinding.pagePath) {
    throw new LoginTargetMismatchError("target_changed", "页面路径已发生变化，无法复用旧授权，已停止操作。");
  }
  if (expectedBinding.pageUrlHash !== undefined && live.binding.pageUrlHash !== expectedBinding.pageUrlHash) {
    throw new LoginTargetMismatchError("target_changed", "页面地址已发生变化，无法复用旧授权，请重新确认当前页面后再登录。");
  }
  if (expectedBinding.framePath !== undefined && live.binding.framePath !== expectedBinding.framePath) {
    throw new LoginTargetMismatchError("target_changed", "登录表单地址已发生变化，无法复用旧授权，已停止操作。");
  }
  if (expectedBinding.frameUrlHash !== undefined && live.binding.frameUrlHash !== expectedBinding.frameUrlHash) {
    throw new LoginTargetMismatchError("target_changed", "登录表单地址已发生变化，无法复用旧授权，已停止操作。");
  }
  if (expectedBinding.pageDocId !== undefined && live.binding.pageDocId !== expectedBinding.pageDocId) {
    throw new LoginTargetMismatchError("target_changed", "页面已刷新或切换到新文档，无法复用旧授权，请重新确认后再登录。");
  }
  if (expectedBinding.frameDocId !== undefined && live.binding.frameDocId !== expectedBinding.frameDocId) {
    throw new LoginTargetMismatchError("target_changed", "登录表单已刷新或更换文档，无法复用旧授权，请重新确认后再登录。");
  }
  if (expectedBinding.formSignature !== undefined && live.binding.formSignature !== expectedBinding.formSignature) {
    throw new LoginTargetMismatchError("target_changed", "页面登录表单已发生变化，无法复用旧授权，请重新确认后再登录。");
  }
  if (expectedBinding.pageAccountHash && live.binding.pageAccountHash !== expectedBinding.pageAccountHash) {
    throw new LoginTargetMismatchError("account_mismatch", "页面账号上下文已发生变化，无法复用旧授权，已停止操作。");
  }
}

/**
 * 纯代码采集当前页面的脱敏信号（不读密码/验证码输入值，只看可见提示、表单意图、状态文案与按钮类型）。
 * 轻量级单测 mock（无 frame.evaluate）返回 undefined，调用方据此保守降级。
 */
export async function inspectLoginPageSignals(
  page: Page,
  info: LoginPageInfoLike,
  secrets: string[] = [],
  expectedUsername?: string,
): Promise<LoginPageSignals | undefined> {
  const frame = strictFrameOf(page, info);
  if (!frame || typeof frame.evaluate !== "function") return undefined;
  let raw: {
    readyState: string;
    visibleTextLength: number;
    statusText: string;
    alertTexts: string[];
    formContextText: string;
    otpContextText: string;
    otpFieldMeta: string;
    bodySample: string;
    hasNewPassword: boolean;
    visiblePasswordCount: number;
    buttonTexts: string[];
    hasInteractiveControls: boolean;
  };
  try {
    raw = await frame.evaluate(pageFunction((arg: { usernameIndex?: number; passwordIndex?: number; otpIndex?: number }) => {
      const isVisible = (el: Element | null): boolean => {
        if (!el) return false;
        const style = window.getComputedStyle(el);
        return style.display !== "none" && style.visibility !== "hidden" && el.getClientRects().length > 0;
      };
      const inputs = Array.from(document.querySelectorAll("input")) as HTMLInputElement[];
      const visibleInputs = inputs.filter((input) => input.type !== "hidden" && !input.disabled && isVisible(input));
      const visiblePasswordCount = visibleInputs.filter((input) => input.type.toLowerCase() === "password").length;
      const hasNewPassword = visibleInputs.some((input) => input.autocomplete.toLowerCase() === "new-password");
      const targetEl = (arg.otpIndex !== undefined ? inputs[arg.otpIndex] : undefined)
        ?? (arg.passwordIndex !== undefined ? inputs[arg.passwordIndex] : undefined)
        ?? (arg.usernameIndex !== undefined ? inputs[arg.usernameIndex] : undefined);
      const otpEl = arg.otpIndex !== undefined ? inputs[arg.otpIndex] : undefined;
      const form = targetEl?.form ?? targetEl?.closest("form, [role=form], main, dialog") ?? null;
      const formContextText = ((form?.textContent ?? "").replace(/\s+/g, " ").trim()).slice(0, 600);
      const otpRoot = otpEl?.form ?? otpEl?.closest("form, [role=form], main, dialog") ?? document.body;
      const otpLabels = otpEl?.labels ? Array.from(otpEl.labels).map((l) => l.textContent ?? "").join(" ") : "";
      const otpContextText = `${otpLabels} ${(otpRoot?.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 500)}`.trim();
      const otpFieldMeta = otpEl
        ? `${otpEl.name} ${otpEl.id} ${otpEl.placeholder} ${otpEl.getAttribute("aria-label") ?? ""} ${otpEl.autocomplete}`
        : "";
      const alertNodes = Array.from(document.querySelectorAll('[role="alert"], [aria-live], .error, .bad, .alert, .invalid, .danger, .err, #error, #status, [data-error], [aria-invalid="true"]'));
      const alertTexts: string[] = [];
      for (const node of alertNodes) {
        if (!isVisible(node)) continue;
        const text = (node.textContent ?? "").replace(/\s+/g, " ").trim();
        if (text && text.length <= 240) alertTexts.push(text);
      }
      const statusNode = document.querySelector('#status, [role="status"], [aria-live="polite"], [aria-live="assertive"], .status');
      const statusText = statusNode && isVisible(statusNode)
        ? (statusNode.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 180)
        : "";
      const buttons = Array.from(document.querySelectorAll("button, input[type=submit], [role=button], a[href]")).filter(isVisible);
      const buttonTexts = buttons
        .map((el) => `${el.textContent ?? ""} ${(el as HTMLInputElement).value ?? ""} ${el.getAttribute("aria-label") ?? ""}`.replace(/\s+/g, " ").trim())
        .filter(Boolean)
        .slice(0, 30);
      const bodyText = (document.body?.innerText ?? "").replace(/\s+/g, " ").trim();
      return {
        readyState: document.readyState,
        visibleTextLength: bodyText.length,
        statusText,
        alertTexts: alertTexts.slice(0, 10),
        formContextText,
        otpContextText,
        otpFieldMeta,
        bodySample: bodyText.slice(0, 600),
        hasNewPassword,
        visiblePasswordCount,
        buttonTexts,
        hasInteractiveControls: visibleInputs.length > 0 || buttons.length > 0,
      };
    }), { usernameIndex: info.usernameIndex, passwordIndex: info.passwordIndex, otpIndex: info.otpIndex });
  } catch {
    return undefined;
  }

  const pageUrl = page.url();
  const isBlank = !pageUrl || pageUrl === "about:blank" || (raw.visibleTextLength === 0 && !raw.hasInteractiveControls);

  // 负证据优先从告警/状态元素提取，再检查短正文（只摘录命中的短句，不泄漏凭据）
  let negativeEvidence: string | undefined;
  for (const text of [raw.statusText, ...raw.alertTexts]) {
    if (text && NEGATIVE_EVIDENCE_RE.test(text)) {
      negativeEvidence = sanitizeText(text, secrets, 100);
      break;
    }
  }
  if (!negativeEvidence && raw.bodySample && BODY_NEGATIVE_EVIDENCE_RE.test(raw.bodySample)) {
    const firstSentence = raw.bodySample
      .split(/[。！？\n]/)
      .map((s) => s.trim())
      .find((s) => s && BODY_NEGATIVE_EVIDENCE_RE.test(s));
    negativeEvidence = sanitizeText(firstSentence ?? raw.bodySample, secrets, 100);
  }

  let challengeEvidence: string | undefined;
  if (raw.bodySample && HUMAN_CHALLENGE_RE.test(raw.bodySample)) {
    const match = raw.bodySample.match(HUMAN_CHALLENGE_RE);
    challengeEvidence = match ? sanitizeText(match[0], secrets, 60) : "需要本人验证";
  }

  const hasRegistrationForm = raw.hasNewPassword
    || raw.visiblePasswordCount >= 2
    || (REGISTER_FORM_INTENT_RE.test(raw.formContextText) && !/已有账号|sign\s*in|log\s*in|登录/i.test(raw.buttonTexts.join(" ")));

  const unsafeFormHit = UNSAFE_FORM_INTENT_RE.exec(raw.formContextText || raw.bodySample);
  const hasUnsafeIntent = Boolean(unsafeFormHit);
  const unsafeIntentLabel = unsafeFormHit ? sanitizeText(unsafeFormHit[0], secrets, 60) : undefined;

  const joinedButtons = raw.buttonTexts.join(" | ");
  const hasPasskeyLoginTrigger = PASSKEY_LOGIN_TRIGGER_RE.test(joinedButtons);
  const hasOauthLoginOnly = info.inputs.length === 0
    && (OAUTH_LOGIN_ONLY_RE.test(joinedButtons) || OAUTH_LOGIN_ONLY_RE.test(raw.bodySample))
    && LOGIN_PATH_HINT_RE.test(pageUrl);

  const otpSource = info.otpIndex !== undefined
    ? classifyOtpSource(raw.otpContextText, raw.otpFieldMeta)
    : "unknown";

  // Compare the visible signed-in identity locally. Never return another account's name.
  const identities = Array.from(raw.bodySample.matchAll(/(?:^|[\s，。！？,;!])(?:已登录(?:为)?|当前(?:登录)?(?:账号|账户|用户)|欢迎(?:回来)?|(?:signed|logged) in as|welcome(?: back)?)(?:\s*[，,：:]\s*|\s+)([^\s，。！？、,;!<>]+)/giu), m => m[1]!.replace(/\.$/, ""));
  const identity = expectedUsername && identities.length === 1
    ? identities[0] === expectedUsername ? "match" : "mismatch"
    : "unknown";
  // A greeting alone can appear on a public landing page. Look for distinct account data.
  const accountArea = /(?:退出登录|注销登录|sign\s*out|log\s*out)/i.test(joinedButtons);
  const personalSummary = /(?:私信|未读|待办|余额|unread|inbox|balance|notifications?)\s*[:：]?\s*(?:[¥$€£]\s*)?\d+/i.test(raw.bodySample);
  const hasAccountContent = personalSummary || (accountArea && raw.visibleTextLength > (identities[0]?.length ?? 0) + 16);

  const inputSig = info.inputs.map((i) => `${i.index}:${i.type}:${i.autocomplete}:${i.name}`).join(",");
  const fingerprint = `${pageUrl}|${info.frameUrl}|${inputSig}|${raw.statusText}|${negativeEvidence ?? ""}|${raw.visibleTextLength}`;

  return {
    url: pageUrl,
    frameUrl: info.frameUrl,
    readyState: raw.readyState,
    isBlank,
    visibleTextLength: raw.visibleTextLength,
    identity,
    hasAccountContent,
    statusText: sanitizeText(raw.statusText, secrets, 120),
    ...(negativeEvidence ? { negativeEvidence } : {}),
    ...(challengeEvidence ? { challengeEvidence } : {}),
    hasRegistrationForm,
    hasUnsafeIntent,
    ...(unsafeIntentLabel ? { unsafeIntentLabel } : {}),
    hasPasskeyLoginTrigger,
    hasOauthLoginOnly,
    otpSource,
    fingerprint,
  };
}

/** 在装载登录框的 frame 里用纯代码定位唯一且安全的提交按钮；识别到敏感/非登录动作时拒绝点击。 */
export async function findSafeSubmitButton(
  page: Page,
  info: LoginPageInfoLike,
  stepKind: LoginStepKind,
): Promise<SafeSubmitMatch> {
  const hasRealFrames = typeof page.mainFrame === "function" && typeof page.frames === "function";
  if (!hasRealFrames) return { status: "mock" };
  const frame = strictFrameOf(page, info);
  if (!frame) return { status: "not_found", reason: "原登录区域已消失" };
  if (typeof frame.evaluate !== "function") return { status: "mock" };

  type CandidateBtn = {
    domIndex: number;
    label: string;
    isSubmit: boolean;
    disabled: boolean;
    inSameForm: boolean;
  };
  let found: { buttons: CandidateBtn[]; hasForm: boolean };
  try {
    found = await frame.evaluate(pageFunction((arg: { usernameIndex?: number; passwordIndex?: number; otpIndex?: number }) => {
      const inputs = Array.from(document.querySelectorAll("input")) as HTMLInputElement[];
      const targetEl = (arg.otpIndex !== undefined ? inputs[arg.otpIndex] : undefined)
        ?? (arg.passwordIndex !== undefined ? inputs[arg.passwordIndex] : undefined)
        ?? (arg.usernameIndex !== undefined ? inputs[arg.usernameIndex] : undefined);
      const form = targetEl?.form ?? null;
      const allActionables = Array.from(document.querySelectorAll("button, input[type=submit], [role=button]"));
      const isVisible = (el: Element): boolean => {
        const style = window.getComputedStyle(el);
        return style.display !== "none" && style.visibility !== "hidden" && el.getClientRects().length > 0;
      };
      const results: CandidateBtn[] = [];
      for (let domIndex = 0; domIndex < allActionables.length; domIndex += 1) {
        const el = allActionables[domIndex]!;
        if (!isVisible(el)) continue;
        if (el.closest('header, nav, footer, [role="search"]')) continue;
        const inSameForm = Boolean(form && form.contains(el));
        if (form && !inSameForm) continue;
        if (!form && targetEl) {
          const following = Boolean(targetEl.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
          if (!following) continue;
        }
        const tag = el.tagName.toLowerCase();
        const typeAttr = (el.getAttribute("type") ?? "").toLowerCase();
        const isSubmit = tag === "input"
          ? (el as HTMLInputElement).type.toLowerCase() === "submit"
          : tag === "button" && (typeAttr === "submit" || (inSameForm && !typeAttr));
        const label = `${el.textContent ?? ""} ${(el as HTMLInputElement).value ?? ""} ${el.getAttribute("aria-label") ?? ""}`
          .replace(/\s+/g, " ")
          .trim();
        const disabled = (el as HTMLButtonElement).disabled === true || el.getAttribute("aria-disabled") === "true";
        results.push({ domIndex, label, isSubmit, disabled, inSameForm });
      }
      return { buttons: results, hasForm: Boolean(form) };
    }), { usernameIndex: info.usernameIndex, passwordIndex: info.passwordIndex, otpIndex: info.otpIndex });
  } catch {
    return { status: "not_found" };
  }

  // 优先检查显式 submit 按钮，再检查符合步骤文案的普通按钮
  const submitCandidates = found.buttons.filter((b) => b.isSubmit);
  const ordered = submitCandidates.length ? submitCandidates : found.buttons;
  let unsafeHit: CandidateBtn | undefined;
  let disabledHit: CandidateBtn | undefined;

  for (const btn of ordered) {
    const verdict = isSafeSubmitLabel(btn.label, stepKind, btn.isSubmit);
    if (verdict.unsafe) {
      if (!unsafeHit) unsafeHit = btn;
      continue;
    }
    if (!verdict.safe) continue;
    if (btn.disabled) {
      if (!disabledHit) disabledHit = btn;
      continue;
    }
    return { status: "found", index: btn.domIndex, label: btn.label };
  }

  if (disabledHit) return { status: "disabled", index: disabledHit.domIndex, label: disabledHit.label };
  if (unsafeHit) return { status: "unsafe", label: unsafeHit.label, reason: `按钮「${unsafeHit.label}」属于非登录或敏感操作` };
  return { status: "not_found" };
}

async function clickButtonAt(page: Page, info: Pick<LoginPageInfoLike, "frameUrl" | "frameOrdinal"> & { pageUrl?: string }, domIndex: number): Promise<void> {
  const frame = requireFrameOf(page, info);
  await frame.locator("button, input[type=submit], [role=button]").nth(domIndex).click({ timeout: 5_000 });
}

function attachHttpErrorWatcher(
  page: Page,
  hostFilter: (url: string) => boolean,
): { errors: HttpErrorRecord[]; reset: () => void; dispose: () => void } {
  const errors: HttpErrorRecord[] = [];
  if (typeof page.on !== "function") {
    return { errors, reset: () => { errors.length = 0; }, dispose: () => {} };
  }
  const onResponse = (response: Response) => {
    try {
      const status = response.status();
      if (status < 400) return;
      const req = response.request();
      const resourceType = req.resourceType();
      if (resourceType !== "document" && resourceType !== "fetch" && resourceType !== "xhr") return;
      const resUrl = response.url();
      if (/\/favicon\.ico(?:$|\?)/i.test(resUrl)) return;
      if (!hostFilter(resUrl)) return;
      errors.push({ status, url: resUrl.split("?")[0]!, method: req.method() });
    } catch {
      /* 忽略页面已关闭时的竞态 */
    }
  };
  page.on("response", onResponse);
  return {
    errors,
    reset: () => { errors.length = 0; },
    dispose: () => {
      if (typeof page.off === "function") page.off("response", onResponse);
    },
  };
}

/**
 * 点击提交后纯代码有界等待页面完成跳转或状态更新；用户接管时立刻中止。
 */
async function waitForStepTransition(
  page: Page,
  readPageInfo: (page: Page) => Promise<LoginPageInfoLike>,
  before: { url: string; frameUrl: string; fingerprint: string; statusText: string },
  httpErrors: HttpErrorRecord[],
  signal: AbortSignal,
  timeoutMs = STEP_WAIT_TIMEOUT_MS,
): Promise<{ info: LoginPageInfoLike; signals: LoginPageSignals | undefined; changed: boolean }> {
  const deadline = Date.now() + timeoutMs;
  let latestInfo = await readPageInfo(page);
  let latestSignals = await inspectLoginPageSignals(page, latestInfo);

  const checkChanged = (info: LoginPageInfoLike, signals: LoginPageSignals | undefined): boolean => {
    if (info.pageUrl !== before.url || info.frameUrl !== before.frameUrl) return true;
    if (signals && signals.fingerprint !== before.fingerprint) return true;
    if (signals && signals.statusText !== before.statusText) return true;
    if (httpErrors.length > 0) return true;
    return false;
  };

  while (Date.now() < deadline) {
    if (signal.aborted) break;
    await new Promise((resolve) => setTimeout(resolve, STEP_POLL_INTERVAL_MS));
    if (signal.aborted) break;
    try {
      latestInfo = await readPageInfo(page);
      latestSignals = await inspectLoginPageSignals(page, latestInfo);
    } catch {
      // 页面可能正在导航切换上下文，稍后再读一次
      continue;
    }
    if (checkChanged(latestInfo, latestSignals)) {
      // 给刚跳完或刚回包的页面一次短暂稳定窗（最多再等 ~180ms 确保加载完成、不被中间态骗过）
      const settleUntil = Math.min(deadline, Date.now() + 250);
      while (Date.now() < settleUntil && !signal.aborted) {
        if (latestSignals && latestSignals.readyState === "complete" && !latestSignals.isBlank) break;
        await new Promise((resolve) => setTimeout(resolve, 60));
        if (signal.aborted) break;
        try {
          latestInfo = await readPageInfo(page);
          latestSignals = await inspectLoginPageSignals(page, latestInfo);
        } catch {
          continue;
        }
      }
      return { info: latestInfo, signals: latestSignals, changed: true };
    }
  }
  return { info: latestInfo, signals: latestSignals, changed: checkChanged(latestInfo, latestSignals) };
}

/**
 * 纯代码综合评估提交/交还后的页面状态：
 * 任何可见负证据、HTTP 4xx/5xx、空白/加载中、仍停留在登录/验证码页、来源跑偏或无进展，绝不宣称成功。
 */
export function evaluatePostActionState(input: {
  afterInfo: LoginPageInfoLike;
  afterSignals?: LoginPageSignals;
  httpErrors: HttpErrorRecord[];
  expectedHost?: string;
  candidateUris?: CredentialUri[];
  changed: boolean;
  /** 跨源 iframe 提交时，提交后若表单消失，pageInfo 会退回主 frame，这里记住原登录 frame 是否仍在同页 */
  wasIframeLogin?: boolean;
  iframePostText?: { hasNegative?: string; hasInputs: boolean; isBlank: boolean; frameUrl?: string };
  /** 是否已经提交过密码或动态口令（用于区分登录后普通页面上的普通文本框，如设置项名称框） */
  submittedCredentials?: boolean;
  /** 发起登录时的页面 URL */
  loginPageUrl?: string;
}): { phase: LoginFlowPhase; reason: LoginFlowReason; siteError?: string } {
  const { afterInfo, afterSignals, httpErrors, expectedHost, changed, wasIframeLogin, iframePostText, submittedCredentials, loginPageUrl } = input;

  // 1. 可见负证据或 HTTP 4xx/5xx 拒绝：最高优先级，绝对不能报成功
  const negText = iframePostText?.hasNegative || afterSignals?.negativeEvidence;
  const authHttpErr = httpErrors.find((e) => e.status >= 400);
  if (negText || authHttpErr) {
    const siteError = negText || `HTTP ${authHttpErr!.status}`;
    return { phase: "failed", reason: "site_rejected", siteError };
  }

  // 2. 页面空白或仍在加载
  if ((wasIframeLogin && iframePostText?.isBlank) || afterSignals?.isBlank || !afterInfo.url || afterInfo.url === "about:blank") {
    return { phase: "needs_assistant", reason: "page_blank_or_loading" };
  }

  // 3. 明确的本人验证挑战（扫码、手机确认、人机验证、硬件钥匙）
  if (afterSignals?.challengeEvidence) {
    return { phase: "needs_user", reason: "still_needs_otp", siteError: afterSignals.challengeEvidence };
  }

  // 识别器有意不给短信、邮件或未知验证码设置可代填的 otpIndex。
  if (afterInfo.pageKind === "sms_code" || afterInfo.pageKind === "email_code") {
    return { phase: "needs_user", reason: "otp_source_not_totp", siteError: afterInfo.pageKind === "sms_code" ? "短信验证码" : "邮件验证码" };
  }
  if (afterInfo.pageKind === "unknown_code") return { phase: "needs_assistant", reason: "otp_source_not_totp" };
  if (afterInfo.pageKind === "qr" || afterInfo.pageKind === "device_confirm") return { phase: "needs_user", reason: "still_needs_otp" };
  if (afterInfo.pageKind === "blank" || afterInfo.pageKind === "loading") return { phase: "needs_assistant", reason: "page_blank_or_loading" };

  // 4. 仍有验证码框
  if (afterInfo.otpIndex !== undefined) {
    if (afterSignals && ["sms", "email", "coupon", "captcha"].includes(afterSignals.otpSource)) {
      return { phase: "needs_user", reason: "otp_source_not_totp" };
    }
    return { phase: "needs_verification", reason: "still_needs_otp" };
  }

  // 5. 仍有账号/密码框（或 iframe 内仍有表单）
  // 如果已经提交过密码/动态口令，且页面已跳转到非登录路径、页面上既没有密码框也没有验证码框，
  // 单个普通文本框（例如设置页“起个名字”/搜索框）不应误判为仍停留在登录页。
  const isPostLoginStrayTextField = Boolean(
    submittedCredentials
    && afterInfo.passwordIndex === undefined
    && afterInfo.otpIndex === undefined
    && afterInfo.usernameIndex !== undefined
    && !wasIframeLogin
    && (() => {
      const prev = loginPageUrl ? parseUrl(loginPageUrl) : undefined;
      const next = parseUrl(afterInfo.pageUrl);
      if (!next) return false;
      const pathChanged = !prev || prev.pathname !== next.pathname;
      const looksLikeLoginPath = /\/(login|signin|sign-in|log-in|auth|sso|oauth|verify|session)(?:\/|$)/i.test(next.pathname);
      return pathChanged && !looksLikeLoginPath;
    })(),
  );
  const stillHasLoginFields = afterInfo.passwordIndex !== undefined
    || (afterInfo.usernameIndex !== undefined && !isPostLoginStrayTextField)
    || Boolean(wasIframeLogin && iframePostText?.hasInputs);
  if (stillHasLoginFields) {
    if (!changed) return { phase: "needs_assistant", reason: "no_progress" };
    return { phase: "submitted", reason: "still_on_login_page" };
  }

  // 6. 无框但仍停留在纯通行密钥/第三方登录入口页
  if (afterSignals?.hasPasskeyLoginTrigger || afterSignals?.hasOauthLoginOnly) {
    return { phase: "needs_assistant", reason: "still_on_login_page" };
  }

  // A different origin or an unverified iframe cannot certify a session on the original site.
  const original = loginPageUrl && parseUrl(loginPageUrl);
  const current = parseUrl(afterInfo.pageUrl);
  if (!current || (original && original.origin !== current.origin) ||
      (!wasIframeLogin && expectedHost && current.hostname.toLowerCase() !== expectedHost.toLowerCase())) {
    return { phase: "needs_assistant", reason: "origin_changed" };
  }
  if (afterSignals?.identity === "mismatch") return { phase: "failed", reason: "account_mismatch", siteError: "网站当前账号与所选账号不一致" };
  if (!expectedHost || !changed || wasIframeLogin || !afterSignals?.hasAccountContent || afterSignals.identity !== "match" ||
      afterSignals.readyState !== "complete" || afterSignals.hasRegistrationForm || afterSignals.hasUnsafeIntent) {
    return { phase: "needs_assistant", reason: "identity_unconfirmed" };
  }
  return { phase: "completed", reason: "ok" };
}

function stepLabel(step: string): string {
  if (step === "username") return "用户名";
  if (step === "password") return "密码";
  if (step === "totp") return "两步验证码";
  if (step === "password_totp") return "账号、密码和两步验证码";
  return step;
}

function otpSourceLabel(source: OtpSourceHint): string {
  if (source === "sms") return "短信验证码";
  if (source === "email") return "邮箱验证码";
  if (source === "coupon") return "优惠码/兑换码";
  if (source === "captcha") return "图形/人机验证码";
  return "两步验证码";
}

function summarizeSteps(steps: string[]): string {
  return steps.map(stepLabel).join(" → ");
}

/**
 * 纯代码登录推进主入口（由 login.ts 的 fillLoginPage 调用）：
 * - 在明确授权范围内连续推进 用户名 → 密码 → 验证器动态口令；
 * - 每步前后复核屏幕归属、接管状态、网址匹配、表单与按钮安全性；
 * - 遇到负证据、未授权步骤、短信/邮件码、敏感按钮、来源变更、无进展或用户接管时立刻停止并返回脱敏进度；
 * - 绝不调用任何模型，绝不泄露密码或验证码。
 */
export async function runLoginProgression(params: {
  runtime: HobRuntime;
  assistantId: string;
  screenId: string;
  ownerJobId?: string;
  approvalId?: string;
  assertScreenUnchanged?: () => void;
  candidate: Pick<FillLoginCandidate, "provider" | "id" | "providerName" | "uris"> & { hasTotp?: boolean; username?: string };
  host: string;
  expectedUrl?: string;
  /** 审批出卡或已有授权检查起点采集的脱敏目标上下文，用于授权等待后与取凭据等待后一致性校验。 */
  targetBinding?: LoginTargetBinding;
  /** 本次批准/预期的目标账号（用于前后页面与凭据库返回账号一致性核对）。 */
  expectedUsername?: string;
  authorization: LoginExecutionAuthorization;
  credentials: () => Promise<LoginFlowCredentials>;
  readPageInfo: (page: Page) => Promise<LoginPageInfoLike>;
  fillInputAt: (page: Page, info: Pick<LoginPageInfoLike, "frameUrl" | "frameOrdinal"> & { pageUrl?: string }, index: number, value: string) => Promise<void>;
  verifyLoginFill: (
    page: Page,
    info: Pick<LoginPageInfoLike, "frameUrl" | "frameOrdinal"> & { pageUrl?: string },
    fields: Pick<LoginPageInfoLike, "usernameIndex" | "passwordIndex">,
    expectedUsername: string,
    expectedPasswordLength: number,
  ) => Promise<string | undefined>;
  markRecent: (runtime: HobRuntime, screenId: string, candidate: Pick<FillLoginCandidate, "provider" | "id">, scope: string, username: string) => void;
  hideSecrets: (error: unknown, secrets: string[]) => string;
}): Promise<LoginFlowRunResult> {
  const {
    runtime,
    assistantId,
    screenId,
    ownerJobId,
    approvalId,
    assertScreenUnchanged,
    candidate,
    host,
    expectedUrl,
    targetBinding,
    expectedUsername: expectedUsernameParam,
    authorization,
    credentials,
    readPageInfo,
    fillInputAt,
    verifyLoginFill,
    markRecent,
    hideSecrets,
  } = params;
  const approvedUsername = expectedUsernameParam ?? candidate.username;
  const sameHostOrigins = [
    expectedUrl,
    host,
    targetBinding?.pageOrigin,
    targetBinding?.frameOrigin,
  ].filter((item): item is string => Boolean(item));

  const active = registerActiveLoginFlow(runtime, {
    screenId,
    ...(approvalId ? { approvalId } : {}),
    ...(ownerJobId ? { jobId: ownerJobId } : {}),
  });
  const session = new DesktopToolSession(
    runtime,
    assistantId,
    false,
    undefined,
    false,
    undefined,
    undefined,
    ownerJobId ? { screenId, ownerJobId } : { screenId },
  );

  let password = "";
  let code = "";
  let fetchedSecret: LoginFlowCredentials | undefined;
  let lastScope = host;
  let lastHost = host;
  let lastUsername = "";
  let lastKind: "filled" | "username" | "totp" = "filled";
  const completedSteps: string[] = [];
  const attemptedStepKeys = new Set<string>();
  const maxSteps = Math.max(1, Math.min(authorization.maxSteps ?? DEFAULT_MAX_STEPS, 5));

  const assertCanContinue = () => {
    if (active.controller.signal.aborted) {
      const reason = active.controller.signal.reason;
      if (reason instanceof LoginFlowAbortError) throw reason;
      throw new LoginFlowAbortError("user_takeover", "自动登录已中止。");
    }
    if (runtime.desktopControl.state("", screenId).taken) {
      throw new LoginFlowAbortError("user_takeover", "用户正在接管云桌面，已暂停自动登录操作。");
    }
    assertScreenUnchanged?.();
  };

  try {
    return await session.withCurrentPage(async (page) => {
      assertCanContinue();
      const httpWatcher = attachHttpErrorWatcher(page, (resUrl) => {
        const parsed = parseUrl(resUrl);
        if (!parsed) return false;
        return Boolean(matchCandidateUris(candidate.uris, resUrl)) || sameSiteLoose(parsed.hostname, host);
      });
      try {
        const expectedParsed = parseUrl(expectedUrl ?? host);
        const expectedHost = expectedParsed ? expectedParsed.hostname.toLowerCase().replace(/\.$/, "") : host.toLowerCase().replace(/\.$/, "");
        const expectedPort = expectedUrl && expectedParsed ? portOfUrl(expectedParsed) : (expectedParsed?.port || undefined);

        let beforeSignals: LoginPageSignals | undefined;
        let lastChanged = false;
        let wasIframeLogin = false;
        let submittedFrameUrl: string | undefined;
        let submittedFrameOrigin: string | undefined;
        let initialLoginHost = host;
        let initialPageUrl: string | undefined;
        let initialPageOrigin: string | undefined;
        let initialFrameOrigin: string | undefined;
        let initialInSubframe: boolean | undefined;
        let initialOpenerBinding: OpenerBindingFields | undefined = extractOpenerBinding(targetBinding);
        let boundTargetId: string | undefined = targetBinding?.targetId;

        const probeIframePostState = async (): Promise<{ hasNegative?: string; hasInputs: boolean; isBlank: boolean; frameUrl?: string } | undefined> => {
          if (!wasIframeLogin || !submittedFrameUrl) return undefined;
          // 只按原登录 iframe 的 URL 或同 origin 探测，绝不回落到其它无关子 frame 或主页
          const targetFrame = orderedFrames(page).find((f) => {
            if (f === page.mainFrame()) return false;
            const fUrl = f.url();
            if (!fUrl || fUrl === "about:blank") return false;
            if (fUrl === submittedFrameUrl) return true;
            const fOrigin = originAndPathOf(fUrl).origin;
            return Boolean(submittedFrameOrigin && fOrigin && fOrigin === submittedFrameOrigin);
          });
          if (!targetFrame || typeof targetFrame.evaluate !== "function") return undefined;
          try {
            const frameProbe = await targetFrame.evaluate(pageFunction(() => {
              const inputs = Array.from(document.querySelectorAll("input")).filter((el) => {
                const i = el as HTMLInputElement;
                const style = window.getComputedStyle(i);
                return i.type !== "hidden" && !i.disabled && style.display !== "none" && style.visibility !== "hidden" && i.getClientRects().length > 0;
              });
              const body = (document.body?.innerText ?? "").replace(/\s+/g, " ").trim();
              return { hasInputs: inputs.length > 0, body: body.slice(0, 300), isBlank: body.length === 0 && inputs.length === 0 };
            }));
            return {
              hasInputs: frameProbe.hasInputs,
              isBlank: frameProbe.isBlank,
              frameUrl: targetFrame.url(),
              ...(BODY_NEGATIVE_EVIDENCE_RE.test(frameProbe.body) ? { hasNegative: sanitizeText(frameProbe.body, [password, code], 100) } : {}),
            };
          } catch {
            return undefined;
          }
        };

        for (let stepIndex = 0; stepIndex < maxSteps; stepIndex += 1) {
          assertCanContinue();
          const currentInSubframe = initialInSubframe ?? targetBinding?.inSubframe;
          await assertBoundPageExclusive(page, {
            targetId: boundTargetId,
            site: expectedUrl ?? host,
            sameHostOrigins,
            ...(currentInSubframe !== undefined ? { inSubframe: currentInSubframe } : {}),
          });
          const current = await readPageInfo(page);
          const currentSite = displayHostOf(current.url) ?? current.host;
          lastHost = currentSite;
          const matched = matchCandidateUris(candidate.uris, current.url);
          let stepBeforeSecretBinding: LoginTargetBinding | undefined;

          if (stepIndex === 0) {
            const samePage = current.host === expectedHost && (expectedPort === undefined || current.port === expectedPort);
            if (!samePage || !matched) {
              throw new Error(`当前页面是 ${currentSite}，和保存的网址对不上，可能是仿冒的页面。`);
            }
            const liveStep0 = await captureTargetBinding(page, current, {
              ...(targetBinding?.expectedKind ? { expectedKind: targetBinding.expectedKind } : {}),
              ...(targetBinding?.inSubframe !== undefined ? { expectSubframe: targetBinding.inSubframe } : {}),
            });
            verifyTargetConsistency({
              expectedBinding: targetBinding,
              live: liveStep0,
              expectedUsername: approvedUsername,
              allowForwardStep: false,
            });
            stepBeforeSecretBinding = { ...(targetBinding ?? {}), ...liveStep0.binding };
            boundTargetId = stepBeforeSecretBinding.targetId ?? boundTargetId;
            initialLoginHost = currentSite;
            initialPageUrl = current.pageUrl;
            initialPageOrigin = liveStep0.binding.pageOrigin ?? originAndPathOf(current.pageUrl).origin;
            initialFrameOrigin = liveStep0.binding.frameOrigin ?? originAndPathOf(current.frameUrl || current.url).origin;
            initialInSubframe = liveStep0.binding.inSubframe;
            initialOpenerBinding = extractOpenerBinding(stepBeforeSecretBinding);
            lastScope = matched.scope;
          } else {
            // 后续步骤：先用纯代码检查当前页面（负证据、空白、来源变更、是否已离开登录页）
            const signals = await inspectLoginPageSignals(page, current, [password, code], lastUsername);
            const iframePostText = await probeIframePostState();
            const reportHost = wasIframeLogin ? initialLoginHost : currentSite;

            const submittedPassword = completedSteps.includes("password") || completedSteps.includes("password_totp");
            const submittedTotp = completedSteps.includes("totp") || completedSteps.includes("password_totp");
            // 只允许合法的正向推进：
            // - 提交用户名后：可推进密码、密码+动态口令或动态口令（不重复填纯用户名页）；
            // - 提交密码后：仅当页面出现验证码框且未有密码框时，才进入动态口令步骤；
            // - 已提交动态口令后：不再继续填写，直接进入结果回查。
            const canAdvanceNextStep = !submittedTotp && (
              submittedPassword
                ? (current.otpIndex !== undefined && current.passwordIndex === undefined)
                : (current.passwordIndex !== undefined || current.otpIndex !== undefined)
            );
            if (!canAdvanceNextStep) {
              const verdict = evaluatePostActionState({
                afterInfo: current,
                afterSignals: signals,
                httpErrors: httpWatcher.errors,
                expectedHost,
                candidateUris: candidate.uris,
                changed: lastChanged,
                wasIframeLogin,
                iframePostText,
                submittedCredentials: submittedPassword || submittedTotp,
                loginPageUrl: initialPageUrl,
              });
              const flow: LoginFlowState = {
                phase: verdict.phase,
                reason: verdict.reason,
                host: reportHost,
                pageUrl: reportUrl(current.pageUrl),
                ...(lastUsername ? { username: lastUsername } : {}),
                steps: [...completedSteps],
                ...(verdict.siteError ? { siteError: verdict.siteError } : {}),
                updatedAt: nowIso(),
              };
              return {
                kind: lastKind,
                host: reportHost,
                scope: lastScope,
                username: lastUsername,
                text: formatPostCheckText(flow, reportHost, lastUsername),
                flow,
                steps: [...completedSteps],
              };
            }

            // 仍有表单字段，先看是否已经有负证据/HTTP 错（不能在出错页面上继续盲填或重试）
            const authHttpErr = httpWatcher.errors.find((e) => e.status >= 400);
            if (signals?.negativeEvidence || authHttpErr) {
              const siteError = signals?.negativeEvidence || `HTTP ${authHttpErr!.status}`;
              const flow: LoginFlowState = {
                phase: "failed",
                reason: "site_rejected",
                host: currentSite,
                pageUrl: reportUrl(current.pageUrl),
                ...(lastUsername ? { username: lastUsername } : {}),
                steps: [...completedSteps],
                siteError,
                updatedAt: nowIso(),
              };
              return {
                kind: lastKind,
                host: currentSite,
                scope: lastScope,
                username: lastUsername,
                text: formatPostCheckText(flow, currentSite, lastUsername),
                flow,
                steps: [...completedSteps],
              };
            }

            // 后续步骤必须同时满足 URI 匹配 AND 严格同 origin + 同子框结构（不能仅靠 base-domain matched 跨子域填密）
            const curPageOrigin = originAndPathOf(current.pageUrl).origin;
            const curFrameOrigin = originAndPathOf(current.frameUrl || current.url).origin;
            const curInSubframe = Boolean(current.frameUrl && current.pageUrl && current.frameUrl !== current.pageUrl);
            const originDrifted = !matched
              || Boolean(initialFrameOrigin && curFrameOrigin && curFrameOrigin !== initialFrameOrigin)
              || Boolean(initialPageOrigin && curPageOrigin && curPageOrigin !== initialPageOrigin)
              || Boolean(initialInSubframe !== undefined && curInSubframe !== initialInSubframe);
            if (originDrifted) {
              const flow: LoginFlowState = {
                phase: "needs_assistant",
                reason: "origin_changed",
                host: currentSite,
                pageUrl: reportUrl(current.pageUrl),
                ...(lastUsername ? { username: lastUsername } : {}),
                steps: [...completedSteps],
                updatedAt: nowIso(),
              };
              return {
                kind: lastKind,
                host: currentSite,
                scope: lastScope,
                username: lastUsername,
                text: `已提交 ${summarizeSteps(completedSteps)}，但页面跳转到 ${currentSite}（${reportUrl(current.url)}），与原登录来源不一致，已停止自动填写。请先检查当前页面或关联窗口后再决定下一步。`,
                flow,
                steps: [...completedSteps],
              };
            }

            // 后续步骤目标与账号一致性复核（不泄露页面上另一个账号名）
            const liveFollow = await captureTargetBinding(page, current, {
              ...(initialInSubframe !== undefined ? { expectSubframe: initialInSubframe } : {}),
            });
            try {
              verifyTargetConsistency({
                expectedBinding: {
                  ...(boundTargetId ? { targetId: boundTargetId } : {}),
                  ...(initialPageOrigin ? { pageOrigin: initialPageOrigin } : {}),
                  ...(initialFrameOrigin ? { frameOrigin: initialFrameOrigin } : {}),
                  ...(initialInSubframe !== undefined ? { inSubframe: initialInSubframe } : {}),
                  ...(initialOpenerBinding ?? {}),
                },
                live: liveFollow,
                expectedUsername: lastUsername || approvedUsername,
                allowForwardStep: true,
              });
            } catch (err) {
              if (err instanceof LoginTargetMismatchError) {
                const phase: LoginFlowPhase = err.reason === "origin_changed" ? "needs_assistant" : "failed";
                const flow: LoginFlowState = {
                  phase,
                  reason: err.reason,
                  host: currentSite,
                  pageUrl: reportUrl(current.pageUrl),
                  ...(lastUsername ? { username: lastUsername } : {}),
                  steps: [...completedSteps],
                  siteError: err.message,
                  updatedAt: nowIso(),
                };
                return {
                  kind: lastKind,
                  host: currentSite,
                  scope: lastScope,
                  username: lastUsername,
                  text: `已提交 ${summarizeSteps(completedSteps)}，但在后续步骤核对未通过（${err.message}），已停止自动推进。请先检查当前页面（${reportUrl(current.pageUrl)}）。`,
                  flow,
                  steps: [...completedSteps],
                };
              }
              throw err;
            }
            stepBeforeSecretBinding = { ...(initialOpenerBinding ?? {}), ...liveFollow.binding };
            lastScope = matched.scope;
          }

          const hasUsername = current.usernameIndex !== undefined;
          const hasPassword = current.passwordIndex !== undefined;
          const hasOtp = current.otpIndex !== undefined;

          if ((hasUsername || hasPassword) && authorization.allowPassword === false) {
            throw new Error("当前批准只允许验证器动态口令，请重新核对账号和密码授权。");
          }
          if (!hasUsername && !hasPassword && !hasOtp) {
            throw new Error(`当前页面（${reportUrl(current.url)}）上没有找到登录框。先打开登录表单再调 login。`);
          }

          const stepKind: LoginStepKind = hasOtp && hasPassword
            ? "password_totp"
            : hasOtp
              ? "totp"
              : hasPassword
                ? "password"
                : "username";

          // 防止在同一页重复提交同一步骤
          const stepKey = `${stepKind}:${current.frameUrl}:${current.usernameIndex ?? "-"}:${current.passwordIndex ?? "-"}:${current.otpIndex ?? "-"}`;
          const signals = await inspectLoginPageSignals(page, current, [password, code], lastUsername);

          if (attemptedStepKeys.has(stepKey)) {
            const verdict = evaluatePostActionState({
              afterInfo: current,
              afterSignals: signals,
              httpErrors: httpWatcher.errors,
              expectedHost,
              candidateUris: candidate.uris,
              changed: lastChanged,
              wasIframeLogin,
            });
            const reason: LoginFlowReason = verdict.phase === "failed"
              ? "site_rejected"
              : lastChanged
                ? "still_on_login_page"
                : "no_progress";
            const phase: LoginFlowPhase = verdict.phase === "failed"
              ? "failed"
              : lastChanged
                ? "submitted"
                : "needs_assistant";
            const flow: LoginFlowState = {
              phase,
              reason,
              host: currentSite,
              pageUrl: reportUrl(current.pageUrl),
              ...(lastUsername ? { username: lastUsername } : {}),
              steps: [...completedSteps],
              ...(verdict.siteError ? { siteError: verdict.siteError } : {}),
              updatedAt: nowIso(),
            };
            return {
              kind: lastKind,
              host: currentSite,
              scope: lastScope,
              username: lastUsername,
              text: formatPostCheckText(flow, currentSite, lastUsername),
              flow,
              steps: [...completedSteps],
            };
          }

          // 表单安全护栏：不把注册页、第三方授权页、付款页当作登录自动推进
          if (signals && (signals.hasUnsafeIntent || signals.hasRegistrationForm)) {
            const label = signals.hasRegistrationForm ? "注册或设置新密码表单" : (signals.unsafeIntentLabel ?? "非登录敏感操作");
            const flow: LoginFlowState = {
              phase: "needs_assistant",
              reason: "unsafe_action",
              host: currentSite,
              pageUrl: reportUrl(current.pageUrl),
              ...(lastUsername ? { username: lastUsername } : {}),
              steps: [...completedSteps],
              siteError: label,
              updatedAt: nowIso(),
            };
            return {
              kind: lastKind,
              host: currentSite,
              scope: lastScope,
              username: lastUsername,
              text: completedSteps.length
                ? `已完成 ${summarizeSteps(completedSteps)}，但当前页面（${reportUrl(current.url)}）显示为「${label}」，超出登录自动推进范围，未自动提交。请先检查页面确认后再决定下一步。`
                : `当前页面（${reportUrl(current.url)}）疑似「${label}」，超出普通登录自动推进范围，未自动填写或提交。请先检查页面确认后再继续。`,
              flow,
              steps: [...completedSteps],
            };
          }

          // 验证码步骤的来源与授权守卫
          if (hasOtp) {
            if (signals && ["sms", "email", "coupon", "captcha"].includes(signals.otpSource)) {
              const sourceName = otpSourceLabel(signals.otpSource);
              const flow: LoginFlowState = {
                phase: signals.otpSource === "coupon" ? "needs_assistant" : "needs_user",
                reason: "otp_source_not_totp",
                host: currentSite,
                pageUrl: reportUrl(current.pageUrl),
                ...(lastUsername ? { username: lastUsername } : {}),
                steps: [...completedSteps],
                siteError: sourceName,
                updatedAt: nowIso(),
              };
              return {
                kind: lastKind,
                host: currentSite,
                scope: lastScope,
                username: lastUsername,
                text: completedSteps.length
                  ? `已在 ${currentSite} 提交 ${summarizeSteps(completedSteps)}，但当前页面（${reportUrl(current.url)}）要求填写${sourceName}（不是验证器动态口令），Hob 没有代填。请先检查页面并由用户完成对应验证，或在必要时调用 login(self: true)。`
                  : `当前页面（${reportUrl(current.url)}）的输入框是${sourceName}，不是验证器动态口令，Hob 没有代填。请先检查页面确认后再处理。`,
                flow,
                steps: [...completedSteps],
              };
            }
            if (hasOtp) {
              const pluginAllowsTotp = Boolean(runtime.plugins.fillsTotp?.(candidate.provider));
              if (!pluginAllowsTotp || !authorization.allowTotp) {
                const flow: LoginFlowState = {
                  phase: "needs_user",
                  reason: "totp_not_allowed",
                  host: currentSite,
                  pageUrl: reportUrl(current.pageUrl),
                  ...(lastUsername ? { username: lastUsername } : {}),
                  steps: [...completedSteps],
                  updatedAt: nowIso(),
                };
                const why = !pluginAllowsTotp
                  ? `${candidate.providerName} 未开启「代填两步验证码」（可在「插件 → ${candidate.providerName}」打开）`
                  : "本次批准范围未涵盖两步验证码自动填写";
                return {
                  kind: lastKind,
                  host: currentSite,
                  scope: lastScope,
                  username: lastUsername,
                  text: `已在 ${currentSite} 提交 ${summarizeSteps(completedSteps)}，当前页面（${reportUrl(current.url)}）要求输入两步验证码，但${why}，Hob 已停止自动推进。请先检查页面，如需继续验证可重新调用 login。`,
                  flow,
                  steps: [...completedSteps],
                };
              }
            }
          }

          // 通过所有安全校验后，才首次取凭据（密码与密钥只在内存经过）
          if (!fetchedSecret) {
            fetchedSecret = await credentials();
            assertCanContinue();
            assertCredentialAccountMatches(approvedUsername, fetchedSecret.username);
          }
          const username = fetchedSecret.username;
          password = fetchedSecret.password;
          lastUsername = username;

          // 取凭据等待后（TOCTOU 防护）与填表前复核：目标页签、文档、原 frame、表单与账号必须仍与核对时一致，绝不回落其它 frame
          if (stepBeforeSecretBinding) {
            await assertBoundPageExclusive(page, {
              targetId: boundTargetId,
              site: expectedUrl ?? host,
              sameHostOrigins,
              ...(stepBeforeSecretBinding.inSubframe !== undefined ? { inSubframe: stepBeforeSecretBinding.inSubframe } : {}),
            });
            const rechecked = await readPageInfo(page);
            const liveAfterSecret = await captureTargetBinding(page, rechecked, {
              ...(stepBeforeSecretBinding?.inSubframe !== undefined ? { expectSubframe: stepBeforeSecretBinding.inSubframe } : {}),
            });
            verifyTargetConsistency({
              expectedBinding: stepBeforeSecretBinding,
              live: liveAfterSecret,
              expectedUsername: username,
              allowForwardStep: false,
            });
            const slotsChanged = rechecked.frameUrl !== current.frameUrl
              || rechecked.frameOrdinal !== current.frameOrdinal
              || rechecked.usernameIndex !== current.usernameIndex
              || rechecked.passwordIndex !== current.passwordIndex
              || rechecked.otpIndex !== current.otpIndex;
            if (slotsChanged) {
              throw new LoginTargetMismatchError("target_changed", "取凭据期间页面表单已发生变化，已停止填写。");
            }
          }

          if (hasPassword && !password) {
            if (stepIndex === 0) throw new Error("密码管理器没有存密码。");
            const flow: LoginFlowState = {
              phase: "needs_user",
              reason: "still_on_login_page",
              host: currentSite,
              pageUrl: reportUrl(current.pageUrl),
              username,
              steps: [...completedSteps],
              updatedAt: nowIso(),
            };
            return {
              kind: lastKind,
              host: currentSite,
              scope: lastScope,
              username,
              text: `已在 ${currentSite} 提交 ${summarizeSteps(completedSteps)}，下一步需要密码，但密码管理器里的这条登录没有存密码。请检查页面或请用户手动完成。`,
              flow,
              steps: [...completedSteps],
            };
          }
          if (hasOtp && !fetchedSecret.totp) {
            if (stepIndex === 0) throw new Error("密码管理器没有存两步验证密钥。");
            const flow: LoginFlowState = {
              phase: "needs_user",
              reason: "totp_missing_secret",
              host: currentSite,
              pageUrl: reportUrl(current.pageUrl),
              username,
              steps: [...completedSteps],
              updatedAt: nowIso(),
            };
            return {
              kind: lastKind,
              host: currentSite,
              scope: lastScope,
              username,
              text: `已在 ${currentSite} 提交 ${summarizeSteps(completedSteps)}，当前页面（${reportUrl(current.url)}）要求输入两步验证码，但 ${candidate.providerName} 里的这条登录没有存两步验证密钥，Hob 已停止自动推进。请检查页面或请用户完成验证。`,
              flow,
              steps: [...completedSteps],
            };
          }

          // 用户可能在异步核对期间接管桌面。
          assertCanContinue();
          if (hasUsername) await fillInputAt(page, current, current.usernameIndex!, username);
          if (hasPassword) {
            assertCanContinue();
            await fillInputAt(page, current, current.passwordIndex!, password);
            rememberFilledSecret(runtime, screenId, password);
          }
          if (hasOtp) {
            code = (await totpCode(fetchedSecret.totp!)).code;
            assertCanContinue();
            rememberFilledSecret(runtime, screenId, code);
            await fillInputAt(page, current, current.otpIndex!, code);
          }

          // 读回校验填表结果（不把密码/验证码带出浏览器）
          if (hasUsername || hasPassword) {
            const problem = await verifyLoginFill(
              page,
              current,
              {
                ...(hasUsername ? { usernameIndex: current.usernameIndex } : {}),
                ...(hasPassword ? { passwordIndex: current.passwordIndex } : {}),
              },
              username,
              hasPassword ? password.length : 0,
            );
            if (problem) {
              if (stepIndex === 0) throw new Error(problem);
              const flow: LoginFlowState = {
                phase: "failed",
                reason: "submit_disabled",
                host: currentSite,
                pageUrl: reportUrl(current.pageUrl),
                username,
                steps: [...completedSteps],
                siteError: problem,
                updatedAt: nowIso(),
              };
              return {
                kind: lastKind,
                host: currentSite,
                scope: lastScope,
                username,
                text: `已完成 ${summarizeSteps(completedSteps)}，但在后续步骤未能顺利填写或提交：${problem}。请检查当前页面（${reportUrl(current.url)}）。`,
                flow,
                steps: [...completedSteps],
              };
            }
          }

          // 仅用户名步记下短时复用，便于助手接续或同屏重调
          if (stepKind === "username") {
            markRecent(runtime, screenId, candidate, lastScope, username);
            lastKind = "username";
          } else if (stepKind === "totp" || stepKind === "password_totp") {
            lastKind = "totp";
          } else {
            lastKind = "filled";
          }

          if (current.frameUrl !== current.pageUrl) {
            wasIframeLogin = true;
            submittedFrameUrl = current.frameUrl;
            submittedFrameOrigin = originAndPathOf(current.frameUrl).origin;
          }

          // 若本次授权仅限填表（如旧版仅填表审批卡），绝不静默自动点击提交
          if (!authorization.autoSubmit) {
            const flow: LoginFlowState = {
              phase: "approved",
              reason: "filled_only",
              host: currentSite,
              pageUrl: reportUrl(current.pageUrl),
              username,
              steps: [stepKind],
              updatedAt: nowIso(),
            };
            return {
              kind: lastKind,
              host: currentSite,
              scope: lastScope,
              username,
              text: fillOnlyText(lastKind, currentSite, username, hasPassword),
              flow,
              steps: [stepKind],
            };
          }

          // 寻找唯一且安全的提交按钮
          const submitMatch = await findSafeSubmitButton(page, current, stepKind);
          if (submitMatch.status === "mock") {
            // 轻量单测假页（无真实 DOM 按钮）：保守退回仅填表返回，保持单测兼容
            const flow: LoginFlowState = {
              phase: "approved",
              reason: "filled_only",
              host: currentSite,
              pageUrl: reportUrl(current.pageUrl),
              username,
              steps: [stepKind],
              updatedAt: nowIso(),
            };
            return {
              kind: lastKind,
              host: currentSite,
              scope: lastScope,
              username,
              text: fillOnlyText(lastKind, currentSite, username, hasPassword),
              flow,
              steps: [stepKind],
            };
          }
          if (submitMatch.status === "unsafe") {
            const flow: LoginFlowState = {
              phase: "needs_assistant",
              reason: "unsafe_action",
              host: currentSite,
              pageUrl: reportUrl(current.pageUrl),
              username,
              steps: [...completedSteps, stepKind],
              ...(submitMatch.reason ? { siteError: submitMatch.reason } : {}),
              updatedAt: nowIso(),
            };
            return {
              kind: lastKind,
              host: currentSite,
              scope: lastScope,
              username,
              text: `已在 ${currentSite} 填好${stepLabel(stepKind)}，但未自动点击提交：${submitMatch.reason ?? "页面按钮超出普通登录范围"}。请先检查页面确认后再决定下一步。`,
              flow,
              steps: [...completedSteps, stepKind],
            };
          }
          if (submitMatch.status === "disabled") {
            const problem = stepKind === "username"
              ? "用户名框已填入，但下一步按钮仍不可点"
              : "账号和密码框已有值，但登录按钮仍不可点";
            if (stepIndex === 0) throw new Error(problem);
            const flow: LoginFlowState = {
              phase: "failed",
              reason: "submit_disabled",
              host: currentSite,
              pageUrl: reportUrl(current.pageUrl),
              username,
              steps: [...completedSteps],
              siteError: problem,
              updatedAt: nowIso(),
            };
            return {
              kind: lastKind,
              host: currentSite,
              scope: lastScope,
              username,
              text: `已完成 ${summarizeSteps(completedSteps)}，但当前步骤的提交按钮仍不可点（${problem}）。请检查当前页面（${reportUrl(current.url)}）。`,
              flow,
              steps: [...completedSteps],
            };
          }
          if (submitMatch.status === "not_found" || submitMatch.index === undefined) {
            const flow: LoginFlowState = {
              phase: "needs_assistant",
              reason: "submit_not_found",
              host: currentSite,
              pageUrl: reportUrl(current.pageUrl),
              username,
              steps: [...completedSteps, stepKind],
              updatedAt: nowIso(),
            };
            return {
              kind: lastKind,
              host: currentSite,
              scope: lastScope,
              username,
              text: `已在 ${currentSite} 填好${stepLabel(stepKind)}，但页面上没有找到明确可安全点击的提交按钮，未自动点击。请先检查页面按钮、折叠入口或弹窗后再继续。`,
              flow,
              steps: [...completedSteps, stepKind],
            };
          }

          // 点击安全的提交按钮并等待页面响应/跳转
          assertCanContinue();
          attemptedStepKeys.add(stepKey);
          completedSteps.push(stepKind);
          beforeSignals = signals;
          httpWatcher.reset();

          await clickButtonAt(page, current, submitMatch.index);

          const transition = await waitForStepTransition(
            page,
            readPageInfo,
            {
              url: current.pageUrl,
              frameUrl: current.frameUrl,
              fingerprint: beforeSignals?.fingerprint ?? "",
              statusText: beforeSignals?.statusText ?? "",
            },
            httpWatcher.errors,
            active.controller.signal,
          );
          lastChanged = transition.changed;
          assertCanContinue();

          // 如果已经没有剩余步骤预算，在循环外做最终回查
          if (stepIndex + 1 >= maxSteps) {
            const finalInfo = transition.info;
            const finalSignals = await inspectLoginPageSignals(page, finalInfo, [password, code], lastUsername);
            const finalSite = wasIframeLogin ? initialLoginHost : (displayHostOf(finalInfo.url) ?? finalInfo.host);
            const iframePostText = await probeIframePostState();
            const submittedCredentials = completedSteps.includes("password") || completedSteps.includes("password_totp") || completedSteps.includes("totp");
            const verdict = evaluatePostActionState({
              afterInfo: finalInfo,
              afterSignals: finalSignals,
              httpErrors: httpWatcher.errors,
              expectedHost,
              candidateUris: candidate.uris,
              changed: lastChanged,
              wasIframeLogin,
              iframePostText,
              submittedCredentials,
              loginPageUrl: initialPageUrl,
            });
            const flow: LoginFlowState = {
              phase: verdict.phase,
              reason: verdict.reason,
              host: finalSite,
              pageUrl: reportUrl(finalInfo.pageUrl),
              username,
              steps: [...completedSteps],
              ...(verdict.siteError ? { siteError: verdict.siteError } : {}),
              updatedAt: nowIso(),
            };
            return {
              kind: lastKind,
              host: finalSite,
              scope: lastScope,
              username,
              text: formatPostCheckText(flow, finalSite, username),
              flow,
              steps: [...completedSteps],
            };
          }
        }

        // 理论上在循环内必已返回，兜底返回已提交待查状态
        const fallbackFlow: LoginFlowState = {
          phase: "submitted",
          reason: "still_on_login_page",
          host: lastHost,
          username: lastUsername,
          steps: [...completedSteps],
          updatedAt: nowIso(),
        };
        return {
          kind: lastKind,
          host: lastHost,
          scope: lastScope,
          username: lastUsername,
          text: formatPostCheckText(fallbackFlow, lastHost, lastUsername),
          flow: fallbackFlow,
          steps: [...completedSteps],
        };
      } finally {
        httpWatcher.dispose();
      }
    }, expectedUrl ?? host, {
      ...(targetBinding?.targetId ? { targetId: targetBinding.targetId } : {}),
      rejectSameHostAmbiguity: true,
      sameHostOrigins,
      ...(targetBinding?.inSubframe !== undefined ? { inSubframe: targetBinding.inSubframe } : {}),
    });
  } catch (error) {
    if (error instanceof LoginFlowAbortError) {
      const flow: LoginFlowState = {
        phase: "cancelled",
        reason: error.reason,
        host: lastHost,
        ...(lastUsername ? { username: lastUsername } : {}),
        steps: [...completedSteps],
        updatedAt: nowIso(),
      };
      return {
        kind: lastKind,
        host: lastHost,
        scope: lastScope,
        username: lastUsername,
        text: error.reason === "user_takeover"
          ? `用户已接管云桌面，Hob 立即停止了在 ${lastHost} 的自动登录推进${completedSteps.length ? `（此前已完成：${summarizeSteps(completedSteps)}）` : ""}。等用户操作完并交还后再检查页面确认状态。`
          : error.message,
        flow,
        steps: [...completedSteps],
      };
    }
    if (error instanceof LoginTargetMismatchError) {
      throw new LoginTargetMismatchError(error.reason, hideSecrets(error, [password, code]));
    }
    if (error instanceof Error && (error as { code?: unknown }).code === "LOGIN_TARGET_CHANGED") {
      throw new LoginTargetMismatchError("target_changed", hideSecrets(error, [password, code]));
    }
    throw new Error(hideSecrets(error, [password, code]));
  } finally {
    active.dispose();
    await session.dispose();
  }
}

function fillOnlyText(kind: "filled" | "username" | "totp", host: string, username: string, hasPassword: boolean): string {
  if (kind === "username") return `已在 ${host} 填好用户名 ${username}，点下一步后再调一次 login 填密码。`;
  if (kind === "totp") return `已在 ${host} 填好${hasPassword ? ` ${username} 的账号、密码和两步验证码` : "两步验证码"}，接下来点验证按钮。`;
  return `已在 ${host} 填好 ${username} 的账号和密码，接下来点登录按钮。`;
}

function formatPostCheckText(flow: LoginFlowState, host: string, username: string): string {
  const who = username ? `（账号：${username}）` : "";
  const stepsText = flow.steps?.length ? `（已提交：${summarizeSteps(flow.steps)}）` : "";
  const pageHint = flow.pageUrl ? `，当前页面：${flow.pageUrl}` : "";

  if (flow.reason === "identity_unconfirmed") {
    return `已在 ${host} 提交登录${stepsText}${pageHint}。尚未确认当前账号与目标内容，请先核实原站身份和访问权限，不重复提交。`;
  }
  if (flow.phase === "completed") {
    return `已在 ${host} 提交登录${who}${stepsText}，页面已离开登录表单且未见报错${pageHint}。请核实当前账号与目标页面内容后继续原任务。`;
  }
  if (flow.phase === "failed") {
    const err = flow.siteError ? `（${flow.siteError}）` : "";
    return `已在 ${host} 提交登录${who}${stepsText}，但网站未通过验证${err}${pageHint}，尚未完成登录，也未重复提交。请检查页面状态后再决定下一步。`;
  }
  if (flow.phase === "needs_verification" || flow.phase === "needs_user") {
    const err = flow.siteError ? `（${flow.siteError}）` : "";
    return `已在 ${host} 提交登录${who}${stepsText}，页面仍需要额外验证${err}${pageHint}，尚未完成登录。请先检查页面确认所需验证方式，必要时再调用 login 或请用户完成。`;
  }
  if (flow.reason === "page_blank_or_loading") {
    return `已在 ${host} 提交登录${who}${stepsText}，但当前页面为空白或仍在加载${pageHint}，尚未确认完成登录。请先等待或检查关联标签页/弹窗状态后再继续。`;
  }
  if (flow.reason === "origin_changed") {
    return `已在 ${host} 提交登录${who}${stepsText}，页面已跳转至其他来源${pageHint}，尚未确认完成登录。请先检查页面或关联弹窗后再决定下一步。`;
  }
  if (flow.reason === "no_progress") {
    return `已在 ${host} 填入并尝试提交${who}${stepsText}，但页面没有变化${pageHint}，已停止避免重复提交。请先检查页面上的提示、弹窗或按钮后再继续。`;
  }
  return `已在 ${host} 提交登录${who}${stepsText}，页面仍停留在当前登录页${pageHint}，尚未确认完成登录。请先检查页面状态后再继续。`;
}

/**
 * 通行密钥签名（WebAuthn.credentialAsserted）后的纯代码回查：
 * 浏览器完成签名绝不等同于网站验证通过，需观察网站响应与页面状态（HTTP 4xx/5xx、可见失败提示、仍需 2FA、离开登录页等）。
 */
export async function observePostPasskeyAssertion(params: {
  page: Page;
  expectedHost: string;
  uris: CredentialUri[];
  httpErrors: HttpErrorRecord[];
  beforeUrl: string;
  beforeStatusText?: string;
  expectedUsername?: string;
  isAborted?: () => boolean;
  readPageInfo: (page: Page) => Promise<LoginPageInfoLike>;
  timeoutMs?: number;
}): Promise<PasskeyPostCheck> {
  const { page, expectedHost, uris, httpErrors, beforeUrl, beforeStatusText = "", isAborted, readPageInfo, timeoutMs = PASSKEY_POST_WAIT_MS } = params;
  if (typeof page.evaluate !== "function") {
    return { phase: "submitted", reason: "passkey_asserted", host: expectedHost, pageUrl: reportUrl(beforeUrl) };
  }
  const deadline = Date.now() + timeoutMs;
  let lastInfo: LoginPageInfoLike | undefined;
  let lastSignals: LoginPageSignals | undefined;

  while (Date.now() < deadline) {
    if (isAborted?.()) break;
    await new Promise((resolve) => setTimeout(resolve, 90));
    if (isAborted?.()) break;
    try {
      lastInfo = await readPageInfo(page);
      lastSignals = await inspectLoginPageSignals(page, lastInfo, [], params.expectedUsername);
    } catch {
      continue;
    }
    const hasHttpErr = httpErrors.some((e) => e.status >= 400);
    const hasNeg = Boolean(lastSignals?.negativeEvidence);
    const hasOtp = lastInfo.otpIndex !== undefined;
    const urlChanged = lastInfo.pageUrl !== beforeUrl;
    const statusChanged = Boolean(lastSignals && lastSignals.statusText && lastSignals.statusText !== beforeStatusText);

    if (hasHttpErr || hasNeg) {
      // 给前端脚本短暂时间把失败文案渲染出来（如 fetch 401 后写 #status）
      if (!hasNeg && Date.now() + 200 < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 180));
        try {
          lastInfo = await readPageInfo(page);
          lastSignals = await inspectLoginPageSignals(page, lastInfo, [], params.expectedUsername);
        } catch { /* ignore */ }
      }
      const errStatus = httpErrors.find((e) => e.status >= 400)?.status;
      return {
        phase: "failed",
        reason: "site_rejected",
        host: displayHostOf(lastInfo.url) ?? expectedHost,
        pageUrl: reportUrl(lastInfo.pageUrl),
        ...(errStatus ? { httpStatus: errStatus } : {}),
        siteError: lastSignals?.negativeEvidence || (errStatus ? `HTTP ${errStatus}` : "网站拒绝了通行密钥验证"),
      };
    }

    if (hasOtp) {
      const otpReason = lastSignals && ["sms", "email", "coupon", "captcha"].includes(lastSignals.otpSource)
        ? "otp_source_not_totp"
        : "still_needs_otp";
      return {
        phase: "needs_verification",
        reason: otpReason,
        host: displayHostOf(lastInfo.url) ?? expectedHost,
        pageUrl: reportUrl(lastInfo.pageUrl),
      };
    }

    if (urlChanged && lastSignals && lastSignals.readyState === "complete" && !lastSignals.isBlank) {
      const verdict = evaluatePostActionState({
        afterInfo: lastInfo,
        afterSignals: lastSignals,
        httpErrors,
        expectedHost,
        candidateUris: uris,
        loginPageUrl: beforeUrl,
        changed: true,
      });
      return {
        phase: verdict.phase,
        reason: verdict.phase === "completed" ? "ok" : verdict.reason,
        host: displayHostOf(lastInfo.url) ?? expectedHost,
        pageUrl: reportUrl(lastInfo.pageUrl),
        ...(verdict.siteError ? { siteError: verdict.siteError } : {}),
      };
    }

    if (statusChanged) {
      // 同页状态文字变了但未离开登录页：短等确认不是正在报错或跳页，之后如实返回已提交待核实（不宣称已登录）
      await new Promise((resolve) => setTimeout(resolve, 150));
      try {
        lastInfo = await readPageInfo(page);
        lastSignals = await inspectLoginPageSignals(page, lastInfo, [], params.expectedUsername);
      } catch { /* ignore */ }
      if (lastSignals?.negativeEvidence || httpErrors.some((e) => e.status >= 400)) {
        const errStatus = httpErrors.find((e) => e.status >= 400)?.status;
        return {
          phase: "failed",
          reason: "site_rejected",
          host: displayHostOf(lastInfo.url) ?? expectedHost,
          pageUrl: reportUrl(lastInfo.pageUrl),
          ...(errStatus ? { httpStatus: errStatus } : {}),
          siteError: lastSignals?.negativeEvidence || (errStatus ? `HTTP ${errStatus}` : "网站拒绝了通行密钥验证"),
        };
      }
      return {
        phase: "submitted",
        reason: "passkey_asserted",
        host: displayHostOf(lastInfo.url) ?? expectedHost,
        pageUrl: reportUrl(lastInfo.pageUrl),
      };
    }
  }

  // 超时窗口内页面既无报错也未离开登录页
  const currentHost = lastInfo ? (displayHostOf(lastInfo.url) ?? expectedHost) : expectedHost;
  const currentUrl = lastInfo?.pageUrl ?? beforeUrl;
  if (lastSignals?.isBlank) {
    return { phase: "needs_assistant", reason: "page_blank_or_loading", host: currentHost, pageUrl: reportUrl(currentUrl) };
  }
  return { phase: "submitted", reason: "passkey_asserted", host: currentHost, pageUrl: reportUrl(currentUrl) };
}

/** 根据通行密钥签名回查结果与计数保存状态构造脱敏的卡片文案、流程状态和回传说明（绝不把浏览器签名当成已登录）。 */
export function buildPasskeySettlement(input: {
  candidate: Pick<FillLoginCandidate, "providerName" | "username" | "name">;
  host: string;
  check?: PasskeyPostCheck;
  counterSaved: boolean;
  saveError?: string;
}): { result: string; tell?: string; flow: LoginFlowState } {
  const { candidate, host, check, counterSaved, saveError } = input;
  const countTag = counterSaved ? "计数已存回" : `计数未存回：${saveError ?? "保存失败"}`;
  const countNote = counterSaved
    ? "计数已存回"
    : `但新计数没存进 ${candidate.providerName}（${saveError ?? "保存失败"}），下次验证可能被网站拒绝`;

  if (check?.phase === "failed") {
    const errText = check.siteError ? `（${check.siteError}）` : "";
    return {
      result: `已提交通行密钥签名，但网站拒绝了验证${errText} · ${countTag}`,
      tell: `${host} 浏览器已提交 ${candidate.username} 的通行密钥签名（${countNote}），但网站拒绝了本次验证${errText}，尚未完成登录。请检查页面状态后再决定下一步。`,
      flow: {
        phase: "failed",
        reason: check.reason,
        host: check.host ?? host,
        ...(check.pageUrl ? { pageUrl: check.pageUrl } : {}),
        username: candidate.username,
        ...(check.siteError ? { siteError: check.siteError } : {}),
        updatedAt: nowIso(),
      },
    };
  }

  if (check?.phase === "needs_verification" || check?.phase === "needs_user") {
    return {
      result: `已提交通行密钥签名，页面仍需额外验证 · ${countTag}`,
      tell: `${host} 浏览器已提交 ${candidate.username} 的通行密钥签名（${countNote}），但页面仍要求额外验证（${check.pageUrl ?? host}），尚未完成登录。请检查页面状态后再继续。`,
      flow: {
        phase: check.phase,
        reason: check.reason,
        host: check.host ?? host,
        ...(check.pageUrl ? { pageUrl: check.pageUrl } : {}),
        username: candidate.username,
        updatedAt: nowIso(),
      },
    };
  }

  if (check?.phase === "needs_assistant") {
    const why = check.reason === "page_blank_or_loading" ? "当前页面为空白或仍在加载"
      : check.reason === "origin_changed" ? "页面已跳转到其他来源"
      : "还需核对原站账号和目标内容";
    return {
      result: `已提交通行密钥签名，${why} · ${countTag}`,
      tell: `${host} 浏览器已提交 ${candidate.username} 的通行密钥签名（${countNote}），但${why}（${check.pageUrl ?? host}），尚未确认完成登录。请先检查页面或关联标签页。`,
      flow: {
        phase: "needs_assistant",
        reason: check.reason,
        host: check.host ?? host,
        ...(check.pageUrl ? { pageUrl: check.pageUrl } : {}),
        username: candidate.username,
        updatedAt: nowIso(),
      },
    };
  }

  if (check?.phase === "completed") {
    return {
      result: counterSaved
        ? "已提交通行密钥签名，页面已离开登录页 · 计数已存回"
        : `已提交通行密钥签名，页面已离开登录页，但计数没存回：${saveError}`,
      ...(counterSaved
        ? {}
        : { tell: `${host} 浏览器已提交 ${candidate.username} 的通行密钥签名且页面已离开登录页，但新计数没存进 ${candidate.providerName}：${saveError}。请告知用户核对密码管理器里的通行密钥，避免下次验证被拒。` }),
      flow: {
        phase: "completed",
        reason: counterSaved ? "ok" : "passkey_save_failed",
        host: check.host ?? host,
        ...(check.pageUrl ? { pageUrl: check.pageUrl } : {}),
        username: candidate.username,
        updatedAt: nowIso(),
      },
    };
  }

  // 默认：只观测到浏览器提交了签名，尚未看到确认离开登录页的证据（绝不宣称“已用通行密钥登录”）
  return {
    result: counterSaved
      ? "已提交通行密钥签名 · 计数已存回（待核实页面状态）"
      : `已提交通行密钥签名，但计数没存回：${saveError}`,
    ...(counterSaved
      ? {}
      : { tell: `${host} 浏览器已提交 ${candidate.username} 的通行密钥签名，但新计数没存进 ${candidate.providerName}：${saveError}。请核实当前页面登录状态，并告知用户检查密码管理器里的通行密钥。` }),
    flow: {
      phase: "submitted",
      reason: counterSaved ? "passkey_asserted" : "passkey_save_failed",
      host: check?.host ?? host,
      ...(check?.pageUrl ? { pageUrl: check.pageUrl } : {}),
      username: candidate.username,
      updatedAt: nowIso(),
    },
  };
}

function expectedHostFromApproval(approval: Approval): string | undefined {
  const fromFill = approval.login?.fillLogin?.host ?? approval.login?.entry?.host;
  if (fromFill) return fromFill.toLowerCase().replace(/:\d+$/, "");
  const site = approval.login?.site?.trim() ?? "";
  const parsed = parseUrl(site);
  if (parsed && parsed.hostname && (parsed.hostname.includes(".") || parsed.hostname === "localhost" || /^\d+\.\d+\.\d+\.\d+$/.test(parsed.hostname))) {
    return parsed.hostname.toLowerCase();
  }
  return undefined;
}

/** 等极短时间以消化前端点击「完成」时 release 与 answerApproval 并行到达的短暂竞态；用户真的仍在接管则立刻让位。 */
async function waitBriefTakeoverRelease(runtime: HobRuntime, screenId: string, maxMs = TAKEOVER_GRACE_MS): Promise<boolean> {
  if (!runtime.desktopControl.state("", screenId).taken) return true;
  return await new Promise<boolean>((resolve) => {
    let done = false;
    const finish = (released: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsub();
      resolve(released);
    };
    const unsub = runtime.bus.subscribe((event) => {
      if (event.type === "desktop-control" && event.screen === screenId && !event.taken) {
        finish(true);
      }
    });
    const timer = setTimeout(() => finish(!runtime.desktopControl.state("", screenId).taken), maxMs);
    timer.unref?.();
    if (!runtime.desktopControl.state("", screenId).taken) finish(true);
  });
}

/**
 * 用户点「已登录 / 完成」或手动交还云桌面后的纯代码页面回查：
 * 绝不因为点击按钮就直接宣称登录成功，必须先看当前页面状态。
 */
export async function recheckSelfLoginOutcome(
  runtime: HobRuntime,
  approval: Approval,
  screenId: string,
  readPageInfo: (page: Page) => Promise<LoginPageInfoLike>,
): Promise<SelfLoginRecheckResult> {
  const site = approval.login?.site ?? "";
  const expectedHost = expectedHostFromApproval(approval);
  const ownerJobId = approval.source === "job" ? approval.jobId : undefined;

  const released = await waitBriefTakeoverRelease(runtime, screenId, TAKEOVER_GRACE_MS);
  if (!released) {
    const flow: LoginFlowState = {
      phase: "needs_user",
      reason: "user_takeover",
      ...(expectedHost ? { host: expectedHost } : {}),
      updatedAt: nowIso(),
    };
    return {
      completed: false,
      flow,
      reply: `用户点击了「${site}」的完成按钮，但当前仍在接管云桌面，Hob 未打断也未能复查页面；等用户交还桌面后再检查页面确认登录状态。`,
    };
  }

  const desktop = runtime.desktop.view();
  if (!desktop.enabled || !desktop.url || !desktop.tokenConfigured) {
    const flow: LoginFlowState = {
      phase: "submitted",
      reason: "recheck_unavailable",
      ...(expectedHost ? { host: expectedHost } : {}),
      updatedAt: nowIso(),
    };
    return {
      completed: false,
      flow,
      reply: `用户点击了「${site}」的已登录，但云桌面当前未连接，Hob 未能复查页面，尚未确认完成登录；请先核实当前页面状态后再继续。`,
    };
  }

  const session = new DesktopToolSession(
    runtime,
    approval.assistantId,
    false,
    undefined,
    false,
    undefined,
    undefined,
    ownerJobId ? { screenId, ownerJobId } : { screenId },
  );
  try {
    return await session.withCurrentPage(async (page) => {
      const afterInfo = await readPageInfo(page);
      const fill = approval.login?.fillLogin;
      const account = fill?.candidates.find(c => `${c.provider}:${c.id}` === fill.chosenId)?.username ?? approval.login?.entry?.account;
      const afterSignals = await inspectLoginPageSignals(page, afterInfo, [], account);
      const currentHost = displayHostOf(afterInfo.url) ?? afterInfo.host;
      const verdict = evaluatePostActionState({
        afterInfo,
        afterSignals,
        httpErrors: [],
        expectedHost,
        changed: true,
      });
      const flow: LoginFlowState = {
        phase: verdict.phase,
        reason: verdict.reason,
        host: currentHost || expectedHost,
        pageUrl: reportUrl(afterInfo.pageUrl),
        ...(verdict.siteError ? { siteError: verdict.siteError } : {}),
        updatedAt: nowIso(),
      };
      const triggerText = `用户点击了「${site}」的已登录`;
      if (verdict.reason === "identity_unconfirmed") {
        return { completed: false, flow, reply: `${triggerText}。尚未确认原站账号与目标内容，请核实身份和访问权限后继续原任务。` };
      }
      if (verdict.phase === "completed") {
        return {
          completed: true,
          flow,
          reply: `${triggerText}，复查当前页面（${reportUrl(afterInfo.pageUrl)}）已离开登录表单且未见报错；请核实当前账号与目标页面内容后继续原任务。`,
        };
      }
      if (verdict.phase === "failed") {
        const err = verdict.siteError ? `（${verdict.siteError}）` : "";
        return {
          completed: false,
          flow,
          reply: `${triggerText}，但复查当前页面（${reportUrl(afterInfo.pageUrl)}）仍显示失败提示${err}，尚未确认完成登录。请先检查页面状态后再继续或请用户完成。`,
        };
      }
      if (verdict.phase === "needs_verification" || verdict.phase === "needs_user") {
        const err = verdict.siteError ? `（${verdict.siteError}）` : "";
        return {
          completed: false,
          flow,
          reply: `${triggerText}，但复查当前页面（${reportUrl(afterInfo.pageUrl)}）仍停留在验证码或额外验证步骤${err}，尚未确认完成登录。请核实当前步骤后再继续。`,
        };
      }
      if (verdict.reason === "page_blank_or_loading") {
        return {
          completed: false,
          flow,
          reply: `${triggerText}，但复查当前页面为空白或仍在加载（${reportUrl(afterInfo.pageUrl)}），尚未确认完成登录。请等待加载或检查关联标签页后再继续。`,
        };
      }
      if (verdict.reason === "origin_changed") {
        return {
          completed: false,
          flow,
          reply: `${triggerText}，但复查当前页面位于 ${currentHost}（${reportUrl(afterInfo.pageUrl)}），尚未回到目标网站或确认完成登录。请先检查页面和关联窗口。`,
        };
      }
      return {
        completed: false,
        flow,
        reply: `${triggerText}，但复查当前页面（${reportUrl(afterInfo.pageUrl)}）仍停留在登录页，尚未确认完成登录。请先检查页面状态，必要时继续登录步骤。`,
      };
    }, expectedHost ?? site);
  } catch (error) {
    const reasonText = error instanceof Error ? error.message : String(error);
    const flow: LoginFlowState = {
      phase: "submitted",
      reason: "recheck_unavailable",
      ...(expectedHost ? { host: expectedHost } : {}),
      updatedAt: nowIso(),
    };
    return {
      completed: false,
      flow,
      reply: `用户点击了「${site}」的已登录，但复查页面时未能读取当前页面（${sanitizeText(reasonText, [], 100)}），尚未确认完成登录；请先检查页面后再继续。`,
    };
  } finally {
    await session.dispose();
  }
}

/** 接管立即停止自动操作。关闭窗口、掉线和切屏也会释放控制权，只有原卡的显式答复可以恢复任务。 */
export function watchLoginDesktopControl(runtime: HobRuntime): () => void {
  return runtime.bus.subscribe((event) => {
    if (event.type === "desktop-control" && event.taken) cancelLoginFlowsForScreen(runtime, event.screen, "user_takeover");
  });
}
