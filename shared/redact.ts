// 密钥脱敏：统一拦截对话时间线、实时流式输出、活动标签、任务过程、历史搜索和投递记录里的 Webhook 密钥。
// 规则：
//   1. 识别所有形如 whsec_<body...> 的密钥（保留末 4 位，替换为 whsec_••••<last4>，幂等）。
//   2. 识别内存里登记的当前活跃密钥集合（即便是非标准前缀也一律遮蔽）。
//   3. 提供流式增量脱敏器，防止密钥跨多个 text_delta 分片被原样推送出去。
import { WEBHOOK_SECRET_PREFIX, maskSecret } from "./webhooks.ts";

/** 至少 12 位载荷的 whsec_ 密钥（系统生成为 48 位 hex；不匹配已脱敏的 whsec_••••1234）。 */
const WEBHOOK_SECRET_PATTERN = /\bwhsec_[A-Za-z0-9_-]{12,}/g;

/** 流式末尾可能尚未吐完的 whsec_ 片段：遇到时暂存直到分界字符或流结束。 */
const TRAILING_WHSEC_PARTIAL = /(?:^|[^A-Za-z0-9_-])(w|wh|whs|whse|whsec|whsec_[A-Za-z0-9_-]*)$/;

const activeSecretProviders = new Set<() => Iterable<string>>();

/** 注册当前活跃密钥集合提供器（WebhookManager 在构造时注册），返回注销函数。 */
export function registerWebhookSecretProvider(provider: () => Iterable<string>): () => void {
  activeSecretProviders.add(provider);
  return () => { activeSecretProviders.delete(provider); };
}

function collectActiveSecrets(): string[] {
  if (!activeSecretProviders.size) return [];
  const unique = new Set<string>();
  for (const provider of activeSecretProviders) {
    try {
      for (const secret of provider()) {
        if (typeof secret === "string" && secret.length >= 8) unique.add(secret);
      }
    } catch {
      // 提供器异常不影响脱敏主路径
    }
  }
  // 长的先替换，防止短子串先破坏长密钥匹配
  return [...unique].sort((a, b) => b.length - a.length);
}

function maskValue(secret: string): string {
  return secret.startsWith(WEBHOOK_SECRET_PREFIX)
    ? maskSecret(secret.slice(-4))
    : "••••••";
}

/** 对单段文本执行 Webhook 密钥脱敏（幂等）。 */
export function redactWebhookSecrets(text: string): string {
  if (!text) return text;
  let out = text;
  for (const secret of collectActiveSecrets()) {
    if (out.includes(secret)) {
      out = out.replaceAll(secret, maskValue(secret));
    }
  }
  out = out.replace(WEBHOOK_SECRET_PATTERN, (match) => maskSecret(match.slice(-4)));
  return out;
}

/** 深度脱敏普通对象/数组中的字符串（不修改原对象）。 */
export function redactDeep<T>(value: T, depth = 0): T {
  if (typeof value === "string") return redactWebhookSecrets(value) as T;
  if (depth > 16 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    let changed = false;
    const mapped = value.map((item) => {
      const next = redactDeep(item, depth + 1);
      if (next !== item) changed = true;
      return next;
    });
    return (changed ? mapped : value) as T;
  }
  const record = value as Record<string, unknown>;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) {
    const next = redactDeep(item, depth + 1);
    if (next !== item) changed = true;
    out[key] = next;
  }
  return (changed ? out : value) as T;
}

/** 计算流式缓冲区末尾需要暂存的长度（避免跨分片吐出未闭合密钥）。 */
function holdbackLength(raw: string): number {
  let hold = 0;
  const whMatch = TRAILING_WHSEC_PARTIAL.exec(raw);
  if (whMatch?.[1]) hold = Math.max(hold, whMatch[1].length);
  for (const secret of collectActiveSecrets()) {
    const maxCheck = Math.min(secret.length - 1, raw.length);
    for (let len = maxCheck; len >= 2; len -= 1) {
      if (raw.endsWith(secret.slice(0, len))) {
        hold = Math.max(hold, len);
        break;
      }
    }
  }
  return hold;
}

/**
 * 流式脱敏器：一边接 text_delta 一边输出安全的脱敏增量。
 * 只有末尾恰好出现 whsec_ 或已知密钥前缀时才短暂扣留，常规文本零延迟。
 */
export function createStreamRedactor(): { push: (delta: string) => string; flush: () => string } {
  let raw = "";
  let committedRaw = 0;

  return {
    push(delta: string): string {
      if (!delta) return "";
      raw += delta;
      const hold = holdbackLength(raw);
      const safeEnd = Math.max(committedRaw, raw.length - hold);
      if (safeEnd <= committedRaw) return "";
      const chunk = raw.slice(committedRaw, safeEnd);
      committedRaw = safeEnd;
      return redactWebhookSecrets(chunk);
    },
    flush(): string {
      if (committedRaw >= raw.length) return "";
      const rest = raw.slice(committedRaw);
      committedRaw = raw.length;
      return redactWebhookSecrets(rest);
    },
  };
}
