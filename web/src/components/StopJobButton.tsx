import { useEffect, useRef, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import { Icon } from "../icons.tsx";
import { stopJob } from "../store.ts";

/** 任务停止按钮：首次点击进入 3 秒内的「确认停止」状态，再次点击才停止，超时或点别处恢复原样。 */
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

  useEffect(() => {
    setConfirming(false);
  }, [jobId]);

  useEffect(() => {
    if (!confirming) return;
    const timer = window.setTimeout(() => setConfirming(false), 3000);
    const onPointerDown = (event: PointerEvent) => {
      if (buttonRef.current && !buttonRef.current.contains(event.target as Node)) {
        setConfirming(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setConfirming(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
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

  if (variant === "composer") {
    return (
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
    );
  }

  return (
    <button
      ref={buttonRef}
      type="button"
      className={`hob-btn hob-btn-sm ${confirming ? "hob-btn-danger confirming" : "hob-btn-danger-quiet"} job-stop`}
      onClick={handleClick}
    >
      <Icon name="stop" size={iconSize} />
      {confirming ? t("确认停止") : t("停止")}
    </button>
  );
}
