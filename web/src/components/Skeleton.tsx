import { useEffect, useState } from "react";
import { t } from "../../../shared/i18n.ts";

export type SkeletonKind = "chat" | "cards" | "list" | "detail";

/**
 * 统一加载骨架：300ms 内拿到数据什么都不显示，超过 300ms 再按真实布局出浅底骨架。
 */
export function DelayedSkeleton({
  kind = "list",
  count,
  compact = false,
  delay = 300,
  className,
}: {
  kind?: SkeletonKind;
  count?: number;
  compact?: boolean;
  delay?: number;
  className?: string;
}) {
  const [visible, setVisible] = useState(() => delay <= 0);

  useEffect(() => {
    if (delay <= 0) {
      setVisible(true);
      return;
    }
    setVisible(false);
    const timer = window.setTimeout(() => setVisible(true), delay);
    return () => window.clearTimeout(timer);
  }, [delay, kind]);

  if (!visible) return null;

  const cls = ["hob-sk", `hob-sk-${kind}`, compact ? "compact" : "", className].filter(Boolean).join(" ");

  if (kind === "chat") {
    const n = count ?? 4;
    return (
      <div className={cls} role="status" aria-label={t("正在加载")}>
        {Array.from({ length: n }, (_, i) => {
          const mine = i % 2 === 1;
          return mine ? (
            <div className="hob-sk-msg mine" key={i}>
              <div className="hob-sk-bubble short" />
            </div>
          ) : (
            <div className="hob-sk-msg" key={i}>
              <span className="hob-sk-circle" />
              <div className="hob-sk-bubble-col">
                <div className="hob-sk-bubble wide" />
                <div className="hob-sk-bubble mid" />
              </div>
            </div>
          );
        })}
      </div>
    );
  }

  if (kind === "cards") {
    const n = count ?? 4;
    return (
      <div className={cls} role="status" aria-label={t("正在加载")}>
        {Array.from({ length: n }, (_, i) => (
          <div className="hob-sk-card" key={i}>
            <div className="hob-sk-card-head">
              <span className="hob-sk-square" />
              <div className="hob-sk-lines">
                <span className="hob-sk-bar w-60" />
                <span className="hob-sk-bar w-40" />
              </div>
            </div>
            <span className="hob-sk-bar w-90" />
            <span className="hob-sk-bar w-70" />
          </div>
        ))}
      </div>
    );
  }

  if (kind === "detail") {
    const n = count ?? 2;
    return (
      <div className={cls} role="status" aria-label={t("正在加载")}>
        {Array.from({ length: n }, (_, i) => (
          <div className="hob-sk-group" key={i}>
            <div className="hob-sk-drow">
              <span className="hob-sk-bar w-30" />
              <span className="hob-sk-bar w-50" />
            </div>
            <div className="hob-sk-drow">
              <span className="hob-sk-bar w-40" />
              <span className="hob-sk-bar w-35" />
            </div>
            <div className="hob-sk-drow">
              <span className="hob-sk-bar w-25" />
              <span className="hob-sk-bar w-60" />
            </div>
          </div>
        ))}
      </div>
    );
  }

  const n = count ?? (compact ? 3 : 5);
  return (
    <div className={cls} role="status" aria-label={t("正在加载")}>
      <div className="hob-sk-group">
        {Array.from({ length: n }, (_, i) => (
          <div className="hob-sk-lrow" key={i}>
            <span className="hob-sk-circle sm" />
            <div className="hob-sk-lines">
              <span className={`hob-sk-bar ${i % 2 === 0 ? "w-55" : "w-70"}`} />
              <span className={`hob-sk-bar ${i % 2 === 0 ? "w-35" : "w-45"}`} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
