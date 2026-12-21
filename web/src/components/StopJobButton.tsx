import { useEffect, useRef, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import { Icon } from "../icons.tsx";
import { stopJob } from "../store.ts";

/** 任务停止按钮：首次点击进入「确认停止」状态（不自动超时），提供显式「取消」；再次点击确认停止，Esc 只取消确认并还焦。 */
export function StopJobButton({
  jobId,
  iconSize = 14,
  variant = "card",
}: {
  jobId: string;
  iconSize?: number;
  variant?: "card" | "composer";
}) {
  const [confirming, setConfirming] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const wrapRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    setConfirming(false);
  }, [jobId]);

  useEffect(() => {
    if (!confirming) return;
    const onPointerDown = (event: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setConfirming(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      if (wrapRef.current?.closest("[inert]")) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setConfirming(false);
      buttonRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [confirming]);

  const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (!confirming) {
      setConfirming(true);
      return;
    }
    setConfirming(false);
    void stopJob(jobId);
  };

  const handleCancel = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    setConfirming(false);
    buttonRef.current?.focus({ preventScroll: true });
  };

  if (variant === "composer") {
    return (
      <span ref={wrapRef} className={`jd-stop-group${confirming ? " confirming" : ""}`}>
        <button
          ref={buttonRef}
          type="button"
          className={`sendbtn stop${confirming ? " confirming" : ""}`}
          title={confirming ? t("确认停止") : t("停止")}
          aria-label={confirming ? t("确认停止") : t("停止")}
          onClick={handleClick}
        >
          <Icon name="stop" size={confirming ? 14 : iconSize} />
          {confirming ? <span>{t("确认停止")}</span> : null}
        </button>
        {confirming ? (
          <button
            type="button"
            className="jd-stop-cancel"
            aria-label={t("取消停止")}
            onClick={handleCancel}
          >
            {t("取消")}
          </button>
        ) : null}
      </span>
    );
  }

  return (
    <span ref={wrapRef} className={`job-stop-group${confirming ? " confirming" : ""}`}>
      <button
        ref={buttonRef}
        type="button"
        className={`hob-btn hob-btn-sm ${confirming ? "hob-btn-danger confirming" : "hob-btn-danger-quiet"} job-stop`}
        onClick={handleClick}
      >
        <Icon name="stop" size={iconSize} />
        {confirming ? t("确认停止") : t("停止")}
      </button>
      {confirming ? (
        <button
          type="button"
          className="hob-btn hob-btn-sm job-stop-cancel"
          aria-label={t("取消停止")}
          onClick={handleCancel}
        >
          {t("取消")}
        </button>
      ) : null}
    </span>
  );
}
