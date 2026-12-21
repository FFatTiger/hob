// 助手设置里的一种行：左边属性名，右边当前值（单行，过长省略），行尾一个淡淡的 ›。
// 点整行进入修改：短文本在行内变成输入框（回车或失焦保存，Esc 取消），长文本和选择类推入一层。
import { useEffect, useRef, useState, type ReactNode } from "react";
import { t } from "../../../shared/i18n.ts";
import { Icon } from "../icons.tsx";

/** 长文本在行里的摘要：第一行有字的那一句。 */
export function firstLine(text?: string): string {
  return (text ?? "").split("\n").map((line) => line.trim()).find(Boolean) ?? "";
}

/** 一行：属性名、当前值、行尾的 ›。没有 onClick 的是只读行（工作目录），不放 ›。 */
export function AttrRow({
  label,
  value,
  placeholder = t("未填写"),
  leading,
  onClick,
  title,
}: {
  label: string;
  value?: string;
  placeholder?: string;
  /** 值前面的小东西（代表色的色点），跟着值一起靠右 */
  leading?: ReactNode;
  onClick?: () => void;
  title?: string;
}) {
  const body = (
    <>
      <span className="k">{label}</span>
      <span className={`v${value ? "" : " muted"}`} title={title ?? (value || undefined)}>
        {leading ? <span className="lead">{leading}</span> : null}
        {value || placeholder}
      </span>
      {onClick ? <Icon name="chev" size={14} className="go" /> : null}
    </>
  );
  return onClick ? (
    <button type="button" className="arow" onClick={onClick}>
      {body}
    </button>
  ) : (
    <div className="arow ro">{body}</div>
  );
}

/** 开关的行：属性名在左，开关在右，没有 ›（点了不换页）。 */
export function AttrToggle({
  label,
  on,
  onToggle,
  icon,
  disabled,
  title,
}: {
  label: string;
  on: boolean;
  onToggle: () => void;
  icon?: ReactNode;
  disabled?: boolean;
  title?: string;
}) {
  return (
    <div className="arow ro">
      <span className="k">
        {icon}
        {label}
      </span>
      <span className="sp" />
      <button
        type="button"
        className={`tog${on ? "" : " off"}`}
        role="switch"
        aria-checked={on}
        aria-label={label}
        title={title ?? (on ? t("关闭") : t("开启"))}
        disabled={disabled}
        onClick={onToggle}
      />
    </div>
  );
}

/** 做一件事的行（归档）：整行可点，行尾和别的行一样带 ›。 */
export function AttrAction({ label, onClick, danger }: { label: string; onClick: () => void; danger?: boolean }) {
  return (
    <button type="button" className={`arow action${danger ? " danger" : ""}`} onClick={onClick}>
      <span className="k">{label}</span>
      <span className="sp" />
      <Icon name="chev" size={14} className="go" />
    </button>
  );
}

/**
 * 短文本的行：点一下，值那一格变成输入框；回车或失焦保存，Esc 取消。
 * action 是输入框旁边的小按钮（标志物的「让模型写」），点了先退出编辑再交给它。
 */
export function AttrText({
  label,
  value,
  placeholder = t("未填写"),
  action,
  disabled,
  onSave,
}: {
  label: string;
  value: string;
  placeholder?: string;
  action?: { label: string; onClick: () => void; disabled?: boolean };
  /** 正在后台改（比如模型正在写）：这一行暂时点不开 */
  disabled?: boolean;
  onSave: (text: string) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(value);
  const cancelled = useRef(false);
  const finished = useRef(false);
  useEffect(() => {
    if (!editing) setText(value);
  }, [value, editing]);

  const finish = (next: string | null) => {
    if (finished.current) return;
    finished.current = true;
    setEditing(false);
    if (next === null || next === value) return;
    void onSave(next).then((ok) => {
      if (!ok) setText(value);
    });
  };

  if (!editing) {
    return (
      <button
        type="button"
        className="arow"
        aria-disabled={disabled || undefined}
        onClick={() => {
          if (disabled) return;
          cancelled.current = false;
          finished.current = false;
          setText(value);
          setEditing(true);
        }}
      >
        <span className="k">{label}</span>
        <span className={`v${value ? "" : " muted"}`} title={value || undefined}>
          {value || placeholder}
        </span>
        {disabled ? null : <Icon name="chev" size={14} className="go" />}
      </button>
    );
  }

  return (
    <div className="arow editing">
      <span className="k">{label}</span>
      <input
        className="ve"
        autoFocus
        aria-label={label}
        value={text}
        placeholder={placeholder}
        onChange={(event) => setText(event.target.value)}
        onBlur={() => finish(cancelled.current ? null : text)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            finish(text);
          }
          if (event.key === "Escape") {
            event.preventDefault();
            cancelled.current = true;
            finish(null);
          }
        }}
      />
      {action ? (
        <button
          type="button"
          className="act"
          disabled={action.disabled}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            finished.current = false;
            finish(null);
            action.onClick();
          }}
        >
          {action.label}
        </button>
      ) : null}
    </div>
  );
}

/** 长文本的编辑页：整页一块输入框，左上角的返回（标题栏那个）离开时保存。 */
export function AttrEditor({
  value,
  placeholder,
  onSave,
}: {
  value: string;
  placeholder?: string;
  onSave: (text: string) => Promise<boolean>;
}) {
  const [text, setText] = useState(value);
  const latest = useRef(text);
  latest.current = text;
  const saved = useRef(value);
  const save = () => {
    const next = latest.current;
    if (next === saved.current) return;
    saved.current = next;
    void onSave(next).then((ok) => {
      if (!ok) saved.current = value;
    });
  };
  // 标题栏的返回、关掉右栏都不一定先走 blur：卸载时把没存的存一次
  useEffect(() => () => {
    if (latest.current !== saved.current) void onSave(latest.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div className="as-edit">
      <textarea
        className="as-edit-text"
        autoFocus
        value={text}
        placeholder={placeholder}
        aria-label={placeholder}
        onChange={(event) => setText(event.target.value)}
        onBlur={save}
      />
    </div>
  );
}

/** 选项列表里的一行：图标（可选）、名字、选中时的勾。 */
export function PickRow({
  label,
  icon,
  checked,
  role,
  onClick,
  disabled,
}: {
  label: string;
  icon?: ReactNode;
  checked?: boolean;
  role?: "radio" | "checkbox";
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className={`pickrow${checked ? " on" : ""}`}
      role={role}
      aria-checked={role ? Boolean(checked) : undefined}
      aria-pressed={role ? undefined : Boolean(checked)}
      onClick={onClick}
      disabled={disabled}
    >
      {icon ? <span className="lead">{icon}</span> : null}
      <span className="nm">{label}</span>
      {checked ? <Icon name="check" size={16} className="yes" /> : null}
    </button>
  );
}
