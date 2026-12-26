// hob ask：在终端与助手直接对话，支持 Linux 标准输入管道与实时流式输出。
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { AssistantSummary, Bootstrap, HobEvent, Item } from "../../shared/types.ts";
import { formatAuthRequired, isAuthError, resolveCliConnection, type CliClient, type CliClientOptions } from "./cli-client.ts";
import { createStyler, supportsColor } from "./cli-sprite.ts";

/** 从管道读入的上下文最大字符数，避免意外灌入超大文件撑爆对话上下文。 */
export const MAX_STDIN_CHARS = 64_000;
/** 流式读取 stdin 时的缓冲字符上限（略高于 MAX_STDIN_CHARS 以判定是否截断，避免超大管道 OOM）。 */
const MAX_STDIN_BUFFER_CHARS = MAX_STDIN_CHARS + 1024;
/** 防止极端输入持续缓冲的字节硬上限（UTF-8 单字符最长 4 字节）。 */
const MAX_STDIN_READ_BYTES = (MAX_STDIN_BUFFER_CHARS + 1024) * 4;

export interface AskResult {
  assistantId: string;
  assistantName: string;
  sentItemId: string;
  reply: string;
  jobs: string[];
  approvals: string[];
  waited: boolean;
  timedOut?: boolean;
}

export interface RunAskOptions {
  home: string;
  homeExplicit?: boolean;
  url?: string;
  assistant?: string;
  message: string;
  stdinText?: string;
  readStdin?: () => Promise<string>;
  raw: boolean;
  json: boolean;
  noWait: boolean;
  timeoutSec: number;
  color?: boolean;
  env?: NodeJS.ProcessEnv;
  isTTY?: boolean;
  stdinIsTTY?: boolean;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  fetchImpl?: typeof fetch;
  clientFactory?: (opts: CliClientOptions) => CliClient;
  signal?: AbortSignal;
}

/** 按 UTF-16 码元上限截断字符串，避免切开代理对留下孤立的高位代理码元。 */
export function sliceSafeUtf16(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0) {
    const lastCode = text.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

/** 流式回复与最终条目合并去重（cli-ask 与 cli-acp 共用）。 */
export interface ReplyStreamTracker {
  reset(): void;
  hasSeen(itemId: string): boolean;
  onStreaming(itemId: string): void;
  onDelta(itemId: string, text: string): string;
  onFinal(itemId: string, text: string): string;
  text(): string;
}

export function createReplyStreamTracker(): ReplyStreamTracker {
  const seenStreamingIds = new Set<string>();
  const deltaByItem = new Map<string, string>();
  let streamedText = "";

  return {
    reset() {
      deltaByItem.clear();
    },
    hasSeen(itemId: string) {
      return seenStreamingIds.has(itemId);
    },
    onStreaming(itemId: string) {
      seenStreamingIds.add(itemId);
    },
    onDelta(itemId: string, text: string) {
      seenStreamingIds.add(itemId);
      if (!text) return "";
      deltaByItem.set(itemId, (deltaByItem.get(itemId) ?? "") + text);
      streamedText += text;
      return text;
    },
    onFinal(itemId: string, text: string) {
      const already = deltaByItem.get(itemId) ?? "";
      deltaByItem.delete(itemId);
      if (!text) return "";
      let chunk = "";
      if (already && text.startsWith(already)) {
        chunk = text.slice(already.length);
      } else if (text !== already && !streamedText.endsWith(text)) {
        chunk = streamedText ? `\n${text}` : text;
      }
      if (chunk) streamedText += chunk;
      return chunk;
    },
    text() {
      return streamedText;
    },
  };
}

/** 合并命令行消息与管道输入；仅有管道输入时直接发送管道文本，两者皆有时以代码块附上上下文。 */
export function composeAskPrompt(message: string, stdinText?: string): { text: string; truncated: boolean } {
  const prompt = message.trim();
  const rawPipe = (stdinText ?? "").replace(/\r\n/g, "\n").trim();
  if (!rawPipe) return { text: prompt, truncated: false };

  const truncated = rawPipe.length > MAX_STDIN_CHARS;
  const body = truncated
    ? `${sliceSafeUtf16(rawPipe, MAX_STDIN_CHARS)}\n…（内容已截断，原输入超过 ${MAX_STDIN_CHARS} 字符）`
    : rawPipe;
  if (!prompt) return { text: body, truncated };
  return { text: `${prompt}\n\n\`\`\`\n${body}\n\`\`\``, truncated };
}

export async function readDefaultStdin(stream: Readable = process.stdin): Promise<string> {
  const decoder = new StringDecoder("utf8");
  const parts: string[] = [];
  let charCount = 0;
  let byteCount = 0;
  let reachedLimit = false;

  const appendText = (text: string) => {
    if (!text) return;
    const remaining = MAX_STDIN_BUFFER_CHARS - charCount;
    if (remaining <= 0) {
      reachedLimit = true;
      return;
    }
    if (text.length > remaining) {
      const sliced = sliceSafeUtf16(text, remaining);
      parts.push(sliced);
      charCount += sliced.length;
      reachedLimit = true;
    } else {
      parts.push(text);
      charCount += text.length;
    }
  };

  return await new Promise<string>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("close", onClose);
      stream.off("error", onError);
    };
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(parts.join(""));
    };

    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      byteCount += buf.byteLength;
      appendText(decoder.write(buf));
      if (reachedLimit || byteCount >= MAX_STDIN_READ_BYTES) {
        settled = true;
        cleanup();
        stream.pause();
        stream.destroy();
        resolve(parts.join(""));
      }
    };

    const onEnd = () => {
      appendText(decoder.end());
      finish();
    };

    const onClose = () => {
      appendText(decoder.end());
      finish();
    };

    const onError = (err: Error) => {
      finish(err);
    };

    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("close", onClose);
    stream.once("error", onError);
    stream.resume();
  });
}

export function resolveAssistant(assistants: readonly AssistantSummary[], query?: string): AssistantSummary | undefined {
  if (!query?.trim()) {
    return assistants.find((item) => item.id === "hob") ?? assistants[0];
  }
  const needle = query.trim().toLowerCase();
  return assistants.find((item) => item.id.toLowerCase() === needle || item.name.toLowerCase() === needle);
}

/** 等不到确认的，消息可能已经送到，不能让人以为要重发 */
const sendFailure = (error: unknown): string => (error instanceof Error && (error.cause as Error | undefined)?.name === "TimeoutError"
  ? "服务器没有及时确认，消息可能已经送到。请先查看对话，再决定是否重发。\n"
  : `发送消息失败：${error instanceof Error ? error.message : String(error)}\n`);

export async function runAsk(options: RunAskOptions): Promise<number> {
  const env = options.env ?? process.env;
  const isTTY = options.isTTY ?? Boolean(process.stdout.isTTY);
  const stdinIsTTY = options.stdinIsTTY ?? Boolean(process.stdin.isTTY);
  const color = options.color ?? supportsColor(env, isTTY);
  const s = createStyler(color);

  let pipeText = options.stdinText;
  if (pipeText === undefined && !stdinIsTTY) {
    pipeText = await (options.readStdin ?? readDefaultStdin)();
  }

  const composed = composeAskPrompt(options.message, pipeText);
  if (!composed.text) {
    options.stderr("缺少消息内容。用法：hob ask \"你的问题\"，或通过管道输入内容。\n");
    return 1;
  }
  if (composed.truncated && !options.json) {
    options.stderr(s.muted(`提示：管道输入超过 ${MAX_STDIN_CHARS} 字符，已自动截断。\n`));
  }

  const conn = resolveCliConnection({
    home: options.home,
    homeExplicit: options.homeExplicit,
    url: options.url,
    env,
    fetchImpl: options.fetchImpl,
    clientFactory: options.clientFactory,
  });
  const targetUrl = conn.url;
  const client = conn.client;

  let bootstrap: Bootstrap;
  try {
    bootstrap = await client.getJson<Bootstrap>("/api/bootstrap");
  } catch (error) {
    options.stderr(
      isAuthError(error)
        ? `${formatAuthRequired(targetUrl, conn.usedSavedToken)}\n`
        : `无法连接 Hob 服务（${targetUrl}）：${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }

  const assistant = resolveAssistant(bootstrap.assistants, options.assistant);
  if (!assistant) {
    options.stderr(`未找到助手「${options.assistant ?? "hob"}」。运行 hob status 查看可用助手。\n`);
    return 1;
  }

  // 记录发送前已存在的条目 id，过滤掉上一轮因 setTimeout(0) 滞后广播的旧落盘条目。
  const existingItemIds = new Set<string>();
  try {
    const history = await client.getJson<{ items?: Item[] }>(`/api/assistants/${encodeURIComponent(assistant.id)}/items`);
    for (const entry of history.items ?? []) existingItemIds.add(entry.id);
  } catch {
    // 历史接口不可用时退回按时间戳过滤
  }

  const sendMessage = async (): Promise<Item> => {
    const res = await client.postJson<{ item: Item }>(`/api/assistants/${encodeURIComponent(assistant.id)}/messages`, {
      text: composed.text,
    });
    return res.item;
  };

  if (options.noWait) {
    try {
      const sent = await sendMessage();
      if (options.json) {
        const result: AskResult = {
          assistantId: assistant.id,
          assistantName: assistant.name,
          sentItemId: sent.id,
          reply: "",
          jobs: [],
          approvals: [],
          waited: false,
        };
        options.stdout(`${JSON.stringify(result)}\n`);
      } else if (!options.raw) {
        options.stdout(`${s.ok("已发送")}给 ${s.bold(assistant.name)}（消息 ${sent.id}）。\n`);
      }
      return 0;
    } catch (error) {
      options.stderr(
        isAuthError(error)
          ? `${formatAuthRequired(targetUrl, conn.usedSavedToken)}\n`
          : sendFailure(error),
      );
      return 1;
    }
  }

  // 先建立实时事件订阅再发送消息，避免丢失早期流式分片。
  return await new Promise<number>((resolve) => {
    let settled = false;
    let sentItemId = "";
    let sentItemAt = "";
    let turnStarted = false;
    let sawTurnActivity = false;
    const replyTracker = createReplyStreamTracker();
    let printedHeader = false;
    const jobs: string[] = [];
    const approvals: string[] = [];

    const printHeaderOnce = () => {
      if (printedHeader || options.raw || options.json) return;
      printedHeader = true;
      options.stdout(`${s.bold(assistant.name)} ${s.dim("·")} `);
    };

    const writeChunk = (chunk: string) => {
      if (!chunk || options.json) return;
      printHeaderOnce();
      options.stdout(chunk);
    };

    let sent = false;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (code: number, timedOut = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      if (connectTimer) clearTimeout(connectTimer);
      unsubscribe();
      process.off("SIGINT", onInterrupt);
      process.off("SIGTERM", onInterrupt);
      options.signal?.removeEventListener("abort", onAbort);

      const streamedText = replyTracker.text();
      if (options.json) {
        const result: AskResult = {
          assistantId: assistant.id,
          assistantName: assistant.name,
          sentItemId,
          reply: streamedText,
          jobs,
          approvals,
          waited: true,
          ...(timedOut ? { timedOut: true } : {}),
        };
        options.stdout(`${JSON.stringify(result)}\n`);
      } else if (streamedText && !streamedText.endsWith("\n")) {
        options.stdout("\n");
      }
      resolve(code);
    };

    const onInterrupt = () => {
      void client.postJson(`/api/assistants/${encodeURIComponent(assistant.id)}/stop`).catch(() => undefined);
      if (!options.json && !options.raw) options.stderr(`\n${s.muted("已中断本次对话。")}\n`);
      finish(130);
    };

    const onAbort = () => finish(130);

    const effectiveTimeoutSec = Math.min(86_400, Math.max(5, Math.trunc(options.timeoutSec)));
    const timeoutMs = effectiveTimeoutSec * 1000;
    const timeoutHandle = setTimeout(() => {
      if (!options.json) options.stderr(`\n${s.danger(`等待回复超时（${effectiveTimeoutSec} 秒）。`)}\n`);
      finish(1, true);
    }, timeoutMs);

    const handleEvent = (event: HobEvent) => {
      if (settled) return;

      // 识别本轮发出的用户消息，过滤掉上一轮可能滞后到达的收尾事件。
      if (event.type === "item" && event.assistantId === assistant.id && !event.topicId && event.item.kind === "user") {
        if ((sentItemId && event.item.id === sentItemId) || event.item.text === composed.text) {
          turnStarted = true;
          sentItemAt = event.item.at;
          replyTracker.reset();
        }
        return;
      }

      if (!turnStarted) return;

      if (event.type === "router-activity" && event.assistantId === assistant.id && !event.topicId) {
        if (event.activity) {
          sawTurnActivity = true;
          if (!options.raw && !options.json) {
            options.stderr(`${s.dim(`[${assistant.name}] ${event.activity.label}`)}\n`);
          }
        }
        return;
      }

      if (event.type === "delta" && event.assistantId === assistant.id && !event.topicId) {
        if (existingItemIds.has(event.itemId)) return;
        sawTurnActivity = true;
        writeChunk(replyTracker.onDelta(event.itemId, event.text));
        return;
      }

      if (event.type === "item" && event.assistantId === assistant.id && !event.topicId) {
        const item = event.item;
        if (existingItemIds.has(item.id)) return;
        if (item.kind === "assistant") {
          if (item.streaming) {
            sawTurnActivity = true;
            replyTracker.onStreaming(item.id);
            // 流式占位条目的正文通过后续 delta 增量送达，避免重复输出。
            return;
          }
          if (!replyTracker.hasSeen(item.id) && sentItemAt && item.at < sentItemAt) return;
          sawTurnActivity = true;
          if (item.text) writeChunk(replyTracker.onFinal(item.id, item.text));
          return;
        }
        if (item.kind === "job") {
          sawTurnActivity = true;
          if (!jobs.includes(item.jobId)) {
            jobs.push(item.jobId);
            if (!options.raw && !options.json) {
              options.stderr(`${s.live("●")} 已分派后台任务 ${item.jobId}（运行 hob status --watch 查看进度）\n`);
            }
          }
          return;
        }
        if (item.kind === "question") {
          sawTurnActivity = true;
          if (!approvals.includes(item.approvalId)) {
            approvals.push(item.approvalId);
            if (!options.raw && !options.json) {
              options.stderr(`${s.accent("?")} 助手发起待确认审批 ${item.approvalId}（运行 hob approve 回复）\n`);
            }
          }
          return;
        }
      }

      if (event.type === "assistant" && event.assistant.id === assistant.id) {
        if (event.assistant.busy) {
          sawTurnActivity = true;
        } else if (sawTurnActivity) {
          finish(0);
        }
      }
    };

    const triggerSend = () => {
      if (sent || settled) return;
      sent = true;
      if (connectTimer) clearTimeout(connectTimer);
      void sendMessage()
        .then((item) => {
          sentItemId = item.id;
          if (!sentItemAt) sentItemAt = item.at;
          turnStarted = true;
        })
        .catch((error) => {
          options.stderr(
            isAuthError(error)
              ? `${formatAuthRequired(targetUrl, conn.usedSavedToken)}\n`
              : sendFailure(error),
          );
          finish(1);
        });
    };

    connectTimer = setTimeout(() => {
      if (!sent && !settled) {
        options.stderr(`${s.danger("无法建立与 Hob 服务的实时连接。")}\n`);
        finish(1);
      }
    }, 5_000);
    connectTimer.unref?.();

    const unsubscribe = client.subscribeEvents({
      onOpen: triggerSend,
      onEvent: handleEvent,
    });
    if (options.signal?.aborted) { finish(130); return; }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    process.once("SIGINT", onInterrupt);
    process.once("SIGTERM", onInterrupt);
  });
}
