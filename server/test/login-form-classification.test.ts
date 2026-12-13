import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { decideLogin, pageInfo, prepareLogin, type PageInfo } from "../src/login.ts";
import { DesktopToolSession } from "../src/desktop-tools.ts";
import { makeHob } from "./helpers.ts";

const chromePath = process.env.HOB_TEST_CHROME ?? [
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
].find((path) => existsSync(path));

const describeChrome = chromePath ? describe : describe.skip;

const SITE = "office.example.org";
const IDP = "idp.example.org";

const SECRET_BODY_MARKER = "CONFIDENTIAL_BODY_TOKEN_987654";
const SECRET_INPUT_VALUE = "PRIVATE_INPUT_VALUE_445566";
const SECRET_URL_CODE = "OAUTH_CODE_SECRET_112233";
const SECRET_URL_TOKEN = "JWT_TOKEN_SECRET_778899";
const SECRET_URL_HASH = "HASH_ACCESS_TOKEN_665544";
const SECRET_BASIC_PW = "BASIC_PASS_SECRET_332211";
const SECRET_PATH_JWT = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyIn0.SIGNATURE99887766";

const FIXTURES: Record<string, string> = {
  // 附带 form-probe.mts 的 9 个基线页面
  "/loading": `<p role="status">正在加载…</p><p>${SECRET_BODY_MARKER}</p>`,
  "/federated": `<button type="button">使用机构账号登录</button><p>${SECRET_BODY_MARKER}</p>`,
  "/qr": `<h1>扫描二维码继续</h1><canvas width="120" height="120"></canvas>`,
  "/otp": `<label>验证器中的动态码<input autocomplete="one-time-code"></label>`,
  "/sms": `<label>手机短信验证码<input autocomplete="one-time-code"></label>`,
  "/mail": `<label>邮件验证码<input name="code"></label>`,
  "/coupon": `<label>优惠码<input name="couponCode" value="${SECRET_INPUT_VALUE}"></label>`,
  "/normal": `<form action="/login"><h2>账号登录</h2><input autocomplete="username"><input type="password" autocomplete="current-password"><button type="submit">登录</button><a href="/signup">没有账号？去注册</a><a href="/forgot">忘记密码</a></form>`,
  "/signup": `<form><input autocomplete="username"><input type="password" autocomplete="new-password"></form>`,

  // 扩展正反例页面
  "/qr-with-switch": `<h1>扫描二维码继续</h1><canvas width="120" height="120"></canvas><button type="button">账号密码登录</button>`,
  "/device-confirm": `<h1>请在手机上确认这次登录</h1><p>打开移动客户端并点击批准以继续。</p>`,
  "/device-confirm-alt": `<h1>请在手机上确认这次登录</h1><p>打开移动客户端并点击批准。</p><button type="button">改用验证器应用</button>`,
  "/sms-with-alt": `<form><h2>安全验证</h2><label>手机短信验证码<input autocomplete="one-time-code"></label><button type="submit">验证</button><a href="/otp">改用验证器应用</a></form>`,
  "/mail-with-alt": `<form><h2>安全验证</h2><label>邮件验证码<input name="code"></label><button type="submit">验证</button><button type="button">其他验证方式</button></form>`,
  "/unknown-code": `<form><h2>安全校验</h2><label>验证码<input name="code" autocomplete="one-time-code"></label><button type="submit">继续</button></form>`,
  "/signup-confirm": `<form action="/register"><h2>创建账号</h2><label>邮箱<input type="email" name="email"></label><label>密码<input type="password" name="password"></label><label>确认密码<input type="password" name="confirm_password"></label><button type="submit">立即注册</button></form>`,
  "/reset-password": `<form action="/reset-password"><h2>重置密码</h2><label>新密码<input type="password" name="new_pass" autocomplete="new-password"></label><label>确认新密码<input type="password" name="confirm_pass" autocomplete="new-password"></label><button type="submit">重置密码</button></form>`,
  "/forgot-password": `<form action="/forgot-password"><h2>忘记密码</h2><label>注册邮箱<input type="email" name="email"></label><button type="submit">发送重置邮件</button></form>`,
  "/change-password": `<form action="/account/password"><h2>修改密码</h2><input type="password" name="old_password" autocomplete="current-password"><input type="password" name="new_password" autocomplete="new-password"><input type="password" name="confirm_password" autocomplete="new-password"><button type="submit">保存密码</button></form>`,
  "/invite-code": `<form><h2>加入团队</h2><label>邀请码<input name="inviteCode" value="${SECRET_INPUT_VALUE}"></label><button type="submit">兑换</button></form>`,
  "/newsletter": `<form><h2>订阅周报</h2><label>邮箱<input type="email" name="newsletter"></label><button type="submit">订阅</button></form>`,
  "/captcha-only": `<form><h2>人机校验</h2><label>图形验证码<input name="captcha_code"></label><button type="submit">确认</button></form>`,
  "/login-with-captcha": `<form action="/login"><h2>登录</h2><label>账号<input type="text" name="username" autocomplete="username"></label><label>密码<input type="password" name="password" autocomplete="current-password"></label><label>图形验证码<input type="text" name="captcha_code"></label><button type="submit">登录</button></form>`,
  "/hidden-entry": `<header><button type="button" id="show-login">登录</button></header><main><input type="search" name="q" placeholder="搜索文档"><p>${SECRET_BODY_MARKER}</p></main>`,
  "/two-step-user": `<form action="/step2"><h2>登录</h2><label>工作邮箱<input type="email" name="email" autocomplete="username"></label><button type="submit">下一步</button></form>`,
  "/blank-popup": ``,
  "/passkey-entry": `<h1>登录</h1><button type="button" id="pk">用通行密钥登录</button>`,
};

function makeFixtureRuntime(
  hob: ReturnType<typeof makeHob>,
  options: {
    hasPasskey?: boolean;
    usesPasskeys?: boolean;
    fillsTotp?: boolean;
    hasTotp?: boolean;
    noCredentials?: boolean;
    onSecretRead?: () => void;
  } = {},
) {
  const logins = options.noCredentials
    ? []
    : [{
      id: "cred-1",
      name: "Office Demo",
      username: "reader@example.org",
      uris: [`https://${SITE}/`],
      hasPassword: true,
      hasTotp: options.hasTotp ?? true,
      ...(options.hasPasskey ? { hasPasskey: true, rpIds: [SITE] } : {}),
    }];
  return {
    ...hob.runtime,
    desktopScreens: undefined,
    plugins: {
      hasCredentialProvider: () => true,
      credentialProviders: (_assistant: string, role: string) => [
        { pluginId: "vault", providerName: "测试密码库", service: "vault", tool: role, role },
      ],
      callCredential: async (provider: { role: string }) => {
        if (provider.role === "list") return { logins };
        options.onSecretRead?.();
        return { username: "reader@example.org", password: "NEVER_LEAK_PASSWORD_999", totp: "JBSWY3DPEHPK3PXP" };
      },
      fillsTotp: () => options.fillsTotp ?? true,
      usesPasskeys: () => options.usesPasskeys ?? false,
      credentialRolesForPlugin: () => ["list", "secret", "save"],
      supportsPasskeys: () => true,
    },
  } as any;
}

function decisionTag(decision: Awaited<ReturnType<typeof decideLogin>>): string {
  if (decision.kind === "approval") {
    return `approval${decision.totp ? "-totp" : decision.passkey ? "-passkey" : ""}`;
  }
  return decision.kind;
}

describeChrome("C 线表单分类、无框交接与零模型调用（真 Chrome + 本地隔离夹具）", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await chromium.launch({
      executablePath: chromePath,
      headless: true,
      args: ["--no-sandbox", "--disable-background-networking"],
    });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
  });

  async function withContext(run: (context: BrowserContext, page: Page) => Promise<void>) {
    const context = await browser.newContext({ serviceWorkers: "block" });
    await context.route("**/*", (route) => {
      const parsed = new URL(route.request().url());
      if (parsed.hostname === SITE) {
        const key = parsed.pathname.startsWith("/token/") ? "/federated" : parsed.pathname;
        const html = FIXTURES[key];
        if (html !== undefined) {
          return route.fulfill({ contentType: "text/html; charset=utf-8", body: html ? `<!doctype html><meta charset="utf-8">${html}` : "" });
        }
      }
      if (parsed.hostname === IDP && parsed.pathname === "/oauth/authorize") {
        return route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: `<!doctype html><meta charset="utf-8"><form><h2>机构统一登录</h2><input autocomplete="username"><input type="password" autocomplete="current-password"><button type="submit">登录</button></form>`,
        });
      }
      return route.abort();
    });
    try {
      const page = await context.newPage();
      await run(context, page);
    } finally {
      await context.close();
    }
  }

  it("覆盖 form-probe 全部 9 页：加载/第三方不十分钟自动 self，短信/邮件/优惠码不当验证器，注册不当登录，且全程零模型调用", async () => {
    const hob = makeHob({}, { memory: "off" });
    const streamSpy = vi.spyOn(hob.faux.provider, "streamSimple").mockImplementation(() => {
      throw new Error("login 工具内部不允许调用模型");
    });
    const openSpy = vi.spyOn(hob.runtime.pi, "open").mockImplementation(() => {
      throw new Error("login 工具内部不允许打开模型会话");
    });
    let secretReads = 0;
    const runtime = makeFixtureRuntime(hob, { onSecretRead: () => { secretReads++; } });

    try {
      await withContext(async (_ctx, page) => {
        const probe = async (path: string, screenId: string) => {
          await page.goto(`https://${SITE}${path}`);
          const info = await pageInfo(page);
          const first = await decideLogin(runtime, "hob", SITE, undefined, info, { screenId });
          const second = await decideLogin(runtime, "hob", SITE, undefined, info, { screenId });
          return { info, first, second };
        };

        // 1. 加载中：两次都返回脱敏状态，不自动 self，第二次标出未见进展
        const loading = await probe("/loading", "sc-loading");
        expect(loading.info.pageKind).toBe("loading");
        expect(decisionTag(loading.first)).toBe("message");
        expect(decisionTag(loading.second)).toBe("message");
        if (loading.first.kind === "message" && loading.second.kind === "message") {
          expect(loading.first.text).not.toContain(SECRET_BODY_MARKER);
          expect(loading.second.text).toMatch(/未见变化|未见进展|没有变化/);
        }

        // 2. 只有第三方登录按钮：两次都返回脱敏状态交给当前助手，不自动 self
        const federated = await probe("/federated", "sc-fed");
        expect(federated.info.pageKind).toBe("federated_only");
        expect(federated.info.signals?.hasFederatedTrigger).toBe(true);
        expect(decisionTag(federated.first)).toBe("message");
        expect(decisionTag(federated.second)).toBe("message");
        if (federated.first.kind === "message" && federated.second.kind === "message") {
          expect(federated.first.text).not.toContain(SECRET_BODY_MARKER);
          expect(federated.second.text).toMatch(/未见变化|未见进展|没有变化/);
        }

        // 3. 纯扫码页：明确本人动作，直接返回 self 并说明扫码原因
        const qr = await probe("/qr", "sc-qr");
        expect(qr.info.pageKind).toBe("qr");
        expect(decisionTag(qr.first)).toBe("self");
        expect(decisionTag(qr.second)).toBe("self");
        if (qr.first.kind === "self") {
          expect(qr.first.detail).toContain("二维码");
          expect(qr.first.why).toContain("二维码");
        }

        // 4. 验证器动态码：识别为 TOTP 并走 approval-totp
        const otp = await probe("/otp", "sc-otp");
        expect(otp.info.pageKind).toBe("totp");
        expect(otp.info.otpIndex).toBe(0);
        expect(otp.info.signals?.otpChannel).toBe("totp");
        expect(decisionTag(otp.first)).toBe("approval-totp");
        expect(decisionTag(otp.second)).toBe("approval-totp");

        // 5. 手机短信验证码：不当作 TOTP，不触发密码库动态口令审批
        const sms = await probe("/sms", "sc-sms");
        expect(sms.info.pageKind).toBe("sms_code");
        expect(sms.info.otpIndex).toBeUndefined();
        expect(sms.info.signals?.otpChannel).toBe("sms");
        expect(decisionTag(sms.first)).toBe("self");
        expect(decisionTag(sms.second)).toBe("self");
        if (sms.first.kind === "self") {
          expect(sms.first.detail).toContain("短信");
          expect(sms.first.why).toContain("短信");
        }

        // 6. 邮件验证码：不当作 TOTP，不触发密码库动态口令审批
        const mail = await probe("/mail", "sc-mail");
        expect(mail.info.pageKind).toBe("email_code");
        expect(mail.info.otpIndex).toBeUndefined();
        expect(mail.info.signals?.otpChannel).toBe("email");
        expect(decisionTag(mail.first)).toBe("self");
        expect(decisionTag(mail.second)).toBe("self");
        if (mail.first.kind === "self") {
          expect(mail.first.detail).toContain("邮件");
          expect(mail.first.why).toContain("邮件");
        }

        // 7. 优惠码：业务表单，不触发 TOTP、登录审批或 self，也不回传输入值
        const coupon = await probe("/coupon", "sc-coupon");
        expect(coupon.info.pageKind).toBe("business_form");
        expect(coupon.info.otpIndex).toBeUndefined();
        expect(coupon.info.usernameIndex).toBeUndefined();
        expect(decisionTag(coupon.first)).toBe("message");
        expect(decisionTag(coupon.second)).toBe("message");
        if (coupon.first.kind === "message") {
          expect(coupon.first.text).not.toContain(SECRET_INPUT_VALUE);
        }

        // 8. 普通登录页（含页内「去注册 / 忘记密码」链接对照）：仍准确识别为登录审批
        const normal = await probe("/normal", "sc-normal");
        expect(normal.info.pageKind).toBe("login");
        expect(normal.info.usernameIndex).toBe(0);
        expect(normal.info.passwordIndex).toBe(1);
        expect(decisionTag(normal.first)).toBe("approval");
        expect(decisionTag(normal.second)).toBe("approval");

        // 9. 注册新密码页：不触发已有账号登录审批或 self，提示改用 fill_new_password
        const signup = await probe("/signup", "sc-signup");
        expect(signup.info.pageKind).toBe("signup");
        expect(decisionTag(signup.first)).toBe("message");
        expect(decisionTag(signup.second)).toBe("message");
        if (signup.first.kind === "message") {
          expect(signup.first.text).toContain("fill_new_password");
        }
      });

      expect(secretReads).toBe(0);
      expect(streamSpy).not.toHaveBeenCalled();
      expect(openSpy).not.toHaveBeenCalled();
    } finally {
      streamSpy.mockRestore();
      openSpy.mockRestore();
      hob.close();
    }
  }, 60_000);

  it("区分有切换入口的扫码/短信/邮件/设备确认、来源不明验证码、注册/改密/重置、业务表单和图形验证码", async () => {
    const hob = makeHob({}, { memory: "off" });
    const streamSpy = vi.spyOn(hob.faux.provider, "streamSimple").mockImplementation(() => {
      throw new Error("login 工具内部不允许调用模型");
    });
    const runtime = makeFixtureRuntime(hob);

    try {
      await withContext(async (_ctx, page) => {
        const check = async (path: string, screenId: string) => {
          await page.goto(`https://${SITE}${path}`);
          const info = await pageInfo(page);
          const first = await decideLogin(runtime, "hob", SITE, undefined, info, { screenId });
          const second = await decideLogin(runtime, "hob", SITE, undefined, info, { screenId });
          return { info, first, second };
        };

        // 扫码但有「账号密码登录」切换按钮：先交给当前助手切换，不直接 self
        const qrSwitch = await check("/qr-with-switch", "sc-qr-sw");
        expect(qrSwitch.info.signals?.hasQrPrompt).toBe(true);
        expect(qrSwitch.info.signals?.hasLoginTrigger).toBe(true);
        expect(decisionTag(qrSwitch.first)).toBe("message");
        expect(decisionTag(qrSwitch.second)).toBe("message");

        // 纯设备确认 -> self；带「改用验证器应用」切换入口 -> message
        const devPure = await check("/device-confirm", "sc-dev");
        expect(devPure.info.pageKind).toBe("device_confirm");
        expect(decisionTag(devPure.first)).toBe("self");

        const devAlt = await check("/device-confirm-alt", "sc-dev-alt");
        expect(devAlt.info.signals?.hasAltMethodTrigger).toBe(true);
        expect(decisionTag(devAlt.first)).toBe("message");

        // 短信 / 邮件页带「改用验证器 / 其他验证方式」切换入口：先交给助手检查切换，不误填 TOTP
        const smsAlt = await check("/sms-with-alt", "sc-sms-alt");
        expect(smsAlt.info.pageKind).toBe("sms_code");
        expect(smsAlt.info.otpIndex).toBeUndefined();
        expect(smsAlt.info.signals?.hasAltMethodTrigger).toBe(true);
        expect(decisionTag(smsAlt.first)).toBe("message");

        const mailAlt = await check("/mail-with-alt", "sc-mail-alt");
        expect(mailAlt.info.pageKind).toBe("email_code");
        expect(mailAlt.info.otpIndex).toBeUndefined();
        expect(mailAlt.info.signals?.hasAltMethodTrigger).toBe(true);
        expect(decisionTag(mailAlt.first)).toBe("message");

        // 来源不明的通用验证码框：证据不够不猜测、不填 TOTP
        const unknownCode = await check("/unknown-code", "sc-unk-code");
        expect(unknownCode.info.pageKind).toBe("unknown_code");
        expect(unknownCode.info.otpIndex).toBeUndefined();
        expect(unknownCode.info.signals?.otpChannel).toBe("unknown");
        expect(decisionTag(unknownCode.first)).toBe("message");
        expect(decisionTag(unknownCode.second)).toBe("message");

        // 注册（确认密码）、重置密码、忘记密码、修改密码：都不触发登录审批
        for (const [path, expectedKind] of [
          ["/signup-confirm", "signup"],
          ["/reset-password", "password_reset"],
          ["/forgot-password", "password_reset"],
          ["/change-password", "password_reset"],
        ] as const) {
          const res = await check(path, `sc-${path}`);
          expect(res.info.pageKind).toBe(expectedKind);
          expect(decisionTag(res.first)).toBe("message");
          expect(decisionTag(res.second)).toBe("message");
        }

        // 邀请码、订阅周报、独立图形验证码：不误判为登录或 TOTP
        for (const path of ["/invite-code", "/newsletter", "/captcha-only"]) {
          const res = await check(path, `sc-${path}`);
          expect(res.info.otpIndex).toBeUndefined();
          expect(res.info.usernameIndex).toBeUndefined();
          expect(decisionTag(res.first)).toBe("message");
          if (res.first.kind === "message") expect(res.first.text).not.toContain(SECRET_INPUT_VALUE);
        }

        // 登录表单附带图形验证码：账号密码照常识别，但图形验证码不误识别为 TOTP
        const loginCaptcha = await check("/login-with-captcha", "sc-login-cap");
        expect(loginCaptcha.info.pageKind).toBe("login");
        expect(loginCaptcha.info.usernameIndex).toBe(0);
        expect(loginCaptcha.info.passwordIndex).toBe(1);
        expect(loginCaptcha.info.otpIndex).toBeUndefined();
        expect(loginCaptcha.info.signals?.hasCaptcha).toBe(true);
        expect(decisionTag(loginCaptcha.first)).toBe("approval");

        // 隐藏登录入口（页头登录按钮 + 搜索框）：不十分钟自动 self，提示检测到入口
        const hidden = await check("/hidden-entry", "sc-hidden");
        expect(hidden.info.pageKind).toBe("no_form");
        expect(hidden.info.signals?.hasLoginTrigger).toBe(true);
        expect(decisionTag(hidden.first)).toBe("message");
        expect(decisionTag(hidden.second)).toBe("message");
        if (hidden.first.kind === "message") expect(hidden.first.text).not.toContain(SECRET_BODY_MARKER);

        // 两步登录第一步（仅用户名框 + 下一步）：正常识别为登录页
        const twoStep = await check("/two-step-user", "sc-twostep");
        expect(twoStep.info.pageKind).toBe("login");
        expect(twoStep.info.usernameIndex).toBe(0);
        expect(decisionTag(twoStep.first)).toBe("approval");
      });

      expect(streamSpy).not.toHaveBeenCalled();
    } finally {
      streamSpy.mockRestore();
      hob.close();
    }
  }, 60_000);

  it("空白弹窗（about:blank 与同站空页）、关联页签汇报与 URL/敏感参数彻底脱敏", async () => {
    const hob = makeHob({}, { memory: "off" });
    const streamSpy = vi.spyOn(hob.faux.provider, "streamSimple").mockImplementation(() => {
      throw new Error("login 工具内部不允许调用模型");
    });
    const runtime = makeFixtureRuntime(hob);

    try {
      await withContext(async (context, page) => {
        // 1. 当前页 URL 含敏感 query / hash / JWT path / 原始页面正文：返回值中严禁泄露任何敏感段
        await page.goto(`https://${SITE}/token/${SECRET_PATH_JWT}?code=${SECRET_URL_CODE}&token=${SECRET_URL_TOKEN}&password=${SECRET_BASIC_PW}#access_token=${SECRET_URL_HASH}`);
        const sensitiveInfo = await pageInfo(page);
        const sensitiveDecision = await decideLogin(runtime, "hob", SITE, undefined, sensitiveInfo, { screenId: "sc-sanitize" });
        expect(sensitiveDecision.kind).toBe("message");
        if (sensitiveDecision.kind === "message") {
          expect(sensitiveDecision.text).toContain(`https://${SITE}/token/`);
          for (const secret of [SECRET_BODY_MARKER, SECRET_URL_CODE, SECRET_URL_TOKEN, SECRET_URL_HASH, SECRET_BASIC_PW, SECRET_PATH_JWT]) {
            expect(sensitiveDecision.text).not.toContain(secret);
          }
        }

        // 2. 另一个标签页已打开带敏感参数的第三方登录页，当前页为同站空白弹窗
        const idpTab = await context.newPage();
        await idpTab.goto(`https://${IDP}/oauth/authorize?code=${SECRET_URL_CODE}&token=${SECRET_URL_TOKEN}#access_token=${SECRET_URL_HASH}`);
        await page.goto(`https://${SITE}/blank-popup`);

        const blankSameSite = await pageInfo(page);
        expect(blankSameSite.pageKind).toBe("blank");
        expect(blankSameSite.signals?.relatedTabs).toEqual([
          expect.objectContaining({ url: `https://${IDP}/oauth/authorize`, host: IDP, state: "form" }),
        ]);
        const d1 = await decideLogin(runtime, "hob", SITE, undefined, blankSameSite, { screenId: "sc-blank-same" });
        const d2 = await decideLogin(runtime, "hob", SITE, undefined, blankSameSite, { screenId: "sc-blank-same" });
        expect(d1.kind).toBe("message");
        expect(d2.kind).toBe("message");
        if (d1.kind === "message") {
          expect(d1.text).toContain(`https://${IDP}/oauth/authorize`);
          expect(d1.text).not.toContain(SECRET_URL_CODE);
          expect(d1.text).not.toContain(SECRET_URL_TOKEN);
          expect(d1.text).not.toContain(SECRET_URL_HASH);
        }

        // 3. about:blank 弹窗：不抛异常，返回可操作的空白弹窗状态与关联页签，且不自动 self
        const blankTab = await context.newPage();
        await blankTab.goto("about:blank");
        const aboutBlank = await pageInfo(blankTab);
        expect(aboutBlank.pageKind).toBe("blank");
        const b1 = await decideLogin(runtime, "hob", SITE, undefined, aboutBlank, { screenId: "sc-about-blank" });
        const b2 = await decideLogin(runtime, "hob", SITE, undefined, aboutBlank, { screenId: "sc-about-blank" });
        expect(b1.kind).toBe("message");
        expect(b2.kind).toBe("message");
        if (b1.kind === "message") {
          expect(b1.text).toContain("about:blank");
          expect(b1.text).toContain(`https://${IDP}/oauth/authorize`);
          expect(b1.text).not.toContain(SECRET_URL_CODE);
        }
      });

      expect(streamSpy).not.toHaveBeenCalled();
    } finally {
      streamSpy.mockRestore();
      hob.close();
    }
  }, 60_000);

  it("存在通行密钥的站点在非通行密钥页不误触发通行密钥；显式 passkey 与通行密钥入口页照常触发", async () => {
    const hob = makeHob({}, { memory: "off" });
    const streamSpy = vi.spyOn(hob.faux.provider, "streamSimple").mockImplementation(() => {
      throw new Error("login 工具内部不允许调用模型");
    });
    const runtime = makeFixtureRuntime(hob, { hasPasskey: true, usesPasskeys: true });

    try {
      await withContext(async (_ctx, page) => {
        // 加载页 / 第三方按钮页 / 优惠码页 / 隐藏入口页：即使账号存了通行密钥，也不直接弹通行密钥批准卡
        for (const path of ["/loading", "/federated", "/coupon", "/hidden-entry"]) {
          await page.goto(`https://${SITE}${path}`);
          const info = await pageInfo(page);
          const decision = await decideLogin(runtime, "hob", SITE, undefined, info, { screenId: `sc-pk-${path}` });
          expect(decisionTag(decision)).toBe("message");
        }

        // 页面明确提供通行密钥登录按钮：正常出通行密钥批准卡
        await page.goto(`https://${SITE}/passkey-entry`);
        const pkInfo = await pageInfo(page);
        expect(pkInfo.pageKind).toBe("passkey");
        expect(pkInfo.signals?.hasPasskeyTrigger).toBe(true);
        const pkDecision = await decideLogin(runtime, "hob", SITE, undefined, pkInfo, { screenId: "sc-pk-ok" });
        expect(decisionTag(pkDecision)).toBe("approval-passkey");

        // 显式传 passkey: true：即使在普通页也走通行密钥流程
        await page.goto(`https://${SITE}/hidden-entry`);
        const hiddenInfo = await pageInfo(page);
        const explicitPk = await decideLogin(runtime, "hob", SITE, undefined, hiddenInfo, { screenId: "sc-pk-exp", passkey: true });
        expect(decisionTag(explicitPk)).toBe("approval-passkey");
      });

      expect(streamSpy).not.toHaveBeenCalled();
    } finally {
      streamSpy.mockRestore();
      hob.close();
    }
  }, 60_000);

  it("显式 self: true 始终尊重，用户接管云桌面时立即让位，均零模型调用", async () => {
    const hob = makeHob({}, { memory: "off" });
    const streamSpy = vi.spyOn(hob.faux.provider, "streamSimple").mockImplementation(() => {
      throw new Error("login 工具内部不允许调用模型");
    });
    const runtime = makeFixtureRuntime(hob);

    const withPageSpy = vi.spyOn(DesktopToolSession.prototype, "withCurrentPage").mockImplementation(async () => {
      throw new Error("用户正在操作云桌面，等用户操作完再试；着急的话，用 ask_user 问一声。");
    });
    const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();

    try {
      // 用户接管时 prepareLogin 立即让位报错，不绕过接管检查
      await expect(prepareLogin(runtime, "hob", SITE, undefined, false)).rejects.toThrow("用户正在操作云桌面");

      // 显式 self: true 尊重用户自己登录，直接返回 self
      const explicitSelf = await prepareLogin(runtime, "hob", SITE, undefined, true);
      expect(explicitSelf.kind).toBe("self");

      // 旧测试构造的轻量 PageInfo（不含 pageKind/signals）仍保持向后兼容
      const legacyOtp: PageInfo = { url: `https://${SITE}/verify`, pageUrl: `https://${SITE}/verify`, host: SITE, port: "", frameUrl: `https://${SITE}/verify`, frameOrdinal: 0, inputs: [], otpIndex: 0 };
      expect(decisionTag(await decideLogin(runtime, "hob", SITE, undefined, legacyOtp, { screenId: "sc-legacy" }))).toBe("approval-totp");
      expect(streamSpy).not.toHaveBeenCalled();
    } finally {
      withPageSpy.mockRestore();
      disposeSpy.mockRestore();
      streamSpy.mockRestore();
      hob.close();
    }
  });
});
