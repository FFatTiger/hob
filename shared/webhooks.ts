// 入站 Webhook：别的程序（手机脚本、GitHub、路由器……）往一个固定地址发一条 JSON，
// Hob 据此给指定的助手起一个任务或投一条消息。类型前后端共用，常量也是（界面要显示限流、上限）。

/** 收到投递之后做什么：起一个后台任务，或者往助手的对话投一条消息。 */
export type WebhookDelivery = "job" | "message";
/** 怎么证明是发送方：把密钥放 Authorization: Bearer，或者用它对请求正文做 HMAC 签名。 */
export type WebhookAuth = "bearer" | "hmac";

export const WEBHOOK_SECRET_PREFIX = "whsec_";
export const WEBHOOK_ENDPOINT_PREFIX = "wh_";
/** 入站地址的前缀，后面接 endpointId。 */
export const WEBHOOK_PATH_PREFIX = "/api/webhooks/in";
/** 请求正文最多这么大，超了 413。 */
export const WEBHOOK_MAX_BODY_BYTES = 256 * 1024;
/** 交给助手的正文最多这么多字，超了截断并标注。 */
export const WEBHOOK_MAX_PAYLOAD_CHARS = 48_000;
/** 每个地址每分钟最多收这么多条。 */
export const WEBHOOK_RATE_LIMIT = 10;
export const WEBHOOK_RATE_WINDOW_MS = 60_000;
/** 连续这么多条密钥不对，就把这个地址锁一会儿（防爆破）。 */
export const WEBHOOK_FAILURE_LOCK = 10;
export const WEBHOOK_FAILURE_WINDOW_MS = 15 * 60_000;
export const WEBHOOK_LOCK_MS = 15 * 60_000;
/** 投递记录和尝试记录的条数上限，超了丢最旧的。 */
export const WEBHOOK_MAX_ATTEMPTS = 2_000;
export const WEBHOOK_MAX_DELIVERIES = 2_000;
/** 同一个地址同时没做完的任务：默认最多这么多，超了 429，不让一条流把助手压垮。 */
export const DEFAULT_MAX_PENDING_RUNS = 3;
/** 同一个助手名下所有 Webhook 合计同时没做完的任务：默认最多这么多，超了 429，防多条流并发打垮助手。 */
export const DEFAULT_ASSISTANT_MAX_PENDING_RUNS = 3;
export const MAX_PENDING_RUNS_LIMIT = 50;
export const WEBHOOK_MAX_NAME = 80;
export const WEBHOOK_MAX_INSTRUCTION = 20_000;
export const WEBHOOK_EVENT_TYPES_MAX = 20;
export const PAYLOAD_FILTER_MAX_FIELDS = 10;

/** 触发器：一条地址 + 一套「收到就做什么」。密钥本体以 AES-256-GCM 密文落盘，不对外直接返回。 */
export interface WebhookTrigger {
  id: string;
  /** 对外地址里的那一段（wh_xxx）。泄露了可以换密钥，换地址就得重建触发器。 */
  endpointId: string;
  name: string;
  /** 收到投递后由哪个助手来做。 */
  assistantId: string;
  /** 收到后要做的事（用户写的）。空着就让助手看事件自己判断。 */
  instruction: string;
  delivery: WebhookDelivery;
  /** delivery 是 message 且投到群里时填群 id。 */
  groupId?: string;
  /** delivery 是 message 且投到助手话题时填话题 id。 */
  topicId?: string;
  auth: WebhookAuth;
  enabled: boolean;
  /** 只收这些事件类型（X-Webhook-Event 之类）；不填什么都收。 */
  eventTypes?: string[];
  /** 正文里这些字段（点号路径）得等于约定的值，否则忽略这次投递。 */
  payloadFilter?: Record<string, string>;
  maxPendingRuns?: number;
  createdAt: string;
  updatedAt: string;
  lastReceivedAt?: string;
  lastRunId?: string;
  deliveryCount: number;
}

/** 接口和界面看到的触发器：带掩码后的密钥、完整地址路径和当前排着的任务数，永远不带密钥本体。 */
export interface WebhookView extends WebhookTrigger {
  /** 密钥的掩码，如 "whsec_••••7f21"；新建和换密钥时另外给一次明文。 */
  secretMasked: string;
  /** 入站路径（不含主机名），界面拼上当前地址就是完整 URL。 */
  endpointPath: string;
  /** 这个地址现在还没做完的任务数。 */
  pendingRuns: number;
}

export type WebhookOutcome = "accepted" | "duplicate" | "ignored" | "rejected";

/** 一条投递记录：收到的每一条都在这里留一行，界面显示最近几十条。 */
export interface WebhookAttempt {
  id: string;
  webhookId: string;
  at: string;
  outcome: WebhookOutcome;
  /** 回给发送方的 HTTP 状态码。 */
  status: number;
  eventName?: string;
  deliveryId?: string;
  runId?: string;
  /** 正文开头一小段，方便对账。 */
  preview?: string;
  reason?: string;
}

export interface WebhooksView {
  webhooks: WebhookView[];
  /** 最近的投递记录，新的在前。 */
  attempts: WebhookAttempt[];
  /** 每个助手自定义的「Webhook 总并发上限」（仅存偏离默认值的项）。 */
  assistantLimits: Record<string, number>;
  /** 每个助手当前所有未完成 Webhook 任务总数。 */
  assistantPendingRuns: Record<string, number>;
  /** 助手级「Webhook 总并发上限」默认值。 */
  defaultAssistantMaxPendingRuns: number;
  /** 拼完整地址用：HOB_WEBHOOK_BASE_URL 配了就用它，否则用浏览器打开 Hob 的地址。 */
  baseUrl: string;
  maxBodyBytes: number;
  rateLimit: number;
}

export interface AssistantWebhookLimitResult {
  assistantId: string;
  maxPendingRuns: number;
  customized: boolean;
  pendingRuns: number;
}

/** 新建、换密钥或切换鉴权方式的返回：密钥明文只在这里出现一次。 */
export interface WebhookCredential {
  webhook: WebhookView;
  /** bearer 模式下是 Bearer 密钥；hmac 模式下是计算 HMAC-SHA256 的签名密钥。 */
  secret: string;
  /** 完整入站地址（不含密钥）。 */
  url: string;
  /** 一条可以直接跑的 curl 示例，正文是示例 JSON。 */
  curl: string;
}

/** 投递的处理结果。 */
export interface WebhookReceipt {
  deliveryId: string;
  duplicate: boolean;
  ignored?: boolean;
  runId?: string;
}

export interface WebhookInput {
  name: string;
  assistantId: string;
  instruction?: string;
  delivery?: WebhookDelivery;
  groupId?: string | null;
  topicId?: string | null;
  auth?: WebhookAuth;
  enabled?: boolean;
  eventTypes?: string[] | null;
  payloadFilter?: Record<string, string> | null;
  maxPendingRuns?: number | null;
}

export type WebhookPatch = Partial<WebhookInput>;

const MAX_FILTER_DEPTH = 32;

/** 一条路径上所有的值；路上遇到数组就逐个找（除非这一步写的是下标），带递归深度上限防栈溢出。 */
function valuesAt(node: unknown, path: readonly string[], depth = 0): unknown[] {
  if (depth > MAX_FILTER_DEPTH) return [];
  if (!path.length) return Array.isArray(node) ? node : [node];
  const [step, ...rest] = path;
  if (Array.isArray(node)) {
    return /^\d+$/.test(step)
      ? valuesAt(node[Number(step)], rest, depth + 1)
      : node.flatMap((item) => valuesAt(item, path, depth + 1));
  }
  if (node && typeof node === "object" && Object.prototype.hasOwnProperty.call(node, step)) {
    return valuesAt((node as Record<string, unknown>)[step], rest, depth + 1);
  }
  return [];
}

/** 第一个对不上的过滤字段；全都对得上（或者没写过滤）时是 null。 */
export function unmatchedPayloadField(filter: Record<string, string> | undefined, payload: unknown): string | null {
  for (const [field, expected] of Object.entries(filter ?? {})) {
    const want = expected.trim().toLowerCase();
    const found = valuesAt(payload, field.split(".")).some(
      (value) =>
        (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null) &&
        String(value).trim().toLowerCase() === want,
    );
    if (!found) return field;
  }
  return null;
}

/** 给界面看的密钥掩码：固定几颗点，只露最后 4 位（存下来的就是这 4 位，密钥本体不存）。 */
export function maskSecret(tail?: string): string {
  return tail ? `${WEBHOOK_SECRET_PREFIX}••••${tail}` : `${WEBHOOK_SECRET_PREFIX}••••`;
}
