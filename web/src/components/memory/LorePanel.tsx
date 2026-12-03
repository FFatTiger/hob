import { useEffect, useState } from "react";
import { t } from "../../../../shared/i18n.ts";
import type { LoreTestResult, MemoryConfig } from "../../../../shared/types.ts";
import { importLore, loadLoreImport, saveMemoryLore, saveMemoryProvider, testMemoryLore } from "../../store.ts";
import { Group, SaveRow, Seg } from "../SettingsParts.tsx";
import type { MemoryPanelProps } from "./registry.ts";

const LORE_SAAS = "https://api.loremem.com";
/** 注册 / 登录入口：Token 小标题右边那个链接。 */
const LORE_LINKS = { saas: "https://app.loremem.com/login" };

const DEPLOYMENTS: { key: "saas" | "self" }[] = [{ key: "saas" }, { key: "self" }];
function deploymentLabel(key: "saas" | "self"): string {
  return key === "saas" ? t("Lore 云服务") : t("自部署");
}

function loreTestReason(reason: Exclude<LoreTestResult, { ok: true }>["reason"]): string {
  switch (reason) {
    case "invalid_url": return t("服务地址无效。");
    case "insecure_http": return t("公网地址必须使用 https，明文 http 仅允许本机或局域网地址。");
    case "missing_token": return t("缺少 API Token。");
    case "unauthorized": return t("API Token 被拒绝。");
    case "unreachable": return t("无法连接该地址。");
  }
}

const normalizeBase = (value: string) => value.trim().replace(/\/+$/, "");

/** 部署方式：已存的地址等于云服务（或还没配）就是云服务。 */
function deploymentOf(baseUrl: string | null): "saas" | "self" {
  return baseUrl === null || normalizeBase(baseUrl) === LORE_SAAS ? "saas" : "self";
}

export function LorePanel({ config, selected, busy, setBusy, onConfig, onReload, onError }: MemoryPanelProps) {
  const [deployment, setDeployment] = useState<"saas" | "self">(() => deploymentOf(config.lore.baseUrl));
  const [baseUrl, setBaseUrl] = useState(() => config.lore.baseUrl ?? LORE_SAAS);
  const [token, setToken] = useState("");
  const [connectionDirty, setConnectionDirty] = useState(false);
  const [tested, setTested] = useState(false);
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [loreSource, setLoreSource] = useState<{ source: string; found: boolean } | null>(null);
  const [loreImportError, setLoreImportError] = useState<string | null>(null);
  const [loreImported, setLoreImported] = useState(false);

  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 3000);
    return () => clearTimeout(timer);
  }, [saved]);

  const syncFromConfig = (next: MemoryConfig) => {
    setDeployment(deploymentOf(next.lore.baseUrl));
    setBaseUrl(next.lore.baseUrl ?? LORE_SAAS);
    setToken("");
    setConnectionDirty(false);
    setTested(false);
    setTest(null);
    setError(null);
  };

  useEffect(() => {
    if (!connectionDirty) {
      setDeployment(deploymentOf(config.lore.baseUrl));
      setBaseUrl(config.lore.baseUrl ?? LORE_SAAS);
    }
  }, [config.lore.baseUrl, config.lore.tokenConfigured, connectionDirty]);

  const pendingActivate = selected === "lore" && config.provider !== "lore";
  // 存的 Token 只对存的地址生效：换了地址就要重新填
  const tokenKept = config.lore.tokenConfigured && normalizeBase(baseUrl) === normalizeBase(config.lore.baseUrl ?? "");
  const verified = pendingActivate && !connectionDirty ? config.lore.configured : tested;
  const dirty = pendingActivate || connectionDirty;

  const edit = (fn: () => void) => {
    if (busy) return;
    fn();
    setConnectionDirty(true);
    setTested(false);
    setTest(null);
    setError(null);
    setSaved(false);
    onError(null);
  };

  const chooseDeployment = (next: "saas" | "self") =>
    edit(() => {
      setDeployment(next);
      setBaseUrl(next === "saas" ? LORE_SAAS : deploymentOf(config.lore.baseUrl) === "self" ? config.lore.baseUrl ?? "" : "");
    });

  /** 从本机导入 Lore 连接：只读本机那份配置，写进 Hob 自己的。 */
  const importFromLocal = async () => {
    if (busy) return;
    setBusy(true);
    setLoreImportError(null);
    setLoreImported(false);
    const listed = await loadLoreImport();
    if (!listed.ok) {
      setBusy(false);
      setLoreImportError(listed.error);
      return;
    }
    setLoreSource({ source: listed.view.source, found: listed.view.found });
    if (!listed.view.found) {
      setBusy(false);
      return;
    }
    const result = await importLore();
    setBusy(false);
    if (!result.ok) {
      setLoreImportError(result.error);
      return;
    }
    syncFromConfig(result.config);
    onConfig(result.config, { keepDraft: result.config.provider !== "lore" });
    setLoreImported(true);
  };

  const runTest = async () => {
    if (busy) return;
    setBusy(true);
    setTest(null);
    const body = { baseUrl: baseUrl.trim(), ...(token ? { token } : {}) };
    const outcome = await testMemoryLore(body);
    setBusy(false);
    if (!outcome.ok) {
      setTest({ ok: false, text: outcome.error });
      return;
    }
    if (outcome.result.ok) {
      setTested(true);
      setTest({ ok: true, text: t("已连接") });
    } else {
      setTest({ ok: false, text: loreTestReason(outcome.result.reason) });
    }
  };

  const commit = async () => {
    if (busy || !dirty) return;
    setBusy(true);
    setError(null);
    onError(null);
    if (!verified) {
      const outcome = await testMemoryLore({ baseUrl: baseUrl.trim(), ...(token ? { token } : {}) });
      if (!outcome.ok) {
        setBusy(false);
        setError(outcome.error);
        return;
      }
      if (!outcome.result.ok) {
        setBusy(false);
        setError(loreTestReason(outcome.result.reason));
        return;
      }
      setTested(true);
    }
    let current = config;
    if (connectionDirty) {
      const connection = await saveMemoryLore({ baseUrl: baseUrl.trim(), ...(token ? { token } : {}) });
      if (!connection.ok) {
        setBusy(false);
        setError(connection.error);
        return;
      }
      current = connection.config;
    }
    const result = await saveMemoryProvider(current.revision, "lore");
    setBusy(false);
    if (!result.ok) {
      // 被别处改过：保留错误提示到外层 MemorySection 并刷新，避免面板卸载吞掉报错
      if (result.conflict || /已刷新/.test(result.error)) {
        onError(result.error);
        void onReload({ preserveError: true });
      } else {
        setError(result.error);
      }
      return;
    }
    syncFromConfig(result.config);
    setSaved(true);
    onConfig(result.config, { saved: true });
  };

  return (
    <>
      <Group>
        <div className="formcard">
          <div className="lbl">{t("部署方式")}</div>
          <Seg items={DEPLOYMENTS.map((item) => ({ ...item, label: deploymentLabel(item.key) }))} value={deployment} onChange={chooseDeployment} disabled={busy} />
          <div className="lbl">{t("服务地址")}</div>
          {deployment === "saas" ? (
            <div className="field ro">{LORE_SAAS}</div>
          ) : (
            <div className="field">
              <input
                value={baseUrl}
                placeholder={t("自部署地址示例")}
                onChange={(e) => edit(() => setBaseUrl(e.target.value))}
                disabled={busy}
              />
            </div>
          )}
          <div className="lblrow">
            <span className="lbl">{t("Token")}</span>
            <a className="link" href={LORE_LINKS.saas} target="_blank" rel="noreferrer">
              {t("注册 / 登录 Lore")}
            </a>
          </div>
          <div className="field">
            <input
              type="password"
              value={token}
              placeholder={tokenKept ? t("已保存，留空不变") : "lm_…"}
              onChange={(e) => edit(() => setToken(e.target.value))}
              disabled={busy}
            />
          </div>
          <SaveRow
            saved={saved && !dirty}
            error={error}
            lead={
              <>
                <button className="hob-btn" onClick={() => void runTest()} disabled={busy || baseUrl.trim() === ""}>
                  {t("测试连接")}
                </button>
                {test ? <span className={test.ok ? "okline" : "badline"}>{test.text}</span> : null}
              </>
            }
          >
            {!error && dirty ? <span className="note">{t("未保存的修改")}</span> : null}
            <button
              className="hob-btn"
              onClick={() => {
                syncFromConfig(config);
                void onReload();
              }}
              disabled={busy || !dirty}
            >
              {t("取消")}
            </button>
            <button className="hob-btn hob-btn-primary" onClick={() => void commit()} disabled={busy || !dirty}>
              {busy ? t("正在验证…") : t("保存")}
            </button>
          </SaveRow>
        </div>
      </Group>

      <Group>
        <div className="lbl">{t("本机配置")}</div>
        <div className="ctl" style={{ gap: 10, flexWrap: "wrap" }}>
          <button className="hob-btn" onClick={() => void importFromLocal()} disabled={busy}>
            {busy ? t("正在导入…") : t("从本机导入")}
          </button>
          {loreImported ? <span className="okline">{t("已导入本机的连接")}</span> : null}
        </div>
        <div className="note">{t("读取这台电脑上已保存的 Lore 连接，导入后无需重新填写。")}</div>
        {loreSource ? <div className="sline">{t("来源：{source}", { source: loreSource.source })}</div> : null}
        {loreSource && !loreSource.found ? <div className="note">{t("未找到可导入的配置。")}</div> : null}
        {loreImportError ? <div className="badline">{loreImportError}</div> : null}
      </Group>
    </>
  );
}
