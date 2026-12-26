// 测试用假 ACP 适配器：基于 @agentclientprotocol/sdk 的 AgentApp，按环境变量 FAKE_AGENT_MODE 模拟各种场景。
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { AgentApp, ndJsonStream, RequestError } from "@agentclientprotocol/sdk";

const mode = process.env.FAKE_AGENT_MODE ?? "basic";
const stateFile = process.env.FAKE_AGENT_STATE ?? "";
const agentKind = process.env.CODEX_PATH ? "codex" : "claude";
const noFull = process.env.FAKE_AGENT_NO_FULL === "1";

function availableModesFor() {
  if (mode === "no_modes") return [];
  if (agentKind === "codex") {
    return [
      { id: "read-only", name: "Read Only" },
      { id: "auto", name: "Auto" },
      ...(noFull ? [] : [{ id: "agent-full-access", name: "Full Access" }]),
    ];
  }
  return [
    { id: "default", name: "Default" },
    { id: "acceptEdits", name: "Accept Edits" },
    { id: "plan", name: "Plan" },
    ...(noFull ? [] : [{ id: "bypassPermissions", name: "Bypass Permissions" }]),
  ];
}

function defaultModeIdFor() {
  return agentKind === "codex" ? "read-only" : "default";
}

function logEvent(entry) {
  if (!stateFile) return;
  appendFileSync(`${stateFile}.events.jsonl`, `${JSON.stringify(entry)}\n`);
}

function readSessions() {
  if (!stateFile || !existsSync(stateFile)) return {};
  try {
    return JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    return {};
  }
}

function saveSessions(sessions) {
  if (!stateFile) return;
  writeFileSync(stateFile, JSON.stringify(sessions));
}

/** mode 是 options 时照规范给会话选项：权限、模型（分两组）、思考强度；换成 small 以后没有 max 这一档 */
const picked = { mode: defaultModeIdFor(), model: "default", effort: "medium" };
function configOptions() {
  if (mode !== "options") return undefined;
  const select = (id, category, options) => ({ id, name: id, category, type: "select", currentValue: picked[id], options });
  return [
    select("mode", "mode", availableModesFor().map(({ id, name }) => ({ value: id, name }))),
    select("model", "model", [
      { group: "main", name: "Main", options: [{ value: "default", name: "Default" }, { value: "big-5", name: "Big 5" }] },
      { group: "more", name: "More", options: [{ value: "small-5", name: "Small 5" }, { value: "small-4", name: "Small 4" }] },
    ]),
    select("effort", "thought_level", ["low", "medium", "high", ...(picked.model.startsWith("small") ? [] : ["max"])].map((value) => ({ value, name: value }))),
  ];
}

let activeCancel = null;

const app = new AgentApp({ name: "fake-agent" });

app.onRequest("initialize", ({ params }) => {
  logEvent({ type: "initialize", clientInfo: params.clientInfo, clientCapabilities: params.clientCapabilities });
  return {
    protocolVersion: 1,
    agentCapabilities: {
      sessionCapabilities: {
        resume: {},
      },
    },
    agentInfo: { name: "fake-agent", title: "Fake Agent", version: "1.0.0" },
  };
});

app.onRequest("session/new", ({ params }) => {
  if (mode === "auth_required_new") {
    throw new RequestError(-32000, "auth_required");
  }
  const sessions = readSessions();
  const sessionId = `sess-${Object.keys(sessions).length + 1}`;
  const currentModeId = defaultModeIdFor();
  sessions[sessionId] = { cwd: params.cwd, prompts: [], modeId: currentModeId };
  saveSessions(sessions);
  logEvent({ type: "session/new", sessionId, cwd: params.cwd, envExec: process.env.CLAUDE_CODE_EXECUTABLE ?? process.env.CODEX_PATH, agentKind });
  return {
    sessionId,
    modes: {
      currentModeId,
      availableModes: availableModesFor(),
    },
    ...(configOptions() ? { configOptions: configOptions() } : {}),
  };
});

app.onRequest("session/resume", ({ params }) => {
  logEvent({ type: "session/resume", sessionId: params.sessionId, cwd: params.cwd, agentKind });
  if (mode === "resume_missing") {
    throw new RequestError(-32002, "Session not found");
  }
  const sessions = readSessions();
  if (!sessions[params.sessionId]) {
    throw new RequestError(-32002, "Session not found");
  }
  const currentModeId = sessions[params.sessionId].modeId ?? defaultModeIdFor();
  return {
    modes: {
      currentModeId,
      availableModes: availableModesFor(),
    },
    ...(configOptions() ? { configOptions: configOptions() } : {}),
  };
});

app.onRequest("session/set_mode", ({ params }) => {
  const available = availableModesFor();
  if (!available.some((item) => item.id === params.modeId)) {
    throw new RequestError(-32602, `Unsupported mode: ${params.modeId}`);
  }
  const sessions = readSessions();
  if (sessions[params.sessionId]) {
    sessions[params.sessionId].modeId = params.modeId;
    saveSessions(sessions);
  }
  logEvent({ type: "session/set_mode", sessionId: params.sessionId, modeId: params.modeId, agentKind });
  return {};
});

app.onRequest("session/set_config_option", ({ params }) => {
  picked[params.configId] = params.value;
  logEvent({ type: "session/set_config_option", configId: params.configId, value: params.value });
  return { configOptions: configOptions() };
});

app.onNotification("session/cancel", ({ params }) => {
  logEvent({ type: "session/cancel", sessionId: params.sessionId });
  activeCancel?.();
});

app.onRequest("session/prompt", async ({ params, client }) => {
  const sessionId = params.sessionId;
  const promptText = (params.prompt ?? [])
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n");

  const sessions = readSessions();
  const sess = sessions[sessionId] ?? { cwd: "", prompts: [] };
  sess.prompts.push(promptText);
  sessions[sessionId] = sess;
  saveSessions(sessions);
  logEvent({ type: "session/prompt", sessionId, text: promptText, turn: sess.prompts.length });

  const sendUpdate = (update) => client.notify("session/update", { sessionId, update });

  if (mode === "auth_required") {
    throw new RequestError(-32000, "auth_required");
  }

  if (mode === "crash") {
    process.stderr.write("fatal: token=sk-secret-1234567890abcdef crashed badly\n");
    process.exit(2);
  }

  if (mode === "silent") {
    return { stopReason: "end_turn" };
  }

  if (mode === "refusal") {
    return { stopReason: "refusal" };
  }

  if (mode === "permission") {
    if (sess.prompts.length === 1) {
      await sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "准备运行测试命令。" },
      });
      // 先发空的 pending tool_call，验证等要批准时才发 tool_execution_start
      await sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "perm-1",
        title: "运行测试",
        kind: "execute",
        status: "pending",
        rawInput: {},
      });
      const perm = await client.request("session/request_permission", {
        sessionId,
        toolCall: {
          toolCallId: "perm-1",
          title: "运行测试",
          kind: "execute",
          status: "pending",
          rawInput: { command: "npm test" },
        },
        options: [
          { optionId: "opt-allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "opt-allow-always", name: "Allow always", kind: "allow_always" },
          { optionId: "opt-reject-once", name: "Reject", kind: "reject_once" },
        ],
      });
      logEvent({ type: "permission_result", outcome: perm.outcome });
      const chosen = perm.outcome?.outcome === "selected" ? perm.outcome.optionId : "cancelled";
      await sendUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "perm-1",
        status: chosen.startsWith("opt-allow") ? "completed" : "failed",
        content: [{ type: "content", content: { type: "text", text: `permission=${chosen}` } }],
      });
      await sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `第一轮结束（${chosen}）。` },
      });
      return { stopReason: "end_turn" };
    }
    await sendUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `收到补充：${promptText}` },
    });
    return { stopReason: "end_turn" };
  }

  if (mode === "cancel_wait") {
    await sendUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "wait-perm-1",
      title: "部署命令",
      kind: "execute",
      status: "pending",
      rawInput: { command: "deploy.sh" },
    });
    const cancelled = new Promise((resolve) => {
      activeCancel = () => resolve("cancelled");
    });
    const permPromise = client.request("session/request_permission", {
      sessionId,
      toolCall: {
        toolCallId: "wait-perm-1",
        title: "部署命令",
        kind: "execute",
        status: "pending",
        rawInput: { command: "deploy.sh" },
      },
      options: [
        { optionId: "allow-1", name: "Allow", kind: "allow_once" },
        { optionId: "reject-1", name: "Reject", kind: "reject_once" },
      ],
    });
    const winner = await Promise.race([
      cancelled,
      permPromise.then((res) => {
        logEvent({ type: "cancel_perm_outcome", outcome: res.outcome });
        return res.outcome?.outcome ?? "done";
      }),
    ]);
    // 等一下让 session/cancel 通知也记下来
    await new Promise((r) => setTimeout(r, 50));
    logEvent({ type: "cancel_finished", winner });
    return { stopReason: "cancelled" };
  }

  if (mode === "resume_ok" || mode === "resume_missing") {
    await sendUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `回声(${sessionId}): ${promptText}` },
    });
    return { stopReason: "end_turn" };
  }

  // 默认 basic 场景：思考 + 第一句话 + 读、改、写新文件、跑命令 + usage_update + 最后一句话
  await sendUpdate({
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "先检查源码再修改。" },
  });
  await sendUpdate({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "我先看看项目里的文件。" },
  });

  // 1. read（先发空 rawInput 的 pending，再发带路径的 update）
  await sendUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "tc-read",
    title: "Read app.ts",
    kind: "read",
    status: "pending",
    rawInput: {},
  });
  await sendUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "tc-read",
    status: "in_progress",
    locations: [{ path: `${sess.cwd}/src/app.ts` }],
    rawInput: { path: `${sess.cwd}/src/app.ts` },
  });
  await sendUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "tc-read",
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "```\nexport const n = 1;\n```" } }],
  });

  // 2. edit（带 diff）
  await sendUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "tc-edit",
    title: "Edit app.ts",
    kind: "edit",
    status: "in_progress",
    locations: [{ path: `${sess.cwd}/src/app.ts` }],
    content: [{ type: "diff", path: `${sess.cwd}/src/app.ts`, oldText: "export const n = 1;", newText: "export const n = 2;" }],
  });
  await sendUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "tc-edit",
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "updated" } }],
  });

  // 3. write（edit with empty oldText → write）
  await sendUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "tc-write",
    title: "Create note.txt",
    kind: "edit",
    status: "in_progress",
    content: [{ type: "diff", path: `${sess.cwd}/note.txt`, oldText: "", newText: "hello" }],
  });
  await sendUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "tc-write",
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "created" } }],
  });

  // 4. execute → bash
  await sendUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "tc-exec",
    title: "npm test",
    kind: "execute",
    status: "in_progress",
    rawInput: { command: "/bin/bash -lc 'npm test'" },
    content: [{ type: "content", content: { type: "text", text: "Run the tests" } }],
  });
  for (const data of ["all tests ", "passed"]) {
    await sendUpdate({ sessionUpdate: "tool_call_update", toolCallId: "tc-exec", _meta: { terminal_output: { terminal_id: "tc-exec", data } } });
  }
  await sendUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "tc-exec",
    status: "completed",
    _meta: { terminal_exit: { terminal_id: "tc-exec", exit_code: 0, signal: null } },
  });

  await sendUpdate({
    sessionUpdate: "usage_update",
    used: 40000,
    size: 200000,
    cost: { amount: 0.12, currency: "USD" },
  });

  await sendUpdate({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: `已经把 [src/app.ts](${sess.cwd}/src/app.ts) 改好，新建了 note.txt，测试全部通过。` },
  });

  return { stopReason: "end_turn" };
});

const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
const connection = app.connect(stream);
await connection.closed;
