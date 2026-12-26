import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("../store.ts", () => ({
  loadRemoteAccess: vi.fn(),
  setRemoteAccess: vi.fn(),
  setNotice: vi.fn(),
  closeSub: vi.fn(),
}));

import { RemoteAccessContent } from "./RemoteAccessSettings.tsx";

const noop = () => undefined;

describe("RemoteAccessContent", () => {
  it("渲染 ready 关闭状态与三选一控件", () => {
    const html = renderToStaticMarkup(
      <RemoteAccessContent
        view={{ state: "ready", mode: "off" }}
        error={null}
        busyMode={null}
        checking={false}
        onRefresh={noop}
        onSelect={noop}
        onRetryProblem={noop}
      />,
    );
    expect(html).toContain("远程访问");
    expect(html).toContain("通过 Tailscale 在其他网络中打开 Hob，也可以填写自己的 VPN 或反向代理地址。");
    expect(html).toContain("关闭");
    expect(html).toContain("仅 Tailscale 网络");
    expect(html).toContain("公网");
    expect(html).toContain("只能通过现有地址打开 Hob。");
  });

  it("渲染已开启状态（serve 与 funnel）及地址与复制按钮", () => {
    const serveHtml = renderToStaticMarkup(
      <RemoteAccessContent
        view={{ state: "ready", mode: "serve", url: "https://hob-box.tail9a21.ts.net" }}
        error={null}
        busyMode={null}
        checking={false}
        onRefresh={noop}
        onSelect={noop}
        onRetryProblem={noop}
      />,
    );
    expect(serveHtml).toContain("登录同一个 Tailscale 网络的设备可以打开。");
    expect(serveHtml).toContain("https://hob-box.tail9a21.ts.net");
    expect(serveHtml).toContain("复制");

    const funnelHtml = renderToStaticMarkup(
      <RemoteAccessContent
        view={{ state: "ready", mode: "funnel", url: "https://hob-box.tail9a21.ts.net" }}
        error={null}
        busyMode={null}
        checking={false}
        onRefresh={noop}
        onSelect={noop}
        onRetryProblem={noop}
      />,
    );
    expect(funnelHtml).toContain("任何人都可以打开登录页面，请使用安全的登录密码。");
  });

  it("渲染失败提示（带启用链接或命令）与执行中状态", () => {
    const html = renderToStaticMarkup(
      <RemoteAccessContent
        view={{
          state: "ready",
          mode: "off",
          problem: {
            text: "当前 Tailscale 网络尚未启用此功能。",
            link: "https://login.tailscale.com/f/serve?node=abc",
            command: "sudo tailscale set --operator=alice",
          },
        }}
        error={null}
        busyMode="serve"
        checking={false}
        onRefresh={noop}
        onSelect={noop}
        onRetryProblem={noop}
      />,
    );
    expect(html).toContain("正在开启…");
    expect(html).toContain("当前 Tailscale 网络尚未启用此功能。");
    expect(html).toContain("前往启用");
    expect(html).toContain("https://login.tailscale.com/f/serve?node=abc");
    expect(html).toContain("sudo tailscale set --operator=alice");
    expect(html).toContain("重试");
  });

  it("渲染 missing、offline 和 container 状态", () => {
    const missingHtml = renderToStaticMarkup(
      <RemoteAccessContent
        view={{ state: "missing", mode: "off" }}
        error={null}
        busyMode={null}
        checking={false}
        onRefresh={noop}
        onSelect={noop}
        onRetryProblem={noop}
      />,
    );
    expect(missingHtml).toContain("未找到 Tailscale。请在运行 Hob 的电脑上安装并登录 Tailscale。");
    expect(missingHtml).toContain("https://tailscale.com/download");
    expect(missingHtml).toContain("下载 Tailscale");
    expect(missingHtml).toContain("重新检查");

    const offlineHtml = renderToStaticMarkup(
      <RemoteAccessContent
        view={{ state: "offline", mode: "off" }}
        error={null}
        busyMode={null}
        checking={false}
        onRefresh={noop}
        onSelect={noop}
        onRetryProblem={noop}
      />,
    );
    expect(offlineHtml).toContain("Tailscale 未连接。请在运行 Hob 的电脑上登录并连接 Tailscale。");
    expect(offlineHtml).toContain("重新检查");

    const containerHtml = renderToStaticMarkup(
      <RemoteAccessContent
        view={{
          state: "container",
          mode: "off",
          hostCommands: [
            "tailscale serve --bg --https=443 http://127.0.0.1:30148",
            "tailscale serve --bg --https=8443 http://127.0.0.1:30149",
          ],
        }}
        error={null}
        busyMode={null}
        checking={false}
        onRefresh={noop}
        onSelect={noop}
        onRetryProblem={noop}
      />,
    );
    expect(containerHtml).toContain("Hob 运行在容器中。请在主机上安装 Tailscale，并运行以下命令：");
    expect(containerHtml).toContain("tailscale serve --bg --https=443 http://127.0.0.1:30148");
    expect(containerHtml).toContain("应用使用以下命令：");
    expect(containerHtml).toContain("tailscale serve --bg --https=8443 http://127.0.0.1:30149");
    expect(containerHtml).toContain("运行后，通过 Tailscale 地址打开 Hob。");
  });

  it("渲染 manual 模式：输入框、单按钮切换（复制/保存）、http 警告与所有状态显示 problem", () => {
    // 已保存且未修改：右侧显示复制，不重复渲染下方地址行，表单带 noValidate
    const savedHtml = renderToStaticMarkup(
      <RemoteAccessContent
        view={{ state: "ready", mode: "manual", url: "http://100.91.30.86:30148" }}
        error={null}
        busyMode={null}
        checking={false}
        onRefresh={noop}
        onSelect={noop}
        onRetryProblem={noop}
      />,
    );
    expect(savedHtml).toContain("手动填写地址");
    expect(savedHtml).toContain("使用自己的 VPN 或反向代理时，填写从其他网络打开 Hob 的地址。");
    expect(savedHtml).toContain('noValidate=""');
    expect(savedHtml).toContain("http://100.91.30.86:30148");
    expect(savedHtml).toContain("http 地址不加密，请只在可信的局域网或 VPN 中使用。");
    expect(savedHtml).toContain("ra-note warn");
    expect(savedHtml).toContain("复制");
    expect(savedHtml).not.toContain(">保存<");
    expect(savedHtml.match(/http:\/\/100\.91\.30\.86:30148/g)?.length).toBe(1);
    expect(savedHtml).not.toContain("未找到 Tailscale");
    expect(savedHtml).not.toContain("https://tailscale.com/download");

    // 改过输入框内容后，按钮切换为主按钮「保存」
    const editedHtml = renderToStaticMarkup(
      <RemoteAccessContent
        view={{ state: "ready", mode: "manual", url: "https://hob.example.com" }}
        manualUrl="https://hob2.example.com"
        error={null}
        busyMode={null}
        checking={false}
        onRefresh={noop}
        onSelect={noop}
        onRetryProblem={noop}
      />,
    );
    expect(editedHtml).toContain("https://hob2.example.com");
    expect(editedHtml).toContain(">保存<");
    expect(editedHtml).not.toContain(">复制<");
    expect(editedHtml).not.toContain("http 地址不加密");

    // missing 与手动草稿状态下都能显示 view.problem
    const missingProblemHtml = renderToStaticMarkup(
      <RemoteAccessContent
        view={{ state: "missing", mode: "off", problem: { text: "未找到 Tailscale。" } }}
        error={null}
        busyMode={null}
        checking={false}
        onRefresh={noop}
        onSelect={noop}
        onRetryProblem={noop}
      />,
    );
    expect(missingProblemHtml).toContain("未找到 Tailscale。");
    expect(missingProblemHtml).toContain("重试");

    const draftProblemHtml = renderToStaticMarkup(
      <RemoteAccessContent
        view={{ state: "ready", mode: "funnel", url: "https://hob-box.tail9a21.ts.net", problem: { text: "Tailscale 设置失败，请稍后重试。" } }}
        manualDraft
        manualUrl="https://hob.example.com"
        error={null}
        busyMode={null}
        checking={false}
        onRefresh={noop}
        onSelect={noop}
        onRetryProblem={noop}
      />,
    );
    expect(draftProblemHtml).toContain("https://hob.example.com");
    expect(draftProblemHtml).toContain("Tailscale 设置失败，请稍后重试。");
    expect(draftProblemHtml).toContain(">保存<");
  });
});
