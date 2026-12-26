// 测试用假 pi（RPC 模式）：严格按 \n 切行收发 JSONL，按环境变量 FAKE_PI_MODE 模拟各类场景。
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";

const mode = process.env.FAKE_PI_MODE ?? "basic";
const stateFile = process.env.FAKE_PI_STATE ?? "";
const noModels = process.env.FAKE_PI_NO_MODELS === "1";
const noExt = process.env.FAKE_PI_NO_EXT === "1";
const hasNoApprove = process.argv.includes("--no-approve");
const hasExtension = process.argv.includes("--extension");

function logEvent(entry) {
  if (!stateFile) return;
  appendFileSync(`${stateFile}.events.jsonl`, `${JSON.stringify(entry)}\n`);
}

function readState() {
  if (!stateFile || !existsSync(stateFile)) return { sessions: {} };
  try {
    return JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    return { sessions: {} };
  }
}

function saveState(state) {
  if (!stateFile) return;
  writeFileSync(stateFile, JSON.stringify(state));
}

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

logEvent({ type: "spawn", argv: process.argv.slice(2), mode });

if (mode === "trust_retry" && !hasNoApprove) {
  process.stderr.write("untrusted project config\n");
  process.exit(1);
}

const initialState = readState();
const sessionNum = Object.keys(initialState.sessions).length + 1;
let sessionId = `pi-sess-${sessionNum}`;
let sessionFile = `/tmp/fake-pi/${sessionId}.jsonl`;
initialState.sessions[sessionFile] = { sessionId, prompts: [] };
saveState(initialState);

const availableModels = noModels
  ? []
  : [
      { id: "coder-pro", name: "Coder Pro", provider: "acme", api: "openai-completions", contextWindow: 100000, reasoning: true },
      { id: "org/coder-mini", name: "Coder Mini", provider: "openrouter", api: "openai-completions", contextWindow: 64000, reasoning: false },
    ];

let currentModel = availableModels[0];
let thinkingLevel = "medium";
let isStreaming = false;
let pendingUi = new Map();
let activeAbort = null;
let activeSteer = null;

function askUi(req) {
  return new Promise((resolve) => {
    pendingUi.set(req.id, resolve);
    send({ type: "extension_ui_request", ...req });
  });
}

function ok(id, command, data) {
  send(data === undefined ? { id, type: "response", command, success: true } : { id, type: "response", command, success: true, data });
}

function fail(id, command, error) {
  send({ id, type: "response", command, success: false, error });
}

async function runPrompt(message) {
  isStreaming = true;
  const st = readState();
  const sess = st.sessions[sessionFile] ?? { sessionId, prompts: [] };
  sess.prompts.push(message);
  st.sessions[sessionFile] = sess;
  saveState(st);
  logEvent({ type: "prompt", sessionFile, message });

  if (mode === "crash") {
    send({ type: "agent_start" });
    send({
      type: "tool_execution_start",
      toolCallId: "tc-crash",
      toolName: "bash",
      args: { command: "run-broken" },
    });
    process.stderr.write("fatal: token=sk-secret-1234567890abcdef crashed badly\n");
    process.exit(2);
  }

  if (mode === "approve") {
    send({ type: "agent_start" });
    send({ type: "turn_start" });
    const userMsg = { role: "user", content: message, timestamp: Date.now() };
    send({ type: "message_start", message: userMsg });
    send({ type: "message_end", message: userMsg });

    // 1. bash -> allow once
    const r1 = await askUi({
      id: "ui-1",
      method: "confirm",
      title: "hob-approve",
      message: JSON.stringify({ toolName: "bash", input: { command: "npm test" } }),
    });
    logEvent({ type: "ui_res", id: "ui-1", res: r1 });

    // 2. edit -> allow always
    const r2 = await askUi({
      id: "ui-2",
      method: "confirm",
      title: "hob-approve",
      message: JSON.stringify({
        toolName: "edit",
        input: { path: "/proj/src/a.ts", edits: [{ oldText: "const a = 1;", newText: "const a = 2;" }] },
      }),
    });
    logEvent({ type: "ui_res", id: "ui-2", res: r2 });

    // 3. second edit -> should be auto-approved without card
    const r3 = await askUi({
      id: "ui-3",
      method: "confirm",
      title: "hob-approve",
      message: JSON.stringify({
        toolName: "edit",
        input: { path: "/proj/src/b.ts", edits: [{ oldText: "x", newText: "y" }] },
      }),
    });
    logEvent({ type: "ui_res", id: "ui-3", res: r3 });

    // 4. write -> reject
    const r4 = await askUi({
      id: "ui-4",
      method: "confirm",
      title: "hob-approve",
      message: JSON.stringify({
        toolName: "write",
        input: { path: "/proj/note.txt", content: "hello\nworld\n" },
      }),
    });
    logEvent({ type: "ui_res", id: "ui-4", res: r4 });

    // 5. other extension confirm, select (5 options), input, editor, notify, setStatus
    send({ type: "extension_ui_request", id: "ui-notify", method: "notify", message: "hello", notifyType: "info" });
    send({ type: "extension_ui_request", id: "ui-status", method: "setStatus", statusKey: "k", statusText: "running" });
    const r5 = await askUi({ id: "ui-5", method: "confirm", title: "Clear cache?", message: "Will remove temp files." });
    logEvent({ type: "ui_res", id: "ui-5", res: r5 });
    const r6 = await askUi({
      id: "ui-6",
      method: "select",
      title: "Pick target",
      options: ["dev", "staging", "prod", "canary", "ignored-5th"],
    });
    logEvent({ type: "ui_res", id: "ui-6", res: r6 });
    const r7 = await askUi({ id: "ui-7", method: "input", title: "Token" });
    logEvent({ type: "ui_res", id: "ui-7", res: r7 });
    const r8 = await askUi({ id: "ui-8", method: "editor", title: "Edit notes", prefill: "abc" });
    logEvent({ type: "ui_res", id: "ui-8", res: r8 });

    const finalMsg = {
      role: "assistant",
      content: [{ type: "text", text: "approval sequence done" }],
      api: "openai-completions",
      provider: currentModel?.provider ?? "acme",
      model: currentModel?.id ?? "coder-pro",
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: Date.now(),
    };
    send({ type: "message_start", message: finalMsg });
    send({ type: "message_end", message: finalMsg });
    send({ type: "turn_end", message: finalMsg, toolResults: [] });
    send({ type: "agent_end", messages: [finalMsg] });
    isStreaming = false;
    send({ type: "agent_settled", aborted: false });
    return;
  }

  if (mode === "abort_wait") {
    send({ type: "agent_start" });
    const aborted = new Promise((resolve) => { activeAbort = resolve; });
    const uiRes = await Promise.race([
      askUi({
        id: "ui-abort",
        method: "confirm",
        title: "hob-approve",
        message: JSON.stringify({ toolName: "bash", input: { command: "deploy.sh" } }),
      }),
      aborted.then(() => ({ aborted: true })),
    ]);
    logEvent({ type: "abort_ui_res", uiRes });
    await aborted;
    isStreaming = false;
    send({ type: "agent_settled", aborted: true });
    return;
  }

  if (mode === "steer") {
    send({ type: "agent_start" });
    const user1 = { role: "user", content: message, timestamp: Date.now() };
    send({ type: "message_start", message: user1 });
    send({ type: "message_end", message: user1 });
    const steered = await new Promise((resolve) => { activeSteer = resolve; });
    const user2 = { role: "user", content: steered, timestamp: Date.now() + 1 };
    send({ type: "message_start", message: user2 });
    send({ type: "message_end", message: user2 });
    const reply = {
      role: "assistant",
      content: [{ type: "text", text: `got steer: ${steered}` }],
      api: "openai-completions",
      provider: "acme",
      model: "coder-pro",
      usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: Date.now() + 2,
    };
    send({ type: "message_start", message: reply });
    send({ type: "message_end", message: reply });
    send({ type: "turn_end", message: reply, toolResults: [] });
    isStreaming = false;
    send({ type: "agent_settled", aborted: false });
    return;
  }

  // basic / resume / trust_retry
  send({ type: "agent_start" });
  send({ type: "turn_start" });
  const userMsg = { role: "user", content: message, timestamp: Date.now() };
  send({ type: "message_start", message: userMsg });
  send({ type: "message_end", message: userMsg });

  // 扩展自定义消息：不写也不转
  const customMsg = { role: "custom", customType: "ext.note", content: "internal note", display: true, timestamp: Date.now() };
  send({ type: "message_start", message: customMsg });
  send({ type: "message_end", message: customMsg });

  const usage = {
    input: 100,
    output: 50,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 150,
    cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
  };

  // 中间失败一次再自动重试成功
  const retryErrMsg = {
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider: currentModel?.provider ?? "acme",
    model: currentModel?.id ?? "coder-pro",
    usage,
    stopReason: "error",
    errorMessage: "529 overloaded",
    timestamp: Date.now(),
  };
  send({ type: "message_start", message: retryErrMsg });
  send({ type: "message_end", message: retryErrMsg });
  // 重试时 pi 会再发一次 agent_start，对外应该只发一次
  send({ type: "agent_start" });

  // 流式 message_update（不应转出）
  send({
    type: "message_update",
    usage,
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "streaming..." },
  });

  const toolCallMsg = {
    role: "assistant",
    content: [
      { type: "text", text: "准备执行命令和修改文件。" },
      { type: "toolCall", id: "tc-bash", name: "bash", arguments: { command: "echo ok" } },
      { type: "toolCall", id: "tc-edit", name: "edit", arguments: { path: "src/app.ts", edits: [{ oldText: "n = 1", newText: "n = 2" }] } },
    ],
    api: "openai-completions",
    provider: currentModel?.provider ?? "acme",
    model: currentModel?.id ?? "coder-pro",
    usage,
    stopReason: "toolUse",
    timestamp: Date.now(),
  };
  send({ type: "message_start", message: toolCallMsg });
  send({ type: "message_end", message: toolCallMsg });

  // bash tool
  send({ type: "tool_execution_start", toolCallId: "tc-bash", toolName: "bash", args: { command: "echo ok" } });
  send({
    type: "tool_execution_update",
    toolCallId: "tc-bash",
    toolName: "bash",
    args: { command: "echo ok" },
    partialResult: { content: [{ type: "text", text: "ok" }], details: { raw: 1 } },
  });
  send({
    type: "tool_execution_end",
    toolCallId: "tc-bash",
    toolName: "bash",
    result: { content: [{ type: "text", text: "ok\n" }], details: { raw: 2 } },
    isError: false,
    durationMs: 42,
  });
  const bashResult = {
    role: "toolResult",
    toolCallId: "tc-bash",
    toolName: "bash",
    content: [{ type: "text", text: "ok\n" }],
    details: { raw: 2 },
    usage,
    isError: false,
    timestamp: Date.now(),
  };
  send({ type: "message_start", message: bashResult });
  send({ type: "message_end", message: bashResult });

  // edit tool
  send({
    type: "tool_execution_start",
    toolCallId: "tc-edit",
    toolName: "edit",
    args: { path: "src/app.ts", edits: [{ oldText: "n = 1", newText: "n = 2" }] },
  });
  send({
    type: "tool_execution_end",
    toolCallId: "tc-edit",
    toolName: "edit",
    result: { content: [{ type: "text", text: "edited" }], details: { diff: "..." } },
    isError: false,
    durationMs: 12,
  });
  const editResult = {
    role: "toolResult",
    toolCallId: "tc-edit",
    toolName: "edit",
    content: [{ type: "text", text: "edited" }],
    details: { diff: "..." },
    isError: false,
    timestamp: Date.now(),
  };
  send({ type: "message_start", message: editResult });
  send({ type: "message_end", message: editResult });
  send({ type: "turn_end", message: toolCallMsg, toolResults: [bashResult, editResult] });

  // 最终回复：包含 U+2028 和指向远端电脑文件的链接
  const finalMsg = {
    role: "assistant",
    content: [{ type: "text", text: `完成(${sessionId})\u2028已改好 [src/app.ts](file:///tmp/proj/src/app.ts)：${message}` }],
    api: "openai-completions",
    provider: currentModel?.provider ?? "acme",
    model: currentModel?.id ?? "coder-pro",
    usage,
    stopReason: "stop",
    timestamp: Date.now(),
  };
  send({ type: "message_start", message: finalMsg });
  send({ type: "message_end", message: finalMsg });
  send({ type: "turn_end", message: finalMsg, toolResults: [] });
  send({ type: "agent_end", messages: [finalMsg] });
  isStreaming = false;
  send({ type: "agent_settled", aborted: false });
}

async function handleLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  const cmd = JSON.parse(trimmed);

  if (cmd.type === "extension_ui_response") {
    const resolver = pendingUi.get(cmd.id);
    if (resolver) {
      pendingUi.delete(cmd.id);
      resolver(cmd);
    }
    return;
  }

  const id = cmd.id;
  switch (cmd.type) {
    case "get_state":
      ok(id, "get_state", {
        model: currentModel,
        thinkingLevel,
        isStreaming,
        isCompacting: false,
        steeringMode: "one-at-a-time",
        followUpMode: "one-at-a-time",
        sessionFile,
        sessionId,
        autoCompactionEnabled: true,
        messageCount: 0,
        pendingMessageCount: 0,
      });
      return;
    case "get_commands":
      ok(id, "get_commands", {
        commands: hasExtension && !noExt
          ? [{ name: "hob-approve", source: "extension" }]
          : [],
      });
      return;
    case "get_available_models":
      ok(id, "get_available_models", { models: availableModels });
      return;
    case "set_model": {
      const found = availableModels.find((m) => m.provider === cmd.provider && m.id === cmd.modelId);
      if (!found) {
        fail(id, "set_model", `Model not found: ${cmd.provider}/${cmd.modelId}`);
        return;
      }
      currentModel = found;
      logEvent({ type: "set_model", provider: cmd.provider, modelId: cmd.modelId });
      ok(id, "set_model", found);
      return;
    }
    case "get_available_thinking_levels":
      ok(id, "get_available_thinking_levels", { levels: currentModel?.reasoning ? ["off", "low", "medium", "high"] : ["off"] });
      return;
    case "set_thinking_level":
      thinkingLevel = cmd.level;
      logEvent({ type: "set_thinking_level", level: cmd.level });
      ok(id, "set_thinking_level");
      return;
    case "switch_session": {
      logEvent({ type: "switch_session", sessionPath: cmd.sessionPath });
      if (mode === "resume_cancel") {
        ok(id, "switch_session", { cancelled: true });
        return;
      }
      const st = readState();
      if (mode === "resume_fail" || !st.sessions[cmd.sessionPath]) {
        fail(id, "switch_session", `Session not found: ${cmd.sessionPath}`);
        return;
      }
      sessionFile = cmd.sessionPath;
      sessionId = st.sessions[cmd.sessionPath].sessionId;
      ok(id, "switch_session", { cancelled: false });
      return;
    }
    case "get_session_stats":
      ok(id, "get_session_stats", {
        sessionFile,
        sessionId,
        contextUsage: { tokens: 12000, contextWindow: 100000, percent: 12 },
      });
      return;
    case "prompt":
      if (mode === "handled") {
        logEvent({ type: "prompt", sessionFile, message: cmd.message, disposition: "handled" });
        ok(id, "prompt", { disposition: "handled" });
        return;
      }
      ok(id, "prompt", { disposition: "started" });
      void runPrompt(cmd.message);
      return;
    case "steer":
      logEvent({ type: "steer", message: cmd.message });
      ok(id, "steer", { disposition: "queued" });
      activeSteer?.(cmd.message);
      activeSteer = null;
      return;
    case "abort":
      logEvent({ type: "abort" });
      activeAbort?.();
      activeAbort = null;
      ok(id, "abort");
      return;
    default:
      fail(id, cmd.type ?? "unknown", `Unknown command: ${cmd.type}`);
  }
}

const decoder = new StringDecoder("utf8");
let buffer = "";
process.stdin.on("data", (chunk) => {
  const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
  let start = 0;
  for (let nl = text.indexOf("\n"); nl !== -1; nl = text.indexOf("\n", start)) {
    const line = buffer + text.slice(start, nl);
    buffer = "";
    start = nl + 1;
    void handleLine(line.endsWith("\r") ? line.slice(0, -1) : line);
  }
  buffer += text.slice(start);
});
process.stdin.on("end", () => {
  const tail = buffer + decoder.end();
  if (tail.trim()) void handleLine(tail.endsWith("\r") ? tail.slice(0, -1) : tail);
  process.exit(0);
});
