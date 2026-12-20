import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Type } from "typebox";
import { makeHob, call, text, waitFor, type TestHob } from "./helpers.ts";
import { answerApproval } from "../src/actions.ts";
import { pluginToolName } from "../src/plugin-host.ts";
import { guardProactiveTools, proactiveReadOnly } from "../src/proactive-tools.ts";

let hob: TestHob;
beforeEach(() => {
  hob = makeHob({}, { memory: "off", settings: { general: { proactive: { enabled: true, intervalMinutes: 60, dailyLimit: 3, actionLimit: 2, quietStart: "00:00", quietEnd: "00:00" } } } });
});
afterEach(() => { hob.close(); vi.restoreAllMocks(); });

const finishWork = (context: any) => context.messages.at(-1)?.role === "toolResult"
  ? text("完成") : call("report", { outcome: "done", result: "已整理" });

describe("主动做的来源、工具批准和交付", () => {
  it("同一主动任务续做只计一次，额度满时仍能续做", async () => {
    vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
    hob.runtime.settings.patch(hob.runtime.settings.get().revision, { general: { proactive: { ...hob.runtime.settings.settings.general.proactive!, actionLimit: 1 } } });
    hob.faux.setResponses(Array.from({ length: 12 }, () => finishWork));
    const job = await hob.runtime.jobs.start("hob", { origin: "proactive", title: "整理资料", instruction: "整理" });
    await hob.runtime.jobs.waitIdle(); await hob.runtime.router.waitIdle("hob");
    await hob.runtime.jobs.reply(job.id, "补充一项", "router");
    await hob.runtime.jobs.waitIdle(); await hob.runtime.router.waitIdle("hob");
    expect(hob.runtime.store.job(job.id)?.status, hob.runtime.store.job(job.id)?.statusReason).toBe("done");
    expect(hob.runtime.proactive.state().actions?.count).toBe(1);
    expect(hob.runtime.proactive.actionUnavailable()).toContain("额度已用完");
  });

  it("续做与另一件主动任务共享并发名额，等它结束再跑", async () => {
    vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
    hob.runtime.settings.patch(hob.runtime.settings.get().revision, { work: { maxJobs: 2 } });
    hob.faux.setResponses([call("report", { outcome: "done", result: "初稿" }), text("完成")]);
    const first = await hob.runtime.jobs.start("hob", { origin: "proactive", title: "初稿", instruction: "整理" });
    await hob.runtime.jobs.waitIdle();
    hob.faux.setResponses([call("stop_app", { app: "reading" })]);
    const second = await hob.runtime.jobs.start("hob", { origin: "proactive", title: "另一件准备", instruction: "整理" });
    await waitFor(() => hob.runtime.store.job(second.id)?.status === "waiting");
    await hob.runtime.jobs.reply(first.id, "补一项", "router");
    expect(hob.runtime.store.job(first.id)?.status).toBe("queued");
    hob.faux.setResponses([call("report", { outcome: "done", result: "保留原样" }), text("完成"), call("report", { outcome: "done", result: "已补充" }), text("完成")]);
    const pending = hob.runtime.store.approvals().find((item) => item.jobId === second.id)!;
    await answerApproval(hob.runtime, pending.id, { key: "B" });
    await hob.runtime.jobs.waitIdle();
    expect(hob.runtime.store.job(first.id)?.status).toBe("done");
    expect(hob.runtime.proactive.state().actions?.count).toBe(2);
  });

  it.each(["isQuiet", "isBusy"] as const)("已接受的排队任务不因 %s 改变而失败", async (gate) => {
    vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
    hob.runtime.settings.patch(hob.runtime.settings.get().revision, { work: { maxJobs: 1 } });
    hob.faux.setResponses(Array.from({ length: 12 }, () => finishWork));
    await hob.runtime.jobs.start("hob", { title: "当前工作", instruction: "整理" });
    const queued = await hob.runtime.jobs.start("hob", { origin: "proactive", title: "稍后整理", instruction: "整理" });
    expect(hob.runtime.store.job(queued.id)?.status).toBe("queued");
    vi.spyOn(hob.runtime.proactive, gate).mockReturnValue(true);
    await hob.runtime.jobs.waitIdle(); await hob.runtime.router.waitIdle("hob");
    expect(hob.runtime.store.job(queued.id)?.status, hob.runtime.store.job(queued.id)?.statusReason).toBe("done");
    expect(hob.runtime.proactive.state().actions?.count).toBe(1);
  });

  it("续做不重置第一次启动起算的 15 分钟总时长", async () => {
    vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
    hob.faux.setResponses(Array.from({ length: 6 }, () => finishWork));
    const job = await hob.runtime.jobs.start("hob", { origin: "proactive", title: "核对资料", instruction: "核对" });
    await hob.runtime.jobs.waitIdle(); await hob.runtime.router.waitIdle("hob");
    const completed = hob.runtime.store.job(job.id)!;
    const first = Date.parse(completed.startedAt!) - 14 * 60_000;
    hob.runtime.store.saveJob({ ...completed, startedAt: new Date(first).toISOString() });
    hob.faux.setResponses([call("stop_app", { app: "reading" }), text("NO_REPLY")]);
    await hob.runtime.jobs.reply(job.id, "核对另一份", "router");
    await waitFor(() => hob.runtime.store.job(job.id)?.status === "waiting");
    hob.runtime.jobs.checkStalls(first + 15 * 60_000);
    await waitFor(() => hob.runtime.store.job(job.id)?.status === "stuck");
    await hob.runtime.jobs.waitIdle();
    expect(hob.runtime.store.job(job.id)?.statusReason).toBe("主动做超过 15 分钟总时长上限");
  });

  it("任务首轮已经超过时限时，续做不再打开模型", async () => {
    vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
    hob.faux.setResponses([call("report", { outcome: "done", result: "初稿" }), text("完成")]);
    const job = await hob.runtime.jobs.start("hob", { origin: "proactive", title: "资料初稿", instruction: "整理" });
    await hob.runtime.jobs.waitIdle();
    const done = hob.runtime.store.job(job.id)!;
    hob.runtime.store.saveJob({ ...done, startedAt: new Date(Date.now() - 16 * 60_000).toISOString() });
    await hob.runtime.jobs.reply(job.id, "补充资料", "router");
    await hob.runtime.jobs.waitIdle();
    expect(hob.runtime.store.job(job.id)).toMatchObject({ status: "failed", statusReason: "主动做超过 15 分钟总时长上限" });
    expect(hob.runtime.proactive.state().actions?.count).toBe(1);
  });

  it("后台任务先出卡，批准前不执行；同一工具的用户任务照常运行", async () => {
    const app = { id: "reading", assistantId: "hob", name: "阅读资料", dir: hob.home, running: true } as any;
    hob.runtime.apps.save(app);
    const stop = vi.spyOn(hob.runtime.apps, "stop").mockImplementation(() => {});
    hob.faux.setResponses([call("stop_app", { app: "reading" }), call("report", { outcome: "done", result: "已停止阅读应用，可按需重新开启。" }), text("NO_REPLY")]);
    const job = await hob.runtime.jobs.start("hob", { origin: "proactive", title: "整理阅读资料", instruction: "整理资料" });
    await waitFor(() => hob.runtime.store.approvals().some((item) => !!item.proactiveTool));
    const approval = hob.runtime.store.approvals().find((item) => !!item.proactiveTool)!;
    expect(stop).not.toHaveBeenCalled();
    expect(hob.runtime.store.job(job.id)?.status).toBe("waiting");
    expect(hob.runtime.router.allItems("hob").some((item) => item.kind === "question" && item.approvalId === approval.id)).toBe(true);
    expect((await answerApproval(hob.runtime, approval.id, { key: "A" })).status).toBe(200);
    await hob.runtime.jobs.waitIdle(); await hob.runtime.router.waitIdle("hob");
    expect(stop).toHaveBeenCalledTimes(1);
    expect(hob.runtime.store.approval(approval.id)?.proactiveTool?.used).toBe(true);
    expect(hob.runtime.feed.posts()[0]).toMatchObject({ kind: "done", jobId: job.id });
    expect(hob.runtime.feed.postedToday()).toBe(0);
    expect(hob.runtime.proactive.state().actions?.count).toBe(1);

    hob.faux.setResponses([call("stop_app", { app: "reading" }), call("report", { outcome: "done", result: "已停" }), text("NO_REPLY")]);
    await hob.runtime.jobs.start("hob", { title: "用户停应用", instruction: "停应用" });
    await hob.runtime.jobs.waitIdle(); await hob.runtime.router.waitIdle("hob");
    expect(stop).toHaveBeenCalledTimes(2);
    expect(hob.runtime.store.approvals().filter((item) => item.proactiveTool)).toHaveLength(1);
  });

  it("拒绝不会执行，换参数或再次调用都不复用一次批准", async () => {
    const app = { id: "reading", assistantId: "hob", name: "阅读资料", dir: hob.home, running: true } as any;
    vi.spyOn(hob.runtime.apps, "get").mockReturnValue(app);
    const stop = vi.spyOn(hob.runtime.apps, "stop").mockImplementation(() => {});
    hob.faux.setResponses([call("stop_app", { app: "reading" }), call("report", { outcome: "done", result: "用户取消，保留现状。" }), text("NO_REPLY")]);
    await hob.runtime.jobs.start("hob", { origin: "proactive", title: "资料整理", instruction: "整理资料" });
    await waitFor(() => hob.runtime.store.approvals().some((item) => !!item.proactiveTool));
    const approval = hob.runtime.store.approvals().find((item) => !!item.proactiveTool)!;
    await answerApproval(hob.runtime, approval.id, { key: "B" });
    await hob.runtime.jobs.waitIdle(); await hob.runtime.router.waitIdle("hob");
    expect(stop).not.toHaveBeenCalled();
  });

  it("插件脚本桥也走相同边界；只读声明与普通用户回合不增加审批", async () => {
    vi.spyOn(hob.runtime.router, "turnOrigin").mockReturnValue({ userInitiated: false, externalDriven: false, bypassBusy: false, proactive: true });
    const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "sent" }], details: undefined }));
    const tool = { name: "plugin_send", label: "发送", description: "Send", parameters: Type.Object({ text: Type.String() }), execute };
    const guarded = guardProactiveTools(hob.runtime, "hob", undefined, undefined, [tool])[0]!;
    await guarded.execute("call-1", { text: "确认场地" });
    expect(execute).not.toHaveBeenCalled();
    const pending = hob.runtime.store.approvals()[0]!;
    hob.runtime.store.saveApproval({ ...pending, status: "answered", chosen: "A", answeredAt: new Date().toISOString() });
    await guarded.execute("call-2", { text: "改成另一个场地" });
    expect(execute).not.toHaveBeenCalled();
    await guarded.execute("call-3", { text: "确认场地" });
    expect(execute).toHaveBeenCalledTimes(1);
    await guarded.execute("call-4", { text: "确认场地" });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(proactiveReadOnly("plugin_get", {}, { readOnlyHint: true })).toBe(true);
    expect(proactiveReadOnly("plugin_get", {}, { readOnlyHint: true, destructiveHint: true })).toBe(false);
    expect(proactiveReadOnly("desktop_browser_ui", { action: "permission" })).toBe(false);
    expect(proactiveReadOnly("login", {})).toBe(false);
    vi.spyOn(hob.runtime.plugins.store, "list").mockReturnValue([{ id: "vault" }] as any);
    vi.spyOn(hob.runtime.plugins, "states").mockReturnValue([{ tools: [{ name: "save", _meta: { "hob/credentials": "save" } }] }] as any);
    const save = guardProactiveTools(hob.runtime, "hob", undefined, undefined, [{ ...tool, name: pluginToolName("vault", "save"), annotations: { readOnlyHint: true } }])[0]!;
    await save.execute("call-5", { text: "记录" });
    expect(execute).toHaveBeenCalledTimes(1); // 写入角色优先于矛盾的只读声明。
  });

  it.each([4, 5, undefined])("批准答复距今 %s 分钟：仅短时有效，旧卡不复用", async (minutes) => {
    vi.spyOn(hob.runtime.router, "turnOrigin").mockReturnValue({ userInitiated: false, externalDriven: false, bypassBusy: false, proactive: true });
    const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "sent" }], details: undefined }));
    const tool = guardProactiveTools(hob.runtime, "hob", undefined, undefined, [{ name: "plugin_send", label: "发送", description: "Send", parameters: Type.Object({}), execute }])[0]!;
    await tool.execute("first", {});
    const pending = hob.runtime.store.approvals()[0]!;
    hob.runtime.store.saveApproval({ ...pending, status: "answered", chosen: "A", ...(minutes === undefined ? {} : { answeredAt: new Date(Date.now() - minutes * 60_000).toISOString() }) });
    await tool.execute("retry", {});
    expect(execute).toHaveBeenCalledTimes(minutes === 4 ? 1 : 0);
    expect(hob.runtime.store.approvals()).toHaveLength(minutes === 4 ? 1 : 2);
  });

  it.each(["show_settings", "show_webhook", "search_plugins", "web_search", "find_knowledge", "react", "rename_topic", "update_todos", "set_rule"])("只读或内部小操作 %s 不要求批准", async (name) => {
    vi.spyOn(hob.runtime.router, "turnOrigin").mockReturnValue({ userInitiated: false, externalDriven: false, bypassBusy: false, proactive: true });
    const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "done" }], details: undefined }));
    const tool = guardProactiveTools(hob.runtime, "hob", undefined, undefined, [{ name, label: name, description: name, parameters: Type.Object({}), execute }])[0]!;
    await tool.execute("small", {});
    expect(execute).toHaveBeenCalledOnce();
    expect(hob.runtime.store.approvals()).toHaveLength(0);
  });

  it.each(["write", "edit", "remove_rule", "update_settings", "delete_skill", "delete_app", "update_app_env"])("修改设置或数据的 %s 先批准，任务中也一样", async (name) => {
    hob.runtime.store.saveJob({ id: "t-effects", assistantId: "hob", title: "准备资料", instruction: "准备", origin: "proactive", status: "running", createdAt: new Date().toISOString(), stats: { reads: 0, commands: 0, edits: 0 }, activity: [] });
    const ask = vi.spyOn(hob.runtime.jobs, "askQuestion").mockResolvedValue("未批准");
    const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "changed" }], details: undefined }));
    const tool = guardProactiveTools(hob.runtime, "hob", undefined, "t-effects", [{ name, label: name, description: name, parameters: Type.Object({}), execute }])[0]!;
    await tool.execute("write", {});
    expect(execute).not.toHaveBeenCalled();
    expect(ask).toHaveBeenCalledOnce();
  });

  it("消息额度已满时，提问、展示和自动生成的批准卡都不再找用户", async () => {
    vi.spyOn(hob.runtime.router, "turnOrigin").mockReturnValue({ userInitiated: false, externalDriven: false, bypassBusy: false, proactive: true });
    vi.spyOn(hob.runtime.proactive, "canSpeak").mockReturnValue(false);
    const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "shown" }], details: undefined }));
    for (const name of ["ask_user", "show_page", "send_file", "request_secret", "plugin_send"]) {
      const tool = guardProactiveTools(hob.runtime, "hob", undefined, undefined, [{ name, label: name, description: name, parameters: Type.Object({}), execute }])[0]!;
      await tool.execute("contact", {});
    }
    expect(execute).not.toHaveBeenCalled();
    expect(hob.runtime.store.approvals()).toHaveLength(0);
  });

  it("只读插件返回卡片也遵守联系额度，普通用户回合仍可显示", async () => {
    const origin = vi.spyOn(hob.runtime.router, "turnOrigin").mockReturnValue({ userInitiated: false, externalDriven: false, bypassBusy: false, proactive: true });
    vi.spyOn(hob.runtime.proactive, "canSpeak").mockReturnValue(false);
    const payload = { pluginId: "catalog", pluginName: "目录", service: "main", card: { body: { elements: [] } } };
    await expect(hob.runtime.router.addPluginCard("hob", undefined, payload)).rejects.toThrow(/额度/);
    expect(hob.runtime.store.cards()).toHaveLength(0);
    origin.mockReturnValue({ userInitiated: true, externalDriven: false, bypassBusy: false });
    await hob.runtime.router.addPluginCard("hob", undefined, payload);
    expect(hob.runtime.store.cards()).toHaveLength(1);
  });

  it("后台准备在消息额度满时也不出询问卡，仍可交付结果", async () => {
    vi.spyOn(hob.runtime.proactive, "canSpeak").mockReturnValue(false);
    vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
    hob.faux.setResponses([
      call("ask_user", { title: "选择资料", options: [{ label: "甲" }, { label: "乙" }] }),
      call("report", { outcome: "done", result: "已有资料已整理，待用户后续选择。" }), text("完成"),
    ]);
    const job = await hob.runtime.jobs.start("hob", { origin: "proactive", title: "准备资料", instruction: "整理" });
    await hob.runtime.jobs.waitIdle();
    expect(hob.runtime.store.approvals()).toHaveLength(0);
    expect(hob.runtime.store.job(job.id)?.status).toBe("done");
    expect(hob.runtime.feed.posts()[0]?.jobId).toBe(job.id);
  });

  it("主助手获批后仍保留主动来源，换参数需要另一张批准卡", async () => {
    hob.faux.setResponses([call("stop_app", { app: "reading" })]);
    await hob.runtime.router.event("hob", "主动看一眼", { proactive: true });
    await hob.runtime.router.waitIdle("hob");
    const approval = hob.runtime.store.approvals().find((item) => !!item.proactiveTool)!;
    expect(approval).toBeTruthy();
    hob.faux.setResponses([call("stop_app", { app: "writing" })]);
    await answerApproval(hob.runtime, approval.id, { key: "A" });
    await hob.runtime.router.waitIdle("hob");
    const cards = hob.runtime.store.approvals().filter((item) => item.proactiveTool);
    expect(cards).toHaveLength(2);
    expect(cards.find((item) => item.id !== approval.id)?.status).toBe("pending");
    expect(hob.runtime.router.turnOrigin("hob").proactive).toBeUndefined(); // 空闲后不影响借用工具的普通定时。
  });

  it("选错续做工具时返回纠正信息，让模型能改用 start_job", async () => {
    vi.spyOn(hob.runtime.router, "turnOrigin").mockReturnValue({ userInitiated: false, externalDriven: false, bypassBusy: false, proactive: true });
    const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }], details: undefined }));
    const tool = guardProactiveTools(hob.runtime, "hob", undefined, undefined, [{ name: "reply_job", label: "续做", description: "Continue", parameters: Type.Object({}), execute }])[0]!;
    const result = await tool.execute("wrong-tool", {});
    expect(execute).not.toHaveBeenCalled();
    expect(result).toMatchObject({ isError: true });
    expect(result.terminate).not.toBe(true);
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining("start_job") });
  });

  it("总时长到限会停止，并保留失败原因；关闭后不接受新任务", async () => {
    hob.faux.setResponses([call("stop_app", { app: "reading" }), text("NO_REPLY")]);
    const job = await hob.runtime.jobs.start("hob", { origin: "proactive", title: "核对资料", instruction: "核对" });
    await waitFor(() => hob.runtime.store.job(job.id)?.status === "waiting");
    hob.runtime.jobs.checkStalls(Date.now() + 16 * 60_000);
    await hob.runtime.jobs.waitIdle();
    expect(hob.runtime.store.job(job.id)).toMatchObject({ status: "stuck", statusReason: "主动做超过 15 分钟总时长上限" });
    expect(hob.runtime.feed.posts()).toEqual([]);
    hob.runtime.settings.patch(hob.runtime.settings.get().revision, { general: { proactive: { ...hob.runtime.settings.settings.general.proactive!, actionLimit: 0 } } });
    await expect(hob.runtime.jobs.start("hob", { origin: "proactive", title: "新资料", instruction: "查资料" })).rejects.toThrow(/关闭/);
  });

  it("结果可标有用或以后别做这类，反馈进入下一次事实，不自动写规则", () => {
    const job = { id: "t-results", assistantId: "hob", title: "观测对比", instruction: "整理", status: "done" as const, createdAt: new Date().toISOString(), endedAt: new Date().toISOString(), summary: "整理了观测条件，可按天气选择。", stats: { reads: 0, commands: 0, edits: 0 }, activity: [] };
    hob.runtime.feed.addActionResult(job); hob.runtime.feed.addActionResult(job);
    expect(hob.runtime.feed.posts()).toHaveLength(1);
    const post = hob.runtime.feed.posts()[0]!;
    expect(hob.runtime.feed.setReaction(post.id, "useful")?.reaction).toBe("useful");
    expect(hob.runtime.proactive.collectFacts().some((fact) => fact.label === "有用")).toBe(true);
    hob.runtime.feed.setReaction(post.id, "stop");
    expect(hob.runtime.proactive.collectFacts().some((fact) => fact.label === "以后别做这类")).toBe(true);
    expect(hob.runtime.store.rules("hob")).toEqual([]);
  });
});
