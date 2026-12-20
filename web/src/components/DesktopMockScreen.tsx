import { useEffect, useId, useState } from "react";
import { desktopDemoFrame } from "../mock.ts";
import { t } from "../../../shared/i18n.ts";

let startedAt: number | undefined;

/** All mock desktop views share the same clock, including newly opened full-screen views. */
export function useDesktopDemo(enabled: boolean) {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    startedAt ??= Date.now();
    const tick = () => setElapsed(Date.now() - startedAt!);
    tick();
    const timer = window.setInterval(tick, 100);
    return () => window.clearInterval(timer);
  }, [enabled]);
  return desktopDemoFrame(elapsed);
}

/** Explicit mock scene: a fictional reading-list form, with the same coordinates as its cursor. */
export function DesktopMockScreen() {
  const frame = useDesktopDemo(true);
  const clipId = useId();
  const query = t("周末阅读清单");
  const steps = [t("正在打开页面"), t("正在阅读页面"), t("选择输入框"), t("填写阅读主题"), t("向下查看选项"), t("正在刷新页面"), t("正在阅读页面"), t("创建阅读清单"), t("阅读清单已创建"), t("返回上一页"), t("前往下一页"), t("正在阅读页面"), t("演示结束")];
  return <svg className="desktop-shot" viewBox="0 0 1280 800" preserveAspectRatio="xMidYMid meet" aria-label={t("云桌面操作演示")} data-demo-step={frame.step}>
    <defs><clipPath id={clipId}><rect y="82" width="1280" height="718" /></clipPath></defs>
    <rect width="1280" height="800" fill="#f6f7f9" />
    <rect width="1280" height="40" fill="#e4e9f1" />
    <rect x="18" y="8" width="260" height="32" rx="9" fill="#fff" />
    <g fill="#505967" fontSize="16" fontFamily="system-ui, sans-serif">
      <text x="40" y="29">{t("阅读清单")}</text><text x="248" y="29">×</text>
      <rect y="40" width="1280" height="42" fill="#fff" />
      <text x="24" y="68">←</text><text x="62" y="68">→</text><text x="100" y="68">↻</text>
      <rect x="140" y="47" width="1100" height="28" rx="14" fill="#f0f2f5" />
      <text x="162" y="67">reading.example.org/lists/new</text>
    </g>
    <g clipPath={`url(#${clipId})`} fontFamily="system-ui, sans-serif">
      <g className="desktop-demo-page" style={{ transform: `translateY(${frame.scrolled ? -260 : 0}px)` }}>
        <rect x="248" y="122" width="784" height="850" rx="18" fill="#fff" stroke="#e4e7ec" />
        <text x="292" y="184" fill="#182330" fontSize="28" fontWeight="600">{t("准备下一份阅读清单")}</text>
        <text x="292" y="222" fill="#7a8390" fontSize="17">{t("选一个主题，留一点时间给自己。")}</text>
        <text x="292" y="279" fill="#505967" fontSize="18">{t("阅读主题")}</text>
        <rect x="292" y="300" width="696" height="58" rx="10" fill="#fafbfd" stroke={frame.step === 2 || frame.step === 3 ? "#90b9e8" : "#dde2e8"} />
        <text x="312" y="337" fill={frame.typed ? "#182330" : "#a1a9b3"} fontSize="21">{frame.typed ? query.slice(0, Math.ceil(query.length * frame.typed)) : t("输入一个阅读主题")}</text>
        <text x="292" y="419" fill="#505967" fontSize="18">{t("可选分类")}</text>
        {[t("自然与旅行"), t("设计与生活"), t("科学与发现")].map((label, i) => <g key={label}>
          <rect x="292" y={445 + i * 91} width="696" height="72" rx="10" fill="#f8f9fb" />
          <circle cx="324" cy={481 + i * 91} r="10" fill="#fff" stroke="#d5dce5" />
          <text x="350" y={488 + i * 91} fill="#505967" fontSize="20">{label}</text>
        </g>)}
        <text x="292" y="786" fill="#7a8390" fontSize="18">{t("清单会保存在你的书架中。")}</text>
        <rect x="800" y="852" width="188" height="56" rx="12" fill="#263647" />
        <text x="894" y="888" textAnchor="middle" fill="#fff" fontSize="20">{frame.step >= 8 ? t("已创建") : t("创建清单")}</text>
        {frame.step >= 8 ? <text x="292" y="888" fill="#368564" fontSize="20">{t("阅读清单已创建")}</text> : null}
      </g>
    </g>
    <rect x="1266" y={frame.scrolled ? 370 : 98} width="7" height="290" rx="4" fill="#c3c9d1" />
    <rect x="24" y="748" width="390" height="32" rx="16" fill="#e9edf2" />
    <text x="42" y="770" fill="#687585" fontSize="15" fontFamily="system-ui, sans-serif">{t("演示")} · {steps[frame.step]}</text>
  </svg>;
}
