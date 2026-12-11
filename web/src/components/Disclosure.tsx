import type { ReactNode } from "react";
import { Icon } from "../icons.tsx";
import { useLeave } from "../motion.ts";

/** 全站统一的就地展开行：整行可点，右侧显示数量和线性箭头。默认闭合态不挂载 children，展开时挂载、收起过渡结束后卸载。 */
export function Disclosure({
  label,
  count,
  open,
  onToggle,
  children,
  className = "",
  disabled = false,
  keepMounted = false,
}: {
  label: ReactNode;
  count?: ReactNode;
  open: boolean;
  onToggle: () => void;
  children?: ReactNode | (() => ReactNode);
  className?: string;
  disabled?: boolean;
  keepMounted?: boolean;
}) {
  const presence = useLeave(open, 180);
  const mounted = keepMounted || presence.mounted;

  return (
    <div className={`disclosure${open ? " open" : ""}${className ? ` ${className}` : ""}`}>
      <button
        type="button"
        className="disclosure-row"
        aria-expanded={open}
        disabled={disabled}
        onClick={onToggle}
      >
        <span className="disclosure-label">{label}</span>
        <span className="disclosure-end">
          {count !== undefined ? <span className="disclosure-count">{count}</span> : null}
          <Icon name="down" size={14} className="disclosure-arrow" />
        </span>
      </button>
      {children !== undefined ? (
        <div className={`expand${open ? " open" : ""}`} inert={!open}>
          {mounted ? <div>{typeof children === "function" ? children() : children}</div> : null}
        </div>
      ) : null}
    </div>
  );
}
