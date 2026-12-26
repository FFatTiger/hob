// 设置 → 远程访问：通过本机 Tailscale serve / funnel 或手动填写地址在其他网络中打开 Hob。
import { useEffect, useState } from "react";
import { t, tIn } from "../../../shared/i18n.ts";
import { normalizeRemoteAccessUrl } from "../../../shared/remote-access.ts";
import type { RemoteAccessMode, RemoteAccessView } from "../../../shared/types.ts";
import { Icon } from "../icons.tsx";
import { loadRemoteAccess, setRemoteAccess } from "../store.ts";
import { errText } from "./ChannelBinding.tsx";
import { DialogShell } from "./DialogShell.tsx";
import { ErrorState } from "./ErrorState.tsx";
import { Command, copyCommand, Group, PageHead, Seg } from "./SettingsParts.tsx";
import { DelayedSkeleton } from "./Skeleton.tsx";

function modeDescription(mode: RemoteAccessMode): string {
  switch (mode) {
    case "serve": return t("登录同一个 Tailscale 网络的设备可以打开。");
    case "funnel": return t("任何人都可以打开登录页面，请使用安全的登录密码。");
    case "manual": return t("使用自己的 VPN 或反向代理时，填写从其他网络打开 Hob 的地址。");
    default: return t("只能通过现有地址打开 Hob。");
  }
}

function sameOriginUrl(url: string | undefined): boolean {
  if (!url || typeof location === "undefined") return false;
  try {
    return new URL(url).origin.toLowerCase() === location.origin.toLowerCase();
  } catch {
    return false;
  }
}

function isPlainHttpUrl(raw: string): boolean {
  return /^http:\/\//i.test(raw.trim());
}

export interface RemoteAccessContentProps {
  view: RemoteAccessView | null;
  error: string | null;
  busyMode: RemoteAccessMode | null;
  checking: boolean;
  manualDraft?: boolean;
  manualUrl?: string;
  manualError?: string | null;
  onRefresh: () => void;
  onSelect: (mode: RemoteAccessMode) => void;
  onRetryProblem: () => void;
  onManualUrlChange?: (value: string) => void;
  onSaveManual?: () => void;
}

export function RemoteAccessContent({
  view,
  error,
  busyMode,
  checking,
  manualDraft = false,
  manualUrl,
  manualError = null,
  onRefresh,
  onSelect,
  onRetryProblem,
  onManualUrlChange,
  onSaveManual,
}: RemoteAccessContentProps) {
  const busy = busyMode !== null;
  const activeMode: RemoteAccessMode = manualDraft ? "manual" : (view?.mode ?? "off");
  const isManual = activeMode === "manual";
  const savedManualUrl = view?.mode === "manual" ? (view.url ?? "") : "";
  const inputUrl = manualUrl ?? savedManualUrl;
  const isSavedSame = view?.mode === "manual" && Boolean(savedManualUrl) && inputUrl === savedManualUrl;
  const showHttpWarning = isManual && isPlainHttpUrl(inputUrl);

  return (
    <>
      <PageHead
        title={t("远程访问")}
        desc={t("通过 Tailscale 在其他网络中打开 Hob，也可以填写自己的 VPN 或反向代理地址。")}
      />
      {error ? (
        <ErrorState title={t("远程访问状态加载失败")} error={error} onRetry={onRefresh} />
      ) : !view ? (
        <DelayedSkeleton count={2} />
      ) : (
        <Group>
          <div className="group-card ra-card">
            <div className="ra-mode-row">
              <Seg
                ariaLabel={t("远程访问方式")}
                items={[
                  { key: "off", label: tIn("远程访问的状态", "关闭") },
                  { key: "serve", label: t("仅 Tailscale 网络") },
                  { key: "funnel", label: t("公网") },
                  { key: "manual", label: t("手动填写地址") },
                ]}
                value={activeMode}
                disabled={busy}
                onChange={onSelect}
              />
              {busy ? (
                <span className="ra-busy" role="status">
                  <Icon name="spin" size={14} className="spin" />
                  <span>{busyMode === "off" ? t("正在关闭…") : busyMode === "manual" ? t("正在保存…") : t("正在开启…")}</span>
                </span>
              ) : null}
            </div>

            {isManual ? (
              <>
                <p className="note ra-note">{modeDescription("manual")}</p>
                <form
                  className="ra-manual-form"
                  noValidate
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!isSavedSame) onSaveManual?.();
                  }}
                >
                  <div className="ra-url-row">
                    <input
                      type="url"
                      className="hob-input ra-manual-input"
                      aria-label={t("手动访问地址")}
                      placeholder="https://hob.example.com"
                      value={inputUrl}
                      disabled={busy}
                      onChange={(event) => onManualUrlChange?.(event.target.value)}
                    />
                    {isSavedSame ? (
                      <button
                        type="button"
                        className="hob-btn hob-btn-sm"
                        disabled={busy}
                        onClick={() => copyCommand(savedManualUrl)}
                      >
                        {t("复制")}
                      </button>
                    ) : (
                      <button type="submit" className="hob-btn hob-btn-primary hob-btn-sm" disabled={busy}>
                        {t("保存")}
                      </button>
                    )}
                  </div>
                  {showHttpWarning ? (
                    <p className="note ra-note warn" role="status">
                      {t("http 地址不加密，请只在可信的局域网或 VPN 中使用。")}
                    </p>
                  ) : null}
                  {manualError ? (
                    <div className="err ra-problem" role="alert">
                      <p className="ra-problem-text">{manualError}</p>
                    </div>
                  ) : null}
                </form>
              </>
            ) : view.state === "ready" ? (
              <>
                <p className="note ra-note">{modeDescription(view.mode)}</p>
                {view.mode !== "off" && view.url ? (
                  <div className="ra-url-row">
                    <a className="ra-url" href={view.url} target="_blank" rel="noreferrer">
                      <span>{view.url}</span>
                      <Icon name="out" size={13} />
                    </a>
                    <button type="button" className="hob-btn hob-btn-sm" onClick={() => copyCommand(view.url!)}>
                      {t("复制")}
                    </button>
                  </div>
                ) : null}
              </>
            ) : view.state === "missing" ? (
              <>
                <p className="ra-desc">{t("未找到 Tailscale。请在运行 Hob 的电脑上安装并登录 Tailscale。")}</p>
                <div className="ra-actions">
                  <a className="hob-btn hob-btn-primary" href="https://tailscale.com/download" target="_blank" rel="noreferrer">
                    {t("下载 Tailscale")}
                    <Icon name="out" size={13} />
                  </a>
                  <button type="button" className="hob-btn" disabled={checking} onClick={onRefresh}>
                    {checking ? t("正在检查…") : t("重新检查")}
                  </button>
                </div>
              </>
            ) : view.state === "offline" ? (
              <>
                <p className="ra-desc">{t("Tailscale 未连接。请在运行 Hob 的电脑上登录并连接 Tailscale。")}</p>
                <div className="ra-actions">
                  <button type="button" className="hob-btn hob-btn-primary" disabled={checking} onClick={onRefresh}>
                    {checking ? t("正在检查…") : t("重新检查")}
                  </button>
                </div>
              </>
            ) : (
              <>
                <p className="ra-desc">{t("Hob 运行在容器中。请在主机上安装 Tailscale，并运行以下命令：")}</p>
                {view.hostCommands?.[0] ? <Command value={view.hostCommands[0]} /> : null}
                {view.hostCommands?.[1] ? (
                  <>
                    <p className="note ra-note">{t("应用使用以下命令：")}</p>
                    <Command value={view.hostCommands[1]} />
                  </>
                ) : null}
                <p className="note ra-note">{t("运行后，通过 Tailscale 地址打开 Hob。")}</p>
              </>
            )}
            {view.problem ? (
              <div className="err ra-problem" role="alert">
                <p className="ra-problem-text">{view.problem.text}</p>
                {view.problem.command ? <Command value={view.problem.command} /> : null}
                <div className="ra-actions">
                  {view.problem.link ? (
                    <a className="hob-btn hob-btn-primary hob-btn-sm" href={view.problem.link} target="_blank" rel="noreferrer">
                      {t("前往启用")}
                      <Icon name="out" size={13} />
                    </a>
                  ) : null}
                  <button type="button" className="hob-btn hob-btn-sm" disabled={busy} onClick={onRetryProblem}>
                    {t("重试")}
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        </Group>
      )}
    </>
  );
}

export function RemoteAccessSection() {
  const [view, setView] = useState<RemoteAccessView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [busyMode, setBusyMode] = useState<RemoteAccessMode | null>(null);
  const [lastAttempt, setLastAttempt] = useState<RemoteAccessMode | null>(null);
  const [confirmMode, setConfirmMode] = useState<"funnel" | "off" | "manual" | null>(null);
  const [pendingManualUrl, setPendingManualUrl] = useState<string | null>(null);
  const [manualDraft, setManualDraft] = useState(false);
  const [manualUrl, setManualUrl] = useState("");
  const [manualError, setManualError] = useState<string | null>(null);

  const syncFromView = (next: RemoteAccessView) => {
    setView(next);
    if (next.mode === "manual") {
      setManualUrl(next.url ?? "");
      setManualDraft(false);
      setManualError(null);
    }
  };

  const refresh = async () => {
    setChecking(true);
    setError(null);
    try {
      syncFromView(await loadRemoteAccess());
    } catch (caught) {
      setError(errText(caught));
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  const apply = async (next: RemoteAccessMode, url?: string) => {
    setLastAttempt(next);
    setBusyMode(next);
    setError(null);
    setManualError(null);
    try {
      const saved = await setRemoteAccess(next, url);
      syncFromView(saved);
      if (next !== "manual") {
        setManualDraft(false);
      }
    } catch (caught) {
      const message = errText(caught);
      if (next === "manual") {
        setManualError(message);
      } else {
        setError(message);
      }
    } finally {
      setBusyMode(null);
    }
  };

  const handleSelect = (next: RemoteAccessMode) => {
    if (!view || busyMode !== null) return;
    if (next === "manual") {
      setManualDraft(true);
      setManualError(null);
      if (!manualUrl && view.mode === "manual" && view.url) {
        setManualUrl(view.url);
      }
      return;
    }
    if (next === view.mode) {
      setManualDraft(false);
      setManualError(null);
      return;
    }
    if (next === "funnel" && view.mode !== "funnel") {
      setConfirmMode("funnel");
      return;
    }
    if (next === "off" && (view.mode === "serve" || view.mode === "funnel") && sameOriginUrl(view.url)) {
      setConfirmMode("off");
      return;
    }
    void apply(next);
  };

  const handleSaveManual = () => {
    if (!view || busyMode !== null) return;
    let normalized: string;
    try {
      normalized = normalizeRemoteAccessUrl(manualUrl);
    } catch (caught) {
      setManualError(errText(caught));
      return;
    }
    if ((view.mode === "serve" || view.mode === "funnel") && sameOriginUrl(view.url)) {
      setPendingManualUrl(normalized);
      setConfirmMode("manual");
      return;
    }
    void apply("manual", normalized);
  };

  const retryTarget: RemoteAccessMode = lastAttempt ?? (view?.mode === "off" ? "serve" : (view?.mode ?? "serve"));

  return (
    <>
      <RemoteAccessContent
        view={view}
        error={error}
        busyMode={busyMode}
        checking={checking}
        manualDraft={manualDraft}
        manualUrl={manualUrl}
        manualError={manualError}
        onRefresh={() => void refresh()}
        onSelect={handleSelect}
        onRetryProblem={() => {
          if (retryTarget === "manual") handleSaveManual();
          else void apply(retryTarget);
        }}
        onManualUrlChange={(value) => {
          setManualUrl(value);
          if (manualError) setManualError(null);
        }}
        onSaveManual={handleSaveManual}
      />
      {confirmMode === "funnel" ? (
        <DialogShell
          label={t("开启公网访问")}
          title={t("开启公网访问")}
          onClose={() => setConfirmMode(null)}
          onSubmit={(event) => {
            event.preventDefault();
            setConfirmMode(null);
            void apply("funnel");
          }}
          actions={(
            <>
              <button type="button" className="hob-btn" onClick={() => setConfirmMode(null)}>{t("取消")}</button>
              <button type="submit" className="hob-btn hob-btn-primary">{t("开启公网访问")}</button>
            </>
          )}
        >
          <p className="note">{t("开启后，公网上任何人都能打开 Hob 的登录页面，请确认登录密码足够安全。")}</p>
        </DialogShell>
      ) : confirmMode === "off" ? (
        <DialogShell
          label={t("关闭远程访问")}
          title={t("关闭远程访问")}
          onClose={() => setConfirmMode(null)}
          onSubmit={(event) => {
            event.preventDefault();
            setConfirmMode(null);
            void apply("off");
          }}
          actions={(
            <>
              <button type="button" className="hob-btn" onClick={() => setConfirmMode(null)}>{t("取消")}</button>
              <button type="submit" className="hob-btn hob-btn-danger">{tIn("关掉远程访问", "关闭")}</button>
            </>
          )}
        >
          <p className="note">{t("关闭后，通过该地址打开的 Hob 会断开。")}</p>
        </DialogShell>
      ) : confirmMode === "manual" ? (
        <DialogShell
          label={t("关闭 Tailscale 远程访问")}
          title={t("关闭 Tailscale 远程访问")}
          onClose={() => {
            setConfirmMode(null);
            setPendingManualUrl(null);
          }}
          onSubmit={(event) => {
            event.preventDefault();
            const url = pendingManualUrl;
            setConfirmMode(null);
            setPendingManualUrl(null);
            if (url) void apply("manual", url);
          }}
          actions={(
            <>
              <button
                type="button"
                className="hob-btn"
                onClick={() => {
                  setConfirmMode(null);
                  setPendingManualUrl(null);
                }}
              >
                {t("取消")}
              </button>
              <button type="submit" className="hob-btn hob-btn-danger">{t("保存")}</button>
            </>
          )}
        >
          <p className="note">{t("保存后会关闭当前的 Tailscale 远程访问，通过该地址打开的 Hob 会断开。")}</p>
        </DialogShell>
      ) : null}
    </>
  );
}
