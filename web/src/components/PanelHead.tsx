import { t } from "../../../shared/i18n.ts";
import type { ReactNode } from "react";
import { Icon } from "../icons.tsx";
import { backPanel, closePanelPages, closeSheet, collapsePanel, useApp } from "../store.ts";

export function CollapsePanelButton() {
  return <button className="hob-icon-btn panel-close" title={t("收起右栏")} aria-label={t("收起右栏")} onClick={collapsePanel}><Icon name="close" size={17} /></button>;
}

/**
 * 右栏的页头：左边是标题，右边只留一个离开这一步的键。
 * 桌面上是「收起右栏」（×），手机上是返回（‹）；同一个头上不同时出现返回和关闭。
 */
export function PanelHead({ title, children, root = false, close = false, className = "" }: { title?: ReactNode; children?: ReactNode; root?: boolean; close?: boolean; className?: string }) {
  const s = useApp();
  // 一个头上只留一个离开这一步的动作：桌面上主界面（根页）是「收起右栏」，
  // 进到下一层换成返回；手机没有「收起」这一步，返回一直在。
  const mobileOnly = root || s.page !== "main";
  return <div className={`panel-head ${className}`}>
    <button className={`hob-icon-btn${mobileOnly ? " panel-mobile-back" : ""}`} title={t("返回")} onClick={root ? closeSheet : backPanel}><Icon name="left" size={18} /></button>
    {title}
    {children}
    {/* 非主界面的覆盖层保留原来的关闭方式。 */}
    {close && s.panelStack.length > 1 && (mobileOnly || s.page === "main") ? <button className={`hob-icon-btn panel-close${s.page === "main" ? " panel-legacy-close" : ""}`} title={t("关闭")} onClick={closePanelPages}><Icon name="close" size={17} /></button> : null}
    {s.page === "main" && mobileOnly ? <CollapsePanelButton /> : null}
  </div>;
}
