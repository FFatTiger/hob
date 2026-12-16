// 手机长按「选择文字」打开的全屏阅读页：只放单条消息全文，自由滚动、系统原生选字，顶栏左关右「复制全部」。
import { useEffect, useRef, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import { copyText } from "../clipboard.ts";
import { Icon } from "../icons.tsx";
import { useLayerMotion, useLeave } from "../motion.ts";
import { closeTextReader, getState, setNotice, useAppSelect, type TextReaderState } from "../store.ts";
import { Markdown } from "./Markdown.tsx";

export function MessageTextReader({
  reader,
  leaving = false,
  onClose,
}: {
  reader: TextReaderState;
  leaving?: boolean;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);
  const timer = useRef(0);
  useLayerMotion(ref, { kind: "sheet", leaving });

  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    setCopied(false);
    window.clearTimeout(timer.current);
  }, [reader]);

  useEffect(() => {
    if (leaving) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || getState().viewer) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [leaving, onClose]);

  const copyAll = async () => {
    if (!(await copyText(reader.text))) {
      setNotice(t("复制失败：浏览器不允许写入剪贴板"));
      return;
    }
    setCopied(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div
      ref={ref}
      className={`tr${leaving ? " leaving" : ""}`}
      role="dialog"
      aria-modal="true"
      aria-label={t("选择文字")}
    >
      <div className="tr-head">
        <button type="button" className="hob-icon-btn" title={t("关闭")} aria-label={t("关闭")} onClick={onClose}>
          <Icon name="close" size={18} />
        </button>
        <button type="button" className={`hob-btn hob-btn-sm tr-copy${copied ? " copied" : ""}`} onClick={() => void copyAll()}>
          <Icon name={copied ? "check" : "copy"} size={15} />
          {copied ? t("已复制") : t("复制全部")}
        </button>
      </div>
      <div className="tr-body">
        {reader.kind === "assistant" ? (
          <Markdown className="tr-md md" text={reader.text} mentions={reader.mentions} />
        ) : (
          <div className="tr-plain">{reader.text}</div>
        )}
      </div>
    </div>
  );
}

/** 挂在应用顶层：打开一条消息的全屏文字阅读页。 */
export function MessageTextReaderHost() {
  const reader = useAppSelect((s) => s.textReader);
  const presence = useLeave(Boolean(reader), 180);
  const last = useRef<TextReaderState | null>(null);
  if (reader) last.current = reader;
  const shown = reader ?? last.current;
  if (!presence.mounted || !shown) return null;
  return <MessageTextReader reader={shown} leaving={presence.leaving} onClose={closeTextReader} />;
}
