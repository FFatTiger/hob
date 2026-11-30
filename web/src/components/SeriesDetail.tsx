// 头像详情页（设置 → 外观 → 头像的两行下面点进去）：标题下是形象和画风，然后是全家福、每个助手在这个系列里的映射（按职责 / 你选的 / 生成的 / 映射不上）、
// 使用这个系列、为映射不上的助手生成头像；生成过程展开在对应助手行下面（写主体 → 出图 → 规整 → 检查，重画追加一组）。
import { useEffect, useState, type ReactNode } from "react";
import {
  BUILTIN_AVATAR_SERIES,
  avatarName,
  getAvatarSeries,
  hasCastFlow,
  seriesMappings,
  type AvatarMapping,
  type AvatarSeries,
  type PixelAvatarSeries,
} from "../../../shared/avatar-series.ts";
import { castOf } from "../../../shared/avatar-cast.ts";
import { avatarStyleEntry, avatarStyleEntryName } from "../../../shared/avatar-styles.ts";
import { t } from "../../../shared/i18n.ts";
import type { AssistantSummary, AvatarGenAttempt, AvatarGenCheck, AvatarGenRun, PixelAvatarResult } from "../../../shared/types.ts";
import { Icon } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";
import { acceptAvatarGen, closeSub, designAvatarSeries, exportAvatarSeries, retryAvatarGen, saveSettings, setSection, startAvatarGen, startAvatarGenCast, useApp } from "../store.ts";
import { Group, PageHead, SubBack } from "./SettingsParts.tsx";
import { SpritePicker } from "./Panel.tsx";

/** 映射方式的小字说明。 */
export function mappingLabel(mapping: AvatarMapping, series: AvatarSeries, nameOf: (id: string) => string): string {
  if (mapping.pending) return t("这个角色还没画好");
  switch (mapping.kind) {
    case "auto":
      return series.id === "flame" ? t("按火苗道具") : t("按职责分配");
    case "picked":
      return t("你选的");
    case "generated":
      return t("生成的");
    case "custom":
      return t("自画道具");
    case "unmapped":
      return mapping.reason === "custom"
        ? t("映射不上：原来是自画头像")
        : t("映射不上：和{name}重复", { name: mapping.sharedWith.map(nameOf).join("、") || t("别的助手") });
  }
}

/** 一个助手在这个系列里最新的那次生成（按开始时间取最新，别依赖传入顺序）。 */
export function latestRun(runs: AvatarGenRun[], seriesId: string, assistantId: string): AvatarGenRun | undefined {
  return runs
    .filter((run) => run.seriesId === seriesId && run.assistantId === assistantId)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
}

/** 角色表里这个角色在这个系列里最新的那次生成（按角色表画的 run 没有助手，按 castCharacter 找）。 */
export function latestCastRun(runs: AvatarGenRun[], seriesId: string, characterId: string): AvatarGenRun | undefined {
  return runs
    .filter((run) => run.seriesId === seriesId && run.castCharacter === characterId)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
}

/** 还没画好的角色：虚线圆里写名字的第一个字，代替头像。 */
export function PendingAvatar({ name, size, title }: { name: string; size: number; title?: string }) {
  return <span className="series-pending" style={{ width: size, height: size, fontSize: Math.round(size * 0.45) }} title={title ?? name} aria-label={name}>{[...name][0]}</span>;
}

const kindLabel = (kind: AvatarSeries["kind"]) => kind === "image" ? t("图片系列") : kind === "pixel" ? t("像素系列") : t("矢量系列");

export function SeriesDetail({ id }: { id: string }) {
  const s = useApp();
  // 地址里的 id 不在登记表里（被删了、插件卸载了）：如实说找不到，不用火苗冒充
  const registered = s.avatarGen.series.some((item) => item.id === id) || BUILTIN_AVATAR_SERIES.some((item) => item.id === id);
  const series = getAvatarSeries(id);
  if (!registered) {
    return (
      <>
        <SubBack label={t("外观")} />
        <PageHead title={id} desc={t("找不到这套头像：它被删掉了，或者提供它的插件被卸载了。")} />
      </>
    );
  }
  const active = s.settings.settings.general.avatarSeries;
  // 看的这一套就是正在用的那一套：左边要画「换成这一套之前的样子」（火苗里助手自己的头像），不是当前的头像
  const usingThis = active === series.id;
  const cast = castOf(series);
  const [picking, setPicking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** 新流程里正在给哪些助手单独选角（还没开始出图） */
  const [casting, setCasting] = useState<Record<string, boolean>>({});
  useEffect(() => { setPicking(null); setError(null); setCasting({}); }, [id]);
  // 新流程：这个助手的 run 出来了就不再显示「正在选角」
  useEffect(() => {
    setCasting((current) => {
      const next = { ...current };
      for (const assistantId of Object.keys(current)) {
        if (s.avatarGen.runs.some((run) => run.seriesId === id && run.assistantId === assistantId)) delete next[assistantId];
      }
      return next;
    });
  }, [s.avatarGen.runs, id]);

  const assistants = [...s.assistants].sort((a, b) => Number(b.primary) - Number(a.primary) || Number(a.hidden) - Number(b.hidden));
  const mappings = seriesMappings(series, assistants);
  const nameOf = (assistantId: string) => assistants.find((a) => a.id === assistantId)?.name ?? assistantId;
  const unmapped = mappings.filter((m) => m.kind === "unmapped");
  // 这套系列有给新助手画头像的设计（自己设计的选角表，或自带 / 插件系列的 castDesign）：生成走新流程，不走写主体
  const newFlow = hasCastFlow(series);
  const canGenerate = Boolean(series.generation) && series.kind !== "vector";
  const imageOff = s.settings.settings.image.source === "off";
  const generate = async (assistantIds: string[], options: { regenerate?: boolean } = {}) => {
    setBusy(true);
    setError(null);
    for (const assistantId of assistantIds) {
      // 新流程：给这个助手单独选角，再带着基准画一张（已经画过的重新生成也走这里）
      if (newFlow) setCasting((current) => ({ ...current, [assistantId]: true }));
      const message = newFlow
        ? (await designAvatarSeries.generate(series.id, assistantId, options.regenerate === true)).error
        : await startAvatarGen(series.id, [assistantId]);
      if (message) {
        setError(message);
        setCasting((current) => ({ ...current, [assistantId]: false }));
      }
    }
    setBusy(false);
  };
  const characterName = (characterId: string) => {
    const character = series.characters.find((c) => c.id === characterId) ?? cast?.characters.find((c) => c.id === characterId);
    return character ? avatarName(character) : characterId === "custom" ? t("自画道具") : characterId;
  };
  // 生成出来的角色：显示模型起的中文短名，英文描述放在鼠标悬停里
  const englishSubject = (characterId: string) => s.avatarGen.generated.find((entry) => entry.id === characterId)?.subject;
  // 按角色表来的系列：全家福按角色表排，没画好的列出来带原因，可以重画
  const pending = cast ? cast.characters.filter((c) => !series.characters.some((drawn) => drawn.id === c.id)) : [];
  const pendingRunning = pending.filter((c) => latestCastRun(s.avatarGen.runs, series.id, c.id)?.status === "running");
  const redrawPending = (characterIds: string[]) => {
    setBusy(true);
    setError(null);
    startAvatarGenCast(series.id, characterIds).then((message) => { setBusy(false); if (message) setError(message); });
  };
  const use = async () => {
    setBusy(true);
    const ok = await saveSettings({ general: { avatarSeries: series.id } });
    setBusy(false);
    if (!ok) setError(s.notice ?? t("保存失败，请重试。"));
  };

  return (
    <>
      <SubBack label={t("外观")} />
      <PageHead title={avatarName(series)} desc={kindLabel(series.kind)} />
      <div className="note">
        {t("形象：{cast}（{n} 个角色）· 画风：{style}", {
          cast: cast ? avatarName(cast) : avatarName(series),
          n: cast ? cast.characters.length : series.characters.length,
          style: avatarStyleEntryName(avatarStyleEntry(series)),
        })}
        {cast && pending.length ? t("，还有 {n} 个没画好", { n: pending.length }) : null}
      </div>
      {series.origin?.source === "user" && !cast ? <div className="note">{t("自己设计的系列：每个助手的角色都是在这台机器上生成的。可以导出成插件包分享给别人。")}</div> : null}
      {series.origin?.source === "user" && cast ? <div className="note">{t("自己设计的系列：沿用角色表，角色表里的每个角色都是在这台机器上用新画风画的。可以导出成插件包分享给别人。")}</div> : null}
      {series.origin?.source === "plugin" ? <div className="note">{t("来自插件{plugin}的系列，只读：不能在这里改画法，可以为映射不上的助手生成。", { plugin: series.origin.pluginName ? `「${series.origin.pluginName}」` : "" })}</div> : null}
      {error ? <div className="badline" role="alert">{error}</div> : null}

      <Group>
        <div className="series-family" aria-label={t("全家福")}>
          {cast
            ? cast.characters.map((character) => series.characters.some((drawn) => drawn.id === character.id)
              ? <Avatar key={character.id} series={series} character={character.id} sprite="hob" size={40} title={avatarName(character)} />
              : <PendingAvatar key={character.id} name={avatarName(character)} size={40} title={t("还没画好")} />)
            : [...series.characters].sort((a, b) => Number(b.id === series.hob) - Number(a.id === series.hob)).map((character) => (
              <Avatar key={character.id} series={series} character={character.id} sprite="hob" size={40} title={englishSubject(character.id) ?? avatarName(character)} />
            ))}
        </div>
        {cast && pending.length ? (
          <div className="series-pending-list">
            {pending.map((character) => {
              const latest = latestCastRun(s.avatarGen.runs, series.id, character.id);
              const runningNow = latest?.status === "running";
              return (
                <div key={character.id} className="list-row setting-row series-row">
                  <PendingAvatar name={avatarName(character)} size={36} title={character.subject} />
                  <span className="rmain rbtn series-main">
                    <span className="rname">{avatarName(character)}</span>
                    <span className={latest?.status === "failed" ? "rprov series-unmapped" : "rprov"}>{runningNow ? t("正在生成") : latest?.status === "failed" ? latest.error ?? t("生成失败") : t("还没画好")}</span>
                  </span>
                  {!runningNow && !imageOff ? <button type="button" className="hob-btn" disabled={busy} onClick={() => redrawPending([character.id])}>{t("重画")}</button> : null}
                </div>
              );
            })}
            <div className="note">
              {t("没画好的角色：分到它的助手先退回火苗头像，画好以后自动换上。")}
              {pending.length > 1 && pendingRunning.length < pending.length && !imageOff ? <button type="button" className="hob-btn" disabled={busy} onClick={() => redrawPending(pending.filter((c) => latestCastRun(s.avatarGen.runs, series.id, c.id)?.status !== "running").map((c) => c.id))}>{t("重画没画好的 {n} 个", { n: pending.length - pendingRunning.length })}</button> : null}
            </div>
          </div>
        ) : null}
      </Group>

      <Group>
        <div className="lbl">{t("你的助手在这个系列里")}</div>
        <div className="group-card settings-card">
          {assistants.map((assistant) => {
            const mapping = mappings.find((m) => m.assistantId === assistant.id)!;
            const run = latestRun(s.avatarGen.runs, series.id, assistant.id);
            const running = run?.status === "running";
            const castingNow = casting[assistant.id] && !run;
            return (
              <div key={assistant.id} className="series-assistant">
                <div className="list-row setting-row series-row">
                  {usingThis
                    ? series.id === "flame"
                      // 火苗正在用：左右本来就是同一个，只留右边那个
                      ? null
                      // 火苗里按助手自己的 sprite / prop 画：自画道具也画出来，不带用户在别的系列里手选过的角色
                      : <Avatar series="flame" sprite={assistant.sprite} prop={assistant.prop} size={36} title={t("原来的头像")} />
                    : <Avatar assistantId={assistant.id} sprite={assistant.sprite} prop={assistant.prop} size={36} title={t("现在的头像")} />}
                  {usingThis && series.id === "flame" ? null : <Icon name="arrowDown" size={14} className="series-arrow" />}
                  <Avatar series={series} character={mapping.characterId} sprite={assistant.sprite} prop={assistant.prop} size={36} title={t("在这个系列里的角色")} />
                  <button type="button" className="rmain rbtn series-main" onClick={() => setPicking(picking === assistant.id ? null : assistant.id)} aria-expanded={picking === assistant.id} title={englishSubject(mapping.characterId) ?? t("换一个角色")}>
                    <span className="rname">{assistant.name}{assistant.primary ? <span className="tag">{t("主助手")}</span> : null}</span>
                    <span className="rprov">
                      <span title={englishSubject(mapping.characterId)}>{characterName(mapping.characterId)}</span> · <span className={mapping.kind === "unmapped" ? "series-unmapped" : undefined}>{castingNow ? t("正在选角") : mappingLabel(mapping, series, nameOf)}</span>
                    </span>
                  </button>
                  {mapping.pending && canGenerate && !running && !imageOff ? (
                    <button type="button" className="hob-btn" disabled={busy} onClick={() => redrawPending([mapping.characterId])}>{t("重画")}</button>
                  ) : null}
                  {mapping.kind === "unmapped" && canGenerate && !running && !castingNow && !imageOff ? (
                    <button type="button" className="hob-btn" disabled={busy || imageOff} onClick={() => void generate([assistant.id], { regenerate: run ? true : false })}>
                      {run ? t("重新生成") : t("生成")}
                    </button>
                  ) : null}
                </div>
                {picking === assistant.id ? (
                  <div className="series-picker">
                    <SpritePicker aid={assistant.id} sprite={assistant.sprite} prop={assistant.prop} series={series} onDone={() => setPicking(null)} />
                  </div>
                ) : null}
                {run ? <GenCard run={run} series={series} sprite={assistant.sprite} prop={assistant.prop} newFlow={newFlow} onUsePreset={() => setPicking(assistant.id)} onRetry={() => void generate([assistant.id], { regenerate: true })} /> : null}
              </div>
            );
          })}
        </div>
      </Group>

      <div className="sfoot series-foot">
        {active === series.id ? (
          <button type="button" className="hob-btn hob-btn-primary" disabled>{t("正在使用")}</button>
        ) : (
          <button type="button" className="hob-btn hob-btn-primary" disabled={busy} onClick={() => void use()}>{t("使用这个系列")}</button>
        )}
        {canGenerate ? (
          unmapped.length && !imageOff ? (
            <button type="button" className="hob-btn" disabled={busy} onClick={() => void generate(unmapped.filter((m) => latestRun(s.avatarGen.runs, series.id, m.assistantId)?.status !== "running").map((m) => m.assistantId))}>
              {t("为 {n} 个助手生成头像", { n: unmapped.length })}
            </button>
          ) : imageOff ? (
            <span className="sline">{t("生成头像要用图像生成，还没配置。")}<button type="button" className="link" onClick={() => setSection("image")}>{t("去设置 → 图像生成")}</button></span>
          ) : null
        ) : null}
      </div>
      {canGenerate && unmapped.length && !imageOff ? <div className="note series-cost">{newFlow ? t("新助手先单独选角，再带着基准画一张；每个助手至少调用 1 次图像生成，检查不过重画会多几次（最多 3 次）。") : t("每个助手至少调用 1 次图像生成，检查不过重画会多几次（最多 3 次）；写主体用默认的对话模型。")}</div> : null}
      {series.id === "flame" ? <div className="note series-cost">{t("火苗系列靠自画道具区分助手，不用生成。点一行可以换道具。")}</div> : null}
      {series.origin?.source === "user" ? (
        <Group>
          <div className="sfoot">
            <button type="button" className="hob-btn" disabled={busy} onClick={() => void exportZip()}>{t("导出成插件")}</button>
            <span className="sp" />
            <button type="button" className="hob-btn" disabled={busy} onClick={() => void remove()}>{t("删掉这套")}</button>
          </div>
          <div className="note">{t("导出的插件包只带系列数据和图片，不带哪个助手用哪个角色；别人装上以后在画廊里按职责给助手分角色。")}</div>
        </Group>
      ) : null}
    </>
  );

  async function exportZip() {
    setBusy(true);
    const message = await exportAvatarSeries(series.id);
    setBusy(false);
    if (message) setError(message);
  }

  async function remove() {
    if (!window.confirm(t("删掉这套系列？已生成的角色、参考图都会删掉，不能恢复。"))) return;
    const { error: message } = await designAvatarSeries.remove(series.id);
    if (message) setError(message);
    else closeSub();
  }
}

type StepKey = "subject" | "image" | "normalize" | "check";
type StepState = "active" | "done" | "failed";

const stepLabel = (key: StepKey) => key === "subject" ? t("写主体") : key === "image" ? t("出图") : key === "normalize" ? t("规整") : t("检查");

/** 一次出图里已经走过的步骤和各自的状态；还没走到的步骤不列出。 */
export function attemptSteps(attempt: AvatarGenAttempt, isLast: boolean, current: StepKey | undefined): { key: StepKey; state: StepState }[] {
  const steps: { key: StepKey; state: StepState }[] = [];
  const pending = (key: StepKey) => isLast && current === key;
  if (attempt.image) steps.push({ key: "image", state: "done" });
  else if (attempt.error) steps.push({ key: "image", state: "failed" });
  else if (pending("image")) steps.push({ key: "image", state: "active" });
  if (!attempt.image) return steps;
  if (attempt.result) steps.push({ key: "normalize", state: "done" });
  else if (attempt.error) steps.push({ key: "normalize", state: "failed" });
  else if (pending("normalize")) steps.push({ key: "normalize", state: "active" });
  if (!attempt.result) return steps;
  if (attempt.checks) steps.push({ key: "check", state: attempt.checks.every((check) => check.ok) ? "done" : "failed" });
  else if (pending("check")) steps.push({ key: "check", state: "active" });
  return steps;
}

/** 一行一步：进行中有动画，完成打勾，失败打叉；右边是这一步的产物。 */
function Step({ label, state, children }: { label: string; state: StepState; children?: ReactNode }) {
  return (
    <div className={`gen-step ${state}`}>
      <span className="gen-state" aria-hidden="true">
        {state === "active" ? <Icon name="spin" size={14} className="spin" /> : state === "done" ? <Icon name="check" size={14} /> : <Icon name="close" size={14} />}
      </span>
      <span className="gen-label">{label}</span>
      <span className="gen-product">{children}</span>
    </div>
  );
}

/** 规整后的像素结果（还不一定是角色）：套一个临时系列画出来，放大看。 */
function PixelPreview({ result, size }: { result: PixelAvatarResult; size: number }) {
  const character = { id: "candidate", name: "candidate", keywords: [], defaultColor: "slate" as const, art: result.art, pal: result.pal, eyeBg: result.eyeBg, eyeColor: result.eyeColor };
  const series: PixelAvatarSeries = { id: "candidate", name: "candidate", kind: "pixel", size: result.art.length, ink: result.ink, hob: "candidate", supportsProps: false, colorSlots: {}, characters: [character] };
  return <Avatar series={series} character="candidate" sprite="hob" size={size} />;
}

function Checks({ checks }: { checks: AvatarGenCheck[] }) {
  return (
    <ul className="gen-checks">
      {checks.map((check) => (
        <li key={check.key} className={check.ok ? "ok" : "bad"}>
          {check.ok ? <Icon name="check" size={13} /> : <Icon name="close" size={13} />}
          <span>{check.text}</span>
        </li>
      ))}
    </ul>
  );
}

function failureOf(attempt: AvatarGenAttempt): string {
  if (attempt.error) return attempt.error;
  return (attempt.checks ?? []).filter((check) => !check.ok).map((check) => check.text).join("；");
}

/** 生成进度卡：一个助手一次生成。每一步一行；重画追加一组「第 n 次：原因 …」。完成后是最终头像和两个按钮，失败是原因和重试。 */
export function GenCard({ run, series, sprite, prop, newFlow, onRetry, onUsePreset }: {
  run: AvatarGenRun;
  series: AvatarSeries;
  sprite: string;
  prop?: AssistantSummary["prop"];
  onRetry: () => void;
  /** 这套系列走新流程：失败时「重试」也重新选角、带着基准画，不走老的写主体那一套 */
  newFlow?: boolean;
  /** 失败时「改用预设角色」；设计新系列时没有预设，不传就不出这个按钮 */
  onUsePreset?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = run.status === "running" ? run.step : undefined;
  const accept = async () => {
    setBusy(true);
    const message = await acceptAvatarGen(run.id);
    setBusy(false);
    if (message) setError(message);
  };
  const retry = async () => {
    // 新流程的系列：失败也重新选角、带着基准画，和「生成」「重新生成」走同一条路
    if (newFlow) {
      onRetry();
      return;
    }
    setBusy(true);
    setError(null);
    const message = await retryAvatarGen(run.id);
    setBusy(false);
    if (message) setError(message);
  };
  const product = (attempt: AvatarGenAttempt, key: StepKey): ReactNode => {
    if (key === "image") return attempt.image ? <img className="gen-thumb" src={attempt.image.path} alt={t("出图的原图")} width={48} height={48} /> : attempt.error ? <span className="gen-text bad">{attempt.error}</span> : null;
    if (key === "normalize") {
      return attempt.result?.kind === "pixel" ? <PixelPreview result={attempt.result} size={48} />
        : attempt.result?.kind === "image" ? <img className="gen-thumb" src={attempt.result.src} alt={t("规整后的结果")} width={48} height={48} />
        : attempt.error ? <span className="gen-text bad">{attempt.error}</span> : null;
    }
    return attempt.checks ? <Checks checks={attempt.checks} /> : null;
  };
  return (
    <div className="gen-card" role="status" aria-live="polite">
      <div className="gen-head">
        <span className="gen-title">
          {run.status === "running" ? t("正在生成 · 第 {n} 次", { n: run.attempts.length || 1 }) : run.status === "done" ? t("已生成 · 共 {n} 次出图", { n: run.attempts.length }) : t("生成失败 · 共 {n} 次出图", { n: run.attempts.length })}
        </span>
        {run.shortName ? <span className="gen-subject" title={run.subject}>{run.shortName}</span> : null}
      </div>
      <Step label={run.castCharacter || run.role ? t("角色") : newFlow ? t("选角") : stepLabel("subject")} state={run.subject ? "done" : current === "subject" ? "active" : newFlow && !run.castCharacter && !run.role && run.status === "failed" ? "failed" : "done"}>
        {run.subject ? <span className="gen-text" title={run.subject}>{run.shortName}</span> : null}
      </Step>
      {run.attempts.map((attempt, index) => (
        <div key={attempt.n} className="gen-attempt">
          {index > 0 ? (
            <div className="gen-retry">
              {attempt.subjectSwitch ? <span title={attempt.subjectSwitch.subject}>{t("第 {n} 次：换了主体「{name}」 · 原因 {reason}", { n: attempt.n, name: attempt.subjectSwitch.shortName, reason: failureOf(run.attempts[index - 1]!) })}</span>
                : t("第 {n} 次：原因 {reason}", { n: attempt.n, reason: failureOf(run.attempts[index - 1]!) })}
            </div>
          ) : null}
          {attemptSteps(attempt, index === run.attempts.length - 1, current).map(({ key, state }) => (
            <Step key={key} label={stepLabel(key)} state={state}>{product(attempt, key)}</Step>
          ))}
        </div>
      ))}
      {run.status === "done" && run.characterId ? (
        <div className="gen-result">
          <div className="gen-sizes">
            {[24, 40, 64].map((size) => <Avatar key={size} series={series} character={run.characterId} sprite={sprite} prop={prop} size={size} />)}
          </div>
          <div className="gen-actions">
            {run.auto || run.castCharacter ? null : <button type="button" className="hob-btn hob-btn-primary" disabled={busy} onClick={() => void accept()}>{t("用这个")}</button>}
            <span className="gen-auto" title={run.castCharacter ? t("按职责分给助手") : t("生成好自动换上")}>{run.castCharacter ? t("按职责分给助手") : run.auto ? t("已自动换上") : null}</span>
            <button type="button" className="hob-btn" disabled={busy} onClick={onRetry}>{t("重新生成")}</button>
          </div>
        </div>
      ) : null}
      {run.status === "failed" ? (
        <div className="gen-result">
          <div className="gen-fail">{run.error}</div>
          <div className="gen-actions">
            <button type="button" className="hob-btn hob-btn-primary" disabled={busy} onClick={() => void retry()}>{t("重试")}</button>
            {onUsePreset ? <button type="button" className="hob-btn" disabled={busy} onClick={onUsePreset}>{t("改用预设角色")}</button> : null}
          </div>
        </div>
      ) : null}
      {error ? <div className="badline" role="alert">{error}</div> : null}
    </div>
  );
}
