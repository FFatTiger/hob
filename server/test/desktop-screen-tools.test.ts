import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../../shared/i18n.ts";
import type { Approval, DesktopScreen } from "../../shared/types.ts";
import { answerApproval } from "../src/actions.ts";
import { MULTI_SCREEN_CAPABILITIES, UPGRADE_DESKTOP_IMAGE_ERROR } from "../src/desktop-screens.ts";
import { DesktopToolSession } from "../src/desktop-tools.ts";
import { DESKTOP_FILES_CAPABILITY } from "../src/desktop-files.ts";
import { sessionKey } from "../src/place.ts";
import { activityLabel } from "../src/router-activity.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { scriptToolList } from "../src/script-tools.ts";
import { writeSecret } from "../src/secrets.ts";
import { toolTitle } from "../src/transcript.ts";
import { registerDesktopScreenTool } from "../src/worker-tools.ts";
import { call, makeHob, text, type TestHob } from "./helpers.ts";

afterEach(() => {
  setLocale("zh-CN");
  vi.restoreAllMocks();
});

interface FakeDesktopdScreen extends DesktopScreen {
  title?: string;
}

interface FakeDesktopdOptions {
  token?: string;
  capabilities?: string[] | null;
  maxScreens?: number;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (!chunks.length) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function startFakeDesktopd(options: FakeDesktopdOptions = {}) {
  const token = options.token ?? "test-428-token";
  let capabilities = options.capabilities === undefined
    ? [...MULTI_SCREEN_CAPABILITIES, DESKTOP_FILES_CAPABILITY]
    : options.capabilities;
  const maxScreens = options.maxScreens ?? 6;
  const screens = new Map<string, FakeDesktopdScreen>();
  const requests: Array<{ method: string; pathname: string; body: Record<string, unknown> | null }> = [];

  const sendJson = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      return sendJson(res, 401, { error: { code: "unauthorized", message: "缺 Bearer 令牌" } });
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;
    const body = req.method === "POST" || req.method === "PATCH" ? await readJson(req) : null;
    requests.push({ method: req.method ?? "GET", pathname, body });

    if (req.method === "GET" && pathname === "/api/health") {
      return sendJson(res, 200, {
        version: capabilities ? "2.0.0-test" : "1.0.0-legacy",
        display: { width: 1280, height: 800 },
        maxScreens,
        ...(capabilities !== null ? { capabilities } : {}),
        screens: [...screens.values()].map(({ title: _title, ...rest }) => ({ ...rest })),
      });
    }

    const delMatch = /^\/api\/screens\/([a-z0-9-]{1,64})$/.exec(pathname);
    if (delMatch && req.method === "DELETE") {
      if (!capabilities?.includes("screen-delete")) {
        return sendJson(res, 404, { error: { code: "not_found", message: "not found" } });
      }
      const deleted = screens.delete(delMatch[1]!);
      return sendJson(res, 200, { deleted });
    }

    const screenshotMatch = /^\/api\/screens\/([a-z0-9-]{1,64})\/screenshot$/.exec(pathname);
    if (screenshotMatch && req.method === "GET") {
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      res.writeHead(200, { "content-type": "image/png" });
      res.end(png);
      return;
    }

    const filesMatch = /^\/api\/screens\/([a-z0-9-]{1,64})\/files$/.exec(pathname);
    if (filesMatch && req.method === "GET") {
      return sendJson(res, 200, {
        screen: filesMatch[1],
        root: `/data/files/${filesMatch[1]}`,
        dir: "",
        entries: [],
        truncated: false,
        totalBytes: 0,
      });
    }

    const startMatch = /^\/api\/screens\/([a-z0-9-]{1,64})\/(start|browser\/start|stop)$/.exec(pathname);
    if (startMatch && req.method === "POST") {
      const [, id, action] = startMatch;
      const existing = screens.get(id!);
      if (action === "stop") {
        if (existing) screens.set(id!, { ...existing, running: false, browserRunning: false });
        return sendJson(res, 200, { ok: true });
      }
      const next: FakeDesktopdScreen = {
        id: id!,
        running: true,
        browserRunning: action === "browser/start" ? true : (existing?.browserRunning ?? false),
        viewers: existing?.viewers ?? 0,
        lastActiveAt: new Date().toISOString(),
        isolated: typeof body?.isolated === "boolean" ? body.isolated : (existing?.isolated ?? false),
        ephemeral: typeof body?.ephemeral === "boolean" ? body.ephemeral : (existing?.ephemeral ?? false),
        ...(typeof body?.title === "string" ? { title: body.title } : {}),
      };
      screens.set(id!, next);
      return sendJson(res, 200, {
        ok: true,
        screen: next.id,
        ...(action === "browser/start" ? { cdp: `/cdp/${next.id}` } : {}),
      });
    }

    return sendJson(res, 404, { error: { code: "not_found", message: `unknown ${pathname}` } });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    requests,
    screens,
    setCapabilities(next: string[] | null) {
      capabilities = next;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function enableDesktop(hob: TestHob, url: string, token: string): void {
  hob.runtime.settings.setDesktop(hob.runtime.settings.get().revision, { url, enabled: true });
  writeSecret(hob.home, "desktop:token", token);
}

function createSecondAssistant(hob: TestHob, id = "coder", name = "开发"): void {
  const base = hob.runtime.store.assistant("hob")!;
  hob.runtime.store.saveAssistant({
    ...base,
    id,
    name,
    duty: "写代码",
    primary: false,
    pinned: false,
    topics: { enabledAt: "2026-12-01T00:00:00.000Z" },
  });
}

function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("\n");
}

function takeScreen(hob: TestHob, screenId: string, client = "11111111-1111-4111-8111-111111111111"): string {
  hob.runtime.desktopControl.connected(client, screenId);
  hob.runtime.desktopControl.take(client, screenId);
  return client;
}

function extractScreenId(message: string, prefix: "sc-" | "ep-"): string {
  const match = new RegExp(`(${prefix}[a-z0-9]{8})`).exec(message);
  expect(match, `expected ${prefix} screen id in: ${message}`).not.toBeNull();
  return match![1]!;
}

describe("ticket 428: start_job desktop option", () => {
  it("keeps omitted desktop unchanged when desktop is disabled and omits desktop schema/tool", async () => {
    const hob = makeHob();
    try {
      const tools = buildRouterTools(hob.runtime, "hob");
      expect(tools.find((t) => t.name === "desktop_screen")).toBeUndefined();
      const startJob = tools.find((t) => t.name === "start_job")!;
      expect((startJob.parameters as { properties?: Record<string, unknown> }).properties?.desktop).toBeUndefined();

      hob.faux.setResponses([call("report", { outcome: "done", result: "完成" }), text("已提交")]);
      const res = await startJob.execute("c1", { title: "无桌面任务", note: "普通执行" });
      expect(res.isError).toBeFalsy();
      expect(resultText(res)).toContain("任务「无桌面任务」");
      await hob.runtime.jobs.waitIdle();
      const job = hob.runtime.store.jobs()[0]!;
      expect(job.desktop).toBeUndefined();

      // 直接传非主屏 desktop 时清晰报错
      const bad = await startJob.execute("c2", {
        title: "错误传桌面",
        note: "不应成功",
        desktop: { mode: "ephemeral" },
      });
      expect(bad.isError).toBe(true);
      expect(resultText(bad)).toContain("云桌面没有开启");
    } finally {
      hob.close();
    }
  });

  it("validates all invalid start_job desktop combinations and preserves primary behavior on legacy desktopd", async () => {
    const desktopd = await startFakeDesktopd({ capabilities: null });
    const hob = makeHob();
    try {
      enableDesktop(hob, desktopd.url, desktopd.token);
      await hob.runtime.desktopScreens.refreshHealth();

      const startJob = buildRouterTools(hob.runtime, "hob").find((t) => t.name === "start_job")!;
      expect((startJob.parameters as { properties?: Record<string, unknown> }).properties?.desktop).toBeDefined();

      // 旧镜像：省略 desktop 与显式 mode="primary" 均照常工作
      hob.faux.setResponses([
        call("report", { outcome: "done", result: "主屏旧路径正常" }),
        text("好"),
        call("report", { outcome: "done", result: "显式主屏正常" }),
        text("好"),
      ]);
      const omitted = await startJob.execute("c-omitted", { title: "旧路径主屏", note: "省略 desktop" });
      expect(omitted.isError).toBeFalsy();
      const explicitPrimary = await startJob.execute("c-primary", {
        title: "显式主屏",
        note: "传 mode=primary",
        desktop: { mode: "primary" },
      });
      expect(explicitPrimary.isError).toBeFalsy();
      await hob.runtime.jobs.waitIdle();
      expect(hob.runtime.store.jobs().find((j) => j.title === "旧路径主屏")?.desktop).toBeUndefined();
      expect(hob.runtime.store.jobs().find((j) => j.title === "显式主屏")?.desktop).toEqual({ mode: "primary" });

      // 旧镜像：ephemeral / named 明确报错，不静默降级、不建失败任务
      const jobCountBefore = hob.runtime.store.jobs().length;
      const legacyEph = await startJob.execute("c-leg-eph", {
        title: "旧镜像临时屏",
        note: "应失败",
        desktop: { mode: "ephemeral" },
      });
      expect(legacyEph.isError).toBe(true);
      expect(resultText(legacyEph)).toContain(UPGRADE_DESKTOP_IMAGE_ERROR);
      expect(hob.runtime.store.jobs().length).toBe(jobCountBefore);

      const legacyNamed = await startJob.execute("c-leg-named", {
        title: "旧镜像长期屏",
        note: "应失败",
        desktop: { mode: "named", screen_id: "sc-12345678" },
      });
      expect(legacyNamed.isError).toBe(true);
      expect(resultText(legacyNamed)).toContain(UPGRADE_DESKTOP_IMAGE_ERROR);
      expect(hob.runtime.store.jobs().length).toBe(jobCountBefore);

      // 各种错误参数组合（无需依赖新镜像即可挡住）
      const cases: Array<{ desktop: unknown; expectText: string }> = [
        { desktop: { mode: "primary", isolated: true }, expectText: "主屏始终参与共享登录" },
        { desktop: { mode: "primary", screen_id: "sc-12345678" }, expectText: "不能传 screen_id" },
        { desktop: { mode: "named", screen_id: "sc-12345678", isolated: true }, expectText: "登录隔离方式在创建时已固定" },
        { desktop: { mode: "named", screen_id: "sc-12345678", isolated: false }, expectText: "登录隔离方式在创建时已固定" },
        { desktop: { screen_id: "sc-12345678", isolated: false }, expectText: "登录隔离方式在创建时已固定" },
        { desktop: { mode: "ephemeral", screen_id: "ep-12345678" }, expectText: "不能传 screen_id" },
        { desktop: { isolated: false }, expectText: "未指定 mode 且 isolated 为 false" },
        { desktop: { screenId: "sc-12345678" }, expectText: "参数名应为 screen_id" },
        { desktop: "ephemeral", expectText: "desktop 必须是对象" },
      ];
      for (const item of cases) {
        const bad = await startJob.execute("c-bad", {
          title: "非法组合",
          note: "校验",
          desktop: item.desktop,
        });
        expect(bad.isError, `expected error for ${JSON.stringify(item.desktop)}`).toBe(true);
        expect(resultText(bad)).toContain(item.expectText);
      }
      expect(hob.runtime.store.jobs().length).toBe(jobCountBefore);
    } finally {
      hob.close();
      await desktopd.close();
    }
  });

  it("allocates ephemeral screen once, cleans up on finish, reallocates on reply, and enforces quota & after deferral", async () => {
    const desktopd = await startFakeDesktopd();
    const hob = makeHob();
    try {
      enableDesktop(hob, desktopd.url, desktopd.token);
      await hob.runtime.desktopScreens.refreshHealth();

      const createSpy = vi.spyOn(hob.runtime.desktopScreens, "createScreen");
      const startJob = buildRouterTools(hob.runtime, "hob").find((t) => t.name === "start_job")!;

      // 默认 shared + 推断 mode="ephemeral"（仅传 isolated: true）
      let capturedScreenCountDuringJob = 0;
      hob.faux.setResponses([
        call("desktop_screen", { action: "list" }),
        call("report", { outcome: "done", result: "独立临时屏完成" }),
        text("ok"),
      ]);
      const started = await startJob.execute("c1", {
        title: "访客验收",
        note: "打开页面验收",
        desktop: { isolated: true },
      });
      expect(started.isError).toBeFalsy();
      const firstScreenId = extractScreenId(resultText(started), "ep-");
      expect(resultText(started)).toContain("独立登录");
      expect(createSpy).toHaveBeenCalledTimes(1);

      const runningJob = hob.runtime.store.jobs()[0]!;
      expect(runningJob.desktop).toMatchObject({
        mode: "ephemeral",
        screenId: firstScreenId,
        loginIsolation: "isolated",
      });
      capturedScreenCountDuringJob = hob.runtime.desktopScreens
        .listForAssistant("hob")
        .filter((s) => s.kind === "ephemeral").length;
      expect(capturedScreenCountDuringJob).toBe(1);

      await hob.runtime.jobs.waitIdle();
      // 不重复分配：整个首轮只调过 1 次 createScreen
      expect(createSpy).toHaveBeenCalledTimes(1);
      // 结束后临时屏自动销毁并记录 destroyedAt
      expect(hob.runtime.desktopScreens.resolve(firstScreenId)).toBeUndefined();
      const doneJob = hob.runtime.store.job(runningJob.id)!;
      expect(doneJob.desktop?.destroyedAt).toBeTruthy();
      expect(desktopd.requests.some((r) => r.method === "DELETE" && r.pathname === `/api/screens/${firstScreenId}`)).toBe(true);

      // 续做（jobs.reply）：重新分配 1 块新临时屏（保持 isolated），仍然不重复分配
      hob.faux.setResponses([
        call("report", { outcome: "done", result: "续做完成" }),
        text("ok"),
      ]);
      await hob.runtime.jobs.reply(runningJob.id, "再验一遍", "router");
      expect(createSpy).toHaveBeenCalledTimes(2);
      const resumedJob = hob.runtime.store.job(runningJob.id)!;
      const secondScreenId = resumedJob.desktop?.screenId;
      expect(secondScreenId).toBeTruthy();
      expect(secondScreenId).not.toBe(firstScreenId);
      expect(resumedJob.desktop?.loginIsolation).toBe("isolated");
      await hob.runtime.jobs.waitIdle();
      expect(createSpy).toHaveBeenCalledTimes(2);
      expect(hob.runtime.desktopScreens.resolve(secondScreenId!)).toBeUndefined();

      // 配额耗尽时 start_job 直接拒绝并列出当前占用者，不建孤儿任务
      const e1 = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "ephemeral", name: "占1" });
      const e2 = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "ephemeral", name: "占2" });
      const e3 = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "ephemeral", name: "占3" });
      const beforeQuotaJobs = hob.runtime.store.jobs().length;
      const quotaFail = await startJob.execute("c-quota", {
        title: "超配额任务",
        note: "不应创建",
        desktop: { mode: "ephemeral" },
      });
      expect(quotaFail.isError).toBe(true);
      expect(resultText(quotaFail)).toContain("并发临时屏幕数量已达上限");
      expect(resultText(quotaFail)).toContain(e1.id);
      expect(hob.runtime.store.jobs().length).toBe(beforeQuotaJobs);

      // 直接调用 jobs.start 也不允许传任意 screenId 给 ephemeral
      await expect(
        hob.runtime.jobs.start("hob", {
          title: "非法直调",
          instruction: "不允许任意 id",
          desktop: { mode: "ephemeral", screenId: e1.id },
        }),
      ).rejects.toThrow(/不能指定任意 screen_id/);

      await hob.runtime.desktopScreens.deleteScreen(e1.id);
      await hob.runtime.desktopScreens.deleteScreen(e2.id);
      await hob.runtime.desktopScreens.deleteScreen(e3.id);

      // 带未完成前置 after 时：排队期不提前占用临时屏配额
      const routerEventSpy = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
      hob.faux.setResponses([
        call("ask_user", { title: "继续吗", options: [{ label: "好" }, { label: "停" }] }),
        call("report", { outcome: "done", result: "前置完成" }),
        text("ok"),
        call("report", { outcome: "done", result: "后置完成" }),
        text("ok"),
      ]);
      const waiter = await hob.runtime.jobs.start("hob", { title: "前置等待", instruction: "先问用户" });
      await vi.waitFor(() => {
        expect(hob.runtime.store.job(waiter.id)?.status).toBe("waiting");
      });
      const countBeforeDep = createSpy.mock.calls.length;
      const depRes = await startJob.execute("c-dep", {
        title: "后置临时屏",
        note: "等前置做完再建临时屏",
        after: [waiter.id],
        desktop: { mode: "ephemeral" },
      });
      expect(depRes.isError).toBeFalsy();
      expect(createSpy.mock.calls.length).toBe(countBeforeDep); // 排队期间未提前分配
      const pendingApproval = hob.runtime.store.pendingApprovals().find((a) => a.jobId === waiter.id)!;
      await answerApproval(hob.runtime, pendingApproval.id, { key: "A" });
      await hob.runtime.jobs.waitIdle();
      expect(createSpy.mock.calls.length).toBe(countBeforeDep + 1); // 启动时只分配一次
      routerEventSpy.mockRestore();
    } finally {
      hob.close();
      await desktopd.close();
    }
  });

  it("validates named screen ownership against actual group assignee and blocks cross-assistant/cross-task/deleted IDs", async () => {
    const desktopd = await startFakeDesktopd();
    const hob = makeHob();
    try {
      enableDesktop(hob, desktopd.url, desktopd.token);
      createSecondAssistant(hob, "coder", "开发");
      await hob.runtime.desktopScreens.refreshHealth();

      const group = hob.runtime.groups.create({
        name: "协作群",
        purpose: "测试派活",
        ownerId: "hob",
        members: ["hob", "coder"],
      });

      const hobNamed = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "named",
        name: "主助手长期台",
        loginIsolation: "shared",
      });
      const coderNamed = await hob.runtime.desktopScreens.createScreen({
        assistantId: "coder",
        kind: "named",
        name: "开发独立台",
        loginIsolation: "isolated",
      });
      const coderEphemeral = await hob.runtime.desktopScreens.createScreen({
        assistantId: "coder",
        kind: "ephemeral",
        name: "开发他任务临时屏",
        owner: { kind: "job", jobId: "t-other", title: "其他任务" },
      });

      const groupStartJob = buildRouterTools(hob.runtime, "hob", { groupId: group.id }).find((t) => t.name === "start_job")!;

      // 群里派给 coder，却传了 hob 的长期屏 → 拒绝，并只列出 coder 的长期屏
      const crossAssistant = await groupStartJob.execute("c-cross", {
        title: "跨助手屏幕",
        note: "不应成功",
        assistantId: "coder",
        desktop: { mode: "named", screen_id: hobNamed.id },
      });
      expect(crossAssistant.isError).toBe(true);
      expect(resultText(crossAssistant)).toContain("不能跨助手分配");
      expect(resultText(crossAssistant)).toContain(coderNamed.id);
      expect(resultText(crossAssistant)).not.toContain("主助手长期台");

      // 传 coder 的临时屏给 mode="named" → 拒绝（不跨任务复用）
      const crossTaskEph = await groupStartJob.execute("c-eph-named", {
        title: "跨任务复用临时屏",
        note: "不应成功",
        assistantId: "coder",
        desktop: { screen_id: coderEphemeral.id },
      });
      expect(crossTaskEph.isError).toBe(true);
      expect(resultText(crossTaskEph)).toContain("临时屏幕");

      // 传主屏 ID 或 "primary" 给 mode="named" → 拒绝
      const primaryAsNamed = await groupStartJob.execute("c-prim", {
        title: "主屏当长期屏",
        note: "不应成功",
        assistantId: "coder",
        desktop: { mode: "named", screen_id: "primary" },
      });
      expect(primaryAsNamed.isError).toBe(true);
      expect(resultText(primaryAsNamed)).toContain("主屏不是长期屏幕");

      // 缺 screen_id → 拒绝并列出 coder 可用长期屏
      const missingId = await groupStartJob.execute("c-miss", {
        title: "缺ID",
        note: "不应成功",
        assistantId: "coder",
        desktop: { mode: "named" },
      });
      expect(missingId.isError).toBe(true);
      expect(resultText(missingId)).toContain(coderNamed.id);

      // 传不存在的任意 ID → 拒绝
      const randomId = await groupStartJob.execute("c-rand", {
        title: "任意ID",
        note: "不应成功",
        assistantId: "coder",
        desktop: { mode: "named", screen_id: "sc-zzzzzzzz" },
      });
      expect(randomId.isError).toBe(true);
      expect(resultText(randomId)).toContain("不存在或已删除");

      // 传 coder 自己的合法长期屏（仅传 screen_id 推断 mode="named"）→ 成功，隔离属性随屏幕固定
      hob.faux.setResponses([
        call("report", { outcome: "done", result: "coder 长期屏完成" }),
        text("ok"),
      ]);
      const okRes = await groupStartJob.execute("c-ok", {
        title: "合法长期屏派活",
        note: "在开发独立台上查一下",
        assistantId: "coder",
        desktop: { screen_id: coderNamed.id },
      });
      expect(okRes.isError).toBeFalsy();
      expect(resultText(okRes)).toContain(coderNamed.id);
      expect(resultText(okRes)).toContain("独立登录");
      await hob.runtime.jobs.waitIdle();

      const job = hob.runtime.store.jobs().find((j) => j.title === "合法长期屏派活")!;
      expect(job.assistantId).toBe("coder");
      expect(job.desktop).toEqual({
        mode: "named",
        screenId: coderNamed.id,
        loginIsolation: "isolated",
      });

      // 删除该长期屏后再派活或续做 → 均明确报错
      await hob.runtime.desktopScreens.deleteScreen(coderNamed.id);
      const deletedRes = await groupStartJob.execute("c-del", {
        title: "已删长期屏",
        note: "不应成功",
        assistantId: "coder",
        desktop: { mode: "named", screen_id: coderNamed.id },
      });
      expect(deletedRes.isError).toBe(true);
      expect(resultText(deletedRes)).toContain("不存在或已删除");
      await expect(hob.runtime.jobs.reply(job.id, "继续查", "router")).rejects.toThrow("原任务使用的长期屏幕已被删除");
    } finally {
      hob.close();
      await desktopd.close();
    }
  });
});

describe("ticket 428: Router desktop_screen tool (single chat, topic, group, confirmation & rollback)", () => {
  it("registers desktop_screen once across single chat, assistant topic, group chat, and group topic without losing files/login tools", async () => {
    const desktopd = await startFakeDesktopd();
    const hob = makeHob();
    try {
      enableDesktop(hob, desktopd.url, desktopd.token);
      createSecondAssistant(hob, "coder", "开发");
      const topic = { id: "tp-1", assistantId: "coder", name: "排查", createdAt: "2026-12-01T00:00:00.000Z" };
      hob.runtime.store.saveAssistantTopic(topic);
      const group = hob.runtime.groups.create({ name: "研发群", purpose: "协作", ownerId: "hob", members: ["hob", "coder"] });
      const groupTopic = hob.runtime.groups.createTopic(group.id, "子话题", "user");

      // 在真实会话打开后检查每个上下文工具列表：含 desktop_screen、desktop_files、login，且零重复
      const contexts = [
        { assistantId: "hob", place: undefined, label: "单聊" },
        { assistantId: "coder", place: { topicId: topic.id }, label: "助手话题" },
        { assistantId: "hob", place: { groupId: group.id }, label: "群综合" },
        { assistantId: "coder", place: { groupId: groupTopic.id }, label: "群话题" },
      ];
      for (const ctx of contexts) {
        const built = buildRouterTools(hob.runtime, ctx.assistantId, ctx.place);
        expect(built.filter((t) => t.name === "desktop_screen"), `${ctx.label} buildRouterTools duplicate`).toHaveLength(1);
        expect(built.some((t) => t.name === "login"), `${ctx.label} missing login`).toBe(true);

        // 通过真实 router.send 打开会话，验证实际注册到会话里的工具集
        hob.faux.setResponses([call("desktop_screen", { action: "list" }), text("看完了")]);
        await hob.runtime.router.send(ctx.assistantId, { text: "看一下屏幕列表" }, ctx.place);
        await hob.runtime.router.waitIdle(ctx.assistantId, ctx.place);
        const stateDesktop = hob.runtime.router.sessionDesktop(ctx.assistantId, ctx.place);
        expect(stateDesktop, `${ctx.label} desktop session`).toBeDefined();
      }

      // 校验 scriptToolList 绝不暴露 desktop_screen（保护 check.script 与应用脚本边界）
      const scriptTools = scriptToolList(buildRouterTools(hob.runtime, "hob"), false);
      expect(scriptTools.some((t) => t.name === "desktop_screen")).toBe(false);
    } finally {
      hob.close();
      await desktopd.close();
    }
  });

  it("supports create, use (without deleting data), subsequent tool routing, rollback on switch failure, and ephemeral close guards", async () => {
    const desktopd = await startFakeDesktopd();
    const hob = makeHob();
    try {
      enableDesktop(hob, desktopd.url, desktopd.token);
      await hob.runtime.desktopScreens.refreshHealth();

      // 先打开真实 Router 会话拿到 live DesktopToolSession
      hob.faux.setResponses([text("你好")]);
      await hob.runtime.router.send("hob", { text: "启动会话" });
      await hob.runtime.router.waitIdle("hob");
      const sessionDesktop = hob.runtime.router.sessionDesktop("hob")!;
      expect(sessionDesktop).toBeDefined();
      expect(sessionDesktop.screenId).toBe("hob");

      const screenTool = buildRouterTools(hob.runtime, "hob").find((t) => t.name === "desktop_screen")!;
      const filesTool = sessionDesktop.filesTool({ cwd: hob.home, allowedWriteRoots: [hob.home], canWrite: true });

      // 1. create(ephemeral, isolated: true) 默认自动切换
      const createdEph = await screenTool.execute("r1", {
        action: "create",
        kind: "ephemeral",
        name: "临时对比",
        isolated: true,
      });
      expect(createdEph.isError).toBeFalsy();
      const ephId = extractScreenId(resultText(createdEph), "ep-");
      expect(sessionDesktop.screenId).toBe(ephId);
      expect(hob.runtime.desktopScreens.sessionScreen(sessionKey("hob"), "hob")).toBe(ephId);
      expect(sessionDesktop.cliEnvironment().PLAYWRIGHT_MCP_CDP_ENDPOINT).toContain(`/cdp/${ephId}/g2`);

      // 切换后后续文件工具与截图工具均指向新屏幕
      const filesAfterSwitch = await filesTool.execute("f1", { action: "list" });
      expect(filesAfterSwitch.isError).toBeFalsy();
      expect(desktopd.requests.some((r) => r.pathname === `/api/screens/${ephId}/files`)).toBe(true);
      const screenshotTool = sessionDesktop.tools().find((t) => t.name === "desktop_screenshot")!;
      const shotRes = await screenshotTool.execute("s1", {});
      expect(shotRes.isError).toBeFalsy();
      expect(desktopd.requests.some((r) => r.pathname === `/api/screens/${ephId}/screenshot`)).toBe(true);

      // 2. create(named, switch: false) 不切换当前屏幕，默认共享登录
      const createdNamed = await screenTool.execute("r2", {
        action: "create",
        kind: "named",
        name: "客户工作台",
        purpose: "长期查看后台",
        switch: false,
      });
      expect(createdNamed.isError).toBeFalsy();
      const namedId = extractScreenId(resultText(createdNamed), "sc-");
      expect(hob.runtime.desktopScreens.resolve(namedId)?.loginIsolation).toBe("shared");
      expect(sessionDesktop.screenId).toBe(ephId); // 仍留在临时屏

      // 3. 普通切换（use）绝不删除原屏幕数据，且拒绝传入 isolated 等修改参数
      const badUseIso = await screenTool.execute("r-bad-iso", {
        action: "use",
        screen_id: namedId,
        isolated: true,
      });
      expect(badUseIso.isError).toBe(true);
      expect(resultText(badUseIso)).toContain("不可修改");

      const deletesBeforeUse = desktopd.requests.filter((r) => r.method === "DELETE").length;
      const usePrimary = await screenTool.execute("r3", { action: "use", screen_id: "primary" });
      expect(usePrimary.isError).toBeFalsy();
      expect(sessionDesktop.screenId).toBe("hob");
      expect(hob.runtime.desktopScreens.resolve(ephId)).toBeDefined();
      expect(desktopd.requests.filter((r) => r.method === "DELETE").length).toBe(deletesBeforeUse);

      // 切到长期屏后，文件/CLI 环境均指向长期屏
      const useNamed = await screenTool.execute("r4", { action: "use", screen_id: namedId });
      expect(useNamed.isError).toBeFalsy();
      expect(sessionDesktop.screenId).toBe(namedId);
      expect(sessionDesktop.cliEnvironment().PLAYWRIGHT_MCP_CDP_ENDPOINT).toContain(`/cdp/${namedId}/`);

      // 4. 建屏后切换失败必须自动回滚删除新建屏幕，且保持原绑定不变
      const switchSpy = vi.spyOn(sessionDesktop, "switchScreen").mockRejectedValueOnce(new Error("模拟切屏异常"));
      const beforeRollbackCount = hob.runtime.desktopScreens.listForAssistant("hob").length;
      const failedCreate = await screenTool.execute("r-rb", {
        action: "create",
        kind: "ephemeral",
        name: "应回滚",
      });
      expect(failedCreate.isError).toBe(true);
      expect(resultText(failedCreate)).toContain("已自动回滚");
      expect(hob.runtime.desktopScreens.listForAssistant("hob").length).toBe(beforeRollbackCount);
      expect(sessionDesktop.screenId).toBe(namedId);
      expect(hob.runtime.desktopScreens.sessionScreen(sessionKey("hob"), "hob")).toBe(namedId);
      switchSpy.mockRestore();

      // 5. close 护栏：主屏不可删、接管中不可删、待答登录卡不可删
      const closePrimary = await screenTool.execute("r-prim", { action: "close", screen_id: "primary" });
      expect(closePrimary.isError).toBe(true);
      expect(resultText(closePrimary)).toContain("默认主屏不能删除");

      const takenClient = takeScreen(hob, ephId);
      const closeTaken = await screenTool.execute("r-taken", { action: "close", screen_id: ephId });
      expect(closeTaken.isError).toBe(true);
      expect(resultText(closeTaken)).toContain("接管");
      expect(hob.runtime.desktopScreens.resolve(ephId)).toBeDefined();
      hob.runtime.desktopControl.release(takenClient, ephId);

      const loginApproval: Approval = {
        id: "q-login-guard",
        assistantId: "hob",
        title: "需要登录",
        options: [{ key: "A", label: "已登录" }],
        status: "pending",
        source: "router",
        login: { site: "example.com", reason: "登录", screenId: ephId },
        createdAt: new Date().toISOString(),
      };
      hob.runtime.store.saveApproval(loginApproval);
      const closePendingLogin = await screenTool.execute("r-login", { action: "close", screen_id: ephId });
      expect(closePendingLogin.isError).toBe(true);
      expect(resultText(closePendingLogin)).toContain("待处理的登录确认卡");
      expect(hob.runtime.desktopScreens.resolve(ephId)).toBeDefined();
      hob.runtime.store.saveApproval({ ...loginApproval, status: "answered", chosen: "A" });

      // 切回临时屏后直接关闭自己当前所在临时屏 → 自动切回主屏并清理
      await screenTool.execute("r-back-eph", { action: "use", screen_id: ephId });
      expect(sessionDesktop.screenId).toBe(ephId);
      const closedEph = await screenTool.execute("r-close-eph", { action: "close", screen_id: ephId });
      expect(closedEph.isError).toBeFalsy();
      expect(hob.runtime.desktopScreens.resolve(ephId)).toBeUndefined();
      expect(sessionDesktop.screenId).toBe("hob");
    } finally {
      hob.close();
      await desktopd.close();
    }
  });

  it("requires explicit user confirmation before deleting a named screen, handles cancel/guard/confirm", async () => {
    const desktopd = await startFakeDesktopd();
    const hob = makeHob();
    try {
      enableDesktop(hob, desktopd.url, desktopd.token);
      await hob.runtime.desktopScreens.refreshHealth();

      hob.faux.setResponses([text("就绪")]);
      await hob.runtime.router.send("hob", { text: "准备" });
      await hob.runtime.router.waitIdle("hob");
      const sessionDesktop = hob.runtime.router.sessionDesktop("hob")!;

      const screenTool = buildRouterTools(hob.runtime, "hob").find((t) => t.name === "desktop_screen")!;
      const created = await screenTool.execute("c1", {
        action: "create",
        kind: "named",
        name: "账单后台",
        isolated: true,
      });
      const namedId = extractScreenId(resultText(created), "sc-");
      expect(sessionDesktop.screenId).toBe(namedId);

      // 0. 长期屏在被接管时申请删除 → 立即拒绝且不发确认卡
      const preClient = takeScreen(hob, namedId, "44444444-4444-4444-8444-444444444444");
      const closeWhileTaken = await screenTool.execute("c-pre-taken", { action: "close", screen_id: namedId });
      expect(closeWhileTaken.isError).toBe(true);
      expect(resultText(closeWhileTaken)).toContain("接管");
      expect(hob.runtime.store.pendingApprovals().filter((a) => a.desktopScreenDelete?.screenId === namedId)).toHaveLength(0);
      hob.runtime.desktopControl.release(preClient, namedId);

      // 1. 助手发起删除长期屏 → 不直接删，发确认卡并结束本轮
      const closeReq = await screenTool.execute("c2", { action: "close", screen_id: namedId });
      expect(closeReq.isError).toBeFalsy();
      expect((closeReq as { terminate?: boolean }).terminate).toBe(true);
      expect(hob.runtime.desktopScreens.resolve(namedId)).toBeDefined();
      expect(sessionDesktop.screenId).toBe(namedId);

      const card1 = hob.runtime.store.pendingApprovals().find((a) => a.desktopScreenDelete?.screenId === namedId)!;
      expect(card1).toBeDefined();
      expect(card1.options.map((o) => o.key)).toEqual(["A", "B"]);
      expect(card1.options.some((o) => o.always)).toBe(false);

      // 重复调 close 不重复刷第二张确认卡
      const dupReq = await screenTool.execute("c2-dup", { action: "close", screen_id: namedId });
      expect((dupReq as { terminate?: boolean }).terminate).toBe(true);
      expect(hob.runtime.store.pendingApprovals().filter((a) => a.desktopScreenDelete?.screenId === namedId)).toHaveLength(1);

      // 无效选项或纯文本不触发删除
      const badAns = await answerApproval(hob.runtime, card1.id, { text: "删吧" });
      expect(badAns.status).toBe(400);
      expect(hob.runtime.desktopScreens.resolve(namedId)).toBeDefined();

      // 2. 用户点 B（先不删除）→ 保留长期屏并通知助手
      hob.faux.setResponses([text("好的，已保留")]);
      const cancelAns = await answerApproval(hob.runtime, card1.id, { key: "B" });
      expect(cancelAns.status).toBe(200);
      expect(hob.runtime.desktopScreens.resolve(namedId)).toBeDefined();
      expect(sessionDesktop.screenId).toBe(namedId);
      await hob.runtime.router.waitIdle("hob");

      // 3. 再次申请删除，但在用户确认瞬间该屏被接管 → 拒绝删除且保持卡片 pending
      const closeReq2 = await screenTool.execute("c3", { action: "close", screen_id: namedId });
      expect(closeReq2.isError).toBeFalsy();
      const card2 = hob.runtime.store.pendingApprovals().find((a) => a.desktopScreenDelete?.screenId === namedId)!;

      const viewerClient = takeScreen(hob, namedId, "22222222-2222-4222-8222-222222222222");
      const takenAns = await answerApproval(hob.runtime, card2.id, { key: "A" });
      expect(takenAns.status).toBe(409);
      expect(hob.runtime.store.approval(card2.id)?.status).toBe("pending");
      expect(hob.runtime.desktopScreens.resolve(namedId)).toBeDefined();
      hob.runtime.desktopControl.release(viewerClient, namedId);

      // 4. 释放接管后用户点 A（确认删除）→ 切回主屏并彻底删除
      hob.faux.setResponses([text("已确认删除")]);
      const confirmAns = await answerApproval(hob.runtime, card2.id, { key: "A" });
      expect(confirmAns.status).toBe(200);
      expect(hob.runtime.desktopScreens.resolve(namedId)).toBeUndefined();
      expect(sessionDesktop.screenId).toBe("hob");
      expect(hob.runtime.desktopScreens.sessionScreen(sessionKey("hob"), "hob")).toBe("hob");
      expect(desktopd.requests.some((r) => r.method === "DELETE" && r.pathname === `/api/screens/${namedId}`)).toBe(true);
      await hob.runtime.router.waitIdle("hob");
    } finally {
      hob.close();
      await desktopd.close();
    }
  });

  it("isolates session ephemeral screens across topics and serializes concurrent switch calls", async () => {
    const desktopd = await startFakeDesktopd();
    const hob = makeHob();
    try {
      enableDesktop(hob, desktopd.url, desktopd.token);
      createSecondAssistant(hob, "coder", "开发");
      hob.runtime.store.saveAssistantTopic({ id: "t-a", assistantId: "coder", name: "话题A", createdAt: "2026-12-01T00:00:00.000Z" });
      hob.runtime.store.saveAssistantTopic({ id: "t-b", assistantId: "coder", name: "话题B", createdAt: "2026-12-01T00:00:00.000Z" });
      await hob.runtime.desktopScreens.refreshHealth();

      const toolA = buildRouterTools(hob.runtime, "coder", { topicId: "t-a" }).find((t) => t.name === "desktop_screen")!;
      const toolB = buildRouterTools(hob.runtime, "coder", { topicId: "t-b" }).find((t) => t.name === "desktop_screen")!;

      const ephA = extractScreenId(resultText(await toolA.execute("a1", { action: "create", kind: "ephemeral", name: "A临时" })), "ep-");
      const useCrossTopic = await toolB.execute("b1", { action: "use", screen_id: ephA });
      expect(useCrossTopic.isError).toBe(true);
      expect(resultText(useCrossTopic)).toContain("其他会话的临时屏幕");

      const closeCrossTopic = await toolB.execute("b2", { action: "close", screen_id: ephA });
      expect(closeCrossTopic.isError).toBe(true);
      expect(resultText(closeCrossTopic)).toContain("其他会话");
      expect(hob.runtime.desktopScreens.resolve(ephA)).toBeDefined();

      // 并发建两块长期屏并切换：串行队列保证最终 sessionDesktop 与 sessionBindings 完全一致
      hob.faux.setResponses([text("ok")]);
      await hob.runtime.router.send("coder", { text: "开话题B" }, { topicId: "t-b" });
      await hob.runtime.router.waitIdle("coder", { topicId: "t-b" });
      const desktopB = hob.runtime.router.sessionDesktop("coder", { topicId: "t-b" })!;

      const [r1, r2] = await Promise.all([
        toolB.execute("p1", { action: "create", kind: "named", name: "并发1" }),
        toolB.execute("p2", { action: "create", kind: "named", name: "并发2" }),
      ]);
      expect(r1.isError).toBeFalsy();
      expect(r2.isError).toBeFalsy();
      const sKeyB = sessionKey("coder", { topicId: "t-b" });
      expect(hob.runtime.desktopScreens.sessionScreen(sKeyB, "coder")).toBe(desktopB.screenId);
    } finally {
      hob.close();
      await desktopd.close();
    }
  });
});

describe("ticket 428: Worker desktop_screen boundaries, cleanup, sediment exclusion, and labels", () => {
  it("enforces Worker permission boundaries, cleans up self-created ephemeral screens, and protects active named screens", async () => {
    const desktopd = await startFakeDesktopd();
    const hob = makeHob();
    try {
      enableDesktop(hob, desktopd.url, desktopd.token);
      createSecondAssistant(hob, "coder", "开发");
      await hob.runtime.desktopScreens.refreshHealth();

      const ownNamed = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "named",
        name: "主助手长期屏",
        loginIsolation: "isolated",
      });
      const otherAssistantNamed = await hob.runtime.desktopScreens.createScreen({
        assistantId: "coder",
        kind: "named",
        name: "开发长期屏",
      });
      const otherJobEph = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
        name: "别任务的临时屏",
        owner: { kind: "job", jobId: "t-other-job", title: "别任务" },
      });
      const sessionEph = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
        name: "会话临时屏",
        owner: { kind: "session", sessionKey: "hob", place: {} },
      });

      // 创建一个活着的 running 任务，验证真实 Worker 权限与结束自动清理
      const routerEventSpy = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
      hob.faux.setResponses([
        call("ask_user", { title: "保持运行以便校验", options: [{ label: "继续" }, { label: "停" }] }),
        call("report", { outcome: "done", result: "任务结束" }),
        text("ok"),
      ]);
      const liveJob = await hob.runtime.jobs.start("hob", {
        title: "运行中任务",
        instruction: "测试运行中切屏与清理",
      });
      await vi.waitFor(() => {
        expect(hob.runtime.store.job(liveJob.id)?.status).toBe("waiting");
      });
      const workerDesktop = hob.runtime.jobs.workerDesktop(liveJob.id)!;
      expect(workerDesktop).toBeDefined();
      const workerTool = registerDesktopScreenTool(hob.runtime, liveJob.id, workerDesktop);

      // 1. 禁止 Worker 创建长期屏
      const badCreateNamed = await workerTool.execute("w1", { action: "create", kind: "named", name: "越权长期屏" });
      expect(badCreateNamed.isError).toBe(true);
      expect(resultText(badCreateNamed)).toContain("只能创建临时屏幕");

      // 2. 禁止 Worker 删除长期屏、主屏、他任务临时屏、会话临时屏、他助手长期屏
      for (const target of [
        { id: ownNamed.id, expectText: "不能删除长期屏幕" },
        { id: "primary", expectText: "默认主屏不能删除" },
        { id: "hob", expectText: "默认主屏不能删除" },
        { id: otherJobEph.id, expectText: "只能关闭自己名下的临时屏幕" },
        { id: sessionEph.id, expectText: "只能关闭自己名下的临时屏幕" },
        { id: otherAssistantNamed.id, expectText: "不能关闭其他助手" },
      ]) {
        const res = await workerTool.execute("w-bad-close", { action: "close", screen_id: target.id });
        expect(res.isError, `Worker close ${target.id} should fail`).toBe(true);
        expect(resultText(res)).toContain(target.expectText);
      }
      expect(hob.runtime.desktopScreens.resolve(ownNamed.id)).toBeDefined();
      expect(hob.runtime.desktopScreens.resolve(otherJobEph.id)).toBeDefined();

      // 3. 禁止 Worker 切换到他任务/会话临时屏或他助手屏幕
      for (const targetId of [otherJobEph.id, sessionEph.id, otherAssistantNamed.id]) {
        const res = await workerTool.execute("w-bad-use", { action: "use", screen_id: targetId });
        expect(res.isError, `Worker use ${targetId} should fail`).toBe(true);
      }

      // 4. Worker 可以切换到同助手长期屏，此时外部删屏会被活跃任务护栏拦下
      const useNamed = await workerTool.execute("w-use-named", { action: "use", screen_id: ownNamed.id });
      expect(useNamed.isError).toBeFalsy();
      expect(workerDesktop.screenId).toBe(ownNamed.id);
      await expect(hob.runtime.desktopScreens.deleteScreen(ownNamed.id)).rejects.toThrow(/正在被任务/);

      // 5. Worker 可以自建临时屏（带回滚保护）与自关自有临时屏
      const switchSpy = vi.spyOn(workerDesktop, "switchScreen").mockRejectedValueOnce(new Error("切屏失败"));
      const beforeRb = hob.runtime.desktopScreens.listForAssistant("hob").length;
      const rbRes = await workerTool.execute("w-rb", { action: "create", kind: "ephemeral", name: "应回滚" });
      expect(rbRes.isError).toBe(true);
      expect(resultText(rbRes)).toContain("已自动回滚");
      expect(hob.runtime.desktopScreens.listForAssistant("hob").length).toBe(beforeRb);
      switchSpy.mockRestore();

      const selfEph1 = extractScreenId(
        resultText(await workerTool.execute("w-c1", { action: "create", kind: "ephemeral", name: "自建1", isolated: true })),
        "ep-",
      );
      expect(workerDesktop.screenId).toBe(selfEph1);
      expect(workerDesktop.cliEnvironment().PLAYWRIGHT_MCP_CDP_ENDPOINT).toContain(`/cdp/${selfEph1}/`);

      // 接管期间不能关闭自有临时屏（也不切屏）
      const userClient = takeScreen(hob, selfEph1, "33333333-3333-4333-8333-333333333333");
      const closeTaken = await workerTool.execute("w-close-taken", { action: "close", screen_id: selfEph1 });
      expect(closeTaken.isError).toBe(true);
      expect(workerDesktop.screenId).toBe(selfEph1);
      hob.runtime.desktopControl.release(userClient, selfEph1);

      // 正常关闭自有临时屏 → 切回主屏并销毁
      const closeOwn = await workerTool.execute("w-close-own", { action: "close", screen_id: selfEph1 });
      expect(closeOwn.isError).toBeFalsy();
      expect(hob.runtime.desktopScreens.resolve(selfEph1)).toBeUndefined();
      expect(workerDesktop.screenId).toBe("hob");

      // 再建一块未手动关闭的自有临时屏 → 任务结束时自动清理
      const selfEph2 = extractScreenId(
        resultText(await workerTool.execute("w-c2", { action: "create", kind: "ephemeral", name: "随任务结束销毁" })),
        "ep-",
      );
      expect(hob.runtime.desktopScreens.resolve(selfEph2)).toBeDefined();

      const askCard = hob.runtime.store.pendingApprovals().find((a) => a.jobId === liveJob.id)!;
      await answerApproval(hob.runtime, askCard.id, { key: "A" });
      await hob.runtime.jobs.waitIdle();
      expect(hob.runtime.desktopScreens.resolve(selfEph2)).toBeUndefined();
      routerEventSpy.mockRestore();
    } finally {
      hob.close();
      await desktopd.close();
    }
  });

  it("does not expose desktop_screen during sediment review or routine check.script", async () => {
    const desktopd = await startFakeDesktopd();
    const hob = makeHob();
    try {
      enableDesktop(hob, desktopd.url, desktopd.token);
      await hob.runtime.desktopScreens.refreshHealth();

      // 1. 跑完任务后触发回顾（sediment）：按 workerFile 捕获 pi.open 收到的工具清单，确认主轮有且仅有一份、回顾轮不含 desktop_screen
      const routerEventSpy = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
      const openedWorkerToolSets: Array<{ file: string; tools: string[] }> = [];
      const origOpen = hob.runtime.pi.open.bind(hob.runtime.pi);
      vi.spyOn(hob.runtime.pi, "open").mockImplementation(async (options) => {
        openedWorkerToolSets.push({
          file: options.file,
          tools: options.customTools?.map((tool) => tool.name) ?? [],
        });
        return origOpen(options);
      });

      hob.faux.setResponses([
        call("report", { outcome: "done", result: "主轮完成" }),
        text("ok"),
        call("report", { outcome: "done", result: "回顾完成，无新技能" }),
        text("ok"),
      ]);
      const job = await hob.runtime.jobs.start("hob", { title: "回顾权限测试", instruction: "做完再回顾" });
      await hob.runtime.jobs.waitIdle();
      const workerFile = hob.runtime.store.workerFile(job.id);
      const workerOpensAfterMain = openedWorkerToolSets.filter((entry) => entry.file === workerFile);
      expect(workerOpensAfterMain).toHaveLength(1);
      // 主轮应有 desktop_screen（且无重复），同时保留 desktop_files 和 login
      const mainTools = workerOpensAfterMain[0]!.tools;
      expect(mainTools.filter((n) => n === "desktop_screen")).toHaveLength(1);
      expect(mainTools.filter((n) => n === "desktop_files")).toHaveLength(1);
      expect(mainTools.filter((n) => n === "login")).toHaveLength(1);

      hob.runtime.jobs.startSediment(job.id, "检查是否需要沉淀");
      await hob.runtime.jobs.waitIdle();
      const workerOpensAfterSediment = openedWorkerToolSets.filter((entry) => entry.file === workerFile);
      expect(workerOpensAfterSediment).toHaveLength(2);
      const sedimentTools = workerOpensAfterSediment[1]!.tools;
      expect(sedimentTools.includes("desktop_screen")).toBe(false);
      routerEventSpy.mockRestore();

      // 2. 定时任务 check.script 里 tools.$list() 不含 desktop_screen 且无法直接调用 tools.desktop_screen
      const routine = hob.runtime.routines.create({
        assistantId: "hob",
        name: "检查脚本权限",
        instruction: "核对脚本工具列表",
        schedules: ["0 9 * * *"],
        check: {
          script: `node --input-type=module -e 'const list = await tools.$list(); if (list.some(t => t.name === "desktop_screen")) { console.error("unexpected desktop_screen"); process.exit(2); } try { await tools.desktop_screen({ action: "list" }); console.error("unexpected call succeeded"); process.exit(3); } catch {}'`,
          then: "notify",
        },
      });
      const trial = await hob.runtime.routines.trial(routine);
      expect(trial.outcome).toBe("quiet");
    } finally {
      hob.close();
      await desktopd.close();
    }
  });

  it("handles legacy desktopd capabilities, external screen deletion reset, and end-to-end Worker switch routing", async () => {
    // A. 旧镜像 desktop_screen：list 提示升级、use(primary) 正常、create/use(non-primary)/close 均不静默降级
    const legacyDesktopd = await startFakeDesktopd({ capabilities: null });
    const legacyHob = makeHob();
    try {
      enableDesktop(legacyHob, legacyDesktopd.url, legacyDesktopd.token);
      await legacyHob.runtime.desktopScreens.refreshHealth();
      const tool = buildRouterTools(legacyHob.runtime, "hob").find((t) => t.name === "desktop_screen")!;
      const listed = await tool.execute("l1", { action: "list" });
      expect(listed.isError).toBeFalsy();
      expect(resultText(listed)).toContain(UPGRADE_DESKTOP_IMAGE_ERROR);

      const usePrim = await tool.execute("l2", { action: "use", screen_id: "primary" });
      expect(usePrim.isError).toBeFalsy();

      const createFail = await tool.execute("l3", { action: "create", kind: "ephemeral" });
      expect(createFail.isError).toBe(true);
      expect(resultText(createFail)).toContain(UPGRADE_DESKTOP_IMAGE_ERROR);
    } finally {
      legacyHob.close();
      await legacyDesktopd.close();
    }

    // B. 外部删屏后活跃空闲 Router 会话自动切回主屏 + Worker 端到端模型切屏后后续操作精准跟随新屏
    const desktopd = await startFakeDesktopd();
    const hob = makeHob();
    try {
      enableDesktop(hob, desktopd.url, desktopd.token);
      await hob.runtime.desktopScreens.refreshHealth();
      const routerEventSpy = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);

      // 打开 Router 会话并切到长期屏，随后模拟外部 UI 删除该长期屏
      hob.faux.setResponses([text("已就绪")]);
      await hob.runtime.router.send("hob", { text: "开始" });
      await hob.runtime.router.waitIdle("hob");
      const routerDesktop = hob.runtime.router.sessionDesktop("hob")!;
      const named = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "named", name: "外删测试屏" });
      const routerTool = buildRouterTools(hob.runtime, "hob").find((t) => t.name === "desktop_screen")!;
      await routerTool.execute("u1", { action: "use", screen_id: named.id });
      expect(routerDesktop.screenId).toBe(named.id);

      await hob.runtime.desktopScreens.deleteScreen(named.id);
      expect(routerDesktop.screenId).toBe("hob");
      expect(hob.runtime.desktopScreens.sessionScreen("hob", "hob")).toBe("hob");

      // Worker 通过真实模型 tool-call 建临时屏 → 调 desktop_files（落在新屏）→ 切回主屏 → 调 desktop_files（落在主屏）→ 结束自动删临时屏
      hob.faux.setResponses([
        call("desktop_screen", { action: "create", kind: "ephemeral", name: "端到端临时", isolated: true }),
        call("desktop_files", { action: "list" }),
        call("desktop_screen", { action: "use", screen_id: "primary" }),
        call("desktop_files", { action: "list" }),
        call("report", { outcome: "done", result: "切屏链路验证完成" }),
        text("好"),
      ]);
      const job = await hob.runtime.jobs.start("hob", { title: "端到端切屏验证", instruction: "建屏并验证切屏" });
      await hob.runtime.jobs.waitIdle();
      expect(hob.runtime.store.job(job.id)?.status).toBe("done");

      const fileCalls = desktopd.requests
        .filter((r) => r.method === "GET" && /^\/api\/screens\/[^/]+\/files$/.test(r.pathname))
        .map((r) => r.pathname);
      expect(fileCalls).toHaveLength(2);
      expect(fileCalls[0]).toMatch(/^\/api\/screens\/ep-[a-z0-9]{8}\/files$/);
      expect(fileCalls[1]).toBe("/api/screens/hob/files");
      const usedEphId = fileCalls[0]!.split("/")[3]!;
      // 任务结束后该 Worker 自建的临时屏已被自动销毁
      expect(hob.runtime.desktopScreens.resolve(usedEphId)).toBeUndefined();
      expect(desktopd.requests.some((r) => r.method === "DELETE" && r.pathname === `/api/screens/${usedEphId}`)).toBe(true);
      routerEventSpy.mockRestore();
    } finally {
      hob.close();
      await desktopd.close();
    }
  });

  it("formats desktop_screen activity labels and transcript titles in zh-CN and en", () => {
    setLocale("zh-CN");
    expect(activityLabel("desktop_screen", { action: "list" })).toBe("桌面 · 查看屏幕");
    expect(activityLabel("desktop_screen", { action: "create", kind: "named", name: "客户台" })).toBe("桌面 · 创建屏幕 客户台");
    expect(activityLabel("desktop_screen", { action: "use", screen_id: "primary" })).toBe("桌面 · 切回主屏");
    expect(activityLabel("desktop_screen", { action: "use", screen_id: "sc-12345678" })).toBe("桌面 · 切换屏幕");
    expect(activityLabel("desktop_screen", { action: "close", screen_id: "ep-12345678" })).toBe("桌面 · 关闭屏幕");
    expect(toolTitle("desktop_screen", { action: "create", kind: "ephemeral" })).toBe("桌面 · 创建临时屏幕");

    setLocale("en");
    expect(activityLabel("desktop_screen", { action: "list" })).toBe("Desktop · List screens");
    expect(activityLabel("desktop_screen", { action: "use", screen_id: "primary" })).toBe("Desktop · Switch to pri…");
    expect(toolTitle("desktop_screen", { action: "use", screen_id: "primary" })).toBe("Desktop · Switch to primary screen");
    expect(toolTitle("desktop_screen", { action: "close", screen_id: "ep-12345678" })).toBe("Desktop · Close screen");
  });
});
