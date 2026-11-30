// 头像详情页（设置 → 外观 → 头像里点进来）：一屏只有系列名、全家福（每个助手一个头像加名字）和主按钮。
// 过程藏在头像后面：正在生成的头像在呼吸，失败的头像角上有个红点；点开是一个小面板：大图，下面挑角色或者生成新的。
import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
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
import { displayPicks, pickedAssistantsOf } from "../../../shared/avatar-casting.ts";
import { t } from "../../../shared/i18n.ts";
import type { AssistantSummary, AvatarGenAttempt, AvatarGenCheck, AvatarGenRun, PixelAvatarResult } from "../../../shared/types.ts";
import { Icon } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";
import { acceptAvatarGen, closeSub, designAvatarSeries, exportAvatarSeries, retryAvatarGen, patchAssistant, saveSettings, setSection, startAvatarGen, startAvatarGenCast, useApp } from "../store.ts";
import { PageHead, SubBack } from "./SettingsParts.tsx";
import { SpritePicker } from "./Panel.tsx";
import { useMenu } from "./use-menu.ts";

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

/** 全家福里的一格：一个助手，或者一个还没画好、又没有助手分到的角色。 */
interface Face {
  key: string;
  name: string;
  /** 这个系列里已经画出来的角色；没有就是占位 */
  characterId?: string;
  /** 挑角色、生成新的都按这个助手来 */
  assistant?: AssistantSummary;
  /** 按角色表来的系列：重画的是角色本身，不是某个助手 */
  redrawCharacter?: string;
  running: boolean;
  /** 失败的那次生成：头像角上一个红点，点开说一句原因 */
  failed?: AvatarGenRun;
}

/** 生成失败的一句话原因：run 自己记了原因就用它，没有就用最后那次没过的检查。 */
export function failReason(run: AvatarGenRun): string {
  if (run.error) return run.error;
  const checks = run.attempts[run.attempts.length - 1]?.checks ?? [];
  return checks.filter((check) => !check.ok).map((check) => check.text).join("；") || t("生成失败");
}

/** 全家福的每一格：先按助手排，再补上角色表里还没画好、又没有助手分到的角色。 */
export function buildFaces(series: AvatarSeries, assistants: AssistantSummary[], mappings: AvatarMapping[], runs: AvatarGenRun[], casting: Record<string, boolean> = {}): Face[] {
  const faces: Face[] = assistants.map((assistant) => {
    const mapping = mappings.find((item) => item.assistantId === assistant.id)!;
    const run = latestRun(runs, series.id, assistant.id);
    // 按角色表来的系列：分到的角色还没画好，重画的是那个角色
    const castRun = mapping.pending ? latestCastRun(runs, series.id, mapping.characterId) : undefined;
    // 没画好：头像位置是占位（虚线圆加名字的第一个字）
    const placeholder = Boolean(mapping.pending);
    return {
      key: `a:${assistant.id}`,
      name: assistant.name,
      assistant,
      ...(placeholder ? {} : { characterId: mapping.characterId }),
      ...(mapping.pending ? { redrawCharacter: mapping.characterId } : {}),
      running: run?.status === "running" || castRun?.status === "running" || Boolean(casting[assistant.id] && !run),
      failed: run?.status === "failed" ? run : castRun?.status === "failed" ? castRun : undefined,
    };
  });
  const cast = castOf(series);
  if (!cast) return faces;
  // 角色表里还没画好、又没有助手分到的角色也摆进来：不然它没有地方可以重画
  const taken = new Set(mappings.map((mapping) => mapping.characterId));
  for (const character of cast.characters) {
    if (taken.has(character.id) || series.characters.some((drawn) => drawn.id === character.id)) continue;
    const castRun = latestCastRun(runs, series.id, character.id);
    faces.push({ key: `c:${character.id}`, name: avatarName(character), redrawCharacter: character.id, running: castRun?.status === "running", failed: castRun?.status === "failed" ? castRun : undefined });
  }
  return faces;
}

/** 点开一格后的小面板：大头像、失败时一句原因；助手的格子下面是「给它挑一个形象」的网格，最后一格生成新的。桌面是浮层，手机是底部抽屉。 */
export function SeriesFaceSheet({ face, series, busy, canGenerate, onRedraw, onClose }: {
  face: Face;
  series: AvatarSeries;
  busy: boolean;
  /** 这一套能生成、图像生成也开着 */
  canGenerate: boolean;
  onRedraw: () => void;
  onClose: () => void;
}) {
  return (
    <div className="series-sheet" onPointerDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="series-sheet-card" role="dialog" aria-modal="true" aria-label={face.name}>
        <div className={`series-sheet-face${face.running ? " running" : ""}`}>
          {face.characterId ? <Avatar series={series} character={face.characterId} sprite={face.assistant?.sprite ?? "hob"} prop={face.assistant?.prop} size={128} /> : <PendingAvatar name={face.name} size={128} />}
          {face.failed ? <span className="series-dot" aria-hidden="true" /> : null}
        </div>
        <div className="series-sheet-name">{face.name}</div>
        {face.failed ? <div className="series-sheet-reason">{failReason(face.failed)}</div> : null}
        {!face.assistant ? (
          // 角色表里没画好、又没有助手分到的角色：只能重画它本身
          canGenerate ? <button type="button" className="hob-btn hob-btn-primary" disabled={busy || face.running} onClick={onRedraw}>{t("重画")}</button> : null
        ) : series.supportsProps ? (
          // 画助手本人的形象（火苗）：一个角色，能改的是标志物和颜色
          <div className="series-sheet-picker">
            <SpritePicker aid={face.assistant.id} sprite={face.assistant.sprite} prop={face.assistant.prop} series={series} onDone={onClose} />
          </div>
        ) : (
          <FaceChoices face={face} assistant={face.assistant} series={series} busy={busy} canGenerate={canGenerate} onGenerate={onRedraw} />
        )}
      </div>
    </div>
  );
}

/** 这个助手在这一套里能用的角色，每格头像加名字，现在用的打勾；最后一格「＋」给它生成一个新的（失败时就是重试）。 */
function FaceChoices({ face, assistant, series, busy, canGenerate, onGenerate }: { face: Face; assistant: AssistantSummary; series: AvatarSeries; busy: boolean; canGenerate: boolean; onGenerate: () => void }) {
  const [error, setError] = useState<string | null>(null);
  // 别的助手自己生成的角色不给挑；共用的和它自己的都能挑
  const pickable = series.characters.filter((character) => !("owner" in character) || character.owner === assistant.id);
  const pick = async (characterId: string) => {
    if (characterId === face.characterId) return;
    setError(await patchAssistant(assistant.id, { avatarPicks: { [series.id]: characterId } }));
  };
  return (
    <>
      <div className="series-choices" role="group" aria-label={t("角色")}>
        {pickable.map((character) => {
          const on = character.id === face.characterId;
          return (
            <button key={character.id} type="button" className={`series-cell${on ? " on" : ""}`} aria-pressed={on} onClick={() => void pick(character.id)}>
              <span className="series-cell-face"><Avatar series={series} character={character.id} sprite={assistant.sprite} prop={assistant.prop} size={64} /></span>
              <span className="series-cell-name">{avatarName(character)}</span>
            </button>
          );
        })}
        {canGenerate ? (
          <button type="button" className={`series-cell series-new${face.running ? " running" : ""}`} disabled={busy || face.running} onClick={onGenerate}>
            <span className="series-cell-face"><span className="series-pending"><Icon name="plus" size={24} /></span></span>
            <span className="series-cell-name">{face.failed ? t("重试") : t("生成新的")}</span>
          </button>
        ) : null}
      </div>
      {error ? <div className="badline" role="alert">{error}</div> : null}
    </>
  );
}

export function SeriesDetail({ id }: { id: string }) {
  const s = useApp();
  /** 点开的那一格：助手是 a:<id>，还没画好的角色是 c:<id> */
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** 新流程里正在给哪些助手单独选角（还没开始出图） */
  const [casting, setCasting] = useState<Record<string, boolean>>({});
  const menu = useMenu();
  useEffect(() => { setOpen(null); setError(null); setCasting({}); }, [id]);
  // 新流程：这个助手的 run 出来了就不再算「正在选角」
  useEffect(() => {
    setCasting((current) => {
      const next = { ...current };
      for (const assistantId of Object.keys(current)) {
        if (s.avatarGen.runs.some((run) => run.seriesId === id && run.assistantId === assistantId)) delete next[assistantId];
      }
      return next;
    });
  }, [s.avatarGen.runs, id]);
  // 面板开着的时候 Esc 只关面板，不再传给设置页（不然会退出这一页）
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setOpen(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open]);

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
  const assistants = [...s.assistants].sort((a, b) => Number(b.primary) - Number(a.primary) || Number(a.hidden) - Number(b.hidden));
  const mappings = seriesMappings(series, assistants, { picks: displayPicks(series, assistants), picked: pickedAssistantsOf(series) });
  const missing = mappings.filter((mapping) => mapping.pending);
  // 这套系列有给新助手画头像的设计（自己设计的选角表，或自带 / 插件系列的 castDesign）：生成走新流程，不走写主体
  const newFlow = hasCastFlow(series);
  const canGenerate = Boolean(series.generation) && series.kind !== "vector";
  const imageOff = s.settings.settings.image.source === "off";
  // 导出、删除只对自己设计的系列有
  const canManage = series.origin?.source === "user";
  const faces = buildFaces(series, assistants, mappings, s.avatarGen.runs, casting);

  // regenerate：这个助手画过一次以后再画，模型写的标志物先重写一遍
  const generateOne = async (assistantId: string, regenerate = false) => {
    // 新流程：给这个助手单独选角，再带着基准画一张（已经画过的重新生成也走这里）
    if (newFlow) setCasting((current) => ({ ...current, [assistantId]: true }));
    const message = newFlow
      ? (await designAvatarSeries.generate(series.id, assistantId, regenerate)).error
      : await startAvatarGen(series.id, [assistantId]);
    if (message) setCasting((current) => ({ ...current, [assistantId]: false }));
    return message;
  };
  // 面板里的那一个动作：没画好的角色重画角色，其余重新生成这个助手的头像
  const redraw = async (face: Face) => {
    setBusy(true);
    setError(null);
    // 助手的格子：给这个助手生成一个新的（画过的照样重写模型写的标志物）；没有助手分到的角色：重画它本身
    const message = face.assistant
      ? await generateOne(face.assistant.id, Boolean(latestRun(s.avatarGen.runs, series.id, face.assistant.id)))
      : face.redrawCharacter ? await startAvatarGenCast(series.id, [face.redrawCharacter]) : t("生成失败");
    setBusy(false);
    if (message) setError(message);
  };
  const generateMissing = async () => {
    setBusy(true);
    setError(null);
    for (const mapping of missing) {
      if (latestRun(s.avatarGen.runs, series.id, mapping.assistantId)?.status === "running") continue;
      const message = await generateOne(mapping.assistantId);
      if (message) { setError(message); break; }
    }
    setBusy(false);
  };
  const use = async () => {
    setBusy(true);
    const ok = await saveSettings({ general: { avatarSeries: series.id } });
    setBusy(false);
    if (!ok) setError(s.notice ?? t("保存失败，请重试。"));
  };
  const opened = faces.find((face) => face.key === open);

  return (
    <>
      <SubBack label={t("外观")} />
      <PageHead
        title={avatarName(series)}
        actions={canManage ? (
          <button type="button" className="hob-icon-btn" aria-label={t("更多")} aria-haspopup="menu" onClick={(event) => menu.toggle(series.id, event.currentTarget)}>
            <Icon name="more" size={17} />
          </button>
        ) : null}
      />
      <div className="series-family" role="group" aria-label={t("全家福")}>
        {faces.map((face) => (
          <button key={face.key} type="button" className={`series-cell${face.running ? " running" : ""}`} onClick={() => setOpen(face.key)}>
            <span className="series-cell-face">
              {face.characterId ? <Avatar series={series} character={face.characterId} sprite={face.assistant?.sprite ?? "hob"} prop={face.assistant?.prop} size={88} /> : <PendingAvatar name={face.name} size={88} />}
              {face.failed ? <span className="series-dot" aria-hidden="true" /> : null}
            </span>
            <span className="series-cell-name">{face.name}</span>
          </button>
        ))}
      </div>
      {error ? <div className="badline" role="alert">{error}</div> : null}
      <div className="sfoot series-foot">
        {active === series.id ? (
          <button type="button" className="hob-btn hob-btn-primary" disabled>{t("正在使用")}</button>
        ) : (
          <button type="button" className="hob-btn hob-btn-primary" disabled={busy} onClick={() => void use()}>{t("使用")}</button>
        )}
        {canGenerate && missing.length && !imageOff ? (
          <button type="button" className="hob-btn" disabled={busy} onClick={() => void generateMissing()}>{t("生成 {n} 个", { n: missing.length })}</button>
        ) : null}
      </div>
      {canGenerate && missing.length && imageOff ? (
        <div className="note series-foot-note">{t("生成头像要用图像生成，还没配置。")}<button type="button" className="link" onClick={() => setSection("image")}>{t("去设置 → 图像生成")}</button></div>
      ) : null}
      {menu.menu ? createPortal(
        <div className="amenu series-menu" ref={menu.box} role="menu">
          <button type="button" role="menuitem" onClick={() => { menu.close(); void exportZip(); }}>{t("导出成插件")}</button>
          <button type="button" role="menuitem" onClick={() => { menu.close(); void remove(); }}>{t("删掉这套")}</button>
        </div>, document.body,
      ) : null}
      {opened ? createPortal(
        <SeriesFaceSheet
          face={opened}
          series={series}
          busy={busy}
          canGenerate={canGenerate && !imageOff}
          onRedraw={() => void redraw(opened)}
          onClose={() => setOpen(null)}
        />, document.body,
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
