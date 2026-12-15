// 对话流中的系统安全卡：市场应用安装确认卡（AppInstallCard）与应用敏感环境变量安全填写卡（AppEnvCard）。
// 沿用 .hob-card.hc 外壳、.hc-source/.hc-lock 顶栏、暖灰无边框分组与 50/50 底栏，内部复用 AppConfigFieldInput。
import { useEffect, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import type {
  AppEnvCardSpec,
  AppInstallCardSpec,
  CardActionRequest,
  CardRecord,
} from "../../../shared/types.ts";
import { ApiError } from "../api.ts";
import { Icon } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";
import { answerCard, openApp, useAppSelect } from "../store.ts";
import {
  AppConfigFieldInput,
  isConfigValueEmpty,
  normalizeFieldValue,
  validateConfigFieldDraft,
} from "./AppEnvFields.tsx";

interface AppActionCardProps {
  record: CardRecord;
  fresh: boolean;
  itemId?: string;
  onSubmit?: (request: CardActionRequest) => Promise<void> | void;
  bare?: boolean;
  readOnly?: boolean;
  className?: string;
}

function submitFailureText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 409) return error.message || t("卡片已经交过了，这次操作没交上");
    if (error.status === 0) return t("网络断了，请稍后重试");
    return error.message || t("提交失败，请稍后重试");
  }
  return error instanceof Error ? error.message : t("提交失败，请稍后重试");
}

function wrapCard(
  body: React.ReactNode,
  opts: { bare: boolean; fresh: boolean; itemId?: string },
) {
  if (opts.bare) return body;
  return (
    <div className={`hov${opts.fresh ? " enter" : ""}`} data-item-id={opts.itemId}>
      {body}
    </div>
  );
}

// ============================================================================
// 卡片一：市场应用安装确认卡（AppInstallCard）
// ============================================================================

export function AppInstallCard({
  record,
  fresh,
  itemId,
  onSubmit,
  bare = false,
  readOnly = false,
  className = "",
}: AppActionCardProps) {
  const spec: AppInstallCardSpec = record.appInstall!;
  const assistant = useAppSelect((s) => s.assistants.find((a) => a.id === spec.assistantId));
  const installedLive = useAppSelect((s) =>
    spec.installedAppId ? s.apps.find((a) => a.id === spec.installedAppId) : undefined,
  );

  const [values, setValues] = useState<Record<string, unknown>>(() => {
    const init: Record<string, unknown> = {};
    for (const { key, field } of spec.fields) {
      if (field.sensitive) continue;
      if (spec.prefill && Object.hasOwn(spec.prefill, key)) init[key] = spec.prefill[key];
      else if (field.default !== undefined) init[key] = field.default;
    }
    return init;
  });
  const [startAfter, setStartAfter] = useState<boolean>(spec.defaultStart);
  const [showValidation, setShowValidation] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<"install" | "cancel" | null>(null);

  // 切卡或新卡片 id 时重置本地草稿
  useEffect(() => {
    const init: Record<string, unknown> = {};
    for (const { key, field } of spec.fields) {
      if (field.sensitive) continue;
      if (spec.prefill && Object.hasOwn(spec.prefill, key)) init[key] = spec.prefill[key];
      else if (field.default !== undefined) init[key] = field.default;
    }
    setValues(init);
    setStartAfter(spec.defaultStart);
    setShowValidation(false);
    setLocalError(null);
    setSubmitting(null);
  }, [record.id]);

  const isDone = record.status !== "open";
  const isDisabledCard = isDone && (spec.outcome === "cancelled" || spec.outcome === "expired");
  const busy = Boolean(record.processing || submitting);
  const hasSecretField = spec.fields.some(({ field }) => Boolean(field.sensitive));
  const serverErrors = record.feedback?.errors ?? {};
  const serverToast = record.feedback?.toast?.content;
  const unavailableText = record.feedback?.unavailable || (spec.outcome === "expired" ? spec.resultSummary : undefined);

  const localFieldErrors: Record<string, string> = {};
  if (!isDone) {
    for (const { key, field } of spec.fields) {
      const err = validateConfigFieldDraft(field, values[key]);
      if (err) localFieldErrors[key] = err;
    }
  }

  const dispatchAction = async (kind: "install" | "cancel", request: CardActionRequest) => {
    if (busy || isDone || readOnly) return;
    setSubmitting(kind);
    setLocalError(null);
    try {
      if (onSubmit) {
        await onSubmit(request);
      } else {
        const res = await answerCard(record.id, request);
        if (!res.ok) setLocalError(submitFailureText(res.error));
      }
    } catch (error) {
      setLocalError(submitFailureText(error));
    } finally {
      setSubmitting(null);
    }
  };

  const handleInstall = () => {
    if (busy || isDone || readOnly) return;
    setShowValidation(true);
    if (Object.keys(localFieldErrors).length > 0) {
      setLocalError(t("请先补齐或修正标红的配置项"));
      return;
    }
    const config: Record<string, unknown> = {};
    for (const { key, field } of spec.fields) {
      const normalized = normalizeFieldValue(field, values[key]);
      if (normalized !== undefined) config[key] = normalized;
    }
    void dispatchAction("install", {
      action: { kind: "install", text: t("确认安装") },
      button_text: t("确认安装"),
      form_value: { config, start: startAfter },
    });
  };

  const handleCancel = () => {
    void dispatchAction("cancel", {
      action: { kind: "cancel", text: t("取消") },
      button_text: t("取消"),
    });
  };

  const mergedClassName = [
    "b",
    "q",
    "hob-card",
    "hc",
    "app-action-card",
    isDisabledCard ? "hc-disabled" : "",
    bare && fresh ? "enter" : "",
    className,
  ].filter(Boolean).join(" ");

  const cardBody = (
    <div className={mergedClassName} data-app-card="install" data-card-status={record.status} data-card-outcome={spec.outcome ?? ""}>
      <div className="hc-source">
        <Icon name="apps" size={16} />
        <span>{t("Hob · 安装市场应用")}</span>
        {hasSecretField ? (
          <span className="hc-lock">
            <Icon name="lock" size={14} />
            {t("敏感项仅存本机，助手看不到")}
          </span>
        ) : null}
      </div>

      {spec.reason ? <div className="aac-reason">{spec.reason}</div> : null}

      <div className="aac-summary">
        <div className="aac-app-head">
          <div className="aac-app-title-row">
            <span className="aac-app-name">{spec.appName}</span>
            <span className="aac-version">v{spec.version}</span>
            <span className="aac-tag">{spec.web ? t("带网页") : t("后台运行")}</span>
          </div>
          {spec.description ? <div className="aac-app-desc">{spec.description}</div> : null}
        </div>

        <div className="aac-kv-list">
          <div className="aac-kv">
            <span className="k">{t("来源")}</span>
            <span className="v aac-kv-col">
              <span>{spec.official ? t("官方仓库") : `${t("第三方来源")} · ${spec.sourceName}`}</span>
              {!spec.official && (spec.sourceSubtitle || spec.sourceUrl) ? (
                <span className="aac-kv-sub">{spec.sourceSubtitle || spec.sourceUrl}</span>
              ) : null}
            </span>
          </div>
          <div className="aac-kv">
            <span className="k">{t("安装到")}</span>
            <span className="v aac-owner">
              <Avatar assistantId={spec.assistantId} sprite={assistant?.sprite ?? "hob"} size={18} />
              <span>{assistant?.name ?? spec.assistantName}</span>
            </span>
          </div>
          {spec.setup ? (
            <div className="aac-kv aac-kv-cmd">
              <span className="k">{t("准备命令")}</span>
              <span className="v"><code>{spec.setup}</code></span>
            </div>
          ) : null}
          <div className="aac-kv aac-kv-cmd">
            <span className="k">{t("启动命令")}</span>
            <span className="v">{spec.run ? <code>{spec.run}</code> : t("（静态网页）")}</span>
          </div>
        </div>
      </div>

      {!isDone ? (
        <>
          <div className="aac-warn">
            <Icon name="alert" size={15} />
            <span>
              {t("应用和 Hob 以同一个系统用户运行，能读写这台机器上 Hob 能读写的文件，并能调用所在助手的工具。只安装你信得过的来源里的应用。")}
            </span>
          </div>

          {spec.fields.length > 0 ? (
            <div className="aac-section">
              <div className="aac-sec-t">{t("配置项")}</div>
              <div className="aac-form">
                {spec.fields.map(({ key, field }) => (
                  <AppConfigFieldInput
                    key={key}
                    envKey={key}
                    field={field}
                    value={values[key] ?? (field.sensitive ? "" : field.default ?? "")}
                    mode="install"
                    disabled={busy || readOnly}
                    error={(showValidation ? localFieldErrors[key] : undefined) ?? serverErrors[key]}
                    onChange={(next) => {
                      setValues((prev) => ({ ...prev, [key]: next }));
                      setLocalError(null);
                    }}
                  />
                ))}
              </div>
            </div>
          ) : null}

          <div className="aac-toggle-row">
            <span>{t("安装后立即启动")}</span>
            <button
              type="button"
              role="switch"
              aria-label={t("安装后立即启动")}
              aria-checked={startAfter}
              disabled={busy || readOnly}
              className={`tog${startAfter ? "" : " off"}`}
              onClick={() => setStartAfter((v) => !v)}
            />
          </div>

          {(localError || serverToast) ? (
            <div className="badline aac-err" role="alert">{localError ?? serverToast}</div>
          ) : null}

          <div className="aac-actions">
            <button
              type="button"
              className="hob-btn"
              disabled={busy || readOnly}
              onClick={handleCancel}
            >
              {t("取消")}
            </button>
            <button
              type="button"
              className="hob-btn hob-btn-primary"
              disabled={busy || readOnly}
              onClick={handleInstall}
            >
              {busy && submitting !== "cancel" ? <Icon name="spin" size={14} className="spin" /> : null}
              {busy && submitting !== "cancel" ? t("正在安装…") : t("确认安装")}
            </button>
          </div>
        </>
      ) : (
        <>
          {spec.frozenFields?.length ? (
            <div className="aac-frozen">
              {spec.frozenFields.map((item) => (
                <div className="aac-frozen-row" key={item.key}>
                  <span className="aac-frozen-k">
                    <span className="aac-frozen-title">{item.title}</span>
                    {item.title !== item.key ? <code className="app-env-code">{item.key}</code> : null}
                  </span>
                  <span className={`aac-frozen-v${item.sensitive ? " secret" : ""}`}>
                    {item.sensitive ? (
                      item.configured ? (
                        <><Icon name="lock" size={12} /><span>••••••</span></>
                      ) : (
                        <span className="muted">{t("未填写")}</span>
                      )
                    ) : (
                      item.displayValue !== undefined && item.displayValue !== ""
                        ? <span>{item.displayValue}</span>
                        : <span className="muted">{t("未填写")}</span>
                    )}
                  </span>
                </div>
              ))}
            </div>
          ) : null}

          {spec.outcome === "installed" ? (
            <div className="aac-result ok">
              <span className="aac-result-main">
                <Icon name="check" size={15} />
                <span>{spec.startedAfterInstall ? t("已安装并运行") : t("已安装（未启动）")}</span>
              </span>
              {spec.installedAppId ? (
                <button
                  type="button"
                  className="aac-link-btn"
                  onClick={() => openApp(spec.installedAppId!, true)}
                >
                  {t("查看应用")}
                </button>
              ) : null}
            </div>
          ) : spec.outcome === "failed" ? (
            <div className="aac-result bad">
              <span className="aac-result-main">
                <Icon name="alert" size={15} />
                <span>{spec.resultSummary || t("安装未完成")}</span>
              </span>
              {spec.installedAppId && installedLive ? (
                <button
                  type="button"
                  className="aac-link-btn"
                  onClick={() => openApp(spec.installedAppId!, true)}
                >
                  {t("查看应用")}
                </button>
              ) : null}
            </div>
          ) : spec.outcome === "cancelled" ? (
            <div className="aac-result muted">{t("已取消安装")}</div>
          ) : (
            <div className="aac-expired" role="status">
              <Icon name="alert" size={15} />
              <span>{unavailableText || t("本次安装确认已失效，请重新发起。")}</span>
            </div>
          )}
        </>
      )}
    </div>
  );

  return wrapCard(cardBody, { bare, fresh, itemId });
}

// ============================================================================
// 卡片二：应用敏感环境变量安全填写卡（AppEnvCard）
// ============================================================================

export function AppEnvCard({
  record,
  fresh,
  itemId,
  onSubmit,
  bare = false,
  readOnly = false,
  className = "",
}: AppActionCardProps) {
  const spec: AppEnvCardSpec = record.appEnv!;
  const liveApp = useAppSelect((s) => s.apps.find((a) => a.id === spec.appId));
  const assistant = useAppSelect((s) => s.assistants.find((a) => a.id === spec.assistantId));

  const liveRunning = liveApp ? liveApp.status === "running" : spec.wasRunning;
  const liveStatus = liveApp?.status ?? (spec.wasRunning ? "running" : "stopped");

  const [values, setValues] = useState<Record<string, unknown>>(() => {
    const init: Record<string, unknown> = {};
    for (const item of spec.fields) {
      if (!item.field.sensitive) {
        if (item.currentValue !== undefined) init[item.key] = item.currentValue;
        else if (item.field.default !== undefined) init[item.key] = item.field.default;
      }
    }
    return init;
  });
  const [cleared, setCleared] = useState<Set<string>>(() => new Set());
  const [startAfterSave, setStartAfterSave] = useState<boolean>(spec.defaultStartAfterSave);
  const [showValidation, setShowValidation] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<"save" | "cancel" | null>(null);

  useEffect(() => {
    const init: Record<string, unknown> = {};
    for (const item of spec.fields) {
      if (!item.field.sensitive) {
        if (item.currentValue !== undefined) init[item.key] = item.currentValue;
        else if (item.field.default !== undefined) init[item.key] = item.field.default;
      }
    }
    setValues(init);
    setCleared(new Set());
    setStartAfterSave(spec.defaultStartAfterSave);
    setShowValidation(false);
    setLocalError(null);
    setSubmitting(null);
  }, [record.id]);

  const isDone = record.status !== "open";
  const isDisabledCard = isDone && (spec.outcome === "cancelled" || spec.outcome === "expired");
  const busy = Boolean(record.processing || submitting);
  const serverErrors = record.feedback?.errors ?? {};
  const serverToast = record.feedback?.toast?.content;
  const unavailableText = record.feedback?.unavailable || (spec.outcome === "expired" ? spec.resultSummary : undefined);

  const localFieldErrors: Record<string, string> = {};
  if (!isDone) {
    for (const item of spec.fields) {
      const isCleared = cleared.has(item.key);
      if (isCleared) {
        if (item.kind === "declared" && item.field.required && (liveRunning || startAfterSave)) {
          localFieldErrors[item.key] = t("此项为必填");
        }
        continue;
      }
      const err = validateConfigFieldDraft(item.field, values[item.key], {
        configured: item.configured,
        clearing: false,
      });
      if (err) localFieldErrors[item.key] = err;
    }
  }

  const dispatchAction = async (kind: "save" | "cancel", request: CardActionRequest) => {
    if (busy || isDone || readOnly) return;
    setSubmitting(kind);
    setLocalError(null);
    try {
      if (onSubmit) {
        await onSubmit(request);
      } else {
        const res = await answerCard(record.id, request);
        if (!res.ok) setLocalError(submitFailureText(res.error));
      }
    } catch (error) {
      setLocalError(submitFailureText(error));
    } finally {
      setSubmitting(null);
    }
  };

  const primaryLabel = liveRunning
    ? (busy && submitting !== "cancel" ? t("正在保存并重启…") : t("保存并重启"))
    : startAfterSave
      ? (busy && submitting !== "cancel" ? t("正在保存并启动…") : t("保存并启动"))
      : (busy && submitting !== "cancel" ? t("正在保存…") : t("保存"));

  const handleSave = () => {
    if (busy || isDone || readOnly) return;
    setShowValidation(true);
    if (Object.keys(localFieldErrors).length > 0) {
      setLocalError(t("请先补齐或修正标红的配置项"));
      return;
    }
    const submitValues: Record<string, unknown> = {};
    for (const item of spec.fields) {
      if (cleared.has(item.key)) continue;
      if (item.field.sensitive) {
        const raw = values[item.key];
        if (!isConfigValueEmpty(raw)) {
          const normalized = normalizeFieldValue(item.field, raw);
          if (normalized !== undefined) submitValues[item.key] = normalized;
        }
      } else {
        const normalized = normalizeFieldValue(item.field, values[item.key]);
        if (normalized !== undefined) submitValues[item.key] = normalized;
      }
    }
    const btnText = liveRunning ? t("保存并重启") : startAfterSave ? t("保存并启动") : t("保存");
    void dispatchAction("save", {
      action: { kind: "save", text: btnText },
      button_text: btnText,
      form_value: {
        values: submitValues,
        ...(cleared.size ? { cleared: [...cleared] } : {}),
        ...(!liveRunning ? { startAfterSave } : {}),
      },
    });
  };

  const handleCancel = () => {
    void dispatchAction("cancel", {
      action: { kind: "cancel", text: t("取消") },
      button_text: t("取消"),
    });
  };

  const statusText = liveStatus === "running"
    ? t("运行中")
    : liveStatus === "failed"
      ? t("出错")
      : t("已停止");

  const mergedClassName = [
    "b",
    "q",
    "hob-card",
    "hc",
    "app-action-card",
    isDisabledCard ? "hc-disabled" : "",
    bare && fresh ? "enter" : "",
    className,
  ].filter(Boolean).join(" ");

  const cardBody = (
    <div className={mergedClassName} data-app-card="env" data-card-status={record.status} data-card-outcome={spec.outcome ?? ""}>
      <div className="hc-source">
        <Icon name="key" size={16} />
        <span>{t("Hob · 应用环境变量")}</span>
        <span className="hc-lock">
          <Icon name="lock" size={14} />
          {t("内容仅存本机，助手看不到")}
        </span>
      </div>

      {spec.reason ? <div className="aac-reason">{spec.reason}</div> : null}

      <div className="aac-app-bar">
        <div className="aac-app-bar-main">
          <span className="aac-app-name">{spec.appName}</span>
          <code className="app-env-code">{spec.appId}</code>
        </div>
        <div className="aac-app-bar-meta">
          <span className="aac-owner">
            <Avatar assistantId={spec.assistantId} sprite={assistant?.sprite ?? "hob"} size={16} />
            <span>{assistant?.name ?? spec.assistantName}</span>
          </span>
          <span aria-hidden="true">·</span>
          <span className={`app-status ${liveStatus}`}>
            <i aria-hidden="true" />
            {statusText}
          </span>
        </div>
      </div>

      {!isDone ? (
        <>
          <div className="aac-form">
            {spec.fields.map((item) => {
              const isCleared = cleared.has(item.key);
              const isCustom = item.kind === "custom";
              return (
                <AppConfigFieldInput
                  key={item.key}
                  envKey={item.key}
                  field={item.field}
                  value={values[item.key] ?? (item.field.sensitive ? "" : item.currentValue ?? item.field.default ?? "")}
                  configured={item.configured}
                  clearing={isCleared}
                  onToggleClear={
                    item.field.sensitive && item.configured
                      ? () => {
                          setCleared((prev) => {
                            const next = new Set(prev);
                            if (next.has(item.key)) next.delete(item.key);
                            else {
                              next.add(item.key);
                              setValues((cur) => ({ ...cur, [item.key]: "" }));
                            }
                            return next;
                          });
                          setLocalError(null);
                        }
                      : undefined
                  }
                  clearActionLabel={
                    isCustom
                      ? { clear: t("删除"), undo: t("取消删除"), pending: t("保存后删除") }
                      : undefined
                  }
                  extraNote={item.upgradingFromPlain ? t("保存后将转为加密保存并替换原明文值") : undefined}
                  mode="edit"
                  disabled={busy || readOnly}
                  error={(showValidation ? localFieldErrors[item.key] : undefined) ?? serverErrors[item.key]}
                  onChange={(next) => {
                    setValues((prev) => ({ ...prev, [item.key]: next }));
                    if (isCleared && !isConfigValueEmpty(next)) {
                      setCleared((prev) => {
                        const copy = new Set(prev);
                        copy.delete(item.key);
                        return copy;
                      });
                    }
                    setLocalError(null);
                  }}
                />
              );
            })}
          </div>

          {!liveRunning ? (
            <div className="aac-toggle-row">
              <span>{t("保存后启动应用")}</span>
              <button
                type="button"
                role="switch"
                aria-label={t("保存后启动应用")}
                aria-checked={startAfterSave}
                disabled={busy || readOnly}
                className={`tog${startAfterSave ? "" : " off"}`}
                onClick={() => setStartAfterSave((v) => !v)}
              />
            </div>
          ) : null}

          {(localError || serverToast) ? (
            <div className="badline aac-err" role="alert">{localError ?? serverToast}</div>
          ) : null}

          <div className="aac-actions">
            <button
              type="button"
              className="hob-btn"
              disabled={busy || readOnly}
              onClick={handleCancel}
            >
              {t("取消")}
            </button>
            <button
              type="button"
              className="hob-btn hob-btn-primary"
              disabled={busy || readOnly}
              onClick={handleSave}
            >
              {busy && submitting !== "cancel" ? <Icon name="spin" size={14} className="spin" /> : null}
              {primaryLabel}
            </button>
          </div>
        </>
      ) : (
        <>
          {spec.frozenFields?.length ? (
            <div className="aac-frozen">
              {spec.frozenFields.map((item) => (
                <div className="aac-frozen-row" key={item.key}>
                  <span className="aac-frozen-k">
                    <span className="aac-frozen-title">{item.title}</span>
                    {item.title !== item.key ? <code className="app-env-code">{item.key}</code> : null}
                  </span>
                  <span className={`aac-frozen-v${item.sensitive ? " secret" : ""}`}>
                    {item.sensitive ? (
                      item.state === "saved" ? (
                        <><Icon name="lock" size={12} /><span>•••••• · {t("已保存")}</span></>
                      ) : item.state === "kept" ? (
                        <><Icon name="lock" size={12} /><span>•••••• · {t("保持不变")}</span></>
                      ) : item.state === "cleared" ? (
                        <span className="muted">{item.kind === "custom" ? t("已删除") : t("已清空")}</span>
                      ) : (
                        <span className="muted">{t("未填写")}</span>
                      )
                    ) : item.state === "saved" ? (
                      <span>{item.displayValue ?? ""}</span>
                    ) : item.state === "cleared" ? (
                      <span className="muted">{t("已清空")}</span>
                    ) : (
                      <span className="muted">{t("未填写")}</span>
                    )}
                  </span>
                </div>
              ))}
            </div>
          ) : null}

          {spec.outcome === "saved" ? (
            <>
              <div className={`aac-result ${spec.restartError ? "warn" : "ok"}`}>
                <span className="aac-result-main">
                  <Icon name={spec.restartError ? "alert" : "check"} size={15} />
                  <span>{spec.resultSummary || t("配置已保存")}</span>
                </span>
                {liveApp ? (
                  <button
                    type="button"
                    className="aac-link-btn"
                    onClick={() => openApp(liveApp.id, true)}
                  >
                    {t("查看应用")}
                  </button>
                ) : null}
              </div>
              {spec.restartError ? (
                <div className="aac-warn-err" role="alert">
                  <Icon name="alert" size={15} />
                  <span>{spec.restartError}</span>
                </div>
              ) : null}
            </>
          ) : spec.outcome === "cancelled" ? (
            <div className="aac-result muted">{t("已取消")}</div>
          ) : (
            <div className="aac-expired" role="status">
              <Icon name="alert" size={15} />
              <span>{unavailableText || t("本次配置已失效，请重新发起。")}</span>
            </div>
          )}
        </>
      )}
    </div>
  );

  return wrapCard(cardBody, { bare, fresh, itemId });
}
