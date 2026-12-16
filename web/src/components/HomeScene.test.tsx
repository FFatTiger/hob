import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AssistantSummary } from "../../../shared/types.ts";

vi.mock("../sprites.tsx", () => ({ Avatar: ({ sprite, free, motion }: { sprite: string; free?: boolean; motion?: string }) => <span className="avatar" data-sprite={sprite} data-free={String(Boolean(free))} data-motion={motion ?? ""} /> }));

import { dayPeriod, HomeScene } from "./HomeScene.tsx";

const hob: AssistantSummary = {
  id: "hob",
  name: "Hob",
  duty: "主助手",
  sprite: "hob",
  primary: true,
  pinned: true,
  hidden: false,
  notify: true,
  createdAt: "2026-01-01T00:00:00Z",
  unread: 0,
  busy: false,
};

describe("HomeScene 像素小景", () => {
  it("按本地小时切分清晨、白天、傍晚、夜晚四个时段", () => {
    expect(dayPeriod(0)).toBe("night");
    expect(dayPeriod(5)).toBe("night");
    expect(dayPeriod(6)).toBe("morning");
    expect(dayPeriod(10)).toBe("morning");
    expect(dayPeriod(11)).toBe("day");
    expect(dayPeriod(16)).toBe("day");
    expect(dayPeriod(17)).toBe("dusk");
    expect(dayPeriod(19)).toBe("dusk");
    expect(dayPeriod(20)).toBe("night");
    expect(dayPeriod(23)).toBe("night");
  });

  it("桌面与手机紧凑构图均渲染主助手现有无圆底头像且不引入外链图片", () => {
    const desktopDay = renderToStaticMarkup(<HomeScene assistant={hob} hour={14} busy={false} />);
    expect(desktopDay).toContain('data-period="day"');
    expect(desktopDay).toContain('data-sprite="hob"');
    expect(desktopDay).toContain('data-free="true"');
    expect(desktopDay).toContain('data-motion="home"');
    expect(desktopDay).not.toContain("http://");
    expect(desktopDay).not.toContain("https://");

    const mobileNight = renderToStaticMarkup(<HomeScene assistant={hob} hour={22} busy compact />);
    expect(mobileNight).toContain("hscene compact");
    expect(mobileNight).toContain('data-period="night"');
    expect(mobileNight).toContain('data-motion="work"');
    expect(mobileNight).toContain("var(--sc-star)");
    expect(mobileNight).toContain("var(--sc-lamp-bulb)");
  });
});
