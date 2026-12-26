// ACP stdio 上的 JSON-RPC 2.0 双向通道：零运行时依赖，stdout 一行一条协议消息，日志走 stderr。
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import type { JsonRpcId } from "@agentclientprotocol/sdk";

export const RPC_PARSE_ERROR = -32700;
export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;
export const RPC_INTERNAL_ERROR = -32603;
export const RPC_AUTH_REQUIRED = -32000;
export const RPC_RESOURCE_NOT_FOUND = -32002;

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

export interface RpcHandlers {
  onRequest: (method: string, params: unknown, id: JsonRpcId) => Promise<unknown>;
  onNotification: (method: string, params: unknown) => Promise<void> | void;
  onClose?: () => void;
}

export interface RpcTransport {
  sendNotification(method: string, params?: unknown): void;
  sendRequest<T = unknown>(method: string, params?: unknown): { id: number; promise: Promise<T> };
  cancelRequest(requestId: number): void;
  close(): void;
  readonly closed: Promise<void>;
}

export function startRpcTransport(options: {
  input: Readable;
  writeLine: (line: string) => void;
  logError: (text: string) => void;
  handlers: RpcHandlers;
  redact?: (text: string) => string;
}): RpcTransport {
  const { input, writeLine, logError, handlers, redact } = options;
  let nextId = 1;
  let isClosed = false;
  const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

  const sendRaw = (payload: Record<string, unknown>) => {
    if (isClosed) return;
    writeLine(`${JSON.stringify(payload)}\n`);
  };

  const sendNotification = (method: string, params?: unknown) => {
    sendRaw({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
  };

  const sendRequest = <T = unknown>(method: string, params?: unknown): { id: number; promise: Promise<T> } => {
    const id = nextId++;
    const key = String(id);
    const promise = new Promise<T>((resolve, reject) => {
      if (isClosed) {
        reject(new Error("connection closed"));
        return;
      }
      pending.set(key, {
        resolve: (value) => resolve(value as T),
        reject,
      });
      sendRaw({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
    });
    return { id, promise };
  };

  const cancelRequest = (requestId: number) => {
    const key = String(requestId);
    const entry = pending.get(key);
    if (entry) {
      pending.delete(key);
      entry.reject(new Error("request cancelled"));
    }
    sendNotification("$/cancel_request", { requestId });
  };

  const sendError = (id: JsonRpcId, code: number, message: string, data?: unknown) => {
    const safeMessage = redact ? redact(message) : message;
    sendRaw({
      jsonrpc: "2.0",
      id,
      error: { code, message: safeMessage, ...(data !== undefined ? { data } : {}) },
    });
  };

  const handleMessage = (raw: unknown) => {
    if (Array.isArray(raw)) {
      sendError(null, RPC_INVALID_REQUEST, "Batch requests are not supported");
      return;
    }
    if (!raw || typeof raw !== "object") {
      sendError(null, RPC_INVALID_REQUEST, "Invalid Request");
      return;
    }
    const msg = raw as Record<string, unknown>;
    const hasId = Object.prototype.hasOwnProperty.call(msg, "id");
    const id = (typeof msg.id === "string" || typeof msg.id === "number" || msg.id === null) ? msg.id : null;

    if (msg.jsonrpc !== "2.0") {
      if (hasId) sendError(id, RPC_INVALID_REQUEST, "Invalid JSON-RPC version");
      return;
    }

    // 对方对我方请求的响应
    if (typeof msg.method !== "string") {
      if (!hasId || id === null) return;
      const key = String(id);
      const entry = pending.get(key);
      if (!entry) return;
      pending.delete(key);
      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as { code?: unknown; message?: unknown };
        const code = typeof errObj.code === "number" ? errObj.code : RPC_INTERNAL_ERROR;
        const message = typeof errObj.message === "string" ? errObj.message : "Client error";
        entry.reject(new RpcError(code, message));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // 通知（无 id）
    if (!hasId) {
      Promise.resolve(handlers.onNotification(msg.method, msg.params)).catch((error: unknown) => {
        const text = error instanceof Error ? error.message : String(error);
        logError(`[hob acp] notification error (${msg.method}): ${redact ? redact(text) : text}\n`);
      });
      return;
    }

    // 请求（有 id）
    handlers.onRequest(msg.method, msg.params, id)
      .then((result) => {
        sendRaw({ jsonrpc: "2.0", id, result: result ?? {} });
      })
      .catch((error: unknown) => {
        if (error instanceof RpcError) {
          sendError(id, error.code, error.message, error.data);
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        logError(`[hob acp] request error (${msg.method}): ${redact ? redact(message) : message}\n`);
        sendError(id, RPC_INTERNAL_ERROR, message);
      });
  };

  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const rl = createInterface({ input, crlfDelay: Infinity });

  const finalize = () => {
    if (isClosed) return;
    isClosed = true;
    for (const entry of pending.values()) {
      entry.reject(new Error("connection closed"));
    }
    pending.clear();
    handlers.onClose?.();
    resolveClosed();
  };

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      sendError(null, RPC_PARSE_ERROR, "Parse error");
      return;
    }
    handleMessage(parsed);
  });

  rl.once("close", finalize);
  input.once("error", (error) => {
    logError(`[hob acp] stdin error: ${error.message}\n`);
    finalize();
  });

  const close = () => {
    rl.close();
    finalize();
  };

  return { sendNotification, sendRequest, cancelRequest, close, closed };
}
