import { existsSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { answerApproval } from "../src/actions.ts";
import { currentPage, DesktopToolSession } from "../src/desktop-tools.ts";
import { LOGIN_DESCRIPTION } from "../src/login.ts";
import { buildSystemPrompt, buildWorkerPrompt, loginLine } from "../src/prompt.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { writeSecret } from "../src/secrets.ts";
import { hobBuiltinSkillFile } from "../src/skills.ts";
import { registerLoginTool } from "../src/worker-tools.ts";
import { call, makeHob, text, waitFor, type TestHob } from "./helpers.ts";

const chromePath = process.env.HOB_TEST_CHROME ?? [
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
].find((path) => existsSync(path));

const describeChrome = chromePath ? describe : describe.skip;

const APP_HOST = "portal.example.org";
const IDP_HOST = "idp.example.org";
const SENSITIVE_OAUTH_CODE = "GROUP_OAUTH_CODE_SECRET_8899";
const SENSITIVE_HASH_TOKEN = "GROUP_HASH_TOKEN_SECRET_7766";
const SENSITIVE_BODY_TEXT = "INTERNAL_PORTAL_BODY_SECRET_5544";
const VAULT_PASSWORD = "NEVER_LEAK_HANDOFF_PW_1234";

function attachCredentialMock(hob: TestHob, logins: Array<Record<string, unknown>>) {
  const spies = [
    vi.spyOn(hob.runtime.plugins, "hasCredentialProvider").mockReturnValue(true),
    vi.spyOn(hob.runtime.plugins, "hasPasswordGenerator").mockReturnValue(true),
    vi.spyOn(hob.runtime.plugins, "displayName").mockReturnValue("测试密码库"),
    vi.spyOn(hob.runtime.plugins, "credentialProviders").mockImplementation((_assistant: string, role: string) => [
      { pluginId: "vault", providerName: "测试密码库", service: "vault", tool: role, role: role as any },
    ]),
    vi.spyOn(hob.runtime.plugins, "inspectCredentialProviders").mockReturnValue({
      ready: [{ pluginId: "vault", providerName: "测试密码库", service: "vault", tool: "list", role: "list",
        capabilities: { canList: true, canSecret: true, canSave: true, fillTotp: true, usePasskeys: true, supportsPasskeys: true } }],
      unavailable: [],
    }),
    vi.spyOn(hob.runtime.plugins, "callCredential").mockImplementation(async (provider: { role: string }) => {
      if (provider.role === "list") return { logins };
      return { username: "lin@example.org", password: VAULT_PASSWORD };
    }),
    vi.spyOn(hob.runtime.plugins, "fillsTotp").mockReturnValue(true),
    vi.spyOn(hob.runtime.plugins, "usesPasskeys").mockReturnValue(true),
    vi.spyOn(hob.runtime.plugins, "supportsPasskeys").mockReturnValue(true),
    vi.spyOn(hob.runtime.plugins, "credentialRolesForPlugin").mockReturnValue(["list", "secret", "save", "generate"]),
  ];
  return () => { for (const spy of spies) spy.mockRestore(); };
}

function enableMockDesktop(hob: TestHob) {
  hob.runtime.settings.setDesktop(hob.runtime.settings.get().revision, { enabled: true, url: "http://127.0.0.1:16080" });
  writeSecret(hob.home, "desktop:token", "mock-desktop-token-track-c");
}

function extractToolResults(messages: unknown[], toolName: string): string[] {
  return (messages as Array<{ role?: string; toolName?: string; content?: Array<{ text?: string }> }>)
    .filter((m) => m.role === "toolResult" && m.toolName === toolName)
    .map((m) => (m.content ?? []).map((p) => p.text ?? "").join(""));
}

describeChrome("C 线助手接续行为与三端一致性（假模型 + 隔离假站 + 真 Chrome）", () => {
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

  async function withFakeContext(run: (context: BrowserContext) => Promise<void>) {
    const context = await browser.newContext({ serviceWorkers: "block" });
    let loadingDone = false;
    await context.route("**/*", (route) => {
      const u = new URL(route.request().url());
      if (u.hostname === APP_HOST) {
        if (u.pathname === "/hidden-portal") {
          return route.fulfill({
            contentType: "text/html; charset=utf-8",
            body: `<!doctype html><meta charset="utf-8">
              <header><button type="button" id="open-login" onclick="document.getElementById('login-box').style.display='block'">登录</button></header>
              <main><p>${SENSITIVE_BODY_TEXT}</p><input type="search" name="q" placeholder="搜索">
              <form method="post" id="login-box" style="display:none" action="/signin">
                <input type="email" name="email" autocomplete="username">
                <input type="password" name="password" autocomplete="current-password">
                <button type="submit">登录</button>
              </form></main>`,
          });
        }
        if (u.pathname === "/federated") {
          return route.fulfill({
            contentType: "text/html; charset=utf-8",
            body: `<!doctype html><meta charset="utf-8"><p>${SENSITIVE_BODY_TEXT}</p><button type="button">使用机构账号登录</button>`,
          });
        }
        if (u.pathname === "/loading-job") {
          if (u.searchParams.get("ready") === "1") loadingDone = true;
          const body = loadingDone
            ? `<form method="post" action="/signin"><h2>登录</h2><input type="email" name="email" autocomplete="username"><input type="password" name="password" autocomplete="current-password"><button type="submit">登录</button></form>`
            : `<p role="status">正在加载…</p><p>${SENSITIVE_BODY_TEXT}</p>`;
          return route.fulfill({ contentType: "text/html; charset=utf-8", body: `<!doctype html><meta charset="utf-8">${body}` });
        }
        if (u.pathname === "/qr") {
          return route.fulfill({
            contentType: "text/html; charset=utf-8",
            body: `<!doctype html><meta charset="utf-8"><h1>扫描二维码继续</h1><canvas width="100" height="100"></canvas>`,
          });
        }
      }
      if (u.hostname === IDP_HOST && u.pathname === "/oauth/authorize") {
        return route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: `<!doctype html><meta charset="utf-8"><form method="post" action="/auth"><h2>机构统一登录</h2><input type="email" name="email" autocomplete="username"><input type="password" name="password" autocomplete="current-password"><button type="submit">登录</button></form>`,
        });
      }
      return route.abort();
    });
    try {
      await run(context);
    } finally {
      await context.close();
    }
  }

  it("单聊：隐藏登录入口先返回脱敏状态，助手在 login 外展开入口后续调拿到批准卡（不误出 self 卡）", async () => {
    const hob = makeHob({}, { memory: "off" });
    enableMockDesktop(hob);
    const restorePlugins = attachCredentialMock(hob, [
      { id: "portal-1", name: "Portal", username: "lin@example.org", uris: [`https://${APP_HOST}/`], hasPassword: true },
    ]);

    await withFakeContext(async (context) => {
      const page = await context.newPage();
      await page.goto(`https://${APP_HOST}/hidden-portal`);
      const withPageSpy = vi.spyOn(DesktopToolSession.prototype, "withCurrentPage").mockImplementation(async (run, site) => {
        const picked = await currentPage(context.pages(), site);
        return run(picked ?? page);
      });
      const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
      const observedToolResults: string[] = [];

      try {
        hob.faux.setResponses([
          call("login", { action: "password", site: APP_HOST, reason: "下载月度账单" }),
          (ctx: { messages: unknown[] }) => {
            observedToolResults.push(...extractToolResults(ctx.messages, "login"));
            return text("我先查看页面并展开登录入口。");
          },
        ]);

        await hob.runtime.router.send("hob", { text: "帮我打开门户下载账单" });
        await hob.runtime.router.waitIdle("hob");

        // 第 1 次 login：没有误发 self 卡，返回可操作的入口提示
        expect(hob.runtime.store.approvals()).toHaveLength(0);
        expect(observedToolResults.at(-1)).toContain("unsafe_form");
        expect(observedToolResults.at(-1)).not.toContain(SENSITIVE_BODY_TEXT);

        // 助手在 login 外部点击折叠登录入口，表单出现后再调 login
        await page.locator("#open-login").click();
        hob.faux.setResponses([
          call("login", { action: "password", site: APP_HOST, reason: "下载月度账单" }),
          text("请批准填写门户登录。"),
        ]);
        await hob.runtime.router.send("hob", { text: "入口已经展开，继续登录" });
        await hob.runtime.router.waitIdle("hob");

        const approvals = hob.runtime.store.approvals();
        expect(approvals).toHaveLength(1);
        expect(approvals[0]).toMatchObject({
          status: "pending",
          title: `在 ${APP_HOST} 登录`,
          login: { site: APP_HOST, fillLogin: { host: APP_HOST, state: "pending" } },
        });
      } finally {
        withPageSpy.mockRestore();
        disposeSpy.mockRestore();
      }
    });

    restorePlugins();
    hob.close();
  }, 60_000);

  it("群聊：第三方页返回脱敏关联弹窗摘要（去敏感 URL 参数），助手切到弹窗续调拿到群内批准卡", async () => {
    const hob = makeHob({}, { memory: "off" });
    enableMockDesktop(hob);
    const restorePlugins = attachCredentialMock(hob, [
      { id: "idp-1", name: "机构统一登录", username: "lin@example.org", uris: [`https://${IDP_HOST}/`], hasPassword: true },
    ]);
    const group = hob.runtime.groups.create({ name: "财务协作", purpose: "核对账单", ownerId: "hob", members: ["hob"] });

    await withFakeContext(async (context) => {
      const mainTab = await context.newPage();
      await mainTab.goto(`https://${APP_HOST}/federated`);
      const popupTab = await context.newPage();
      await popupTab.goto(`https://${IDP_HOST}/oauth/authorize?code=${SENSITIVE_OAUTH_CODE}#access_token=${SENSITIVE_HASH_TOKEN}`);

      const withPageSpy = vi.spyOn(DesktopToolSession.prototype, "withCurrentPage").mockImplementation(async (run, site) => {
        const picked = await currentPage(context.pages(), site);
        return run(picked ?? mainTab);
      });
      const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
      const seenToolResults: string[] = [];

      try {
        hob.faux.setResponses([
          // 1. 助手先按原站调用 login
          call("login", { action: "password", site: APP_HOST, reason: "核对群内月度账单" }),
          // 2. 收到脱敏的关联弹窗摘要后，直接对已出现登录表单的 IdP 站点续调 login
          (ctx: { messages: unknown[] }) => {
            const latest = extractToolResults(ctx.messages, "login").at(-1);
            if (latest !== undefined) seenToolResults.push(latest);
            return call("login", { action: "password", site: IDP_HOST, reason: "核对群内月度账单" });
          },
          text("已请用户批准登录机构统一登录页。"),
        ]);

        await hob.runtime.groups.send(group.id, { text: "帮我在财务系统登录并看账单" });
        await waitFor(() => hob.runtime.store.approvals().length >= 1, 10_000);
        await waitFor(() => hob.runtime.groups.summary(group.id).busy.length === 0, 10_000);

        // 第一次返回包含脱敏关联弹窗，绝不含敏感 URL 参数或页面正文
        expect(seenToolResults[0]).toContain(`https://${IDP_HOST}`);
        expect(seenToolResults[0]).not.toContain(SENSITIVE_OAUTH_CODE);
        expect(seenToolResults[0]).not.toContain(SENSITIVE_HASH_TOKEN);
        expect(seenToolResults[0]).not.toContain(SENSITIVE_BODY_TEXT);

        // 最终在群里落的是真正的 fillLogin 批准卡，而不是过早的 self 卡
        const approvals = hob.runtime.store.approvals();
        expect(approvals).toHaveLength(1);
        expect(approvals[0]).toMatchObject({
          groupId: group.id,
          status: "pending",
          title: `在 ${IDP_HOST} 登录`,
          login: { site: IDP_HOST, fillLogin: { host: IDP_HOST, state: "pending" } },
        });
      } finally {
        withPageSpy.mockRestore();
        disposeSpy.mockRestore();
      }
    });

    restorePlugins();
    hob.close();
  }, 60_000);

  it("后台任务：加载中两次调用都不自动 self，加载完成后任务续调拿到 fillLogin 批准卡，拒绝后任务停止", async () => {
    const hob = makeHob({}, { memory: "off" });
    enableMockDesktop(hob);
    const restorePlugins = attachCredentialMock(hob, [
      { id: "portal-1", name: "Portal", username: "lin@example.org", uris: [`https://${APP_HOST}/`], hasPassword: true },
    ]);

    await withFakeContext(async (context) => {
      const page = await context.newPage();
      await page.goto(`https://${APP_HOST}/loading-job`);
      const withPageSpy = vi.spyOn(DesktopToolSession.prototype, "withCurrentPage").mockImplementation(async (run, site) => {
        const picked = await currentPage(context.pages(), site);
        return run(picked ?? page);
      });
      const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
      const relaySpy = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
      const workerResults: string[] = [];

      try {
        hob.faux.setResponses([
          // 第 1 次：加载中
          call("login", { action: "password", site: APP_HOST, reason: "后台抓取账单" }),
          // 第 2 次：仍然加载中（不应自动变成 self，应带无进展提示）
          (ctx: { messages: unknown[] }) => {
            const latest = extractToolResults(ctx.messages, "login").at(-1);
            if (latest !== undefined) workerResults.push(latest);
            return call("login", { action: "password", site: APP_HOST, reason: "后台抓取账单" });
          },
          // 第 3 次：先完成加载（模拟页面加载完毕），再续调 login 拿到真正的 fillLogin 批准卡
          (ctx: { messages: unknown[] }) => {
            const latest = extractToolResults(ctx.messages, "login").at(-1);
            if (latest !== undefined) workerResults.push(latest);
            return call("login", { action: "password", site: APP_HOST, reason: "后台抓取账单" });
          },
          // 用户拒绝后任务立刻停止，不再重试 login
          call("report", { outcome: "stuck", result: "用户拒绝了登录授权，已停止尝试。" }),
        ]);

        // 在第 2 次 login 结束后、第 3 次进入 withCurrentPage 前，让页面加载完登录表单
        let calls = 0;
        withPageSpy.mockImplementation(async (run, site) => {
          calls++;
          if (calls === 3) {
            await page.goto(`https://${APP_HOST}/loading-job?ready=1`);
          }
          const picked = await currentPage(context.pages(), site);
          return run(picked ?? page);
        });

        const job = await hob.runtime.jobs.start("hob", { title: "抓取月度账单", instruction: "登录门户并下载账单" });
        await waitFor(() => hob.runtime.store.job(job.id)?.status === "waiting", 10_000);

        // 前两次加载中都返回脱敏 message，第二次带未见变化提示，且没有发出 self 卡
        expect(workerResults[0]).toContain("no_form");
        expect(workerResults[0]).not.toContain(SENSITIVE_BODY_TEXT);
        expect(workerResults[1]).toContain("no_form");

        const pendingApproval = hob.runtime.store.approvals().find((a) => a.jobId === job.id)!;
        expect(pendingApproval).toMatchObject({
          source: "job",
          status: "pending",
          title: `在 ${APP_HOST} 登录`,
          login: { fillLogin: { host: APP_HOST, state: "pending" } },
        });

        // 对照：用户拒绝授权（选 A 不允许）-> 立即停止，不填密码、不重复发卡
        const rejected = await answerApproval(hob.runtime, pendingApproval.id, { key: "A" });
        expect(rejected.status).toBe(200);
        await hob.runtime.jobs.waitIdle(10_000);

        expect(hob.runtime.store.approval(pendingApproval.id)?.login?.fillLogin?.state).toBe("rejected");
        expect(hob.runtime.store.approvals().filter((a) => a.jobId === job.id)).toHaveLength(1);
        expect(hob.runtime.store.job(job.id)?.status).toBe("stuck");
      } finally {
        relaySpy.mockRestore();
        withPageSpy.mockRestore();
        disposeSpy.mockRestore();
      }
    });

    restorePlugins();
    hob.close();
  }, 60_000);

  it("对照组：纯扫码直接走本人登录卡、显式 self 与用户另发消息过期均受尊重，且单聊/群/任务工具与提示词口径一致", async () => {
    const hob = makeHob({}, { memory: "off" });
    enableMockDesktop(hob);
    const restorePlugins = attachCredentialMock(hob, [
      { id: "portal-1", name: "Portal", username: "lin@example.org", uris: [`https://${APP_HOST}/`], hasPassword: true },
    ]);
    const group = hob.runtime.groups.create({ name: "运维群", purpose: "巡检", ownerId: "hob", members: ["hob"] });
    hob.runtime.store.saveJob({
      id: "t-consistency",
      assistantId: "hob",
      title: "一致性校验",
      instruction: "核对",
      status: "running",
      createdAt: new Date().toISOString(),
      stats: { reads: 0, commands: 0, edits: 0 },
      activity: [],
    });

    try {
      // 1. 工具描述与参数在单聊、群聊、后台任务三端完全一致
      const singleLogin = buildRouterTools(hob.runtime, "hob").find((t) => t.name === "login")!;
      const groupLogin = buildRouterTools(hob.runtime, "hob", { groupId: group.id }).find((t) => t.name === "login")!;
      const workerLogin = registerLoginTool(hob.runtime, "t-consistency", false, true);

      expect(singleLogin.description).toBe(LOGIN_DESCRIPTION);
      expect(groupLogin.description).toBe(LOGIN_DESCRIPTION);
      expect(workerLogin.description).toBe(LOGIN_DESCRIPTION);
      for (const tool of [singleLogin, groupLogin, workerLogin]) {
        expect(tool.description).toContain("按批准范围提交");
        expect(tool.description).not.toContain("填好后由你点登录按钮");
      }
      expect(singleLogin.parameters).toEqual(groupLogin.parameters);
      expect(singleLogin.parameters).toEqual(workerLogin.parameters);
      // 工具说明不包含结束本轮提示（符合 prompt-rewrite 规范）
      expect(JSON.stringify({ description: LOGIN_DESCRIPTION, parameters: singleLogin.parameters })).not.toMatch(/本轮|不要再输出/);

      // 2. 系统提示词与手册同步反映第一阶段协议
      const promptOpts = {
        timezone: "Asia/Shanghai",
        aboutYou: { name: "", language: "", notes: "" },
        memory: "off" as const,
        desktopEnabled: true,
        credentialsEnabled: true,
        totpSetupEnabled: true,
        passkeysEnabled: true,
        abilities: { exec: true, write: true, image: false },
      };
      const routerPrompt = buildSystemPrompt(hob.runtime.store, "hob", promptOpts);
      const workerPrompt = buildWorkerPrompt(hob.runtime.store, "t-consistency", promptOpts);
      const expectedLine = loginLine(true, true);
      expect(routerPrompt).toContain(expectedLine);
      expect(workerPrompt).toContain(expectedLine);
      expect(expectedLine).toContain("关联页签");
      expect(expectedLine).toContain("fill_new_password");
      expect(expectedLine).toContain("邮箱");
      expect(expectedLine).toContain("已提交");
      expect(expectedLine).toContain("不重复点击");
      expect(expectedLine).toContain("原站");
      expect(expectedLine).not.toContain("填好后你点登录按钮");

      const guide = readFileSync(hobBuiltinSkillFile("hob-guide").replace("SKILL.md", "references/desktop-and-login.md"), "utf8");
      expect(guide).toContain("脱敏状态");
      expect(guide).toContain("非登录表单");
      expect(guide).toContain("验证器动态口令");

      // 3. 纯扫码页直接出本人操作卡；用户另发其他消息时旧卡自动过期
      await withFakeContext(async (context) => {
        const page = await context.newPage();
        await page.goto(`https://${APP_HOST}/qr`);
        const withPageSpy = vi.spyOn(DesktopToolSession.prototype, "withCurrentPage").mockResolvedValue({} as any);
        withPageSpy.mockImplementation(async (run) => run(page));
        const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
        try {
          hob.faux.setResponses([call("login", { action: "self", site: APP_HOST, reason: "扫码登录" }), text("请在云桌面扫码。")]);
          await hob.runtime.router.send("hob", { text: "帮我登一下这个扫码站" });
          await hob.runtime.router.waitIdle("hob");
          const qrCard = hob.runtime.store.approvals().at(-1)!;
          expect(qrCard).toMatchObject({ status: "pending", title: `需要登录：${APP_HOST}`, options: [{ key: "A", label: "已登录" }] });
          expect(qrCard.login?.reason).toContain("扫码");

          // 用户另发消息 -> 原等待卡立即过期
          hob.faux.setResponses([text("好的，先不登录了。")]);
          await hob.runtime.router.send("hob", { text: "先别管这个了，换件事" });
          await hob.runtime.router.waitIdle("hob");
          expect(hob.runtime.store.approval(qrCard.id)?.status).toBe("expired");
        } finally {
          withPageSpy.mockRestore();
          disposeSpy.mockRestore();
        }
      });
    } finally {
      restorePlugins();
      hob.close();
    }
  }, 60_000);
});
