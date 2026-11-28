// 助手头像：按当前头像系列渲染像素或矢量形象（数据与渲染在 shared/avatar-series.ts）。
import { createContext, useContext, useMemo, useRef, type CSSProperties, type ReactNode } from "react";
import {
  FLAME_SERIES,
  getAvatarSeries,
  renderAvatar,
  type AvatarExpressionState,
  type AvatarSeries,
  type RenderedPixelAvatar,
  type RenderedVectorPart,
} from "../../shared/avatar-series.ts";
import { t } from "../../shared/i18n.ts";
import { spriteEyes } from "../../shared/sprites.ts";
import type { CustomProp, SpriteId } from "../../shared/types.ts";

export interface AvatarSeriesContextValue {
  series: AvatarSeries;
  picks: Record<string, string>;
}

export const AvatarSeriesContext = createContext<AvatarSeriesContextValue>({
  series: FLAME_SERIES,
  picks: {},
});

export function AvatarSeriesProvider({
  series,
  picks,
  children,
}: {
  series: AvatarSeries;
  picks: Record<string, string>;
  children: ReactNode;
}) {
  const value = useMemo(() => ({ series, picks }), [series, picks]);
  return <AvatarSeriesContext.Provider value={value}>{children}</AvatarSeriesContext.Provider>;
}

/** 画好的像素图按内容缓存成 SVG 图片：同一个头像在列表里出现几十次，也只拼一次。 */
const pixelImages = new Map<string, { href: string; w: number; h: number }>();

/**
 * 不会动的像素部分画成一张图（一个节点），不再每个像素一个 <rect>：首页一次几十个头像，
 * 逐个矩形要建几千个节点，回首页时那一帧会拖慢动画。同一行里连着的同色像素合成一个矩形。
 */
function SpritePixels({ art }: { art: Pick<RenderedPixelAvatar, "rows" | "pal"> }) {
  const key = `${art.rows.join("\n")}|${JSON.stringify(art.pal)}`;
  let image = pixelImages.get(key);
  if (!image) {
    const w = Math.max(1, ...art.rows.map((row) => row.length));
    const h = Math.max(1, art.rows.length);
    let rects = "";
    art.rows.forEach((row, y) => {
      for (let x = 0; x < row.length; ) {
        const ch = row[x];
        let end = x + 1;
        while (end < row.length && row[end] === ch) end++;
        if (ch !== "." && art.pal[ch]) rects += `<rect x="${x}" y="${y}" width="${end - x + 0.02}" height="1.02" fill="${art.pal[ch]}"/>`;
        x = end;
      }
    });
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" shape-rendering="crispEdges">${rects}</svg>`;
    image = { href: `data:image/svg+xml,${encodeURIComponent(svg)}`, w, h };
    pixelImages.set(key, image);
  }
  return <image href={image.href} x={0} y={0} width={image.w} height={image.h} preserveAspectRatio="none" />;
}

function VectorPart({ part }: { part: RenderedVectorPart }) {
  return (
    <path
      d={part.d}
      fill={part.fill}
      stroke={part.stroke}
      strokeWidth={part.strokeWidth}
      strokeLinecap={part.strokeLinecap}
      strokeLinejoin={part.strokeLinejoin}
    />
  );
}

export type AvatarMark = "busy" | "ask" | "stuck" | "done";
const MARK_LABEL: Record<AvatarMark, string> = { busy: "正在工作", ask: "等你确认", stuck: "受阻", done: "已完成，未读" };

/** peek：每 30 秒看一圈（约 3.6 秒，见 styles.css 的 eye-peek）；第 n 个在忙的助手晚 n×4 秒开始，一个看完下一个才看。 */
const PEEK_GAP_S = 4;
const PEEK_TURNS = 7;

/**
 * 头像。默认是圆底（列表、卡片、头部都是它，形状一致）；free 是不带圆底的小人，只用在单独一个的地方（对话底部状态行、空对话、资料页、登录），不进列表。
 * motion：眼睛动起来，表示在忙。sprite 是 custom / custom:* 时传 prop（自画的画法）；没传或数据坏了画空手火苗。
 * 传入 assistantId 时会按当前启用的头像系列渲染对应角色；也可通过 series / character 显式指定（画廊预览与选择器用）。
 */
export function Avatar({
  assistantId,
  sprite,
  prop,
  series,
  character,
  expression,
  size,
  title,
  onClick,
  motion,
  mark,
  free,
  slot,
}: {
  assistantId?: string;
  sprite: SpriteId;
  prop?: CustomProp;
  series?: AvatarSeries | string;
  character?: string;
  expression?: AvatarExpressionState;
  size: number;
  title?: string;
  onClick?: () => void;
  motion?: "think" | "work" | "home" | "peek";
  /** 右下角状态符号：busy 正在工作、ask 等你确认、stuck 受阻、done 完成未读 */
  mark?: AvatarMark;
  free?: boolean;
  /** peek 的轮次：第几个在忙的助手，按顺序轮流看一圈，不同时动 */
  slot?: number;
}) {
  const ctx = useContext(AvatarSeriesContext);
  const lastMark = useRef(mark);
  if (mark) lastMark.current = mark;
  const displayedMark = mark ?? lastMark.current;

  const activeSeries: AvatarSeries = typeof series === "string"
    ? getAvatarSeries(series)
    : series ?? ctx.series;
  const resolvedCharacter = character ?? (assistantId ? ctx.picks[assistantId] : undefined);
  const effectiveExpression: AvatarExpressionState | undefined = expression
    ?? (mark === "ask"
      ? "ask"
      : mark === "stuck"
        ? "stuck"
        : mark === "done"
          ? "done"
          : motion === "work"
            ? "work"
            : motion === "think"
              ? "think"
              : undefined);

  const rendered = renderAvatar({
    series: activeSeries,
    characterId: resolvedCharacter,
    sprite,
    prop,
    expression: effectiveExpression,
  });

  // 动起来时眼睛单独一层：外层管看的方向，内层管眨眼，两个 transform 互不覆盖；若当前状态用了自定义表情则停用通用眼动
  const useMotion = Boolean(motion && rendered.kind !== "image" && !rendered.hasCustomExpression);
  // 图片系列没有五官级别的动画，整张图轻轻动一下（歪头 / 点头）
  const imageMotion = motion && rendered.kind === "image" ? motion : undefined;
  const split = useMotion && rendered.kind === "pixel"
    ? spriteEyes({ rows: rendered.rows, eyeBg: rendered.eyeBg })
    : undefined;
  const delaySeed = assistantId ?? resolvedCharacter ?? sprite;
  // 同一个助手在各处一样，不同助手错开起点
  const eyeDelay = useMotion || imageMotion
    ? motion === "peek"
      ? `${((slot ?? 0) % PEEK_TURNS) * PEEK_GAP_S}s`
      : `${-([...delaySeed].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 9973, 7) % 4000) / 1000}s`
    : undefined;
  // 眼睛动画的步长：四个方向分开，按这个角色眼睛周围能挪的范围算；图片系列用同一个延迟变量错开全身动作
  const vars: Record<string, string> = { "--av-size": `${size}px`, "--av-bg": rendered.bg };
  if (rendered.kind === "pixel") {
    vars["--eye-l"] = `${rendered.eyeStep.l}px`;
    vars["--eye-r"] = `${rendered.eyeStep.r}px`;
    vars["--eye-u"] = `${rendered.eyeStep.u}px`;
    vars["--eye-d"] = `${rendered.eyeStep.d}px`;
  } else if (eyeDelay) {
    vars["--eye-delay"] = eyeDelay;
  }

  return (
    <div
      className={`av${free ? " av-free" : ""}${useMotion && motion ? ` av-motion av-${motion}` : ""} av-marked`}
      title={title}
      onClick={onClick}
      style={vars as CSSProperties}
    >
      {rendered.kind === "image" ? (
        <img className={`av-img${imageMotion ? ` av-img-motion av-img-${imageMotion}` : ""}`} src={rendered.src} alt="" draggable={false} />
      ) : rendered.kind === "pixel" ? (
        <svg
          viewBox={`${rendered.offset[0]} ${rendered.offset[1]} ${rendered.size} ${rendered.size}`}
          shapeRendering="crispEdges"
          aria-hidden="true"
          style={eyeDelay ? ({ "--eye-delay": eyeDelay } as CSSProperties) : undefined}
        >
          {split && split.eyes.length > 0 ? (
            <>
              <SpritePixels art={{ rows: split.body, pal: rendered.pal }} />
              <g className="av-eyes">
                <g className="av-blink">
                  {split.eyes.map(([x, y]) => (
                    <rect key={`${x}-${y}`} x={x} y={y} width={1.02} height={1.02} fill={rendered.pal.e} />
                  ))}
                </g>
              </g>
            </>
          ) : (
            <SpritePixels art={rendered} />
          )}
        </svg>
      ) : (
        <svg
          viewBox={`0 0 ${rendered.viewBoxSize} ${rendered.viewBoxSize}`}
          aria-hidden="true"
          style={eyeDelay ? ({ "--eye-delay": eyeDelay } as CSSProperties) : undefined}
        >
          {rendered.bodyParts.map((part, idx) => (
            <VectorPart key={`b-${idx}`} part={part} />
          ))}
          {useMotion && rendered.eyeParts.length > 0 ? (
            <g className="av-eyes">
              <g className="av-blink">
                {rendered.eyeParts.map((part, idx) => (
                  <VectorPart key={`e-${idx}`} part={part} />
                ))}
              </g>
            </g>
          ) : (
            rendered.eyeParts.map((part, idx) => <VectorPart key={`e-${idx}`} part={part} />)
          )}
        </svg>
      )}
      <span className={`av-mark${mark ? " present" : ""}${displayedMark ? ` ${displayedMark}` : ""}`} aria-label={mark ? t(MARK_LABEL[mark]) : undefined} aria-hidden={!mark}><span key={displayedMark} className="av-mark-icon">{displayedMark === "busy" ? <svg viewBox="0 0 13 5"><circle className="av-dot" cx="2.5" cy="2.5" r="1.5" /><circle className="av-dot" cx="6.5" cy="2.5" r="1.5" /><circle className="av-dot" cx="10.5" cy="2.5" r="1.5" /></svg> : displayedMark === "done" ? <svg viewBox="0 0 16 16" fill="none"><path d="M3 8.5 6.5 12 13 4.5" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" /></svg> : displayedMark === "ask" ? "?" : displayedMark === "stuck" ? "!" : null}</span></span>
    </div>
  );
}
