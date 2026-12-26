// 应用（票 362）：系统提示词里应用那几段和任务那一句是票里的原文；「## 应用」一节列出这个会话能管的应用。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createReadTool } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { APP_ICON_PRESETS } from "../../shared/app-icons.ts";
import { APPS_PROMPT_LINES, APPS_WORKER_LINE, appSection, buildSystemPrompt, buildWorkerPrompt } from "../src/prompt.ts";
import { appTools } from "../src/apps-tools.ts";
import type { AppRecord } from "../src/apps.ts";
import { hobBuiltinSkillFile, loadedVisibleSkills, visibleSkills } from "../src/skills.ts";
import { makeHob } from "./helpers.ts";

const APP_LINES = [
  "应用是 Hob 一直替用户跑着的程序：退出了会重新拉起，Hob 重启后接着跑，用户看得到它的状态和输出，出错停下时你会收到消息。带网页的，用户从固定地址打开，手机上可以加到主屏幕；不带网页的在后台一直干活。",
  "应用常常是从你替用户办的事里长出来的：他把一件事长期交给你，要办好它，你不在对话里时也得有程序在跑，这个程序就做成应用；之后他的想法变了、要添新能力，就在它上面接着改。要在这一轮或这次任务之后接着跑的程序都放进应用；在命令里放到后台的进程不归 Hob 管，用户看不见，死了、重启了都没人知道。只为手上这一步服务的进程照常在命令里跑，用完关掉。",
  "它和定时任务的分别在于谁干活：定时任务到点叫醒你，每次由你判断；应用是程序自己一直干，遇到它定不了的事才用 tools.$handoff 交给你。",
  "应用是在你不在场时替用户办事的，做好先自己试一遍，确认它真的在照预期干活，再告诉用户现在有什么在替他跑、怎么用。出错停下时，是程序的问题就修好再启动，修不好或者要用户拿主意就告诉他。只看一次的内容用回复或文件；用户不再需要的应用，问过再删。写应用的程序之前，先读技能「做应用」（hob-apps），它要照着的几样东西都在里面。",
  "市场里找到合适的应用，可以用 install_market_app 发起确认卡请用户安装；已安装应用的非敏感环境变量可以用 update_app_env 调整，涉及密钥、口令这类敏感项时用 request_app_secrets 发卡请用户直接填进本机密钥库，不要让用户在聊天里发密钥。",
];
const WORKER_LINE = "要在你交回结果以后接着跑的程序，用 start_app 做成应用：任务一结束，在命令里放到后台的进程就没人管了。只为这次任务服务的进程照常在命令里跑，交回前关掉。做成应用的，自己试一遍，在 report 里写上应用的名字、做什么和地址。应用缺少敏感配置时用 request_app_secrets 发卡请用户填写，不要让用户在对话里发密钥。";

const settings = { timezone: "Asia/Shanghai", aboutYou: { name: "", language: "", notes: "" }, memory: "off" as const };

function saveApp(hob: ReturnType<typeof makeHob>, over: Partial<AppRecord> & Pick<AppRecord, "id">): AppRecord {
  const at = over.createdAt ?? "2026-11-20T02:00:00.000Z";
  const rec: AppRecord = {
    id: over.id,
    name: over.id,
    summary: `${over.id} 的说明`,
    assistantId: "hob",
    dir: join(hob.home, over.id),
    web: true,
    access: "private",
    running: true,
    status: "running",
    since: at,
    autostart: true,
    createdAt: at,
    ...over,
  };
  hob.runtime.apps.save(rec);
  return rec;
}

describe("应用（票 362）", () => {
  it("系统提示词里应用那四段是票里的原文，而且只在开着执行命令时出现", () => {
    expect(APPS_PROMPT_LINES).toEqual(APP_LINES);
    const hob = makeHob({}, { memory: "off" });
    try {
      const prompt = buildSystemPrompt(hob.runtime.store, "hob", { ...settings, abilities: { exec: true, write: true, image: true } });
      for (const line of APP_LINES) expect(prompt).toContain(line);
      const noExec = buildSystemPrompt(hob.runtime.store, "hob", { ...settings, abilities: { exec: false, write: true, image: true } });
      for (const line of APP_LINES) expect(noExec).not.toContain(line);
    } finally { hob.close(); }
  });

  it("任务提示词里那一句是票里的原文", () => {
    expect(APPS_WORKER_LINE).toBe(WORKER_LINE);
    const hob = makeHob({}, { memory: "off" });
    try {
      const job = { id: "t-apps", assistantId: "hob", title: "整理单据", instruction: "", status: "done" as const, createdAt: "", stats: { reads: 0, commands: 0, edits: 0 }, activity: [] };
      hob.runtime.store.saveJob(job);
      const prompt = buildWorkerPrompt(hob.runtime.store, job.id, { ...settings, abilities: { exec: true, write: true, image: true } });
      expect(prompt).toContain(WORKER_LINE);
      // 没开执行命令的任务没有应用工具，也不说这一句
      expect(buildWorkerPrompt(hob.runtime.store, job.id, { ...settings, abilities: { exec: false, write: true, image: true } })).not.toContain(WORKER_LINE);
    } finally { hob.close(); }
  });

  it("start_app 的说明指到技能 hob-apps，详细做法（HOB_APP_DATA、工具调用）在技能正文里", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const skillFile = hobBuiltinSkillFile("hob-apps");
      const start = appTools(hob.runtime, "hob", undefined, hob.home).find((tool) => tool.name === "start_app")!;
      expect(start.description).toContain(skillFile);
      const body = readFileSync(skillFile, "utf8");
      expect(body).toContain("环境变量 HOB_APP_DATA 指向的目录");
      expect(body).toContain("tools.$notify({ text: 文字 })");
      expect(body).toContain("tools.$handoff({ text: 文字 })");
      expect(body).toContain("别的语言写的程序，向环境变量 HOB_TOOLS_URL 发 POST 调用同一批工具，包括 $notify 和 $handoff：请求头 `Authorization: Bearer $HOB_TOOLS_TOKEN`，JSON 请求体 `{ name, args }`，返回 `{ value }`；出错时状态码不是 2xx，返回 `{ error }`。");
    } finally { hob.close(); }
  });

  it("自带技能 hob-apps 只对开着执行命令的助手可见，且 read 工具能读到", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const skillFile = hobBuiltinSkillFile("hob-apps");
      const enabled = visibleSkills(hob.runtime, "hob");
      expect(enabled.find((item) => item.name === "hob-apps")).toMatchObject({ name: "hob-apps", title: "做应用", source: "builtin", editable: false, path: skillFile });
      expect(loadedVisibleSkills(enabled).map((item) => item.name)).toContain("hob-apps");
      const readTool = createReadTool(hob.home);
      const readResult = await readTool.execute("test-read", { path: skillFile } as never, undefined as never, undefined as never);
      const readText = readResult.content.map((part) => ("text" in part ? part.text : "")).join("\n");
      expect(readText).toContain("# 做应用");

      const hobAssistant = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...hobAssistant, abilities: { exec: false, write: true, image: true } });
      const disabled = visibleSkills(hob.runtime, "hob");
      expect(disabled.some((item) => item.name === "hob-apps")).toBe(false);
    } finally { hob.close(); }
  });

  it("hob-apps 技能里列的预设图标名和 APP_ICON_PRESETS 一致（没多没少）", () => {
    const body = readFileSync(hobBuiltinSkillFile("hob-apps"), "utf8");
    const line = body.split("\n").find((row) => row.startsWith("- **预设**："));
    expect(line).toBeDefined();
    const expected = Object.entries(APP_ICON_PRESETS).map(([name, info]) => `${name} ${info.label}`).join("、");
    expect(line).toContain(`名字有：${expected}。`);
  });

  it("「## 应用」一节在「## 定时」后面，按行写名字、id、说明、带不带网页和状态", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      hob.runtime.store.saveRoutine({ id: "rt-morning", assistantId: "hob", name: "早间提醒", schedules: ["0 9 * * *"], instruction: "看一眼今天的安排", active: true, createdAt: "2026-11-01T00:00:00.000Z" } as never);
      saveApp(hob, { id: "kiln-log", name: "窑炉记录", summary: "一直收着窑炉温度，超过 1200 度提醒", web: false, status: "running", createdAt: "2026-11-21T03:00:00.000Z" });
      saveApp(hob, { id: "nursery-board", name: "育苗棚看板", summary: "记录三座育苗棚的温湿度", web: true, status: "stopped", createdAt: "2026-11-25T03:00:00.000Z" });
      const prompt = buildSystemPrompt(hob.runtime.store, "hob", { ...settings, apps: hob.runtime.apps.manageable("hob") });
      expect(prompt).toContain("## 应用\n- 育苗棚看板（nursery-board） · 带网页 · 已停止：记录三座育苗棚的温湿度\n- 窑炉记录（kiln-log） · 没有网页 · 运行中：一直收着窑炉温度，超过 1200 度提醒");
      // 不进一直在变的东西：运行了多久
      expect(prompt).not.toContain("小时");
      expect(prompt.indexOf("\n## 定时\n")).toBeLessThan(prompt.indexOf("\n## 应用\n"));
    } finally { hob.close(); }
  });

  it("一个应用都没有时不出这一节；超过 20 个只列最近的 20 个，末尾写一句用 show_app 看", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      expect(appSection(undefined)).toBeUndefined();
      expect(appSection([])).toBeUndefined();
      expect(buildSystemPrompt(hob.runtime.store, "hob", settings)).not.toContain("\n## 应用\n");
      for (let n = 0; n < 22; n++) {
        const day = String(n + 1).padStart(2, "0");
        saveApp(hob, { id: `app-${day}`, name: `小工具 ${day}`, createdAt: `2026-11-${day}T00:00:00.000Z` });
      }
      const section = appSection(hob.runtime.apps.manageable("hob"))!;
      expect(section).toContain("## 应用\n- 小工具 22（app-22）");
      expect(section).not.toContain("小工具 02（app-02）");
      expect(section.trim().split("\n")).toHaveLength(22);
      expect(section).toContain("其余的 2 个用 show_app 看。");
    } finally { hob.close(); }
  });

  it("范围跟 show_app 一样：主助手看到全部，别的助手只看到自己的", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const base = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...base, id: "kiln", name: "陶艺助手", primary: false });
      saveApp(hob, { id: "kiln-log", name: "窑炉记录", assistantId: "kiln", web: false });
      saveApp(hob, { id: "hob-board", name: "工作室看板", assistantId: "hob" });
      const own = buildSystemPrompt(hob.runtime.store, "kiln", { ...settings, apps: hob.runtime.apps.manageable("kiln") });
      expect(own).toContain("窑炉记录（kiln-log）");
      expect(own).not.toContain("工作室看板");
      const primary = buildSystemPrompt(hob.runtime.store, "hob", { ...settings, apps: hob.runtime.apps.manageable("hob") });
      expect(primary).toContain("窑炉记录（kiln-log）");
      expect(primary).toContain("工作室看板（hob-board）");
    } finally { hob.close(); }
  });

  it("任务的系统提示词也带同一份", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const job = { id: "t-apps-list", assistantId: "hob", title: "整理单据", instruction: "", status: "done" as const, createdAt: "", stats: { reads: 0, commands: 0, edits: 0 }, activity: [] };
      hob.runtime.store.saveJob(job);
      saveApp(hob, { id: "inbox-scan", name: "扫码登记", summary: "把扫码枪的新记录加进总表", web: false });
      const prompt = buildWorkerPrompt(hob.runtime.store, job.id, { ...settings, abilities: { exec: true, write: true, image: true }, apps: hob.runtime.apps.manageable("hob") });
      expect(prompt).toContain("## 应用\n- 扫码登记（inbox-scan） · 没有网页 · 运行中：把扫码枪的新记录加进总表");
    } finally { hob.close(); }
  });
});
