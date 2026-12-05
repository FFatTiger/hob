// 应用图标（票 359）：三种图标各画成什么样、没有图标信息时退回应用名首字、底色亮的时候用深色字。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AppSummary, AppIcon } from "../../../shared/types.ts";
import { AppIcon as Icon, iconInk } from "./AppIcon.tsx";

const app = (icon?: AppIcon): AppSummary => ({
  id: "daka", name: "每日打卡", summary: "", assistantId: "hob", status: "running", since: "2026-01-01", autostart: true,
  ...(icon ? { icon } : {}),
});

describe("应用图标", () => {
  it("图片填满方块，大小和版本地址都照服务端给的来", () => {
    const html = renderToStaticMarkup(<Icon app={app({ kind: "image", url: "/api/apps/daka/icon?v=abc" })} size={34} />);
    expect(html).toContain('class="app-icon has-img"');
    expect(html).toContain('src="/api/apps/daka/icon?v=abc"');
    expect(html).toContain("--app-icon-size:34px");
    expect(html).toContain('alt=""');
  });

  it("emoji 居中写出来", () => {
    expect(renderToStaticMarkup(<Icon app={app({ kind: "emoji", text: "📦" })} />)).toContain(">📦</span>");
  });

  it("首字的底色是助手代表色，字按对比度用白色或深色", () => {
    const orange = renderToStaticMarkup(<Icon app={app({ kind: "letter", text: "每", color: "#2fbf71" })} />);
    expect(orange).toContain("background:#2fbf71");
    expect(orange).toContain(">每</span>");
    expect(iconInk("#2fbf71")).toBe("#1d1d1f");
    expect(iconInk("#ffcf4a")).toBe("#1d1d1f");
    expect(iconInk("#334155")).toBe("#ffffff");
  });

  it("老数据没有图标时按名字第一个字画，英文首字母大写", () => {
    expect(renderToStaticMarkup(<Icon app={app()} />)).toContain(">每</span>");
    expect(renderToStaticMarkup(<Icon app={{ ...app(), name: "ledger" }} />)).toContain(">L</span>");
  });
});
