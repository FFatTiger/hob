import type { MouseEventHandler, ReactNode } from "react";
import { Icon } from "../icons.tsx";

/**
 * 列表行：灰底分组卡片里的一行，左边图标，中间标题和副标题，右边是值或箭头。
 * 有一个组件就够了，各页不再各写一套行；行间不画线，靠一个灰底分组（.hob-group）把它们收在一起。
 */
export function DetailRow({ leading, title, detail, trailing = "›", onClick, className = "", ...data }: { "data-image-path"?: string; "data-image-name"?: string; leading?: ReactNode; title: ReactNode; detail?: ReactNode; trailing?: ReactNode; onClick?: MouseEventHandler<HTMLButtonElement>; className?: string }) {
  const body = <>
    {leading !== undefined ? <span className="hob-row-ic">{leading}</span> : null}
    <span className="hob-row-main">
      <strong className="hob-row-title">{title}</strong>
      {detail !== undefined ? <span className="hob-row-sub">{detail}</span> : null}
    </span>
    {trailing === "›" ? <Icon name="chev" size={15} className="hob-row-chevron" /> : trailing !== undefined && trailing !== null ? <span className="hob-row-value">{trailing}</span> : null}
  </>;
  const classes = `hob-row${className ? ` ${className}` : ""}`;
  return onClick ? <button {...data} type="button" className={classes} onClick={onClick}>{body}</button> : <div className={classes}>{body}</div>;
}
