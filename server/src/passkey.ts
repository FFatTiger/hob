import { createPrivateKey } from "node:crypto";
import type { Browser, CDPSession } from "playwright-core";
import type { CredentialUri, PasskeyCredential, Place } from "../../shared/types.ts";
import { desktopProfile, DesktopToolSession } from "./desktop-tools.ts";
import type { HobRuntime } from "./runtime.ts";
import { displayHostOf, hostsMatch, matchCandidateUris, portOfUrl, parseUrl } from "./uri-match.ts";

/**
 * 通行密钥（WebAuthn）由 Hob 用 Chrome 调试协议的虚拟认证器出示：批准以后给这个助手的浏览器当前页面挂上认证器（ctap2、internal、
 * 驻留密钥、用户验证已通过），只装这个网站的钥匙，网站发起验证时由它回应；收到 credentialAsserted / credentialAdded 就存回、摘掉。
 *
 * 虚拟认证器的生命周期（Chrome 158 实测，见 docs/architecture.md「通行密钥」）：它跟着挂在页面上的 CDP 会话走，会话一断就没了，
 * 新会话是空的；只要会话不断，页面在同标签页里怎么跳（同源刷新、同站跨源、跨站往返换进程）它都在；它只回应这个标签页。
 * 所以这里连上以后一直握着连接等到网站回应或者超时，断开连接本身就是摘掉的第二道保险（用户接管云桌面时转发入口会断开它）。
 */

/** 挂着认证器等网站发起验证 / 注册，最多等这么久；环境变量 HOB_PASSKEY_WAIT_MS 可以改（测试用）。 */
export function passkeyWaitMs(): number {
  const value = Number(process.env.HOB_PASSKEY_WAIT_MS);
  return Number.isInteger(value) && value > 0 ? value : 120_000;
}

/** Chrome 调试协议 addCredential / getCredentials / credentialAdded / credentialAsserted 里的凭据。 */
export type CdpCredential = {
  credentialId: string;
  rpId: string;
  privateKey: string;
  userHandle: string;
  signCount: number;
  isResidentCredential: boolean;
  backupEligibility?: boolean;
  backupState?: boolean;
  userName?: string;
  userDisplayName?: string;
};

/** 调试协议事件带来的凭据：Playwright 的类型里 rpId、userHandle 等是可选的，这里按宽松的形状收。 */
export type ProtocolCredential = { credentialId?: string; rpId?: string; privateKey?: string; userHandle?: string; signCount?: number; isResidentCredential?: boolean; backupEligibility?: boolean; backupState?: boolean; userName?: string; userDisplayName?: string };

/** 协议里的通行密钥（凭据插件 secret 返回的）→ 调试协议的凭据。 */
export function toCdpCredential(passkey: PasskeyCredential): CdpCredential {
  return {
    credentialId: passkey.credentialId,
    rpId: passkey.rpId,
    privateKey: passkey.keyValue,
    userHandle: passkey.userHandle ?? "",
    signCount: passkey.counter,
    isResidentCredential: passkey.discoverable !== false,
    ...(passkey.userName ? { userName: passkey.userName } : {}),
  };
}

/** 调试协议的凭据 → 协议里的通行密钥（存进密码管理器用）。 */
export function fromCdpCredential(credential: CdpCredential): PasskeyCredential {
  return {
    credentialId: credential.credentialId,
    rpId: credential.rpId,
    userHandle: credential.userHandle ?? "",
    keyValue: credential.privateKey,
    counter: credential.signCount,
    discoverable: credential.isResidentCredential !== false,
    ...(credential.userName ? { userName: credential.userName } : {}),
  };
}

/** 私钥能不能用：PKCS#8 的 ECDSA P-256（调试协议只收这一种）。坏的不装，错误里不带私钥。 */
export function usablePasskeys(passkeys: PasskeyCredential[]): { ok: PasskeyCredential[]; broken: number } {
  const ok: PasskeyCredential[] = [];
  let broken = 0;
  for (const passkey of passkeys) {
    try {
      const key = createPrivateKey({ key: Buffer.from(passkey.keyValue, "base64"), format: "der", type: "pkcs8" });
      // Node 把 P-256 叫 prime256v1（OpenSSL 的名字）
      if (key.asymmetricKeyType !== "ec" || !["prime256v1", "P-256", "secp256r1"].includes(String(key.asymmetricKeyDetails?.namedCurve))) throw new Error("not P-256");
      if (!passkey.credentialId || !passkey.rpId) throw new Error("missing id");
      ok.push(passkey);
    } catch { broken += 1; }
  }
  return { ok, broken };
}

/** 这把钥匙能不能用在页面上：rpId 等于页面主机名，或者是它的上级域名（和网址匹配的基础域名规则一样，只认子域名）。 */
export function passkeysForHost(passkeys: PasskeyCredential[], host: string): PasskeyCredential[] {
  const page = host.toLowerCase().replace(/\.$/, "");
  return passkeys.filter((passkey) => Boolean(passkey.rpId) && hostsMatch(page, passkey.rpId.toLowerCase().replace(/\.$/, "")));
}

export type PasskeyOutcome =
  /** 网站发起了验证，认证器回应了；credential 带着新的计数 */
  | { kind: "asserted"; credential: CdpCredential }
  /** 网站注册了一把新的钥匙（挂出来等登录时也可能碰到：助手点成了「添加」）；credential 带着私钥 */
  | { kind: "created"; credential: CdpCredential }
  /** 等到超时网站什么都没发起 */
  | { kind: "timeout" }
  /** 连接断了（用户接管云桌面、云桌面重启、标签页关了）：认证器跟着没了 */
  | { kind: "disconnected"; reason: string };

/** 调试协议事件里的凭据 → 这里的 CdpCredential；缺关键字段的当没有。 */
function protocolCredential(credential: ProtocolCredential | undefined): CdpCredential | undefined {
  if (!credential || typeof credential.credentialId !== "string" || !credential.rpId || typeof credential.privateKey !== "string") return undefined;
  return {
    credentialId: credential.credentialId,
    rpId: credential.rpId,
    privateKey: credential.privateKey,
    userHandle: typeof credential.userHandle === "string" ? credential.userHandle : "",
    signCount: typeof credential.signCount === "number" ? credential.signCount : 0,
    isResidentCredential: credential.isResidentCredential === true,
    ...(credential.userName ? { userName: credential.userName } : {}),
    ...(credential.userDisplayName ? { userDisplayName: credential.userDisplayName } : {}),
  };
}

/** 挂着认证器的这一次：等网站回应，用完（或超时）dispose 摘掉。 */
export class PasskeySession {
  private timer?: NodeJS.Timeout;
  private settled = false;
  private resolveDone!: (outcome: PasskeyOutcome) => void;
  readonly done: Promise<PasskeyOutcome>;
  private closed = false;
  private readonly onAsserted: (event: { credential?: ProtocolCredential }) => void;
  private readonly onAdded: (event: { credential?: ProtocolCredential }) => void;
  private readonly onSessionClosed: () => void;
  private readonly onBrowserGone: () => void;

  private constructor(
    private readonly session: DesktopToolSession,
    private readonly close: () => Promise<void>,
    private readonly cdp: CDPSession,
    private readonly browser: Browser,
    private readonly authenticatorId: string,
    waitMs: number,
  ) {
    this.done = new Promise<PasskeyOutcome>((resolve) => { this.resolveDone = resolve; });
    this.onAsserted = (event) => { const credential = protocolCredential(event.credential); if (credential) this.finish({ kind: "asserted", credential }); };
    this.onAdded = (event) => { const credential = protocolCredential(event.credential); if (credential) this.finish({ kind: "created", credential }); };
    this.onSessionClosed = () => this.finish({ kind: "disconnected", reason: "和页面的调试连接断了" });
    this.onBrowserGone = () => this.finish({ kind: "disconnected", reason: "和云桌面的连接断了（用户可能接管了云桌面，或者云桌面重启了）" });
    cdp.on("WebAuthn.credentialAsserted", this.onAsserted);
    cdp.on("WebAuthn.credentialAdded", this.onAdded);
    cdp.on("close", this.onSessionClosed);
    browser.on("disconnected", this.onBrowserGone);
    this.timer = setTimeout(() => this.finish({ kind: "timeout" }), waitMs);
    this.timer.unref();
  }

  private finish(outcome: PasskeyOutcome): void {
    if (this.settled) return;
    this.settled = true;
    if (this.timer) clearTimeout(this.timer);
    this.resolveDone(outcome);
  }

  /** 挂载所在的云桌面屏幕 id。 */
  get screenId(): string { return this.session.screenId; }
  /** 关联任务 id（任务发起的通行密钥挂载）。 */
  get ownerJobId(): string | undefined { return this.session.ownerJobId; }

  /**
   * 连上当前页面，核对网址（用户批准期间页面可能跳走，对不上按仿冒页处理），挂上认证器，装上这个网站的钥匙。
   * 坏的私钥不装；出示时一把都装不上报错，注册（purpose 是 create）时挂的就是空的认证器。
   */
  static async mount(
    runtime: HobRuntime,
    assistantId: string,
    options: {
      uris: CredentialUri[];
      expectedUrl?: string;
      host: string;
      passkeys: PasskeyCredential[];
      purpose: "present" | "create";
      screenId?: string;
      ownerJobId?: string;
      place?: Place;
      assertScreenUnchanged?: () => void;
    },
  ): Promise<PasskeySession> {
    const screenId = options.screenId ?? runtime.desktopScreens?.primaryScreenId(assistantId) ?? desktopProfile(assistantId);
    const meta = runtime.desktopScreens?.resolve(screenId);
    if (runtime.desktopScreens && (!meta || meta.assistantId !== assistantId)) {
      throw new Error("目标云桌面屏幕不存在或不属于当前助手。");
    }
    options.assertScreenUnchanged?.();
    const user = options.ownerJobId || options.place
      ? { ...(options.ownerJobId ? { jobId: options.ownerJobId } : {}), ...(options.place ? { place: options.place } : {}) }
      : undefined;
    const session = new DesktopToolSession(
      runtime,
      assistantId,
      false,
      undefined,
      false,
      undefined,
      user,
      { screenId, ...(options.ownerJobId ? { ownerJobId: options.ownerJobId } : {}) },
    );
    let handle: Awaited<ReturnType<DesktopToolSession["openCurrentPage"]>> | undefined;
    try {
      handle = await session.openCurrentPage(options.expectedUrl ?? options.host);
      options.assertScreenUnchanged?.();
      const page = handle.page;
      const currentUrl = page.url();
      const parsed = parseUrl(currentUrl);
      const currentHost = parsed ? parsed.hostname.toLowerCase().replace(/\.$/, "") : "";
      const expectedParsed = parseUrl(options.expectedUrl ?? options.host);
      const expectedHost = (expectedParsed?.hostname ?? options.host).toLowerCase().replace(/\.$/, "");
      const expectedPort = options.expectedUrl && expectedParsed ? portOfUrl(expectedParsed) : (expectedParsed?.port || undefined);
      const samePage = currentHost === expectedHost && (expectedPort === undefined || (parsed ? portOfUrl(parsed) : "") === expectedPort) && matchCandidateUris(options.uris, currentUrl) !== null;
      if (!samePage) throw new Error(`当前页面是 ${displayHostOf(currentUrl) ?? currentHost}，和保存的网址对不上，可能是仿冒的页面。`);
      const { ok, broken } = usablePasskeys(passkeysForHost(options.passkeys, currentHost));
      // Chrome 的虚拟认证器一个网站、一个用户只收一把可发现钥匙（第二把 addCredential 报错，实测）：同一 (rpId, userHandle) 只装列表里的第一把
      const seenResident = new Set<string>();
      const loadable = ok.filter((passkey) => {
        if (passkey.discoverable === false) return true;
        const key = `${passkey.rpId.toLowerCase()}:${passkey.userHandle}`;
        if (seenResident.has(key)) return false;
        seenResident.add(key);
        return true;
      });
      if (!loadable.length && options.purpose !== "create") throw new Error(broken ? "密码管理器里这条登录的通行密钥不是能用的 P-256 私钥，挂不上。" : `密码管理器里这条登录没有存 ${currentHost} 的通行密钥。`);
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("WebAuthn.enable");
      const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
      for (const passkey of loadable) await cdp.send("WebAuthn.addCredential", { authenticatorId, credential: toCdpCredential(passkey) });
      const mounted = new PasskeySession(session, handle.close, cdp, handle.browser, authenticatorId, passkeyWaitMs());
      void mounted.done.then(() => { void mounted.dispose(); });
      return mounted;
    } catch (error) {
      await handle?.close();
      await session.dispose();
      throw error;
    }
  }

  /** 挂上的是哪几把钥匙（调试协议里的凭据）。 */
  async credentials(): Promise<CdpCredential[]> {
    if (this.closed) return [];
    try { return ((await this.cdp.send("WebAuthn.getCredentials", { authenticatorId: this.authenticatorId })) as { credentials: CdpCredential[] }).credentials; }
    catch { return []; }
  }

  /** 摘掉认证器、断开连接；怎么调都不报错。 */
  async dispose(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.finish({ kind: "timeout" });
    this.cdp.off("WebAuthn.credentialAsserted", this.onAsserted);
    this.cdp.off("WebAuthn.credentialAdded", this.onAdded);
    this.cdp.off("close", this.onSessionClosed);
    this.browser.off("disconnected", this.onBrowserGone);
    try { await this.cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId: this.authenticatorId }); } catch { /* 会话已经断了 */ }
    try { await this.cdp.detach().catch(() => {}); } catch { /* 已经断开 */ }
    await this.close();
    await this.session.dispose();
  }
}

/** 所有挂着的认证器（按审批 id），测试收尾和进程退出时摘掉。 */
const mounted = new WeakMap<HobRuntime, Map<string, PasskeySession>>();

/** 挂着认证器的那一次登记在这里，stopPasskeySessions 能一起摘掉。 */
export function trackPasskeySession(runtime: HobRuntime, key: string, passkey: PasskeySession): void {
  let map = mounted.get(runtime);
  if (!map) mounted.set(runtime, map = new Map());
  map.set(key, passkey);
  void passkey.done.finally(() => mounted.get(runtime)?.delete(key));
}

/** 现在挂着哪几次（测试看「没一直挂着」）。 */
export function passkeySessions(runtime: HobRuntime): PasskeySession[] {
  return [...(mounted.get(runtime)?.values() ?? [])];
}

/** 这个助手能不能用通行密钥：云桌面开着，助手有一个声明了能存取通行密钥的凭据插件（list / secret / save 都在）。开关开不开都算：关着时调了会说明开关在哪。 */
export function passkeysAvailable(runtime: HobRuntime, assistantId: string): boolean {
  const desktop = runtime.desktop.view();
  if (!desktop.enabled || !desktop.url || !desktop.tokenConfigured) return false;
  return runtime.plugins.credentialProviders(assistantId, "list").some((provider) => {
    const roles = runtime.plugins.credentialRolesForPlugin(provider.pluginId);
    return roles.includes("secret") && roles.includes("save") && runtime.plugins.supportsPasskeys(provider.pluginId);
  });
}

/** 摘掉指定审批/键对应的通行密钥认证器。 */
export async function disposePasskeySessionByKey(runtime: HobRuntime, key: string): Promise<void> {
  const map = mounted.get(runtime);
  const session = map?.get(key);
  if (!session) return;
  map?.delete(key);
  await session.dispose().catch(() => {});
}

/** 摘掉属于指定任务的全部挂载通行密钥认证器。 */
export async function disposePasskeySessionsForJob(runtime: HobRuntime, jobId: string): Promise<void> {
  const map = mounted.get(runtime);
  if (!map) return;
  const targets: Array<[string, PasskeySession]> = [];
  for (const [key, session] of map) {
    if (session.ownerJobId === jobId) targets.push([key, session]);
  }
  for (const [key] of targets) map.delete(key);
  await Promise.all(targets.map(([, session]) => session.dispose().catch(() => {})));
}

/** 摘掉所有认证器（测试收尾、进程退出）；不等它们摘完。 */
export function stopPasskeySessions(runtime: HobRuntime): void {
  const sessions = [...(mounted.get(runtime)?.values() ?? [])];
  mounted.get(runtime)?.clear();
  for (const session of sessions) void session.dispose().catch(() => {});
}
