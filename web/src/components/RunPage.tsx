// 执行过程页（任务详情和助手回复的执行过程共用）：舞台（头像、标题、正在做什么、柱子）、过程列表、交付文件卡片。
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { t } from "../../../shared/i18n.ts";
import type { JobStep } from "../../../shared/types.ts";
import { Icon } from "../icons.tsx";
import { fileUrl, openFilePreview } from "../store.ts";
import { Markdown } from "./Markdown.tsx";
import { Avatar } from "../sprites.tsx";
import { isPreviewImage } from "../image-group.ts";
import { barCapacity, barHeight, barsOf, currentRow, fmtClock, fmtStepDur, mergeBars, nowLabel, rowMs, type Bar, type ProcRow, type StepKind } from "../run-steps.ts";
import { ContextMeter } from "./ContextMeter.tsx";
import { diffLines } from "../steps.ts";

/** 进行中每秒走一下（用于总用时和正在跑那一步的用时） */
export function useNow(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  return now;
}

/** 柱子区的宽度：放得下几根由它决定。拿不到 ResizeObserver 时按 600px 算。 */
function useWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(600);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth || 600);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setWidth(el.clientWidth || 600));
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

/** 第几轮 + 头像 + 名字 + 时间：舞台最上面那行小灰字；多轮时轮次切换放在标题下面。 */
export function StageHead({ assistantId, sprite, name, when, title, rounds }: {
  assistantId?: string;
  sprite?: string;
  name?: string;
  when: string;
  title?: string;
  rounds?: { count: number; current: number; onPick: (index: number) => void };
}) {
  return (
    <>
      <div className="run-who">
        {assistantId ? <Avatar assistantId={assistantId} sprite={sprite ?? ""} size={22} /> : null}
        <span>{[name, when].filter(Boolean).join(" · ")}</span>
      </div>
      {title ? <h1 className="run-title">{title}</h1> : null}
      {rounds ? (
        <div className="hob-chips run-rounds" role="tablist" aria-label={t("轮次")}>
          {Array.from({ length: rounds.count }, (_, index) => (
            <button key={index} role="tab" aria-selected={index === rounds.current} className={`hob-chip${index === rounds.current ? " on" : ""}`} onClick={() => rounds.onPick(index)}>
              {rounds.count > 4 ? index + 1 : t("第 {n} 轮", { n: index + 1 })}
            </button>
          ))}
        </div>
      ) : null}
    </>
  );
}

/** 进行中：「正在做什么」卡片。停住了（stale）时对象下面写一行警示。 */
export function NowCard({ label, obj, mono, clock, warn, children }: {
  label: string;
  obj?: string;
  mono?: boolean;
  clock?: number;
  warn?: string;
  children?: ReactNode;
}) {
  return (
    <div className="run-now">
      <span className="run-pulse" aria-hidden="true" />
      <div className="run-now-what">
        <b>{label}</b>
        {obj ? <span className={mono ? "mono" : undefined} title={obj}>{obj}</span> : null}
        {warn ? <em className="run-warn">{warn}</em> : null}
        {children}
      </div>
      {clock !== undefined ? <div className="run-clock">{fmtClock(clock)}</div> : null}
    </div>
  );
}

/** 做完：一行状态。tone 决定颜色：ok 绿、bad 红、mute 灰、text 正文色。 */
export function DoneLine({ tone, text, icon }: { tone: "ok" | "bad" | "mute" | "text"; text: string; icon?: boolean }) {
  return (
    <div className={`run-state ${tone}`}>
      {icon ? <Icon name="check" size={16} w={2} /> : null}
      <span>{text}</span>
    </div>
  );
}

const KIND_CLASS: Record<StepKind, string> = {
  run: "run", read: "read", list: "read", edit: "edit", write: "edit", search: "search", web: "read", done: "done", think: "read", say: "read", other: "read",
};

/** 柱子：一步一根，按用时对数缩放，颜色按动作；在跑的那根浅蓝呼吸。onPick 有就是按钮（点了滚到那一步）。 */
export function StageBars({ rows, elapsedMs, height = 40, onPick }: {
  rows: ProcRow[];
  elapsedMs: number;
  height?: number;
  onPick?: (id: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const width = useWidth(ref);
  const bars = mergeBars(barsOf(rows, elapsedMs), barCapacity(width));
  const max = Math.max(0, ...bars.filter((bar) => !bar.ev).map((bar) => bar.ms));
  return (
    <div className="run-bars" ref={ref}>
      {bars.map((bar: Bar) => bar.ev ? (
        <span key={bar.id} className="run-cut" />
      ) : onPick ? (
        <button
          key={bar.id}
          type="button"
          className={`run-bar k-${KIND_CLASS[bar.kind]}${bar.running ? " cur" : ""}`}
          style={{ height: barHeight(bar.ms, max, height) }}
          title={bar.label}
          aria-label={bar.label}
          onClick={() => onPick(bar.ids[0]!)}
        />
      ) : (
        <span key={bar.id} className={`run-bar k-${KIND_CLASS[bar.kind]}${bar.running ? " cur" : ""}`} style={{ height: barHeight(bar.ms, max, height) }} title={bar.label} />
      ))}
    </div>
  );
}

/** 柱子下面一行：左边「N 步」，右边上下文用量（拿不到就不显示）。 */
export function StageFoot({ count, contextPercent, compacting }: { count: number; contextPercent?: number; compacting?: boolean }) {
  return (
    <div className="run-foot">
      <span>{t("{n} 步", { n: count })}</span>
      <ContextMeter percent={contextPercent} compacting={compacting} />
    </div>
  );
}

/** 任务内容：默认只露出一段（底部渐隐），超出才给「展开全文」；短的不出这一行。 */
export function Instruction({ text }: { text: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) setLong(el.scrollHeight > 170);
  }, [text]);
  return (
    <div className={`run-brief${long && !open ? " clamp" : ""}`}>
      <div className="run-brief-body" ref={ref}>
        <Markdown className="run-brief-md" text={text} />
      </div>
      {long ? (
        <button type="button" className="run-brief-more" onClick={() => setOpen((value) => !value)}>
          <Icon name="chev" size={14} />
          {open ? t("收起") : t("展开全文")}
          <small>{t("约 {n} 字", { n: text.length })}</small>
        </button>
      ) : null}
    </div>
  );
}

/** 过程默认收起时的一块：整条柱子 + 「N 步 ›」，点开变成列表。 */
export function ProcessStrip({ rows, elapsedMs, onOpen }: { rows: ProcRow[]; elapsedMs: number; onOpen: () => void }) {
  const steps = rows.filter((row) => row.type === "tool").length;
  return (
    <button type="button" className="run-strip" onClick={onOpen}>
      <StageBars rows={rows} elapsedMs={elapsedMs} height={28} />
      <span className="run-strip-n">{t("{n} 步", { n: steps })} <Icon name="chev" size={14} /></span>
    </button>
  );
}

/** 展开过程的状态：哪些行展开着、列表是否展开、要滚到哪一步。 */
export function useProcess(initialListOpen = false) {
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [listOpen, setListOpen] = useState(initialListOpen);
  const [focus, setFocus] = useState<string | null>(null);
  const toggle = (id: string) => setOpen((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const reveal = (id: string) => {
    setListOpen(true);
    setOpen((prev) => new Set(prev).add(id));
    setFocus(id);
  };
  useEffect(() => {
    if (!focus) return;
    const target = Array.from(document.querySelectorAll<HTMLElement>("[data-step]")).find((el) => el.dataset.step === focus);
    const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    target?.scrollIntoView({ block: "center", behavior: reduced ? "instant" : "smooth" });
    setFocus(null);
  }, [focus]);
  return { open, toggle, listOpen, setListOpen, reveal };
}

/** 过程列表：三列（时间 | 动作和对象 | 用时），展开的内容接在这一行下面。 */
export function ProcessList({ rows, elapsedMs, cwd, process }: {
  rows: ProcRow[];
  elapsedMs: number;
  cwd?: string;
  process: ReturnType<typeof useProcess>;
}) {
  if (!rows.length) return <div className="run-empty">{t("还没有执行步骤")}</div>;
  return (
    <div className="run-list">
      {rows.map((row) => row.type === "event" ? (
        <div key={row.id} className="run-ev">
          <span>{[row.label, row.text].filter(Boolean).join("：")}</span>
        </div>
      ) : (
        <ProcLine key={row.id} row={row} elapsedMs={elapsedMs} open={process.open.has(row.id)} onToggle={() => process.toggle(row.id)} cwd={cwd} />
      ))}
    </div>
  );
}

function ProcLine({ row, elapsedMs, open, onToggle, cwd }: { row: Exclude<ProcRow, { type: "event" }>; elapsedMs: number; open: boolean; onToggle: () => void; cwd?: string }) {
  const bad = row.type === "tool" && Boolean(row.step.isError);
  const ms = rowMs(row, elapsedMs);
  const body = row.type === "tool" ? <ToolBody step={row.step} cwd={cwd} /> : row.type === "think" ? <div className="run-think">{row.text}</div> : <Markdown className="run-say" text={row.text} />;
  const canOpen = row.type !== "tool" || hasBody(row.step);
  const obj = row.label.obj;
  return (
    <>
      <span className="run-t">{fmtClock(row.offsetMs)}</span>
      <button
        type="button"
        className={`run-m${row.running ? " live" : ""}${bad ? " bad" : ""}`}
        data-step={row.id}
        aria-expanded={canOpen ? open : undefined}
        disabled={!canOpen}
        onClick={onToggle}
      >
        <span className="run-ic">{row.running ? <Icon name="spin" size={14} className="spin" /> : <Icon name={row.label.icon} size={14} />}</span>
        <span className="run-v">{row.label.verb}</span>
        <span className={`run-o${row.label.mono ? " mono" : ""}${row.type === "think" ? " think" : ""}`} title={obj}>{obj}</span>
      </button>
      <span className={`run-d${row.running ? " live" : ""}`}>{row.type === "tool" || row.type === "think" ? fmtStepDur(ms) : ""}</span>
      {open && canOpen ? <div className="run-x">{body}</div> : null}
    </>
  );
}

function hasBody(step: JobStep): boolean {
  if (step.output || step.outputPath) return true;
  if (step.isError) return false;
  const args = step.args ?? {};
  return Object.keys(args).length > 0 && step.name !== "bash";
}

function editPairs(step: JobStep): { oldText: string; newText: string }[] {
  const edits = (step.args as { edits?: unknown } | undefined)?.edits;
  if (!Array.isArray(edits)) return [];
  return edits.map((edit) => ({
    oldText: String((edit as { oldText?: unknown })?.oldText ?? ""),
    newText: String((edit as { newText?: unknown })?.newText ?? ""),
  }));
}

/** 工具展开的内容：修改显示差异；命令输出和读到的内容放深色终端块。 */
function ToolBody({ step, cwd }: { step: JobStep; cwd?: string }) {
  const args = step.args ?? {};
  const pairs = editPairs(step);
  const path = String(args.path ?? "");
  const abs = path.startsWith("/") ? path : cwd && path ? `${cwd.replace(/\/+$/, "")}/${path}` : "";
  const command = step.name === "bash" ? String(args.command ?? "") : "";
  const text = step.output ?? (command ? "" : step.name === "write" ? "" : JSON.stringify(args, null, 2));
  return (
    <div className="run-body">
      {pairs.length ? (
        <>
          {abs ? <button type="button" className="run-path mono" title={abs} onClick={() => openFilePreview(abs)}>{path}</button> : null}
          {pairs.map((pair, index) => <DiffBlock key={index} before={pair.oldText} after={pair.newText} />)}
        </>
      ) : null}
      {step.name === "write" && typeof args.contentLength === "number" ? <div className="run-kv">{t("{n} 字", { n: String(args.contentLength) })}</div> : null}
      {text || command ? <pre className="run-term">{command ? `$ ${command}${text ? `\n${text}` : ""}` : text}</pre> : null}
      {step.outputPath ? (
        <button type="button" className="run-file-link" onClick={() => openFilePreview(step.outputPath!)}>
          <Icon name="doc" size={12} />
          {t("完整输出")}
        </button>
      ) : null}
    </div>
  );
}

function DiffBlock({ before, after }: { before: string; after: string }) {
  const lines = diffLines(before, after);
  return (
    <div className="jd-diff">
      {lines.map((line, index) => (
        <div className={`dl ${line.sign === "-" ? "del" : line.sign === "+" ? "add" : ""}`} key={index}>
          <span className="sg">{line.sign}</span>
          <span className="mono">{line.text || " "}</span>
        </div>
      ))}
    </div>
  );
}

/** 文件角标：按扩展名分四类颜色，其余灰。 */
export function fileTone(name: string): { label: string; cls: string } {
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  const label = ext ? ext.toUpperCase().slice(0, 4) : "";
  if (/^(md|markdown|txt|doc|docx|pdf|rtf)$/.test(ext)) return { label, cls: "doc" };
  if (/^(csv|tsv|xls|xlsx|numbers)$/.test(ext)) return { label, cls: "table" };
  if (/^(js|mjs|cjs|ts|tsx|jsx|py|sh|rb|go|rs|json|html|css|sql)$/.test(ext)) return { label, cls: "code" };
  if (isPreviewImage(name)) return { label, cls: "img" };
  return { label, cls: "other" };
}

/** 交付的文件：每个一张浅灰卡片，点开走文件预览；图片直接给缩略图。 */
export function FileCards({ files }: { files: { path: string; name: string; size?: number; error?: boolean }[] }) {
  return (
    <div className="run-files">
      {files.map((file) => {
        const tone = fileTone(file.name);
        const image = isPreviewImage(file.path);
        return (
          <button key={file.path} type="button" className="run-file" data-image-path={image ? file.path : undefined} onClick={(event) => openFilePreview(file.path, undefined, { origin: event.currentTarget })}>
            {image ? <img className="run-file-thumb" src={fileUrl(file.path, { thumb: true })} alt="" /> : null}
            <span className={`run-ft ${tone.cls}`}>{tone.label}</span>
            <span className="run-file-text">
              <b>{file.name}</b>
              <small>{file.error ? t("大小读取失败") : file.size !== undefined ? formatBytes(file.size) : ""}</small>
            </span>
          </button>
        );
      })}
    </div>
  );
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

/** 当前在跑的那一步（或末尾的思考）的说明，给「正在做什么」卡片用。 */
export function nowOf(rows: ProcRow[]): { label: string; obj?: string; mono?: boolean } {
  const row = currentRow(rows);
  if (!row) return { label: t("正在思考") };
  return { label: nowLabel(row.label.kind), obj: row.type === "think" ? row.text.split("\n")[0] : row.label.obj, mono: row.label.mono };
}

