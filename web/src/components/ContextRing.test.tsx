// 上下文圆环（489）：拿不到比例时整块不出现；有比例时悬停文案带数字；压缩时转动并写明。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { setLocale } from "../../../shared/i18n.ts";
import "../i18n/en/index.ts";
import { ContextRing } from "./ContextRing.tsx";

describe("ContextRing 上下文圆环", () => {
  it("拿不到用量时不渲染，不显示假数字；但压缩提示照常显示", () => {
    expect(renderToStaticMarkup(<ContextRing />)).toBe("");
    const spinning = renderToStaticMarkup(<ContextRing spinning />);
    expect(spinning).toContain("正在压缩上下文…");
    expect(spinning).not.toContain("% 上下文");
  });

  it("有比例时画圆环，悬停 / 点按文案是「已用 {n}% 上下文」", () => {
    setLocale("zh-CN");
    const html = renderToStaticMarkup(<ContextRing percent={62} />);
    expect(html).toContain("已用 62% 上下文");
    expect(html).toContain("stroke-dasharray");
    expect(html).not.toContain("正在压缩上下文…");

    setLocale("en");
    expect(renderToStaticMarkup(<ContextRing percent={62} />)).toContain("62% of context used");
    setLocale("zh-CN");
  });

  it("接近压缩点时颜色加重但不报警色，压缩时转动并照实写「正在压缩上下文…」", () => {
    const normal = renderToStaticMarkup(<ContextRing percent={40} />);
    expect(normal).not.toContain("high");
    const high = renderToStaticMarkup(<ContextRing percent={84} />);
    expect(high).toContain("high");
    expect(high).not.toContain("danger");

    const spinning = renderToStaticMarkup(<ContextRing percent={84} spinning />);
    expect(spinning).toContain("spinning");
    expect(spinning).toContain("正在压缩上下文…");
  });
});
