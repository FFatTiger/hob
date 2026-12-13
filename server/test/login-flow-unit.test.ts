import { describe, expect, it, vi } from "vitest";
import type { Approval } from "../../shared/types.ts";
import { answerApproval } from "../src/actions.ts";
import { decideLogin, settlePasskeyOutcome, type PageInfo } from "../src/login.ts";
import {
  LoginFlowAbortError,
  LoginTargetMismatchError,
  assertCredentialAccountMatches,
  buildPasskeySettlement,
  cancelLoginFlowForApproval,
  cancelLoginFlowsForJob,
  classifyOtpSource,
  evaluatePostActionState,
  isSafeSubmitLabel,
  registerActiveLoginFlow,
  requireFrameOf,
  strictFrameOf,
  verifyTargetConsistency,
  watchLoginDesktopControl,
  type LoginPageSignals,
} from "../src/login-flow.ts";
import { passkeySessions, trackPasskeySession, type PasskeySession } from "../src/passkey.ts";
import { call, makeHob, text, waitFor } from "./helpers.ts";

const FORBIDDEN_SUCCESS_RE = /已用通行密钥登录|已登录成功|网站验证通过|成功登录|登录成功/;

function fakePageInfo(url: string, fields: Partial<PageInfo> = {}): PageInfo {
  const parsed = new URL(url);
  return {
    url,
    pageUrl: url,
    host: parsed.hostname,
    port: parsed.port,
    frameUrl: url,
    frameOrdinal: 0,
    inputs: [],
    ...fields,
  };
}

function fakeSignals(overrides: Partial<LoginPageSignals> = {}): LoginPageSignals {
  return {
    readyState: "complete",
    title: "Example",
    bodySample: "",
    statusText: "",
    isBlank: false,
    hasRegistrationForm: false,
    hasUnsafeIntent: false,
    hasPasskeyLoginTrigger: false,
    hasOauthLoginOnly: false,
    otpSource: "unknown",
    fingerprint: "fp-1",
    ...overrides,
  };
}

describe("纯代码登录分类、按钮安全守卫与提交后状态判断", () => {
  it("准确区分短信/邮箱/优惠码/图形码与验证器动态口令（TOTP）", () => {
    expect(classifyOtpSource("请输入 6 位手机短信验证码")).toBe("sms");
    expect(classifyOtpSource("We sent a text message SMS code to your phone")).toBe("sms");
    expect(classifyOtpSource("已向您的邮箱发送邮件验证码，请查收")).toBe("email");
    expect(classifyOtpSource("Enter the verification code sent to your email")).toBe("email");
    expect(classifyOtpSource("输入优惠码 / 兑换码 / 邀请码")).toBe("coupon");
    expect(classifyOtpSource("Promo code or voucher")).toBe("coupon");
    expect(classifyOtpSource("请输入右侧图片验证码 captcha")).toBe("captcha");
    expect(classifyOtpSource("请输入验证器应用（Google Authenticator / TOTP）生成的 6 位动态口令")).toBe("totp");
    expect(classifyOtpSource("请输入 6 位验证码")).toBe("unknown");
  });

  it("明确拦截注册、第三方授权、付款、删除、重置、重发、通行密钥与扫码按钮，仅放行清晰的普通登录按钮", () => {
    for (const bad of [
      "注册账号",
      "Create Account",
      "Sign up",
      "免费试用",
      "同意并授权",
      "Authorize application",
      "允许访问",
      "Grant permissions",
      "使用 Google 登录",
      "Continue with GitHub",
      "立即支付",
      "Pay now",
      "确认下单",
      "删除账号",
      "忘记密码",
      "重新发送验证码",
      "Resend code",
      "使用通行密钥登录",
      "Sign in with a passkey",
      "扫码登录",
    ]) {
      expect(isSafeSubmitLabel(bad, "password").safe, `按钮不应放行：${bad}`).toBe(false);
    }

    expect(isSafeSubmitLabel("登录", "password").safe).toBe(true);
    expect(isSafeSubmitLabel("Sign in", "password").safe).toBe(true);
    expect(isSafeSubmitLabel("下一步", "username").safe).toBe(true);
    expect(isSafeSubmitLabel("Continue", "username").safe).toBe(true);
    expect(isSafeSubmitLabel("继续", "password").safe).toBe(true);
    expect(isSafeSubmitLabel("验证", "totp").safe).toBe(true);
    expect(isSafeSubmitLabel("Verify", "totp").safe).toBe(true);
    expect(isSafeSubmitLabel("保存设置", "password").safe).toBe(false);
    expect(isSafeSubmitLabel("", "password").safe).toBe(false);
  });

  it("表单消失后仍核对账号、原始来源和受保护内容", () => {
    const original = "https://customer.example.co.uk/login";
    const payload = { expectedHost: "customer.example.co.uk", loginPageUrl: original, httpErrors: [], changed: true };
    const afterInfo = fakePageInfo("https://customer.example.co.uk/dashboard");
    const verified = fakeSignals({ identity: "match", hasAccountContent: true });
    for (const url of ["https://other.example.co.uk/dashboard", "http://customer.example.co.uk/dashboard", "https://customer.example.co.uk:8443/dashboard"]) {
      expect(evaluatePostActionState({ ...payload, afterInfo: fakePageInfo(url), afterSignals: verified })).toMatchObject({ phase: "needs_assistant", reason: "origin_changed" });
    }
    for (const signals of [fakeSignals(), fakeSignals({ identity: "match" }), fakeSignals({ hasAccountContent: true })]) {
      expect(evaluatePostActionState({ ...payload, afterInfo, afterSignals: signals })).toMatchObject({ phase: "needs_assistant", reason: "identity_unconfirmed" });
    }
  });

  it("提交后状态判断：任何负证据、HTTP 4xx/5xx、空白、挑战、仍留登录页或来源跑偏绝不判 completed", () => {
    expect(evaluatePostActionState({
      afterInfo: fakePageInfo("https://app.example.test/dashboard"),
      afterSignals: fakeSignals(),
      httpErrors: [{ status: 401, url: "https://app.example.test/api/login", method: "POST" }],
      expectedHost: "app.example.test",
      changed: true,
    })).toMatchObject({ phase: "failed", reason: "site_rejected", siteError: "HTTP 401" });

    expect(evaluatePostActionState({
      afterInfo: fakePageInfo("https://app.example.test/login", { passwordIndex: 1 }),
      afterSignals: fakeSignals({ negativeEvidence: "用户名或密码错误" }),
      httpErrors: [],
      expectedHost: "app.example.test",
      changed: true,
    })).toMatchObject({ phase: "failed", reason: "site_rejected", siteError: "用户名或密码错误" });

    expect(evaluatePostActionState({
      afterInfo: fakePageInfo("https://app.example.test/callback"),
      afterSignals: fakeSignals({ isBlank: true }),
      httpErrors: [],
      expectedHost: "app.example.test",
      changed: true,
    })).toMatchObject({ phase: "needs_assistant", reason: "page_blank_or_loading" });

    expect(evaluatePostActionState({
      afterInfo: fakePageInfo("https://app.example.test/challenge"),
      afterSignals: fakeSignals({ challengeEvidence: "请完成人机验证" }),
      httpErrors: [],
      expectedHost: "app.example.test",
      changed: true,
    })).toMatchObject({ phase: "needs_user", reason: "still_needs_otp" });

    expect(evaluatePostActionState({
      afterInfo: fakePageInfo("https://app.example.test/verify", { otpIndex: 0 }),
      afterSignals: fakeSignals({ otpSource: "sms" }),
      httpErrors: [],
      expectedHost: "app.example.test",
      changed: true,
    })).toMatchObject({ phase: "needs_user", reason: "otp_source_not_totp" });

    expect(evaluatePostActionState({
      afterInfo: fakePageInfo("https://app.example.test/login", { usernameIndex: 0, passwordIndex: 1 }),
      afterSignals: fakeSignals(),
      httpErrors: [],
      expectedHost: "app.example.test",
      changed: false,
    })).toMatchObject({ phase: "needs_assistant", reason: "no_progress" });

    expect(evaluatePostActionState({
      afterInfo: fakePageInfo("https://app.example.test/login"),
      afterSignals: fakeSignals({ hasPasskeyLoginTrigger: true }),
      httpErrors: [],
      expectedHost: "app.example.test",
      changed: false,
    })).toMatchObject({ phase: "needs_assistant", reason: "still_on_login_page" });

    expect(evaluatePostActionState({
      afterInfo: fakePageInfo("https://evil.other.test/consent"),
      afterSignals: fakeSignals(),
      httpErrors: [],
      expectedHost: "app.example.test",
      candidateUris: ["https://app.example.test/"],
      changed: true,
    })).toMatchObject({ phase: "needs_assistant", reason: "origin_changed" });

    expect(evaluatePostActionState({
      afterInfo: fakePageInfo("https://app.example.test/account/passkeys", { usernameIndex: 0 }),
      afterSignals: fakeSignals({ identity: "match", hasAccountContent: true }),
      httpErrors: [],
      expectedHost: "app.example.test",
      candidateUris: ["https://app.example.test/"],
      changed: true,
      submittedCredentials: true,
      loginPageUrl: "https://app.example.test/login?mode=password",
    })).toMatchObject({ phase: "completed", reason: "ok" });

    expect(evaluatePostActionState({
      afterInfo: fakePageInfo("https://app.example.test/login", { usernameIndex: 0 }),
      afterSignals: fakeSignals(),
      httpErrors: [],
      expectedHost: "app.example.test",
      candidateUris: ["https://app.example.test/"],
      changed: true,
      submittedCredentials: true,
      loginPageUrl: "https://app.example.test/login",
    })).toMatchObject({ phase: "submitted", reason: "still_on_login_page" });
  });
});

describe("审批卡授权范围（scope）与旧版缺 scope 卡片防静默扩权", () => {
  it("审批卡明确标注授权范围（仅密码 vs 密码+TOTP vs 仅 TOTP vs 通行密钥），不静默扩大范围", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const makeMockRuntime = (fillsTotp: boolean) => ({
        ...hob.runtime,
        plugins: {
          hasCredentialProvider: () => true,
          credentialProviders: (_assistant: string, role: string) => [{ pluginId: "vault", providerName: "测试密码库", service: "vault", tool: role, role }],
          callCredential: async () => ({
            logins: [{ id: "acc-1", name: "Example 银行", username: "lin@example.com", uris: ["https://bank.example.org/"], hasTotp: true, hasPasskey: true, rpIds: ["bank.example.org"] }],
          }),
          fillsTotp: () => fillsTotp,
          usesPasskeys: () => true,
          credentialRolesForPlugin: () => ["list", "secret", "save"],
          supportsPasskeys: () => true,
        },
      }) as any;

      const loginPage = fakePageInfo("https://bank.example.org/login", { usernameIndex: 0, passwordIndex: 1 });
      const offTotp = await decideLogin(makeMockRuntime(false), "hob", "bank.example.org", undefined, loginPage);
      expect(offTotp.kind).toBe("approval");
      if (offTotp.kind === "approval") {
        expect(offTotp.approval.scope).toEqual({ methods: ["password"], autoSubmit: true });
        expect(offTotp.detail).toContain("只用所选账号填写并提交登录");
        expect(offTotp.detail).not.toContain("验证器两步验证码");
      }

      const onTotp = await decideLogin(makeMockRuntime(true), "hob", "bank.example.org", undefined, loginPage);
      expect(onTotp.kind).toBe("approval");
      if (onTotp.kind === "approval") {
        expect(onTotp.approval.scope).toEqual({ methods: ["password", "totp"], autoSubmit: true });
        expect(onTotp.approval.candidates[0]?.capabilities?.fillTotp).toBe(true);
        expect(onTotp.detail).toContain("只用所选账号填写并提交登录");
      }

      const verifyPage = fakePageInfo("https://bank.example.org/verify", { otpIndex: 0 });
      const otpOnly = await decideLogin(makeMockRuntime(true), "hob", "bank.example.org", undefined, verifyPage);
      expect(otpOnly.kind).toBe("approval");
      if (otpOnly.kind === "approval") {
        expect(otpOnly.approval.scope).toEqual({ methods: ["totp"], autoSubmit: true });
        expect(otpOnly.detail).toContain("自动填写提交");
      }

      const passkeyPage = fakePageInfo("https://bank.example.org/passkey");
      const pk = await decideLogin(makeMockRuntime(true), "hob", "bank.example.org", undefined, passkeyPage, { passkey: true });
      expect(pk.kind).toBe("approval");
      if (pk.kind === "approval") {
        expect(pk.approval.scope).toEqual({ methods: ["passkey"], autoSubmit: false });
      }
    } finally {
      hob.close();
    }
  });

  it("缺少 scope 的旧版待答审批卡批准后保持仅填表（autoSubmit=false，allowTotp=false），绝不静默升级为自动提交", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const legacy: Approval = {
        id: "q-legacy-fill",
        source: "router",
        assistantId: "hob",
        title: "在 legacy.example.org 登录",
        detail: "Hob 从 测试密码库 取出密码，直接填进登录页，助手看不到。",
        options: [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }],
        status: "pending",
        createdAt: new Date().toISOString(),
        login: {
          site: "legacy.example.org",
          reason: "旧卡兼容验证",
          fillLogin: {
            host: "legacy.example.org",
            pageUrl: "https://legacy.example.org/login",
            candidates: [{ provider: "vault", providerName: "测试密码库", id: "acc-1", name: "Legacy", username: "lin@example.com", uris: ["https://legacy.example.org/"], hasTotp: true }],
            state: "pending",
          },
        },
      };
      hob.runtime.store.saveApproval(legacy);

      const loginMod = await import("../src/login.ts");
      const fillSpy = vi.spyOn(loginMod, "fillCandidate").mockImplementation(async (_rt, _aid, _cand, _host, _url, target) => {
        expect(target?.authorization).toEqual({ autoSubmit: false, allowTotp: false, allowPassword: true });
        return {
          kind: "filled",
          host: "legacy.example.org",
          scope: "legacy.example.org",
          username: "lin@example.com",
          text: "已在 legacy.example.org 填好 lin@example.com 的账号和密码，接下来点登录按钮。",
          flow: { phase: "approved", reason: "filled_only", host: "legacy.example.org", username: "lin@example.com", updatedAt: new Date().toISOString() },
        };
      });
      const eventSpy = vi.spyOn(hob.runtime.router, "answerEvent").mockResolvedValue(true);
      try {
        const res = await answerApproval(hob.runtime, legacy.id, { key: "B", candidateId: "vault:acc-1" });
        expect(res.status).toBe(200);
        expect(fillSpy).toHaveBeenCalledTimes(1);
        expect(hob.runtime.store.approval(legacy.id)?.login?.fillLogin).toMatchObject({ state: "filled", result: "已填好账号和密码 · 这次允许" });
      } finally {
        fillSpy.mockRestore();
        eventSpy.mockRestore();
      }
    } finally {
      hob.close();
    }
  });
});

describe("通行密钥结算不误报成功与取消静默清理", () => {
  const candidate = { provider: "vault", providerName: "测试密码库", id: "pk-1", name: "钥匙站", username: "lin@example.com", uris: ["https://passkey.example.org/"] };

  it("网站 HTTP 401/拒绝验证、仍需 2FA 或仅浏览器签名均不得宣称已用通行密钥登录", () => {
    const rejected = buildPasskeySettlement({
      candidate,
      host: "passkey.example.org",
      check: { phase: "failed", reason: "site_rejected", host: "passkey.example.org", pageUrl: "https://passkey.example.org/login", httpStatus: 401, siteError: "登录失败：验证请求已失效" },
      counterSaved: true,
    });
    expect(rejected.flow).toMatchObject({ phase: "failed", reason: "site_rejected" });
    expect(rejected.tell).toBeTruthy();
    expect([rejected.result, rejected.tell].join(" ")).not.toMatch(FORBIDDEN_SUCCESS_RE);

    const assertedOnly = buildPasskeySettlement({
      candidate,
      host: "passkey.example.org",
      check: { phase: "submitted", reason: "passkey_asserted", host: "passkey.example.org", pageUrl: "https://passkey.example.org/login" },
      counterSaved: true,
    });
    expect(assertedOnly.flow).toMatchObject({ phase: "submitted", reason: "passkey_asserted" });
    expect(assertedOnly.result).not.toMatch(FORBIDDEN_SUCCESS_RE);

    const needsOtp = buildPasskeySettlement({
      candidate,
      host: "passkey.example.org",
      check: { phase: "needs_verification", reason: "still_needs_otp", host: "passkey.example.org", pageUrl: "https://passkey.example.org/verify" },
      counterSaved: true,
    });
    expect(needsOtp.flow).toMatchObject({ phase: "needs_verification", reason: "still_needs_otp" });
    expect(needsOtp.tell).toBeTruthy();
    expect([needsOtp.result, needsOtp.tell].join(" ")).not.toMatch(FORBIDDEN_SUCCESS_RE);
  });

  it("显式取消（cancelled）不触发超时告警也不返回唤醒文案", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const settled = await settlePasskeyOutcome(hob.runtime, "hob", candidate, "passkey.example.org", { kind: "cancelled" });
      expect(settled.tell).toBeUndefined();
      expect(settled.flow.phase).toBe("cancelled");
    } finally {
      hob.close();
    }
  });
});

describe("后到结果回送原任务、单次唤醒去重、接管中止与失效操作清理", () => {
  it("deliverLoginOutcome 把后到的结果送回运行中的原任务，按 deliveryKey 去重只唤醒一次，任务结束后自动丢弃", async () => {
    const hob = makeHob({}, { memory: "off" });
    const relay = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
    try {
      const seenMessages: string[] = [];
      let releaseFirstTurn!: () => void;
      let firstTurnStarted = false;
      const holdFirstTurn = new Promise<void>((resolve) => { releaseFirstTurn = resolve; });

      hob.faux.setResponses([
        async () => {
          firstTurnStarted = true;
          await holdFirstTurn;
          return text("我先等着通行密钥结果。");
        },
        (ctx: { messages: Array<{ role?: string; content?: unknown }> }) => {
          const lastUser = [...ctx.messages].reverse().find((m) => m.role === "user");
          const raw = typeof lastUser?.content === "string"
            ? lastUser.content
            : Array.isArray(lastUser?.content)
              ? lastUser.content.map((p: { text?: string }) => p.text ?? "").join("")
              : "";
          seenMessages.push(raw);
          return call("report", { outcome: "done", result: "已收到拒绝通知并收尾" });
        },
      ]);

      const job = await hob.runtime.jobs.start("hob", { title: "通行密钥登录任务", instruction: "完成网站登录" });
      await waitFor(() => firstTurnStarted, 5_000);

      const first = hob.runtime.jobs.deliverLoginOutcome(job.id, "passkey.example.org 网站拒绝了通行密钥验证（HTTP 401）", { deliveryKey: "passkey:q-1:asserted" });
      const dup = hob.runtime.jobs.deliverLoginOutcome(job.id, "passkey.example.org 网站拒绝了通行密钥验证（HTTP 401）", { deliveryKey: "passkey:q-1:asserted" });
      expect(first).toBe(true);
      expect(dup).toBe(false);

      releaseFirstTurn();
      await hob.runtime.jobs.waitIdle(5_000);
      expect(hob.runtime.store.job(job.id)?.status).toBe("done");
      expect(seenMessages).toHaveLength(1);
      expect(seenMessages[0]).toContain("网站拒绝了通行密钥验证（HTTP 401）");

      const afterDone = hob.runtime.jobs.deliverLoginOutcome(job.id, "迟到的消息", { deliveryKey: "passkey:q-1:late" });
      expect(afterDone).toBe(false);
    } finally {
      relay.mockRestore();
      hob.close();
    }
  });

  it("审批过期与停止任务都会立即中止活跃登录流并摘掉已挂载的通行密钥会话", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const flow1 = registerActiveLoginFlow(hob.runtime, { screenId: "hob", approvalId: "q-exp", jobId: "t-job1" });
      const disposedReasons: string[] = [];
      let finishFake!: () => void;
      const fakeDone = new Promise<void>((resolve) => { finishFake = resolve; });
      const fakeSession = {
        screenId: "hob",
        done: fakeDone,
        dispose: async (mode = "cancelled") => { disposedReasons.push(mode); finishFake(); },
      } as unknown as PasskeySession;
      trackPasskeySession(hob.runtime, "q-exp", fakeSession);

      const approval: Approval = {
        id: "q-exp",
        source: "job",
        jobId: "t-job1",
        assistantId: "hob",
        title: "在 example.org 登录",
        detail: "测试过期清理",
        options: [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }],
        status: "pending",
        createdAt: new Date().toISOString(),
        login: { site: "example.org", reason: "测试", screenId: "hob" },
      };
      hob.runtime.store.saveApproval(approval);

      hob.runtime.jobs.expireApproval("q-exp");
      expect(flow1.controller.signal.aborted).toBe(true);
      expect((flow1.controller.signal.reason as LoginFlowAbortError).reason).toBe("approval_expired");
      expect(disposedReasons).toEqual(["cancelled"]);
      await waitFor(() => passkeySessions(hob.runtime).length === 0, 2_000);
      flow1.dispose();

      const flow2 = registerActiveLoginFlow(hob.runtime, { screenId: "hob", jobId: "t-job2" });
      cancelLoginFlowsForJob(hob.runtime, "t-job2");
      expect(flow2.controller.signal.aborted).toBe(true);
      expect((flow2.controller.signal.reason as LoginFlowAbortError).reason).toBe("job_stopped");
      flow2.dispose();

      const flow3 = registerActiveLoginFlow(hob.runtime, { screenId: "hob", approvalId: "q-3" });
      cancelLoginFlowForApproval(hob.runtime, "q-3");
      expect(flow3.controller.signal.aborted).toBe(true);
      expect((flow3.controller.signal.reason as LoginFlowAbortError).reason).toBe("approval_expired");
      flow3.dispose();
    } finally {
      hob.close();
    }
  });

  it("用户接管云桌面时立即中止该屏幕的活跃自动登录；交还控制权时若存在待决抓密保存提示则不自动收卡", async () => {
    const hob = makeHob({}, { memory: "off" });
    const unwatch = watchLoginDesktopControl(hob.runtime);
    try {
      const flow = registerActiveLoginFlow(hob.runtime, { screenId: "hob", approvalId: "q-takeover" });
      hob.runtime.bus.emit({ type: "desktop-control", screen: "hob", taken: true });
      expect(flow.controller.signal.aborted).toBe(true);
      expect((flow.controller.signal.reason as LoginFlowAbortError).reason).toBe("user_takeover");
      flow.dispose();

      hob.runtime.store.saveApproval({
        id: "q-capture-pending",
        source: "router",
        assistantId: "hob",
        title: "需要登录：journal.example.org",
        detail: "请用户自己登录",
        options: [{ key: "A", label: "已登录" }],
        status: "pending",
        createdAt: new Date().toISOString(),
        login: {
          site: "journal.example.org",
          reason: "自己登录",
          screenId: "hob",
          capture: {
            host: "journal.example.org",
            username: "u@example.org",
            providers: [{ provider: "vault", providerName: "测试密码库" }],
            state: "pending",
          },
        },
      });
      hob.runtime.bus.emit({ type: "desktop-control", screen: "hob", taken: false });
      await new Promise((resolve) => setTimeout(resolve, 650));
      expect(hob.runtime.store.approval("q-capture-pending")?.status).toBe("pending");
    } finally {
      unwatch();
      hob.close();
    }
  });
});

describe("执行期目标一致性校验器与严禁 frame 回退主页", () => {
  it("strictFrameOf / requireFrameOf 找不到原 frame 时绝不回退主页面或其它 frame", () => {
    const main = { url: () => "https://portal.example.net/" };
    const otherSub = { url: () => "https://ads.example.net/widget" };
    const authSub = { url: () => "https://accounts.example.org/login" };
    const pageWithAuth = {
      mainFrame: () => main,
      frames: () => [main, otherSub, authSub],
    } as any;
    const pageWithoutAuth = {
      mainFrame: () => main,
      frames: () => [main, otherSub],
    } as any;

    expect(strictFrameOf(pageWithAuth, { frameUrl: "https://accounts.example.org/login", frameOrdinal: 0, pageUrl: "https://portal.example.net/" })).toBe(authSub);
    expect(strictFrameOf(pageWithoutAuth, { frameUrl: "https://accounts.example.org/login", frameOrdinal: 0, pageUrl: "https://portal.example.net/" })).toBeUndefined();
    expect(() => requireFrameOf(pageWithoutAuth, { frameUrl: "https://accounts.example.org/login", frameOrdinal: 0, pageUrl: "https://portal.example.net/" }))
      .toThrow(LoginTargetMismatchError);

    // 主 frame URL 变更时也不回退到无关子 frame
    expect(strictFrameOf(pageWithAuth, { frameUrl: "https://portal.example.net/other", frameOrdinal: 0, pageUrl: "https://portal.example.net/other" })).toBeUndefined();
  });

  it("verifyTargetConsistency 精确拦截页签、来源、文档、参数哈希、表单、原 frame 与账号变化，同时放行合法同源前进步骤", () => {
    const base = {
      targetId: "T-1",
      pageOrigin: "https://app.example.test",
      pagePath: "/login",
      pageDocId: "doc-1",
      pageUrlHash: "hash-1",
      frameId: "F-1",
      frameOrigin: "https://app.example.test",
      framePath: "/login",
      frameOrdinal: 0,
      inSubframe: false,
      frameDocId: "doc-1",
      frameUrlHash: "hash-1",
      formSignature: "form-1",
      pageAccountHash: "acct-hash-alice",
    };

    // 完全一致：放行
    expect(() => verifyTargetConsistency({
      expectedBinding: base,
      live: { binding: { ...base }, detectedAccount: "alice@example.test" },
      expectedUsername: "Alice@Example.Test",
      allowForwardStep: false,
    })).not.toThrow();

    // 已经绑定的证据在等待时丢失，也不能继续使用原授权。
    for (const key of Object.keys(base) as Array<keyof typeof base>) {
      const binding: Partial<typeof base> = { ...base };
      delete binding[key];
      expect(() => verifyTargetConsistency({
        expectedBinding: base,
        live: { binding },
      }), key).toThrow(LoginTargetMismatchError);
    }
    // 合法的下一步可以换表单，但不能失去原页签和来源证据。
    for (const key of ["targetId", "pageOrigin", "frameOrigin", "inSubframe"] as const) {
      const binding: Partial<typeof base> = { ...base };
      delete binding[key];
      expect(() => verifyTargetConsistency({
        expectedBinding: base,
        live: { binding },
        allowForwardStep: true,
      }), key).toThrow(LoginTargetMismatchError);
    }

    // 任一维度漂移：拒绝
    for (const [label, patch, expectedReason] of [
      ["换标签页", { targetId: "T-2" }, "target_changed"],
      ["换顶层来源", { pageOrigin: "https://other.example.test" }, "origin_changed"],
      ["换 frame 来源", { frameOrigin: "https://other.example.test" }, "origin_changed"],
      ["换文档 loaderId", { pageDocId: "doc-2" }, "target_changed"],
      ["换 frame 文档", { frameDocId: "doc-2" }, "target_changed"],
      ["换 URL 参数哈希", { pageUrlHash: "hash-2" }, "target_changed"],
      ["换表单签名", { formSignature: "form-2" }, "target_changed"],
      ["子框结构变化", { inSubframe: true }, "target_changed"],
      ["页面账号哈希变化", { pageAccountHash: "acct-hash-bob" }, "account_mismatch"],
    ] as const) {
      let caught: unknown;
      try {
        verifyTargetConsistency({
          expectedBinding: base,
          live: { binding: { ...base, ...patch } },
          expectedUsername: "alice@example.test",
          allowForwardStep: false,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught, label).toBeInstanceOf(LoginTargetMismatchError);
      expect((caught as LoginTargetMismatchError).reason, label).toBe(expectedReason);
    }

    // 同源合法向前步骤（如用户名 -> 密码页换了路径/文档/表单）：放行
    expect(() => verifyTargetConsistency({
      expectedBinding: base,
      live: {
        binding: { ...base, pagePath: "/step2", pageDocId: "doc-2", pageUrlHash: "hash-2", framePath: "/step2", frameDocId: "doc-2", frameUrlHash: "hash-2", formSignature: "form-2" },
        detectedAccount: "alice@example.test",
      },
      expectedUsername: "alice@example.test",
      allowForwardStep: true,
    })).not.toThrow();

    // 向前步骤跨源或换账号：依然拦截且不泄露另一账号名
    expect(() => verifyTargetConsistency({
      expectedBinding: base,
      live: { binding: { ...base, frameOrigin: "https://other.example.test" }, detectedAccount: "alice@example.test" },
      expectedUsername: "alice@example.test",
      allowForwardStep: true,
    })).toThrow(LoginTargetMismatchError);

    let acctErr: unknown;
    try {
      verifyTargetConsistency({
        expectedBinding: base,
        live: { binding: { ...base, pageDocId: "doc-2" }, detectedAccount: "bob@example.test" },
        expectedUsername: "alice@example.test",
        allowForwardStep: true,
      });
    } catch (err) {
      acctErr = err;
    }
    expect(acctErr).toBeInstanceOf(LoginTargetMismatchError);
    expect((acctErr as LoginTargetMismatchError).reason).toBe("account_mismatch");
    expect((acctErr as Error).message).not.toContain("bob@example.test");
  });

  it("assertCredentialAccountMatches 大小写无关放行，不一致时拒停且不泄露另一账号名", () => {
    expect(() => assertCredentialAccountMatches("Alice@Example.Test", "alice@example.test")).not.toThrow();
    expect(() => assertCredentialAccountMatches(undefined, "alice@example.test")).not.toThrow();
    let err: unknown;
    try {
      assertCredentialAccountMatches("alice@example.test", "secret-other@example.test");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(LoginTargetMismatchError);
    expect((err as LoginTargetMismatchError).reason).toBe("account_mismatch");
    expect((err as Error).message).not.toContain("secret-other@example.test");
  });

  it("verifyTargetConsistency 在首步与连续后步都严格校验跨源关联来源页与内嵌入口框架证据", () => {
    const popupBase = {
      targetId: "t-popup-1",
      pageOrigin: "https://idp.example.org",
      pagePath: "/signin",
      pageDocId: "doc-pop-1",
      pageUrlHash: "hash-pop-1",
      frameId: "f-pop-1",
      frameOrigin: "https://idp.example.org",
      framePath: "/signin",
      frameOrdinal: 0,
      inSubframe: false,
      frameDocId: "doc-pop-1",
      frameUrlHash: "hash-pop-1",
      formSignature: "form-pop-1",
      openerTargetId: "t-rp-1",
      openerPageOrigin: "https://rp.example.test",
      openerPageDocId: "doc-rp-1",
      openerFrameId: "f-gsi-1",
      openerFrameOrigin: "https://idp.example.org",
      openerFrameDocId: "doc-gsi-1",
    };

    // 原站与内嵌 IdP iframe 未变：首步与向前步骤（弹窗内跳到 /password）均放行
    expect(() => verifyTargetConsistency({
      expectedBinding: popupBase,
      live: { binding: { ...popupBase }, detectedAccount: "alice@example.test" },
      expectedUsername: "alice@example.test",
      allowForwardStep: false,
    })).not.toThrow();
    expect(() => verifyTargetConsistency({
      expectedBinding: popupBase,
      live: {
        binding: { ...popupBase, pagePath: "/password", pageDocId: "doc-pop-2", pageUrlHash: "hash-pop-2", framePath: "/password", frameDocId: "doc-pop-2", frameUrlHash: "hash-pop-2", formSignature: "form-pop-2" },
        detectedAccount: "alice@example.test",
      },
      expectedUsername: "alice@example.test",
      allowForwardStep: true,
    })).not.toThrow();

    // 任一 opener 字段丢失（原页关闭/失联）或变更（原页导航、iframe 导航或替换），首步和连续后步都必须拒停
    for (const allowForwardStep of [false, true]) {
      for (const [label, patch] of [
        ["原页关闭导致 openerTargetId 缺失", { openerTargetId: undefined }],
        ["openerTargetId 变更", { openerTargetId: "t-rp-other" }],
        ["原页 origin 变更", { openerPageOrigin: "https://evil.example.test" }],
        ["原页刷新或导航（openerPageDocId 变更）", { openerPageDocId: "doc-rp-2" }],
        ["内嵌入口 frame 被替换（openerFrameId 变更）", { openerFrameId: "f-gsi-2" }],
        ["内嵌入口 frame origin 变更", { openerFrameOrigin: "https://evil-idp.example.org" }],
        ["内嵌入口 frame 导航（openerFrameDocId 变更）", { openerFrameDocId: "doc-gsi-2" }],
      ] as const) {
        let caught: unknown;
        try {
          verifyTargetConsistency({
            expectedBinding: popupBase,
            live: {
              binding: { ...popupBase, ...patch },
              detectedAccount: "alice@example.test",
            },
            expectedUsername: "alice@example.test",
            allowForwardStep,
          });
        } catch (e) {
          caught = e;
        }
        expect(caught, `${label} (forward=${allowForwardStep})`).toBeInstanceOf(LoginTargetMismatchError);
        expect((caught as LoginTargetMismatchError).reason, `${label} (forward=${allowForwardStep})`).toBe("target_changed");
      }
    }
  });
});
