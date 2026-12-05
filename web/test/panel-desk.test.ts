import { describe, expect, it } from "vitest";
import { setLocale } from "../../shared/i18n.ts";
import "../src/i18n/en/index.ts";
import { desktopUserWhere, panelDesk } from "../src/panel-stack.ts";

const groups = [
  { id: "g", name: "网站项目", ownerId: "po", members: ["dev", "po", "qa"] },
  { id: "t", name: "深色模式", parentId: "g", ownerId: "po", members: ["dev", "po", "qa"] },
  { id: "t2", name: "登录重构", parentId: "g", ownerId: "po", members: ["dev", "po", "qa"] },
  { id: "g2", name: "运维群", ownerId: "dev", members: ["dev"] },
];
const assistants = [
  { id: "po", name: "产品" },
  { id: "dev", name: "开发" },
  { id: "qa", name: "测试" },
  { id: "solo", name: "个人助理" },
];
const profiles = { po: "s-po", dev: "s-dev", qa: "s-qa", solo: "s-solo" };
const screens = (...running: string[]) => ["s-po", "s-dev", "s-qa", "s-solo"].map((id) => ({ id, running: running.includes(id) }));

describe("panelDesk：右栏云桌面按会话呈现", () => {
  it("单聊：屏幕没休眠就显示小屏，当前会话在用 / 别处在用 / 没人用分三种状态；休眠了收成 asleep", () => {
    // 当前会话在用：实时，可自动展开
    expect(panelDesk([], "solo", null, groups, {
      screens: screens("s-solo"),
      profiles,
      users: { "s-solo": [{ assistantId: "solo", jobId: "j-1", place: {} }] },
    })).toEqual({
      aid: "solo", screenId: "s-solo", awake: true, running: true, status: "active", watch: ["s-solo"], activeWatch: ["s-solo"],
    });

    // 别的会话在用：照样显示小屏，标「…正在用」，但不自动展开
    expect(panelDesk([], "solo", null, groups, {
      screens: screens("s-solo"),
      profiles,
      users: { "s-solo": [{ assistantId: "solo", jobId: "j-2", place: { groupId: "t" } }] },
    })).toEqual({
      aid: "solo", screenId: "s-solo", awake: true, running: false, status: "elsewhere",
      usedBy: { assistantId: "solo", jobId: "j-2", place: { groupId: "t" } },
      watch: ["s-solo"], activeWatch: [],
    });

    // 没人用：照样显示小屏，标「空闲」
    expect(panelDesk([], "solo", null, groups, {
      screens: screens("s-solo"),
      profiles,
      users: {},
      connected: true,
    })).toEqual({
      aid: "solo", screenId: "s-solo", awake: true, running: false, status: "idle", watch: ["s-solo"], activeWatch: [],
    });

    // 休眠了（或从没开过）：连着云桌面就收成一行「已休眠」
    expect(panelDesk([], "solo", null, groups, {
      screens: [],
      profiles,
      users: {},
      connected: true,
    })).toEqual({
      aid: "solo", screenId: "s-solo", awake: false, running: false, status: "asleep", watch: ["s-solo"], activeWatch: [],
    });

    // 连不上云桌面分不清是不是休眠：照旧不显示
    expect(panelDesk([], "solo", null, groups, {
      screens: [],
      profiles,
      users: {},
      connected: false,
    })).toEqual({
      aid: "solo", screenId: "s-solo", awake: false, running: false, status: "off", watch: ["s-solo"], activeWatch: [],
    });
    expect(panelDesk([], "solo", null, groups, {
      screens: [],
      profiles,
      users: {},
    })).toMatchObject({ status: "off", awake: false });
  });

  it("群话题：先挑正被本话题用着的屏幕；没在用的挑别处在用的，再次是没人用的", () => {
    // 群主屏幕在 t2 用，qa 屏幕在当前话题 t 用 → 选中 qa
    expect(panelDesk([], null, "t", groups, {
      screens: screens("s-po", "s-qa"),
      profiles,
      users: {
        "s-po": [{ assistantId: "po", place: { groupId: "t2" } }],
        "s-qa": [{ assistantId: "qa", jobId: "j-qa", place: { groupId: "t" } }],
      },
    })).toMatchObject({ aid: "qa", screenId: "s-qa", awake: true, running: true, status: "active", activeWatch: ["s-qa"], watch: ["s-po", "s-dev", "s-qa"] });

    // 本话题没人用，dev 屏幕在单聊用 → 照样显示这块屏，标别处
    expect(panelDesk([], null, "t", groups, {
      screens: screens("s-dev"),
      profiles,
      users: { "s-dev": [{ assistantId: "dev", place: {} }] },
    })).toMatchObject({ aid: "dev", screenId: "s-dev", awake: true, running: false, status: "elsewhere", usedBy: { assistantId: "dev", place: {} }, activeWatch: [] });

    // 屏幕在跑但没人占用 → 显示小屏，标空闲
    expect(panelDesk([], null, "t", groups, {
      screens: screens("s-qa"),
      profiles,
      users: {},
    })).toMatchObject({ aid: "qa", screenId: "s-qa", awake: true, running: false, status: "idle", activeWatch: [] });

    // 屏幕都休眠了 → 收成一行，落在群主的那块屏上
    expect(panelDesk([], null, "t", groups, {
      screens: screens(),
      profiles,
      users: {},
      connected: true,
    })).toMatchObject({ aid: "po", screenId: "s-po", awake: false, running: false, status: "asleep", activeWatch: [] });
  });

  it("群综合汇总本群及名下话题；其他群或单聊的占用视为别处", () => {
    expect(panelDesk([], null, "g", groups, {
      screens: screens("s-qa"),
      profiles,
      users: { "s-qa": [{ assistantId: "qa", place: { groupId: "t" } }] },
    })).toMatchObject({ aid: "qa", awake: true, running: true, status: "active", activeWatch: ["s-qa"] });

    expect(panelDesk([], null, "g", groups, {
      screens: screens("s-dev"),
      profiles,
      users: { "s-dev": [{ assistantId: "dev", place: { groupId: "g2" } }] },
    })).toMatchObject({ aid: "dev", awake: true, running: false, status: "elsewhere", usedBy: { assistantId: "dev", place: { groupId: "g2" } }, activeWatch: [] });
  });

  it("群里推进了成员页：只看那个成员，但仍按当前群/话题判断", () => {
    expect(panelDesk([{ kind: "member", id: "dev" }], null, "t", groups, {
      screens: screens("s-qa", "s-dev"),
      profiles,
      users: {
        "s-qa": [{ assistantId: "qa", place: { groupId: "t" } }],
        "s-dev": [{ assistantId: "dev", place: { groupId: "t2" } }],
      },
    })).toMatchObject({ aid: "dev", screenId: "s-dev", awake: true, running: false, status: "elsewhere", usedBy: { assistantId: "dev", place: { groupId: "t2" } } });
  });

  it("助手话题与主对话：话题按 topicId 隔离，主对话汇总主对话和话题，desktopUserWhere 返回主对话", () => {
    expect(panelDesk([], "solo", null, groups, {
      screens: screens("s-solo"),
      profiles,
      users: { "s-solo": [{ assistantId: "solo", place: { topicId: "tp-1" } }] },
    }, { topicId: "tp-1" })).toMatchObject({ status: "active", awake: true, running: true });

    expect(panelDesk([], "solo", null, groups, {
      screens: screens("s-solo"),
      profiles,
      users: { "s-solo": [{ assistantId: "solo", place: {} }] },
    }, { topicId: "tp-1" })).toMatchObject({ status: "elsewhere", awake: true, running: false });

    // 主对话（multiTopic=true）汇总该助手的主对话及名下话题，但群里占用的仍算别处
    expect(panelDesk([], "solo", null, groups, {
      screens: screens("s-solo"),
      profiles,
      users: { "s-solo": [{ assistantId: "solo", place: { topicId: "tp-1" } }] },
    }, undefined, true)).toMatchObject({ status: "active", awake: true, running: true });

    expect(panelDesk([], "solo", null, groups, {
      screens: screens("s-solo"),
      profiles,
      users: { "s-solo": [{ assistantId: "solo", place: { groupId: "g" } }] },
    }, undefined, true)).toMatchObject({ status: "elsewhere", awake: true, running: false });

    const multiAssistants = [...assistants, { id: "planner", name: "日程", topics: { enabledAt: "2026-01-01T00:00:00Z" } }];
    setLocale("zh-CN");
    expect(desktopUserWhere({ assistantId: "planner", place: {} }, groups, multiAssistants, null)).toBe("主对话");
    setLocale("en");
    expect(desktopUserWhere({ assistantId: "planner", place: {} }, groups, multiAssistants, null)).toBe("Main conversation");
    setLocale("zh-CN");
  });

  it("desktopUserWhere 按当前会话格式化「正在用」来源名称（中英文）", () => {
    setLocale("zh-CN");
    expect(desktopUserWhere({ assistantId: "dev", place: { groupId: "t2" } }, groups, assistants, "t")).toBe("登录重构");
    expect(desktopUserWhere({ assistantId: "dev", place: { groupId: "g" } }, groups, assistants, "t")).toBe("综合");
    expect(desktopUserWhere({ assistantId: "dev", place: { groupId: "t2" } }, groups, assistants, null)).toBe("网站项目 · 登录重构");
    expect(desktopUserWhere({ assistantId: "dev", place: { groupId: "g2" } }, groups, assistants, "t")).toBe("运维群");
    expect(desktopUserWhere({ assistantId: "dev", place: {} }, groups, assistants, "t")).toBe("开发 · 单聊");
    expect(desktopUserWhere({ assistantId: "solo", place: { topicId: "tp-1" } }, groups, assistants, null, [{ id: "tp-1", name: "下月搬家" }])).toBe("下月搬家");

    setLocale("en");
    expect(desktopUserWhere({ assistantId: "dev", place: { groupId: "g" } }, groups, assistants, "t")).toBe("General");
    expect(desktopUserWhere({ assistantId: "dev", place: {} }, groups, assistants, "t")).toBe("开发 · Direct chat");
    setLocale("zh-CN");
  });
});
