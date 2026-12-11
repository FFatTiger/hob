import { useEffect, useRef, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import { newerPluginVersion } from "../../../shared/plugin-version.ts";
import type { CatalogAppItem, PluginCatalogView, PluginServiceStatus, PluginUpdate, PluginsView } from "../../../shared/types.ts";
import { BrandIcon } from "../brand-icons.tsx";
import type { Brand } from "../brand-recognition.ts";
import { SetNavHead, UpdateDot } from "./SettingsParts.tsx";
import { Icon, type IconName } from "../icons.tsx";
import { fmtWhen } from "../util.ts";
import { addCustomPlugin, addPluginSource, clearPluginInstallProgress, deletePluginSource, refreshPluginSources, closePlugins, installMarketApp, installPlugin, updatePlugin, loadPluginCatalog, loadPlugins, openApp, openPlugins, uploadPluginZip, useApp, MOCK, type PluginPage } from "../store.ts";
import { DialogShell } from "./DialogShell.tsx";
import { EmptyState, FilterEmpty } from "./EmptyState.tsx";
import { ErrorState } from "./ErrorState.tsx";
import { PluginDetail } from "./PluginDetail.tsx";
import { AppMarketCard, AppMarketDetail, PluginInstallView, PluginPreInstallDetail, type CatalogPluginItem } from "./PluginMarketViews.tsx";
import { DelayedSkeleton } from "./Skeleton.tsx";
import { hasProviderContribution, hobExtension, isUnofficialPlugin, pluginOverallStatus, pluginPublisher, pluginSummaryText, pluginUpdateVersion, type PluginBadgeStatus } from "./plugin-meta.ts";
import "./plugins.css";

export function pluginName(manifest: Record<string, unknown>, id: string) {
  return typeof manifest.displayName === "string" ? manifest.displayName : typeof manifest.name === "string" ? manifest.name : id;
}

export function pluginDescription(manifest: Record<string, unknown>, id: string): string {
  return id === "vault" ? t("存网站的账号和密码。助手只看得到存了哪些账号，看不到密码；要登录、注册时，由 Hob 核对网址、请你批准后直接填进网页。") : String(manifest.description ?? "");
}

export function pluginStatus(status: PluginServiceStatus) {
  return ({ pending_config: t("待配置"), connecting: t("连接中"), idle: t("已连接"), connected: t("已连接"), needs_login: t("需要登录"), needs_relogin: t("需要重新登录"), error: t("出错") })[status];
}

export function PluginStatus({ status }: { status: PluginServiceStatus }) {
  return <span className={`plugin-state ${status}`}><span className="plugin-state-dot" />{pluginStatus(status)}</span>;
}

export function PluginBadge({ badge }: { badge: PluginBadgeStatus }) {
  return <span className={`plugin-state ${badge.tone}`}><span className="plugin-state-dot" />{badge.label}</span>;
}

/** 需要处理的排在前面，停用的排最后。 */
function sortInstalled(plugins: PluginsView["plugins"]) {
  const rank = (item: PluginsView["plugins"][number]) => pluginOverallStatus(item)?.rank ?? 9;
  return [...plugins].sort((a, b) => rank(a) - rank(b));
}

export function PluginIcon({ name: _name, id, manifest, source }: { name: string; id: string; manifest: Record<string, unknown>; source?: string }) {
  const [failed, setFailed] = useState(false);
  const hob = hobExtension(manifest);
  const mockBrand = MOCK && typeof manifest.mockBrand === "string" ? manifest.mockBrand : "";
  const src = MOCK && typeof manifest.mockIcon === "string" ? manifest.mockIcon : typeof hob?.icon === "string" ? `/api/plugins/${encodeURIComponent(id)}/icon${source ? `?source=${encodeURIComponent(source)}` : ""}` : "";
  if (mockBrand === "github" || mockBrand === "mem" || mockBrand === "key") {
    return <div className="plugin-icon plugin-icon-brand"><Icon name={mockBrand as IconName} size={22} /></div>;
  }
  if (mockBrand) {
    return <div className="plugin-icon plugin-icon-brand"><BrandIcon brand={mockBrand as Brand} size={22} plain /></div>;
  }
  return <div className="plugin-icon">{src && !failed ? <img alt="" src={src} onError={() => setFailed(true)} /> : <Icon name={id === "vault" ? "key" : "plugin"} size={22} />}</div>;
}

export function PluginNav({ narrow, page, pluginId, view, catalog, pluginUpdates, onSelectMarket }: { narrow: boolean; page: PluginPage; pluginId: string | null; view: PluginsView | null; catalog?: PluginCatalogView | null; pluginUpdates?: PluginUpdate[]; onSelectMarket?: () => void }) {
  const choose = (next: PluginPage) => { onSelectMarket?.(); openPlugins(null, next); };
  if (narrow) return <nav className="hob-chips plugin-categories" aria-label={t("插件分类")}>
    <button className={`hob-chip${page === "installed" ? " on" : ""}`} onClick={() => choose("installed")}>{t("已安装")}</button>
    <button className={`hob-chip${page === "market" ? " on" : ""}`} onClick={() => choose("market")}>{t("市场")}</button>
  </nav>;
  return <nav className="setnav" aria-label={t("插件分类")}>
    <SetNavHead title={t("插件")} onBack={closePlugins} />
    <div className="setnav-scroll">
    <button className={`navrow plugin-market-nav${!pluginId && page !== "new" ? " sel" : ""}`} onClick={() => choose("market")}><Icon name="plugin" size={18} />{t("市场")}</button>
    <div className="knowledge-label">{t("已安装的插件")}</div>
    {sortInstalled(view?.plugins ?? []).map((item) => {
      const name = pluginName(item.manifest, item.plugin.id);
      const badge = pluginOverallStatus(item);
      const updateVersion = pluginUpdateVersion(item, catalog, pluginUpdates);
      return <button className={`navrow plugin-navrow${pluginId === item.plugin.id ? " sel" : ""}`} key={item.plugin.id} onClick={() => { onSelectMarket?.(); openPlugins(item.plugin.id); }}>
        <PluginIcon name={name} id={item.plugin.id} manifest={item.manifest} />
        <span className="plugin-nav-text"><span className="plugin-nav-name">{name}</span>{badge ? <PluginBadge badge={badge} /> : null}</span>
        {updateVersion ? <UpdateDot version={updateVersion} /> : null}
      </button>;
    })}
    <button className={`navrow plugin-new${!pluginId && page === "new" ? " sel" : ""}`} onClick={() => choose("new")}>＋ {t("添加自定义 MCP")}</button>
    </div>
  </nav>;
}

function CustomPluginForm({ run }: { run: (action: () => Promise<unknown>) => void }) {
  const [id, setId] = useState("");
  const [mode, setMode] = useState<"remote" | "local">("remote");
  const [address, setAddress] = useState("");
  const [args, setArgs] = useState("");
  const [entries, setEntries] = useState("");
  const add = async () => {
    const pairs: Record<string, string> = {};
    for (const line of entries.split("\n").filter(Boolean)) {
      const index = line.indexOf("=");
      if (index < 1) throw new Error(t("每行请填写名称=值"));
      pairs[line.slice(0, index).trim()] = line.slice(index + 1);
    }
    const server = mode === "remote" ? { url: address, headers: pairs } : { command: address, args: args.split("\n").filter(Boolean), env: pairs };
    await addCustomPlugin(id.trim(), server);
    setId(""); setAddress(""); setEntries(""); setArgs("");
    openPlugins();
  };
  return <form className="plugin-section plugin-form" onSubmit={(event) => { event.preventDefault(); run(add); }}>
    <label className="lbl">{t("名称")}<input className="field" value={id} onChange={(event) => setId(event.target.value)} /></label>
    <label className="lbl">{t("连接方式")}<select className="field" value={mode} onChange={(event) => setMode(event.target.value as "remote" | "local")}><option value="remote">{t("远程地址")}</option><option value="local">{t("本机命令")}</option></select></label>
    <label className="lbl">{mode === "remote" ? t("远程地址") : t("本机命令")}<input className="field" value={address} onChange={(event) => setAddress(event.target.value)} /></label>
    {mode === "local" && <label className="lbl">{t("参数（每行一个）")}<textarea className="field" value={args} onChange={(event) => setArgs(event.target.value)} /></label>}
    <label className="lbl">{mode === "remote" ? t("请求头（每行名称=值）") : t("环境变量（每行名称=值）")}<textarea className="field" value={entries} onChange={(event) => setEntries(event.target.value)} /></label>
    <div className="plugin-actions"><button className="hob-btn hob-btn-primary">{t("添加")}</button></div>
  </form>;
}

export function PluginRow({
  id,
  manifest,
  badge,
  installed = false,
  updateVersion,
  onOpen,
  action,
  source,
  sourceLabel,
  problem,
}: {
  id: string;
  manifest: Record<string, unknown>;
  badge?: PluginBadgeStatus | null;
  installed?: boolean;
  updateVersion?: string | null;
  onOpen?: () => void;
  action?: { label: string; onClick: () => void };
  source?: string;
  sourceLabel?: string;
  problem?: string;
}) {
  const name = pluginName(manifest, id);
  const description = pluginSummaryText(manifest, pluginDescription(manifest, id));
  const clickable = Boolean(onOpen);
  return (
    <div
      className={`hob-row plugin-list-row${clickable ? " clickable" : ""}`}
      role={clickable ? "button" : undefined}
      tabIndex={clickable ? 0 : undefined}
      onClick={onOpen}
      onKeyDown={onOpen ? (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onOpen(); } } : undefined}
    >
      <PluginIcon name={name} id={id} manifest={manifest} source={source} />
      <div className="info">
        <div className="name">{name}</div>
        <div className="desc">{description}</div>
        {sourceLabel && <div className="plugin-note">{sourceLabel}</div>}
        {problem && <div className="badline">{problem}</div>}
      </div>
      <span className="plugin-row-end">
        {action ? <button className="hob-btn plugin-install" onClick={(event) => { event.stopPropagation(); action.onClick(); }}>{action.label}</button> : badge ? <PluginBadge badge={badge} /> : installed ? <span className="plugin-state">{t("已安装")}</span> : null}
        {updateVersion ? <UpdateDot version={updateVersion} /> : null}
        {clickable && !action ? <Icon name="chev" size={15} className="plugin-row-chevron" /> : null}
      </span>
    </div>
  );
}

function pluginCategories(manifest: Record<string, unknown>, hasProviders?: boolean): string[] {
  const categories = hobExtension(manifest).categories;
  const list = Array.isArray(categories) ? categories.filter((value): value is string => typeof value === "string" && !!value) : [];
  if (hasProviderContribution(manifest, hasProviders) && !list.includes("providers")) {
    return ["providers", ...list];
  }
  return list;
}
const CATEGORY_ORDER = ["providers", "communication", "productivity", "development", "data", "search", "design", "media", "finance", "home", "other"];
function categoryName(slug: string): string {
  return ({ providers: t("供应商"), communication: t("沟通"), productivity: t("效率"), development: t("开发工具"), data: t("数据"), search: t("搜索"), design: t("设计"), media: t("媒体"), finance: t("财务"), home: t("家居"), other: t("其他") } as Record<string, string>)[slug] ?? slug;
}

function PluginCard({ item, sourceLabel, update, onOpen, onInstall, onUpdate }: { item: CatalogPluginItem; sourceLabel?: string; update: boolean; onOpen?: () => void; onInstall: () => void; onUpdate: () => void }) {
  const name = pluginName(item.manifest, item.id);
  const publisher = pluginPublisher(item.manifest);
  const meta = [publisher, sourceLabel].filter(Boolean).join(" · ");
  const categories = pluginCategories(item.manifest, item.hasProviders).map(categoryName).join(" · ");
  const unofficial = isUnofficialPlugin(item.manifest, item.hasProviders);
  const button = (label: string, onClick: () => void) => <button className="hob-btn plugin-install" onClick={(event) => { event.stopPropagation(); onClick(); }}>{label}</button>;
  return <div className={`plugin-card${onOpen ? " clickable" : ""}`} role={onOpen ? "button" : undefined} tabIndex={onOpen ? 0 : undefined} onClick={onOpen} onKeyDown={onOpen ? (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onOpen(); } } : undefined}>
    <div className="plugin-card-head">
      <PluginIcon name={name} id={item.id} manifest={item.manifest} source={item.source} />
      <div className="plugin-card-title"><div className="name">{name}</div>{meta && <div className="plugin-card-meta">{meta}</div>}</div>
      {item.error ? null : update ? button(t("更新"), onUpdate) : item.installed ? <span className="plugin-state">{t("已安装")}</span> : button(t("安装"), onInstall)}
    </div>
    <div className="plugin-card-desc">{pluginSummaryText(item.manifest, pluginDescription(item.manifest, item.id))}</div>
    {item.error && <div className="badline">{item.error}</div>}
    {(categories || unofficial) ? (
      <div className="plugin-card-foot">
        <span className="plugin-card-cats">{categories}</span>
        {unofficial ? <span className="plugin-card-unoff">{t("非官方 · 社区维护")}</span> : null}
      </div>
    ) : null}
  </div>;
}

function sourceName(source: { id: string; name: string }) {
  return source.id === "official" ? t("Hob 官方") : source.name;
}
function sourceAddress(address: string) {
  try {
    const url = new URL(address);
    const parts = url.pathname.replace(/\.git\/?$/, "").split("/").filter(Boolean);
    return !url.pathname.endsWith(".json") && parts.length >= 2 ? parts.slice(-2).join("/") : url.hostname || address;
  } catch { return address; }
}
export function SourceDialog({ sources, refresh, onClose }: { sources: NonNullable<PluginCatalogView["sources"]>; refresh: () => Promise<void>; onClose: () => void }) {
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const confirming = sources.find(source => source.id === confirmingId);
  const add = async () => {
    setBusy(true); setError("");
    try { await addPluginSource(url.trim()); await refresh(); onClose(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  const remove = async (source: NonNullable<PluginCatalogView["sources"]>[number]) => {
    setRemoving(true); setError("");
    try { await deletePluginSource(source.id); setConfirmingId(null); await refresh(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setRemoving(false); }
  };
  return <DialogShell label={t("插件源")} title={t("插件源")} onClose={onClose} onSubmit={event => { event.preventDefault(); void add(); }} actions={<button className="hob-btn hob-btn-primary" disabled={busy || removing || !url.trim()}>{busy && <Icon name="spin" size={14} className="spin" />}{t("添加")}</button>}>
    <div className="plugin-source-list">{sources.map(source => {
      const displayName = sourceName(source);
      const addr = sourceAddress(source.url);
      const addrLabel = addr !== displayName ? addr : "";
      const when = source.updatedAt ? t("{time} 更新", { time: fmtWhen(source.updatedAt) }) : "";
      return <div className="plugin-source-row" key={source.id}>
        <div className="plugin-source-label">
          <span className="plugin-source-title">{displayName}</span>
          {source.id !== "official" && source.subtitle ? <span className="plugin-source-sub">{source.subtitle}</span> : null}
        </div>
        <span className="plugin-source-meta" title={source.error ?? source.url}>
          {addrLabel}
          {source.error ? <>{addrLabel ? " · " : ""}<span className="plugin-source-error">{source.error}</span></> : when ? <>{addrLabel ? " · " : ""}{when}</> : ""}
        </span>
        {source.id !== "official" && <button type="button" className="hob-icon-btn" title={t("移除")} aria-label={t("移除")} disabled={removing} onClick={() => { setError(""); setConfirmingId(source.id); }}><Icon name="trash" size={16} /></button>}
      </div>;
    })}</div>
    {confirming && <div className="plugin-source-confirm">
      <span>{t("移除「{name}」？已经装上的插件不受影响。", { name: sourceName(confirming) })}</span>
      <div className="plugin-source-confirm-actions">
        <button type="button" className="hob-btn hob-btn-sm" disabled={removing} onClick={() => setConfirmingId(null)}>{t("取消")}</button>
        <button type="button" className="hob-btn hob-btn-sm hob-btn-danger" disabled={removing} onClick={() => void remove(confirming)}>{t("确认移除")}</button>
      </div>
    </div>}
    <input className="field plugin-source-input" placeholder={t("仓库地址或索引 JSON 地址")} value={url} onChange={event => { setUrl(event.target.value); setError(""); }} />
    <div className="plugin-note">{t("fork 官方仓库 FFatTiger/hob-plugins 就能建自己的源。")}</div>
    {error && <div className="badline" role="alert">{error}</div>}
  </DialogShell>;
}

function PluginHeading({ title, description }: { title: string; description?: string }) {
  return <><div className="plugin-title">{title}</div>{description ? <div className="plugin-sub">{description}</div> : null}</>;
}

export function Plugins({ narrow, leaving }: { narrow: boolean; leaving: boolean }) {
  const s = useApp();
  const [view, setView] = useState<PluginsView | null>(null);
  const [catalog, setCatalog] = useState<PluginCatalogView | null>(null);
  const [loading, setLoading] = useState(true);
  const [viewError, setViewError] = useState("");
  const [catalogError, setCatalogError] = useState("");
  const [error, setError] = useState("");
  const [sourceDialog, setSourceDialog] = useState(false);
  const [sourceFilter, setSourceFilter] = useState("all");
  const [typeFilter, setTypeFilter] = useState<"all" | "plugins" | "apps">("all");
  const [category, setCategory] = useState("all");
  const [query, setQuery] = useState("");
  const [marketDetail, setMarketDetail] = useState<CatalogPluginItem | null>(null);
  const [marketAppDetail, setMarketAppDetail] = useState<CatalogAppItem | null>(null);
  const [installing, setInstalling] = useState<{ item: CatalogPluginItem; done: boolean; error?: string } | null>(null);
  const [installBusy, setInstallBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const refresh = async () => {
    setLoading(true);
    setViewError("");
    setCatalogError("");
    const [viewRes, catalogRes] = await Promise.allSettled([loadPlugins(), loadPluginCatalog()]);
    if (viewRes.status === "fulfilled") setView(viewRes.value);
    else setViewError(viewRes.reason instanceof Error ? viewRes.reason.message : String(viewRes.reason));
    if (catalogRes.status === "fulfilled") setCatalog(catalogRes.value);
    else setCatalogError(catalogRes.reason instanceof Error ? catalogRes.reason.message : String(catalogRes.reason));
    setLoading(false);
  };
  const run = (action: () => Promise<unknown>) => {
    void (async () => { try { setError(""); await action(); await refresh(); } catch (errorValue) { setError(errorValue instanceof Error ? errorValue.message : String(errorValue)); } })();
  };
  const pluginUpdatesKey = (s.pluginUpdates ?? []).map((u) => `${u.source}:${u.id}:${u.latest}`).join(",");
  useEffect(() => { void refresh(); }, [s.pluginProviderTick, pluginUpdatesKey]);
  useEffect(() => {
    if (!catalog?.plugins.length || installing) return;
    const entries = Object.values(s.pluginInstall);
    if (!entries.length) return;
    const active = entries[0];
    const match = catalog.plugins.find((item) => item.id === active.pluginId);
    if (match && !s.pluginId) {
      setInstalling({ item: match, done: active.stage === "done", error: active.error });
    }
  }, [catalog, s.pluginInstall, s.pluginId]);
  useEffect(() => {
    if (!catalog?.sources?.some(source => source.refreshing)) return;
    const timer = window.setTimeout(() => { void refresh().catch(e => setError(e instanceof Error ? e.message : String(e))); }, 1500);
    return () => window.clearTimeout(timer);
  }, [catalog]);
  useEffect(() => {
    if (sourceFilter !== "all" && catalog?.sources && !catalog.sources.some(source => source.id === sourceFilter)) setSourceFilter("all");
  }, [catalog, sourceFilter]);
  useEffect(() => {
    if (s.page !== "plugins") return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.matches("input, textarea, select, [contenteditable=true]") || target?.closest("[role=dialog], .amenu")) return;
      closePlugins();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [s.page]);
  const startInstall = async (item: CatalogPluginItem) => {
    const providerPlugin = hasProviderContribution(item.manifest, item.hasProviders);
    if (providerPlugin) {
      clearPluginInstallProgress(item.id);
      setMarketDetail(null);
      setInstalling({ item, done: false });
      try {
        setError("");
        await installPlugin(item.id, item.source);
        await refresh();
        setInstalling({ item, done: true });
      } catch (errorValue) {
        setInstalling({ item, done: false, error: errorValue instanceof Error ? errorValue.message : String(errorValue) });
      }
      return;
    }
    setInstallBusy(true);
    try {
      setError("");
      await installPlugin(item.id, item.source);
      await refresh();
      setMarketDetail(null);
      openPlugins(item.id);
    } catch (errorValue) {
      setError(errorValue instanceof Error ? errorValue.message : String(errorValue));
    } finally {
      setInstallBusy(false);
    }
  };
  const installed = sortInstalled(view?.plugins ?? []);
  const available = (catalog?.plugins ?? []).filter(item => !item.installed && !item.error);
  const sources = catalog?.sources ?? [];
  const usable = (catalog?.plugins ?? []).filter(item => !item.error);
  const categories = [...new Set(usable.flatMap(item => pluginCategories(item.manifest, item.hasProviders)))].sort((a, b) => (CATEGORY_ORDER.indexOf(a) + 1 || 99) - (CATEGORY_ORDER.indexOf(b) + 1 || 99));
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = typeFilter === "apps" ? [] : (catalog?.plugins ?? []).filter(item => (sourceFilter === "all" || item.source === sourceFilter)
    && (category === "all" || pluginCategories(item.manifest, item.hasProviders).includes(category))
    && words.every(word => [item.id, pluginName(item.manifest, item.id), pluginSummaryText(item.manifest, pluginDescription(item.manifest, item.id)), pluginPublisher(item.manifest), ...pluginCategories(item.manifest, item.hasProviders).map(categoryName)].some(value => value.toLowerCase().includes(word))));
  const shownApps = typeFilter === "plugins" ? [] : (catalog?.apps ?? []).filter(item => (sourceFilter === "all" || item.source === sourceFilter)
    && words.every(word => [item.id, item.manifest?.name ?? "", item.manifest?.description ?? "", item.sourceName ?? ""].some(value => value.toLowerCase().includes(word))));
  const hasProviderCards = shown.some((item) => hasProviderContribution(item.manifest, item.hasProviders));
  const startInstallApp = async (item: CatalogAppItem, opts: { assistantId: string; values: Record<string, unknown>; start: boolean }) => {
    setInstallBusy(true);
    try {
      setError("");
      const res = await installMarketApp({ appId: item.id, source: item.source, assistantId: opts.assistantId, values: opts.values, start: opts.start });
      await refresh();
      setMarketAppDetail(null);
      openApp(res.app.id);
    } catch (errorValue) {
      setError(errorValue instanceof Error ? errorValue.message : String(errorValue));
    } finally {
      setInstallBusy(false);
    }
  };
  const check = <button className="hob-icon-btn" title={t("检查更新")} aria-label={t("检查更新")} disabled={checking} onClick={() => { setChecking(true); run(() => refreshPluginSources().finally(() => setChecking(false))); }}><Icon name={checking ? "spin" : "retry"} size={18} className={checking ? "spin" : undefined} /></button>;
  const plus = <span className="plugin-head-actions">{check}<button className="hob-icon-btn" title={t("添加插件源")} aria-label={t("添加插件源")} onClick={() => setSourceDialog(true)}><Icon name="plus" size={18} /></button></span>;
  const zipInput = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const uploadZip = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    setError("");
    const result = await uploadPluginZip(file);
    setUploading(false);
    await refresh().catch((errorValue) => setError(errorValue instanceof Error ? errorValue.message : String(errorValue)));
    if (result.error) setError(result.error);
    else if (result.id) openPlugins(result.id);
  };
  const landing = s.pluginPage === "market" || (s.pluginPage === "installed" && !narrow) ? <>
    {!narrow && <div className="plugin-market-heading"><div><PluginHeading title={t("市场")} /></div>{plus}</div>}
    {sources.filter(source => source.error).map(source => <div className="badline" key={source.id}>{source.updatedAt ? t("「{name}」没有更新：{error}（上次更新 {time}）", { name: sourceName(source), error: source.error!, time: fmtWhen(source.updatedAt) }) : t("「{name}」读取失败：{error}", { name: sourceName(source), error: source.error! })}</div>)}
    {error && <div className="badline" role="alert">{error}</div>}{view?.migrationErrors.map((message) => <div className="badline" key={message}>{message}</div>)}
    <div className="plugin-local-install">
      <input ref={zipInput} type="file" accept=".zip,application/zip" hidden onChange={(event) => { void uploadZip(event.target.files?.[0]); event.target.value = ""; }} />
      <button type="button" className="hob-btn" disabled={uploading} onClick={() => zipInput.current?.click()}>{uploading ? t("正在安装…") : t("从 zip 安装插件")}</button>
    </div>
    <label className="knowledge-search plugin-search"><Icon name="search" size={16} /><input value={query} placeholder={t("搜索插件或应用")} onChange={(event) => setQuery(event.target.value)} /></label>
    <div className="hob-chips plugin-type-filter" role="tablist" aria-label={t("市场类型")}>
      <button role="tab" aria-selected={typeFilter === "all"} className={`hob-chip${typeFilter === "all" ? " on" : ""}`} onClick={() => setTypeFilter("all")}>{t("全部")}</button>
      <button role="tab" aria-selected={typeFilter === "plugins"} className={`hob-chip${typeFilter === "plugins" ? " on" : ""}`} onClick={() => setTypeFilter("plugins")}>{t("插件")}</button>
      <button role="tab" aria-selected={typeFilter === "apps"} className={`hob-chip${typeFilter === "apps" ? " on" : ""}`} onClick={() => setTypeFilter("apps")}>{t("应用")}</button>
    </div>
    {typeFilter !== "apps" && categories.length > 1 && <div className="hob-chips plugin-category-filter"><button className={`hob-chip${category === "all" ? " on" : ""}`} onClick={() => setCategory("all")}>{t("全部")}</button>{categories.map(slug => <button key={slug} className={`hob-chip${category === slug ? " on" : ""}`} onClick={() => setCategory(slug)}>{categoryName(slug)}</button>)}</div>}
    {sources.length > 1 && <div className="hob-chips plugin-source-filter"><button className={`hob-chip${sourceFilter === "all" ? " on" : ""}`} onClick={() => setSourceFilter("all")}>{t("全部来源")}</button>{sources.map(source => <button key={source.id} className={`hob-chip${sourceFilter === source.id ? " on" : ""}`} onClick={() => setSourceFilter(source.id)}>{sourceName(source)}</button>)}</div>}
    {!catalog && loading ? (
      <DelayedSkeleton kind="cards" count={4} />
    ) : !catalog && (catalogError || error) ? (
      <ErrorState title={t("插件市场加载失败")} error={catalogError || error} onRetry={() => void refresh()} />
    ) : catalog && !shown.length && !shownApps.length ? (
      (query.trim() || sourceFilter !== "all" || typeFilter !== "all" || category !== "all") ? (
        <FilterEmpty onReset={() => { setQuery(""); setSourceFilter("all"); setTypeFilter("all"); setCategory("all"); }} />
      ) : (
        <EmptyState
          icon="plugin"
          title={t("还没有可安装的插件")}
          action={{ label: t("检查更新"), onClick: () => { setChecking(true); run(() => refreshPluginSources().finally(() => setChecking(false))); } }}
        />
      )
    ) : (
      <>
        <div className="plugin-grid">
          {shown.map((item, index) => {
            const installedVersion = view?.plugins.find(plugin => plugin.plugin.id === item.id && plugin.plugin.source === item.source)?.plugin.version;
            const update = Boolean(item.installed && !item.error && installedVersion && newerPluginVersion(item.version, installedVersion));
            const sourceLabel = item.source === "builtin" ? t("Hob 自带") : sources.length > 1 ? sourceName({ id: item.source ?? "", name: item.sourceName ?? "" }) : undefined;
            return <PluginCard key={`plugin:${item.source}:${item.id}:${index}`} item={item} sourceLabel={sourceLabel} update={update} onOpen={item.error ? undefined : item.installed ? () => openPlugins(item.id) : () => { setError(""); setMarketAppDetail(null); setMarketDetail(item); }} onInstall={() => void startInstall(item)} onUpdate={() => run(() => updatePlugin(item.id))} />;
          })}
          {shownApps.map((item, index) => (
            <AppMarketCard
              key={`app:${item.source}:${item.id}:${index}`}
              item={item}
              sourceLabel={sourceName({ id: item.source, name: item.sourceName })}
              onOpen={item.error ? undefined : () => { setError(""); setMarketDetail(null); setMarketAppDetail(item); }}
            />
          ))}
        </div>
        {hasProviderCards ? <div className="plugin-note">{t("带模型的社区插件采用非官方接入方式，可能触发厂商限制；安装前可点击卡片查看审核版本与权限说明。")}</div> : null}
      </>
    )}
  </> : s.pluginPage === "new" ? <>
    <PluginHeading title={t("添加自定义 MCP")} />
    {error && <div className="badline" role="alert">{error}</div>}
    <CustomPluginForm run={run} />
  </> : <>
    {!narrow && <PluginHeading title={t("插件")} />}
    {error && <div className="badline" role="alert">{error}</div>}{view?.migrationErrors.map((message) => <div className="badline" key={message}>{message}</div>)}
    {!view && loading ? (
      <DelayedSkeleton kind="list" count={4} />
    ) : !view && viewError ? (
      <ErrorState title={t("插件列表加载失败")} error={viewError} onRetry={() => void refresh()} />
    ) : view && !installed.length ? (
      <EmptyState
        icon="plugin"
        title={t("还没有安装插件")}
        action={{ label: t("去市场看看"), onClick: () => openPlugins(null, "market") }}
        secondaryAction={{ label: t("添加自定义 MCP"), onClick: () => openPlugins(null, "new") }}
      />
    ) : (
      <div className="plugin-list plugin-installed-list">{installed.map((item) => <PluginRow key={item.plugin.id} id={item.plugin.id} manifest={item.manifest} badge={pluginOverallStatus(item)} installed updateVersion={pluginUpdateVersion(item, catalog, s.pluginUpdates)} onOpen={() => openPlugins(item.plugin.id)} />)}</div>
    )}
    {available.length ? <section className="plugin-market-more">
      <div className="plugin-section-head"><span>{t("市场里还有")}</span><button className="plugin-link" onClick={() => openPlugins(null, "market")}>{t("去市场")} <Icon name="chev" size={14} /></button></div>
      <div className="plugin-list">{available.map((item, index) => <PluginRow key={`${item.source}:${item.id}:${index}`} id={item.id} manifest={item.manifest} source={item.source} onOpen={() => { setError(""); setMarketDetail(item); }} action={{ label: t("安装"), onClick: () => void startInstall(item) }} />)}</div>
    </section> : null}
  </>;
  const inSubView = Boolean(s.pluginId || marketDetail || marketAppDetail || installing);
  return <main className={`setpage plugins${narrow ? " narrow" : ""}${leaving ? " leaving" : ""}`}>
    {narrow ? <div className="sethead"><button className="hob-icon-btn" title={inSubView ? t("返回插件") : t("返回 Hob")} aria-label={inSubView ? t("返回插件") : t("返回 Hob")} onClick={() => installing ? (clearPluginInstallProgress(installing.item.id), setInstalling(null)) : marketAppDetail ? setMarketAppDetail(null) : marketDetail ? setMarketDetail(null) : s.pluginId ? openPlugins() : closePlugins()}><Icon name="left" size={17} /></button><span className="t">{t("插件")}</span>{!inSubView && (s.pluginPage === "market" ? plus : s.pluginPage === "installed" ? <button className="hob-icon-btn" title={t("添加自定义 MCP")} aria-label={t("添加自定义 MCP")} onClick={() => openPlugins(null, "new")}><Icon name="plus" size={18} /></button> : null)}</div> : null}
    {(!narrow || !inSubView) ? <PluginNav narrow={narrow} page={s.pluginPage} pluginId={s.pluginId} view={view} catalog={catalog} pluginUpdates={s.pluginUpdates} onSelectMarket={() => { setMarketDetail(null); setMarketAppDetail(null); if (installing) { clearPluginInstallProgress(installing.item.id); setInstalling(null); } }} /> : null}
    <section className="setmain plugin-main">{s.pluginId ? <PluginDetail id={s.pluginId} /> : installing ? <PluginInstallView item={installing.item} progress={s.pluginInstall[installing.item.id]} host={view?.providerHost} done={installing.done} error={installing.error} onBack={() => { clearPluginInstallProgress(installing.item.id); setInstalling(null); }} onOpenPlugin={() => { const id = installing.item.id; clearPluginInstallProgress(id); setInstalling(null); openPlugins(id); }} onRetry={() => void startInstall(installing.item)} /> : marketAppDetail ? <AppMarketDetail item={marketAppDetail} sourceLabel={sourceName({ id: marketAppDetail.source, name: marketAppDetail.sourceName })} assistants={s.assistants} busy={installBusy} error={error} onBack={() => setMarketAppDetail(null)} onInstall={(opts) => void startInstallApp(marketAppDetail, opts)} /> : marketDetail ? <PluginPreInstallDetail item={marketDetail} sourceLabel={sourceName({ id: marketDetail.source ?? "", name: marketDetail.sourceName ?? "" })} sourceSubtitle={marketDetail.sourceSubtitle} error={error} busy={installBusy} onBack={() => setMarketDetail(null)} onInstall={() => void startInstall(marketDetail)} /> : <div className="plugin-content">{landing}</div>}</section>
    {sourceDialog && <SourceDialog sources={sources} refresh={refresh} onClose={() => setSourceDialog(false)} />}
  </main>;
}
