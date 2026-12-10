// 设置 → Webhook：入站 Webhook 的列表、新建、改、停用、换密钥、删、试跑，以及最近的投递记录。
// Bearer 密钥仅存单向哈希；HMAC 签名密钥以 0600 权限保存在本机 webhooks.json 中，界面均只在新建、换密钥或切换鉴权方式时展示一次。
import { useEffect, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import type { AssistantSummary } from "../../../shared/types.ts";
import {
  DEFAULT_MAX_PENDING_RUNS,
  MAX_PENDING_RUNS_LIMIT,
  WEBHOOK_EVENT_TYPES_MAX,
} from "../../../shared/webhooks.ts";
import type {
  WebhookAttempt,
  WebhookCredential,
  WebhookInput,
  WebhookView,
  WebhooksView,
} from "../../../shared/webhooks.ts";
import { copyText } from "../clipboard.ts";
import { Icon } from "../icons.tsx";
import {
  createWebhook,
  deleteWebhook,
  loadWebhooks,
  patchWebhook,
  rotateWebhookSecret,
  setNotice,
  testWebhook,
  useApp,
} from "../store.ts";
import { Select } from "./Select.tsx";
import { Group, PageHead, Seg } from "./SettingsParts.tsx";
import { DelayedSkeleton } from "./Skeleton.tsx";

const OUTCOME_LABEL: Record<WebhookAttempt["outcome"], () => string> = {
  accepted: () => t("已收下"),
  duplicate: () => t("重复，已忽略"),
  ignored: () => t("按过滤跳过"),
  rejected: () => t("拒绝"),
};

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function timeText(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  return `${at.getMonth() + 1}/${at.getDate()} ${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

function copyWithNotice(value: string): void {
  void copyText(value).then((ok) => setNotice(ok ? t("已复制") : t("复制失败：浏览器不允许写入剪贴板")));
}

/** 一次性的密钥展示：地址、密钥、curl 示例，都能复制。关掉就不再显示密钥。 */
function CredentialPanel({ credential, onClose }: { credential: WebhookCredential; onClose: () => void }) {
  const isHmac = credential.webhook.auth === "hmac";
  const blocks: { label: string; value: string }[] = [
    { label: t("入站地址"), value: credential.url },
    { label: isHmac ? t("签名密钥（HMAC，只显示这一次）") : t("密钥（只显示这一次）"), value: credential.secret },
    { label: t("curl 示例"), value: credential.curl },
  ];
  return (
    <Group>
      <div className="group-card wh-cred-card">
        <div className="wh-cred-head">
          <div>
            <div className="wh-cred-title">{t("一次性凭据")}</div>
            <div className="wh-cred-sub">{t("把下面这些填进发送方（手机脚本、GitHub、路由器……），右侧点一下即可复制")}</div>
          </div>
          <button type="button" className="hob-btn hob-btn-sm" onClick={onClose}>{t("收起了")}</button>
        </div>
        {blocks.map((block) => (
          <div className="wh-code-block" key={block.label}>
            <div className="wh-code-head">
              <span>{block.label}</span>
              <button
                type="button"
                className="hob-icon-btn"
                title={t("复制")}
                aria-label={t("复制")}
                onClick={() => copyWithNotice(block.value)}
              >
                <Icon name="copy" size={14} />
              </button>
            </div>
            <pre className="wh-code-pre">{block.value}</pre>
          </div>
        ))}
        <div className="note" style={{ margin: 0 }}>
          {isHmac
            ? t("HMAC 签名密钥因服务端验签需要，以 0600 权限保存在本机 webhooks.json 中，界面仅在新建、换密钥或切换鉴权方式时展示这一次。别把它写进聊天记录、文件或截图。")
            : t("Bearer 密钥只存单向哈希，关掉以后再也看不到，只能换一个。别把它写进聊天记录、文件或截图。")}
        </div>
      </div>
    </Group>
  );
}

/** 新建 / 编辑的表单。两件事共用一套字段，提交时按调用的接口走。 */
function TriggerForm({
  assistants,
  editing,
  onDone,
  onCancel,
}: {
  assistants: AssistantSummary[];
  editing?: WebhookView;
  onDone: (credential?: WebhookCredential) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(editing?.name ?? "");
  const [assistantId, setAssistantId] = useState(editing?.assistantId ?? assistants[0]?.id ?? "");
  const [instruction, setInstruction] = useState(editing?.instruction ?? "");
  const [delivery, setDelivery] = useState<"job" | "message">(editing?.delivery ?? "job");
  const [auth, setAuth] = useState<"bearer" | "hmac">(editing?.auth ?? "bearer");
  const [eventTypes, setEventTypes] = useState((editing?.eventTypes ?? []).join(", "));
  const [filterText, setFilterText] = useState(
    Object.entries(editing?.payloadFilter ?? {}).map(([field, value]) => `${field}=${value}`).join("\n"),
  );
  const [maxPending, setMaxPending] = useState(String(editing?.maxPendingRuns ?? DEFAULT_MAX_PENDING_RUNS));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const parseFilter = (): Record<string, string> | null => {
    const out: Record<string, string> = {};
    for (const line of filterText.split("\n")) {
      const text = line.trim();
      if (!text) continue;
      const at = text.indexOf("=");
      if (at <= 0) throw new Error(t("正文过滤每行写成 字段=值，比如 status=done"));
      out[text.slice(0, at).trim()] = text.slice(at + 1).trim();
    }
    return Object.keys(out).length ? out : null;
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const types = eventTypes.split(",").map((item) => item.trim()).filter(Boolean).slice(0, WEBHOOK_EVENT_TYPES_MAX);
      const body: WebhookInput = {
        name: name.trim(),
        assistantId,
        instruction: instruction.trim(),
        delivery,
        // 从「投消息」切回「起任务」时清除旧的群或话题绑定，避免服务端报 400
        ...(editing && delivery === "job" ? { groupId: null, topicId: null } : {}),
        auth,
        eventTypes: types.length ? types : null,
        payloadFilter: parseFilter(),
        maxPendingRuns: Number(maxPending) || DEFAULT_MAX_PENDING_RUNS,
      };
      if (!body.name) throw new Error(t("给这条 Webhook 起个名字"));
      if (!body.assistantId) throw new Error(t("选一个助手"));
      if (editing) {
        const updated = await patchWebhook(editing.id, body);
        onDone(updated.credential);
      } else {
        onDone(await createWebhook(body));
      }
    } catch (caught) {
      setError(errText(caught));
    } finally {
      setBusy(false);
    }
  };

  const assistantOptions = assistants.map((assistant) => ({
    value: assistant.id,
    label: assistant.name,
  }));

  return (
    <Group>
      <div className="formcard wh-form">
        <div className="wh-form-title">{editing ? t("改这条 Webhook") : t("新建一条 Webhook")}</div>

        <div className="lbl">{t("名字")}</div>
        <div className="field">
          <input value={name} disabled={busy} onChange={(e) => setName(e.target.value)} placeholder={t("如「手机脚本结束」")} />
        </div>

        <div className="lbl">{t("交给哪个助手")}</div>
        <Select
          className="wh-select"
          value={assistantId}
          disabled={busy || !assistantOptions.length}
          onChange={setAssistantId}
          options={assistantOptions}
          aria-label={t("交给哪个助手")}
        />

        <div className="lbl">{t("收到以后做什么")}</div>
        <Seg
          items={[
            { key: "job" as const, label: t("起一个后台任务") },
            { key: "message" as const, label: t("往助手的对话里投一条") },
          ]}
          value={delivery}
          disabled={busy}
          onChange={setDelivery}
        />

        <div className="lbl">{t("说明（给助手看的要做的事）")}</div>
        <div className="field">
          <textarea
            rows={4}
            value={instruction}
            disabled={busy}
            onChange={(e) => setInstruction(e.target.value)}
            placeholder={t("留空就让助手自己看内容判断；写清要做什么，比如「读日志判结果，然后推 Bark」")}
          />
        </div>
        <div className="note">{t("收到的内容会交给这个助手处理，它能用自己的全部能力，包括执行命令。别人也能写进内容的来源（比如公开仓库的 issue），在说明里写清只做什么。")}</div>

        <div className="lbl">{t("发送方怎么证明身份")}</div>
        <Seg
          items={[
            { key: "bearer" as const, label: t("密钥放 Authorization: Bearer") },
            { key: "hmac" as const, label: t("对正文签名（HMAC-SHA256）") },
          ]}
          value={auth}
          disabled={busy}
          onChange={setAuth}
        />
        {editing && auth !== editing.auth ? (
          <div className="note">{t("切换鉴权方式后会自动生成新密钥，保存后请更新发送方配置。")}</div>
        ) : null}

        <div className="lbl">{t("只收这些事件类型（逗号分隔，留空全收）")}</div>
        <div className="field">
          <input value={eventTypes} disabled={busy} onChange={(e) => setEventTypes(e.target.value)} placeholder="script.done, script.failed" />
        </div>

        <div className="lbl">{t("正文过滤（每行 字段=值，点号写路径，留空不过滤）")}</div>
        <div className="field">
          <textarea rows={3} value={filterText} disabled={busy} onChange={(e) => setFilterText(e.target.value)} placeholder={"status=done\nmeta.script=phone"} />
        </div>

        <div className="lbl">{t("同时没做完的任务最多几个")}</div>
        <div className="field wh-num-field">
          <input type="number" min={1} max={MAX_PENDING_RUNS_LIMIT} value={maxPending} disabled={busy} onChange={(e) => setMaxPending(e.target.value)} />
        </div>

        <div className="sfoot">
          {error ? <span className="badline" role="alert">{error}</span> : null}
          <span className="sp" />
          <button type="button" className="hob-btn" disabled={busy} onClick={onCancel}>{t("取消")}</button>
          <button type="button" className="hob-btn hob-btn-primary" disabled={busy} onClick={() => void submit()}>
            {editing ? t("保存") : t("新建")}
          </button>
        </div>
      </div>
    </Group>
  );
}

function TriggerRow({
  webhook,
  assistants,
  baseUrl,
  onChange,
}: {
  webhook: WebhookView;
  assistants: AssistantSummary[];
  baseUrl: string;
  onChange: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [credential, setCredential] = useState<WebhookCredential | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const url = `${baseUrl}${webhook.endpointPath}`;
  const assistantName = assistants.find((item) => item.id === webhook.assistantId)?.name ?? webhook.assistantId;

  const act = async (run: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try { await run(); onChange(); }
    catch (caught) { setError(errText(caught)); }
    finally { setBusy(false); }
  };

  if (editing) {
    return (
      <TriggerForm
        assistants={assistants}
        editing={webhook}
        onDone={(rotated) => {
          setEditing(false);
          if (rotated) setCredential(rotated);
          onChange();
        }}
        onCancel={() => setEditing(false)}
      />
    );
  }

  return (
    <>
      <Group>
        <div className="group-card wh-card">
          <div className="wh-card-head">
            <div className="wh-card-title-row">
              <strong className="wh-card-name">{webhook.name}</strong>
              <span className={webhook.enabled ? "wh-badge on" : "wh-badge off"}>
                {webhook.enabled ? t("启用中") : t("已停用")}
              </span>
            </div>
            <div className="wh-card-meta">
              <span>{assistantName}</span>
              <span>·</span>
              <span>{webhook.delivery === "job" ? t("起任务") : t("投消息")}</span>
              <span>·</span>
              <span>{webhook.auth === "hmac" ? "HMAC-SHA256" : "Bearer"}</span>
              <span>·</span>
              <span>{t("{n} 次投递", { n: webhook.deliveryCount })}</span>
              {webhook.pendingRuns ? (
                <>
                  <span>·</span>
                  <span>{t("{n} 个任务没做完", { n: webhook.pendingRuns })}</span>
                </>
              ) : null}
            </div>
          </div>

          <div className="wh-kv-list">
            <div className="wh-kv-row">
              <span className="wh-kv-k">{t("入站地址")}</span>
              <div className="wh-kv-v">
                <code className="wh-mono">{url}</code>
                <button
                  type="button"
                  className="hob-icon-btn"
                  title={t("复制")}
                  aria-label={t("复制")}
                  onClick={() => copyWithNotice(url)}
                >
                  <Icon name="copy" size={14} />
                </button>
              </div>
            </div>

            <div className="wh-kv-row">
              <span className="wh-kv-k">{t("密钥")}</span>
              <div className="wh-kv-v">
                <code className="wh-mono">{webhook.secretMasked}</code>
                <span className="wh-kv-note">
                  {webhook.auth === "hmac"
                    ? t("本机 0600 保存用于验签，界面仅展示一次")
                    : t("只存单向哈希，换密钥才能拿到新的")}
                </span>
              </div>
            </div>

            {webhook.eventTypes?.length ? (
              <div className="wh-kv-row">
                <span className="wh-kv-k">{t("只收这些事件")}</span>
                <div className="wh-kv-v">
                  <span className="wh-mono">{webhook.eventTypes.join(", ")}</span>
                </div>
              </div>
            ) : null}

            {webhook.payloadFilter && Object.keys(webhook.payloadFilter).length ? (
              <div className="wh-kv-row">
                <span className="wh-kv-k">{t("正文过滤")}</span>
                <div className="wh-kv-v">
                  <span className="wh-mono">
                    {Object.entries(webhook.payloadFilter).map(([field, value]) => `${field}=${value}`).join(", ")}
                  </span>
                </div>
              </div>
            ) : null}
          </div>

          <div className="wh-card-actions">
            <button
              type="button"
              className="hob-btn hob-btn-sm"
              disabled={busy}
              onClick={() => void act(async () => {
                await testWebhook(webhook.id);
                setNotice(webhook.delivery === "message" ? t("试跑了一次，看助手对话") : t("试跑了一次，看任务列表"));
              })}
            >
              {t("试跑")}
            </button>
            <button
              type="button"
              className="hob-btn hob-btn-sm"
              disabled={busy}
              onClick={() => void act(() => patchWebhook(webhook.id, { enabled: !webhook.enabled }))}
            >
              {webhook.enabled ? t("停用") : t("启用")}
            </button>
            <button type="button" className="hob-btn hob-btn-sm" onClick={() => setEditing(true)}>
              {t("修改")}
            </button>
            <button
              type="button"
              className="hob-btn hob-btn-sm"
              disabled={busy}
              onClick={() => void act(async () => { setCredential(await rotateWebhookSecret(webhook.id)); })}
            >
              {t("换密钥")}
            </button>
            <button
              type="button"
              className="hob-btn hob-btn-sm hob-btn-danger-quiet wh-delete-btn"
              disabled={busy}
              onClick={() => {
                if (!confirm(t("删掉「{name}」？发送方会立刻收到 404。", { name: webhook.name }))) return;
                void act(() => deleteWebhook(webhook.id));
              }}
            >
              {t("删除")}
            </button>
          </div>

          {error ? <div className="badline wh-card-err" role="alert">{error}</div> : null}
        </div>
      </Group>
      {credential ? <CredentialPanel credential={credential} onClose={() => setCredential(null)} /> : null}
    </>
  );
}

export function WebhooksSection() {
  const s = useApp();
  const assistants = s.assistants;
  const [view, setView] = useState<WebhooksView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [credential, setCredential] = useState<WebhookCredential | null>(null);
  const [guideOpen, setGuideOpen] = useState(false);

  const refresh = async () => {
    try {
      setView(await loadWebhooks());
      setError(null);
    } catch (caught) {
      setError(errText(caught));
    }
  };
  // 这一页开着的时候事件一来就重拉（投递记录会在后台变）
  const tick = s.webhookTick;
  useEffect(() => { void refresh(); }, [tick]);

  const byId = new Map((view?.webhooks ?? []).map((webhook) => [webhook.id, webhook]));
  const recent = view?.attempts ?? [];

  return (
    <>
      <PageHead
        title={t("Webhook")}
        desc={t("别的程序往一个固定地址发一条 JSON，Hob 就按这里的设置给助手起任务或投消息。手机脚本、GitHub、路由器这些都能用。")}
        actions={view && !creating ? (
          <button type="button" className="hob-btn hob-btn-primary" onClick={() => setCreating(true)}>
            {t("新建 Webhook")}
          </button>
        ) : null}
      />

      {error ? (
        <Group>
          <div className="group-card wh-empty">
            <div className="badline" role="alert">{error}</div>
          </div>
        </Group>
      ) : null}
      {!view && !error ? <DelayedSkeleton /> : null}

      {credential ? <CredentialPanel credential={credential} onClose={() => setCredential(null)} /> : null}

      {creating ? (
        <TriggerForm
          assistants={assistants}
          onDone={(created) => {
            setCreating(false);
            if (created) setCredential(created);
            void refresh();
          }}
          onCancel={() => setCreating(false)}
        />
      ) : null}

      {view && !view.webhooks.length && !creating ? (
        <Group>
          <div className="group-card wh-empty">
            <div className="note">{t("还没有 Webhook。点右上角「新建 Webhook」，建完把地址和密钥填进发送方就行。")}</div>
            <button type="button" className="hob-btn hob-btn-primary" onClick={() => setCreating(true)}>
              {t("新建 Webhook")}
            </button>
          </div>
        </Group>
      ) : null}

      {(view?.webhooks ?? []).map((webhook) => (
        <TriggerRow
          key={webhook.id}
          webhook={webhook}
          assistants={assistants}
          baseUrl={view!.baseUrl}
          onChange={() => void refresh()}
        />
      ))}

      {recent.length ? (
        <Group>
          <div className="lbl">{t("最近的投递")}</div>
          <div className="note">
            {t("最多显示最近 100 条。每个地址一分钟最多 {n} 条；没写投递 id 的每次都会跑，带了同一个 id 的只跑一次。", { n: view!.rateLimit })}
          </div>
          <div className="group-card wh-attempts-card">
            {recent.map((attempt) => {
              const details = [attempt.eventName, attempt.runId, attempt.reason].filter(Boolean).join(" · ");
              return (
                <div className="wh-attempt-row" key={attempt.id}>
                  <span className={`wh-outcome ${attempt.outcome}`}>
                    {OUTCOME_LABEL[attempt.outcome]?.() ?? attempt.outcome}
                  </span>
                  <div className="wh-attempt-main">
                    <div className="wh-attempt-top">
                      <span className="wh-attempt-name">{byId.get(attempt.webhookId)?.name ?? attempt.webhookId}</span>
                      <span className="wh-attempt-code">HTTP {attempt.status}</span>
                    </div>
                    {details ? <div className="wh-attempt-sub">{details}</div> : null}
                  </div>
                  <span className="wh-attempt-time">{timeText(attempt.at)}</span>
                </div>
              );
            })}
          </div>
        </Group>
      ) : null}

      <Group>
        <div className="group-card wh-guide-card">
          <button
            type="button"
            className="disclosure-row"
            aria-expanded={guideOpen}
            onClick={() => setGuideOpen((open) => !open)}
          >
            <span className="disclosure-label">{t("发送方怎么写")}</span>
            <Icon name="down" size={14} />
          </button>
          {guideOpen ? (
            <div className="wh-guide-body">
              <div className="note">
                {t("往入站地址 POST，Bearer 模式把密钥放 Authorization: Bearer <密钥>；HMAC 模式用签名密钥对原始请求正文算 HMAC-SHA256，放 X-Webhook-Signature: sha256=<值>。")}
              </div>
              <div className="note">
                {t("Bearer 模式在磁盘上只存单向哈希；HMAC 模式因服务端需验签，将签名密钥以 0600 权限保存在本机 webhooks.json 中，界面仅在新建、换密钥或切换鉴权方式时展示一次。")}
              </div>
              <div className="note">
                {t("去重 id 放 X-Webhook-Id 或 Idempotency-Key，事件类型放 X-Webhook-Event。\n正文最多 {n} KB。", { n: Math.round((view?.maxBodyBytes ?? 262144) / 1024) })}
              </div>
              <div className="note">
                {t("地址里的主机名跟着你打开 Hob 的地址走（反代后面也对）。想固定成别的，设环境变量 HOB_WEBHOOK_BASE_URL 后重启 Hob。")}
              </div>
              <div className="note">
                {t("Hob 自己要能从这个地址收到请求：只在局域网里用时，手机和 Hob 要在同一个网段。")}
              </div>
            </div>
          ) : null}
        </div>
      </Group>
    </>
  );
}
