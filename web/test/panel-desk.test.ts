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
    })).toMatchObject({
      aid: "solo", screenId: "s-solo", awake: true, status: "active", watch: ["s-solo"], activeWatch: ["s-solo"],
    });

    // 别的会话在用：照样显示小屏，标「…正在用」，但不自动展开
    expect(panelDesk([], "solo", null, groups, {
      screens: screens("s-solo"),
      profiles,
      users: { "s-solo": [{ assistantId: "solo", jobId: "j-2", place: { groupId: "t" } }] },
    })).toMatchObject({
      aid: "solo", screenId: "s-solo", awake: true, status: "elsewhere",
      usedBy: { assistantId: "solo", jobId: "j-2", place: { groupId: "t" } },
      watch: ["s-solo"], activeWatch: [],
    });

    // 没人用：照样显示小屏，标「空闲」
    expect(panelDesk([], "solo", null, groups, {
      screens: screens("s-solo"),
      profiles,
      users: {},
      connected: true,
    })).toMatchObject({
      aid: "solo", screenId: "s-solo", awake: true, status: "idle", watch: ["s-solo"], activeWatch: [],
    });

    // 休眠了（或从没开过）：连着云桌面就收成一行「已休眠」
    expect(panelDesk([], "solo", null, groups, {
      screens: [],
      profiles,
      users: {},
      connected: true,
    })).toMatchObject({
      aid: "solo", screenId: "s-solo", awake: false, status: "asleep", watch: ["s-solo"], activeWatch: [],
    });

    // 连不上云桌面分不清是不是休眠：照旧不显示
    expect(panelDesk([], "solo", null, groups, {
      screens: [],
      profiles,
      users: {},
      connected: false,
    })).toMatchObject({
      aid: "solo", screenId: "s-solo", awake: false, status: "off", watch: ["s-solo"], activeWatch: [],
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
    })).toMatchObject({ aid: "qa", screenId: "s-qa", awake: true, status: "active", activeWatch: ["s-qa"], watch: ["s-po", "s-dev", "s-qa"] });

    // 本话题没人用，dev 屏幕在单聊用 → 照样显示这块屏，标别处
    expect(panelDesk([], null, "t", groups, {
      screens: screens("s-dev"),
      profiles,
      users: { "s-dev": [{ assistantId: "dev", place: {} }] },
    })).toMatchObject({ aid: "dev", screenId: "s-dev", awake: true, status: "elsewhere", usedBy: { assistantId: "dev", place: {} }, activeWatch: [] });

    // 屏幕在跑但没人占用 → 显示小屏，标空闲
    expect(panelDesk([], null, "t", groups, {
      screens: screens("s-qa"),
      profiles,
      users: {},
    })).toMatchObject({ aid: "qa", screenId: "s-qa", awake: true, status: "idle", activeWatch: [] });

    // 屏幕都休眠了 → 收成一行，落在群主的那块屏上
    expect(panelDesk([], null, "t", groups, {
      screens: screens(),
      profiles,
      users: {},
      connected: true,
    })).toMatchObject({ aid: "po", screenId: "s-po", awake: false, status: "asleep", activeWatch: [] });
  });

  it("群综合汇总本群及名下话题；其他群或单聊的占用视为别处", () => {
    expect(panelDesk([], null, "g", groups, {
      screens: screens("s-qa"),
      profiles,
      users: { "s-qa": [{ assistantId: "qa", place: { groupId: "t" } }] },
    })).toMatchObject({ aid: "qa", awake: true, status: "active", activeWatch: ["s-qa"] });

    expect(panelDesk([], null, "g", groups, {
      screens: screens("s-dev"),
      profiles,
      users: { "s-dev": [{ assistantId: "dev", place: { groupId: "g2" } }] },
    })).toMatchObject({ aid: "dev", awake: true, status: "elsewhere", usedBy: { assistantId: "dev", place: { groupId: "g2" } }, activeWatch: [] });
  });

  it("群里推进了成员页：只看那个成员，但仍按当前群/话题判断", () => {
    expect(panelDesk([{ kind: "member", id: "dev" }], null, "t", groups, {
      screens: screens("s-qa", "s-dev"),
      profiles,
      users: {
        "s-qa": [{ assistantId: "qa", place: { groupId: "t" } }],
        "s-dev": [{ assistantId: "dev", place: { groupId: "t2" } }],
      },
    })).toMatchObject({ aid: "dev", screenId: "s-dev", awake: true, status: "elsewhere", usedBy: { assistantId: "dev", place: { groupId: "t2" } } });
  });

  it("助手话题与主对话：话题按 topicId 隔离，主对话汇总主对话和话题，desktopUserWhere 返回主对话", () => {
    expect(panelDesk([], "solo", null, groups, {
      screens: screens("s-solo"),
      profiles,
      users: { "s-solo": [{ assistantId: "solo", place: { topicId: "tp-1" } }] },
    }, { topicId: "tp-1" })).toMatchObject({ status: "active", awake: true });

    expect(panelDesk([], "solo", null, groups, {
      screens: screens("s-solo"),
      profiles,
      users: { "s-solo": [{ assistantId: "solo", place: {} }] },
    }, { topicId: "tp-1" })).toMatchObject({ status: "elsewhere", awake: true });

    // 主对话（multiTopic=true）汇总该助手的主对话及名下话题，但群里占用的仍算别处
    expect(panelDesk([], "solo", null, groups, {
      screens: screens("s-solo"),
      profiles,
      users: { "s-solo": [{ assistantId: "solo", place: { topicId: "tp-1" } }] },
    }, undefined, true)).toMatchObject({ status: "active", awake: true });

    expect(panelDesk([], "solo", null, groups, {
      screens: screens("s-solo"),
      profiles,
      users: { "s-solo": [{ assistantId: "solo", place: { groupId: "g" } }] },
    }, undefined, true)).toMatchObject({ status: "elsewhere", awake: true });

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

  it("多屏助手：覆盖名下全部屏幕，按 手动选中 > 当前活跃 > 其他运行中 > 主屏 排序并在删除后回退", () => {
    const catalog = [
      { id: "s-solo", assistantId: "solo", kind: "primary" as const, loginIsolation: "shared" as const },
      { id: "sc-admin", assistantId: "solo", kind: "named" as const, name: "项目演示后台", loginIsolation: "isolated" as const },
      { id: "ep-check", assistantId: "solo", kind: "ephemeral" as const, name: "文档站核查", loginIsolation: "shared" as const },
    ];

    // 1. 当前会话活跃屏（临时屏）优先于空闲主屏和休眠长期屏
    const activeEphemeral = panelDesk([], "solo", null, groups, {
      screens: [
        { id: "s-solo", running: true },
        { id: "ep-check", running: true },
      ],
      profiles,
      catalog,
      users: { "ep-check": [{ assistantId: "solo", jobId: "j-ep", place: {} }] },
      connected: true,
    });
    expect(activeEphemeral).toMatchObject({
      aid: "solo",
      screenId: "ep-check",
      awake: true,
      status: "active",
      watch: ["s-solo", "sc-admin", "ep-check"],
      activeWatch: ["ep-check"],
    });
    expect(activeEphemeral.screens.map((item) => item.id)).toEqual(["s-solo", "sc-admin", "ep-check"]);
    expect(activeEphemeral.screens.find((item) => item.id === "sc-admin")?.status).toBe("asleep");

    // 2. 用户手动选中已休眠长期屏时，优先停在手动选中的屏幕上
    const manualAsleep = panelDesk([], "solo", null, groups, {
      screens: [
        { id: "s-solo", running: true },
        { id: "ep-check", running: true },
      ],
      profiles,
      catalog,
      users: { "ep-check": [{ assistantId: "solo", jobId: "j-ep", place: {} }] },
      connected: true,
    }, undefined, false, "sc-admin");
    expect(manualAsleep).toMatchObject({
      aid: "solo",
      screenId: "sc-admin",
      awake: false,
      status: "asleep",
    });

    // 3. 手动选中的临时屏已从 catalog 删除 → 自动回退到其他运行中屏（主屏）
    const afterDelete = panelDesk([], "solo", null, groups, {
      screens: [{ id: "s-solo", running: true }],
      profiles,
      catalog: catalog.filter((item) => item.id !== "ep-check"),
      users: {},
      connected: true,
    }, undefined, false, "ep-check");
    expect(afterDelete).toMatchObject({
      aid: "solo",
      screenId: "s-solo",
      awake: true,
      status: "idle",
    });

    // 4. 所有屏幕均休眠且无手动选中 → 落在主屏上，仍暴露全部屏幕供切换唤醒
    const allAsleep = panelDesk([], "solo", null, groups, {
      screens: [],
      profiles,
      catalog: catalog.slice(0, 2),
      users: {},
      connected: true,
    });
    expect(allAsleep).toMatchObject({
      aid: "solo",
      screenId: "s-solo",
      awake: false,
      status: "asleep",
    });
    expect(allAsleep.screens.map((item) => item.id)).toEqual(["s-solo", "sc-admin"]);
  });

  it("群信息页多屏：watch/activeWatch 覆盖成员全部屏幕，可见列表仅在多块运行中屏幕时大于 1", () => {
    const catalog = [
      { id: "s-po", assistantId: "po", kind: "primary" as const, loginIsolation: "shared" as const },
      { id: "s-dev", assistantId: "dev", kind: "primary" as const, loginIsolation: "shared" as const },
      { id: "ep-dev", assistantId: "dev", kind: "ephemeral" as const, name: "回归验证", loginIsolation: "isolated" as const },
      { id: "s-qa", assistantId: "qa", kind: "primary" as const, loginIsolation: "shared" as const },
    ];
    // 只有 dev 的临时屏在跑：watch 包含全体成员全部屏幕，但 visibleScreens 只有这一块运行中屏幕（不出现切换条）
    const singleRunning = panelDesk([], null, "t", groups, {
      screens: [{ id: "ep-dev", running: true }],
      profiles,
      catalog,
      users: { "ep-dev": [{ assistantId: "dev", jobId: "j-dev", place: { groupId: "t" } }] },
      connected: true,
    });
    expect(singleRunning).toMatchObject({
      aid: "dev",
      screenId: "ep-dev",
      status: "active",
      watch: ["s-po", "s-dev", "ep-dev", "s-qa"],
      activeWatch: ["ep-dev"],
    });
    expect(singleRunning.screens.map((item) => item.id)).toEqual(["ep-dev"]);

    // 两块屏幕同时运行：visibleScreens 包含两块运行中屏幕，可手动切到另一块
    const twoRunning = panelDesk([], null, "t", groups, {
      screens: [{ id: "s-po", running: true }, { id: "ep-dev", running: true }],
      profiles,
      catalog,
      users: { "ep-dev": [{ assistantId: "dev", jobId: "j-dev", place: { groupId: "t" } }] },
      connected: true,
    }, undefined, false, "s-po");
    expect(twoRunning.screens.map((item) => item.id)).toEqual(["s-po", "ep-dev"]);
    expect(twoRunning.screenId).toBe("s-po");
  });
});
