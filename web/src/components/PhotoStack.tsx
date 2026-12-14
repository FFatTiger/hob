// 几张图片叠成一摞（微信的做法）：左右拖最上面那张，后面那张跟着手指慢慢浮上来；
// 拖过一小段就换到下一张，被拖走的那张回到最底下。点一下打开当前这张。
// 切换的过渡播到一半就按住：先把每张图屏幕上的位置写死在它自己的 style 上、关掉过渡，从这儿接着拖，不跳。
import { t } from "../../../shared/i18n.ts";
import { useLayoutEffect, useRef, useState } from "react";
import { photoUrl } from "../store.ts";

/** 拖多远算换一张（px） */
const SWITCH = 50;
/** 拖多远后面那张完全浮到最上面的位置（px） */
const RISE = 110;

/** 按下时过渡还没播完：记下写死了位置的几张图，顶张从写死的地方跟着手指走。 */
interface Frozen {
  imgs: HTMLImageElement[];
  top: HTMLImageElement;
  matrix: string;
}

export function PhotoStack({ photos, onOpen }: { photos: string[]; onOpen: (path: string, origin: HTMLElement) => void }) {
  const [top, setTop] = useState(0);
  const [dx, setDx] = useState(0);
  const stack = useRef<HTMLDivElement>(null);
  const frozen = useRef<Frozen | null>(null);
  const drag = useRef<{ id: number; x: number; moved: boolean } | null>(null);
  const n = photos.length;
  const rise = Math.min(1, Math.abs(dx) / RISE);

  // 还回去：摘掉写死的 transform 和过渡，样式表接管
  const thaw = () => {
    for (const img of frozen.current?.imgs ?? []) {
      img.style.transform = "";
      img.style.transition = "";
    }
    frozen.current = null;
  };

  // 松手或切换以后：React 先把新的 --dx / 层次写进 DOM，同一帧里再还回去，样式表的过渡从写死的位置接到新位置
  useLayoutEffect(() => {
    if (!drag.current && frozen.current) thaw();
  }, [top, dx]);

  const end = (open: boolean) => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    const switching = d.moved && Math.abs(dx) > SWITCH;
    if (!d.moved) {
      if (open && stack.current) onOpen(photos[top], stack.current);
    } else if (switching) {
      setTop((top + 1) % n);
    }
    setDx(0);
    // 没有状态变化就不会重新渲染，等不到上面那个 effect：现在就还回去
    if (frozen.current && !switching && dx === 0) thaw();
  };

  return (
    <div
      className={`album-stack${dx ? " dragging" : ""}`}
      ref={stack}
      role="group"
      aria-label={t("{n} 张图片，左右滑动切换，点击查看", { n })}
      onPointerDown={(event) => {
        drag.current = { id: event.pointerId, x: event.clientX, moved: false };
        event.currentTarget.setPointerCapture(event.pointerId);
        const el = event.currentTarget;
        if (!el.getAnimations({ subtree: true }).length) return;
        // 切换的过渡播到一半就按住：每张图屏幕上的 transform 写回它自己、关掉过渡
        const imgs = [...el.querySelectorAll<HTMLImageElement>("img")];
        const topImg = el.querySelector<HTMLImageElement>('img[data-depth="0"]') ?? imgs[0];
        if (!topImg) return;
        frozen.current = { imgs, top: topImg, matrix: getComputedStyle(topImg).transform };
        for (const img of imgs) {
          img.style.transition = "none";
          img.style.transform = getComputedStyle(img).transform;
        }
      }}
      onPointerMove={(event) => {
        const d = drag.current;
        if (!d || d.id !== event.pointerId) return;
        const moved = event.clientX - d.x;
        if (!d.moved && Math.abs(moved) < 6) return;
        d.moved = true;
        setDx(moved);
        // 写死的那一摞：顶张在写死的位置上跟着手指走（样式表的 --dx 这时候被写死的 transform 盖住了）
        const f = frozen.current;
        if (f) f.top.style.transform = `translate(${moved}px, 0) ${f.matrix}`;
      }}
      onPointerUp={() => end(true)}
      onPointerCancel={() => end(false)}
    >
      {photos.map((path, j) => {
        const depth = (j - top + n) % n;
        if (depth > 2) return null;
        // 最上面那张跟着手指走、略转；后面的按拖动距离往前挪（浮上来）
        const d = depth === 0 ? 0 : depth - rise;
        const style = {
          "--d": d,
          "--dx": depth === 0 ? `${dx}px` : "0px",
          "--rot": depth === 0 ? `${dx * 0.06}deg` : "0deg",
          zIndex: n - depth,
        } as React.CSSProperties;
        return <img key={path} src={photoUrl(path)} alt="" draggable={false} data-depth={depth} style={style} />;
      })}
    </div>
  );
}
