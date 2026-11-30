import { describe, expect, it } from "vitest";
import { createMock } from "../src/mock.ts";
import { BUILTIN_AVATAR_SERIES } from "../../shared/avatar-series.ts";
import { avatarStyleEntryName, groupAvatarSeries } from "../../shared/avatar-styles.ts";

describe("演示数据：头像两行", () => {
  it("画廊里自带火苗、动物的四种画风、一套沿用动物做的、一套自己设计的、一套设计中的草稿", async () => {
    const boot = await createMock("s1").bootstrap();
    const shapes = groupAvatarSeries([...BUILTIN_AVATAR_SERIES, ...boot.avatars.series]);
    const byName = new Map(shapes.map((shape) => [shape.name, shape]));

    // 火苗：自己一个形象，一种画风「像素」
    expect(byName.get("火苗")?.styles.map(avatarStyleEntryName)).toEqual(["像素"]);

    // 动物：自带的四种画风 + 一套用「沿用动物」做的（画风用系列自己的名字）+ 插件装的 + 一套设计中的
    const animals = byName.get("动物")!;
    expect(animals.castId).toBe("animals");
    expect(animals.styles.map(avatarStyleEntryName)).toEqual(["扁平插画", "黏土玩偶", "像素", "手绘动画", "水墨动物", "水彩动物（演示）", "森林小队"]);
    expect(animals.styles.find((entry) => entry.series.name === "水墨动物")?.series.design?.status).toBe("draft");

    // 自己设计的、没有角色表的：自己一个形象，画风显示原画风
    const monsters = byName.get("水彩小怪兽")!;
    expect(monsters.castId).toBeUndefined();
    expect(monsters.styles.map(avatarStyleEntryName)).toEqual(["原画风"]);
    expect(monsters.series.origin?.source).toBe("user");

    // 设计中的草稿也是一个形象
    const robots = byName.get("圆脸机器人")!;
    expect(robots.series.design?.status).toBe("draft");
    expect(robots.styles.map(avatarStyleEntryName)).toEqual(["原画风"]);
  });
});
