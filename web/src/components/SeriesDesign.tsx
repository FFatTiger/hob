// 设计一套新系列（设置 → 外观 → 画廊末尾的「设计一套新系列」，或点一套设计中的系列进来接着做）：
// 填名字、类型、角色（沿用「动物」角色表 / 新想一类角色）、画风描述、参考图 → 写画风（对话模型）→ 看样图（走 296 的进度卡，可以单独重画）→
// 满意了画完整套，全部跑完进画廊。改描述重来回到第一步，已生成的样图丢掉；也可以删掉整套。
// 沿用角色表时：写画风是两行；样图先画主助手那个角色（狮子），再按角色表画 3 个；画完整套把角色表里剩下的都画完。
// 这时每一行是一个角色（不是助手），生成的角色不带 owner，助手按职责自动分到角色。
import { useEffect, useRef, useState, type ReactNode } from "react";
import { avatarName, getAvatarSeries, type AvatarSeries } from "../../../shared/avatar-series.ts";
import { ANIMALS_CAST, castOf, isPendingCastCharacter, type CastCharacter } from "../../../shared/avatar-cast.ts";
import { t } from "../../../shared/i18n.ts";
import { Icon } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";
import { closeSub, designAvatarSeries, fileUrl, openAvatarSeries, setSection, useApp } from "../store.ts";
import { GenCard, latestCastRun, latestRun, PendingAvatar } from "./SeriesDetail.tsx";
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
  if (design.generateAll) return castOf(series) ? t("正在画完整套") : t("正在给所有助手生成");
  // 沿用角色表时主助手的角色一开始就定了，样图那一行看得出它在画；新想角色的要等 Hob 的样图出来
  if (!castOf(series) && !series.hob) return t("正在出 Hob 的样图");
  return t("看样图");
}

/** 角色表那一行：「角色：动物 · 16 个」。 */
export function castLabel(cast: { name: string; nameEn?: string; characters: readonly unknown[] }): string {
  return t("角色：{cast} · {n} 个", { cast: avatarName(cast), n: cast.characters.length });
}

function Step({ line, children }: { line: string; children?: ReactNode }) {
  return <div className="gen-step active"><span className="gen-state">{children}</span><span className="gen-label series-step-label">{line}</span></div>;
}

export interface DesignFormInput {
  name: string;
  kind: "pixel" | "image";
  description: string;
  refs: string[];
  /** 沿用的角色表 id；null 是新想一类角色 */
  cast: string | null;
}

/** 设计表单：新开一套，或改描述重来（带着原来的值）。 */
export function DesignForm({ initial, onSubmit, onCancel, submitLabel }: {
  initial?: { name: string; kind: "pixel" | "image"; description: string; refs: string[]; cast?: string | null };
  onSubmit: (input: DesignFormInput) => Promise<string | null>;
  onCancel?: () => void;
  submitLabel: string;
}) {
  const [name, setName] = useState(initial?.name ?? "");
  const [kind, setKind] = useState<"pixel" | "image">(initial?.kind ?? "pixel");
  const [cast, setCast] = useState<string | null>(initial?.cast === undefined ? ANIMALS_CAST.id : initial.cast);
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
    const message = await onSubmit({ name: name.trim(), kind, description: description.trim(), refs, cast });
    setBusy(false);
    if (message) setError(message);
  };
  const castName = avatarName(ANIMALS_CAST);
  return (
    <Group>
      <div className="lbl">{t("系列名")}</div>
      <div className="field"><input value={name} maxLength={30} placeholder={t("如「小怪兽」「圆脸机器人」")} onChange={(e) => setName(e.target.value)} disabled={busy} /></div>
      <div className="lbl">{t("类型")}</div>
      <Seg items={[{ key: "pixel", label: t("像素头像") }, { key: "image", label: t("插画头像") }]} value={kind} onChange={setKind} disabled={busy} />
      <div className="note">{kind === "pixel" ? t("像素头像：眼睛会动。网格大小、2×2 眼睛、描边和颜色数由 Hob 定死，这套里的角色都能用火苗那套眼神动画。") : t("插画头像：每个角色一张 256×256 的小图，不跟助手颜色变，思考时整张图轻轻动一下。")}</div>
      <div className="lbl">{t("角色")}</div>
      <Seg
        items={[{ key: "cast", label: t("沿用「{cast}」", { cast: castName }) }, { key: "new", label: t("新想一类角色") }]}
        value={cast ? "cast" : "new"}
        onChange={(key) => setCast(key === "cast" ? ANIMALS_CAST.id : null)}
        disabled={busy}
      />
      <div className="note">
        {cast
          ? t("保留现有的 {n} 个{cast}角色，只换画风；助手按职责分到角色，和自带系列一样。", { n: ANIMALS_CAST.characters.length, cast: castName })
          : t("按描述新想一类角色，每个助手一个自己的；先生成 Hob 和另外 {n} 个的样图看效果。", { n: SAMPLE_COUNT })}
      </div>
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
      <div className="note">{t("参考图可选，最多 {n} 张：出样图时交给出图模型当参考。", { n: MAX_REFS })}</div>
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
  const start = async (input: DesignFormInput) => {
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
  const cast = castOf(series);
  const imageOff = s.settings.settings.image.source === "off";
  const runs = s.avatarGen.runs.filter((item) => item.seriesId === series.id);
  const running = runs.filter((item) => item.status === "running").length;
  const assistants = [...s.assistants].sort((a, b) => Number(b.primary) - Number(a.primary) || Number(a.hidden) - Number(b.hidden));
  const redraw = (target: { assistantId: string } | { character: string }) => run(() => designAvatarSeries.redraw(series.id, target));
  const remove = async () => {
    if (!window.confirm(t("删掉这套系列？已生成的样图和参考图都会删掉，不能恢复。"))) return;
    const { error: message } = await designAvatarSeries.remove(series.id);
    if (message) setError(message);
    else closeSub();
  };

  // 沿用角色表：样图是主助手那个角色 + 按角色表顺序的前 3 个；画完整套是角色表里剩下的
  const castRows: CastCharacter[] = cast ? [cast.characters.find((c) => c.id === cast.hob)!, ...cast.characters.filter((c) => c.id !== cast.hob).slice(0, SAMPLE_COUNT)] : [];
  const castRest: CastCharacter[] = cast ? cast.characters.filter((c) => !castRows.some((r) => r.id === c.id)) : [];
  const castRestRuns = (character: CastCharacter) => latestCastRun(runs, series.id, character.id);
  const castRestRunning = castRest.filter((c) => castRestRuns(c)?.status === "running").length;
  const castRestDone = castRest.filter((c) => !isPendingCastCharacter(series, c.id)).length;
  const castPending = cast ? cast.characters.filter((c) => isPendingCastCharacter(series, c.id)).length : 0;

  /** 按角色表的一行：这个角色画没画好、最新一次生成的状态、重画。 */
  const castRow = (character: CastCharacter) => {
    const latest = latestCastRun(runs, series.id, character.id);
    const drawn = series.characters.find((c) => c.id === character.id);
    const status = drawn
      ? t("已画好")
      : latest?.status === "failed" ? t("生成失败")
        : latest?.status === "running" ? t("正在生成")
          : design.sampled || design.generateAll ? t("排队中") : t("等主助手的角色画完");
    return (
      <div key={character.id} className="series-assistant">
        <div className="list-row setting-row series-row">
          {drawn
            ? <Avatar series={series} character={character.id} sprite="hob" size={36} title={t("样图")} />
            : <PendingAvatar name={avatarName(character)} size={36} title={character.subject} />}
          <span className="rmain rbtn series-main">
            <span className="rname">{avatarName(character)}{character.id === cast?.hob ? <span className="tag">{t("Hob 的角色")}</span> : null}</span>
            <span className={latest?.status === "failed" && !drawn ? "rprov series-unmapped" : "rprov"} title={character.subject}>{status}</span>
          </span>
          {latest && latest.status !== "running" && !imageOff ? (
            <button type="button" className="hob-btn" disabled={busy} onClick={() => void redraw({ character: character.id })}>{t("重画")}</button>
          ) : null}
        </div>
        {latest ? <GenCard run={latest} series={series} sprite="hob" onRetry={() => void redraw({ character: character.id })} /> : null}
      </div>
    );
  };

  const sampleRows = assistants.filter((a) => a.primary || runs.some((item) => item.assistantId === a.id) || Boolean(ownerOf(series, a.id)));
  const rest = assistants.filter((a) => !sampleRows.includes(a));
  const restRunning = runs.filter((item) => item.status === "running" && rest.some((a) => a.id === item.assistantId)).length;
  const restFailed = rest.filter((a) => !ownerOf(series, a.id) && runs.some((item) => item.assistantId === a.id && item.status === "failed")).length;
  const restDone = rest.length - restRunning - restFailed;

  return (
    <>
      <SubBack label={t("外观")} />
      <PageHead title={series.name} desc={`${kindLabel(series.kind)} · ${designStage(series)}`} />
      {imageOff ? <div className="badline" role="alert">{t("生成头像要用图像生成，还没配置。")}<button type="button" className="link" onClick={() => setSection("image")}>{t("去设置 → 图像生成")}</button></div> : null}
      {error ? <div className="badline" role="alert">{error}</div> : null}

      {editing ? (
        <DesignForm
          initial={{ name: series.name, kind: series.kind === "pixel" ? "pixel" : "image", description: design.description, refs: [], cast: cast?.id ?? null }}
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
            {cast ? <div className="note">{castLabel(cast)}</div> : null}
            {design.refs.length || series.hob ? <div className="note">{t("出样图时带的参考：")}{[...design.refs.map((_, i) => t("参考图 {n}", { n: i + 1 })), ...(series.hob && !isPendingCastCharacter(series, series.hob) ? [t("Hob 的样图")] : [])].join("、")}</div> : null}
          </>
        ) : null}
      </Group>

      {generation && cast ? (
        <Group>
          <div className="lbl">{t("2 · 看样图")}</div>
          <div className="note">{t("先画 Hob 的角色，再按角色表画 {n} 个：角色不变，主体用的是角色表里的外观描述，只换画法；检查不过重画最多 3 次，不满意的可以单独重画。", { n: SAMPLE_COUNT })}</div>
          <div className="group-card settings-card">{castRows.map(castRow)}</div>
        </Group>
      ) : null}

      {generation && !cast ? (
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
                      <button type="button" className="hob-btn" disabled={busy} onClick={() => void redraw({ assistantId: assistant.id })}>{t("重画")}</button>
                    ) : null}
                  </div>
                  {latest ? <GenCard run={latest} series={series} sprite={assistant.sprite} prop={assistant.prop} onRetry={() => void redraw({ assistantId: assistant.id })} /> : null}
                </div>
              );
            })}
          </div>
        </Group>
      ) : null}

      {series.hob && cast ? (
        <Group>
          <div className="lbl">{t("3 · 画完整套")}</div>
          {design.generateAll ? (
            <>
              <Step line={running > 0 ? t("按角色表画第 {n} 个 / 共 {m} 个", { n: Math.min(castRestDone + castRestRunning, castRest.length), m: castRest.length }) : t("都跑完了，这套系列进画廊了")}>
                {running > 0 ? <Icon name="spin" size={14} className="spin" /> : <Icon name="check" size={14} />}
              </Step>
              {running === 0 && castPending ? <div className="note">{t("有 {n} 个角色没画好，这套系列照样能用；进详情页可以重画。", { n: castPending })}</div> : null}
              <div className="group-card settings-card">{castRest.map(castRow)}</div>
            </>
          ) : (
            <>
              <div className="note">{restRunning > 0 || running > 0 ? t("样图还在出，等它跑完再画完整套。") : t("角色表里剩下的 {n} 个角色排队画完，全部跑完这套系列就进画廊；每个角色至少 1 次图像生成，检查不过重画会多几次（最多 3 次）。", { n: castRest.length })}</div>
              <div className="sfoot">
                <button type="button" className="hob-btn hob-btn-primary" disabled={busy || imageOff || running > 0} onClick={() => void run(() => designAvatarSeries.generateAll(series.id))}>{t("画完整套")}</button>
                {castRest.length ? <button type="button" className="hob-btn" disabled={busy || running > 0} onClick={() => void run(() => designAvatarSeries.finish(series.id))}>{t("先这样，剩下的以后再说")}</button> : null}
              </div>
            </>
          )}
        </Group>
      ) : null}

      {series.hob && !cast ? (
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
                      {latest ? <GenCard run={latest} series={series} sprite={assistant.sprite} prop={assistant.prop} onRetry={() => void redraw({ assistantId: assistant.id })} /> : null}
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
