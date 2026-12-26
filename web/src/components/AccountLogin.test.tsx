import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthInfo, Me } from "../../../shared/accounts.ts";

const mocks = vi.hoisted(() => ({
  me: null as Me | null,
  entry: { failed: false as false | string } as { app?: "app" | "cli"; reset?: string; provider?: string; linked?: string; failed: false | string },
}));

vi.mock("../store.ts", () => ({
  useApp: () => ({ me: mocks.me, locale: "zh-CN" }),
  enterAfterLogin: vi.fn(),
  setLocale: vi.fn(),
  whoAmI: vi.fn(async () => mocks.me),
}));

vi.mock("../account.ts", () => ({
  get authEntry() { return mocks.entry; },
  clearAuthEntry: vi.fn(),
  accountApi: {
    signIn: vi.fn(),
    signUp: vi.fn(),
    forgot: vi.fn(),
    reset: vi.fn(),
    social: vi.fn(),
    approveApp: vi.fn(),
    logout: vi.fn(),
  },
}));

vi.mock("./HomeScene.tsx", () => ({ HomeScene: () => <div className="hscene" /> }));

import { AccountLogin, CliCodeStep } from "./AccountLogin.tsx";

const auth: AuthInfo = {
  mode: "multi",
  serverVersion: "2.0.1",
  password: true,
  signUp: "closed",
  canResetPassword: false,
  cliLogin: true,
  providers: [],
};

beforeEach(() => {
  mocks.me = { id: "owner", name: "Robin", email: "robin@example.com", role: "owner", can: { hostSettings: true } };
  mocks.entry = { failed: false };
});

describe("AccountLogin 命令行登录", () => {
  it("app-login=cli 确认页显示命令行说明和继续按钮，App 确认页保持不变", () => {
    mocks.entry = { app: "cli", failed: false };
    const cliHtml = renderToStaticMarkup(<AccountLogin auth={auth} />);
    expect(cliHtml).toContain("登录命令行");
    expect(cliHtml).toContain("终端中的 hob 命令将以 robin@example.com 登录，可以使用此账号对话、批准操作和管理应用。如非本人发起，请关闭此页面。");
    expect(cliHtml).toContain("继续");
    expect(cliHtml).not.toContain("登录 Hob App");

    mocks.entry = { app: "app", failed: false };
    const appHtml = renderToStaticMarkup(<AccountLogin auth={auth} />);
    expect(appHtml).toContain("登录 Hob App");
    expect(appHtml).toContain("Hob App 将以 robin@example.com 登录。如非本人在手机上发起，请关闭此页面。");
  });

  it("确认后原地显示代码、等宽只读框、复制按钮与有效期提示", () => {
    const code = "hobCliDemoCode0123456789abcdefghijkLMNOPQRS";
    const html = renderToStaticMarkup(<CliCodeStep code={code} />);
    expect(html).toContain("将代码粘贴到终端");
    expect(html).toContain(`value="${code}"`);
    expect(html).toMatch(/readonly/i);
    expect(html).toContain('class="mono"');
    expect(html).toContain(">复制<");
    expect(html).toContain("代码 10 分钟内有效，请勿转发。");
  });
});
