import { describe, expect, it } from "vitest";
import { CAST_PROMPT, castPrompt, parseCastAnswer } from "../src/avatar-cast-select.ts";

const rows = [
  { name: "Hob", duty: "统筹", emblem: "" },
  { name: "写作", duty: "周报和文章", emblem: "一页纸" },
  { name: "服务器", duty: "线上和机器", emblem: "小机箱" },
];

describe("选角提示词", () => {
  it("按票里的原文拼：世界描述、参考图那句（有才写）、画风、助手行（序号从 1 起，没有标志物写「无」）、输出行数", () => {
    const prompt = castPrompt({ world: "一群住在旧收音机里的小机器人", refs: true, style: "扁平插画", rows });
    expect(prompt).toContain("用户想要一套新的头像：一群住在旧收音机里的小机器人\n用户还附了参考图。\n画风：扁平插画。");
    expect(prompt).toContain("1. Hob｜统筹｜无\n2. 写作｜周报和文章｜一页纸\n3. 服务器｜线上和机器｜小机箱");
    // 选了画风：输出 3 行，不要模型写画风那一行
    expect(prompt).toContain("输出 3 行，只输出这些行：");
    expect(prompt).not.toContain("第一行：用英文写画风描述");
    // 提示词骨架是票里的原文（改成实际内容之前的那一份）
    expect(CAST_PROMPT).toContain("每个助手在这个世界里扮演一个角色。要求：");
    expect(CAST_PROMPT).toContain("世界是一群不同的角色时，每个助手一个不同的角色");
    expect(CAST_PROMPT).toContain("格式是：序号|角色中文名（2 到 6 个字）");
  });

  it("没选画风、没附参考图：多一行画风，写「由你按世界描述定」，输出行数是助手数加一", () => {
    const prompt = castPrompt({ world: "同一只小幽灵，每个助手一个分身", refs: false, rows: rows.slice(0, 2) });
    expect(prompt).toContain("画风：由你按世界描述定。");
    expect(prompt).not.toContain("用户还附了参考图。");
    expect(prompt).toContain("输出 3 行，只输出这些行：");
    expect(prompt).toContain("第一行：用英文写画风描述，给出图模型看，只写线条、配色、质感、光影，不超过 40 个词。");
  });

  it("用户自己写的画风原话直接用（不润色、不翻译）", () => {
    const prompt = castPrompt({ world: "一支乐队", refs: false, style: "Soft pastel gouache, thick outlines.", rows });
    expect(prompt).toContain("画风：Soft pastel gouache, thick outlines.。");
  });
});

const assistants = [
  { id: "hob", name: "Hob", hasEmblem: false },
  { id: "page", name: "写作", hasEmblem: true },
  { id: "server", name: "服务器", hasEmblem: true },
];

describe("解析选角回答", () => {
  it("四段按 | 分开；序号对上；标志物按助手有没有；画风那一行第一行", () => {
    const answer = parseCastAnswer(
      "soft flat colors, thick outlines\n1|铁皮队长|a rounded tin robot captain|standing straight with its hands behind its back\n2|纸卷打字机|a cream typewriter robot|typing on tiny brass keys\n3|机柜看门人|a tall slate server-rack robot|dragging a wrench",
      { assistants, needStyle: true },
    );
    expect(answer).toEqual({
      ok: true,
      styleEn: "soft flat colors, thick outlines",
      roles: [
        { assistantId: "hob", name: "铁皮队长", subject: "a rounded tin robot captain", action: "standing straight with its hands behind its back", emblem: false },
        { assistantId: "page", name: "纸卷打字机", subject: "a cream typewriter robot", action: "typing on tiny brass keys", emblem: true },
        { assistantId: "server", name: "机柜看门人", subject: "a tall slate server-rack robot", action: "dragging a wrench", emblem: true },
      ],
    });
  });

  it("选了画风时不要画风行；全角竖线、行首标签、序号后的点、引号都认；超长截断", () => {
    const long = Array.from({ length: 30 }, (_, i) => `word${i}`).join(" ");
    const answer = parseCastAnswer(
      `第1行：1｜铁皮队长｜a rounded tin robot captain｜${long}\n2｜“纸卷打字机”｜“a cream typewriter robot”｜typing keys\n3｜机柜看门人｜a slate robot｜“dragging a wrench that is far too big for it”`,
      { assistants, needStyle: false },
    );
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(answer.roles[0]!.action.split(" ").length).toBe(20);
    expect(answer.roles[0]!.subject).toBe("a rounded tin robot captain");
    expect(answer.roles[1]).toMatchObject({ subject: "a cream typewriter robot" });
    expect(answer.styleEn).toBeUndefined();
  });

  it("缺行：说清少了第几行、哪个助手", () => {
    const answer = parseCastAnswer("1|铁皮队长|a robot captain|standing\n2|纸卷打字机|a typewriter robot|typing", { assistants, needStyle: false });
    expect(answer).toMatchObject({ ok: false, error: expect.stringContaining("少了第 3 行") });
    expect(answer).toMatchObject({ error: expect.stringContaining("服务器") });
  });

  it("段数不对、序号对不上、中文名或外观为空、要画风却没有：都说清哪一行缺什么", () => {
    const three = "1|铁皮队长|a robot captain|standing\n2|纸卷打字机|a typewriter robot\n3|机柜看门人|a slate robot|dragging";
    expect(parseCastAnswer(three, { assistants, needStyle: false })).toMatchObject({ ok: false, error: expect.stringContaining("第 2 行") });
    expect(parseCastAnswer(three, { assistants, needStyle: false })).toMatchObject({ error: expect.stringContaining("分了 3 段") });
    const wrongIndex = "1|铁皮队长|a robot captain|standing\n3|纸卷打字机|a typewriter robot|typing\n3|机柜看门人|a slate robot|dragging";
    expect(parseCastAnswer(wrongIndex, { assistants, needStyle: false })).toMatchObject({ ok: false, error: expect.stringContaining("第 2 行的序号是 3") });
    const noName = "1|铁皮队长|a robot captain|standing\n2||a typewriter robot|typing\n3|机柜看门人|a slate robot|dragging";
    expect(parseCastAnswer(noName, { assistants, needStyle: false })).toMatchObject({ ok: false, error: expect.stringContaining("没有中文的角色名") });
    const noSubject = "1|铁皮队长|a robot captain|standing\n2|纸卷打字机||typing\n3|机柜看门人|a slate robot|dragging";
    expect(parseCastAnswer(noSubject, { assistants, needStyle: false })).toMatchObject({ ok: false, error: expect.stringContaining("没有英文外观描述") });
    const noStyle = "1|铁皮队长|a robot captain|standing\n2|纸卷打字机|a typewriter robot|typing\n3|机柜看门人|a slate robot|dragging";
    expect(parseCastAnswer(noStyle, { assistants, needStyle: true })).toMatchObject({ ok: false, error: expect.stringContaining("第一行没有英文的画风描述") });
    expect(parseCastAnswer("   ", { assistants, needStyle: false })).toMatchObject({ ok: false, error: expect.stringContaining("回答是空的") });
  });

  it("动作可以留空（没有标志物的助手只有神态）；多一行找不到助手算失败", () => {
    const answer = parseCastAnswer("1|铁皮队长|a robot captain|\n2|纸卷打字机|a typewriter robot|\n3|机柜看门人|a slate robot|", { assistants, needStyle: false });
    expect(answer.ok && answer.roles.map((role) => role.action)).toEqual(["", "", ""]);
    const extra = "1|铁皮队长|a robot captain|x\n2|纸卷打字机|a typewriter robot|x\n3|机柜看门人|a slate robot|x\n4|多余的|an extra robot|x";
    expect(parseCastAnswer(extra, { assistants, needStyle: false })).toMatchObject({ ok: false, error: expect.stringContaining("多了一行") });
  });
});
