import { useEffect, useRef, useState, type ReactNode } from "react";
import { t } from "../../../../shared/i18n.ts";
import type {
  KiokuConnectionInfo,
  KiokuImportView,
  KiokuTestResult,
  LocalMemoryMigrateResult,
  MemoryConfig,
  MemoryProvider,
} from "../../../../shared/types.ts";
import { Icon } from "../../icons.tsx";
import {
  cancelKiokuDeviceAuth,
  importKioku,
  kiokuImport,
  kiokuTest,
  loadMemory,
  pollKiokuDeviceAuth,
  putKioku,
  saveMemoryProvider,
  startKiokuDeviceAuth,
} from "../../store.ts";
import { DeviceCodeLoginCard } from "../DeviceCodeCard.tsx";
import { Disclosure } from "../Disclosure.tsx";
import { Group, SaveRow } from "../SettingsParts.tsx";
import { LocalMigrateCard } from "./LocalMigrateCard.tsx";
import type { MemoryPanelProps } from "./registry.ts";

const normalizeBase = (value: string) => value.trim().replace(/\/+$/, "");

/** 校验是否为合法的 http/https 地址，供拼装 Kioku 外链使用。 */
export function validKiokuBaseUrl(raw: string | null | undefined): string | null {
  const normalized = normalizeBase(raw ?? "");
  if (!normalized) return null;
  try {
    const parsed = new URL(normalized);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) return null;
    return normalized;
  } catch {
    return null;
  }
}

/** 常规态下在记忆提供者状态行下方展示待整理提醒；部署态固定画在部署卡片内，避免切草稿时跳动。 */
export function renderKiokuStatusExtra(config: MemoryConfig, _shown: MemoryProvider): ReactNode {
  if (config.provider !== "kioku" || !config.kioku.configured || config.kioku.deployed) return null;
  const count = config.kioku.pendingDreamCount ?? 0;
  if (count <= 0) return null;
  const kiokuUrl = validKiokuBaseUrl(config.kioku.baseUrl);
  if (!kiokuUrl) return null;
  return (
    <div className="sline">
      <a className="link" href={`${kiokuUrl}/organize`} target="_blank" rel="noreferrer">
        {t("有 {n} 条待整理记忆，前往 Kioku 整理", { n: count })}
      </a>
    </div>
  );
}

function isConflictFailure(res: { ok: false; error: string; conflict?: boolean }): boolean {
  return Boolean(res.conflict || /已刷新/.test(res.error));
}

export function kiokuTestReason(reason: Exclude<KiokuTestResult, { ok: true }>["reason"]): string {
  switch (reason) {
    case "invalid_url": return t("服务地址无效。");
    case "insecure_http": return t("公网地址必须使用 https，明文 http 仅允许本机或局域网地址。");
    case "missing_key": return t("缺少 API Key。");
    case "invalid_key": return t("API Key 格式无效。");
    case "unauthorized": return t("API Key 被拒绝。");
    case "database_unavailable": return t("Kioku 数据库暂不可用。");
    case "database_failed": return t("Kioku 数据库检查未通过，请检查数据库配置、扩展或主密钥。");
    case "incompatible_api": return t("Kioku 服务版本不兼容。");
    case "redirect": return t("Kioku 服务返回了重定向，请填写最终地址。");
    case "unreachable": return t("无法连接该地址。");
  }
}

function formatPermissions(info: Pick<KiokuConnectionInfo, "canWrite" | "canResolveCredentials">): string | null {
  if (info.canWrite === undefined) return null;
  const parts = [info.canWrite ? t("读写") : t("只读")];
  if (info.canResolveCredentials) parts.push(t("可查看凭据元数据"));
  return parts.join(" · ");
}

function formatAllowedRealms(realms: string[] | null | undefined): string | null {
  if (realms === undefined) return null;
  if (realms === null) return t("全部场域");
  return realms.length ? realms.join(t("、")) : t("无");
}

interface KiokuDeviceFlowState {
  id: string;
  baseUrl: string;
  userCode: string;
  verificationUrl: string;
  expiresAt: string;
  interval: number;
  status: "waiting" | "failed" | "expired";
  error?: string;
  pollTick: number;
}

export function KiokuPanel({ config, selected, busy, setBusy, onConfig, onReload, onError }: MemoryPanelProps) {
  const [baseUrl, setBaseUrl] = useState(() => config.kioku.baseUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  const [connectionDirty, setConnectionDirty] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [tested, setTested] = useState(false);
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [manualError, setManualError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const [deviceFlow, setDeviceFlow] = useState<KiokuDeviceFlowState | null>(null);
  const [deviceStartError, setDeviceStartError] = useState<string | null>(null);
  const activeFlowIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  const [importView, setImportView] = useState<KiokuImportView | null>(null);
  const [pickedProfile, setPickedProfile] = useState<string>("");
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importedNotice, setImportedNotice] = useState(false);

  const [migrateResult, setMigrateResult] = useState<LocalMemoryMigrateResult | null>(null);

  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 3000);
    return () => clearTimeout(timer);
  }, [saved]);

  useEffect(() => {
    if (!connectionDirty) {
      setBaseUrl(config.kioku.baseUrl ?? "");
    }
  }, [config.kioku.baseUrl, config.kioku.keyConfigured, connectionDirty]);

  useEffect(() => {
    setMigrateResult(null);
  }, [config.kioku.baseUrl, config.localMemory.incomplete]);

  // 组件卸载时标记卸载状态，并取消仍在等待中的设备授权流程
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (activeFlowIdRef.current) {
        void cancelKiokuDeviceAuth(activeFlowIdRef.current);
        activeFlowIdRef.current = null;
      }
    };
  }, []);

  // 设备授权轮询：按服务端返回的 interval * 1000 与剩余有效期取最小值串行 setTimeout
  useEffect(() => {
    if (!deviceFlow || deviceFlow.status !== "waiting") return;
    const flowId = deviceFlow.id;
    const expiresAtMs = Date.parse(deviceFlow.expiresAt);
    const remainingMs = Number.isFinite(expiresAtMs) ? Math.max(0, expiresAtMs - Date.now()) : Infinity;
    const baseDelayMs = Math.max(500, deviceFlow.interval * 1000);
    const delayMs = remainingMs === 0 ? 0 : Math.min(baseDelayMs, remainingMs);
    let cancelled = false;

    const timer = window.setTimeout(() => {
      if (cancelled || !mountedRef.current || activeFlowIdRef.current !== flowId) return;
      if (Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now()) {
        activeFlowIdRef.current = null;
        setDeviceFlow((cur) => (cur && cur.id === flowId ? { ...cur, status: "expired", error: t("授权已过期，请重新发起。") } : cur));
        return;
      }
      void pollKiokuDeviceAuth(flowId).then(async (outcome) => {
        if (cancelled || !mountedRef.current || activeFlowIdRef.current !== flowId) return;
        if (!outcome.ok) {
          activeFlowIdRef.current = null;
          setDeviceFlow((cur) => (cur && cur.id === flowId ? { ...cur, status: "failed", error: outcome.error } : cur));
          return;
        }
        const res = outcome.result;
        if (res.status === "pending") {
          if (Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now()) {
            activeFlowIdRef.current = null;
            setDeviceFlow((cur) => (cur && cur.id === flowId ? { ...cur, status: "expired", error: t("授权已过期，请重新发起。") } : cur));
            return;
          }
          setDeviceFlow((cur) => (cur && cur.id === flowId ? { ...cur, pollTick: cur.pollTick + 1 } : cur));
          return;
        }
        activeFlowIdRef.current = null;
        if (res.status === "approved") {
          let nextConfig: MemoryConfig = res.memory;
          if (nextConfig.provider !== "kioku" || !nextConfig.providerExplicit) {
            setBusy(true);
            const switched = await saveMemoryProvider(nextConfig.revision, "kioku");
            setBusy(false);
            if (!mountedRef.current) return;
            if (switched.ok) {
              nextConfig = switched.config;
            } else {
              setDeviceFlow(null);
              setApiKey("");
              setConnectionDirty(false);
              setTested(false);
              setTest(null);
              setManualError(null);
              setDeviceStartError(null);
              onConfig(nextConfig, { keepDraft: true, preserveError: true });
              onError(switched.error);
              if (isConflictFailure(switched)) void onReload({ preserveError: true });
              return;
            }
          }
          if (!mountedRef.current) return;
          setDeviceFlow(null);
          setApiKey("");
          setConnectionDirty(false);
          setTested(false);
          setTest(null);
          setManualError(null);
          setDeviceStartError(null);
          setBaseUrl(nextConfig.kioku.baseUrl ?? "");
          setSaved(true);
          onConfig(nextConfig, { saved: true });
          return;
        }
        if (res.status === "denied") {
          setDeviceFlow((cur) => (cur && cur.id === flowId ? { ...cur, status: "failed", error: t("授权已被拒绝。") } : cur));
        } else if (res.status === "expired") {
          setDeviceFlow((cur) => (cur && cur.id === flowId ? { ...cur, status: "expired", error: t("授权已过期，请重新发起。") } : cur));
        } else if (res.status === "cancelled") {
          setDeviceFlow((cur) => (cur && cur.id === flowId ? null : cur));
        } else {
          setDeviceFlow((cur) => (cur && cur.id === flowId ? { ...cur, status: "failed", error: res.error } : cur));
        }
      });
    }, delayMs);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [deviceFlow?.id, deviceFlow?.status, deviceFlow?.pollTick, deviceFlow?.interval, deviceFlow?.expiresAt]);

  const showMigrate =
    config.kioku.configured &&
    (config.localMemory.remainingCount > 0 || config.localMemory.incomplete === true || migrateResult !== null);

  const handleMigrated = (result: LocalMemoryMigrateResult) => {
    setMigrateResult(result);
    if (result.stopReason === "configuration_changed") return;
    onConfig(
      (prev) => ({ ...prev, localMemory: result.localMemory }),
      { keepDraft: true },
    );
  };

  const runDeployedTest = async () => {
    if (busy) return;
    setBusy(true);
    setTest(null);
    const outcome = await kiokuTest({});
    if (!mountedRef.current) {
      setBusy(false);
      return;
    }
    if (!outcome.ok) {
      setBusy(false);
      setTest({ ok: false, text: outcome.error });
      return;
    }
    if (!outcome.result.ok) {
      setBusy(false);
      setTest({ ok: false, text: kiokuTestReason(outcome.result.reason) });
      return;
    }
    const fresh = await loadMemory();
    setBusy(false);
    if (!mountedRef.current) return;
    if (fresh.ok) onConfig(fresh.config, { keepDraft: fresh.config.provider !== "kioku" });
    setTest({ ok: true, text: t("已连接") });
  };

  // 部署只读态（对齐 DesktopSection 风格）
  if (config.kioku.deployed) {
    const deployedUrl = validKiokuBaseUrl(config.kioku.baseUrl);
    const permsText = formatPermissions(config.kioku);
    const realmsText = formatAllowedRealms(config.kioku.allowedRealms);
    const keyMeta = [config.kioku.keyName, config.kioku.keyPrefix ? `(${config.kioku.keyPrefix})` : ""].filter(Boolean).join(" ");
    return (
      <>
        <Group>
          <div className="note">{t("由部署配置（HOB_KIOKU_URL / HOB_KIOKU_API_KEY）")}</div>
          <div className="formcard">
            <div className="lbl sub">{t("服务地址")}</div>
            <div className="sline mono">{config.kioku.baseUrl || t("未配置")}</div>
            <div className="lbl sub">{t("API Key")}</div>
            <div className="sline">
              {config.kioku.keyConfigured ? (keyMeta ? `${t("已设置")} · ${keyMeta}` : t("已设置")) : t("未设置")}
            </div>
            {permsText ? (
              <>
                <div className="lbl sub">{t("权限")}</div>
                <div className="sline">{permsText}</div>
              </>
            ) : null}
            {realmsText ? (
              <>
                <div className="lbl sub">{t("允许场域")}</div>
                <div className="sline">{realmsText}</div>
              </>
            ) : null}
            {config.kioku.serverVersion ? (
              <>
                <div className="lbl sub">{t("服务端版本")}</div>
                <div className="sline mono">{`v${config.kioku.serverVersion}`}</div>
              </>
            ) : null}
            {deployedUrl && (config.kioku.pendingDreamCount ?? 0) > 0 ? (
              <div className="note">
                <a className="link" href={`${deployedUrl}/organize`} target="_blank" rel="noreferrer">
                  {t("有 {n} 条待整理记忆，前往 Kioku 整理", { n: config.kioku.pendingDreamCount! })}
                </a>
              </div>
            ) : null}
            <div className="ctl">
              <button type="button" className="hob-btn" disabled={busy} onClick={() => void runDeployedTest()}>
                {t("测试连接")}
              </button>
              {deployedUrl ? (
                <a className="hob-btn" href={`${deployedUrl}/memories`} target="_blank" rel="noreferrer">
                  {t("在 Kioku 中管理记忆")}
                  <Icon name="out" size={13} />
                </a>
              ) : null}
              {test ? <span className={test.ok ? "okline" : "badline"} role="status">{test.text}</span> : null}
            </div>
          </div>
        </Group>
        {showMigrate ? (
          <LocalMigrateCard
            key={config.kioku.baseUrl ?? ""}
            localMemory={config.localMemory}
            canWrite={config.kioku.canWrite}
            busy={busy}
            setBusy={setBusy}
            result={migrateResult}
            onMigrated={handleMigrated}
            onClearResult={() => setMigrateResult(null)}
          />
        ) : null}
      </>
    );
  }

  // 常规态
  const deviceWaiting = deviceFlow?.status === "waiting";
  const validUrl = validKiokuBaseUrl(baseUrl);
  const pendingActivate = selected === "kioku" && config.provider !== "kioku";
  // 已保存的 Key 只对已保存的同地址有效；修改地址后需重新填写或重新授权
  const keyKept = config.kioku.keyConfigured && normalizeBase(baseUrl) === normalizeBase(config.kioku.baseUrl ?? "");
  const verified = tested;
  const dirty = pendingActivate || connectionDirty;
  const permsText = formatPermissions(config.kioku);
  const realmsText = formatAllowedRealms(config.kioku.allowedRealms);

  const changeBaseUrl = (next: string) => {
    if (busy || deviceWaiting) return;
    setBaseUrl(next);
    setConnectionDirty(next !== (config.kioku.baseUrl ?? "") || apiKey !== "");
    setTested(false);
    setTest(null);
    setManualError(null);
    setDeviceStartError(null);
    setSaved(false);
    if (deviceFlow && deviceFlow.status !== "waiting") {
      setDeviceFlow(null);
    }
    onError(null);
  };

  const beginDeviceAuth = async () => {
    if (busy) return;
    if (activeFlowIdRef.current) {
      void cancelKiokuDeviceAuth(activeFlowIdRef.current);
      activeFlowIdRef.current = null;
    }
    setBusy(true);
    setDeviceStartError(null);
    setManualError(null);
    onError(null);
    const outcome = await startKiokuDeviceAuth({ baseUrl: baseUrl.trim() });
    setBusy(false);
    if (!mountedRef.current) {
      if (outcome.ok) void cancelKiokuDeviceAuth(outcome.flow.id);
      return;
    }
    if (!outcome.ok) {
      setDeviceStartError(outcome.error);
      return;
    }
    activeFlowIdRef.current = outcome.flow.id;
    setDeviceFlow({
      id: outcome.flow.id,
      baseUrl: outcome.flow.baseUrl,
      userCode: outcome.flow.userCode,
      verificationUrl: outcome.flow.verificationUrl,
      expiresAt: outcome.flow.expiresAt,
      interval: outcome.flow.interval,
      status: "waiting",
      pollTick: 0,
    });
  };

  const handleCancelDeviceAuth = async () => {
    const cur = deviceFlow;
    activeFlowIdRef.current = null;
    setDeviceFlow(null);
    setDeviceStartError(null);
    if (cur && cur.status === "waiting") {
      await cancelKiokuDeviceAuth(cur.id);
    }
  };

  const runManualTest = async () => {
    if (busy || deviceWaiting) return;
    setBusy(true);
    setTest(null);
    setManualError(null);
    const trimmedKey = apiKey.trim();
    const outcome = await kiokuTest({
      baseUrl: baseUrl.trim(),
      ...(trimmedKey ? { apiKey: trimmedKey } : {}),
    });
    setBusy(false);
    if (!mountedRef.current) return;
    if (!outcome.ok) {
      setTest({ ok: false, text: outcome.error });
      return;
    }
    if (outcome.result.ok) {
      setTested(true);
      const summary = [
        t("已连接"),
        outcome.result.canWrite ? t("读写") : t("只读"),
        outcome.result.serverVersion ? `v${outcome.result.serverVersion}` : "",
      ].filter(Boolean).join(" · ");
      setTest({ ok: true, text: summary });
    } else {
      setTest({ ok: false, text: kiokuTestReason(outcome.result.reason) });
    }
  };

  const commitManual = async () => {
    if (busy || deviceWaiting || !dirty) return;
    setBusy(true);
    setManualError(null);
    onError(null);
    const trimmedUrl = baseUrl.trim();
    const trimmedKey = apiKey.trim();
    // fail-closed：未测通不保存也不切换到 Kioku
    if (!verified) {
      const outcome = await kiokuTest({
        baseUrl: trimmedUrl,
        ...(trimmedKey ? { apiKey: trimmedKey } : {}),
      });
      if (!mountedRef.current) {
        setBusy(false);
        return;
      }
      if (!outcome.ok) {
        setBusy(false);
        setManualError(outcome.error);
        return;
      }
      if (!outcome.result.ok) {
        setBusy(false);
        setManualError(kiokuTestReason(outcome.result.reason));
        return;
      }
      setTested(true);
    }
    let current = config;
    if (connectionDirty) {
      const savedConn = await putKioku({
        baseUrl: trimmedUrl,
        ...(trimmedKey ? { apiKey: trimmedKey } : {}),
      });
      if (!mountedRef.current) {
        setBusy(false);
        return;
      }
      if (!savedConn.ok) {
        setBusy(false);
        setManualError(savedConn.error);
        return;
      }
      current = savedConn.config;
    }
    const switched = await saveMemoryProvider(current.revision, "kioku");
    setBusy(false);
    if (!mountedRef.current) return;
    if (!switched.ok) {
      if (isConflictFailure(switched)) {
        onError(switched.error);
        void onReload({ preserveError: true });
      } else {
        setManualError(switched.error);
      }
      return;
    }
    setBaseUrl(switched.config.kioku.baseUrl ?? "");
    setApiKey("");
    setConnectionDirty(false);
    setTested(false);
    setTest(null);
    setSaved(true);
    onConfig(switched.config, { saved: true });
  };

  const resetManual = () => {
    setBaseUrl(config.kioku.baseUrl ?? "");
    setApiKey("");
    setConnectionDirty(false);
    setTested(false);
    setTest(null);
    setManualError(null);
    setDeviceStartError(null);
    void onReload();
  };

  const applyLocalImport = async (profile?: string, options?: { fromInspect?: boolean }) => {
    if (!options?.fromInspect && (busy || deviceWaiting)) return;
    setImporting(true);
    setBusy(true);
    setImportError(null);
    setImportedNotice(false);
    onError(null);
    const imported = await importKioku(profile);
    if (!mountedRef.current) {
      setBusy(false);
      return;
    }
    if (!imported.ok) {
      setImporting(false);
      setBusy(false);
      setImportError(imported.error);
      return;
    }
    setBaseUrl(imported.config.kioku.baseUrl ?? "");
    setApiKey("");
    setConnectionDirty(false);
    setTested(false);
    setTest(null);
    setImportView(null);
    setPickedProfile("");

    let finalConfig = imported.config;
    if (finalConfig.provider !== "kioku" || !finalConfig.providerExplicit) {
      // fail-closed：导入后先测连，通过再显式切到 Kioku
      const check = await kiokuTest({});
      if (!mountedRef.current) {
        setBusy(false);
        return;
      }
      if (!check.ok) {
        setImporting(false);
        setBusy(false);
        setImportError(check.error);
        onConfig(finalConfig, { keepDraft: true });
        return;
      }
      if (!check.result.ok) {
        setImporting(false);
        setBusy(false);
        setImportError(kiokuTestReason(check.result.reason));
        onConfig(finalConfig, { keepDraft: true });
        return;
      }
      const switched = await saveMemoryProvider(finalConfig.revision, "kioku");
      if (!mountedRef.current) {
        setBusy(false);
        return;
      }
      if (!switched.ok) {
        setImporting(false);
        setBusy(false);
        if (isConflictFailure(switched)) {
          onConfig(finalConfig, { keepDraft: true, preserveError: true });
          onError(switched.error);
          void onReload({ preserveError: true });
        } else {
          setImportError(switched.error);
          onConfig(finalConfig, { keepDraft: true });
        }
        return;
      }
      finalConfig = switched.config;
    }

    setImporting(false);
    setBusy(false);
    setImportedNotice(true);
    setSaved(true);
    onConfig(finalConfig, { saved: true });
  };

  const inspectLocalImport = async () => {
    if (busy || deviceWaiting) return;
    setImporting(true);
    setBusy(true);
    setImportError(null);
    setImportedNotice(false);
    const listed = await kiokuImport();
    if (!mountedRef.current) {
      setBusy(false);
      return;
    }
    if (!listed.ok) {
      setImporting(false);
      setBusy(false);
      setImportError(listed.error);
      return;
    }
    const view = listed.view;
    if (!view.found || view.items.length === 0) {
      setImporting(false);
      setBusy(false);
      setImportView(view);
      setPickedProfile("");
      return;
    }
    if (view.items.length === 1 && view.items[0]!.keyPresent) {
      setImportView(view);
      await applyLocalImport(view.items[0]!.profile, { fromInspect: true });
      return;
    }
    setImporting(false);
    setBusy(false);
    setImportView(view);
    const firstUsable = view.items.find((item) => item.keyPresent);
    setPickedProfile(firstUsable?.profile ?? "");
  };

  return (
    <>
      <Group>
        <div className="formcard">
          <div className="lblrow">
            <span className="lbl">{t("服务地址")}</span>
            {validUrl ? (
              <a className="link" href={`${validUrl}/memories`} target="_blank" rel="noreferrer">
                {t("在 Kioku 中管理记忆")}
              </a>
            ) : null}
          </div>
          <div className="field">
            <input
              value={baseUrl}
              placeholder="http://127.0.0.1:18920"
              onChange={(e) => changeBaseUrl(e.target.value)}
              disabled={busy || deviceWaiting}
            />
          </div>

          {config.kioku.configured && !connectionDirty ? (
            <div className="memory-meta">
              {config.kioku.keyName ? <span>{t("密钥：{name}", { name: config.kioku.keyName })}</span> : null}
              {permsText ? <span>{t("权限：{value}", { value: permsText })}</span> : null}
              {realmsText ? <span>{t("允许场域：{value}", { value: realmsText })}</span> : null}
              {config.kioku.serverVersion ? <span className="mono">{`v${config.kioku.serverVersion}`}</span> : null}
            </div>
          ) : null}

          <div className="ctl">
            <button
              type="button"
              className="hob-btn hob-btn-primary"
              disabled={busy || deviceWaiting || baseUrl.trim() === ""}
              onClick={() => void beginDeviceAuth()}
            >
              {t("通过浏览器授权登录")}
            </button>
            {config.kioku.configured && !connectionDirty && config.provider !== "kioku" && !deviceFlow ? (
              <button
                type="button"
                className="hob-btn"
                disabled={busy || deviceWaiting}
                onClick={() => void commitManual()}
              >
                {t("启用 Kioku")}
              </button>
            ) : null}
            {!deviceFlow && deviceStartError ? <span className="badline" role="alert">{deviceStartError}</span> : null}
          </div>

          {!manualOpen && connectionDirty ? (
            <div className="sfoot">
              <span className="note">{t("未保存的修改")}</span>
              <span className="sp" />
              <button type="button" className="hob-btn" onClick={resetManual} disabled={busy || deviceWaiting}>
                {t("取消")}
              </button>
              <button
                type="button"
                className="hob-btn"
                onClick={() => void commitManual()}
                disabled={busy || deviceWaiting || baseUrl.trim() === ""}
              >
                {busy ? t("正在验证…") : t("保存")}
              </button>
            </div>
          ) : null}
          {!manualOpen && manualError ? <div className="badline" role="alert">{manualError}</div> : null}

          <Disclosure
            className="memory-manual"
            label={t("手动填写 API Key")}
            open={manualOpen}
            onToggle={() => setManualOpen((v) => !v)}
          >
            <div className="memory-manual-body">
              <div className="lbl">{t("API Key")}</div>
              <div className="field">
                <input
                  type="password"
                  value={apiKey}
                  placeholder={keyKept ? t("已保存，留空不变") : "kk_…"}
                  onChange={(e) => {
                    const nextKey = e.target.value;
                    setApiKey(nextKey);
                    setConnectionDirty(baseUrl !== (config.kioku.baseUrl ?? "") || nextKey !== "");
                    setTested(false);
                    setTest(null);
                    setManualError(null);
                    setSaved(false);
                    onError(null);
                  }}
                  disabled={busy || deviceWaiting}
                />
              </div>
              <div className="note">{t("API Key 只保存在本机，保存后不再显示。")}</div>
              <SaveRow
                saved={saved && !dirty}
                error={manualError}
                lead={
                  <>
                    <button
                      type="button"
                      className="hob-btn"
                      onClick={() => void runManualTest()}
                      disabled={busy || deviceWaiting || baseUrl.trim() === ""}
                    >
                      {t("测试连接")}
                    </button>
                    {test ? <span className={test.ok ? "okline" : "badline"} role="status">{test.text}</span> : null}
                  </>
                }
              >
                {!manualError && dirty ? <span className="note">{t("未保存的修改")}</span> : null}
                <button type="button" className="hob-btn" onClick={resetManual} disabled={busy || deviceWaiting || !dirty}>
                  {t("取消")}
                </button>
                <button
                  type="button"
                  className="hob-btn hob-btn-primary"
                  onClick={() => void commitManual()}
                  disabled={busy || deviceWaiting || !dirty || baseUrl.trim() === ""}
                >
                  {busy ? t("正在验证…") : t("保存")}
                </button>
              </SaveRow>
            </div>
          </Disclosure>
        </div>
      </Group>

      {deviceFlow ? (
        <Group>
          <DeviceCodeLoginCard
            userCode={deviceFlow.userCode}
            url={deviceFlow.verificationUrl}
            expiresAt={deviceFlow.expiresAt}
            status={deviceFlow.status}
            error={deviceFlow.error}
            actionError={deviceStartError ?? undefined}
            busy={busy}
            verbatimError
            onRestart={() => void beginDeviceAuth()}
            onCancel={() => void handleCancelDeviceAuth()}
          />
        </Group>
      ) : null}

      <Group>
        <div className="lbl">{t("本机配置")}</div>
        <div className="ctl" style={{ gap: 10, flexWrap: "wrap" }}>
          <button
            type="button"
            className="hob-btn"
            onClick={() => void inspectLocalImport()}
            disabled={busy || deviceWaiting}
          >
            {importing ? t("正在导入…") : t("从本机导入")}
          </button>
          {importedNotice ? <span className="okline">{t("已导入本机的连接")}</span> : null}
        </div>
        <div className="note">{t("读取这台电脑上已保存的 Kioku 配置，导入后无需重新填写。")}</div>
        {importView ? <div className="sline">{t("来源：{source}", { source: importView.source })}</div> : null}
        {importView && (!importView.found || importView.items.length === 0) ? (
          <div className="note">{t("未找到可导入的配置。")}</div>
        ) : null}
        {importView && importView.found && (importView.items.length > 1 || (importView.items.length === 1 && !importView.items[0]!.keyPresent)) ? (
          <div className="formcard">
            <div className="plist">
              {importView.items.map((item) => (
                <label key={item.profile}>
                  <input
                    type="radio"
                    name="kioku-import-profile"
                    value={item.profile}
                    checked={pickedProfile === item.profile}
                    disabled={busy || deviceWaiting || !item.keyPresent}
                    onChange={() => setPickedProfile(item.profile)}
                  />
                  <span>
                    {item.profile}
                    {" · "}
                    <span className="mono">{item.baseUrl}</span>
                    {!item.keyPresent ? <span className="memory-profile-meta">{` (${t("无 Key")})`}</span> : null}
                  </span>
                </label>
              ))}
            </div>
            <div className="sfoot">
              <span className="sp" />
              <button type="button" className="hob-btn" disabled={busy} onClick={() => setImportView(null)}>
                {t("取消")}
              </button>
              <button
                type="button"
                className="hob-btn hob-btn-primary"
                disabled={busy || deviceWaiting || !pickedProfile}
                onClick={() => pickedProfile && void applyLocalImport(pickedProfile)}
              >
                {importing ? t("正在导入…") : t("导入所选")}
              </button>
            </div>
          </div>
        ) : null}
        {importError ? <div className="badline" role="alert">{importError}</div> : null}
      </Group>

      {showMigrate ? (
        <LocalMigrateCard
          key={config.kioku.baseUrl ?? ""}
          localMemory={config.localMemory}
          canWrite={config.kioku.canWrite}
          busy={busy || deviceWaiting}
          setBusy={setBusy}
          result={migrateResult}
          onMigrated={handleMigrated}
          onClearResult={() => setMigrateResult(null)}
        />
      ) : null}
    </>
  );
}
