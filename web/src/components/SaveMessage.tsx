import { t } from "../../../shared/i18n.ts";
import { useCallback, useEffect, useState } from "react";

export function useSaveMessage() {
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    if (message !== t("已保存")) return;
    const timer = setTimeout(() => setMessage(null), 3000);
    return () => clearTimeout(timer);
  }, [message]);
  const clearError = useCallback(() => {
    setMessage((current) => (current && current !== t("已保存") ? null : current));
  }, []);
  return [message, setMessage, clearError] as const;
}

export function SaveMessage({ message, toast = false }: { message: string | null; toast?: boolean }) {
  return message ? <span className={`${message === t("已保存") ? "okline" : "badline"}${toast ? " savetoast" : ""}`} role="status">{message}</span> : null;
}
