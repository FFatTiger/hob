import { useRef, type FormEvent, type PointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { t } from "../../../shared/i18n.ts";
import { Icon } from "../icons.tsx";
import { useModal } from "./use-modal.ts";

export function DialogShell({
  label,
  title,
  className = "",
  showClose = true,
  noValidate = false,
  onClose,
  onSubmit,
  children,
  actions,
}: {
  label: string;
  title: string;
  className?: string;
  showClose?: boolean;
  noValidate?: boolean;
  onClose: () => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  children: ReactNode;
  actions: ReactNode;
}) {
  const maskRef = useRef<HTMLDivElement>(null);
  useModal({ ref: maskRef, active: true, onClose });
  const backdrop = (event: PointerEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) {
      event.preventDefault();
      onClose();
    }
  };
  return createPortal(
    <div ref={maskRef} className="gcreate" role="dialog" aria-modal="true" aria-label={label} onPointerDown={backdrop}>
      <form className={`gcreate-card${className ? ` ${className}` : ""}`} noValidate={noValidate} onSubmit={onSubmit}>
        <div className="gcreate-head">
          <div className="gcreate-title">{title}</div>
          {showClose ? (
            <button type="button" className="hob-icon-btn gcreate-close" aria-label={t("关闭")} title={t("关闭")} onClick={onClose}>
              <Icon name="close" size={16} />
            </button>
          ) : null}
        </div>
        {children}
        <div className="gcreate-acts">{actions}</div>
      </form>
    </div>,
    document.body,
  );
}
