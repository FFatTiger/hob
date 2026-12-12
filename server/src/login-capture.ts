import { randomBytes } from "node:crypto";
import { WebSocket } from "ws";
import { t } from "../../shared/i18n.ts";
import type { Approval, LoginCapture, LoginCaptureAnswer } from "../../shared/types.ts";
import { desktopProfile, rememberFilledSecret } from "./desktop-tools.ts";
import { credentialCandidates, entryProviders, findMatchingCredential, hideSecrets, matchingCandidates, MAX_LOGIN_NOTES, savedUriFor, siteNameOf } from "./login.ts";
import type { HobRuntime } from "./runtime.ts";
import { credentialUriText, displayHostOf, parseUrl } from "./uri-match.ts";

/**
 * 用户自己在云桌面里登录时，Hob 用自己的 CDP 会话盯着这个助手的浏览器：每个 frame（含进程外的 iframe）在隔离世界里装一段只读的小脚本，
 * 表单提交、在密码框里按回车、点提交按钮时把密码框和用户名框的值交给绑定。页面自己的脚本和助手的 playwright-cli（主世界）都碰不到这个绑定。
 * 密码只放在这个进程的内存里，按审批 id 存，10 分钟过期；不写审批、事件、日志、会话、HOB_HOME。
 */
const CAPTURE_TTL = 10 * 60 * 1000;

type CapturedLogin = { host: string; pageUrl: string; username: string; password: string; at: number };

const captured = new WeakMap<HobRuntime, Map<string, CapturedLogin>>();
const watchers = new WeakMap<HobRuntime, Map<string, LoginCaptureWatcher>>();

function capturedStore(runtime: HobRuntime): Map<string, CapturedLogin> {
  let store = captured.get(runtime);
  if (!store) captured.set(runtime, store = new Map());
  return store;
}

/** 自己登录卡：直接出的，或者用户在批准卡、录入卡上点了「我自己登录」。 */
export function isSelfLoginCard(approval: Approval): boolean {
  const login = approval.login;
  if (!login || login.fillNewPassword) return false;
  if (login.fillLogin) return login.fillLogin.state === "self";
  if (login.entry) return login.entry.state === "self";
  return true;
}

function stillSelf(runtime: HobRuntime, approvalId: string): Approval | undefined {
  const approval = runtime.store.approval(approvalId);
  return approval && approval.status === "pending" && isSelfLoginCard(approval) ? approval : undefined;
}

/** 抓到以后把这一块放到卡上：只有主机名、用户名、能存的提供者和已有条目，没有密码。卡刚被答复或收起时不写回。 */
function publishCapture(runtime: HobRuntime, approval: Approval, capture: LoginCapture): void {
  const current = runtime.store.approval(approval.id);
  if (!current || current.status !== "pending" || !current.login) return;
  const next: Approval = { ...current, login: { ...current.login, capture } };
  runtime.store.saveApproval(next);
  if (next.groupId) runtime.groups.publish(next.groupId);
  runtime.bus.emit({ type: "approval", approval: next });
}

/**
 * 自己登录卡挂着的时候盯着浏览器。卡结束（用户点完成、卡收起、过期）就由监督者 stop()：断开 CDP 会话、丢掉抓到的密码。
 */
class LoginCaptureWatcher {
  private socket?: WebSocket;
  private closed = false;
  private ready = false;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  /** 隔离世界和绑定的名字每次随机，页面脚本和助手都猜不到；不写进审批、事件、日志。 */
  private readonly world = `hob_login_${randomBytes(8).toString("hex")}`;
  private readonly binding = `hobCapture_${randomBytes(10).toString("hex")}`;
  /** 两步登录：上一页只有用户名时按主机名记下，密码那一页没有用户名框时用它配对。 */
  private readonly usernames = new Map<string, { username: string; at: number }>();

  constructor(
    private readonly runtime: HobRuntime,
    private readonly approvalId: string,
    private readonly assistantId: string,
    private readonly screenId: string,
  ) {}

  get isReady(): boolean { return this.ready; }

  async start(): Promise<void> {
    const screen = this.screenId;
    const meta = this.runtime.desktopScreens.resolve(screen);
    if (!meta || meta.assistantId !== this.assistantId) return;
    try {
      const started = await this.runtime.desktopScreens.ensureScreenReady(screen, "browser");
      if (this.closed) return;
      const connection = this.runtime.desktop.connection();
      const cdp = typeof started.cdp === "string" && started.cdp ? started.cdp : `/cdp/${encodeURIComponent(screen)}`;
      const endpoint = new URL(cdp, connection.url);
      endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(endpoint, { headers: { Authorization: `Bearer ${connection.token}` }, perMessageDeflate: false });
      this.socket = socket;
      socket.on("open", () => { void this.attachAll(); });
      socket.on("message", (data) => { this.onMessage(String(data)); });
      socket.on("error", () => {});
      socket.on("close", () => { this.finish(); });
    } catch { this.finish(); }
  }

  stop(): void {
    this.finish();
    capturedStore(this.runtime).delete(this.approvalId);
  }

  private finish(): void {
    this.closed = true;
    this.ready = false;
    for (const { reject } of this.pending.values()) reject(new Error("capture closed"));
    this.pending.clear();
    try { this.socket?.close(); } catch { /* 已经断了 */ }
    this.socket = undefined;
  }

  private send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const socket = this.socket;
      if (!socket || socket.readyState !== WebSocket.OPEN) { reject(new Error("capture closed")); return; }
      const id = this.nextId++;
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  private onMessage(text: string): void {
    let message: { id?: number; result?: unknown; error?: { message?: string }; method?: string; params?: Record<string, unknown>; sessionId?: string };
    try { message = JSON.parse(text); } catch { return; }
    if (typeof message.id === "number") {
      const waiting = this.pending.get(message.id);
      if (!waiting) return;
      this.pending.delete(message.id);
      if (message.error) waiting.reject(new Error(message.error.message ?? "cdp error"));
      else waiting.resolve(message.result as Record<string, unknown>);
      return;
    }
    if (message.method === "Target.attachedToTarget") {
      const params = message.params as { sessionId?: string; targetInfo?: { type?: string } } | undefined;
      if (params?.sessionId) void this.attachTarget(params.sessionId, params.targetInfo?.type);
      return;
    }
    if (message.method === "Runtime.bindingCalled") {
      const payload = (message.params as { payload?: unknown } | undefined)?.payload;
      if (typeof payload === "string") this.onBinding(payload);
    }
  }

  private async attachAll(): Promise<void> {
    try {
      // 浏览器这一层挂上所有标签页；每个标签页再挂一次，才能拿到跨域的进程外 iframe
      await this.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    } catch { this.finish(); }
  }

  private async attachTarget(sessionId: string, type?: string): Promise<void> {
    if (type !== "page" && type !== "iframe") return;
    try {
      await this.send("Runtime.enable", {}, sessionId);
      // 绑定先加：之后新建的隔离世界（导航、新 frame）里才有它
      await this.send("Runtime.addBinding", { name: this.binding, executionContextName: this.world }, sessionId);
      await this.send("Page.enable", {}, sessionId);
      await this.send("Page.addScriptToEvaluateOnNewDocument", { source: this.script(), worldName: this.world }, sessionId);
      if (type === "page") await this.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
      const { frameTree } = await this.send("Page.getFrameTree", {}, sessionId) as { frameTree?: FrameTree };
      if (frameTree) await this.inject(sessionId, frameTree);
      if (type === "page") this.ready = true;
    } catch { /* 页面在挂的时候关掉了：不影响别的页面 */ }
  }

  /** 当前已经加载好的文档不会重跑 addScriptToEvaluateOnNewDocument：逐个 frame 在隔离世界里跑一遍。 */
  private async inject(sessionId: string, node: FrameTree): Promise<void> {
    try {
      const { executionContextId } = await this.send("Page.createIsolatedWorld", { frameId: node.frame.id, worldName: this.world }, sessionId) as { executionContextId?: number };
      if (typeof executionContextId === "number") await this.send("Runtime.evaluate", { expression: this.script(), contextId: executionContextId }, sessionId);
    } catch { /* frame 刚跳走 */ }
    for (const child of node.childFrames ?? []) await this.inject(sessionId, child);
  }

  private onBinding(payload: string): void {
    if (this.closed) return;
    let data: { url?: unknown; username?: unknown; password?: unknown };
    try { data = JSON.parse(payload) as typeof data; } catch { return; }
    const url = typeof data.url === "string" ? data.url : "";
    const password = typeof data.password === "string" ? data.password : "";
    const host = displayHostOf(url);
    if (!parseUrl(url) || !host) return;
    let username = typeof data.username === "string" ? data.username.trim() : "";
    if (!password) {
      // 两步登录的第一步：先记住这一页的用户名，等密码那一页再配对
      if (username) this.usernames.set(host, { username, at: Date.now() });
      return;
    }
    if (!username) {
      const remembered = this.usernames.get(host);
      if (remembered && Date.now() - remembered.at < CAPTURE_TTL) username = remembered.username;
    }
    void this.capture(host, url, username, password);
  }

  private async capture(host: string, pageUrl: string, username: string, password: string): Promise<void> {
    const runtime = this.runtime;
    const approval = stillSelf(runtime, this.approvalId);
    if (!approval) { this.stop(); return; }
    const providers = entryProviders(runtime, this.assistantId);
    if (!providers.length) { this.stop(); return; }
    // 密码管理器里已经有这个主机、这个用户名的条目：按钮换成「更新密码」
    let existing: LoginCapture["existing"];
    try {
      const candidates = await credentialCandidates(runtime, this.assistantId, host, username || undefined, pageUrl);
      const hit = matchingCandidates(candidates, pageUrl).find((candidate) => !username || candidate.username.toLowerCase() === username.toLowerCase());
      if (hit) existing = { provider: hit.provider, providerName: hit.providerName, id: hit.id, name: hit.name, uris: hit.uris.map(credentialUriText) };
    } catch { /* 密码管理器暂时读不到：只提示存新的，保存时再说 */ }
    const current = stillSelf(runtime, this.approvalId);
    if (!current) { this.stop(); return; }
    // 密码管理器里存的就是这个密码：已经存过了，不弹保存提示（但命令输出里照样要抹掉）
    if (existing) {
      try {
        const secretProvider = runtime.plugins.credentialProviders(this.assistantId, "secret").find((provider) => provider.pluginId === existing!.provider);
        const stored = secretProvider ? await runtime.plugins.callCredential(secretProvider, { id: existing.id }) : undefined;
        if (typeof stored?.password === "string" && stored.password === password) {
          rememberFilledSecret(runtime, this.screenId, password);
          return;
        }
      } catch { /* 读不到原来的密码：照常提示保存 */ }
    }
    const previous = capturedStore(runtime).get(this.approvalId);
    capturedStore(runtime).set(this.approvalId, { host, pageUrl, username, password, at: Date.now() });
    // 抓到的密码也进抹除清单：助手的浏览器命令输出里是「••••」
    rememberFilledSecret(runtime, this.screenId, password);
    // 同一个账号密码又提交了一次（比如第一次登录失败重试）：已经存好的那一块不用重来
    if (previous && previous.username === username && previous.password === password && current.login?.capture?.state === "saved") return;
    publishCapture(runtime, current, { host, username, providers, ...(existing ? { existing } : {}), state: "pending" });
  }

  /** 只在隔离世界里跑：读提交时密码框和用户名框的值，不改页面行为。 */
  private script(): string {
    const binding = this.binding;
    return `(() => {
  try {
    if (window.__hobLoginCapture) return;
    window.__hobLoginCapture = true;
    var visible = function (el) {
      if (!el || el.disabled || el.type === "hidden") return false;
      var style = window.getComputedStyle(el);
      return style.display !== "none" && style.visibility !== "hidden" && el.getClientRects().length > 0;
    };
    var inputs = function () { return Array.prototype.filter.call(document.querySelectorAll("input"), visible); };
    var passwordField = function () {
      var all = inputs();
      for (var i = 0; i < all.length; i++) if (all[i].type === "password" && all[i].autocomplete === "current-password") return all[i];
      for (var j = 0; j < all.length; j++) if (all[j].type === "password") return all[j];
      return null;
    };
    var usernameFor = function (password) {
      var all = inputs();
      var at = all.indexOf(password);
      var before = all.filter(function (el, index) { return index < at && (el.type === "text" || el.type === "email" || el.type === ""); });
      var named = before.filter(function (el) { return el.autocomplete === "username" || el.type === "email" || /user|email|login|account|name|nick|phone|mobile/i.test(el.name + " " + el.id); });
      var pick = named.length ? named[named.length - 1] : before[before.length - 1];
      return pick && pick.value ? String(pick.value) : "";
    };
    var usernameOnly = function () {
      var named = inputs().filter(function (el) { return el.type === "email" || el.autocomplete === "username" || (el.type === "text" && /user|email|login|account|name|nick|phone|mobile/i.test(el.name + " " + el.id)); });
      var pick = named[named.length - 1];
      return pick && pick.value ? String(pick.value) : "";
    };
    var last = "", lastAt = 0;
    var send = function () {
      try {
        var password = passwordField();
        var value = password && password.value ? String(password.value) : "";
        var username = password ? usernameFor(password) : usernameOnly();
        if (!value && (!username || password)) return;
        var payload = JSON.stringify({ url: location.href, username: username, password: value });
        if (payload === last && Date.now() - lastAt < 1500) return;
        last = payload; lastAt = Date.now();
        window.${binding}(payload);
      } catch (error) {}
    };
    document.addEventListener("submit", send, true);
    document.addEventListener("keydown", function (event) { try { if (event.key === "Enter" && event.target && event.target.type === "password") send(); } catch (error) {} }, true);
    document.addEventListener("click", function (event) {
      try {
        var target = event.target;
        var el = target && target.closest ? target.closest("button, input[type=submit], [role=button], a") : null;
        if (!el) return;
        var text = el.textContent || el.value || "";
        if (el.type === "submit" || (el.tagName === "BUTTON" && el.type !== "button") || /登录|登入|登陆|sign ?in|log ?in|continue|继续|下一步|next/i.test(text)) send();
      } catch (error) {}
    }, true);
  } catch (error) {}
})();`;
  }
}

interface FrameTree { frame: { id: string }; childFrames?: FrameTree[] }

/** 自己登录卡出现、结束或换样子时开始、停止盯着浏览器。 */
export function watchLoginCaptures(runtime: HobRuntime): void {
  if (watchers.has(runtime)) return;
  const active = new Map<string, LoginCaptureWatcher>();
  watchers.set(runtime, active);
  runtime.bus.subscribe((event) => {
    if (event.type !== "approval") return;
    const approval = event.approval;
    const current = active.get(approval.id);
    const shouldWatch = approval.status === "pending"
      && isSelfLoginCard(approval)
      && runtime.desktop.view().enabled
      && runtime.plugins.credentialProviders(approval.assistantId, "save").length > 0;
    if (shouldWatch && !current) {
      const screenId = approval.login?.screenId ?? desktopProfile(approval.assistantId);
      const watcher = new LoginCaptureWatcher(runtime, approval.id, approval.assistantId, screenId);
      active.set(approval.id, watcher);
      void watcher.start();
    } else if (!shouldWatch && current) {
      current.stop();
      active.delete(approval.id);
    }
  });
}

/** 测试用：这个自己登录卡已经在盯着浏览器了（CDP 会话挂上了页面）。 */
export function loginCaptureReady(runtime: HobRuntime, approvalId: string): boolean {
  return watchers.get(runtime)?.get(approvalId)?.isReady === true;
}

/** 停掉单个审批卡对应的登录抓取并清掉内存里的临时密码（审批失效或任务终止时调用）。 */
export function stopLoginCaptureForApproval(runtime: HobRuntime, approvalId: string): void {
  const active = watchers.get(runtime);
  const watcher = active?.get(approvalId);
  if (watcher) {
    active?.delete(approvalId);
    watcher.stop();
  }
  captured.get(runtime)?.delete(approvalId);
}

/** 停掉所有盯着浏览器的会话（测试收尾、进程退出）。 */
export function stopLoginCaptures(runtime: HobRuntime): void {
  for (const watcher of watchers.get(runtime)?.values() ?? []) watcher.stop();
  watchers.get(runtime)?.clear();
  captured.get(runtime)?.clear();
}

export type LoginCaptureResult = { status: number; body: Record<string, unknown> };

/**
 * 卡上那一块的操作：用内存里的密码调提供者的 save（可改用户名、备注、提供者），结果写回这一块；
 * 不回模型、不结束这张卡。密码不进审批记录、事件、日志和回给界面的文字。
 */
export async function answerLoginCapture(runtime: HobRuntime, approvalId: string, input: LoginCaptureAnswer): Promise<LoginCaptureResult> {
  const approval = runtime.store.approval(approvalId);
  if (!approval) return { status: 404, body: { error: "审批不存在" } };
  if (approval.status !== "pending") {
    return { status: 409, body: { error: approval.status === "expired" ? t("这个审批已失效") : "这个审批已答复" } };
  }
  const ownerJobId = approval.source === "job" ? approval.jobId : undefined;
  if (ownerJobId && runtime.jobs?.isStoppingOrEnded?.(ownerJobId)) {
    runtime.jobs.expireApproval(approval.id);
    return { status: 409, body: { error: t("关联任务已结束，这个审批已失效") } };
  }
  const release = runtime.jobs?.beginApprovalAnswer?.(approval.id, ownerJobId);
  if (release === null) {
    return { status: 409, body: { error: t("这个审批正在处理中") } };
  }
  try {
    const latest = runtime.store.approval(approvalId);
    if (!latest || latest.status !== "pending") {
      return { status: 409, body: { error: latest?.status === "expired" ? t("这个审批已失效") : "这个审批已答复" } };
    }
    if (ownerJobId && runtime.jobs?.isStoppingOrEnded?.(ownerJobId)) {
      runtime.jobs.expireApproval(latest.id);
      return { status: 409, body: { error: t("关联任务已结束，这个审批已失效") } };
    }
    const capture = latest.login?.capture;
    if (!capture || !isSelfLoginCard(latest)) return { status: 400, body: { error: "这张卡没有要保存的登录" } };
    const store = capturedStore(runtime);
    const entry = store.get(approvalId);
    if (!entry || Date.now() - entry.at > CAPTURE_TTL) {
      store.delete(approvalId);
      return { status: 400, body: { error: "这次登录的信息已经过期，重新登录一次。" } };
    }
    if (input.action === "dismiss") {
      store.delete(approvalId);
      publishCapture(runtime, latest, { host: capture.host, username: capture.username, providers: capture.providers, ...(capture.existing ? { existing: capture.existing } : {}), state: "dismissed" });
      return { status: 200, body: { approval: runtime.store.approval(approvalId) } };
    }
    const username = typeof input.username === "string" ? input.username.trim() : capture.username;
    const notes = typeof input.notes === "string" ? input.notes.trim() : "";
    if (notes.length > MAX_LOGIN_NOTES) return { status: 400, body: { error: t("备注最多 {n} 字", { n: MAX_LOGIN_NOTES }) } };
    const providers = runtime.plugins.credentialProviders(latest.assistantId, "save");
    const wanted = input.provider ?? capture.existing?.provider ?? capture.providers[0]?.provider;
    const provider = providers.find((item) => item.pluginId === wanted);
    if (!provider) {
      publishCapture(runtime, latest, { ...capture, state: "failed", error: t("{provider} 的凭据保存工具现在不可用。", { provider: capture.providers.find((item) => item.provider === wanted)?.providerName ?? wanted ?? "" }) });
      return { status: 200, body: { approval: runtime.store.approval(approvalId) } };
    }
    const matching = await findMatchingCredential(runtime, latest.assistantId, provider.pluginId, entry.pageUrl, capture.host, username).catch(() => undefined);
    const afterMatch = runtime.store.approval(approvalId);
    if (!afterMatch || afterMatch.status !== "pending" || (ownerJobId && runtime.jobs?.isStoppingOrEnded?.(ownerJobId))) {
      if (afterMatch?.status === "pending") runtime.jobs?.expireApproval?.(approvalId);
      return { status: 409, body: { error: ownerJobId && runtime.jobs?.isStoppingOrEnded?.(ownerJobId) ? t("关联任务已结束，这个审批已失效") : t("这个审批已失效") } };
    }
    const existing = matching
      ? { id: matching.id, name: matching.name, uris: matching.uris.map(credentialUriText) }
      : capture.existing && capture.existing.provider === provider.pluginId && username === capture.username
        ? capture.existing
        : undefined;
    const name = existing?.name || siteNameOf(latest.login!.site, capture.host);
    const uris = existing?.uris.length ? existing.uris : [savedUriFor(capture.host, entry.pageUrl)];
    let next: LoginCapture;
    try {
      await runtime.plugins.callCredential(provider, {
        ...(existing ? { id: existing.id } : {}),
        name,
        uris,
        username,
        password: entry.password,
        // 用户没写备注就不传：更新已有条目时保留原来的备注
        ...(notes ? { notes } : {}),
      });
      store.delete(approvalId);
      next = {
        ...capture,
        username,
        provider: provider.pluginId,
        providerName: provider.providerName,
        state: "saved",
        result: existing ? t("已更新{provider}里的密码", { provider: provider.providerName }) : t("已存进{provider}", { provider: provider.providerName }),
      };
    } catch (error) {
      next = { ...capture, username, state: "failed", error: t("{provider} 没有保存：{error}", { provider: provider.providerName, error: hideSecrets(error, [entry.password]) }) };
    }
    const afterSave = runtime.store.approval(approvalId);
    if (!afterSave || afterSave.status !== "pending" || (ownerJobId && runtime.jobs?.isStoppingOrEnded?.(ownerJobId))) {
      if (afterSave?.status === "pending") runtime.jobs?.expireApproval?.(approvalId);
      return { status: 409, body: { error: ownerJobId && runtime.jobs?.isStoppingOrEnded?.(ownerJobId) ? t("关联任务已结束，这个审批已失效") : t("这个审批已失效") } };
    }
    publishCapture(runtime, afterSave, next);
    return { status: 200, body: { approval: runtime.store.approval(approvalId) } };
  } finally {
    release?.();
  }
}
