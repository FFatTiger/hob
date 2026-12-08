import { describe, expect, it } from "vitest";
import {
  COLOR_IDS,
  FLAME,
  parseSprite,
  PROP_IDS,
  PROPS,
  validateCustomProp,
} from "../../shared/sprites.ts";
import { FLAME_SERIES, renderAvatar, type RenderedPixelAvatar } from "../../shared/avatar-series.ts";
import { faceById, faceSprite, setCustomFaces } from "../../shared/faces.ts";
import type { Assistant, Draft, Face } from "../../shared/types.ts";
import { createFromDraft } from "../src/actions.ts";
import { createApp } from "../src/http.ts";
import { buildSystemPrompt } from "../src/prompt.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { propArtSchema } from "../src/prop-art-schema.ts";
import { call, makeHob, text } from "./helpers.ts";

/** 一个助手在火苗里的样子：渲染数据（16 格，行、颜色、眼睛都在里面）。 */
function flameArt(sprite: string): RenderedPixelAvatar {
  const art = renderAvatar({ series: FLAME_SERIES, sprite });
  if (art.kind !== "pixel") throw new Error("火苗应该画成像素");
  return art;
}

/** 一份自画的手上东西（几个白块），画在火苗头顶。 */
const PAINT = {
  art: ["................", ".....kkkk.......", "....kwwwwk......", "....kwwwwk......", ".....kkkk......."],
  pal: { w: "#ffffff" },
  dx: 2 as const,
};

describe("头像数据", () => {
  it("两个头像工具共用完整的自画道具参数定义", () => {
    const hob = makeHob();
    try {
      const tools = buildRouterTools(hob.runtime, "hob");
      for (const name of ["create_assistant", "set_avatar"]) {
        expect(tools.find((tool) => tool.name === name)!.parameters.properties.prop_art).toEqual(propArtSchema);
      }
    } finally { hob.close(); }
  });
  it("头像 id 和「头像 id:颜色」都认；旧数据里的 custom 仍拆得出来；其它一律不认", () => {
    expect(parseSprite("server")).toEqual({ face: "server", color: "slate" });
    expect(parseSprite("hob")).toEqual({ face: "hob", color: "orange" });
    expect(parseSprite("wifi:green")).toEqual({ face: "wifi", color: "green" });
    expect(parseSprite("f-abc123")).toEqual({ face: "f-abc123", color: "orange" });
    expect(parseSprite("f-abc123:teal")).toEqual({ face: "f-abc123", color: "teal" });
    expect(parseSprite("custom")).toEqual({ face: "custom", color: "orange" });
    expect(parseSprite("custom:teal")).toEqual({ face: "custom", color: "teal" });
    expect(parseSprite("custom:bogus")).toBeUndefined();
    expect(faceSprite("wifi", PROPS.wifi.color)).toBe("wifi");
    expect(faceSprite("wifi", "green")).toBe("wifi:green");
    for (const bad of ["img:img-abc123.png", "nope", "wifi:nocolor", "wifi:green:x", "", "constructor", "toString:green", "__proto__", "f-ABC123", "f-abc12"]) {
      expect(parseSprite(bad)).toBeUndefined();
    }
  });

  it("每件道具每种颜色都画得出 16×16，颜色都有定义，两只眼睛不被道具挡住", () => {
    const eyes = FLAME.join("").split("e").length - 1;
    for (const prop of PROP_IDS) {
      for (const color of COLOR_IDS) {
        const art = flameArt(faceSprite(prop, color));
        expect(art.rows).toHaveLength(16);
        for (const row of art.rows) {
          expect(row).toHaveLength(16);
          for (const ch of row) if (ch !== ".") expect(art.pal[ch], `${prop}:${color} 的 ${ch}`).toBeDefined();
        }
        expect(art.rows.join("").split("e").length - 1, `${prop} 挡住了眼睛`).toBe(eyes);
      }
    }
    // 认不出的画成空手火苗，不报错
    expect(flameArt("img:img-abc123.png").rows.join("")).toBe(flameArt("hob:slate").rows.join(""));
  });

  it("同一个头像、同一个颜色可以重复：新建助手不再躲开别人的颜色", async () => {
    const hob = makeHob();
    try {
      const store = hob.runtime.store;
      store.saveAssistant({ ...(store.assistant("hob") as Assistant), id: "ops", name: "运维", primary: false, sprite: "server" });
      const draft: Draft = {
        id: "d-1",
        assistantId: "hob",
        status: "pending",
        name: "机房",
        sprite: "server",
        duty: "机房的事",
        dutyLong: "负责机房的事。",
        routines: [],
        routinesText: "",
        askFirst: [],
        carry: { conversations: 0 },
        createdAt: new Date().toISOString(),
      };
      store.saveDraft(draft);
      const result = await createFromDraft(hob.runtime, draft.id);
      expect(result.status).toBe(200);
      expect((result.body as { assistant: Assistant }).assistant.sprite).toBe("server");
    } finally {
      hob.close();
    }
  });

  it("自画道具校验：合法通过，每条违规都拒并给出能照着改的原因", () => {
    const good = {
      art: ["................", ".....kkkk.......", "....kwwwwk......", "....kwwwwk......", ".....kkkk......."],
      pal: { w: "#ffffff" },
      dx: 2,
    };
    expect(validateCustomProp(good)).toEqual({ ok: true, prop: good });
    expect(validateCustomProp({ ...good, dx: 0 }).ok).toBe(true);
    // 描边色不用进 pal，直态算像素
    expect(validateCustomProp({ art: [".kkkkkkkkkkkkkk.", ".kkkkkkkkkkkkkk."], pal: {}, dx: 1 }).ok).toBe(true);

    const bad: [unknown, string][] = [
      [null, "要是一个对象"],
      [["...."], "要是一个对象"],
      [{ ...good, art: [] }, "非空的字符串数组"],
      [{ ...good, art: [...good.art, ...good.art, ...good.art, "................", "................"] }, "最多 16 行"],
      [{ ...good, art: ["...............16"] }, "要正好 16 个字符"],
      [{ ...good, art: ["..Z............Z"] }, "「Z」没有在 pal 里定义"],
      [{ ...good, pal: { W: "#ffffff" } }, "单个小写字母"],
      [{ ...good, pal: { ww: "#ffffff" } }, "单个小写字母"],
      [{ ...good, pal: { o: "#123456" } }, "火苗自己的颜色"],
      [{ ...good, pal: { y: "#123456" } }, "火苗自己的颜色"],
      [{ ...good, pal: { e: "#123456" } }, "火苗自己的颜色"],
      [{ ...good, pal: { k: "#123456" } }, "描边色是固定的"],
      [{ ...good, pal: { w: "#fff" } }, "#rrggbb"],
      [{ ...good, pal: { w: "white" } }, "#rrggbb"],
      [{ ...good, pal: { a: "#111111", b: "#222222", c: "#333333", d: "#444444", f: "#555555", g: "#666666", h: "#777777", w: "#ffffff" } }, "最多 6 种颜色"],
      [{ ...good, art: ["....kk..........", "....kk..........", "....k..........."], pal: {} }, "至少要画 6 个像素"],
      [{ ...good, dx: 3 }, "dx 要是 0、1 或 2"],
      [{ ...good, dx: "2" }, "dx 要是 0、1 或 2"],
      // 盖住眼睛（dx=2 时眼睛在画布第 12、13 行）
      [
        {
          art: [...Array<string>(11).fill("................"), ".....wwww.......", ".....wwww......."],
          pal: { w: "#ffffff" },
          dx: 2,
        },
        "盖住火苗的眼睛",
      ],
    ];
    for (const [input, message] of bad) {
      const result = validateCustomProp(input);
      expect(result.ok, `${message}：${JSON.stringify(result).slice(0, 120)}`).toBe(false);
      if (!result.ok) expect(result.error).toContain(message);
    }
  });

  it("自画头像渲染：盖在火苗上、眼睛还在；画坏了画空手火苗，不报错", () => {
    const eyes = FLAME.join("").split("e").length - 1;
    const face: Face = { id: "f-paint1", name: "白块", preset: false, flame: PAINT };
    setCustomFaces([face]);
    try {
      for (const sprite of ["f-paint1", "f-paint1:teal"]) {
        const art = flameArt(sprite);
        expect(art.rows).toHaveLength(16);
        for (const row of art.rows) expect(row).toHaveLength(16);
        expect(art.rows.join("").split("e").length - 1, "眼睛不变").toBe(eyes);
        expect(Object.values(art.pal)).toContain("#ffffff");
      }
      // 画法坏了：空手火苗，不报错
      setCustomFaces([{ id: "f-paint1", name: "白块", preset: false, flame: { ...PAINT, pal: { w: "#fff" } } }]);
      expect(flameArt("f-paint1").rows.join("")).toBe(flameArt("hob").rows.join(""));
    } finally {
      setCustomFaces([]);
    }
  });

  it("主助手的提示词按道具表列出可选的头像", () => {
    const hob = makeHob();
    try {
      const prompt = buildSystemPrompt(hob.runtime.store, "hob", {
        timezone: "Asia/Shanghai",
        aboutYou: { name: "", language: "", notes: "" },
        memory: "off",
      });
      expect(prompt).not.toContain("server 服务器/运维");
      expect(prompt).not.toContain("wifi 网络/路由器");
      expect(prompt).not.toContain("hob 那个火苗是主助手专用的，不要用。");
      expect(prompt).not.toContain("库里没有贴合职责的道具时，可以自己画一件");
    } finally {
      hob.close();
    }
  });
});

describe("换头像", () => {
  async function setup() {
    const hob = makeHob();
    const app = createApp(hob.runtime, { home: hob.home });
    const login = await app.request("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "test" }),
    });
    const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
    const patch = (body: Record<string, unknown>) =>
      app.request("/api/assistants/hob", {
        method: "PATCH",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    return { hob, app, cookie, patch, sprite: () => hob.runtime.store.assistant("hob")!.sprite };
  }

  it("PATCH 只收认得出的头像；旧数据里认不出的值原样带回来不报错", async () => {
    const t = await setup();
    try {
      expect((await t.patch({ sprite: "wifi:green" })).status).toBe(200);
      expect(t.sprite()).toBe("wifi:green");
      expect((await t.patch({ sprite: "bird" })).status).toBe(200);
      expect(t.sprite()).toBe("bird");
      for (const bad of ["img:img-abc123.png", "nope", "bird:nocolor", "f-abc123"]) {
        const res = await t.patch({ sprite: bad });
        expect(res.status).toBe(400);
        expect(((await res.json()) as { error: string }).error).toBe("头像无效。");
      }
      expect(t.sprite()).toBe("bird");
      // 旧版生成的头像：改别的字段时前端把原值带回来
      t.hob.runtime.store.saveAssistant({ ...t.hob.runtime.store.assistant("hob")!, sprite: "img:img-old.png" });
      expect((await t.patch({ sprite: "img:img-old.png", name: "小火" })).status).toBe(200);
      expect(t.hob.runtime.store.assistant("hob")).toMatchObject({ name: "小火", sprite: "img:img-old.png" });
      // 生成头像的接口已经去掉
      expect((await t.app.request("/api/assistants/hob/avatar", { method: "POST", headers: { cookie: t.cookie } })).status).toBe(404);
    } finally {
      t.hob.close();
    }
  });

  it("PATCH 认自己做的头像：换成它、换颜色都行", async () => {
    const t = await setup();
    try {
      const face = t.hob.runtime.faces.create({ flame: PAINT, name: "白块", createdBy: "hob" });
      expect((await t.patch({ sprite: `${face.id}:teal` })).status).toBe(200);
      expect(t.sprite()).toBe(`${face.id}:teal`);
      expect(faceById(face.id)?.flame).toEqual(PAINT);
    } finally {
      t.hob.close();
    }
  });

  it("自己做的头像跟着草稿建进新助手；两个助手用同一个头像、同一个颜色不算撞", async () => {
    const hob = makeHob();
    try {
      const store = hob.runtime.store;
      const face = hob.runtime.faces.create({ flame: PAINT, name: "白块", createdBy: "hob" });
      store.saveAssistant({ ...(store.assistant("hob") as Assistant), id: "net", name: "网络", primary: false, sprite: `${face.id}:blue` });
      for (const name of ["代理", "转发"]) {
        const draft: Draft = {
          id: `d-${name}`,
          assistantId: "hob",
          status: "pending",
          name,
          sprite: `${face.id}:blue`,
          duty: "代理转发",
          dutyLong: "负责代理和转发。",
          routines: [],
          routinesText: "",
          askFirst: [],
          carry: { conversations: 0 },
          createdAt: new Date().toISOString(),
        };
        store.saveDraft(draft);
        const result = await createFromDraft(hob.runtime, draft.id);
        expect(result.status).toBe(200);
        expect((result.body as { assistant: Assistant }).assistant.sprite).toBe(`${face.id}:blue`);
      }
    } finally {
      hob.close();
    }
  });
});

describe("set_avatar 工具", () => {
  const GOOD = {
    art: ["....kkkk........", "...khhhhk.......", "....kkkk........"],
    pal: { h: "#ffc21a" },
    dx: 2 as const,
  };

  const run = async (hob: ReturnType<typeof makeHob>, aid: string, name: string, args: Record<string, unknown>) => {
    const tool = buildRouterTools(hob.runtime, aid).find((item) => item.name === name)!;
    const result = (await tool.execute("t", args)) as { content: { text: string }[]; isError?: boolean };
    return { text: result.content[0].text, isError: Boolean(result.isError) };
  };

  const addOps = (hob: ReturnType<typeof makeHob>) => {
    const store = hob.runtime.store;
    store.saveAssistant({
      id: "ops",
      name: "运维",
      duty: "线上和机器",
      sprite: "server",
      primary: false,
      pinned: true,
      hidden: false,
      notify: true,
      createdAt: new Date().toISOString(),
    });
  };

  it("给自己换内置道具和颜色：存 sprite、出提示行、推 assistant 事件", async () => {
    const hob = makeHob();
    try {
      const sprites: string[] = [];
      hob.runtime.bus.subscribe((event) => {
        if (event.type === "assistant") sprites.push(event.assistant.sprite);
      });
      const result = await run(hob, "hob", "set_avatar", { sprite: "wifi", color: "green" });
      expect(result.isError).toBe(false);
      expect(hob.runtime.store.assistant("hob")!.sprite).toBe("wifi:green");
      expect(
        hob.runtime.router.items("hob").items.some((item) => item.kind === "note" && item.icon === "info" && item.text.startsWith("已更换头像")),
      ).toBe(true);
      expect(sprites).toContain("wifi:green");
      const bad = await run(hob, "hob", "set_avatar", { sprite: "nope" });
      expect(bad.isError).toBe(true);
      expect(bad.text).toContain("sprite 要是预设头像 id");
    } finally {
      hob.close();
    }
  });

  it("自画头像：新建一个、助手指过去；画错的被拒；换走后能换回来、能改颜色", async () => {
    const hob = makeHob();
    try {
      const bad = await run(hob, "hob", "set_avatar", { sprite: "custom", prop_art: { ...GOOD, pal: { h: "yellow" } } });
      expect(bad.isError).toBe(true);
      expect(bad.text).toContain("#rrggbb");
      expect(hob.runtime.faces.list()).toHaveLength(0);

      const ok = await run(hob, "hob", "set_avatar", { sprite: "custom", prop_art: GOOD });
      expect(ok.isError).toBe(false);
      const created = hob.runtime.faces.list().find((face) => face.createdBy === "hob")!;
      expect(created.flame).toEqual(GOOD);
      expect(hob.runtime.store.assistant("hob")!.sprite).toBe(`${created.id}:orange`);

      // 换走以后头像还在，换回来还是它；换头像不改颜色（代表色跟着助手，还是 started 的橙）
      await run(hob, "hob", "set_avatar", { sprite: "bird" });
      expect(hob.runtime.store.assistant("hob")!.sprite).toBe("bird:orange");
      const back = await run(hob, "hob", "set_avatar", { sprite: "custom", color: "teal" });
      expect(back.isError).toBe(false);
      expect(hob.runtime.store.assistant("hob")!.sprite).toBe(`${created.id}:teal`);
      // 只有自己在用：再画一次是原地改这个头像，不新建
      const redraw = await run(hob, "hob", "set_avatar", { sprite: "custom", prop_art: { ...GOOD, dx: 0 } });
      expect(redraw.isError).toBe(false);
      expect(hob.runtime.faces.list()).toHaveLength(1);
      expect(hob.runtime.faces.face(created.id)?.flame).toEqual({ ...GOOD, dx: 0 });
      expect(hob.runtime.store.assistant("hob")!.sprite).toBe(`${created.id}:teal`);
    } finally {
      hob.close();
    }
  });

  it("主助手可以给别的助手换；别的助手不能给别人换", async () => {
    const hob = makeHob();
    try {
      addOps(hob);
      const byHob = await run(hob, "hob", "set_avatar", { sprite: "bird", assistant: "ops" });
      expect(byHob.isError).toBe(false);
      expect(hob.runtime.store.assistant("ops")!.sprite).toBe("bird:slate");
      // 提示行出在主助手的对话里，写明换的是谁
      expect(
        hob.runtime.router.items("hob").items.some((item) => item.kind === "note" && item.text.includes("已更换头像 · 运维")),
      ).toBe(true);

      const byOps = await run(hob, "ops", "set_avatar", { sprite: "coin", assistant: "hob" });
      expect(byOps.isError).toBe(true);
      expect(byOps.text).toContain("只有主助手");
      expect(hob.runtime.store.assistant("hob")!.sprite).not.toBe("coin");    } finally {
      hob.close();
    }
  });

  it("create_assistant 带 prop_art：直接建好的助手头像正确；画错的不建", async () => {
    const hob = makeHob();
    try {
      hob.faux.setResponses([
        call("create_assistant", { name: "代理", duty: "代理转发", dutyLong: "负责代理和转发。", sprite: "custom", prop_art: GOOD }),
        text("建好了。"),
      ]);
      await hob.runtime.router.send("hob", { text: "代理和转发的事多，分个助手吧" });
      await hob.runtime.router.waitIdle("hob");
      const draft = hob.runtime.store.drafts()[0];
      expect(draft.status).toBe("created");
      expect(draft.sprite).toMatch(/^f-[a-z0-9]{6}:orange$/);
      const face = hob.runtime.faces.list().find((item) => draft.sprite.startsWith(item.id))!;
      expect(face.flame).toEqual(GOOD);
      expect(hob.runtime.store.assistant(draft.createdAssistantId!)?.sprite).toBe(draft.sprite);

      hob.faux.appendResponses([
        call("create_assistant", { name: "错了", duty: "试试", dutyLong: "试试。", sprite: "custom", prop_art: { ...GOOD, pal: { h: "yellow" } } }),
        text("重画了。"),
      ]);
      await hob.runtime.router.send("hob", { text: "再画一个试试" });
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.store.drafts().find((item) => item.name === "错了")).toBeUndefined();
      expect(hob.runtime.store.assistants().find((item) => item.name === "错了")).toBeUndefined();
    } finally {
      hob.close();
    }
  });
});
