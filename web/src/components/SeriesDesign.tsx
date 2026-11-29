// 设计一套新系列（设置 → 外观 → 画廊末尾的「设计一套新系列」，或点一套设计中的系列进来接着做）：
// 填名字、类型、画风描述、参考图 → 写画风（对话模型，三行）→ 看样图（Hob 和另外 3 个助手，走 296 的进度卡，可以单独重画）→
// 满意了「给所有助手生成」，全部跑完进画廊。改描述重来回到第一步，已生成的样图丢掉；也可以删掉整套。
import { useEffect, useRef, useState, type ReactNode } from "react";
import { avatarName, getAvatarSeries, type AvatarSeries } from "../../../shared/avatar-series.ts";
import { t } from "../../../shared/i18n.ts";
import { Icon } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";
import { closeSub, designAvatarSeries, fileUrl, openAvatarSeries, setSection, useApp } from "../store.ts";
import { GenCard, latestRun } from "./SeriesDetail.tsx";
import { Group, PageHead, Seg, SubBack } from "./SettingsParts.tsx";

const MAX_REFS = 3;
const SAMPLE_COUNT = 3;

const kindLabel = (kind: AvatarSeries["kind"]) => kind === "pixel" ? t("像素头像") : t("插画头像");
const ownerOf = (series: AvatarSeries, assistantId: string) => series.characters.find((c) => "owner" in c && c.owner === assistantId);

/** 出图模板里的英文画风（骨架里 Style: 那一句的后半）。 */
function englishStyleOf(prompt: string): string {
  const match = /Style: ([^]+?)(?:\. Keep a one-pixel|, consistent with the reference images\.)/.exec(prompt);
  return match?.[1] ?? "";
}

/** 设计到哪一步了的小字。 */
export function designStage(series: AvatarSeries): string {
  const design = series.design;
  if (!design) return "";
  if (design.step === "style") return t("正在写画风");
  if (design.error) return t("写画风失败");
  if (!series.generation) return t("等写画风");
  if (!series.hob) return t("正在出 Hob 的样图");
  if (design.generateAll) return t("正在给所有助手生成");
  return t("看样图");
}

function Step({ line, children }: { line: string; children?: ReactNode }) {
  return <div className="gen-step active"><span className="gen-state">{children}</span><span className="gen-label series-step-label">{line}</span></div>;
}

/** 设计表单：新开一套，或改描述重来（带着原来的值）。 */
export function DesignForm({ initial, onSubmit, onCancel, submitLabel }: {
  initial?: { name: string; kind: "pixel" | "image"; description: string; refs: string[] };
  onSubmit: (input: { name: string; kind: "pixel" | "image"; description: string; refs: string[] }) => Promise<string | null>;
  onCancel?: () => void;
  submitLabel: string;
}) {
  const [name, setName] = useState(initial?.name ?? "");
  const [kind, setKind] = useState<"pixel" | "image">(initial?.kind ?? "pixel");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [refs, setRefs] = useState<string[]>(initial?.refs ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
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
    const message = await onSubmit({ name: name.trim(), kind, description: description.trim(), refs });
    setBusy(false);
    if (message) setError(message);
  };
  return (
    <Group>
      <div className="lbl">{t("系列名")}</div>
      <div className="field"><input value={name} maxLength={30} placeholder={t("如「小怪兽」「圆脸机器人」")} onChange={(e) => setName(e.target.value)} disabled={busy} /></div>
      <div className="lbl">{t("类型")}</div>
      <Seg items={[{ key: "pixel", label: t("像素头像") }, { key: "image", label: t("插画头像") }]} value={kind} onChange={setKind} disabled={busy} />
      <div className="note">{kind === "pixel" ? t("像素头像：眼睛会动。网格大小、2×2 眼睛、描边和颜色数由 Hob 定死，这套里的角色都能用火苗那套眼神动画。") : t("插画头像：每个角色一张 256×256 的小图，不跟助手颜色变，思考时整张图轻轻动一下。")}</div>
      <div className="lbl">{t("画风描述")}</div>
      <div className="field"><textarea rows={4} value={description} maxLength={2000} placeholder={t("一段话，比如：圆滚滚的小怪兽，柔和的糖果色，粗描边，眯眯眼")} onChange={(e) => setDescription(e.target.value)} disabled={busy} /></div>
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
      <div className="note">{t("参考图可选，最多 {n} 张：写画风时告诉模型长什么样，出样图时给出图模型当参考。", { n: MAX_REFS })}</div>
      {error ? <div className="badline" role="alert">{error}</div> : null}
      <div className="sfoot">
        {onCancel ? <button type="button" className="hob-btn" disabled={busy} onClick={onCancel}>{t("取消")}</button> : null}
        <span className="sp" />
        <button type="button" className="hob-btn hob-btn-primary" disabled={busy || !name.trim() || !description.trim()} onClick={() => void submit()}>{submitLabel}</button>
      </div>
    </Group>
  );
}

export function SeriesDesign({ id }: { id: string }) {
  const s = useApp();
  // 登记表里的是定义；画角色要并上生成的角色，所以用 getAvatarSeries 的那份
  const series = id === "new" || !s.avatarGen.series.some((item) => item.id === id) ? undefined : getAvatarSeries(id);
  const draftRaw = s.avatarGen.series.find((item) => item.design?.status === "draft");
  const draft = draftRaw ? getAvatarSeries(draftRaw.id) : undefined;
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setEditing(false); setError(null); }, [id]);

  const run = async (action: () => Promise<{ error: string | null }>) => {
    setBusy(true);
    setError(null);
    const { error: message } = await action();
    setBusy(false);
    if (message) setError(message);
  };
  const start = async (input: { name: string; kind: "pixel" | "image"; description: string; refs: string[] }) => {
    const before = new Set(s.avatarGen.series.map((item) => item.id));
    setBusy(true);
    const { error: message, view } = await designAvatarSeries.start(input);
    setBusy(false);
    // 开始以后切到那套系列的进度页：登记表里新出现的那套
    const created = view?.series.find((item) => !before.has(item.id) && item.design?.status === "draft");
    if (created) openAvatarSeries(created.id);
    return message;
  };

  if (id === "new" || !series || series.design?.status !== "draft") {
    return (
      <>
        <SubBack label={t("外观")} />
        <PageHead title={t("设计一套新系列")} desc={t("用一段话描述画风，也可以附参考图；先看样图，满意了再给所有助手生成。")} />
        {draft && draft.id !== series?.id ? (
          <Group>
            <div className="lbl">{t("有一套还在设计中")}</div>
            <button type="button" className="list-row setting-row series-row" onClick={() => openAvatarSeries(draft.id)}>
              <Avatar series={draft} character={draft.hob || undefined} sprite="hob" size={36} />
              <span className="rmain rbtn series-main">
                <span className="rname">{draft.name}<span className="tag">{t("设计中")}</span></span>
                <span className="rprov">{designStage(draft)}</span>
              </span>
              <Icon name="chev" size={14} className="series-arrow" />
            </button>
            <div className="note">{t("点它接着做；下面重新填一套新的，和它互不影响。")}</div>
          </Group>
        ) : null}
        <DesignForm submitLabel={t("开始设计")} onSubmit={start} />
      </>
    );
  }

  const design = series.design;
  const generation = series.generation;
  const imageOff = s.settings.settings.image.source === "off";
  const runs = s.avatarGen.runs.filter((item) => item.seriesId === series.id);
  const running = runs.filter((item) => item.status === "running").length;
  const assistants = [...s.assistants].sort((a, b) => Number(b.primary) - Number(a.primary) || Number(a.hidden) - Number(b.hidden));
  const sampleRows = assistants.filter((a) => a.primary || runs.some((item) => item.assistantId === a.id) || Boolean(ownerOf(series, a.id)));
  const rest = assistants.filter((a) => !sampleRows.includes(a));
  const restRunning = runs.filter((item) => item.status === "running" && rest.some((a) => a.id === item.assistantId)).length;
  const restFailed = rest.filter((a) => !ownerOf(series, a.id) && runs.some((item) => item.assistantId === a.id && item.status === "failed")).length;
  const restDone = rest.length - restRunning - restFailed;
  const redraw = (assistantId: string) => run(() => designAvatarSeries.redraw(series.id, assistantId));
  const remove = async () => {
    if (!window.confirm(t("删掉这套系列？已生成的样图和参考图都会删掉，不能恢复。"))) return;
    const { error: message } = await designAvatarSeries.remove(series.id);
    if (message) setError(message);
    else closeSub();
  };

  return (
    <>
      <SubBack label={t("外观")} />
      <PageHead title={series.name} desc={`${kindLabel(series.kind)} · ${designStage(series)}`} />
      {imageOff ? <div className="badline" role="alert">{t("生成头像要用图像生成，还没配置。")}<button type="button" className="link" onClick={() => setSection("image")}>{t("去设置 → 图像生成")}</button></div> : null}
      {error ? <div className="badline" role="alert">{error}</div> : null}

      {editing ? (
        <DesignForm
          initial={{ name: series.name, kind: series.kind === "pixel" ? "pixel" : "image", description: design.description, refs: [] }}
          submitLabel={t("重新开始")}
          onCancel={() => setEditing(false)}
          onSubmit={(input) => designAvatarSeries.restart(series.id, input).then(({ error: message }) => { if (!message) setEditing(false); return message; })}
        />
      ) : (
        <Group>
          <div className="lbl">{t("你填的")}</div>
          <div className="series-desc">{design.description}</div>
          {design.refs.length ? <div className="series-refs">{design.refs.map((path) => <img key={path} className="series-ref-img" src={path} alt={t("参考图")} />)}</div> : null}
          <div className="sfoot">
            <button type="button" className="hob-btn" disabled={busy || running > 0} onClick={() => setEditing(true)}>{t("改描述重来")}</button>
            <span className="sp" />
            <button type="button" className="hob-btn" disabled={busy} onClick={() => void remove()}>{t("删掉这套")}</button>
          </div>
          <div className="note">{t("改描述重来会丢掉已生成的样图，回到写画风那一步。")}</div>
        </Group>
      )}

      <Group>
        <div className="lbl">{t("1 · 写画风")}</div>
        {design.step === "style" ? <Step line={t("正在写画风…")}><Icon name="spin" size={14} className="spin" /></Step> : null}
        {design.error ? (
          <div className="gen-result">
            <div className="gen-fail">{design.error}</div>
            <div className="gen-actions"><button type="button" className="hob-btn hob-btn-primary" disabled={busy} onClick={() => void run(() => designAvatarSeries.retryStyle(series.id))}>{t("重试")}</button></div>
          </div>
        ) : null}
        {generation ? (
          <>
            <dl className="series-style">
              <dt>{t("主体类别")}</dt><dd>{generation.subjectClass ?? t("（模型没给）")}</dd>
              <dt>{t("画风")}</dt><dd>{generation.style}</dd>
              <dt>{t("出图用的英文画风")}</dt><dd className="series-style-en">{englishStyleOf(generation.prompt)}</dd>
            </dl>
            {design.refs.length || series.hob ? <div className="note">{t("出样图时带的参考：")}{[...design.refs.map((_, i) => t("参考图 {n}", { n: i + 1 })), ...(series.hob ? [t("Hob 的样图")] : [])].join("、")}</div> : null}
          </>
        ) : null}
      </Group>

      {generation ? (
        <Group>
          <div className="lbl">{t("2 · 看样图")}</div>
          <div className="note">{t("先给 Hob 和另外 {n} 个助手出样图，每个助手一个角色，眼睛能动、风格一致才留；不满意的可以单独重画。", { n: SAMPLE_COUNT })}</div>
          <div className="group-card settings-card">
            {sampleRows.map((assistant) => {
              const latest = latestRun(runs, series.id, assistant.id);
              const mine = ownerOf(series, assistant.id);
              return (
                <div key={assistant.id} className="series-assistant">
                  <div className="list-row setting-row series-row">
                    <Avatar assistantId={assistant.id} sprite={assistant.sprite} prop={assistant.prop} size={36} title={t("现在的头像")} />
                    <Icon name="arrowDown" size={14} className="series-arrow" />
                    <Avatar series={series} character={mine?.id} sprite={assistant.sprite} prop={assistant.prop} size={36} title={t("样图")} />
                    <span className="rmain rbtn series-main">
                      <span className="rname">{assistant.name}{assistant.primary ? <span className="tag">{t("主助手")}</span> : null}</span>
                      <span className="rprov">{mine ? avatarName(mine) : latest?.status === "failed" ? t("生成失败") : latest ? t("正在生成") : t("排队中")}</span>
                    </span>
                    {latest && latest.status !== "running" && !imageOff ? (
                      <button type="button" className="hob-btn" disabled={busy} onClick={() => void redraw(assistant.id)}>{t("重画")}</button>
                    ) : null}
                  </div>
                  {latest ? <GenCard run={latest} series={series} sprite={assistant.sprite} prop={assistant.prop} onRetry={() => void redraw(assistant.id)} /> : null}
                </div>
              );
            })}
          </div>
        </Group>
      ) : null}

      {series.hob ? (
        <Group>
          <div className="lbl">{t("3 · 给所有助手生成")}</div>
          {design.generateAll ? (
            <>
              <Step line={running > 0 ? t("正在给 {n} 个助手生成 · 已完成 {done} / {total}", { n: rest.length, done: restDone, total: rest.length }) : t("都跑完了，这套系列进画廊了")}>
                {running > 0 ? <Icon name="spin" size={14} className="spin" /> : <Icon name="check" size={14} />}
              </Step>
              <div className="group-card settings-card">
                {rest.map((assistant) => {
                  const latest = latestRun(runs, series.id, assistant.id);
                  const mine = ownerOf(series, assistant.id);
                  return (
                    <div key={assistant.id} className="series-assistant">
                      <div className="list-row setting-row series-row">
                        <Avatar series={series} character={mine?.id || series.hob} sprite={assistant.sprite} prop={assistant.prop} size={36} />
                        <span className="rmain rbtn series-main">
                          <span className="rname">{assistant.name}</span>
                          <span className={latest?.status === "failed" && !mine ? "rprov series-unmapped" : "rprov"}>{mine ? avatarName(mine) : latest?.status === "failed" ? t("生成失败") : latest ? t("正在生成") : t("排队中")}</span>
                        </span>
                      </div>
                      {latest ? <GenCard run={latest} series={series} sprite={assistant.sprite} prop={assistant.prop} onRetry={() => void redraw(assistant.id)} /> : null}
                    </div>
                  );
                })}
              </div>
            </>
          ) : (
            <>
              <div className="note">{restRunning > 0 ? t("样图还在出，等它跑完再给所有助手生成。") : t("每个助手至少调用 1 次图像生成，检查不过重画会多几次（最多 3 次）；剩下的 {n} 个助手排队生成，全部跑完这套系列就进画廊。", { n: rest.length })}</div>
              <div className="sfoot">
                <button type="button" className="hob-btn hob-btn-primary" disabled={busy || imageOff || restRunning > 0 || !rest.length} onClick={() => void run(() => designAvatarSeries.generateAll(series.id))}>{t("给所有助手生成")}</button>
                {rest.length ? <button type="button" className="hob-btn" disabled={busy || restRunning > 0} onClick={() => void run(() => designAvatarSeries.finish(series.id))}>{t("先这样，剩下的以后再说")}</button> : null}
              </div>
            </>
          )}
        </Group>
      ) : null}
    </>
  );
}
