// 屏幕级通用命令执行面（POST /api/screens/:id/exec、GET /api/screens/:id/exec、POST /api/screens/:id/exec/:execId/kill）。
// 所有接口仅限总令牌鉴权，严禁 dockToken；子进程通过 detached 独立进程组执行，
// 超时、客户端断连、手动 kill、停屏或停机时清理整个进程组（含 sudo 派生进程兜底）。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { validateExtraEnv } from "./env.mjs";

export const EXEC_MAX_COMMAND_CHARS = 32768;
export const EXEC_DEFAULT_TIMEOUT_MS = 60_000;
export const EXEC_MIN_TIMEOUT_MS = 1_000;
export const EXEC_MAX_TIMEOUT_MS = 600_000;
export const EXEC_STREAM_LIMIT_BYTES = 128 * 1024;
export const EXEC_KILL_GRACE_MS = 3_000;
export const EXEC_ID_RE = /^ex-[a-f0-9]{8,32}$/;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class ExecError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "ExecError";
    this.status = status;
    this.code = code;
  }
}

/** 截断字节缓冲时去掉末尾可能被腰斩的不完整 UTF-8 多字节序列，避免末尾出现乱码替换符。 */
function trimIncompleteUtf8Tail(buf) {
  if (buf.length === 0) return buf;
  let i = buf.length - 1;
  const minIndex = Math.max(0, buf.length - 4);
  while (i > minIndex && (buf[i] & 0xc0) === 0x80) i--;
  const lead = buf[i];
  let expected = 1;
  if ((lead & 0x80) === 0) expected = 1;
  else if ((lead & 0xe0) === 0xc0) expected = 2;
  else if ((lead & 0xf0) === 0xe0) expected = 3;
  else if ((lead & 0xf8) === 0xf0) expected = 4;
  else return buf;
  const actual = buf.length - i;
  return actual < expected ? buf.subarray(0, i) : buf;
}

function createStreamBuffer(limitBytes) {
  const chunks = [];
  let bytes = 0;
  let truncated = false;
  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.length === 0) return;
      if (bytes >= limitBytes) {
        truncated = true;
        return;
      }
      if (bytes + buf.length > limitBytes) {
        chunks.push(buf.subarray(0, limitBytes - bytes));
        bytes = limitBytes;
        truncated = true;
        return;
      }
      chunks.push(buf);
      bytes += buf.length;
    },
    get truncated() {
      return truncated;
    },
    toString() {
      if (chunks.length === 0) return "";
      const joined = Buffer.concat(chunks, bytes);
      return (truncated ? trimIncompleteUtf8Tail(joined) : joined).toString("utf8");
    },
  };
}

function commandPreview(command, max = 160) {
  const line = String(command || "").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function parseExecRequestBody(body, { dataDir = "/data" } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ExecError(400, "bad_request", "请求体须为 JSON 对象");
  }

  if (typeof body.command !== "string" || body.command.includes("\0") || !body.command.trim()) {
    throw new ExecError(400, "bad_request", "command 须为非空字符串");
  }
  if (body.command.length > EXEC_MAX_COMMAND_CHARS) {
    throw new ExecError(400, "bad_request", `command 长度不能超过 ${EXEC_MAX_COMMAND_CHARS} 字符`);
  }

  const homeDir = path.join(dataDir, "home");
  let resolvedCwd = homeDir;
  if (body.cwd !== undefined && body.cwd !== null) {
    if (typeof body.cwd !== "string" || body.cwd.includes("\0")) {
      throw new ExecError(400, "bad_cwd", "cwd 须为有效目录路径");
    }
    if (body.cwd.trim() !== "") {
      resolvedCwd = path.isAbsolute(body.cwd) ? path.resolve(body.cwd) : path.resolve(homeDir, body.cwd);
    }
  }
  let stat;
  try {
    stat = fs.statSync(resolvedCwd);
  } catch {
    throw new ExecError(400, "bad_cwd", `工作目录不存在：${body.cwd ?? resolvedCwd}`);
  }
  if (!stat.isDirectory()) {
    throw new ExecError(400, "bad_cwd", `工作目录不是目录：${body.cwd ?? resolvedCwd}`);
  }

  let timeoutMs = EXEC_DEFAULT_TIMEOUT_MS;
  if (body.timeoutMs !== undefined && body.timeoutMs !== null) {
    if (typeof body.timeoutMs !== "number" || !Number.isFinite(body.timeoutMs)) {
      throw new ExecError(400, "bad_request", `timeoutMs 须为 ${EXEC_MIN_TIMEOUT_MS}..${EXEC_MAX_TIMEOUT_MS} 之间的数字`);
    }
    const normalized = Math.floor(body.timeoutMs);
    if (normalized < EXEC_MIN_TIMEOUT_MS || normalized > EXEC_MAX_TIMEOUT_MS) {
      throw new ExecError(400, "bad_request", `timeoutMs 须在 ${EXEC_MIN_TIMEOUT_MS}..${EXEC_MAX_TIMEOUT_MS} 之间`);
    }
    timeoutMs = normalized;
  }

  const envCheck = validateExtraEnv(body.env);
  if (!envCheck.ok) {
    throw new ExecError(400, "bad_env", envCheck.reason);
  }

  return {
    command: body.command,
    cwd: resolvedCwd,
    timeoutMs,
    env: envCheck.env,
  };
}

/** 扫描 Linux /proc 检查指定进程组内是否仍有其他 UID 的存活进程（如 sudo 派生的 root 子进程）。 */
export function hasForeignUidInPgid(pgid, { procDir = "/proc", selfUid = process.getuid?.() } = {}) {
  if (selfUid === undefined || !Number.isInteger(pgid) || pgid <= 0) return false;
  let entries;
  try {
    entries = fs.readdirSync(procDir);
  } catch {
    return false;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    let statText;
    try {
      statText = fs.readFileSync(path.join(procDir, name, "stat"), "utf8");
    } catch {
      continue;
    }
    const rparen = statText.lastIndexOf(")");
    if (rparen === -1) continue;
    const fields = statText.slice(rparen + 2).split(" ");
    const state = fields[0];
    const pgrp = Number(fields[2]);
    if (pgrp !== pgid || state === "Z") continue;
    try {
      const statusText = fs.readFileSync(path.join(procDir, name, "status"), "utf8");
      const m = /^Uid:\s+(\d+)\s+(\d+)/m.exec(statusText);
      if (m && (Number(m[1]) !== selfUid || Number(m[2]) !== selfUid)) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}

function runSudoKill(pgid, sigFlag, { execFileFn = execFile, pathEnv } = {}) {
  return new Promise((resolve) => {
    try {
      const cleanPath = pathEnv ?? process.env.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
      execFileFn(
        "sudo",
        ["-n", "kill", sigFlag, "--", `-${pgid}`],
        { timeout: 5000, env: { PATH: cleanPath, LANG: "C" } },
        (err) => resolve(!err),
      );
    } catch {
      resolve(false);
    }
  });
}

export class ScreenExecManager {
  constructor({
    dataDir = "/data",
    isSudoAvailable = () => false,
    killGraceMs = EXEC_KILL_GRACE_MS,
    streamLimitBytes = EXEC_STREAM_LIMIT_BYTES,
    spawnFn = spawn,
    killFn = (pid, sig) => process.kill(pid, sig),
    execFileFn = execFile,
    bashPath = "/bin/bash",
    procDir = "/proc",
    pathEnv,
  } = {}) {
    this.dataDir = dataDir;
    this.isSudoAvailable = isSudoAvailable;
    this.killGraceMs = killGraceMs;
    this.streamLimitBytes = streamLimitBytes;
    this.spawnFn = spawnFn;
    this.killFn = killFn;
    this.execFileFn = execFileFn;
    this.bashPath = bashPath;
    this.procDir = procDir;
    this.pathEnv = pathEnv;
    this.tasks = new Map(); // execId -> task
  }

  _nextExecId() {
    for (let i = 0; i < 16; i++) {
      const id = `ex-${crypto.randomBytes(4).toString("hex")}`;
      if (!this.tasks.has(id)) return id;
    }
    return `ex-${crypto.randomBytes(8).toString("hex")}`;
  }

  _checkProcessGroup(pgid) {
    try {
      this.killFn(-pgid, 0);
      const needsSudo = Boolean(this.isSudoAvailable() && hasForeignUidInPgid(pgid, { procDir: this.procDir }));
      return { alive: true, needsSudo };
    } catch (err) {
      if (err?.code === "EPERM") return { alive: true, needsSudo: true };
      return { alive: false, needsSudo: false };
    }
  }

  async _signalProcessGroup(pgid, signal) {
    const sigFlag = signal === "SIGKILL" ? "-KILL" : "-TERM";
    let needSudo = false;
    try {
      this.killFn(-pgid, signal);
      if (this.isSudoAvailable() && hasForeignUidInPgid(pgid, { procDir: this.procDir })) {
        needSudo = true;
      }
    } catch (err) {
      if (err?.code === "ESRCH") return { gone: true, usedSudo: false };
      if (err?.code === "EPERM") needSudo = true;
    }
    if (needSudo && this.isSudoAvailable()) {
      await runSudoKill(pgid, sigFlag, { execFileFn: this.execFileFn, pathEnv: this.pathEnv });
      return { gone: false, usedSudo: true };
    }
    return { gone: false, usedSudo: false };
  }

  async _terminateTask(task, reason) {
    if (task.terminating) return task.terminating;
    task.terminationReason = reason;
    task.terminating = (async () => {
      const pgid = task.pgid;
      if (!pgid || pgid <= 0) return;

      const first = await this._signalProcessGroup(pgid, "SIGTERM");
      if (first.gone) return;

      let sentSudoTerm = first.usedSudo;
      const graceDeadline = Date.now() + this.killGraceMs;
      while (Date.now() < graceDeadline) {
        const state = this._checkProcessGroup(pgid);
        if (!state.alive) return;
        if (state.needsSudo && !sentSudoTerm && this.isSudoAvailable()) {
          sentSudoTerm = true;
          await runSudoKill(pgid, "-TERM", { execFileFn: this.execFileFn, pathEnv: this.pathEnv });
          continue;
        }
        await sleep(25);
      }

      const still = this._checkProcessGroup(pgid);
      if (!still.alive) return;

      const hard = await this._signalProcessGroup(pgid, "SIGKILL");
      if (!hard.gone && still.needsSudo && !hard.usedSudo && this.isSudoAvailable()) {
        await runSudoKill(pgid, "-KILL", { execFileFn: this.execFileFn, pathEnv: this.pathEnv });
      }

      const hardDeadline = Date.now() + Math.min(1500, Math.max(500, this.killGraceMs));
      while (Date.now() < hardDeadline) {
        if (!this._checkProcessGroup(pgid).alive) break;
        await sleep(25);
      }
    })().finally(() => {
      if (typeof task.onTerminateDone === "function") {
        const fallback = setTimeout(() => task.onTerminateDone?.(), 100);
        fallback.unref?.();
      }
    });
    return task.terminating;
  }

  list(screenId) {
    const now = Date.now();
    const out = [];
    for (const task of this.tasks.values()) {
      if (screenId && task.screenId !== screenId) continue;
      out.push({
        execId: task.execId,
        command: task.commandPreview,
        cwd: task.cwd,
        startedAt: task.startedAt,
        elapsedMs: Math.max(0, now - task.startedMs),
      });
    }
    return out;
  }

  async kill(screenId, execId) {
    if (typeof execId !== "string" || !EXEC_ID_RE.test(execId)) {
      throw new ExecError(400, "bad_exec_id", "无效的 execId");
    }
    const task = this.tasks.get(execId);
    if (!task || task.screenId !== screenId) {
      throw new ExecError(404, "not_found", `未找到屏幕 ${screenId} 上正在运行的命令 ${execId}`);
    }
    await this._terminateTask(task, "kill");
    await task.settled.catch(() => {});
    return { execId, killed: true };
  }

  async killScreen(screenId) {
    const targets = [...this.tasks.values()].filter((task) => task.screenId === screenId);
    if (!targets.length) return;
    await Promise.allSettled(targets.map(async (task) => {
      await this._terminateTask(task, "screen_stop");
      await task.settled.catch(() => {});
    }));
  }

  async killAll() {
    const targets = [...this.tasks.values()];
    if (!targets.length) return;
    await Promise.allSettled(targets.map(async (task) => {
      await this._terminateTask(task, "shutdown");
      await task.settled.catch(() => {});
    }));
  }

  /**
   * 在指定屏幕环境中执行一条 bash 命令。
   * 返回 { execId, exitCode, signal, timedOut, stdout, stderr, truncated, durationMs }。
   */
  run({ screenId, command, cwd, timeoutMs, env, signal }) {
    const execId = this._nextExecId();
    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();

    const child = this.spawnFn(this.bashPath, ["-c", command], {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutBuf = createStreamBuffer(this.streamLimitBytes);
    const stderrBuf = createStreamBuffer(this.streamLimitBytes);
    let resolveSettled;
    const settled = new Promise((resolve) => { resolveSettled = resolve; });

    const task = {
      execId,
      screenId,
      commandPreview: commandPreview(command),
      cwd,
      startedAt,
      startedMs,
      pgid: child.pid ?? null,
      child,
      timedOut: false,
      terminationReason: null,
      terminating: null,
      settled,
    };
    this.tasks.set(execId, task);

    return new Promise((resolve, reject) => {
      let done = false;
      let exited = false;
      let exitCode = null;
      let exitSignal = null;
      let pipeDrainTimer = null;

      const clearPipeDrainTimer = () => {
        if (pipeDrainTimer) {
          clearTimeout(pipeDrainTimer);
          pipeDrainTimer = null;
        }
      };

      const schedulePipeDrainFallback = () => {
        if (!exited || done) return;
        clearPipeDrainTimer();
        pipeDrainTimer = setTimeout(() => {
          if (done) return;
          try { child.stdout?.destroy(); } catch {}
          try { child.stderr?.destroy(); } catch {}
          finish(exitCode, exitSignal);
        }, 250);
        pipeDrainTimer.unref?.();
      };

      const onStdout = (chunk) => {
        stdoutBuf.push(chunk);
        if (exited) schedulePipeDrainFallback();
      };
      const onStderr = (chunk) => {
        stderrBuf.push(chunk);
        if (exited) schedulePipeDrainFallback();
      };
      child.stdout?.on("data", onStdout);
      child.stderr?.on("data", onStderr);

      const timer = setTimeout(() => {
        if (done) return;
        task.timedOut = true;
        void this._terminateTask(task, "timeout");
      }, timeoutMs);
      timer.unref?.();

      const onAbort = () => {
        if (done) return;
        void this._terminateTask(task, "abort");
      };
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }

      const cleanupListeners = () => {
        clearTimeout(timer);
        clearPipeDrainTimer();
        task.onTerminateDone = null;
        if (signal) signal.removeEventListener("abort", onAbort);
      };

      task.onTerminateDone = () => {
        if (done) return;
        try { child.stdout?.destroy(); } catch {}
        try { child.stderr?.destroy(); } catch {}
        finish(exitCode, exitSignal ?? "SIGKILL");
      };

      const finish = (code, sig, spawnErr) => {
        if (done) return;
        done = true;
        cleanupListeners();
        const finalize = async () => {
          if (task.terminating) {
            await task.terminating.catch(() => {});
          }
          this.tasks.delete(execId);
          resolveSettled();
          if (spawnErr) {
            reject(new ExecError(500, "exec_spawn_failed", `启动命令失败：${spawnErr.message || spawnErr}`));
            return;
          }
          resolve({
            execId,
            exitCode: code ?? null,
            signal: sig ?? null,
            timedOut: task.timedOut,
            stdout: stdoutBuf.toString(),
            stderr: stderrBuf.toString(),
            truncated: stdoutBuf.truncated || stderrBuf.truncated,
            durationMs: Math.max(0, Date.now() - startedMs),
          });
        };
        void finalize();
      };

      child.once("error", (err) => finish(null, null, err));
      child.once("exit", (code, sig) => {
        exited = true;
        exitCode = code;
        exitSignal = sig;
        schedulePipeDrainFallback();
      });
      child.once("close", (code, sig) => finish(code ?? exitCode, sig ?? exitSignal));
    });
  }
}

export async function handleScreenExecRequest(req, res, {
  screenId,
  killExecId = null,
  execManager,
  profileRe,
  readJson,
  sendJson,
  ensureScreen,
  isScreenStopping,
  execEnvFor,
  touch,
}) {
  if (typeof screenId !== "string" || !profileRe.test(screenId)) {
    throw new ExecError(400, "bad_profile", "无效的屏幕 ID");
  }

  if (killExecId !== null) {
    if (req.method !== "POST") {
      throw new ExecError(404, "not_found", `没有这个接口：${req.method} ${req.url}`);
    }
    let decodedExecId;
    try {
      decodedExecId = decodeURIComponent(killExecId);
    } catch {
      throw new ExecError(400, "bad_exec_id", "无效的 execId 编码");
    }
    const result = await execManager.kill(screenId, decodedExecId);
    return sendJson(res, 200, result);
  }

  if (req.method === "GET") {
    return sendJson(res, 200, { tasks: execManager.list(screenId) });
  }

  if (req.method !== "POST") {
    throw new ExecError(404, "not_found", `没有这个接口：${req.method} ${req.url}`);
  }

  // Node 22 HTTP 语义：POST 请求体读完后 req 会立即触发 close（req.complete=true），
  // 真正代表客户端在响应完成前断连的是 res.on("close") 且 !res.writableEnded，或 req 未读完就 close。
  const abortController = new AbortController();
  const onReqClose = () => {
    if (!req.complete && !abortController.signal.aborted) abortController.abort();
  };
  const onResClose = () => {
    if (!res.writableEnded && !abortController.signal.aborted) abortController.abort();
  };
  req.on("close", onReqClose);
  res.on("close", onResClose);

  try {
    const rawBody = await readJson(req);
    const parsed = parseExecRequestBody(rawBody, { dataDir: execManager.dataDir });
    if (abortController.signal.aborted) return;

    const screen = await ensureScreen(screenId);
    if (isScreenStopping(screenId, screen)) {
      throw new ExecError(409, "screen_stopping", `屏幕 ${screenId} 正在停止或删除`);
    }
    if (abortController.signal.aborted) return;

    screen.activeRequests++;
    touch(screen);
    try {
      const env = execEnvFor(screen, parsed.env);
      const result = await execManager.run({
        screenId,
        command: parsed.command,
        cwd: parsed.cwd,
        timeoutMs: parsed.timeoutMs,
        env,
        signal: abortController.signal,
      });
      if (abortController.signal.aborted || res.destroyed || res.writableEnded) return;
      return sendJson(res, 200, result);
    } finally {
      screen.activeRequests--;
      touch(screen);
    }
  } finally {
    req.off("close", onReqClose);
    res.off("close", onResClose);
  }
}
