// 上下文圆环：放在「执行过程」标题右边，表示这段会话当前用掉的上下文窗口比例。
// 悬停 / 点按显示「已用 {n}% 上下文」；会话在压缩时圆环转动，旁边写「正在压缩上下文…」。
import { useState } from "react";
import { t } from "../../../shared/i18n.ts";

/** 拿不到用量（会话还没开、模型没报窗口、刚压缩完）时整块不出现，不显示假数字。 */
export function ContextRing({ percent, spinning }: { percent?: number; spinning?: boolean }) {
  const [showInfo, setShowInfo] = useState(false);
  // 拿不到用量（会话没开、模型没报窗口、刚压缩完）且不在压缩时整块不出现，不显示假数字
  if (percent === undefined && !spinning) return null;
  const radius = 7;
  const circumference = 2 * Math.PI * radius;
  // 拿不到比例又在压缩时用一小段弧当转动指示（不根数字，悬停写的是压缩提示）
  const arcPercent = percent ?? 30;
  const info = t("已用 {n}% 上下文", { n: percent ?? 0 });
  return (
    <span className={`ctx-ring${spinning ? " spinning" : ""}${percent !== undefined && percent >= 75 ? " high" : ""}`}>
      <button
        type="button"
        className="ctx-ring-btn"
        title={spinning ? t("正在压缩上下文…") : info}
        aria-label={spinning ? t("正在压缩上下文…") : info}
        onClick={() => setShowInfo((value) => !value)}
      >
        <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
          <circle className="trk" cx="9" cy="9" r={radius} fill="none" strokeWidth="2.5" />
          <circle
            className="arc"
            cx="9"
            cy="9"
            r={radius}
            fill="none"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeDasharray={`${(circumference * arcPercent) / 100} ${circumference}`}
            transform="rotate(-90 9 9)"
          />
        </svg>
      </button>
      {spinning ? <span className="ctx-note">{t("正在压缩上下文…")}</span> : showInfo ? <span className="ctx-note">{info}</span> : null}
    </span>
  );
}
