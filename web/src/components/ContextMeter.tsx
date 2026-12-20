// 上下文进度条：执行过程页里、步骤列表上面的一行，像能量条一样表示这段会话当前用掉的上下文窗口比例。
// 会话在压缩时进度条流动，右边写「正在压缩上下文…」。
import { t } from "../../../shared/i18n.ts";

/** 拿不到用量（会话还没开、模型没报窗口、刚压缩完）且不在压缩时整行不出现，不显示假数字。 */
export function ContextMeter({ percent, compacting }: { percent?: number; compacting?: boolean }) {
  if (percent === undefined && !compacting) return null;
  const label = compacting ? t("正在压缩上下文…") : t("已用 {n}% 上下文", { n: percent ?? 0 });
  return (
    <div
      className={`ctx-meter${compacting ? " compacting" : ""}${percent !== undefined && percent >= 75 ? " high" : ""}`}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      {...(percent !== undefined ? { "aria-valuenow": percent } : {})}
      title={label}
    >
      <span className="ctx-meter-k">{t("上下文")}</span>
      <span className="ctx-meter-bar"><span className="ctx-meter-fill" style={{ width: `${percent ?? 100}%` }} /></span>
      <span className="ctx-meter-v">{compacting ? t("正在压缩上下文…") : `${percent}%`}</span>
    </div>
  );
}
