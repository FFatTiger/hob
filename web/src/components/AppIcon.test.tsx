// 应用图标（票 359）：三种来源各画成什么样：设过的图片、设过的预设、没有图标信息时用通用的「应用」预设。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { APP_ICON_PRESET_NAMES } from "../../../shared/app-icons.ts";
import type { AppSummary, AppIcon } from "../../../shared/types.ts";
import { AppIcon as Icon, PresetAppIcon } from "./AppIcon.tsx";

const app = (icon?: AppIcon): AppSummary => ({
  id: "daka", name: "每日打卡", summary: "", assistantId: "hob", status: "running", since: "2026-01-01", autostart: true,
  ...(icon ? { icon } : {}),
});

describe("应用图标", () => {
  it("图片填满方块，地址和大小都照给的来", () => {
    const html = renderToStaticMarkup(<Icon app={app({ kind: "image", url: "/api/apps/daka/icon?v=abc" })} size={34} />);
    expect(html).toContain('class="app-icon has-img"');
    expect(html).toContain('src="/api/apps/daka/icon?v=abc"');
    expect(html).toContain("--app-icon-size:34px");
    expect(html).toContain('alt=""');
  });

  it("预设画成白色线条加底色，底色照记录里的", () => {
    const html = renderToStaticMarkup(<Icon app={app({ kind: "preset", name: "orders", color: "teal" })} />);
    expect(html).toContain('class="app-icon has-preset"');
    expect(html).toContain("background:#15938d");
    expect(html).toContain("<svg");
    expect(html).toContain("stroke-width=\"1.7\"");
  });

  it("没有图标信息时是通用的「应用」预设，底色按应用 id 挑", () => {
    const html = renderToStaticMarkup(<Icon app={app()} />);
    expect(html).toContain('class="app-icon has-preset"');
    expect(html).toBe(renderToStaticMarkup(<Icon app={app()} />));
    expect(html).toContain("background:");
  });

  it("名字或底色认不出来时退回通用的「应用」和按它挑的颜色", () => {
    const html = renderToStaticMarkup(<PresetAppIcon name={"spaceship" as never} color={"gold" as never} />);
    expect(html).toContain('class="app-icon has-preset"');
    expect(html).toContain("background:");
  });

  it("每个预设都有能画出来的线条画", () => {
    expect(APP_ICON_PRESET_NAMES.length).toBeGreaterThanOrEqual(28);
    for (const name of APP_ICON_PRESET_NAMES) {
      const html = renderToStaticMarkup(<PresetAppIcon name={name} color="slate" />);
      expect(html).toContain("<svg");
      expect(html).toMatch(/<(path|rect|circle)/);
      expect(html).not.toContain("undefined");
    }
  });
});
