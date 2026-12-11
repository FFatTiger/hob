import { useEffect, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import { canShowPushPrompt, currentSubscription, isInChatView, PUSH_PROMPT_DISMISSED, pushSupported } from "../push.ts";
import { connectPush, getState, useAppSelect } from "../store.ts";

let shownInSession = false;
let dismissedInSession = false;

export function resetPushPromptSession() {
  shownInSession = false;
  dismissedInSession = false;
}

export function PushPrompt({ narrow = false }: { narrow?: boolean }) {
  const hasReply = useAppSelect((s) => s.hasAssistantReply);
  const inChat = useAppSelect((s) => isInChatView(s, narrow));
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!inChat) {
      if (shownInSession) dismissedInSession = true;
      setVisible(false);
      return;
    }
    if (!hasReply || dismissedInSession || !pushSupported()) {
      setVisible(false);
      return;
    }
    const dismissed = localStorage.getItem(PUSH_PROMPT_DISMISSED) === "1";
    if (dismissed || Notification.permission === "denied") {
      setVisible(false);
      return;
    }
    let active = true;
    void currentSubscription().then((subscription) => {
      if (!active) return;
      const show = canShowPushPrompt({
        supported: true,
        subscribed: Boolean(subscription),
        permission: Notification.permission,
        dismissed,
        hasReply,
        inChat,
        sessionDismissed: dismissedInSession,
      });
      if (show) shownInSession = true;
      setVisible(show);
    }).catch(() => undefined);
    return () => {
      active = false;
      if (shownInSession && !isInChatView(getState(), narrow)) dismissedInSession = true;
    };
  }, [hasReply, inChat, narrow]);

  if (!visible) return null;

  const enable = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await connectPush();
      if (result.ok) {
        setVisible(false);
        return;
      }
      setError(result.error);
    } finally {
      setBusy(false);
    }
  };

  const dismiss = () => {
    localStorage.setItem(PUSH_PROMPT_DISMISSED, "1");
    setVisible(false);
  };

  return (
    <div className="push-prompt" role="status">
      <div className="push-prompt-main">{t("打开通知：助手需要你回答或已完成时，这台设备会收到提醒")}</div>
      <div className="push-prompt-actions">
        <button className="hob-btn hob-btn-sm hob-btn-primary" onClick={() => void enable()} disabled={busy}>
          {busy ? t("正在打开…") : t("打开")}
        </button>
        <button className="hob-btn hob-btn-sm" onClick={dismiss} disabled={busy}>{t("暂不开启")}</button>
      </div>
      {error ? <div className="push-prompt-error">{error}</div> : null}
    </div>
  );
}
