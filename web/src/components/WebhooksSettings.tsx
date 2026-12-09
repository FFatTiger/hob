// 设置 → Webhook：入站 Webhook 的列表、新建、改、停用、换密钥、删、试跑，以及最近的投递记录。
// 密钥明文只在新建和换密钥的那一次显示，之后只有掩码；地址可以随时复制。
import { useEffect, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import {
  DEFAULT_MAX_PENDING_RUNS,
  MAX_PENDING_RUNS_LIMIT,
  WEBHOOK_EVENT_TYPES_MAX,
} from "../../../shared/webhooks.ts";
import type {
  WebhookAttempt,
  WebhookCredential,
  WebhookCredential as Credential,
  WebhookInput,
  WebhookView,
  WebhooksView,
} from "../../../shared/webhooks.ts";
import { copyText } from "../clipboard.ts";
import type { AssistantSummary } from "../../../shared/types.ts";
import { realApi as api } from "../api.ts";
import {
  createWebhook,
  deleteWebhook,
  patchWebhook,
  rotateWebhookSecret,
  setNotice,
  testWebhook,
  useApp,
} from "../store.ts";
import { Group, PageHead } from "./SettingsParts.tsx";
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

/** 一次性的密钥展示：地址、密钥、curl 示例，都能复制。关掉就不再显示密钥。 */
function CredentialPanel({ credential, onClose }: { credential: Credential; onClose: () => void }) {
  const rows: { label: string; value: string }[] = [
    { label: t("入站地址"), value: credential.url },
    { label: t("密钥（只显示这一次）"), value: credential.secret },
    ...(credential.signingKey ? [{ label: t("签名密钥（HMAC）"), value: credential.signingKey }] : []),
    { label: t("curl 示例"), value: credential.curl },
  ];
  return (
    <Group>
      <div className="lbl">{t("把下面这些填进发送方（手机脚本、GitHub、路由器……），右侧的复制点一下就到手")}</div>
      {rows.map((row) => (
        <div className="row" key={row.label}>
          <div className="lbl sub">{row.label}</div>
          <div className="ctl">
            <code className="mono" style={{ wordBreak: "break-all" }}>{row.value}</code>
            <button className="hob-btn" onClick={() => void copyText(row.value)}>{t("复制")}</button>
          </div>
        </div>
      ))}
      <div className="note">{t("密钥只存了哈希，关掉以后再也看不到，只能换一个。别把它写进聊天记录、文件或截图。")}</div>
      <div className="ctl">
        <button className="hob-btn" onClick={onClose}>{t("收起了")}</button>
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
        auth,
        eventTypes: types.length ? types : null,
        payloadFilter: parseFilter(),
        maxPendingRuns: Number(maxPending) || DEFAULT_MAX_PENDING_RUNS,
      };
      if (!body.name) throw new Error(t("给这条 Webhook 起个名字"));
      if (!body.assistantId) throw new Error(t("选一个助手"));
      if (editing) {
        await patchWebhook(editing.id, body);
        onDone();
      } else {
        onDone(await createWebhook(body));
      }
    } catch (caught) {
      setError(errText(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Group>
      <div className="lbl">{editing ? t("改这条 Webhook") : t("新建一条 Webhook")}</div>
      <div className="row">
        <div className="lbl sub">{t("名字")}</div>
        <div className="ctl"><input value={name} onChange={(e) => setName(e.target.value)} placeholder={t("如「手机脚本结束」")} /></div>
      </div>
      <div className="row">
        <div className="lbl sub">{t("交给哪个助手")}</div>
        <div className="ctl">
          <select value={assistantId} onChange={(e) => setAssistantId(e.target.value)}>
            {assistants.map((assistant) => (
              <option key={assistant.id} value={assistant.id}>{assistant.name}</option>
            ))}
          </select>
        </div>
      </div>
      <div className="row">
        <div className="lbl sub">{t("收到以后做什么")}</div>
        <div className="ctl">
          <select value={delivery} onChange={(e) => setDelivery(e.target.value as "job" | "message")}>
            <option value="job">{t("起一个后台任务")}</option>
            <option value="message">{t("往助手的对话里投一条")}</option>
          </select>
        </div>
      </div>
      <div className="row">
        <div className="lbl sub">{t("说明（给助手看的要做的事）")}</div>
        <div className="ctl">
          <textarea
            rows={4}
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            placeholder={t("留空就让助手自己看内容判断；写清要做什么，比如「读日志判结果，然后推 Bark」")}
          />
        </div>
      </div>
      <div className="row">
        <div className="lbl sub">{t("发送方怎么证明身份")}</div>
        <div className="ctl">
          <select value={auth} onChange={(e) => setAuth(e.target.value as "bearer" | "hmac")}>
            <option value="bearer">{t("密钥放 Authorization: Bearer")}</option>
            <option value="hmac">{t("对正文签名（HMAC-SHA256）")}</option>
          </select>
        </div>
      </div>
      <div className="row">
        <div className="lbl sub">{t("只收这些事件类型（逗号分隔，留空全收）")}</div>
        <div className="ctl"><input value={eventTypes} onChange={(e) => setEventTypes(e.target.value)} placeholder="script.done, script.failed" /></div>
      </div>
      <div className="row">
        <div className="lbl sub">{t("正文过滤（每行 字段=值，点号写路径，留空不过滤）")}</div>
        <div className="ctl">
          <textarea rows={3} value={filterText} onChange={(e) => setFilterText(e.target.value)} placeholder={"status=done\nmeta.script=phone"} />
        </div>
      </div>
      <div className="row">
        <div className="lbl sub">{t("同时没做完的任务最多几个")}</div>
        <div className="ctl"><input type="number" min={1} max={MAX_PENDING_RUNS_LIMIT} value={maxPending} onChange={(e) => setMaxPending(e.target.value)} /></div>
      </div>
      {error ? <div className="note" role="alert">{error}</div> : null}
      <div className="ctl">
        <button className="hob-btn" disabled={busy} onClick={() => void submit()}>{editing ? t("保存") : t("新建")}</button>
        <button className="hob-btn" disabled={busy} onClick={onCancel}>{t("取消")}</button>
      </div>
    </Group>
  );
}

function TriggerRow({ webhook, baseUrl, onChange }: { webhook: WebhookView; baseUrl: string; onChange: () => void }) {
  const [editing, setEditing] = useState(false);
  const [credential, setCredential] = useState<Credential | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const url = `${baseUrl}${webhook.endpointPath}`;
  const act = async (run: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try { await run(); onChange(); }
    catch (caught) { setError(errText(caught)); }
    finally { setBusy(false); }
  };

  if (editing) {
    return <TriggerForm assistants={[]} editing={webhook} onDone={() => { setEditing(false); onChange(); }} onCancel={() => setEditing(false)} />;
  }

  return (
    <>
      <Group>
        <div className="row">
          <div className="lbl">
            {webhook.name}
            <span className="note">
              {webhook.enabled ? t("启用中") : t("已停用")}
              {" · "}
              {webhook.delivery === "job" ? t("起任务") : t("投消息")}
              {" · "}
              {t("{n} 次投递", { n: webhook.deliveryCount })}
              {webhook.pendingRuns ? ` · ${t("{n} 个任务没做完", { n: webhook.pendingRuns })}` : ""}
            </span>
          </div>
          <div className="ctl">
            <button className="hob-btn" disabled={busy} onClick={() => void act(async () => { await testWebhook(webhook.id); setNotice(t("试跑了一次，看任务列表")); })}>{t("试跑")}</button>
            <button className="hob-btn" disabled={busy} onClick={() => void act(() => patchWebhook(webhook.id, { enabled: !webhook.enabled }))}>
              {webhook.enabled ? t("停用") : t("启用")}
            </button>
            <button className="hob-btn" onClick={() => setEditing(true)}>{t("修改")}</button>
            <button className="hob-btn" disabled={busy} onClick={() => void act(async () => { setCredential(await rotateWebhookSecret(webhook.id)); })}>
              {t("换密钥")}
            </button>
            <button
              className="hob-btn"
              disabled={busy}
              onClick={() => {
                if (!confirm(t("删掉「{name}」？发送方会立刻收到 404。", { name: webhook.name }))) return;
                void act(() => deleteWebhook(webhook.id));
              }}
            >
              {t("删除")}
            </button>
          </div>
        </div>
        <div className="row">
          <div className="lbl sub">{t("入站地址")}</div>
          <div className="ctl">
            <code className="mono" style={{ wordBreak: "break-all" }}>{url}</code>
            <button className="hob-btn" onClick={() => void copyText(url)}>{t("复制")}</button>
          </div>
        </div>
        <div className="row">
          <div className="lbl sub">{t("密钥")}</div>
          <div className="ctl"><code className="mono">{webhook.secretMasked}</code><span className="note">{t("只存哈希，换密钥才能拿到新的")}</span></div>
        </div>
        {webhook.eventTypes?.length ? (
          <div className="row">
            <div className="lbl sub">{t("只收这些事件")}</div>
            <div className="ctl"><span className="note">{webhook.eventTypes.join(", ")}</span></div>
          </div>
        ) : null}
        {error ? <div className="note" role="alert">{error}</div> : null}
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
  const [credential, setCredential] = useState<Credential | null>(null);

  const refresh = async () => {
    try {
      setView(await api.webhooks());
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
        actions={view ? <button className="hob-btn" onClick={() => setCreating(true)}>{t("新建 Webhook")}</button> : null}
      />

      {error ? <Group><div className="note" role="alert">{error}</div></Group> : null}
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
          <div className="note">{t("还没有 Webhook。点右上角「新建 Webhook」，建完把地址和密钥填进发送方就行。")}</div>
        </Group>
      ) : null}

      {(view?.webhooks ?? []).map((webhook) => (
        <TriggerRow key={webhook.id} webhook={webhook} baseUrl={view!.baseUrl} onChange={() => void refresh()} />
      ))}

      {recent.length ? (
        <Group>
          <div className="lbl">{t("最近的投递")}</div>
          <div className="note">
            {t("每个地址一分钟最多 {n} 条；没写投递 id 的每次都会跑，带了同一个 id 的只跑一次。", { n: view!.rateLimit })}
          </div>
          {recent.slice(0, 30).map((attempt) => (
            <div className="row" key={attempt.id}>
              <div className="lbl sub">{timeText(attempt.at)}</div>
              <div className="ctl">
                <span className="note">
                  {byId.get(attempt.webhookId)?.name ?? attempt.webhookId}
                  {" · "}
                  {OUTCOME_LABEL[attempt.outcome]?.() ?? attempt.outcome}
                  {" · "}
                  {attempt.status}
                  {attempt.eventName ? ` · ${attempt.eventName}` : ""}
                  {attempt.runId ? ` · ${attempt.runId}` : ""}
                  {attempt.reason ? ` · ${attempt.reason}` : ""}
                </span>
              </div>
            </div>
          ))}
        </Group>
      ) : null}

      <Group>
        <div className="lbl">{t("发送方怎么写")}</div>
        <div className="note">
          {t("往入站地址 POST，密钥放 Authorization: Bearer <密钥>；要签名时用 HMAC-SHA256 的签名密钥对正文算，放 X-Webhook-Signature: sha256=<值>。")}
          {" "}
          {t("去重 id 放 X-Webhook-Id 或 Idempotency-Key，事件类型放 X-Webhook-Event。\n正文最多 {n} KB。", { n: Math.round((view?.maxBodyBytes ?? 262144) / 1024) })}
        </div>
        <div className="note">
          {t("地址里的主机名跟着你打开 Hob 的地址走（反代后面也对）。想固定成别的，设环境变量 HOB_WEBHOOK_BASE_URL 后重启 Hob。")}
        </div>
        <div className="note">
          {t("Hob 自己要能从这个地址收到请求：只在局域网里用时，手机和 Hob 要在同一个网段。")}
        </div>
      </Group>
    </>
  );
}

