// 上下文进度条（489）：拿不到比例时整行不出现；有比例时写数字；压缩时流动并照实写明。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { setLocale } from "../../../shared/i18n.ts";
import "../i18n/en/index.ts";
import { ContextMeter } from "./ContextMeter.tsx";

describe("ContextMeter 上下文进度条", () => {
  it("拿不到用量时不渲染，不显示假数字；但压缩提示照常显示", () => {
    expect(renderToStaticMarkup(<ContextMeter />)).toBe("");
    const compacting = renderToStaticMarkup(<ContextMeter compacting />);
    expect(compacting).toContain("正在压缩上下文…");
    expect(compacting).not.toContain("% 上下文");
  });

  it("有比例时按比例填满，写着百分比，悬停文案是「已用 {n}% 上下文」", () => {
    setLocale("zh-CN");
    const html = renderToStaticMarkup(<ContextMeter percent={62} />);
    expect(html).toContain("width:62%");
    expect(html).toContain(">62%<");
    expect(html).toContain("已用 62% 上下文");
    expect(html).toContain('aria-valuenow="62"');
    expect(html).not.toContain("正在压缩上下文…");

    setLocale("en");
    expect(renderToStaticMarkup(<ContextMeter percent={62} />)).toContain("62% of context used");
    setLocale("zh-CN");
  });

  it("接近压缩点时颜色加重但不报警色，压缩时流动并照实写「正在压缩上下文…」", () => {
    expect(renderToStaticMarkup(<ContextMeter percent={40} />)).not.toContain("high");
    const high = renderToStaticMarkup(<ContextMeter percent={84} />);
    expect(high).toContain("high");
    expect(high).not.toContain("danger");

    const compacting = renderToStaticMarkup(<ContextMeter percent={84} compacting />);
    expect(compacting).toContain("compacting");
    expect(compacting).toContain("正在压缩上下文…");
  });
});
