import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import type { Approval, FillLoginCandidate } from "../../shared/types.ts";
import { answerApproval } from "../src/actions.ts";
import {
  applyBrowserPermissions,
  buildFedCmApprovalSpec,
  buildHttpAuthApprovalSpec,
  buildPermissionApprovalSpec,
  detectPlaywrightOutputNativeUiHints,
  formatBrowserNativeUiState,
  parseFedCmDialogShown,
  parseFetchAuthChallenge,
  probeFedCmOverRawCdp,
  stopPermissionHolds,
  verifyFedCmDialogMatch,
} from "../src/desktop-browser-ui.ts";

describe("desktop-browser-ui CDP parsing and card mapping", () => {
  it("parses FedCm.dialogShown payloads and rejects malformed events", () => {
    expect(parseFedCmDialogShown(null)).toBeUndefined();
    expect(parseFedCmDialogShown({ dialogId: "0", dialogType: "Unknown" })).toBeUndefined();

    const parsed = parseFedCmDialogShown({
      dialogId: "dlg-1",
      dialogType: "AccountChooser",
      title: "使用 idp.example 登录 app.example",
      subtitle: "选择账号",
      accounts: [
        {
          accountId: "acc-1",
          name: "Alice",
          email: "alice@example.test",
          idpConfigUrl: "https://idp.example/fedcm.json",
          loginState: "SignUp",
        },
        {
          accountId: "acc-2",
          name: "Bob",
          email: "bob@example.test",
        },
      ],
    });
    expect(parsed).toEqual({
      dialogId: "dlg-1",
      dialogType: "AccountChooser",
      title: "使用 idp.example 登录 app.example",
      subtitle: "选择账号",
      accounts: [
        {
          index: 0,
          accountId: "acc-1",
          name: "Alice",
          email: "alice@example.test",
          idpConfigUrl: "https://idp.example/fedcm.json",
          loginState: "SignUp",
        },
        {
          index: 1,
          accountId: "acc-2",
          name: "Bob",
          email: "bob@example.test",
        },
      ],
    });
  });

  it("parses Fetch.authRequired payloads", () => {
    expect(parseFetchAuthChallenge({})).toBeUndefined();
    const parsed = parseFetchAuthChallenge({
      requestId: "req-42",
      authChallenge: {
        source: "Server",
        origin: "https://portal.example.test",
        scheme: "basic",
        realm: "Internal Admin",
      },
    });
    expect(parsed).toEqual({
      requestId: "req-42",
      source: "Server",
      origin: "https://portal.example.test",
      scheme: "basic",
      realm: "Internal Admin",
    });
  });

  it("maps FedCM AccountChooser (1, 2, 3+ accounts) and ConfirmIdpLogin to approval specs", () => {
    const oneAccount = buildFedCmApprovalSpec(
      {
        dialogId: "0",
        dialogType: "AccountChooser",
        title: "登录示例站点",
        accounts: [{ index: 0, accountId: "a1", name: "Alice", email: "alice@example.test" }],
      },
      "https://app.example.test/login",
      "完成社区登录",
      "hob",
    );
    expect(oneAccount.options).toHaveLength(2);
    expect(oneAccount.options[0].label).toContain("Alice（alice@example.test）");
    expect(oneAccount.options[1].label).toBe("取消");
    expect(oneAccount.browserUi.kind).toBe("fedcm");
    expect(oneAccount.browserUi.fedcm?.dialogId).toBe("0");
    expect(oneAccount.browserUi.screenId).toBe("hob");
    expect(verifyFedCmDialogMatch({ dialogId: "0", dialogType: "AccountChooser", title: "", accounts: [] }, "0")).toBeUndefined();
    expect(verifyFedCmDialogMatch({ dialogId: "1", dialogType: "AccountChooser", title: "", accounts: [] }, "0")).toContain("弹窗已经换了");
    expect(verifyFedCmDialogMatch(undefined, "0")).toContain("没有打开的 FedCM 弹窗");

    const twoAccounts = buildFedCmApprovalSpec(
      {
        dialogId: "1",
        dialogType: "AccountChooser",
        title: "登录示例站点",
        accounts: [
          { index: 0, accountId: "a1", name: "Alice", email: "alice@example.test" },
          { index: 1, accountId: "a2", name: "Bob", email: "bob@example.test" },
        ],
      },
      "https://app.example.test/login",
      "选择工作账号",
    );
    expect(twoAccounts.options.map((o) => o.key)).toEqual(["A", "B", "C"]);
    expect(twoAccounts.options[1].label).toContain("Bob");

    const confirmIdp = buildFedCmApprovalSpec(
      {
        dialogId: "2",
        dialogType: "ConfirmIdpLogin",
        title: "确认登录 IdP",
        accounts: [],
      },
      "https://app.example.test/login",
      "需要重新登录身份提供方",
    );
    expect(confirmIdp.options).toEqual([
      { key: "A", label: "继续打开身份提供方登录页" },
      { key: "B", label: "取消" },
    ]);
  });

  it("maps permission requests to approval specs with deduplicated permissions", () => {
    const spec = buildPermissionApprovalSpec(
      "https://app.example.test",
      ["notifications", "clipboard-read", "notifications"],
      "granted",
      "接收提醒并读取剪贴板",
      "https://app.example.test/dashboard",
      "hob",
    );
    expect(spec.browserUi.kind).toBe("permission");
    expect(spec.browserUi.permission?.permissions).toEqual(["notifications", "clipboard-read"]);
    expect(spec.options).toHaveLength(2);
    expect(spec.detail).toContain("通知（notifications）");
    expect(spec.detail).toContain("剪贴板读取（clipboard-read）");
  });

  it("maps HTTP auth challenges with and without password manager candidates", () => {
    const noCand = buildHttpAuthApprovalSpec(
      { origin: "https://admin.example.test", scheme: "basic", realm: "Admin Area", source: "Server" },
      "https://admin.example.test/panel",
      "查看监控面板",
      [],
    );
    expect(noCand.browserUi.kind).toBe("http_auth");
    expect(noCand.browserUi.httpAuth?.realm).toBe("Admin Area");
    expect(noCand.options).toHaveLength(2);
    expect(noCand.detail).toContain("密码库里没有匹配条目");

    const cand: FillLoginCandidate = {
      provider: "vault",
      providerName: "密码库",
      id: "v1",
      name: "Admin",
      username: "ops@example.test",
      uris: ["https://admin.example.test"],
    };
    const withCand = buildHttpAuthApprovalSpec(
      { origin: "https://admin.example.test", scheme: "basic", realm: "Admin Area", source: "Server" },
      "https://admin.example.test/panel",
      "查看监控面板",
      [cand],
    );
    expect(withCand.options[0].label).toContain("ops@example.test");
    expect(withCand.detail).toContain("密码不经过助手");
  });

  it("generates native UI hints from playwright-cli output and live FedCM state", () => {
    expect(detectPlaywrightOutputNativeUiHints("### Page\n- URL: https://example.test")).toBeUndefined();

    const fedcmHint = detectPlaywrightOutputNativeUiHints("### Result\nok", {
      dialogId: "0",
      dialogType: "AccountChooser",
      title: "使用 IdP 登录",
      accounts: [{ index: 0, accountId: "a1", name: "Alice", email: "alice@example.test" }],
    });
    expect(fedcmHint).toContain("[Hob 浏览器原生界面提示]");
    expect(fedcmHint).toContain("request_fedcm");
    expect(fedcmHint).toContain("Alice（alice@example.test）");
    expect(fedcmHint).not.toContain("不要绕过用户确认");

    const authHint = detectPlaywrightOutputNativeUiHints("Error: net::ERR_INVALID_AUTH_CREDENTIALS at http://localhost:18432/basic-auth");
    expect(authHint).toContain("request_http_auth");

    const fsaHint = detectPlaywrightOutputNativeUiHints("AbortError: Failed to execute 'showOpenFilePicker': Intercepted by Page.setInterceptFileChooserDialog().");
    expect(fsaHint).toContain("showOpenFilePicker");

    const uploadHint = detectPlaywrightOutputNativeUiHints("Error: ENOENT: no such file or directory, stat '/tmp/hob-eval-432/sample.txt'");
    expect(uploadHint).toContain("desktop_files");
  });

  it("formats inspect snapshot text clearly", () => {
    const text = formatBrowserNativeUiState({
      pageUrl: "http://localhost:18432/permissions",
      origin: "http://localhost:18432",
      permissions: { notifications: "prompt", "clipboard-read": "granted" },
      mediaDevices: { videoInputs: 0, audioInputs: 0 },
      passkeyHint: "请通过 login 预挂认证器",
    });
    expect(text).toContain("当前无正在等待的 FedCM 对话框");
    expect(text).toContain("notifications=prompt");
    expect(text).toContain("摄像头=0，麦克风=0");
    expect(text).toContain("请通过 login 预挂认证器");
  });

  it("probes open FedCM dialog over raw WebSocket CDP without dismissing it", async () => {
    const server = createServer();
    const wss = new WebSocketServer({ server });
    let dismissCalled = false;

    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.method === "Target.getTargets") {
          ws.send(JSON.stringify({
            id: msg.id,
            result: { targetInfos: [{ targetId: "t-1", type: "page", url: "http://localhost:18432/fedcm" }] },
          }));
        } else if (msg.method === "Target.attachToTarget") {
          ws.send(JSON.stringify({ id: msg.id, result: { sessionId: "s-1" } }));
        } else if (msg.method === "FedCm.enable") {
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
          ws.send(JSON.stringify({
            method: "FedCm.dialogShown",
            sessionId: "s-1",
            params: {
              dialogId: "dlg-9",
              dialogType: "AccountChooser",
              title: "使用 localhost 登录",
              accounts: [{ accountId: "acc-1", name: "Alice", email: "alice@eval.test" }],
            },
          }));
        } else if (msg.method === "FedCm.dismissDialog") {
          dismissCalled = true;
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        }
      });
    });

    await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
    const addr = server.address() as { port: number };
    const fakeRuntime = {
      desktop: {
        connection: () => ({ url: `http://127.0.0.1:${addr.port}`, token: "test-token" }),
      },
    } as any;

    try {
      const dialog = await probeFedCmOverRawCdp(fakeRuntime, "hob", 1000);
      expect(dialog).toBeDefined();
      expect(dialog?.dialogId).toBe("dlg-9");
      expect(dialog?.dialogType).toBe("AccountChooser");
      expect(dialog?.accounts[0].email).toBe("alice@eval.test");
      expect(dismissCalled).toBe(false);
    } finally {
      wss.close();
      await new Promise<void>((res) => server.close(() => res()));
    }
  });

  it("skips FedCm.enable when a separate browser-opened modal popup window is active", async () => {
    const server = createServer();
    const wss = new WebSocketServer({ server });
    let fedcmEnabled = false;

    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.method === "Target.getTargets") {
          ws.send(JSON.stringify({
            id: msg.id,
            result: {
              targetInfos: [
                { targetId: "t-rp", type: "page", url: "http://localhost:18432/fedcm" },
                { targetId: "t-idp", type: "page", url: "http://localhost:18433/fedcm/idp-login" },
              ],
            },
          }));
        } else if (msg.method === "Browser.getWindowForTarget") {
          const windowId = msg.params.targetId === "t-rp" ? 100 : 200;
          ws.send(JSON.stringify({ id: msg.id, result: { windowId } }));
        } else if (msg.method === "FedCm.enable") {
          fedcmEnabled = true;
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        }
      });
    });

    await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
    const addr = server.address() as { port: number };
    const fakeRuntime = {
      desktop: {
        connection: () => ({ url: `http://127.0.0.1:${addr.port}`, token: "test-token" }),
      },
    } as any;

    try {
      const dialog = await probeFedCmOverRawCdp(fakeRuntime, "hob", 1000);
      expect(dialog).toBeUndefined();
      expect(fedcmEnabled).toBe(false);
    } finally {
      wss.close();
      await new Promise<void>((res) => server.close(() => res()));
    }
  });

  it("persists Browser.setPermission on a screen WS hold until stopPermissionHolds is called", async () => {
    const server = createServer();
    const wss = new WebSocketServer({ server });
    const received: any[] = [];
    let closedConnections = 0;

    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.method === "Browser.setPermission") {
          received.push(msg.params);
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        }
      });
      ws.on("close", () => { closedConnections += 1; });
    });

    await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
    const addr = server.address() as { port: number };
    const fakeRuntime = {
      desktop: {
        connection: () => ({ url: `http://127.0.0.1:${addr.port}`, token: "test-token" }),
      },
      desktopScreens: {
        ensureScreenReady: async () => ({ cdp: "/cdp/hob" }),
      },
    } as any;

    try {
      const res = await applyBrowserPermissions(
        fakeRuntime,
        "hob",
        "hob",
        "http://localhost:18432",
        ["notifications", "clipboard-read"],
        "granted",
      );
      expect(res).toEqual({ ok: true, applied: ["notifications", "clipboard-read"] });
      expect(received).toHaveLength(2);
      expect(closedConnections).toBe(0);
      stopPermissionHolds(fakeRuntime);
      await new Promise((r) => setTimeout(r, 80));
      expect(closedConnections).toBe(1);
    } finally {
      wss.close();
      await new Promise<void>((res) => server.close(() => res()));
    }
  });

  it("handles browserUi permission rejection and self-completed http_auth in answerApproval", async () => {
    const saved = new Map<string, Approval>();
    const emitted: unknown[] = [];
    const routed: string[] = [];

    const permApproval: Approval = {
      id: "q-perm-1",
      assistantId: "hob",
      title: "允许网站权限：http://localhost:18432",
      detail: "请求通知权限",
      options: [
        { key: "A", label: "允许（通知）" },
        { key: "B", label: "不修改权限" },
      ],
      status: "pending",
      source: "router",
      browserUi: {
        kind: "permission",
        screenId: "hob",
        origin: "http://localhost:18432",
        reason: "测试通知",
        permission: { permissions: ["notifications"], setting: "granted" },
        state: "pending",
      },
      createdAt: new Date().toISOString(),
    };
    const httpApproval: Approval = {
      id: "q-http-1",
      assistantId: "hob",
      title: "HTTP 认证登录：http://localhost:18432",
      detail: "需要 HTTP basic 认证",
      options: [
        { key: "A", label: "我已完成认证 / 提交凭据" },
        { key: "B", label: "取消" },
      ],
      status: "pending",
      source: "router",
      browserUi: {
        kind: "http_auth",
        screenId: "hob",
        origin: "http://localhost:18432",
        reason: "访问受保护页",
        httpAuth: { url: "http://localhost:18432/basic-auth", scheme: "basic", realm: "Portal" },
        state: "pending",
      },
      createdAt: new Date().toISOString(),
    };
    saved.set(permApproval.id, permApproval);
    saved.set(httpApproval.id, httpApproval);

    const fakeRuntime = {
      store: {
        approval: (id: string) => saved.get(id),
        saveApproval: (ap: Approval) => { saved.set(ap.id, ap); },
        delegations: () => [],
      },
      bus: { emit: (ev: unknown) => { emitted.push(ev); } },
      desktopScreens: {
        resolve: (id: string) => (id === "hob" ? { id: "hob", assistantId: "hob", kind: "primary" } : undefined),
        setSessionScreen: () => {},
      },
      router: {
        sessionDesktop: () => undefined,
        answerEvent: async (_aid: string, text: string) => { routed.push(text); },
      },
      jobs: {},
    } as any;

    const r1 = await answerApproval(fakeRuntime, "q-perm-1", { key: "B" });
    expect(r1.status).toBe(200);
    expect(saved.get("q-perm-1")?.status).toBe("answered");
    expect(saved.get("q-perm-1")?.browserUi?.state).toBe("rejected");
    expect(routed.at(-1)).toContain("没有批准修改");

    const r2 = await answerApproval(fakeRuntime, "q-http-1", { key: "A" });
    expect(r2.status).toBe(200);
    expect(saved.get("q-http-1")?.status).toBe("answered");
    expect(saved.get("q-http-1")?.browserUi?.state).toBe("self");
    expect(routed.at(-1)).toContain("完成");
    expect(emitted.length).toBeGreaterThanOrEqual(2);
  });

  it("keeps 0-account FedCM dialog open without calling CDP when user chooses keep-open", async () => {
    const saved = new Map<string, Approval>();
    const routed: string[] = [];
    let desktopTouched = false;

    const zeroAccountSpec = buildFedCmApprovalSpec(
      { dialogId: "dlg-empty", dialogType: "AccountChooser", title: "登录示例站点", accounts: [] },
      "https://app.example.test/login",
      "完成登录",
      "hob",
    );
    const ap: Approval = {
      id: "q-fedcm-empty",
      assistantId: "hob",
      title: zeroAccountSpec.title,
      detail: zeroAccountSpec.detail,
      options: zeroAccountSpec.options,
      status: "pending",
      source: "router",
      browserUi: zeroAccountSpec.browserUi,
      createdAt: new Date().toISOString(),
    };
    saved.set(ap.id, ap);

    const fakeRuntime = {
      store: {
        approval: (id: string) => saved.get(id),
        saveApproval: (next: Approval) => { saved.set(next.id, next); },
        delegations: () => [],
      },
      bus: { emit: () => {} },
      desktop: {
        connection: () => { desktopTouched = true; throw new Error("should not touch desktop"); },
      },
      desktopScreens: {
        resolve: (id: string) => (id === "hob" ? { id: "hob", assistantId: "hob", kind: "primary" } : undefined),
        setSessionScreen: () => {},
      },
      router: {
        sessionDesktop: () => undefined,
        answerEvent: async (_aid: string, text: string) => { routed.push(text); },
      },
      jobs: {},
    } as any;

    const res = await answerApproval(fakeRuntime, "q-fedcm-empty", { key: "B" });
    expect(res.status).toBe(200);
    expect(desktopTouched).toBe(false);
    expect(saved.get("q-fedcm-empty")?.browserUi?.state).toBe("self");
    expect(routed.at(-1)).toContain("自行在云桌面处理");
    expect(routed.at(-1)).not.toContain("取消");
  });

  it("aborts before any CDP side effect when the owning job has already stopped", async () => {
    let desktopTouched = false;
    let expiredId: string | undefined;
    const jobApproval: Approval = {
      id: "q-job-stopped",
      assistantId: "hob",
      title: "允许网站权限：http://localhost:18432",
      detail: "请求通知权限",
      options: [{ key: "A", label: "允许" }, { key: "B", label: "不修改权限" }],
      status: "pending",
      source: "job",
      jobId: "job-1",
      browserUi: {
        kind: "permission",
        screenId: "hob",
        origin: "http://localhost:18432",
        reason: "测试通知",
        permission: { permissions: ["notifications"], setting: "granted" },
        state: "pending",
      },
      createdAt: new Date().toISOString(),
    };
    const fakeRuntime = {
      store: {
        approval: (id: string) => (id === jobApproval.id ? jobApproval : undefined),
        saveApproval: () => {},
        delegations: () => [],
      },
      bus: { emit: () => {} },
      desktop: {
        connection: () => { desktopTouched = true; throw new Error("should not call desktop"); },
      },
      desktopScreens: {
        resolve: () => ({ id: "hob", assistantId: "hob", kind: "primary" }),
        ensureScreenReady: async () => { desktopTouched = true; throw new Error("should not touch screen"); },
      },
      router: { sessionDesktop: () => undefined, answerEvent: async () => {} },
      jobs: {
        // 模拟进入 answerApproval 锁后、副作用前任务被停止
        isStoppingOrEnded: (() => {
          let calls = 0;
          return () => (++calls >= 3);
        })(),
        beginApprovalAnswer: () => () => {},
        expireApproval: (id: string) => { expiredId = id; },
      },
    } as any;

    const res = await answerApproval(fakeRuntime, jobApproval.id, { key: "A" });
    expect(res.status).toBe(409);
    expect(desktopTouched).toBe(false);
    expect(expiredId).toBe(jobApproval.id);
  });

  it("disables intrusive browser bubbles in desktop/chromium-policies.json", () => {
    const policyPath = resolve(import.meta.dirname, "../../desktop/chromium-policies.json");
    const policy = JSON.parse(readFileSync(policyPath, "utf8")) as Record<string, unknown>;
    expect(policy.TranslateEnabled).toBe(false);
    expect(policy.PasswordManagerEnabled).toBe(false);
    expect(policy.AutofillAddressEnabled).toBe(false);
    expect(policy.AutofillCreditCardEnabled).toBe(false);
    expect(policy.DownloadBubbleEnabled).toBe(false);
  });
});
