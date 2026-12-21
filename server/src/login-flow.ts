import { createHash } from "node:crypto";
import { origin as reportUrl, pageInfo, describePage, type PageInfo } from "./desktop-browser-observe.ts";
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

export type LoginPageInfoLike = PageInfo;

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

const TAKEOVER_GRACE_MS = 300;
function nowIso(): string {
  return new Date().toISOString();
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

  const { pageDocId, frameDocId } = cdpMeta;
  const textHash = targetFrame && (!info.selected || info.selected.unsafe || (!info.selected.nativeSubmitSafe && info.blocked !== undefined) || !info.selected.fields.some(f => f.editable))
    ? hashOpaque(String(await targetFrame.evaluate(pageFunction(() => document.body?.innerText ?? "")))) : "";
  const formSignature = hashOpaque((info.selected?.signature ?? "") + textHash);
  const detectedAccount = normalizeAccountValue(info.selected?.account);
  const isLockedAccount = Boolean(detectedAccount);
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

export async function runLoginStep(params: {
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
  onSubmit: (scope: string, username: string, binding: LoginTargetBinding) => void;
}): Promise<LoginFlowRunResult> {
  const { runtime, assistantId, screenId, candidate, host, authorization, targetBinding: expected, ownerJobId } = params;
  const active = registerActiveLoginFlow(runtime, { screenId, approvalId: params.approvalId, jobId: ownerJobId });
  const desktop = new DesktopToolSession(runtime, assistantId, false, undefined, false, undefined, undefined, {screenId, ownerJobId});
  function check() {
    active.controller.signal.throwIfAborted();
    params.assertScreenUnchanged?.();
    if (runtime.desktopControl?.state("", screenId).taken) throw new LoginFlowAbortError("user_takeover", "用户正在接管云桌面。");
  }
  try {
    check();
    const options = { targetId: expected?.targetId, rejectSameHostAmbiguity: true, inSubframe: expected?.inSubframe,
      sameHostOrigins: [expected?.pageOrigin, expected?.frameOrigin, host].filter((s): s is string => !!s) };
    return await desktop.withCurrentPage(async page => {
      let bound = expected;
      const verify = async () => {
        check();
        await assertBoundPageExclusive(page, { ...options, site: params.expectedUrl ?? host });
        const info = await pageInfo(page, expected);
        const live = await captureTargetBinding(page, info);
        verifyTargetConsistency({ expectedBinding: bound, live, expectedUsername: params.expectedUsername });
        bound ??= live.binding;
        const match = matchCandidateUris(candidate.uris, info.url);
        if (!match || displayHostOf(info.url) !== host || !info.selected || info.blocked || !live.binding.frameDocId) {
          throw new LoginTargetMismatchError("target_changed", "页面、表单或登录区域已变化，已停止填写。");
        }
        check();
        return { info, scope: match.scope };
      };
      const { info, scope } = await verify();
      const otp = expected?.expectedKind === "totp" || expected?.expectedKind === "password_totp";
      const password = info.passwordIndex !== undefined;
      const withUser = info.usernameIndex !== undefined;
      const step = otp ? password ? "password_totp" : "totp" : password ? "password" : "username";
      if (otp !== (info.otpIndex !== undefined) || (withUser || password) && authorization.allowPassword === false ||
          otp && (!authorization.allowTotp || !candidate.hasTotp || !runtime.plugins.fillsTotp(candidate.provider))) throw Error("本次批准不包含所需登录方式。");
      const secret = password || otp ? await params.credentials() : {username: params.expectedUsername || "", password:""};
      assertCredentialAccountMatches(params.expectedUsername, secret.username);
      if (password && !secret.password || withUser && !secret.username || otp && !secret.totp) throw Error("所选条目缺少本步所需凭据。");
      const code = otp ? (await totpCode(secret.totp!)).code : "";
      rememberFilledSecret(runtime, screenId, secret.password, code);
      const frame = requireFrameOf(page, info);
      for (const [index, value, kind] of [[info.usernameIndex,secret.username,"user"],[info.passwordIndex,secret.password,"password"],[info.otpIndex,code,"code"]] as const) {
        if (index === undefined) continue;
        const current = (await verify()).info;
        const field = current.inputs.find(f=>f.index === index);
        if (!field || otp && !runtime.plugins.fillsTotp(candidate.provider)) throw Error("字段或代填设置已改变。");
        const filled = await frame.evaluate(pageFunction(({index, ref, value, kind, formRef, hasForm}: {index:number; ref?:string; value:string; kind:string; formRef:string; hasForm:boolean}) => {
          const el = document.querySelectorAll("input")[index];
          const nodes = (document as Document & {__hobLoginNodes?: WeakMap<Element,string>}).__hobLoginNodes;
          const container = el?.form ?? document.documentElement;
          if (!el || (el.form !== null) !== hasForm || nodes?.get(container) !== formRef || nodes.get(el) !== ref || !el.isConnected || !el.getClientRects().length || getComputedStyle(el).visibility !== "visible" || el.closest("[inert]") || el.matches(":disabled") || el.readOnly || (kind === "password") !== (el.type === "password")) return false;
          if (kind === "user" && el.value && el.value.trim().toLowerCase() !== value.toLowerCase()) return false;
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(el,value);
          el.dispatchEvent(new Event("input", {bubbles:true}));
          el.dispatchEvent(new Event("change", {bubbles:true}));
          return el.value === value;
        }), {index, ref:field.ref, value, kind, formRef:current.selected!.ref, hasForm:current.selected!.hasForm}).catch(() => false);
        if (!filled) throw Error("字段已变化或没填上，未提交。");
      }
      let submitted = false;
      const statuses: number[] = [];
      let leftOrigin = false;
      if (authorization.autoSubmit && !expected?.fillOnly && info.submitMode === "native") {
        const current = (await verify()).info;
        if (current.submitMode === "native") {
          const selected = current.selected!;
          const button = expected?.submitter ?? selected.submitters[0]?.ref;
          page.on("request", request => {
            if (!request.isNavigationRequest()) return;
            // Redirects can cross origins without committing an intermediate document.
            try {
              const source = request.frame();
              if (source === frame && reportUrl(request.url()) !== reportUrl(info.url)) leftOrigin = true;
              if (source === page.mainFrame() && reportUrl(request.url()) !== reportUrl(info.pageUrl)) leftOrigin = true;
            } catch { leftOrigin = true; }
          });
          page.on("response", res => {
            const request = res.request();
            if (request.serviceWorker() || !["document", "fetch", "xhr"].includes(request.resourceType())) return;
            if (request.frame() === frame) statuses.push(res.status());
          });
          page.on("framenavigated", f => { if (f === frame && reportUrl(f.url()) !== reportUrl(info.url)) leftOrigin = true; });
          submitted = await frame.evaluate(pageFunction(({formRef, button}: {formRef:string;button?:string}) => {
            const nodes = (document as Document & {__hobLoginNodes?:WeakMap<Element,string>}).__hobLoginNodes;
            const form = Array.from(document.forms).find(f => nodes?.get(f) === formRef);
            const b = Array.from(document.querySelectorAll<HTMLButtonElement|HTMLInputElement>("button,input")).find(el=>nodes?.get(el)===button);
            if (!form || !b || b.form !== form || b.type !== "submit" || b.matches(":disabled,[aria-disabled=true]") || b.formNoValidate || form.noValidate) return false;
            const action = b.hasAttribute("formaction") ? b.formAction : form.action;
            const target = b.getAttribute("formtarget") ?? form.getAttribute("target") ?? document.querySelector("base")?.target;
            if (URL.parse(action)?.origin !== location.origin || (b.hasAttribute("formmethod") ? b.formMethod : form.method).toLowerCase() !== "post" || target && target !== "_self") return false;
            let seen = false;
            const listener = () => {seen=true;};
            form.addEventListener("submit",listener,true);
            try { HTMLFormElement.prototype.requestSubmit.call(form,b); } finally { form.removeEventListener("submit",listener,true); }
            return seen;
          }), {formRef:selected.ref,button}).catch(()=>false);
          if (submitted) await new Promise(resolve=>setTimeout(resolve,450));
        }
      }
      check();
      const error = statuses.find(s=>s>=400);
      const flow: LoginFlowState = { phase:error ? "failed" : submitted ? "submitted" : "needs_assistant", host, updatedAt:nowIso(),
        reason:error ? "site_rejected" : !submitted ? "filled_only" : otp ? "totp_submitted" : password ? "password_submitted" : "username_submitted",
        ...(error ? {siteError:"HTTP "+error} : {}),steps:[step] };
      let next = "";
      if (!page.isClosed()) {
        const after = await pageInfo(page).catch(()=>undefined);
        if (after) {
          flow.pageUrl = reportUrl(after.pageUrl);
          if (leftOrigin || reportUrl(info.url) !== reportUrl(after.url)) {
            flow.phase = "needs_assistant";
            flow.reason = "origin_changed";
          }
          next = describePage(after);
          if (submitted && !leftOrigin && !error && bound && after.selected && after.url &&
              reportUrl(info.url) === reportUrl(after.url) && reportUrl(info.pageUrl) === reportUrl(after.pageUrl)) {
            const live = await captureTargetBinding(page,after);
            if (live.binding.frameId === bound.frameId && live.binding.frameDocId && live.binding.formSignature !== bound.formSignature) {
              verifyTargetConsistency({expectedBinding:bound,live,expectedUsername:secret.username,allowForwardStep:true});
              check();
              params.onSubmit(scope,secret.username,live.binding);
            }
          }
        }
      }
      const notSubmittedHint = info.submitMode === "assistant" && authorization.autoSubmit && !expected?.fillOnly
        ? "（当前为无原生 POST 提交或非标准表单，未自动提交）请检查页面后点击对应的登录/提交按钮，再核对原站登录状态、账号和下一步。"
        : "。请检查页面后点击对应的登录/提交按钮，再核对原站登录状态、账号和下一步。";
      const text = submitted
        ? "已提交" + step + "。HTTP " + (statuses.join(",") || "未知") + "。核对原站登录状态、账号和下一步。" + next
        : "已填写，未提交" + step + notSubmittedHint + next;
      return {kind:password?"filled":otp?"totp":"username",host,scope,username:secret.username,text,flow,steps:[step]};
    }, params.expectedUrl ?? host, options);
  } catch (error) {
    if ((error as {code?:string}).code === "LOGIN_TARGET_CHANGED") throw new LoginTargetMismatchError("target_changed", "原登录标签页已变化或有多个同域窗口，已停止操作。");
    if (error instanceof LoginFlowAbortError) return {kind:"filled",host,scope:host,username:"",steps:[],text:error.message,flow:{phase:"cancelled",reason:error.reason,updatedAt:nowIso()}};
    throw error;
  } finally { active.dispose(); await desktop.dispose(); }
}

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
  const { page, expectedHost:host, httpErrors } = params;
  if (typeof page.evaluate === "function") await new Promise(resolve=>setTimeout(resolve,params.timeoutMs ?? 650));
  const status = httpErrors.find(e => e.status >= 400)?.status;
  const pageUrl = reportUrl(page.url?.() ?? params.beforeUrl);
  return status ? {phase:"failed", reason:"site_rejected",host,pageUrl,httpStatus:status,siteError:"HTTP "+status}
    : {phase:"submitted",reason:"passkey_asserted",host,pageUrl};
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
      const host = displayHostOf(afterInfo.url) ?? expectedHost;
      const still = afterInfo.passwordIndex !== undefined || afterInfo.otpIndex !== undefined;
      return {completed:false, flow:{phase:"needs_assistant",reason:still?"still_on_login_page":"user_reported_done",host,pageUrl:reportUrl(afterInfo.pageUrl),updatedAt:nowIso()},
        reply:"用户已交还云桌面。请复查当前页面和账号，再继续原任务。"+describePage(afterInfo)};
    }, expectedHost ?? site);
  } catch (error) {
    const flow: LoginFlowState = {
      phase: "submitted",
      reason: "recheck_unavailable",
      ...(expectedHost ? { host: expectedHost } : {}),
      updatedAt: nowIso(),
    };
    return {
      completed: false,
      flow,
      reply: "用户已交还，但未能复查页面，请检查原站和账号。",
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
