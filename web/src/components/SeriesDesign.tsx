// 设计一套新头像（设置 → 外观 → 画廊末尾的「设计一套新系列」，或点一套设计中的系列进来接着做）：
// 说一句话（可附参考图）→ 选画风 → 模型一次读完所有助手，给每个助手选角色和一个和标志物有关的动作 →
// 看选角表、改外观/动作、开关标志物 → 开始画主助手，满意了这张当基准 → 带着基准画其余的 → 全家福 → 启用。
// 画风、契约、出图提示词都在代码里定死，页面上只选、不改；世界的来源可以是照这句话新想，也可以沿用当前这套的角色。
import { useEffect, useRef, useState, type ReactNode } from "react";
import { avatarName, getAvatarSeries, type AvatarSeries } from "../../../shared/avatar-series.ts";
import { AVATAR_STYLES, DEFAULT_AVATAR_STYLE, avatarStyleById } from "../../../shared/avatar-styles.ts";
import { type AvatarRole } from "../../../shared/avatar-roles.ts";
import { lookOf } from "../../../shared/look.ts";
import { t } from "../../../shared/i18n.ts";
import { Icon } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";
import { closeSub, designAvatarSeries, fileUrl, openAvatarSeries, saveSettings, setSection, useApp } from "../store.ts";
import { GenCard, latestRun, PendingAvatar } from "./SeriesDetail.tsx";
import { Group, PageHead, Seg, SubBack } from "./SettingsParts.tsx";

const MAX_REFS = 3;

/** 设计页的四步：准备、选角、定基准、画其余的。旧的设计流程做的系列（没有选角表）如实标出来。 */
export function designStage(series: AvatarSeries): string {
  const design = series.design;
  if (!design) return "";
  if (design.step === "drawing") return t("画其余的");
  if (design.step === "base") return t("定基准");
  if (design.casting) return t("正在选角");
  if (!design.roles?.length && !design.error) return t("旧的设计流程");
  return t("选角");
}

function Step({ line, children }: { line: string; children?: ReactNode }) {
  return <div className="gen-step active"><span className="gen-state">{children}</span><span className="gen-label series-step-label">{line}</span></div>;
}

/** 进度四步：准备、选角、定基准、画其余的。当前这一步高亮。 */
function StageLine({ current }: { current: "prepare" | "cast" | "base" | "drawing" }) {
  const steps: [typeof current, string][] = [["prepare", t("准备")], ["cast", t("选角")], ["base", t("定基准")], ["drawing", t("画其余的")]];
  return (
    <div className="cast-stages" aria-label={t("进度")}>
      {steps.map(([key, label]) => <span key={key} className={key === current ? "on" : undefined}>{label}</span>)}
    </div>
  );
}

export interface DesignFormInput {
  description: string;
  name?: string;
  refs: string[];
  style?: string;
  styleText?: string;
  source?: string;
}

/** 画风怎么定：选画风库里的一种、自己写一句、或者让模型按世界描述定。 */
type StyleMode = "library" | "custom" | "auto";

/**
 * 设计表单：交给模型的那一句话（必填）、参考图、画风、制作方式、世界的来源、系列名。
 * 制作方式现在只有生图，没配图像生成时说明去哪里配。
 */
export function DesignForm({ initial, onSubmit, onCancel, submitLabel, currentSeries, imageOff }: {
  initial?: Partial<DesignFormInput>;
  onSubmit: (input: DesignFormInput) => Promise<string | null>;
  onCancel?: () => void;
  submitLabel: string;
  /** 当前用的这套：选的「沿用当前这套的角色」就是它 */
  currentSeries?: AvatarSeries;
  /** 图像生成没配置：说清去哪里配，不让提交 */
  imageOff?: boolean;
}) {
  const [description, setDescription] = useState(initial?.description ?? "");
  const [name, setName] = useState(initial?.name ?? "");
  const [refs, setRefs] = useState<string[]>(initial?.refs ?? []);
  const initialMode: StyleMode = initial?.styleText ? "custom" : initial?.style ? "library" : initial?.description !== undefined ? "auto" : "library";
  const [mode, setMode] = useState<StyleMode>(initialMode);
  const [styleId, setStyleId] = useState(initial?.style ?? DEFAULT_AVATAR_STYLE);
  const [styleText, setStyleText] = useState(initial?.styleText ?? "");
  const [source, setSource] = useState<string | undefined>(initial?.source);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  // 只有一个角色的形象（火苗）没有「每个助手现在的角色」可沿用
  const canReuse = Boolean(currentSeries && currentSeries.characters.length > 1);
  const upload = async (files: FileList | null) => {
    const picked = Array.from(files ?? []).filter((f) => f.type.startsWith("image/")).slice(0, MAX_REFS - refs.length);
    if (!picked.length) return;
    setBusy(true);
    setError(null);
    const paths: string[] = [];
    for (const f of picked) {
      const message = await designAvatarSeries.uploadRef(f).then((path) => { paths.push(path); return null; }, (e) => e instanceof Error ? e.message : String(e));
      if (message) setError(message);
    }
    setRefs((current) => [...current, ...paths].slice(0, MAX_REFS));
    setBusy(false);
  };
  const submit = async () => {
    setBusy(true);
    setError(null);
    const message = await onSubmit({
      description: description.trim(),
      ...(name.trim() ? { name: name.trim() } : {}),
      refs,
      ...(mode === "library" ? { style: styleId } : {}),
      ...(mode === "custom" && styleText.trim() ? { styleText: styleText.trim() } : {}),
      ...(source ? { source } : {}),
    });
    setBusy(false);
    if (message) setError(message);
  };
  return (
    <Group>
      <div className="lbl">{t("一句话：这套头像是哪个世界")}</div>
      <div className="field"><textarea rows={3} value={description} maxLength={2000} placeholder={t("比如：一群住在旧收音机里的小机器人，各有各的岗位")} onChange={(e) => setDescription(e.target.value)} disabled={busy} /></div>
      <div className="note">{t("人物、场景、谁演谁的都可以写；没指定谁演谁的，模型会按每个助手的职责安排。")}</div>

      <div className="lbl">{t("参考图")}</div>
      <div className="series-refs">
        {refs.map((path, index) => (
          <span key={path} className="series-ref">
            <img src={fileUrl(path, { thumb: true })} alt={t("参考图 {n}", { n: index + 1 })} />
            <button type="button" className="hob-icon-btn" aria-label={t("移除")} onClick={() => setRefs((current) => current.filter((p) => p !== path))}><Icon name="close" size={14} /></button>
          </span>
        ))}
        {refs.length < MAX_REFS ? (
          <>
            <input ref={file} type="file" accept="image/*" multiple hidden onChange={(e) => { void upload(e.target.files); e.target.value = ""; }} />
            <button type="button" className="hob-btn" disabled={busy} onClick={() => file.current?.click()}>{t("添加图片")}</button>
          </>
        ) : null}
      </div>
      <div className="note">{t("可选，最多 {n} 张。", { n: MAX_REFS })}</div>

      <div className="lbl">{t("画风")}</div>
      <div className="cast-styles" role="radiogroup" aria-label={t("画风")}>
        {AVATAR_STYLES.map((style) => (
          <button
            key={style.id}
            type="button"
            role="radio"
            aria-checked={mode === "library" && styleId === style.id}
            className={`cast-chip${mode === "library" && styleId === style.id ? " on" : ""}`}
            disabled={busy}
            onClick={() => { setMode("library"); setStyleId(style.id); }}
          >
            {avatarName(style)}
          </button>
        ))}
        <button type="button" role="radio" aria-checked={mode === "custom"} className={`cast-chip${mode === "custom" ? " on" : ""}`} disabled={busy} onClick={() => setMode("custom")}>{t("自己写")}</button>
        <button type="button" role="radio" aria-checked={mode === "auto"} className={`cast-chip${mode === "auto" ? " on" : ""}`} disabled={busy} onClick={() => setMode("auto")}>{t("让模型按描述定")}</button>
      </div>
      {mode === "custom" ? (
        <div className="field"><textarea rows={2} value={styleText} maxLength={400} placeholder={t("一句英文画风描述，比如：Soft pastel gouache, thick outlines")} onChange={(e) => setStyleText(e.target.value)} disabled={busy} /></div>
      ) : null}
      <div className="note">{mode === "library" ? t("画风用画风库里的固定句子，不再让模型每次现写。") : mode === "custom" ? t("你自己写的这句直接给出图模型，不再润色。") : t("没选画风时，选角那一次模型调用顺带写一句英文画风。")}</div>

      <div className="lbl">{t("制作方式")}</div>
      <div className="cast-line"><span className="cast-value">{t("生图")}</span></div>
      {imageOff ? <div className="badline" role="alert">{t("图像生成还没配置。")}<button type="button" className="link" onClick={() => setSection("image")}>{t("去设置 → 图像生成")}</button></div> : null}

      <div className="lbl">{t("世界的来源")}</div>
      <Seg
        items={[{ key: "new", label: t("按这句话新想") }, { key: "reuse", label: t("沿用当前这套的角色") }]}
        value={source ? "reuse" : "new"}
        onChange={(key) => setSource(key === "reuse" && currentSeries ? currentSeries.id : undefined)}
        disabled={busy || !canReuse}
      />
      <div className="note">{source ? t("角色照「{name}」里每个助手现在的角色，只换画风；出图时还附上那张图当参考，认得出是同一只。", { name: avatarName(currentSeries!) }) : canReuse ? t("按这句话给每个助手新想一个角色。") : t("当前这套头像没有现成的角色可以沿用，只能新想。")}</div>

      <div className="lbl">{t("系列名")}</div>
      <div className="field"><input value={name} maxLength={30} placeholder={t("不填就用一句话的前几个字")} onChange={(e) => setName(e.target.value)} disabled={busy} /></div>
      {error ? <div className="badline" role="alert">{error}</div> : null}
      <div className="sfoot">
        {onCancel ? <button type="button" className="hob-btn" disabled={busy} onClick={onCancel}>{t("取消")}</button> : null}
        <span className="sp" />
        <button type="button" className="hob-btn hob-btn-primary" disabled={busy || imageOff || !description.trim() || (mode === "custom" && !styleText.trim())} onClick={() => void submit()}>{submitLabel}</button>
      </div>
    </Group>
  );
}

/** 选角表里一行：助手名、角色名、外观和动作可改；有标志物的助手多一个开关。 */
function CastRow({ role, assistantName, canEmblem, onChange, disabled }: {
  role: AvatarRole;
  assistantName: string;
  canEmblem: boolean;
  onChange: (role: AvatarRole) => void;
  disabled?: boolean;
}) {
  return (
    <div className="cast-row">
      <div className="cast-head">
        <span className="cast-who">{assistantName}</span>
        <span className="cast-role">{role.name}</span>
        {canEmblem ? <button type="button" className={`tog${role.emblem ? "" : " off"}`} role="switch" aria-checked={role.emblem} aria-label={t("{name}带标志物", { name: assistantName })} disabled={disabled} onClick={() => onChange({ ...role, emblem: !role.emblem })} /> : null}
      </div>
      <div className="field"><textarea rows={3} value={role.subject} maxLength={200} aria-label={t("{name}的外观", { name: assistantName })} onChange={(e) => onChange({ ...role, subject: e.target.value })} disabled={disabled} /></div>
      <div className="field"><textarea rows={2} value={role.action} maxLength={200} aria-label={t("{name}的动作", { name: assistantName })} placeholder={t("一个和标志物有关的动作或神态")} onChange={(e) => onChange({ ...role, action: e.target.value })} disabled={disabled} /></div>
    </div>
  );
}

/** 全家福的一格：这个助手的头像（还没画好的是占位）+ 名字 + 重画。 */
function LineupCell({ series, assistantId, assistantName, sprite, prop, size }: { series: AvatarSeries; assistantId: string; assistantName: string; sprite: string; prop?: Parameters<typeof Avatar>[0]["prop"]; size: number }) {
  const drawn = series.characters.find((character) => "owner" in character && character.owner === assistantId);
  return (
    <div className="cast-cell">
      {drawn ? <Avatar series={series} character={drawn.id} sprite={sprite} prop={prop} size={size} title={avatarName(drawn)} /> : <PendingAvatar name={assistantName} size={size} />}
      <span className="cast-cell-name">{assistantName}</span>
    </div>
  );
}

export function SeriesDesign({ id }: { id: string }) {
  const s = useApp();
  // 登记表里的是定义；画角色要并上生成的角色，所以用 getAvatarSeries 的那份
  const series = id === "new" || !s.avatarGen.series.some((item) => item.id === id) ? undefined : getAvatarSeries(id);
  const draftRaw = s.avatarGen.series.find((item) => item.design?.status === "draft");
  const draft = draftRaw ? getAvatarSeries(draftRaw.id) : undefined;
  const design = series?.design;
  const roles = design?.roles ?? [];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 第一次就把选角表填上（服务端渲染也看得到）；服务端的表变了才覆盖本地改动
  const [rows, setRows] = useState<AvatarRole[]>(roles);
  const [editing, setEditing] = useState<string | null>(null);
  const [actions, setActions] = useState<Record<string, string>>({});
  const [subjects, setSubjects] = useState<Record<string, string>>({});
  useEffect(() => {
    setError(null);
    setEditing(null);
    setSubjects({});
    setActions({});
  }, [id]);
  useEffect(() => {
    setRows(roles);
  }, [series?.id, JSON.stringify(roles.map((role) => [role.assistantId, role.name, role.subject, role.action, role.emblem]))]);

  const run = async (action: () => Promise<{ error: string | null }>) => {
    setBusy(true);
    setError(null);
    const { error: message } = await action();
    setBusy(false);
    if (message) setError(message);
  };
  const start = async (input: DesignFormInput) => {
    const before = new Set(s.avatarGen.series.map((item) => item.id));
    setBusy(true);
    const { error: message, view } = await designAvatarSeries.start(input);
    setBusy(false);
    const created = view?.series.find((item) => !before.has(item.id) && item.design?.status === "draft");
    if (created) openAvatarSeries(created.id);
    return message;
  };

  const current = s.settings.settings.general.avatarSeries ? getAvatarSeries(s.settings.settings.general.avatarSeries) : undefined;
  const imageOff = s.settings.settings.image.source === "off";

  if (id === "new" || !series || design?.status !== "draft") {
    return (
      <>
        <SubBack label={t("外观")} />
        <PageHead title={t("设计一套新头像")} desc={t("说一句话，选个画风；模型给每个助手选一个角色，先画主助手，满意了这张当基准，其余的带着基准画。")} />
        <StageLine current="prepare" />
        {draft && draft.id !== series?.id ? (
          <Group>
            <div className="lbl">{t("有一套还在设计中")}</div>
            <button type="button" className="list-row setting-row series-row" onClick={() => openAvatarSeries(draft.id)}>
              <Avatar series={draft} character={draft.characters[0]?.id} sprite="hob" size={36} />
              <span className="rmain rbtn series-main">
                <span className="rname">{draft.name}<span className="tag">{t("设计中")}</span></span>
                <span className="rprov">{designStage(draft)}</span>
              </span>
              <Icon name="chev" size={14} className="series-arrow" />
            </button>
            <div className="note">{t("点它接着做；下面重新填一套新的，和它互不影响。")}</div>
          </Group>
        ) : null}
        <DesignForm submitLabel={t("开始设计")} onSubmit={start} currentSeries={current} imageOff={imageOff} />
      </>
    );
  }

  const assistants = [...s.assistants].sort((a, b) => Number(b.primary) - Number(a.primary) || Number(a.hidden) - Number(b.hidden));
  const assistantOf = (assistantId: string) => assistants.find((assistant) => assistant.id === assistantId);
  const mainId = assistants.find((assistant) => assistant.primary)?.id ?? "hob";
  const runs = s.avatarGen.runs.filter((item) => item.seriesId === series.id);
  const running = runs.filter((item) => item.status === "running").length;
  const mainRun = latestRun(runs, series.id, mainId);
  const drawnOf = (assistantId: string) => series.characters.find((character) => "owner" in character && character.owner === assistantId);
  const doneCount = roles.filter((role) => drawnOf(role.assistantId)).length;
  const update = (role: AvatarRole) => setRows((current) => current.map((entry) => entry.assistantId === role.assistantId ? role : entry));
  const emblemRows = rows.filter((role) => assistantOf(role.assistantId) && lookOf(assistantOf(role.assistantId)!).emblem);
  const allEmblem = emblemRows.length > 0 && emblemRows.every((role) => role.emblem);
  const edited = (role: AvatarRole) => ({ ...role, ...(subjects[role.assistantId] !== undefined ? { subject: subjects[role.assistantId]! } : {}), ...(actions[role.assistantId] !== undefined ? { action: actions[role.assistantId]! } : {}) });
  const remove = async () => {
    if (!window.confirm(t("删掉这套系列？已画好的头像和参考图都会删掉，不能恢复。"))) return;
    const { error: message } = await designAvatarSeries.remove(series.id);
    if (message) setError(message);
    else closeSub();
  };
  const saveAndDraw = async () => {
    setBusy(true);
    setError(null);
    const saved = await designAvatarSeries.saveRoles(series.id, rows);
    if (saved.error) {
      setBusy(false);
      setError(saved.error);
      return;
    }
    const started = await designAvatarSeries.drawBase(series.id);
    setBusy(false);
    if (started.error) setError(started.error);
  };
  const recast = async () => {
    if (doneCount || rows.some((role) => role.subject !== roles.find((entry) => entry.assistantId === role.assistantId)?.subject || role.action !== roles.find((entry) => entry.assistantId === role.assistantId)?.action)) {
      if (!window.confirm(t("重新想角色会覆盖你改过的选角，已经画好的头像也会丢掉。继续？"))) return;
    }
    await run(() => designAvatarSeries.recast(series.id));
  };

  return (
    <>
      <SubBack label={t("外观")} />
      <PageHead title={series.name} desc={`${series.kind === "pixel" ? t("像素头像") : t("插画头像")} · ${designStage(series)}`} />
      {design.step ? <StageLine current={design.step} /> : null}
      {imageOff ? <div className="badline" role="alert">{t("生成头像要用图像生成，还没配置。")}<button type="button" className="link" onClick={() => setSection("image")}>{t("去设置 → 图像生成")}</button></div> : null}
      {error ? <div className="badline" role="alert">{error}</div> : null}

      <Group>
        <div className="lbl">{t("你填的")}</div>
        <div className="series-desc">{design.description}</div>
        <dl className="series-style">
          <dt>{t("画风")}</dt>
          <dd>{design.style ? avatarName(avatarStyleById(design.style) ?? { name: design.style }) : t("按描述定")}{design.styleText ? <span className="series-style-en"> · {design.styleText}</span> : null}</dd>
          <dt>{t("世界的来源")}</dt>
          <dd>{design.source ? t("沿用「{name}」的角色", { name: avatarName(getAvatarSeries(design.source)) }) : t("按这句话新想")}</dd>
        </dl>
        {design.refs.length ? <div className="series-refs">{design.refs.map((path) => <img key={path} className="series-ref-img" src={fileUrl(path, { thumb: true })} alt={t("参考图")} />)}</div> : null}
        <div className="sfoot">
          <span className="sp" />
          <button type="button" className="hob-btn" disabled={busy || running > 0} onClick={() => void remove()}>{t("删掉这套")}</button>
        </div>
      </Group>

      {!roles.length ? (
        <Group>
          {!design.step && !design.casting && !design.error ? (
            <>
              <div className="lbl">{t("旧的设计流程")}</div>
              <div className="note">{t("这套是旧的设计流程做的系列，没有选角表。已经画好的角色照样能用；剩下的可以在这套的详情页里单个重画。")}</div>
              {series.hob ? <div className="sfoot"><span className="sp" /><button type="button" className="hob-btn hob-btn-primary" disabled={busy} onClick={() => void run(() => designAvatarSeries.finish(series.id))}>{t("收进画廊")}</button></div> : null}
            </>
          ) : (
            <>
              <div className="lbl">{t("选角")}</div>
              {design.casting ? <Step line={t("模型正在读所有助手，给每个助手选一个角色…")}><Icon name="spin" size={14} className="spin" /></Step> : null}
              {!design.casting && design.error ? (
                <div className="gen-result">
                  <div className="gen-fail">{design.error}</div>
                  <div className="gen-actions"><button type="button" className="hob-btn hob-btn-primary" disabled={busy} onClick={() => void run(() => designAvatarSeries.cast(series.id))}>{t("重试")}</button></div>
                </div>
              ) : null}
              {!design.casting && !design.error ? <div className="note">{t("等模型给每个助手选角。")}</div> : null}
            </>
          )}
        </Group>
      ) : null}

      {roles.length && design.step === "cast" ? (
        <>
          <Group>
            <div className="lbl">{t("看选角")}</div>
            <div className="note">{t("每个助手在「{world}」里演一个角色。外观和动作可以直接改；有标志物的助手默认带着它，可以整套关掉。", { world: design.description.length > 40 ? `${design.description.slice(0, 40)}…` : design.description })}</div>
            {emblemRows.length ? (
              <div className="cast-all-emblem">
                <span>{allEmblem ? t("都带标志物") : t("都不带标志物")}</span>
                <button type="button" className={`tog${allEmblem ? "" : " off"}`} role="switch" aria-checked={allEmblem} aria-label={t("整套带标志物")} disabled={busy} onClick={() => setRows((current) => current.map((role) => emblemRows.some((entry) => entry.assistantId === role.assistantId) ? { ...role, emblem: !allEmblem } : role))} />
              </div>
            ) : null}
            <div className="group-card settings-card">
              {rows.map((role) => (
                <CastRow
                  key={role.assistantId}
                  role={role}
                  assistantName={assistantOf(role.assistantId)?.name ?? role.assistantId}
                  canEmblem={Boolean(assistantOf(role.assistantId) && lookOf(assistantOf(role.assistantId)!).emblem)}
                  onChange={update}
                  disabled={busy}
                />
              ))}
            </div>
            <div className="sfoot">
              <button type="button" className="hob-btn" disabled={busy} onClick={() => void recast()}>{t("重新想角色")}</button>
              <span className="sp" />
              <button type="button" className="hob-btn hob-btn-primary" disabled={busy || imageOff} onClick={() => void saveAndDraw()}>{t("开始画")}</button>
            </div>
          </Group>
          {design.error ? <div className="badline" role="alert">{design.error}</div> : null}
        </>
      ) : null}

      {roles.length && design.step === "base" ? (
        <Group>
          <div className="lbl">{t("定基准")}</div>
          <div className="note">{t("先画主助手。满意了就用这张定调：它是这套的基准，其余每张都带着它画，保持是同一套。")}</div>
          {mainRun ? (
            <div className="series-assistant">
              <GenCard run={mainRun} series={series} sprite={assistantOf(mainId)?.sprite ?? "hob"} prop={assistantOf(mainId)?.prop} onRetry={() => {
                const role = rows.find((entry) => entry.assistantId === mainId);
                const editedRole = role ? edited(role) : undefined;
                void run(() => designAvatarSeries.redraw(series.id, { assistantId: mainId, ...(editedRole ? { role: editedRole } : {}) }));
              }} />
            </div>
          ) : (
            <Step line={t("正在画主助手…")}><Icon name="spin" size={14} className="spin" /></Step>
          )}
          {rows.filter((role) => role.assistantId === mainId).map((role) => (
            <div key={role.assistantId} className="cast-row">
              <div className="lbl">{t("主助手的外观和动作")}</div>
              <div className="field"><textarea rows={3} value={subjects[role.assistantId] ?? role.subject} aria-label={t("{name}的外观", { name: t("主助手") })} onChange={(e) => setSubjects((current) => ({ ...current, [role.assistantId]: e.target.value }))} disabled={busy} /></div>
              <div className="field"><textarea rows={2} value={actions[role.assistantId] ?? role.action} aria-label={t("{name}的动作", { name: t("主助手") })} onChange={(e) => setActions((current) => ({ ...current, [role.assistantId]: e.target.value }))} disabled={busy} /></div>
            </div>
          ))}
          {mainRun?.status === "done" && mainRun.characterId ? (
            <div className="gen-result">
              <button type="button" className="hob-btn hob-btn-primary" disabled={busy} onClick={() => void run(() => designAvatarSeries.confirmBase(series.id))}>{t("用这张定调")}</button>
              <button type="button" className="hob-btn" disabled={busy} onClick={() => {
                const role = rows.find((entry) => entry.assistantId === mainId);
                const editedRole = role ? edited(role) : undefined;
                void run(() => designAvatarSeries.redraw(series.id, { assistantId: mainId, ...(editedRole ? { role: editedRole } : {}) }));
              }}>{t("重画")}</button>
            </div>
          ) : null}
        </Group>
      ) : null}

      {roles.length && design.step === "drawing" ? (
        <>
          <Group>
            <div className="lbl">{t("画其余的")}</div>
            <Step line={running > 0 ? t("正在画 · 已完成 {done} / {total}", { done: doneCount, total: roles.length }) : t("都画完了：{done} / {total}", { done: doneCount, total: roles.length })}>
              {running > 0 ? <Icon name="spin" size={14} className="spin" /> : <Icon name="check" size={14} />}
            </Step>
            <div className="note">{t("每张都带着基准画，检查不过重画最多 3 次；不满意的可以单独重画。")}</div>
            <div className="lbl">{t("全家福")}</div>
            <div className="cast-lineup">
              {roles.map((role) => {
                const assistant = assistantOf(role.assistantId);
                return <LineupCell key={role.assistantId} series={series} assistantId={role.assistantId} assistantName={assistant?.name ?? role.assistantId} sprite={assistant?.sprite ?? "hob"} prop={assistant?.prop} size={48} />;
              })}
            </div>
            <div className="note">{t("并排看一眼是不是同一套；哪张不满意在下面单独重画。")}</div>
            <div className="sfoot">
              <button type="button" className="hob-btn" disabled={busy || running > 0} onClick={() => void run(() => designAvatarSeries.generateAll(series.id))}>{t("重画没画好的")}</button>
              <span className="sp" />
              <button type="button" className="hob-btn hob-btn-primary" disabled={busy || !design.base} onClick={() => { void run(async () => { const result = await designAvatarSeries.finish(series.id); if (!result.error) await saveSettings({ general: { avatarSeries: series.id } }); return result; }); }}>{t("启用这一套")}</button>
            </div>
          </Group>

          <Group>
            <div className="lbl">{t("每一张")}</div>
            <div className="group-card settings-card">
              {roles.map((role) => {
                const assistant = assistantOf(role.assistantId);
                const latest = latestRun(runs, series.id, role.assistantId);
                const drawn = drawnOf(role.assistantId);
                const open = editing === role.assistantId;
                return (
                  <div key={role.assistantId} className="series-assistant">
                    <div className="list-row setting-row series-row">
                      {drawn ? <Avatar series={series} character={drawn.id} sprite={assistant?.sprite ?? "hob"} prop={assistant?.prop} size={36} /> : <PendingAvatar name={assistant?.name ?? role.assistantId} size={36} />}
                      <span className="rmain rbtn series-main">
                        <span className="rname">{assistant?.name ?? role.assistantId}<span className="tag">{role.name}</span></span>
                        <span className={latest?.status === "failed" && !drawn ? "rprov series-unmapped" : "rprov"} title={role.subject}>{drawn ? t("已画好") : latest?.status === "failed" ? t("生成失败") : latest ? t("正在画") : t("排队中")}</span>
                      </span>
                      {!imageOff ? <button type="button" className="hob-btn" disabled={busy} onClick={() => setEditing(open ? null : role.assistantId)}>{open ? t("收起") : t("修改")}</button> : null}
                    </div>
                    {open ? (
                      <div className="cast-row">
                        <div className="field"><textarea rows={3} value={subjects[role.assistantId] ?? role.subject} aria-label={t("{name}的外观", { name: assistant?.name ?? role.assistantId })} onChange={(e) => setSubjects((current) => ({ ...current, [role.assistantId]: e.target.value }))} disabled={busy} /></div>
                        <div className="field"><textarea rows={2} value={actions[role.assistantId] ?? role.action} aria-label={t("{name}的动作", { name: assistant?.name ?? role.assistantId })} onChange={(e) => setActions((current) => ({ ...current, [role.assistantId]: e.target.value }))} disabled={busy} /></div>
                        <div className="gen-actions">
                          <button type="button" className="hob-btn hob-btn-primary" disabled={busy} onClick={() => {
                            const editedRole = edited(role);
                            void run(() => designAvatarSeries.redraw(series.id, { assistantId: role.assistantId, role: editedRole })).then(() => setEditing(null));
                          }}>{t("重画这一张")}</button>
                        </div>
                      </div>
                    ) : null}
                    {latest && latest.status !== "done" ? <GenCard run={latest} series={series} sprite={assistant?.sprite ?? "hob"} prop={assistant?.prop} onRetry={() => void run(() => designAvatarSeries.redraw(series.id, { assistantId: role.assistantId }))} /> : null}
                  </div>
                );
              })}
            </div>
          </Group>
        </>
      ) : null}
    </>
  );
}
