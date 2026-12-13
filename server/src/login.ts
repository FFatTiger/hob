import type { Frame, Page } from "playwright-core";
import { t } from "../../shared/i18n.ts";
import type { Approval, ApprovalOption, FillLoginApproval, FillLoginCandidate, LoginAutoEntry, LoginEntryApproval, PasskeyCredential, Place } from "../../shared/types.ts";
import type { HobRuntime } from "./runtime.ts";
import { desktopProfile, DesktopToolSession, openDesktopBrowserScreen, pageFunction, rememberFilledSecret } from "./desktop-tools.ts";
import { readLoginAuto, saveLoginAuto } from "./login-auto.ts";
import {
  canUseForPasskeyLogin,
  canUseForPasswordLogin,
  canUseForTotpLogin,
  clearLoginSuccessCache,
  formatUnavailableNote,
  groupFillCandidates,
  queryCredentialCandidates,
  rememberLoginSuccess,
  resolveEntryProvider,
  selectEntryProviders,
  summarizeInapplicablePasswordCandidates,
  summarizeQueryFailure,
  summarizeRequestedProviderFailure,
  type CredentialQueryIntent,
  type CredentialQueryOptions,
  type CredentialQueryResult,
} from "./login-credentials.ts";
import { PasskeySession, fromCdpCredential, passkeyWaitMs, trackPasskeySession, type PasskeyOutcome } from "./passkey.ts";
import { totpCode } from "./totp.ts";
import {
  credentialUriText,
  displayHostOf,
  hostsMatch,
  matchCandidateUris,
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

/** login 工具的说明（单聊、群和任务同一句）：只写做什么、参数怎么填。有凭据插件时 Hob 看过页面和密码管理器以后决定出哪张卡。 */
export const LOGIN_DESCRIPTION = "登录云桌面浏览器里当前打开的网站，先打开网站的登录页再调用。用户的密码管理器里存了这个网站的账号时，Hob 核对网址、请用户批准后，把账号和密码直接填进页面；没存的，请用户在卡片上填一次，存进密码管理器再填；页面要扫码、第三方账号这类只能用户本人完成的，请用户在云桌面里自己登录；网站要两步验证码的也交给 login：密码管理器里存了两步验证密钥、插件开了「代填两步验证码」时 Hob 算出验证码填好，填不了时出卡请用户自己填，卡上写明原因。网站要用通行密钥或安全密钥登录的也交给 login：密码管理器里存了这条登录的通行密钥、插件开了「使用通行密钥」时 Hob 出批准卡，批准后把通行密钥挂到页面上，你点登录或验证按钮，网站发起验证时由 Hob 回应，验证完 Hob 把通行密钥摘掉；没存通行密钥或没开开关时出卡请用户自己登录，卡上写明原因。密码不经过你。填好以后由你点登录按钮；分两步的登录页（先填用户名、点下一步才出密码框），点完下一步再调一次。site 写网站网址或名称，比如 forum.example.net 或「Example 论坛」；同一个网站存了几个账号时，account 写要用的用户名或邮箱，不确定就不填，用户在卡上选；reason 一句话写为什么要登录，显示在卡上；self 填 true 时不填账号，直接请用户在云桌面里自己登录。";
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
export type FillLoginResult = { kind: "filled" | "username" | "totp"; host: string; scope: string; username: string; text: string };
export interface LoginDesktopTarget {
  screenId?: string;
  ownerJobId?: string;
  place?: Place;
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

/**
 * 当前页面的登录框。跨域的进程外 iframe 也要看：url / host / port 都是装着登录框的那个 frame 的（密码只会进这个 frame），
 * pageUrl 是最外层页面；frameUrl + frameOrdinal 用来在填写时找回同一个 frame，inputs 的下标也按那个 frame 算。
 */
export type PageInfo = { url: string; pageUrl: string; host: string; port: string; frameUrl: string; frameOrdinal: number; inputs: InputInfo[]; usernameIndex?: number; passwordIndex?: number; otpIndex?: number };
export type InputInfo = { index: number; type: string; autocomplete: string; name: string; id: string; value: string; beforePassword: boolean };

/** 登录备注的长度上限（录入卡、抓到的登录、插件详情页共用）。 */
export const MAX_LOGIN_NOTES = 2000;

const RECENT_MS = 10 * 60 * 1000;
/** 10 分钟内批准过（或两步登录填过用户名）的屏幕 + 提供者条目 + 匹配作用域 → 到期时间 */
const recentAllowed = new WeakMap<HobRuntime, Map<string, number>>();
/** 同一个屏幕对同一站点报过「没有账号密码框」的时间：10 分钟内第二次就不再回这句话，改出自己登录卡 */
const noFieldsSeen = new WeakMap<HobRuntime, Map<string, number>>();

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

/** 删屏或归档助手时清掉该屏幕的短时登录复用、无框缓存与上次成功来源提示，避免内存残留。 */
export function clearLoginScreenCache(runtime: HobRuntime, screenId: string): void {
  const prefix = `${screenId}:`;
  for (const store of [recentAllowed.get(runtime), noFieldsSeen.get(runtime)]) {
    if (!store) continue;
    for (const key of [...store.keys()]) {
      if (key.startsWith(prefix)) store.delete(key);
    }
  }
  clearLoginSuccessCache(runtime, screenId);
}

function desktopSessionOptions(screenId: string, ownerJobId?: string): { screenId: string; ownerJobId?: string } {
  return ownerJobId ? { screenId, ownerJobId } : { screenId };
}

function candidateKey(candidate: Pick<FillLoginCandidate, "provider" | "id">): string {
  return `${candidate.provider}:${candidate.id}`;
}

function recentKey(screenId: string, candidate: Pick<FillLoginCandidate, "provider" | "id">, scope: string, username = ""): string {
  return `${screenId}:${candidateKey(candidate)}:${username.trim().toLowerCase()}:${scope}`;
}

function autoFor(home: string, candidate: FillLoginCandidate, scope: string): LoginAutoEntry | undefined {
  return readLoginAuto(home).find((entry) => entry.provider === candidate.provider && entry.itemId === candidate.id && entry.host === scope && entry.username === candidate.username);
}

function markRecent(runtime: HobRuntime, screenId: string, candidate: Pick<FillLoginCandidate, "provider" | "id">, scope: string, username = ""): void {
  let entries = recentAllowed.get(runtime);
  if (!entries) recentAllowed.set(runtime, entries = new Map());
  entries.set(recentKey(screenId, candidate, scope, username), Date.now() + RECENT_MS);
}

/** 通行密钥的批准卡答了「这次允许」或「以后都允许」以后记下来：和填密码一样，10 分钟内、「以后都允许」的网站不再问（独立屏不写跨屏以后都允许）。 */
export function rememberPasskeyApproval(runtime: HobRuntime, candidate: FillLoginCandidate, scope: string, always: boolean, screenId: string): void {
  const isolated = isIsolatedScreen(runtime, screenId);
  if (always && !isolated) saveLoginAuto(runtime.home, { provider: candidate.provider, itemId: candidate.id, host: scope, username: candidate.username });
  markRecent(runtime, screenId, candidate, scope, candidate.username);
}

function recentFor(runtime: HobRuntime, screenId: string, candidate: Pick<FillLoginCandidate, "provider" | "id" | "username">, scope: string): boolean {
  const entries = recentAllowed.get(runtime);
  const key = recentKey(screenId, candidate, scope, candidate.username);
  const until = entries?.get(key) ?? 0;
  if (until < Date.now()) entries?.delete(key);
  return until >= Date.now();
}

/** 这是不是这块屏幕 10 分钟内第二次在同一站点上找不到账号密码框：第一次只记下，第二次才算 */
function noFieldsAgain(runtime: HobRuntime, screenId: string, siteHost: string): boolean {
  let entries = noFieldsSeen.get(runtime);
  if (!entries) noFieldsSeen.set(runtime, entries = new Map());
  const key = `${screenId}:${siteHost}`;
  const until = entries.get(key) ?? 0;
  entries.set(key, Date.now() + RECENT_MS);
  return until >= Date.now();
}

/** 页面的 frame，最外层在前；frameOrdinal 就是在这个顺序里的位置（同一个网址出现几次也能对回去）。 */
function orderedFrames(page: Page): Frame[] {
  const main = page.mainFrame();
  return [main, ...page.frames().filter((frame) => frame !== main)];
}

/** 按 PageInfo 记下的 frameUrl + frameOrdinal 找回同一个 frame；找不到就退回最外层。 */
export function frameOf(page: Page, info: Pick<PageInfo, "frameUrl" | "frameOrdinal">): Frame {
  const frames = orderedFrames(page);
  const same = frames.filter((frame) => frame.url() === info.frameUrl);
  return same[info.frameOrdinal] ?? frames[0]!;
}

/** 在一个 frame 里按 PageInfo 的下标填一个框。 */
export async function fillInputAt(page: Page, info: Pick<PageInfo, "frameUrl" | "frameOrdinal">, index: number, value: string): Promise<void> {
  await frameOf(page, info).locator("input").nth(index).fill(value);
}

/** 一个 frame 里的可见输入框和账号、密码、验证码框的下标。 */
async function scanFrame(frame: Frame): Promise<{ inputs: InputInfo[]; usernameIndex?: number; passwordIndex?: number; otpIndex?: number }> {
  type ScannedInput = Omit<InputInfo, "beforePassword"> & { formIndex?: number; isSearch?: boolean };
  let inputs: ScannedInput[];
  try {
    // index 是在这个 frame 全部 input 里的位置（含隐藏的），填写时用 locator("input").nth(index) 按它找回同一个框
    inputs = await frame.locator("input").evaluateAll(pageFunction((elements: Element[]) => {
      const forms: HTMLFormElement[] = [];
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
        return [{ type, autocomplete: input.autocomplete.toLowerCase(), name: input.name.toLowerCase(), id: input.id.toLowerCase(), value: type === "password" ? "" : input.value, index, formIndex, isSearch }];
      });
    }));
  } catch { return { inputs: [] }; } // frame 在扫描时跳走（或已卸载）就当没有
  const password = inputs.find((input) => input.type === "password" && input.autocomplete === "current-password") ?? inputs.find((input) => input.type === "password");
  const passwordIndex = password?.index;
  // 验证码框：浏览器标了 one-time-code，或者 name/id 叫 otp、totp、2fa、mfa、verification、code（页面上没有密码框时才算）
  const otp = inputs.find((input) => input.autocomplete === "one-time-code")
    ?? (password === undefined ? inputs.find((input) => /otp|totp|2fa|mfa|verification|code/.test(`${input.name} ${input.id}`)) : undefined);
  const textInputs = inputs.filter((input) => (input.type === "text" || input.type === "email" || input.type === "tel") && !input.isSearch && input.autocomplete !== "one-time-code" && input !== otp); // 验证码框不算账号框（只有验证码的页面别把它当用户名填）
  const pool = (() => {
    if (!password) return textInputs;
    const sameForm = (password.formIndex ?? -1) >= 0 ? textInputs.filter((input) => input.formIndex === password.formIndex) : [];
    const sameFormBefore = sameForm.filter((input) => input.index < password.index);
    if (sameFormBefore.length) return sameFormBefore;
    const allBefore = textInputs.filter((input) => input.index < password.index);
    return allBefore.length ? allBefore : sameForm;
  })();
  const nonSearch = pool.filter((input) => input.autocomplete === "username" || !(/\b(?:q|search|query)\b|search/i.test(`${input.name} ${input.id}`)));
  const usernameCandidates = password ? (nonSearch.length ? nonSearch : pool) : nonSearch;
  const username = usernameCandidates.find((input) => input.autocomplete === "username" || input.type === "email")
    ?? usernameCandidates.filter((input) => /user|email|login|account|nick|phone|mobile/i.test(`${input.name} ${input.id}`)).at(-1)
    ?? usernameCandidates.at(-1);
  return {
    inputs: inputs.map(({ formIndex: _formIndex, isSearch: _isSearch, ...input }) => ({ ...input, beforePassword: passwordIndex === undefined || input.index < passwordIndex })),
    ...(username ? { usernameIndex: username.index } : {}),
    ...(password ? { passwordIndex } : {}),
    ...(otp ? { otpIndex: otp.index } : {}),
  };
}

/**
 * 看页面所有 frame（含跨域的进程外 iframe）：最外层有账号或密码框就用最外层，没有就用第一个有可见密码框的 frame，
 * 再没有就用第一个有可见用户名框的 frame。网址核对用这个 frame 的网址。
 */
export async function pageInfo(page: Page): Promise<PageInfo> {
  const frames = orderedFrames(page);
  const scans = await Promise.all(frames.map(async (frame) => ({ frame, ...(await scanFrame(frame)) })));
  const main = scans[0]!;
  const chosen = (main.usernameIndex !== undefined || main.passwordIndex !== undefined) ? main
    : scans.find((scan) => scan.passwordIndex !== undefined)
    ?? scans.find((scan) => scan.otpIndex !== undefined)
    ?? scans.find((scan) => scan.usernameIndex !== undefined)
    ?? main;
  const url = chosen.frame.url() || page.url();
  const parsed = parseUrl(url);
  const host = parsed ? parsed.hostname.toLowerCase().replace(/\.$/, "") || undefined : undefined;
  if (!parsed || !host) throw new Error(`当前页面（${url}）没有网站地址。先打开登录页再调 login。`);
  const port = portOfUrl(parsed);
  const ordinal = frames.filter((frame) => frame.url() === chosen.frame.url()).indexOf(chosen.frame);
  return { url, pageUrl: page.url(), host, port, frameUrl: chosen.frame.url(), frameOrdinal: Math.max(ordinal, 0), inputs: chosen.inputs, ...(chosen.usernameIndex === undefined ? {} : { usernameIndex: chosen.usernameIndex }), ...(chosen.passwordIndex === undefined ? {} : { passwordIndex: chosen.passwordIndex }), ...(chosen.otpIndex === undefined ? {} : { otpIndex: chosen.otpIndex }) };
}

export async function inspectCurrentPage(runtime: HobRuntime, assistantId: string, target: LoginDesktopTarget = {}, site?: string): Promise<PageInfo> {
  const screenId = resolveScreenId(runtime, assistantId, target.screenId);
  assertScreenBelongsToAssistant(runtime, assistantId, screenId);
  const session = new DesktopToolSession(runtime, assistantId, false, undefined, false, undefined, undefined, desktopSessionOptions(screenId, target.ownerJobId));
  try { return await session.withCurrentPage(pageInfo, site); }
  finally { await session.dispose(); }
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

function approvalDetail(candidates: FillLoginCandidate[]): string {
  return `Hob 从 ${providerNamesOf(candidates)} 取出密码，直接填进登录页，助手看不到。`;
}

function providerNamesOf(candidates: FillLoginCandidate[]): string {
  return [...new Set(candidates.map((candidate) => candidate.providerName))].join("、");
}

/** 存了几条登录却说不清填哪条时回给模型的几种原因（验证码页用）。 */
function savedHostsOf(candidates: FillLoginCandidate[]): string {
  return [...new Set(candidates.flatMap((candidate) => candidate.uris.map((entry) => displayHostOf(credentialUriText(entry)) ?? credentialUriText(entry)).filter(Boolean)))].join("、");
}

function selfTitle(site: string): string {
  return t("需要登录：{site}", { site });
}

/** 页面上没有账号密码框时回模型的那句。 */
function noFieldsText(info: PageInfo): string {
  return `当前页面（${info.url}）上没有账号密码框。先打开登录表单再调 login；这个网站只能用扫码、第三方账号这类方式登录的话，再调一次 login，Hob 会请用户自己登录。`;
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
  if (self || !runtime.plugins.hasCredentialProvider(assistantId)) {
    const failed = await openSiteForLogin(runtime, assistantId, site, target);
    assertScreenBelongsToAssistant(runtime, assistantId, screenId);
    options.assertScreenUnchanged?.();
    return { kind: "self", title: selfTitle(site), note: failed ? `但没能在云桌面里打开它：${failed}。把这个情况告诉用户` : "页面已在云桌面的浏览器里打开" };
  }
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
  // 助手明说这个页面要用通行密钥 / 安全密钥：不管页面上有没有框，按通行密钥走
  if (options.passkey) return preparePasskeyLogin(runtime, assistantId, site, account, info, undefined, options.place, target, undefined, queryBase);
  // 页面上有验证码框：这条登录存了两步验证密钥、插件又开了「代填两步验证码」时由 Hob 算出验证码填；其余照旧请用户自己填，原因写给模型
  if (info.otpIndex !== undefined) return prepareTotpLogin(runtime, assistantId, site, account, info, target, queryBase);
  const siteHost = displayHostOf(info.url) ?? info.host;
  const query = await querySiteCredentials(runtime, assistantId, site, account, info, { ...queryBase, intent: "password" });
  target.assertScreenUnchanged?.();
  if (query.requestedProviderFailure) {
    return { kind: "failed", text: summarizeRequestedProviderFailure(query.requestedProviderFailure, query.alternativeProviders) };
  }
  const { candidates, matched } = query;
  const hasFields = info.usernameIndex !== undefined || info.passwordIndex !== undefined;
  // 没有账号密码框的页面（起始页、别的网站的普通页面）骗不走密码，只是还没打开登录页，不按仿冒处理
  if (candidates.length && !matched.length && !hasFields) return { kind: "message", text: `当前页面（${info.url}）不是 ${site} 的登录页，上面也没有账号密码框。先打开 ${site} 的登录页再调 login。` };
  if (candidates.length && !matched.length) {
    return {
      kind: "mismatch",
      text: appendUnavailableNote(`没有填写：当前页面是 ${siteHost}，和密码管理器里保存的网址（${savedHostsOf(candidates)}）对不上，可能是仿冒的页面。把情况告诉用户。`, query),
      approval: { host: siteHost, pageUrl: info.url, currentHost: siteHost, candidates, ...approvalQueryMeta(candidates, query), state: "mismatch" },
    };
  }
  if (matched.length) {
    // 出卡之前就看清页面上有没有能填的框：只有搜索框之类的页面不该让用户白批一次
    if (!hasFields) {
      // 页面上没有账号密码框、对得上的登录又存了通行密钥：这个网站多半是用通行密钥登录的，按通行密钥走（开关关着也出卡说清原因，不让人白找登录框）
      if (matched.some((candidate) => candidate.hasPasskey)) return preparePasskeyLogin(runtime, assistantId, site, account, info, matched, options.place, target, query, queryBase);
      return noFieldsAgain(runtime, screenId, siteHost) ? { kind: "self", title: selfTitle(site) } : { kind: "message", text: noFieldsText(info) };
    }
    // 明确 hasPassword === false（如仅通行密钥/仅动态口令）或无 secret 能力的条目不当成密码登录；未声明（undefined）兼容老插件
    const passwordCandidates = matched.filter(canUseForPasswordLogin);
    if (!passwordCandidates.length) {
      const guidance = summarizeInapplicablePasswordCandidates(matched, runtime, siteHost, query);
      if (guidance.kind === "message") return guidance;
      return { kind: "self", title: selfTitle(site), detail: guidance.detail, why: guidance.why };
    }
    const allowAuto = !isolated;
    const auto = passwordCandidates.filter((candidate) => {
      const hit = matchCandidateUris(candidate.uris, info.url);
      return hit !== null && ((allowAuto && Boolean(autoFor(runtime.home, candidate, hit.scope))) || recentFor(runtime, screenId, candidate, hit.scope));
    });
    if (auto.length === 1) {
      try {
        target.assertScreenUnchanged?.();
        const filled = await fillCandidate(runtime, assistantId, auto[0]!, siteHost, info.url, target);
        rememberLoginSuccess(runtime, { assistantId, screenId, scope: filled.scope, candidate: auto[0]!, tabKey: options.tabKey });
        return { kind: "message", text: filled.text };
      } catch (error) { return { kind: "failed", text: `没有填写：${error instanceof Error ? error.message : String(error)}` }; }
    }
    return {
      kind: "approval",
      approval: { host: siteHost, pageUrl: info.url, candidates: passwordCandidates, ...approvalQueryMeta(passwordCandidates, query), state: "pending" },
      title: `在 ${siteHost} 登录`,
      detail: appendUnavailableNote(approvalDetail(passwordCandidates), query),
      ...(isolated ? { isolated: true } : {}),
    };
  }
  // 区分「确认无记录」与「部分或全部凭据库未就绪/失败」：存在未就绪或失败的已启用库时不误导用户重新录入
  if (query.hasUnavailableProviders || (query.completeness === "unknown" && query.providerReports.length > 0)) {
    return { kind: "failed", text: summarizeQueryFailure(siteHost, query) };
  }
  // 密码管理器里没有这个网站：有能填的框、又有能存的提供者，就请用户在卡上填一次
  const providers = entryProviders(runtime, assistantId, options.providerId);
  if (hasFields && providers.length) {
    return { kind: "entry", approval: { host: siteHost, pageUrl: info.url, ...(account ? { account } : {}), providers, state: "pending" }, title: `在 ${siteHost} 登录`, detail: entryDetail(providers[0]!.providerName) };
  }
  // 没有框：第一次让助手先打开登录表单；10 分钟内又来（助手看过页面，确认只能用别的方式登录）就请用户自己登录；没有能存的提供者时直接请用户自己登录
  if (!hasFields) return providers.length && !noFieldsAgain(runtime, screenId, siteHost) ? { kind: "message", text: noFieldsText(info) } : { kind: "self", title: selfTitle(site) };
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
      const names = providerNamesOf(stored);
      return self(
        appendUnavailableNote(t("{names}里存了 {site} 的两步验证密钥，但没开「代填两步验证码」，两步验证码请你自己填。要 Hob 以后代填，到「插件 → {names}」打开这个开关。", { names, site: siteHost }), query),
        appendUnavailableNote(`${names}里存了 ${siteHost} 的两步验证密钥，但${names}没开「代填两步验证码」，验证码请用户自己填。要 Hob 以后代填，到「插件 → ${names}」打开「代填两步验证码」。`, query),
      );
    }
    const entries = [...new Set(matched.map((candidate) => `${candidate.providerName}里的 ${candidate.username}`))].join("、");
    return self(
      appendUnavailableNote(t("{names}里的这条登录没有存两步验证密钥，两步验证码只能你自己填。", { names: providerNamesOf(matched) }), query),
      appendUnavailableNote(`密码管理器里 ${siteHost} 的登录（${entries}）没有存两步验证密钥，验证码只能用户自己填；把密钥存进密码管理器、在插件里打开「代填两步验证码」以后 Hob 才能代填。`, query),
    );
  }
  const allowAuto = !isolated;
  const auto = ready.filter((candidate) => {
    const hit = matchCandidateUris(candidate.uris, info.url);
    return hit !== null && ((allowAuto && Boolean(autoFor(runtime.home, candidate, hit.scope))) || recentFor(runtime, screenId, candidate, hit.scope));
  });
  if (auto.length === 1) {
    try {
      resolvedTarget.assertScreenUnchanged?.();
      const filled = await fillCandidate(runtime, assistantId, auto[0]!, siteHost, info.url, resolvedTarget);
      rememberLoginSuccess(runtime, { assistantId, screenId, scope: filled.scope, candidate: auto[0]!, tabKey: queryOptions.tabKey });
      return { kind: "message", text: filled.text };
    } catch (error) { return { kind: "failed", text: `没有填写：${error instanceof Error ? error.message : String(error)}` }; }
  }
  return {
    kind: "approval",
    approval: { host: siteHost, pageUrl: info.url, candidates: ready, ...approvalQueryMeta(ready, query), state: "pending" },
    title: t("在 {site} 填两步验证码", { site: siteHost }),
    detail: appendUnavailableNote(t("Hob 从 {providers} 取出两步验证密钥，算出当前的验证码填进页面，助手看不到。", { providers: providerNamesOf(ready) }), query),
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
    if (typeof item.userHandle !== "string" || !Number.isInteger(item.counter) || Number(item.counter) < 0) return [];
    return [{ credentialId: item.credentialId, rpId: item.rpId, userHandle: item.userHandle, keyValue: item.keyValue, counter: Number(item.counter), discoverable: item.discoverable !== false, ...(typeof item.userName === "string" && item.userName ? { userName: item.userName } : {}) }];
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
  const secret = await runtime.plugins.callCredential(reader, { id: candidate.id });
  const passkeys = readPasskeys(secret.passkeys);
  if (!passkeys.length) throw new Error(`${candidate.providerName} 里这条登录没有存通行密钥。`);
  const screenId = resolveScreenId(runtime, assistantId, target.screenId);
  assertScreenBelongsToAssistant(runtime, assistantId, screenId);
  target.assertScreenUnchanged?.();
  const session = await PasskeySession.mount(runtime, assistantId, {
    uris: candidate.uris,
    expectedUrl,
    host,
    passkeys,
    purpose: "present",
    screenId,
    ...(target.ownerJobId ? { ownerJobId: target.ownerJobId } : {}),
    ...(target.place ? { place: target.place } : {}),
    ...(target.assertScreenUnchanged ? { assertScreenUnchanged: target.assertScreenUnchanged } : {}),
  });
  trackPasskeySession(runtime, key, session);
  const scope = matchCandidateUris(candidate.uris, expectedUrl ?? host)?.scope ?? host;
  void session.done.then((outcome) => onOutcome(outcome)).catch((error) => console.error("通行密钥这一轮收尾失败：", error instanceof Error ? error.message : error));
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
    screenId,
    ...(target.ownerJobId ? { ownerJobId: target.ownerJobId } : {}),
    ...(target.place ? { place: target.place } : {}),
    ...(target.assertScreenUnchanged ? { assertScreenUnchanged: target.assertScreenUnchanged } : {}),
  });
  trackPasskeySession(runtime, key, session);
  void session.done.then((outcome) => onOutcome(outcome)).catch((error) => console.error("通行密钥这一轮收尾失败：", error instanceof Error ? error.message : error));
  const minutes = Math.max(1, Math.round(passkeyWaitMs() / 60_000));
  return `用户允许了在 ${host} 给 ${candidate.username} 添加通行密钥，Hob 已在这个页面上挂好临时的认证器（${minutes} 分钟内有效）。现在去点页面上的「添加通行密钥」按钮，网站让给密钥起名时填「Hob」；网站要先验证身份（密码或已有的通行密钥）时用 login 完成那一步。网站创建好以后 Hob 会把新钥匙存进 ${candidate.providerName} 的这条登录并摘掉认证器，没等到会告诉你。`;
}

/** 把通行密钥存回这条登录（合并：出示以后改计数，注册以后加一把）；其余字段先取回来原样带回去，密码只在这次调用的内存里经过。 */
async function savePasskeys(runtime: HobRuntime, assistantId: string, candidate: FillLoginCandidate, passkeys: PasskeyCredential[]): Promise<void> {
  const writer = runtime.plugins.credentialProviders(assistantId, "save").find((item) => item.pluginId === candidate.provider);
  const reader = runtime.plugins.credentialProviders(assistantId, "secret").find((item) => item.pluginId === candidate.provider);
  if (!writer || !reader) throw new Error(`${candidate.providerName} 的凭据工具现在不可用。`);
  const secret = await runtime.plugins.callCredential(reader, { id: candidate.id });
  await runtime.plugins.callCredential(writer, {
    id: candidate.id,
    name: candidate.name,
    uris: candidate.uris.map((entry) => credentialUriText(entry)),
    username: typeof secret.username === "string" && secret.username ? secret.username : candidate.username,
    password: typeof secret.password === "string" ? secret.password : "",
    ...(candidate.folder ? { folder: candidate.folder } : {}),
    ...(typeof secret.notes === "string" ? { notes: secret.notes } : {}),
    passkeys,
  });
}

/**
 * 网站回应了或者超时以后：出示 → 把新的计数存回密码管理器；注册 → 把网站刚创建的钥匙存进这条登录；挂出来等登录时网站却注册了一把新钥匙 → 也存回去（不丢）；
 * 超时、连接断了 → 只摘掉。result 写在卡上，tell 是要让模型知道的事（注册成功也要告诉模型，它才知道可以接着做；出示顺利时不打扰模型，它自己看得到页面）。
 */
export async function settlePasskeyOutcome(runtime: HobRuntime, assistantId: string, candidate: FillLoginCandidate, host: string, outcome: PasskeyOutcome, purpose: "present" | "register" = "present"): Promise<{ result: string; tell?: string }> {
  const minutes = Math.max(1, Math.round(passkeyWaitMs() / 60_000));
  const reasonOf = (error: unknown) => error instanceof Error ? error.message : String(error);
  if (outcome.kind === "created") {
    try {
      await savePasskeys(runtime, assistantId, candidate, [fromCdpCredential(outcome.credential)]);
      if (purpose === "register") return { result: `新的通行密钥已存进 ${candidate.providerName}`, tell: `Hob 已把 ${host} 新创建的通行密钥存进 ${candidate.providerName} 的这条登录（${candidate.name} · ${candidate.username}），认证器已摘掉。接下来按页面上的提示做完（有的网站要再验证一次）。` };
      return { result: `网站创建了一把新的通行密钥 · 已存进 ${candidate.providerName}`, tell: `${host} 没有发起验证，而是创建了一把新的通行密钥（点到的可能是「添加通行密钥」而不是登录），Hob 已把它存进 ${candidate.providerName} 的这条登录，认证器已摘掉。要登录的话回到登录页再调一次 login。` };
    } catch (error) {
      const reason = reasonOf(error);
      return { result: `网站创建了新的通行密钥，但没存进密码管理器：${reason}`, tell: `${host} 创建了一把新的通行密钥，但没存进 ${candidate.providerName}：${reason}。告诉用户在网站上删掉这把密钥，再试一次。` };
    }
  }
  if (outcome.kind === "asserted") {
    const { credential } = outcome;
    try {
      await savePasskeys(runtime, assistantId, candidate, [{ credentialId: credential.credentialId, rpId: credential.rpId, userHandle: credential.userHandle ?? "", keyValue: credential.privateKey, counter: credential.signCount, discoverable: credential.isResidentCredential !== false }]);
      return { result: "已用通行密钥登录 · 计数已存回" };
    } catch (error) {
      const reason = reasonOf(error);
      return { result: `已用通行密钥登录，但计数没存回：${reason}`, tell: `${host} 已经用通行密钥验证通过，但新的计数没存进 ${candidate.providerName}：${reason}。告诉用户到密码管理器里核对这条登录的通行密钥，下次验证可能被网站拒。` };
    }
  }
  if (outcome.kind === "timeout") return purpose === "register"
    ? { result: `${minutes} 分钟内网站没有创建通行密钥 · 已摘掉`, tell: `Hob 等了 ${minutes} 分钟，${host} 没有创建新的通行密钥，认证器已摘掉。网站要先验证身份（密码或已有的通行密钥）的话，先用 login 完成那一步，回到添加通行密钥的页面再调一次 add_passkey。` }
    : { result: `${minutes} 分钟内网站没有发起通行密钥验证 · 已摘掉`, tell: `Hob 等了 ${minutes} 分钟，${host} 没有发起通行密钥验证，通行密钥已经摘掉。要再试一次就再调一次 login；网站用的是别的登录方式就照常继续。` };
  return { result: "连接断了 · 通行密钥已摘掉", tell: `${outcome.reason}，${host} 的通行密钥已经摘掉。用户在接管云桌面的话等他登完；要 Hob 再出示就再调一次 login。` };
}

/** 直接出示那一路的收尾：顺利验证不打扰模型，其余（超时、存不回去、断了）告诉模型；key 用审批 id 的位置，这里没有审批就用一个临时键。 */
async function autoPasskeyOutcome(runtime: HobRuntime, assistantId: string, candidate: FillLoginCandidate, host: string, place: Place | undefined, outcome: PasskeyOutcome): Promise<void> {
  const { tell } = await settlePasskeyOutcome(runtime, assistantId, candidate, host, outcome);
  if (tell && place) await runtime.router.answerEvent(assistantId, tell, place);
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
      const names = providerNamesOf(stored);
      return self(
        appendUnavailableNote(t("{names}里存了 {site} 的通行密钥，但没开「使用通行密钥」，请你自己登录。要 Hob 以后代办，到「插件 → {names}」打开这个开关。", { names, site: siteHost }), query),
        appendUnavailableNote(`${names}里存了 ${siteHost} 的通行密钥，但${names}没开「使用通行密钥」，请用户自己登录。要 Hob 以后代办，到「插件 → ${names}」打开「使用通行密钥」。`, query),
      );
    }
    const entries = [...new Set(matched.map((candidate) => `${candidate.providerName}里的 ${candidate.username}`))].join("、");
    return self(
      appendUnavailableNote(t("{names}里的这条登录没有存通行密钥，请你自己登录。", { names: providerNamesOf(matched) }), query),
      appendUnavailableNote(`密码管理器里 ${siteHost} 的登录（${entries}）没有存通行密钥，Hob 没有钥匙可用，请用户自己登录；在网站上添加通行密钥时让助手用 add_passkey 办，新钥匙存进密码管理器以后 Hob 才能代办。`, query),
    );
  }
  const allowAuto = !isolated;
  const auto = ready.filter((candidate) => {
    const hit = matchCandidateUris(candidate.uris, info.url);
    return hit !== null && ((allowAuto && Boolean(autoFor(runtime.home, candidate, hit.scope))) || recentFor(runtime, screenId, candidate, hit.scope));
  });
  if (auto.length === 1) {
    try {
      resolvedTarget.assertScreenUnchanged?.();
      const candidate = auto[0]!;
      const presented = await presentPasskeyLogin(runtime, assistantId, candidate, siteHost, info.url, `auto:${screenId}:${candidateKey(candidate)}:${siteHost}`, (outcome) => autoPasskeyOutcome(runtime, assistantId, candidate, siteHost, place, outcome), resolvedTarget);
      rememberLoginSuccess(runtime, { assistantId, screenId, scope: presented.scope, candidate, tabKey: queryOptions.tabKey });
      return { kind: "message", text: passkeyAutoText(candidate.username, siteHost) };
    } catch (error) { return { kind: "failed", text: `没有出示通行密钥：${error instanceof Error ? error.message : String(error)}` }; }
  }
  return {
    kind: "approval",
    approval: {
      host: siteHost,
      pageUrl: info.url,
      candidates: ready,
      ...approvalQueryMeta(ready, query),
      state: "pending",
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
  return {
    kind: "approval",
    approval: {
      host: siteHost,
      pageUrl: info.url,
      candidates: matched,
      ...approvalQueryMeta(matched, query),
      state: "pending",
      passkey: { rpIds: [], register: true },
    },
    title: t("在 {site} 添加通行密钥", { site: siteHost }),
    detail: appendUnavailableNote(t("Hob 在你批准后给这个页面挂上临时的认证器，助手去点网站的「添加通行密钥」；网站创建好以后 Hob 把新钥匙存进 {providers} 里的这条登录，助手看不到私钥。", { providers: providerNamesOf(matched) }), query),
    passkey: true,
  };
}

export function entryDetail(providerName: string): string {
  return `密码管理器里还没有这个网站的账号。在这里填一次，Hob 存进${providerName}再填进登录页，助手看不到。`;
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
      login: { site, reason, ...screen, fillLogin: prepared.approval },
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
      login: { site, reason, ...screen, entry: prepared.approval },
      endTurn: `密码管理器里没有 ${prepared.approval.host} 的账号，已请用户在卡片上填写，这一轮先到这里；用户填好后 Hob 会存进密码管理器、填进页面并告诉你。`,
    };
  }
  if (prepared.why) {
    return {
      title: prepared.title,
      detail: prepared.detail ?? reason,
      options: [{ key: "A", label: "已登录" }],
      login: { site, reason, ...screen },
      endTurn: prepared.endTurn ?? `${prepared.why}已请用户在云桌面里自己完成这一步两步验证，这一轮先到这里；用户完成后会告诉你。`,
    };
  }
  return {
    title: prepared.title,
    detail: reason,
    options: [{ key: "A", label: "已登录" }],
    login: { site, reason, ...screen },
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
  info: Pick<PageInfo, "frameUrl" | "frameOrdinal">,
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
 * 把账号、密码（页面上有的话还有两步验证码）填进当前页面：填之前再核对一次网址（用户批准期间页面可能跳走），对不上按仿冒页处理。
 * credentials 在核对通过以后才取，密码和两步验证密钥只在这次调用的内存里经过；验证码由 Hob 算出来填，填进去的码和密码一样登记，命令输出里抹掉。
 */
export async function fillLoginPage(
  runtime: HobRuntime,
  assistantId: string,
  candidate: Pick<FillLoginCandidate, "provider" | "id" | "providerName" | "uris">,
  host: string,
  credentials: () => Promise<LoginCredentials>,
  expectedUrl?: string,
  target: LoginDesktopTarget = {},
): Promise<FillLoginResult> {
  const screenId = resolveScreenId(runtime, assistantId, target.screenId);
  assertScreenBelongsToAssistant(runtime, assistantId, screenId);
  const session = new DesktopToolSession(runtime, assistantId, false, undefined, false, undefined, undefined, desktopSessionOptions(screenId, target.ownerJobId));
  let password = "";
  let code = "";
  try {
    return await session.withCurrentPage(async (page) => {
      target.assertScreenUnchanged?.();
      const current = await pageInfo(page);
      const currentSite = displayHostOf(current.url) ?? current.host;
      const expectedParsed = parseUrl(expectedUrl ?? host);
      const expectedHost = expectedParsed ? expectedParsed.hostname.toLowerCase().replace(/\.$/, "") : host.toLowerCase().replace(/\.$/, "");
      const expectedPort = expectedUrl && expectedParsed ? portOfUrl(expectedParsed) : (expectedParsed?.port || undefined);
      const samePage = current.host === expectedHost && (expectedPort === undefined || current.port === expectedPort);
      const matched = matchCandidateUris(candidate.uris, current.url);
      if (!samePage || !matched) {
        throw new Error(`当前页面是 ${currentSite}，和保存的网址对不上，可能是仿冒的页面。`);
      }
      const fields = current;
      const hasOtp = fields.otpIndex !== undefined;
      if (fields.usernameIndex === undefined && fields.passwordIndex === undefined && !hasOtp) throw new Error(`当前页面（${current.url}）上没有找到登录框。先打开登录表单再调 login。`);
      const secret = await credentials();
      target.assertScreenUnchanged?.();
      const username = secret.username;
      password = secret.password;
      if (!password && fields.passwordIndex !== undefined) throw new Error("密码管理器没有存密码。");
      if (hasOtp && !secret.totp) throw new Error("密码管理器没有存两步验证密钥。");
      if (fields.usernameIndex !== undefined) await fillInputAt(page, current, fields.usernameIndex, username);
      if (fields.passwordIndex === undefined && !hasOtp) {
        const problem = await verifyLoginFill(page, current, { usernameIndex: fields.usernameIndex }, username, 0);
        if (problem) throw new Error(problem);
        markRecent(runtime, screenId, candidate, matched.scope, username);
        return { kind: "username", host: currentSite, scope: matched.scope, username, text: `已在 ${currentSite} 填好用户名 ${username}，点下一步后再调一次 login 填密码。` };
      }
      if (fields.passwordIndex !== undefined) {
        await fillInputAt(page, current, fields.passwordIndex, password);
        rememberFilledSecret(runtime, screenId, password);
      }
      if (hasOtp) {
        code = (await totpCode(secret.totp!)).code;
        rememberFilledSecret(runtime, screenId, code);
        await fillInputAt(page, current, fields.otpIndex!, code);
        if (fields.passwordIndex !== undefined) {
          const problem = await verifyLoginFill(page, current, fields, username, password.length);
          if (problem) throw new Error(problem);
        }
        return { kind: "totp", host: currentSite, scope: matched.scope, username, text: `已在 ${currentSite} 填好${fields.passwordIndex !== undefined ? ` ${username} 的账号、密码和两步验证码` : "两步验证码"}，接下来点验证按钮。` };
      }
      const problem = await verifyLoginFill(page, current, fields, username, password.length);
      if (problem) throw new Error(problem);
      return { kind: "filled", host: currentSite, scope: matched.scope, username, text: `已在 ${currentSite} 填好 ${username} 的账号和密码，接下来点登录按钮。` };
    }, expectedUrl ?? host);
  } catch (error) {
    throw new Error(hideSecrets(error, [password, code]));
  } finally { await session.dispose(); }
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
  }, expectedUrl, target);
}

export function candidateId(candidate: FillLoginCandidate): string { return candidateKey(candidate); }
export function rememberAutoLogin(runtime: HobRuntime, candidate: FillLoginCandidate, scope: string): LoginAutoEntry {
  return saveLoginAuto(runtime.home, { provider: candidate.provider, itemId: candidate.id, host: scope, username: candidate.username });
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
