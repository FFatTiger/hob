import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ErrorState, humanizeError } from "./ErrorState.tsx";

function findButtons(node: ReactNode): ReactElement<{ onClick?: () => void }>[] {
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap(findButtons);
  const el = node as ReactElement<{ children?: ReactNode; onClick?: () => void }>;
  const own = el.type === "button" ? [el] : [];
  return [...own, ...findButtons(el.props?.children)];
}

describe("ErrorState", () => {
  it("把常见底层英文报错转成用户看得懂的一句话", () => {
    expect(humanizeError("Failed to fetch")).toBe("无法连接服务器，请检查网络或确认服务是否正常运行");
    expect(humanizeError("无法连接 Hob：Failed to fetch")).toBe("无法连接服务器，请检查网络或确认服务是否正常运行");
    expect(humanizeError("MCP connection closed")).toBe("插件连接已断开，请检查配置或重试");
    expect(humanizeError("500 Internal Server Error")).toBe("服务内部出错，请稍后重试");
    expect(humanizeError("自定义中文错误")).toBe("自定义中文错误");
  });

  it("渲染出错原因和重试按钮，并能触发重试回调", () => {
    const onRetry = vi.fn();
    const el = ErrorState({ title: "应用加载失败", error: "Failed to fetch", onRetry });
    const html = renderToStaticMarkup(el);
    expect(html).toContain('role="alert"');
    expect(html).toContain("应用加载失败：无法连接服务器，请检查网络或确认服务是否正常运行");
    expect(html).toContain("重试");

    const buttons = findButtons(el);
    expect(buttons).toHaveLength(1);
    buttons[0]!.props.onClick?.();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
