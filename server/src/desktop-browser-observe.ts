import type { Page } from "playwright-core";
import { WebSocket } from "ws";
import { hostsMatch, parseUrl, portOfUrl } from "./uri-match.ts";

/**
 * 云桌面浏览器只读观察与跨窗口真实关联模块（第一阶段 D 线）。
 *
 * 严格约束：
 * - 只读：不调用任何会改变页面/弹窗/权限/凭据的 CDP 或 DOM 方法。
 * - 脱敏：不读、不存、不回传账号 ID、姓名、邮箱、Cookie、表单值、请求正文、URL 查询参数或哈希片段。
 * - 证明优先：只有通过真实 opener 链路、同 target 跳转或唯一站点绑定证实关联时才返回关联信息；
 *   存在多窗口/多标签歧义时明确标示 ambiguous，不猜测、不跨窗口预授权。
 */

export type BrowserAuthPhase =
  | "idle"
  | "on_origin"
  | "redirecting_same_tab"
  | "popup_blank_loading"
  | "popup_blank_stalled"
  | "popup_active"
  | "fedcm_dialog"
  | "returned_to_origin"
  | "ambiguous";

export type OriginBindingKind =
  | "target_id"
  | "site_unique"
  | "tracked_same_target"
  | "single_target"
  | "unique_opener_parent";

export type CorrelationProofKind = "opener" | "same_target";

export type BrowserAuthAmbiguityReason =
  | "multiple_origin_targets"
  | "multiple_correlated_popups"
  | "multiple_unclear_pages";

export type BrowserAuthReturnSignal =
  | "popup_closed_origin_alive"
  | "popup_navigated_to_origin"
  | "same_target_returned";

export type FedCmDialogType = "AccountChooser" | "AutoReauthn" | "ConfirmIdpLogin" | "Error";
export type FedCmLoginState = "SignIn" | "SignUp";

export type FedCmProbeStatus =
  | { status: "not_requested" }
  | { status: "none" }
  | { status: "detected" }
  | {
      status: "skipped";
      reason: "multi_window_popup_guard" | "window_topology_unknown" | "no_bound_target" | "ambiguous_targets";
    };

export interface SanitizedUrlInfo {
  sanitizedUrl: string;
  origin?: string;
  host?: string;
  port?: string;
  pathname?: string;
  isBlank: boolean;
  isErrorPage: boolean;
}

export interface RawCdpPageTarget {
  targetId: string;
  url: string;
  openerId?: string;
  browserContextId?: string;
  windowId?: number;
  attached?: boolean;
}

export interface ObservedBrowserTarget {
  targetId: string;
  windowId?: number;
  openerId?: string;
  browserContextId?: string;
  sanitizedUrl: string;
  origin?: string;
  host?: string;
  port?: string;
  pathname?: string;
  isBlank: boolean;
  isErrorPage: boolean;
}

export interface CorrelatedPopupInfo extends ObservedBrowserTarget {
  correlationProof: "opener";
  originTargetId: string;
  blankDurationMs?: number;
}

/** 严格脱敏后的原生 FedCM 弹窗状态：不含 accountId / name / email / title / subtitle / 查询参数。 */
export interface SanitizedFedCmDialog {
  dialogType: FedCmDialogType;
  targetId: string;
  windowId?: number;
  origin?: string;
  sanitizedUrl: string;
  accountCount: number;
  hasMultipleAccounts: boolean;
  idpOrigins: string[];
  loginStates: FedCmLoginState[];
}

export interface BrowserAuthAmbiguity {
  reason: BrowserAuthAmbiguityReason;
  candidateCount: number;
  distinctWindowCount: number;
}

export interface BrowserAuthReturnConfirmation {
  signal: BrowserAuthReturnSignal;
  originSanitizedUrl: string;
  returnSanitizedUrl?: string;
  /** 仅证明窗口/导航回到原站，绝不等于已验证登录成功或账号一致。 */
  sessionVerified: false;
}

export interface BrowserAuthObservation {
  screenId: string;
  observedAt: number;
  phase: BrowserAuthPhase;
  originBinding?: OriginBindingKind;
  originTarget?: ObservedBrowserTarget;
  correlatedPopup?: CorrelatedPopupInfo;
  fedcm?: SanitizedFedCmDialog;
  fedcmProbe: FedCmProbeStatus;
  returnConfirmation?: BrowserAuthReturnConfirmation;
  ambiguity?: BrowserAuthAmbiguity;
  /** 与已绑定原页无证明关联的其他页面数量（不暴露其敏感内容）。 */
  uncorrelatedTargetCount: number;
  totalTargetCount: number;
  summaryText: string;
}

export interface SiteTarget {
  host: string;
  port?: string;
}

export interface EvaluateObservationOptions {
  screenId: string;
  originSite?: string;
  originTargetId?: string;
  /** 当 originSite 仅来自当前页 URL 提示（如 BrowserRelay 输出）时，若已追踪的原页同标签跳往外部 IdP，保留原站绑定以识别同页跳转与回跳。 */
  preferTrackedOriginOnRedirect?: boolean;
  fedcm?: SanitizedFedCmDialog;
  fedcmProbe?: FedCmProbeStatus;
  tracker?: BrowserAuthTracker;
  now?: number;
  blankStallMs?: number;
}

export interface RawCdpProbeConfig {
  endpoint: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  probeFedCm?: boolean;
  fedcmWaitMs?: number;
  /** 根据已读取的页面目标筛选允许附加 FedCm.enable 的目标（只附加已证实相关的目标）。 */
  selectFedCmTargetIds?: (targets: ObservedBrowserTarget[]) => {
    targetIds: string[];
    skipReason?: "no_bound_target" | "ambiguous_targets";
  };
  signal?: AbortSignal;
  beforeProbe?: () => void;
  afterProbe?: () => void;
}

export interface RawCdpProbeResult {
  targets: ObservedBrowserTarget[];
  fedcm?: SanitizedFedCmDialog;
  fedcmProbe: FedCmProbeStatus;
}

export interface PlaywrightProbeTrigger {
  probeTargets: boolean;
  probeFedCm: boolean;
  hintSite?: string;
  reason?: string;
}

export interface PageTargetIdentity {
  targetId: string;
  openerId?: string;
  openerFrameId?: string;
  browserContextId?: string;
}

export interface ResolveLoginPageOptions {
  site?: string;
  originSite?: string;
  originPage?: Page;
  /** 是否在找到唯一已证实的 opener 关联弹窗时跟随弹窗；默认 false（避免擅自跨窗口预授权）。 */
  followCorrelatedPopup?: boolean;
  /** 多候选且缺少唯一关联证明时是否明确返回 ambiguous；默认 true。 */
  rejectAmbiguous?: boolean;
  /** 读取焦点/可见性状态的函数（由 desktop-tools 传入带 pageFunction 包装的实现）。 */
  inspectVisibility?: (page: Page) => Promise<{ focus: boolean; visible: boolean }>;
  /** 通过只读 CDP Target.getTargetInfo 读取真实 targetId 与 openerId（修复 connectOverCDP 接管既有弹窗时 page.opener() 为 null 的问题）。 */
  inspectTargetIdentity?: (page: Page) => Promise<PageTargetIdentity | undefined>;
}

export type ResolveLoginPageResult =
  | {
      status: "matched";
      page: Page;
      matchKind: "origin_exact" | "origin_base" | "origin_frame" | "correlated_popup" | "single_page" | "focused_fallback";
      correlationProof?: CorrelationProofKind;
    }
  | {
      status: "ambiguous";
      reason: "multiple_origin_pages" | "multiple_site_matches" | "multiple_correlated_popups";
      candidateCount: number;
    }
  | {
      status: "none";
      reason: "no_pages" | "no_matching_page";
    };

export const DEFAULT_BLANK_POPUP_STALL_MS = 5_000;
export const DEFAULT_RAW_CDP_TIMEOUT_MS = 450;
export const DEFAULT_FEDCM_WAIT_MS = 70;
const MAX_INSPECTED_TARGETS = 12;
const MAX_FEDCM_ATTACH_TARGETS = 2;
const VALID_FEDCM_TYPES = new Set<FedCmDialogType>(["AccountChooser", "AutoReauthn", "ConfirmIdpLogin", "Error"]);
const VALID_FEDCM_LOGIN_STATES = new Set<FedCmLoginState>(["SignIn", "SignUp"]);

const RETURN_CALLBACK_PATH_RE = /(?:^|\/)(?:callback|oauth[-_]?callback|auth[-_]?callback|oidc[-_]?callback|sso[-_]?callback|complete|return|redirect|finish|done)(?:\/|$)/i;
const AUTH_URL_HINT_RE = /(?:^|[/?._-])(?:login|signin|sign-in|log-in|oauth|oauth2|oidc|sso|fedcm|authorize|auth|accounts|idp|callback|session|verify|challenge|consent)(?:$|[/?._-])/i;
const AUTH_OUTPUT_HINT_RE = /\b(?:oauth|openid|oidc|fedcm|sso|sign[\s-]?in|log[\s-]?in|continue with|authorize|callback)\b|第三方登录|联合登录|账号登录|继续登录|授权登录/i;

const SENSITIVE_PATH_TOKEN_MARKER_RE = /^(?:token|tokens|ticket|tickets|magic|magic-link|otp|verify-token|reset-token|session|sessions|auth-code|code|callback-token|invite|invitation|secret|key|state|nonce|assertion|grant)$/i;
const CALLBACK_OR_VERIFY_MARKER_RE = /^(?:callback|oauth[-_]?callback|auth[-_]?callback|verify|confirm|activate)$/i;
const SENSITIVE_PATH_IDENTITY_MARKER_RE = /^(?:user|users|account|accounts|profile|profiles|member|members|identity|identities|person|uid|u|email|login-hint|hint|principal|subject|sub)$/i;
const SAFE_STATIC_ROUTE_SEGMENT_RE = /^(?:login|signin|sign-in|log-in|logout|signout|sign-out|auth|oauth|oauth2|oidc|authorize|callback|verify|verification|settings|security|recovery|choose|chooser|select|add|switch|new|register|signup|sign-up|password|passkey|passkeys|totp|mfa|2fa|sso|service|servicelogin|identifier|challenge|consent|v1|v2|v3|o|check|status|billing|invoices|home|dashboard|overview|index|blank-popup|loading|federated|passkey-entry|hidden-entry|coupon|complete|done|error|success)$/i;
const JWT_SEGMENT_RE = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/;
const UUID_SEGMENT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECRET_PREFIX_SEGMENT_RE = /^(?:sk|pk|gho|ghp|ghu|ghs|ghr|ya29|tok|sess|code|pat|api|key)[_.-][A-Za-z0-9._~+-]{6,}$/i;
const OPAQUE_TOKEN_SEGMENT_RE = /^(?:[a-f0-9]{16,}|(?=.*[0-9])(?=.*[A-Za-z])[A-Za-z0-9._~+-]{20,})$/i;
const EMAIL_SEGMENT_RE = /^[^/\s]+(?:@|%40)[^/\s]+\.[^/\s]+$/i;

/**
 * 严格脱敏 URL 路径中的令牌段（JWT/UUID/长随机串/敏感前缀/敏感路径键后的值）与身份标识段（邮箱或 user/account/profile 等后的具体身份 ID）。
 */
export function sanitizeUrlPathname(pathname: string): string {
  const normalized = pathname || "/";
  const segments = normalized.split("/");
  const safeSegments = segments.map((segment, index) => {
    if (!segment) return segment;
    let decoded = segment;
    try { decoded = decodeURIComponent(segment); } catch {}
    const prev = index > 0 ? segments[index - 1] ?? "" : "";
    if (
      JWT_SEGMENT_RE.test(segment)
      || JWT_SEGMENT_RE.test(decoded)
      || UUID_SEGMENT_RE.test(segment)
      || SECRET_PREFIX_SEGMENT_RE.test(segment)
      || SECRET_PREFIX_SEGMENT_RE.test(decoded)
      || OPAQUE_TOKEN_SEGMENT_RE.test(segment)
      || EMAIL_SEGMENT_RE.test(segment)
      || EMAIL_SEGMENT_RE.test(decoded)
      || SENSITIVE_PATH_TOKEN_MARKER_RE.test(prev)
    ) {
      return "[已省略]";
    }
    if (
      CALLBACK_OR_VERIFY_MARKER_RE.test(prev)
      && !SAFE_STATIC_ROUTE_SEGMENT_RE.test(segment)
      && (/\d/.test(segment) || segment.length >= 12)
    ) {
      return "[已省略]";
    }
    if (SENSITIVE_PATH_IDENTITY_MARKER_RE.test(prev) && !SAFE_STATIC_ROUTE_SEGMENT_RE.test(segment)) {
      return "[已省略]";
    }
    return segment;
  });
  return safeSegments.join("/") || "/";
}

export function isIgnoredBrowserTargetUrl(raw: string): boolean {
  const lower = raw.trim().toLowerCase();
  return (
    lower.startsWith("devtools://")
    || lower.startsWith("chrome-extension://")
    || lower.startsWith("chrome-untrusted://")
  );
}

/**
 * 脱敏网页 URL：
 * - http(s)：仅保留 origin + pathname（剥离查询参数、哈希片段与内嵌账号密码）；
 * - about:blank：归一为 about:blank；
 * - chrome-error://：仅保留错误源与路径；
 * - 其他 scheme（data/blob/javascript/file 等）：仅保留 scheme，不回传正文。
 */
export function sanitizeObservedUrl(raw: string | undefined): SanitizedUrlInfo {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return { sanitizedUrl: "about:blank", isBlank: true, isErrorPage: false };
  }
  const lower = trimmed.toLowerCase();
  if (lower === "about:blank" || lower.startsWith("about:blank#") || lower.startsWith("about:blank?")) {
    return { sanitizedUrl: "about:blank", isBlank: true, isErrorPage: false };
  }
  if (lower.startsWith("chrome-error://")) {
    try {
      const parsed = new URL(trimmed);
      return {
        sanitizedUrl: `chrome-error://${parsed.hostname}${parsed.pathname || "/"}`,
        isBlank: false,
        isErrorPage: true,
      };
    } catch {
      return { sanitizedUrl: "chrome-error://error/", isBlank: false, isErrorPage: true };
    }
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
      if (!host) return { sanitizedUrl: `${parsed.protocol}//`, isBlank: false, isErrorPage: false };
      const pathname = sanitizeUrlPathname(parsed.pathname || "/");
      return {
        sanitizedUrl: `${parsed.origin}${pathname}`,
        origin: parsed.origin,
        host,
        port: portOfUrl(parsed),
        pathname,
        isBlank: false,
        isErrorPage: false,
      };
    }
    return {
      sanitizedUrl: `${parsed.protocol}`,
      isBlank: false,
      isErrorPage: false,
    };
  } catch {
    return { sanitizedUrl: "about:invalid", isBlank: false, isErrorPage: false };
  }
}

function originOfHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.origin;
  } catch {}
  return undefined;
}

export function parseObservedSiteTarget(site?: string): SiteTarget | undefined {
  const trimmed = site?.trim();
  if (!trimmed) return undefined;
  const parsed = parseUrl(trimmed);
  if (!parsed) return undefined;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return undefined;
  if (!trimmed.includes("://") && !host.includes(".") && host !== "localhost" && !parsed.port) return undefined;
  return { host, ...(parsed.port ? { port: portOfUrl(parsed) } : {}) };
}

export function matchObservedUrlToSite(url: string, target: SiteTarget): 0 | 1 | 2 {
  const parsed = parseUrl(url);
  if (!parsed || !/^https?:$/.test(parsed.protocol)) return 0;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return 0;
  if (target.port && portOfUrl(parsed) !== target.port) return 0;
  if (host === target.host) return 2;
  if (hostsMatch(host, target.host) || hostsMatch(target.host, host)) return 1;
  return 0;
}

function siteTargetsOverlap(a: SiteTarget, b: SiteTarget): boolean {
  if (a.port && b.port && a.port !== b.port) return false;
  return a.host === b.host || hostsMatch(a.host, b.host) || hostsMatch(b.host, a.host);
}

/**
 * 解析 CDP FedCm.dialogShown 事件并严格脱敏。
 * 复用 wt/432 的结构校验，但彻底不读、不存、不返回 accountId、name、email、givenName、picture、title、subtitle 及任何查询参数。
 */
export function parseSanitizedFedCmDialogShown(
  raw: unknown,
  target: Pick<ObservedBrowserTarget, "targetId" | "windowId" | "origin" | "sanitizedUrl">,
): SanitizedFedCmDialog | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const ev = raw as Record<string, unknown>;
  const dialogId = typeof ev.dialogId === "string" && ev.dialogId.trim() ? ev.dialogId : undefined;
  const rawType = typeof ev.dialogType === "string" ? ev.dialogType : "";
  if (!dialogId || !VALID_FEDCM_TYPES.has(rawType as FedCmDialogType)) return undefined;

  const rawAccounts = Array.isArray(ev.accounts) ? ev.accounts : [];
  let accountCount = 0;
  const idpOrigins = new Set<string>();
  const loginStates = new Set<FedCmLoginState>();

  for (const item of rawAccounts) {
    if (!item || typeof item !== "object") continue;
    accountCount += 1;
    const acc = item as Record<string, unknown>;
    const configOrigin = originOfHttpUrl(acc.idpConfigUrl);
    if (configOrigin) idpOrigins.add(configOrigin);
    const loginOrigin = originOfHttpUrl(acc.idpLoginUrl);
    if (loginOrigin) idpOrigins.add(loginOrigin);
    if (typeof acc.loginState === "string" && VALID_FEDCM_LOGIN_STATES.has(acc.loginState as FedCmLoginState)) {
      loginStates.add(acc.loginState as FedCmLoginState);
    }
  }

  return {
    dialogType: rawType as FedCmDialogType,
    targetId: target.targetId,
    ...(target.windowId !== undefined ? { windowId: target.windowId } : {}),
    ...(target.origin ? { origin: target.origin } : {}),
    sanitizedUrl: target.sanitizedUrl,
    accountCount,
    hasMultipleAccounts: accountCount > 1,
    idpOrigins: [...idpOrigins],
    loginStates: [...loginStates],
  };
}

interface TrackedOriginFlow {
  originTargetId: string;
  originSiteTarget?: SiteTarget;
  originSanitizedUrl: string;
  activePopupTargetId?: string;
  popupSawExternalOrBlank: boolean;
  sawSameTabExternal: boolean;
  updatedAt: number;
}

/**
 * 内存态只读流转追踪器（严格按会话/屏幕隔离，不落盘，不存凭据/PII）。
 * 仅记录 targetId、脱敏后的 origin/host 与时间戳，用于识别延迟空白弹窗与回跳确认。
 */
export class BrowserAuthTracker {
  private readonly flows = new Map<string, TrackedOriginFlow>();
  private readonly blankSince = new Map<string, number>();
  private lastPinnedOriginId?: string;
  private lastHintKey?: string;

  clear(): void {
    this.flows.clear();
    this.blankSince.clear();
    this.lastPinnedOriginId = undefined;
    this.lastHintKey = undefined;
  }

  hasActiveTransition(): boolean {
    for (const flow of this.flows.values()) {
      if (flow.activePopupTargetId || flow.sawSameTabExternal) return true;
    }
    return false;
  }

  pinnedOriginId(): string | undefined {
    return this.lastPinnedOriginId;
  }

  getFlow(originTargetId: string): TrackedOriginFlow | undefined {
    return this.flows.get(originTargetId);
  }

  findFlowForSite(site: SiteTarget): TrackedOriginFlow | undefined {
    let best: TrackedOriginFlow | undefined;
    for (const flow of this.flows.values()) {
      if (!flow.originSiteTarget || !siteTargetsOverlap(flow.originSiteTarget, site)) continue;
      if (!best || flow.updatedAt > best.updatedAt) best = flow;
    }
    return best;
  }

  upsertFlow(flow: TrackedOriginFlow): void {
    this.flows.set(flow.originTargetId, flow);
    this.lastPinnedOriginId = flow.originTargetId;
  }

  deleteFlow(originTargetId: string): void {
    this.flows.delete(originTargetId);
    if (this.lastPinnedOriginId === originTargetId) this.lastPinnedOriginId = undefined;
  }

  recordBlank(targetId: string, now: number): number {
    const existing = this.blankSince.get(targetId);
    if (existing !== undefined) return Math.max(0, now - existing);
    this.blankSince.set(targetId, now);
    return 0;
  }

  clearBlank(targetId: string): void {
    this.blankSince.delete(targetId);
  }

  pruneTargets(liveTargetIds: ReadonlySet<string>): void {
    for (const id of [...this.blankSince.keys()]) {
      if (!liveTargetIds.has(id)) this.blankSince.delete(id);
    }
    for (const [id, flow] of [...this.flows.entries()]) {
      if (!liveTargetIds.has(id)) {
        this.flows.delete(id);
        if (this.lastPinnedOriginId === id) this.lastPinnedOriginId = undefined;
      } else if (flow.activePopupTargetId && !liveTargetIds.has(flow.activePopupTargetId)) {
        // 保留 activePopupTargetId 供本次观察识别 popup_closed_origin_alive，识别后由状态机清理
      }
    }
  }

  shouldEmitHint(key: string): boolean {
    if (this.lastHintKey === key) return false;
    this.lastHintKey = key;
    return true;
  }

  resetHintKey(): void {
    this.lastHintKey = undefined;
  }
}

export function sanitizeRawTargets(rawTargets: RawCdpPageTarget[]): ObservedBrowserTarget[] {
  const result: ObservedBrowserTarget[] = [];
  for (const raw of rawTargets) {
    if (!raw.targetId || isIgnoredBrowserTargetUrl(raw.url ?? "")) continue;
    const urlInfo = sanitizeObservedUrl(raw.url);
    result.push({
      targetId: raw.targetId,
      ...(raw.windowId !== undefined ? { windowId: raw.windowId } : {}),
      ...(raw.openerId ? { openerId: raw.openerId } : {}),
      ...(raw.browserContextId ? { browserContextId: raw.browserContextId } : {}),
      ...urlInfo,
    });
  }
  return result;
}

function distinctWindowCount(targets: ObservedBrowserTarget[]): number {
  const windows = new Set<number>();
  for (const t of targets) {
    if (typeof t.windowId === "number") windows.add(t.windowId);
  }
  return windows.size;
}

/** 判断 child 是否通过真实 openerId 链路关联到 rootTargetId（同 browserContextId、防环）。 */
export function isOpenerDescendant(
  child: ObservedBrowserTarget,
  rootTargetId: string,
  byId: ReadonlyMap<string, ObservedBrowserTarget>,
  rootContextId?: string,
): boolean {
  if (child.targetId === rootTargetId) return false;
  if (rootContextId && child.browserContextId && child.browserContextId !== rootContextId) return false;
  const visited = new Set<string>([child.targetId]);
  let cursor = child.openerId;
  while (cursor) {
    if (cursor === rootTargetId) return true;
    if (visited.has(cursor)) return false;
    visited.add(cursor);
    const parent = byId.get(cursor);
    if (!parent) return false;
    if (rootContextId && parent.browserContextId && parent.browserContextId !== rootContextId) return false;
    cursor = parent.openerId;
  }
  return false;
}

function isLikelyReturnPath(popupPathname: string | undefined, originPathname: string | undefined): boolean {
  if (!popupPathname) return false;
  if (RETURN_CALLBACK_PATH_RE.test(popupPathname)) return true;
  return Boolean(originPathname && popupPathname !== originPathname);
}

/** 选出在给定站点/目标约束下可以安全探测 FedCM 的已证实目标集合（不盲目探测无关标签页）。 */
export function selectBoundTargetsForFedCm(
  targets: ObservedBrowserTarget[],
  options: { originSite?: string; originTargetId?: string; tracker?: BrowserAuthTracker },
): { targetIds: string[]; skipReason?: "no_bound_target" | "ambiguous_targets" } {
  if (!targets.length) return { targetIds: [], skipReason: "no_bound_target" };
  const byId = new Map(targets.map((t) => [t.targetId, t]));

  let origin: ObservedBrowserTarget | undefined;
  if (options.originTargetId) {
    origin = byId.get(options.originTargetId);
    if (!origin) return { targetIds: [], skipReason: "no_bound_target" };
  } else {
    const parsedSite = parseObservedSiteTarget(options.originSite);
    if (parsedSite) {
      const exact = targets.filter((t) => matchObservedUrlToSite(t.sanitizedUrl, parsedSite) === 2);
      const base = exact.length ? exact : targets.filter((t) => matchObservedUrlToSite(t.sanitizedUrl, parsedSite) === 1);
      const matchIds = new Set(base.map((t) => t.targetId));
      const roots = base.filter((t) => !t.openerId || !matchIds.has(t.openerId));
      if (roots.length === 1) {
        origin = roots[0];
      } else if (roots.length > 1) {
        const pinned = options.tracker?.findFlowForSite(parsedSite);
        origin = pinned ? roots.find((t) => t.targetId === pinned.originTargetId) : undefined;
        if (!origin) return { targetIds: [], skipReason: "ambiguous_targets" };
      } else {
        const tracked = options.tracker?.findFlowForSite(parsedSite);
        origin = tracked ? byId.get(tracked.originTargetId) : undefined;
        if (!origin) return { targetIds: [], skipReason: "no_bound_target" };
      }
    } else if (targets.length === 1) {
      origin = targets[0];
    } else {
      const pinnedId = options.tracker?.pinnedOriginId();
      origin = pinnedId ? byId.get(pinnedId) : undefined;
      if (!origin) return { targetIds: [], skipReason: "no_bound_target" };
    }
  }

  const children = targets.filter((t) => isOpenerDescendant(t, origin!.targetId, byId, origin!.browserContextId));
  if (children.length > 1) return { targetIds: [], skipReason: "ambiguous_targets" };
  const ids = [origin.targetId, ...children.map((c) => c.targetId)].slice(0, MAX_FEDCM_ATTACH_TARGETS);
  return { targetIds: ids };
}

/**
 * 纯函数核心：根据脱敏后的浏览器目标列表、可选的已绑定 FedCM 状态与会话追踪器，计算真实窗口关联与流转状态。
 */
export function evaluateBrowserAuthObservation(
  targets: ObservedBrowserTarget[],
  options: EvaluateObservationOptions,
): BrowserAuthObservation {
  const now = options.now ?? Date.now();
  const blankStallMs = options.blankStallMs ?? DEFAULT_BLANK_POPUP_STALL_MS;
  const tracker = options.tracker;
  const fedcmProbe: FedCmProbeStatus = options.fedcmProbe ?? { status: "not_requested" };
  const byId = new Map(targets.map((t) => [t.targetId, t]));
  const liveIds = new Set(targets.map((t) => t.targetId));
  tracker?.pruneTargets(liveIds);

  const finalize = (partial: Omit<BrowserAuthObservation, "screenId" | "observedAt" | "totalTargetCount" | "summaryText">): BrowserAuthObservation => {
    const obs: BrowserAuthObservation = {
      screenId: options.screenId,
      observedAt: now,
      totalTargetCount: targets.length,
      ...partial,
      summaryText: "",
    };
    obs.summaryText = formatBrowserAuthObservation(obs);
    return obs;
  };

  if (!targets.length) {
    return finalize({
      phase: "idle",
      fedcmProbe,
      uncorrelatedTargetCount: 0,
    });
  }

  const parsedSite = parseObservedSiteTarget(options.originSite);
  let originTarget: ObservedBrowserTarget | undefined;
  let originBinding: OriginBindingKind | undefined;

  if (options.originTargetId) {
    originTarget = byId.get(options.originTargetId);
    if (!originTarget) {
      tracker?.deleteFlow(options.originTargetId);
      return finalize({
        phase: "idle",
        fedcmProbe,
        uncorrelatedTargetCount: targets.length,
      });
    }
    originBinding = "target_id";
  } else if (parsedSite) {
    const exact = targets.filter((t) => matchObservedUrlToSite(t.sanitizedUrl, parsedSite) === 2);
    const matched = exact.length ? exact : targets.filter((t) => matchObservedUrlToSite(t.sanitizedUrl, parsedSite) === 1);
    const matchedIds = new Set(matched.map((t) => t.targetId));
    // 若关联弹窗已回跳到原站域名，它通过 openerId 指向原页，不应造成“多个原页”误报歧义
    const rootMatches = matched.filter((t) => !t.openerId || !matchedIds.has(t.openerId));

    if (rootMatches.length === 1) {
      originTarget = rootMatches[0];
      originBinding = "site_unique";
    } else if (rootMatches.length > 1) {
      const tracked = tracker?.findFlowForSite(parsedSite);
      const pinned = tracked ? rootMatches.find((t) => t.targetId === tracked.originTargetId) : undefined;
      if (pinned) {
        originTarget = pinned;
        originBinding = "tracked_same_target";
      } else {
        return finalize({
          phase: "ambiguous",
          fedcmProbe,
          ambiguity: {
            reason: "multiple_origin_targets",
            candidateCount: rootMatches.length,
            distinctWindowCount: distinctWindowCount(rootMatches),
          },
          uncorrelatedTargetCount: targets.length - rootMatches.length,
        });
      }
    } else {
      const tracked = tracker?.findFlowForSite(parsedSite);
      const trackedTarget = tracked ? byId.get(tracked.originTargetId) : undefined;
      if (trackedTarget) {
        originTarget = trackedTarget;
        originBinding = "tracked_same_target";
      } else {
        return finalize({
          phase: "idle",
          fedcmProbe,
          uncorrelatedTargetCount: targets.length,
        });
      }
    }
  } else {
    const pinnedId = tracker?.pinnedOriginId();
    const pinned = pinnedId ? byId.get(pinnedId) : undefined;
    if (pinned) {
      originTarget = pinned;
      originBinding = "tracked_same_target";
    } else if (targets.length === 1) {
      originTarget = targets[0];
      originBinding = "single_target";
    } else {
      const parentIds = new Set<string>();
      for (const t of targets) {
        if (t.openerId && byId.has(t.openerId)) parentIds.add(t.openerId);
      }
      const rootParents = [...parentIds]
        .map((id) => byId.get(id)!)
        .filter((p) => !p.openerId || !parentIds.has(p.openerId));
      if (rootParents.length === 1) {
        originTarget = rootParents[0];
        originBinding = "unique_opener_parent";
      } else if (rootParents.length > 1) {
        return finalize({
          phase: "ambiguous",
          fedcmProbe,
          ambiguity: {
            reason: "multiple_origin_targets",
            candidateCount: rootParents.length,
            distinctWindowCount: distinctWindowCount(rootParents),
          },
          uncorrelatedTargetCount: targets.length - rootParents.length,
        });
      } else {
        return finalize({
          phase: "idle",
          fedcmProbe,
          uncorrelatedTargetCount: targets.length,
        });
      }
    }
  }

  const rawPrevFlow = tracker?.getFlow(originTarget.targetId);
  const keepTrackedOriginSite = Boolean(
    options.preferTrackedOriginOnRedirect
    && rawPrevFlow?.originSiteTarget
    && (!parsedSite || !siteTargetsOverlap(rawPrevFlow.originSiteTarget, parsedSite)),
  );
  const originSiteTarget: SiteTarget | undefined =
    keepTrackedOriginSite
      ? rawPrevFlow!.originSiteTarget
      : (
          parsedSite
          ?? rawPrevFlow?.originSiteTarget
          ?? (originTarget.host ? { host: originTarget.host, ...(originTarget.port ? { port: originTarget.port } : {}) } : undefined)
        );
  // 若调用方显式切换到另一独立站点，绝不沿用上一站点残留的同标签跳转/弹窗记录
  const prevFlow = rawPrevFlow && (
    !originSiteTarget
    || !rawPrevFlow.originSiteTarget
    || siteTargetsOverlap(rawPrevFlow.originSiteTarget, originSiteTarget)
  ) ? rawPrevFlow : undefined;

  const correlatedChildren = targets.filter((t) => {
    if (isOpenerDescendant(t, originTarget!.targetId, byId, originTarget!.browserContextId)) return true;
    // 若先前已通过真实 openerId 证实该 targetId 为本原页子弹窗（同 browserContextId），
    // 即使外部 IdP 设置了 COOP 导致后续 openerId 被清空，仍对同一已证实 targetId 保持追踪。
    if (
      prevFlow?.activePopupTargetId
      && t.targetId === prevFlow.activePopupTargetId
      && t.targetId !== originTarget!.targetId
      && (!originTarget!.browserContextId || !t.browserContextId || t.browserContextId === originTarget!.browserContextId)
    ) {
      return true;
    }
    return false;
  });
  const uncorrelatedTargetCount = Math.max(0, targets.length - 1 - correlatedChildren.length);

  // 严格校验 FedCM 弹窗必须绑定在已证实的 origin 或唯一关联弹窗上，绝不跨无关标签错配
  const allowedFedCmIds = new Set<string>([originTarget.targetId]);
  if (correlatedChildren.length === 1) allowedFedCmIds.add(correlatedChildren[0]!.targetId);
  const boundFedcm = options.fedcm && allowedFedCmIds.has(options.fedcm.targetId) ? options.fedcm : undefined;

  if (correlatedChildren.length > 1) {
    return finalize({
      phase: "ambiguous",
      originBinding,
      originTarget,
      fedcmProbe,
      ambiguity: {
        reason: "multiple_correlated_popups",
        candidateCount: correlatedChildren.length,
        distinctWindowCount: distinctWindowCount(correlatedChildren),
      },
      uncorrelatedTargetCount,
    });
  }

  if (correlatedChildren.length === 1) {
    const popup = correlatedChildren[0]!;
    const sameOriginAsRoot = Boolean(
      originSiteTarget && !popup.isBlank && matchObservedUrlToSite(popup.sanitizedUrl, originSiteTarget) > 0,
    );
    const sameTrackedPopup = prevFlow?.activePopupTargetId === popup.targetId;
    const prevSawExternalOrBlank = Boolean(sameTrackedPopup && prevFlow?.popupSawExternalOrBlank);

    if (popup.isBlank) {
      const blankDurationMs = tracker ? tracker.recordBlank(popup.targetId, now) : 0;
      tracker?.upsertFlow({
        originTargetId: originTarget.targetId,
        originSiteTarget,
        originSanitizedUrl: originTarget.sanitizedUrl,
        activePopupTargetId: popup.targetId,
        popupSawExternalOrBlank: true,
        sawSameTabExternal: prevFlow?.sawSameTabExternal ?? false,
        updatedAt: now,
      });
      return finalize({
        phase: blankDurationMs >= blankStallMs ? "popup_blank_stalled" : "popup_blank_loading",
        originBinding,
        originTarget,
        correlatedPopup: {
          ...popup,
          correlationProof: "opener",
          originTargetId: originTarget.targetId,
          blankDurationMs,
        },
        ...(boundFedcm ? { fedcm: boundFedcm } : {}),
        fedcmProbe,
        uncorrelatedTargetCount,
      });
    }

    tracker?.clearBlank(popup.targetId);

    if (sameOriginAsRoot && (prevSawExternalOrBlank || isLikelyReturnPath(popup.pathname, originTarget.pathname))) {
      tracker?.upsertFlow({
        originTargetId: originTarget.targetId,
        originSiteTarget,
        originSanitizedUrl: originTarget.sanitizedUrl,
        activePopupTargetId: popup.targetId,
        popupSawExternalOrBlank: true,
        sawSameTabExternal: false,
        updatedAt: now,
      });
      return finalize({
        phase: "returned_to_origin",
        originBinding,
        originTarget,
        correlatedPopup: {
          ...popup,
          correlationProof: "opener",
          originTargetId: originTarget.targetId,
        },
        ...(boundFedcm ? { fedcm: boundFedcm } : {}),
        fedcmProbe,
        returnConfirmation: {
          signal: "popup_navigated_to_origin",
          originSanitizedUrl: originTarget.sanitizedUrl,
          returnSanitizedUrl: popup.sanitizedUrl,
          sessionVerified: false,
        },
        uncorrelatedTargetCount,
      });
    }

    tracker?.upsertFlow({
      originTargetId: originTarget.targetId,
      originSiteTarget,
      originSanitizedUrl: originTarget.sanitizedUrl,
      activePopupTargetId: popup.targetId,
      popupSawExternalOrBlank: !sameOriginAsRoot || prevSawExternalOrBlank,
      sawSameTabExternal: prevFlow?.sawSameTabExternal ?? false,
      updatedAt: now,
    });

    return finalize({
      phase: boundFedcm ? "fedcm_dialog" : "popup_active",
      originBinding,
      originTarget,
      correlatedPopup: {
        ...popup,
        correlationProof: "opener",
        originTargetId: originTarget.targetId,
      },
      ...(boundFedcm ? { fedcm: boundFedcm } : {}),
      fedcmProbe,
      uncorrelatedTargetCount,
    });
  }

  // 无关联子弹窗：检查整页跳转、弹窗关闭回跳、原生 FedCM 或原站稳态
  const originMatchesRootSite = Boolean(
    !originSiteTarget
    || originTarget.isBlank
    || matchObservedUrlToSite(originTarget.sanitizedUrl, originSiteTarget) > 0,
  );

  if (originSiteTarget && !originTarget.isBlank && !originMatchesRootSite) {
    tracker?.upsertFlow({
      originTargetId: originTarget.targetId,
      originSiteTarget,
      originSanitizedUrl: originTarget.sanitizedUrl,
      activePopupTargetId: undefined,
      popupSawExternalOrBlank: false,
      sawSameTabExternal: true,
      updatedAt: now,
    });
    return finalize({
      phase: boundFedcm ? "fedcm_dialog" : "redirecting_same_tab",
      originBinding,
      originTarget,
      ...(boundFedcm ? { fedcm: boundFedcm } : {}),
      fedcmProbe,
      uncorrelatedTargetCount,
    });
  }

  if (prevFlow?.activePopupTargetId && !liveIds.has(prevFlow.activePopupTargetId) && originMatchesRootSite && !originTarget.isBlank) {
    tracker?.upsertFlow({
      originTargetId: originTarget.targetId,
      originSiteTarget,
      originSanitizedUrl: originTarget.sanitizedUrl,
      activePopupTargetId: undefined,
      popupSawExternalOrBlank: false,
      sawSameTabExternal: false,
      updatedAt: now,
    });
    return finalize({
      phase: "returned_to_origin",
      originBinding,
      originTarget,
      ...(boundFedcm ? { fedcm: boundFedcm } : {}),
      fedcmProbe,
      returnConfirmation: {
        signal: "popup_closed_origin_alive",
        originSanitizedUrl: originTarget.sanitizedUrl,
        sessionVerified: false,
      },
      uncorrelatedTargetCount,
    });
  }

  if (prevFlow?.sawSameTabExternal && originMatchesRootSite && !originTarget.isBlank) {
    tracker?.upsertFlow({
      originTargetId: originTarget.targetId,
      originSiteTarget,
      originSanitizedUrl: originTarget.sanitizedUrl,
      activePopupTargetId: undefined,
      popupSawExternalOrBlank: false,
      sawSameTabExternal: false,
      updatedAt: now,
    });
    return finalize({
      phase: "returned_to_origin",
      originBinding,
      originTarget,
      ...(boundFedcm ? { fedcm: boundFedcm } : {}),
      fedcmProbe,
      returnConfirmation: {
        signal: "same_target_returned",
        originSanitizedUrl: originTarget.sanitizedUrl,
        sessionVerified: false,
      },
      uncorrelatedTargetCount,
    });
  }

  tracker?.upsertFlow({
    originTargetId: originTarget.targetId,
    originSiteTarget,
    originSanitizedUrl: originTarget.sanitizedUrl,
    activePopupTargetId: undefined,
    popupSawExternalOrBlank: false,
    sawSameTabExternal: false,
    updatedAt: now,
  });

  if (boundFedcm) {
    return finalize({
      phase: "fedcm_dialog",
      originBinding,
      originTarget,
      fedcm: boundFedcm,
      fedcmProbe,
      uncorrelatedTargetCount,
    });
  }

  return finalize({
    phase: "on_origin",
    originBinding,
    originTarget,
    fedcmProbe,
    uncorrelatedTargetCount,
  });
}

/**
 * 通过只读原始 WebSocket CDP 探测屏幕内浏览器标签/窗口拓扑与按需 FedCM 状态。
 *
 * 复用 wt/432 的原始 WS 探针与 Chrome 159 多窗口崩溃防护，同时修复 QA 报告中的全部问题：
 * - 不走 Playwright（不触发 setInterceptFileChooserDialog，断开不关闭原生弹窗）；
 * - 严格按 sessionId -> targetId 绑定 FedCM 事件，杜绝多标签错配；
 * - 彻底脱敏 FedCM（不保留账号 ID/姓名/邮箱/标题/副标题/查询参数）；
 * - 按需探测：probeFedCm=false 时零额外等待；probeFedCm=true 时仅对已证实目标启用并立刻在首个事件返回。
 */
export async function probeBrowserTargetsOverRawCdp(config: RawCdpProbeConfig): Promise<RawCdpProbeResult> {
  const timeoutMs = config.timeoutMs ?? DEFAULT_RAW_CDP_TIMEOUT_MS;
  const fedcmWaitMs = config.fedcmWaitMs ?? DEFAULT_FEDCM_WAIT_MS;
  config.beforeProbe?.();
  config.signal?.throwIfAborted();

  let ws: WebSocket | undefined;
  let totalTimer: NodeJS.Timeout | undefined;
  let fedcmTimer: NodeJS.Timeout | undefined;

  return await new Promise<RawCdpProbeResult>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      if (totalTimer) clearTimeout(totalTimer);
      if (fedcmTimer) clearTimeout(fedcmTimer);
      config.signal?.removeEventListener("abort", onAbort);
      try { ws?.close(); } catch {}
    };
    const finish = (result: RawCdpProbeResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        config.afterProbe?.();
      } catch (error) {
        reject(error);
        return;
      }
      resolve(result);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    const onAbort = () => fail(config.signal?.reason ?? new Error("操作已中止。"));
    config.signal?.addEventListener("abort", onAbort, { once: true });

    let latestTargets: ObservedBrowserTarget[] = [];
    let latestFedCmProbe: FedCmProbeStatus = config.probeFedCm ? { status: "none" } : { status: "not_requested" };

    totalTimer = setTimeout(() => {
      finish({ targets: latestTargets, fedcmProbe: latestFedCmProbe });
    }, timeoutMs);
    totalTimer.unref?.();

    ws = new WebSocket(config.endpoint, {
      ...(config.headers ? { headers: config.headers } : {}),
      perMessageDeflate: false,
    });

    let nextId = 1;
    const pending = new Map<number, (result: any) => void>();
    const sessionToTarget = new Map<string, ObservedBrowserTarget>();

    const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> =>
      new Promise((res) => {
        const id = nextId++;
        pending.set(id, res);
        if (ws?.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
        } else {
          pending.delete(id);
          res(undefined);
        }
      });

    ws.on("error", () => finish({ targets: latestTargets, fedcmProbe: latestFedCmProbe }));
    ws.on("close", () => finish({ targets: latestTargets, fedcmProbe: latestFedCmProbe }));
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
      if (msg.method === "FedCm.dialogShown" && typeof msg.sessionId === "string") {
        const boundTarget = sessionToTarget.get(msg.sessionId);
        if (!boundTarget) return;
        const parsed = parseSanitizedFedCmDialogShown(msg.params, boundTarget);
        if (parsed) {
          latestFedCmProbe = { status: "detected" };
          finish({ targets: latestTargets, fedcm: parsed, fedcmProbe: latestFedCmProbe });
        }
      }
    });

    ws.once("open", () => {
      void (async () => {
        const targetsRes = await send("Target.getTargets");
        const rawInfos: any[] = Array.isArray(targetsRes?.targetInfos)
          ? targetsRes.targetInfos.filter(
              (t: any) => t?.type === "page" && typeof t.targetId === "string" && !isIgnoredBrowserTargetUrl(String(t.url ?? "")),
            )
          : [];
        const limited = rawInfos.slice(0, MAX_INSPECTED_TARGETS);
        const enriched: RawCdpPageTarget[] = [];
        let missingWindowInfo = false;
        const windowIds = new Set<number>();
        let hasUnopenedTarget = false;

        for (const info of limited) {
          if (settled) return;
          const win = await send("Browser.getWindowForTarget", { targetId: info.targetId });
          const windowId = typeof win?.windowId === "number" ? win.windowId : undefined;
          if (windowId !== undefined) windowIds.add(windowId);
          else missingWindowInfo = true;
          const openerId = typeof info.openerId === "string" && info.openerId ? info.openerId : undefined;
          if (!openerId) hasUnopenedTarget = true;
          enriched.push({
            targetId: info.targetId,
            url: typeof info.url === "string" ? info.url : "",
            ...(openerId ? { openerId } : {}),
            ...(typeof info.browserContextId === "string" && info.browserContextId ? { browserContextId: info.browserContextId } : {}),
            ...(windowId !== undefined ? { windowId } : {}),
            ...(typeof info.attached === "boolean" ? { attached: info.attached } : {}),
          });
        }

        latestTargets = sanitizeRawTargets(enriched);

        if (!config.probeFedCm || !latestTargets.length) {
          latestFedCmProbe = config.probeFedCm ? { status: "skipped", reason: "no_bound_target" } : { status: "not_requested" };
          finish({ targets: latestTargets, fedcmProbe: latestFedCmProbe });
          return;
        }

        // 防护 Chrome 159 多窗口崩溃：当存在多窗口且有独立无 openerId 页面（典型如 FedCM active 模式 IdP login_url 弹窗），
        // 或多目标下无法确定窗口归属时，跳过 FedCm.enable，避免触发 Chromium IdentityRequestDialogController 断言崩溃。
        if (latestTargets.length > 1) {
          if (missingWindowInfo) {
            latestFedCmProbe = { status: "skipped", reason: "window_topology_unknown" };
            finish({ targets: latestTargets, fedcmProbe: latestFedCmProbe });
            return;
          }
          if (windowIds.size > 1 && hasUnopenedTarget) {
            latestFedCmProbe = { status: "skipped", reason: "multi_window_popup_guard" };
            finish({ targets: latestTargets, fedcmProbe: latestFedCmProbe });
            return;
          }
        }

        const selection = config.selectFedCmTargetIds
          ? config.selectFedCmTargetIds(latestTargets)
          : { targetIds: latestTargets.length === 1 ? [latestTargets[0]!.targetId] : [], ...(latestTargets.length > 1 ? { skipReason: "ambiguous_targets" as const } : {}) };

        if (!selection.targetIds.length) {
          latestFedCmProbe = { status: "skipped", reason: selection.skipReason ?? "no_bound_target" };
          finish({ targets: latestTargets, fedcmProbe: latestFedCmProbe });
          return;
        }

        const targetById = new Map(latestTargets.map((t) => [t.targetId, t]));
        let attachedAny = false;
        for (const targetId of selection.targetIds.slice(0, MAX_FEDCM_ATTACH_TARGETS)) {
          if (settled) return;
          const target = targetById.get(targetId);
          if (!target) continue;
          const attached = await send("Target.attachToTarget", { targetId, flatten: true });
          const sid = typeof attached?.sessionId === "string" ? attached.sessionId : undefined;
          if (!sid) continue;
          sessionToTarget.set(sid, target);
          attachedAny = true;
          await send("FedCm.enable", { disableRejectionDelay: false }, sid);
        }

        if (!attachedAny) {
          latestFedCmProbe = { status: "skipped", reason: "no_bound_target" };
          finish({ targets: latestTargets, fedcmProbe: latestFedCmProbe });
          return;
        }

        // Chrome 对已打开的 FedCM 弹窗在 FedCm.enable 后立即补发 dialogShown；仅在按需探测时短等收尾
        fedcmTimer = setTimeout(() => {
          finish({ targets: latestTargets, fedcmProbe: latestFedCmProbe });
        }, fedcmWaitMs);
        fedcmTimer.unref?.();
      })().catch(() => finish({ targets: latestTargets, fedcmProbe: latestFedCmProbe }));
    });
  });
}

/**
 * 从 playwright-cli 输出按需判断是否需要做只读 CDP 状态探测。
 * 普通浏览命令零额外探测、零额外固定延时；仅在出现空白页、多标签、登录/OAuth/FedCM 信号或已有进行中流转时触发。
 */
export function shouldProbeBrowserAuthFromPlaywrightOutput(
  stdout: string,
  tracker?: BrowserAuthTracker,
): PlaywrightProbeTrigger {
  const trimmed = stdout.trim();
  if (!trimmed) return { probeTargets: false, probeFedCm: false };

  const pageUrlMatch = /(?:^|\n)-\s*Page URL:\s*(\S+)/i.exec(trimmed);
  const rawPageUrl = pageUrlMatch?.[1]?.trim();
  const sanitizedPage = rawPageUrl ? sanitizeObservedUrl(rawPageUrl) : undefined;
  const hintSite = sanitizedPage?.origin;

  const hasActiveTransition = tracker?.hasActiveTransition() ?? false;
  const isBlankOutput = Boolean(sanitizedPage?.isBlank) || /\babout:blank\b/i.test(trimmed);
  const tabLines = trimmed.match(/(?:^|\n)-\s*\d+:\s*(?:\(current\)\s*)?\[/g);
  const hasMultiTabOutput = Boolean(tabLines && tabLines.length >= 2) || /###\s*Open tabs/i.test(trimmed);
  const isAuthPageUrl = Boolean(sanitizedPage?.sanitizedUrl && AUTH_URL_HINT_RE.test(sanitizedPage.sanitizedUrl));
  const hasAuthOutputHint = AUTH_OUTPUT_HINT_RE.test(trimmed);

  if (hasActiveTransition) {
    return {
      probeTargets: true,
      probeFedCm: isAuthPageUrl && !isBlankOutput,
      ...(hintSite ? { hintSite } : {}),
      reason: "active_transition",
    };
  }

  if (isBlankOutput) {
    return {
      probeTargets: true,
      probeFedCm: false,
      ...(hintSite ? { hintSite } : {}),
      reason: "blank_page",
    };
  }

  if (hasMultiTabOutput) {
    return {
      probeTargets: true,
      probeFedCm: false,
      ...(hintSite ? { hintSite } : {}),
      reason: "multi_tab",
    };
  }

  if (isAuthPageUrl || hasAuthOutputHint) {
    return {
      probeTargets: true,
      probeFedCm: true,
      ...(hintSite ? { hintSite } : {}),
      reason: isAuthPageUrl ? "auth_page_url" : "auth_output_hint",
    };
  }

  return { probeTargets: false, probeFedCm: false };
}

/** 复用 wt/432 中安全且零延时的纯文本原生界面提示（不含 HTTP 认证、不含未上线的工具名）。 */
export function detectSafePlaywrightNativeHints(stdout: string): string[] {
  const hints: string[] = [];
  if (/Intercepted by Page\.setInterceptFileChooserDialog/i.test(stdout)) {
    hints.push(
      "检测到页面调用了新式 showOpenFilePicker()：Chromium 在 CDP 拦截模式下不支持直接传文件。请改用页面上的普通上传控件（<input type=\"file\">），或说明限制交由用户处理。",
    );
  }
  if (/ENOENT:.*stat\s+['"]\/(?:tmp|data|home)\//i.test(stdout)) {
    hints.push(
      "playwright-cli upload 读取的是 Hob 本机路径，不是云桌面容器内路径。容器内的文件请先用 desktop_files(action=\"pull\") 拉到本机，再用本机路径调用 upload。",
    );
  }
  return hints;
}

/** 将只读观察结果格式化为简明、脱敏的中文状态摘要（可供 login 或调用方直接展示给助手）。 */
export function formatBrowserAuthObservation(obs: BrowserAuthObservation): string {
  const originUrl = obs.originTarget?.sanitizedUrl ?? "未知原页";
  const popupUrl = obs.correlatedPopup?.sanitizedUrl ?? "未知弹窗";

  switch (obs.phase) {
    case "idle":
      return obs.totalTargetCount === 0
        ? "当前屏幕没有打开的网页。"
        : `当前未找到与目标原站关联的登录窗口或跳转（当前共 ${obs.totalTargetCount} 个页面）。`;

    case "on_origin": {
      const guardNote = obs.fedcmProbe.status === "skipped" && obs.fedcmProbe.reason === "multi_window_popup_guard"
        ? `；检测到另有独立浏览器窗口（共 ${obs.uncorrelatedTargetCount} 个未证实关联页面），已跳过原生 FedCM 探测以避免多窗口异常，请勿跨窗口猜测。`
        : "";
      return `当前停留在原站 ${originUrl}，暂无已证实的关联弹窗、跨站跳转或原生 FedCM 选择框${guardNote}`;
    }

    case "redirecting_same_tab":
      return `原页面已同页跳转至 ${originUrl}（同标签流转）。请按当前页面继续检查，或在需要凭据/确认时调用 login，不要误判为已登录。`;

    case "popup_blank_loading": {
      const sec = Math.max(0, Math.round((obs.correlatedPopup?.blankDurationMs ?? 0) / 1000));
      return `已证实原站 ${originUrl} 打开了关联弹窗（当前为空白页 about:blank，已等待约 ${sec} 秒，正在跳转中）。请稍候再观察弹窗地址变化，不要重复点击登录按钮或切到无关窗口。`;
    }

    case "popup_blank_stalled": {
      const sec = Math.max(1, Math.round((obs.correlatedPopup?.blankDurationMs ?? 0) / 1000));
      return `已证实原站 ${originUrl} 打开的关联弹窗持续停留在空白页 about:blank（约 ${sec} 秒），尚未完成跳转。请先核实原页面是否仍在等待或报错，再决定安全重试或交由用户处理，保留原页面不要盲目切换无关窗口。`;
    }

    case "popup_active":
      return `已证实原站 ${originUrl} 关联的外部登录弹窗已打开：${popupUrl}（已通过 opener 关联证实）。请在该关联弹窗内查看下一步，涉及账号/密码/验证码/授权确认时使用受信任登录入口（login），未获用户批准前不要自动选号或绕过验证。`;

    case "fedcm_dialog": {
      const f = obs.fedcm;
      const idpText = f?.idpOrigins.length ? `，身份提供方=${f.idpOrigins.join("、")}` : "";
      const countText = f ? `，可选账号数=${f.accountCount}` : "";
      return `已证实页面 ${f?.sanitizedUrl ?? originUrl} 正在显示浏览器原生 FedCM 弹窗（类型=${f?.dialogType ?? "AccountChooser"}${countText}${idpText}）。DOM 快照看不到该原生弹窗，请通过受信任登录入口或由用户在云桌面确认选择，不要在未获批准时自动选号或绕过验证。`;
    }

    case "returned_to_origin": {
      const rc = obs.returnConfirmation;
      const detail = rc?.signal === "popup_navigated_to_origin"
        ? `关联登录弹窗已回跳到原站（${rc.returnSanitizedUrl ?? originUrl}）`
        : rc?.signal === "popup_closed_origin_alive"
          ? `关联登录弹窗已关闭，原站页面仍在（${rc.originSanitizedUrl}）`
          : `原页面已从外部登录页回跳到原站（${rc?.originSanitizedUrl ?? originUrl}）`;
      return `${detail}。注意：回跳仅证实窗口/跳转已返回原站，尚未证明登录成功或账号一致；请先核实原页面登录态与目标账号后再继续业务操作。`;
    }

    case "ambiguous": {
      const reasonText = obs.ambiguity?.reason === "multiple_correlated_popups"
        ? `原站同时关联了 ${obs.ambiguity.candidateCount} 个弹窗`
        : obs.ambiguity?.reason === "multiple_unclear_pages"
          ? `存在 ${obs.ambiguity.candidateCount} 个不明目的的页面（分布于 ${obs.ambiguity.distinctWindowCount || 1} 个窗口）且缺少唯一关联证明`
          : `存在 ${obs.ambiguity?.candidateCount ?? 2} 个候选原站页面（分布于 ${obs.ambiguity?.distinctWindowCount ?? 1} 个窗口）且缺少唯一关联证明`;
      return `检测到多窗口/多标签歧义（${reasonText}）。已停止猜测与填写，也未扩大授权，请先明确目标标签或关闭多余窗口，避免跨窗口预授权、误点或误填。`;
    }
  }
}

/** 仅在存在可行动状态时生成附在 playwright-cli 输出尾部的脱敏提示；普通稳态返回 undefined。 */
export function formatBrowserAuthHint(
  obs: BrowserAuthObservation,
  extraNativeHints: string[] = [],
  tracker?: BrowserAuthTracker,
): string | undefined {
  const lines = [...extraNativeHints];
  const isActionablePhase =
    obs.phase === "redirecting_same_tab"
    || obs.phase === "popup_blank_loading"
    || obs.phase === "popup_blank_stalled"
    || obs.phase === "popup_active"
    || obs.phase === "fedcm_dialog"
    || obs.phase === "returned_to_origin"
    || obs.phase === "ambiguous"
    || (obs.fedcmProbe.status === "skipped" && obs.fedcmProbe.reason === "multi_window_popup_guard");

  if (isActionablePhase) {
    const dedupKey = [
      obs.phase,
      obs.originTarget?.targetId ?? "",
      obs.originTarget?.sanitizedUrl ?? "",
      obs.correlatedPopup?.targetId ?? "",
      obs.correlatedPopup?.sanitizedUrl ?? "",
      obs.fedcm?.dialogType ?? "",
      obs.fedcm?.accountCount ?? "",
      obs.returnConfirmation?.signal ?? "",
      obs.ambiguity?.reason ?? "",
      obs.fedcmProbe.status === "skipped" ? obs.fedcmProbe.reason : "",
    ].join("|");
    if (!tracker || tracker.shouldEmitHint(dedupKey)) {
      lines.push(obs.summaryText);
    }
  } else {
    tracker?.resetHintKey();
  }

  if (!lines.length) return undefined;
  return `\n[Hob 浏览器状态观察]\n${lines.map((line) => `- ${line}`).join("\n")}\n`;
}

/**
 * Playwright Page[] 层面的安全窗口解析器：
 * - 支持通过真实 page.opener() 证明弹窗与原页的关联；
 * - 多候选且缺少唯一证明时默认返回 ambiguous（不猜窗口、不跨窗口预授权）；
 * - 供 login / passkey 及 DesktopToolSession.openCorrelatedPage 使用。
 */
export async function resolveLoginPage(
  pages: Page[],
  options: ResolveLoginPageOptions = {},
): Promise<ResolveLoginPageResult> {
  if (!pages.length) return { status: "none", reason: "no_pages" };

  const rejectAmbiguous = options.rejectAmbiguous ?? true;
  const followCorrelatedPopup = options.followCorrelatedPopup ?? false;
  const siteTarget = parseObservedSiteTarget(options.site);
  const originSiteTarget = parseObservedSiteTarget(options.originSite);

  const pageSet = new Set(pages);
  const identityByPage = new Map<Page, PageTargetIdentity>();
  const pageByTargetId = new Map<string, Page>();
  if (options.inspectTargetIdentity) {
    for (const page of pages) {
      const id = await options.inspectTargetIdentity(page).catch(() => undefined);
      if (id?.targetId) {
        identityByPage.set(page, id);
        pageByTargetId.set(id.targetId, page);
      }
    }
  }
  const openerMap = new Map<Page, Page | null>();
  for (const page of pages) {
    const cdpOpenerId = identityByPage.get(page)?.openerId;
    const cdpOpener = cdpOpenerId ? (pageByTargetId.get(cdpOpenerId) ?? null) : null;
    if (cdpOpener && cdpOpener !== page) {
      openerMap.set(page, cdpOpener);
      continue;
    }
    let opener: Page | null = null;
    if (typeof page.opener === "function") {
      try {
        const candidate = await page.opener();
        opener = candidate && pageSet.has(candidate) ? candidate : null;
      } catch {
        opener = null;
      }
    }
    openerMap.set(page, opener);
  }

  const isOpenerChildOf = (child: Page, root: Page): boolean => {
    if (child === root) return false;
    const visited = new Set<Page>([child]);
    let cursor = openerMap.get(child) ?? null;
    while (cursor) {
      if (cursor === root) return true;
      if (visited.has(cursor)) return false;
      visited.add(cursor);
      cursor = openerMap.get(cursor) ?? null;
    }
    return false;
  };

  const matchPage = (page: Page, target: SiteTarget): { main: 0 | 1 | 2; frame: 0 | 1 | 2 } => {
    const main = matchObservedUrlToSite(page.url(), target);
    let frame: 0 | 1 | 2 = 0;
    if (typeof page.frames === "function") {
      const mainFrame = typeof page.mainFrame === "function" ? page.mainFrame() : undefined;
      for (const f of page.frames()) {
        if (mainFrame && f === mainFrame) continue;
        const score = matchObservedUrlToSite(f.url(), target);
        if (score > frame) frame = score;
      }
    }
    return { main, frame };
  };

  // 解析原页（如提供 originPage 或 originSite）
  let originPage: Page | undefined = options.originPage && pageSet.has(options.originPage) ? options.originPage : undefined;
  if (!originPage && originSiteTarget) {
    const scored = pages.map((p) => ({ page: p, ...matchPage(p, originSiteTarget) }));
    const tier =
      scored.filter((s) => s.main === 2).length ? scored.filter((s) => s.main === 2)
      : scored.filter((s) => s.main === 1).length ? scored.filter((s) => s.main === 1)
      : scored.filter((s) => s.frame === 2).length ? scored.filter((s) => s.frame === 2)
      : scored.filter((s) => s.frame === 1);
    const tierSet = new Set(tier.map((s) => s.page));
    const roots = tier.filter((s) => {
      const op = openerMap.get(s.page);
      return !op || !tierSet.has(op);
    });
    if (roots.length === 1) {
      originPage = roots[0]!.page;
    } else if (roots.length > 1 && rejectAmbiguous) {
      return { status: "ambiguous", reason: "multiple_origin_pages", candidateCount: roots.length };
    }
  }

  const pickByFocus = async (pool: Page[]): Promise<Page> => {
    if (pool.length === 1 || !options.inspectVisibility) return pool.at(-1)!;
    const states: Array<{ page: Page; focus: boolean; visible: boolean }> = [];
    for (const page of pool) {
      const vis = await options.inspectVisibility(page).catch(() => ({ focus: false, visible: false }));
      states.push({ page, ...vis });
    }
    return (
      states.find((s) => s.focus)?.page
      ?? states.find((s) => s.visible)?.page
      ?? states.at(-1)!.page
    );
  };

  if (siteTarget) {
    const scored = pages.map((p) => ({ page: p, ...matchPage(p, siteTarget) }));
    const tiers: Array<{ kind: "origin_exact" | "origin_base" | "origin_frame"; items: Page[] }> = [
      { kind: "origin_exact", items: scored.filter((s) => s.main === 2).map((s) => s.page) },
      { kind: "origin_base", items: scored.filter((s) => s.main === 1).map((s) => s.page) },
      { kind: "origin_frame", items: scored.filter((s) => s.frame === 2).map((s) => s.page) },
      { kind: "origin_frame", items: scored.filter((s) => s.frame === 1).map((s) => s.page) },
    ];

    for (const tier of tiers) {
      if (!tier.items.length) continue;

      // 如果调用方给出了原页，且目标站点与原页不同，优先用真实 opener 证明来消歧（若原页自身已同页跳转至该站点则直接命中原页）
      if (originPage && (!originSiteTarget || !siteTargetsOverlap(siteTarget, originSiteTarget))) {
        if (tier.items.includes(originPage)) {
          return { status: "matched", page: originPage, matchKind: tier.kind, correlationProof: "same_target" };
        }
        const provedPopups = tier.items.filter((p) => isOpenerChildOf(p, originPage!));
        if (provedPopups.length === 1) {
          return { status: "matched", page: provedPopups[0]!, matchKind: "correlated_popup", correlationProof: "opener" };
        }
        if (provedPopups.length > 1 && rejectAmbiguous) {
          return { status: "ambiguous", reason: "multiple_correlated_popups", candidateCount: provedPopups.length };
        }
        if (tier.items.length > 1 && rejectAmbiguous) {
          return { status: "ambiguous", reason: "multiple_site_matches", candidateCount: tier.items.length };
        }
        // 单一匹配页但无 opener 证明：当明确要求原页关联时，不把无关同域页面伪装为关联弹窗
        if (originPage && tier.items.length === 1 && !isOpenerChildOf(tier.items[0]!, originPage)) {
          return { status: "none", reason: "no_matching_page" };
        }
      }

      // 目标站点就是原站：过滤回跳子弹窗，再检查是否仍有多个独立原站页
      const tierSet = new Set(tier.items);
      const roots = tier.items.filter((p) => {
        const op = openerMap.get(p);
        return !op || !tierSet.has(op);
      });

      if (roots.length === 1) {
        const root = roots[0]!;
        if (followCorrelatedPopup) {
          const children = pages.filter((p) => isOpenerChildOf(p, root));
          if (children.length === 1) {
            return { status: "matched", page: children[0]!, matchKind: "correlated_popup", correlationProof: "opener" };
          }
          if (children.length > 1 && rejectAmbiguous) {
            return { status: "ambiguous", reason: "multiple_correlated_popups", candidateCount: children.length };
          }
        }
        return { status: "matched", page: root, matchKind: tier.kind, correlationProof: "same_target" };
      }

      if (roots.length > 1 && rejectAmbiguous) {
        return { status: "ambiguous", reason: "multiple_origin_pages", candidateCount: roots.length };
      }

      return { status: "matched", page: await pickByFocus(roots), matchKind: tier.kind };
    }

    // 未在页面直接匹配到 site，但若 originPage 存在且允许跟随唯一已证实关联弹窗
    if (originPage && followCorrelatedPopup) {
      const children = pages.filter((p) => isOpenerChildOf(p, originPage!));
      if (children.length === 1) {
        return { status: "matched", page: children[0]!, matchKind: "correlated_popup", correlationProof: "opener" };
      }
      if (children.length > 1 && rejectAmbiguous) {
        return { status: "ambiguous", reason: "multiple_correlated_popups", candidateCount: children.length };
      }
    }

    return { status: "none", reason: "no_matching_page" };
  }

  if (originPage) {
    if (followCorrelatedPopup) {
      const children = pages.filter((p) => isOpenerChildOf(p, originPage!));
      if (children.length === 1) {
        return { status: "matched", page: children[0]!, matchKind: "correlated_popup", correlationProof: "opener" };
      }
      if (children.length > 1 && rejectAmbiguous) {
        return { status: "ambiguous", reason: "multiple_correlated_popups", candidateCount: children.length };
      }
    }
    return { status: "matched", page: originPage, matchKind: "origin_exact", correlationProof: "same_target" };
  }

  if (pages.length === 1) {
    return { status: "matched", page: pages[0]!, matchKind: "single_page", correlationProof: "same_target" };
  }

  if (rejectAmbiguous) {
    return { status: "ambiguous", reason: "multiple_origin_pages", candidateCount: pages.length };
  }

  return { status: "matched", page: await pickByFocus(pages), matchKind: "focused_fallback" };
}
