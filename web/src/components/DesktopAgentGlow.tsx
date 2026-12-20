import type { DesktopAgentActivity } from "../../../shared/types.ts";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { subscribeEvents, MOCK } from "../store.ts";
import { desktopMockScene } from "../mock.ts";
import { useDesktopScreens } from "../desktop-screens.ts";
import { useDesktopDemo } from "./DesktopMockScreen.tsx";
const DEFAULT_DESKTOP_WIDTH = 1280;
const DEFAULT_DESKTOP_HEIGHT = 800;
const SYSTEM_CURSOR_HEIGHT = 20;
const MIN_CURSOR_HEIGHT = 9;
const MOVE_MS = 180;

export interface DesktopAgentGlowProps { screen: string; taken: boolean }
interface CursorPoint {
  x: number;
  y: number;
  width: number;
  height: number;
  action?: DesktopAgentActivity["action"];
  key: number;
}
interface CursorPosition { x: number; y: number; size: number }

export function desktopAgentCursorSize(displayWidth: number, desktopWidth: number): number {
  if (!Number.isFinite(displayWidth) || !Number.isFinite(desktopWidth) || desktopWidth <= 0) return MIN_CURSOR_HEIGHT;
  return Math.max(MIN_CURSOR_HEIGHT, SYSTEM_CURSOR_HEIGHT * displayWidth / desktopWidth);
}

/** The edge glow marks ownership, independently of whether a turn is active. */
export function desktopAgentGlowVisible(taken: boolean, controlTaken: boolean): boolean { return !taken && !controlTaken; }

export function pointInFrame(point: CursorPoint, displayWidth: number, displayHeight: number): CursorPosition {
  const scale = Math.min(displayWidth / point.width, displayHeight / point.height);
  const offsetX = (displayWidth - point.width * scale) / 2;
  const offsetY = (displayHeight - point.height * scale) / 2;
  return { x: offsetX + Math.max(0, Math.min(point.width, point.x)) * scale,
    y: offsetY + Math.max(0, Math.min(point.height, point.y)) * scale,
    size: desktopAgentCursorSize(point.width * scale, point.width) };
}

export function DesktopAgentGlow({ screen, taken }: DesktopAgentGlowProps) {
  const [controlTaken, setControlTaken] = useState(taken);
  const [point, setPoint] = useState<CursorPoint | null>(null);
  const [click, setClick] = useState<CursorPoint | null>(null);
  const [typing, setTyping] = useState(false);
  const [reading, setReading] = useState(false);
  const [reduced, setReduced] = useState(false);
  const [frameSize, setFrameSize] = useState({ width: DEFAULT_DESKTOP_WIDTH, height: DEFAULT_DESKTOP_HEIGHT });
  const frameRef = useRef<HTMLDivElement>(null);
  const lastStarted = useRef(-Infinity);
  const isReading = useRef(false);
  const snapshot = useDesktopScreens();
  const demo = MOCK && desktopMockScene() === "ready";
  const demoFrame = useDesktopDemo(demo);
  const activity = demo ? demoFrame.activity : snapshot.agentActivity?.[screen];
  const visible = desktopAgentGlowVisible(taken, controlTaken);
  const working = visible && activity?.active === true;

  useEffect(() => {
    setPoint(null); setClick(null); lastStarted.current = -Infinity;
    setControlTaken(taken);
    return subscribeEvents((event) => {
      if (event.type === "desktop-control" && event.screen === screen) setControlTaken(event.taken);
    });
  }, [screen, taken]);

  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(media.matches);
    update(); media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    const update = () => {
      const rect = frameRef.current?.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0) setFrameSize({ width: rect.width, height: rect.height });
    };
    update();
    const observer = new ResizeObserver(update);
    if (frameRef.current) observer.observe(frameRef.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const interruptedReading = isReading.current;
    isReading.current = false;
    setReading(false); setTyping(false); setClick(null);
    if (!working || !activity) {
      lastStarted.current = -Infinity;
      const fade = setTimeout(() => setPoint(null), 220);
      return () => clearTimeout(fade);
    }
    const timers: ReturnType<typeof setTimeout>[] = [];
    const later = (callback: () => void, ms: number) => timers.push(setTimeout(callback, ms));
    const width = activity.screenWidth ?? DEFAULT_DESKTOP_WIDTH;
    const height = activity.screenHeight ?? DEFAULT_DESKTOP_HEIGHT;
    const base = { width, height, key: activity.at };
    let scan = 0;
    const read = () => {
      const bounds = activity.content;
      if (reduced || !bounds) return;
      // Clip the measured viewport to the screen; never invent a reading area on other apps.
      const left = Math.max(0, bounds.x), top = Math.max(0, bounds.y);
      const w = Math.min(width, bounds.x + bounds.width) - left;
      const h = Math.min(height, bounds.y + bounds.height) - top;
      if (w <= 0 || h <= 0) return;
      isReading.current = true; setReading(true); setTyping(false); setClick(null);
      const row = Math.floor(scan / 3) % 6;
      const column = scan % 3;
      setPoint({ ...base, action: "read", x: left + w * [0.18, 0.5, 0.78][column],
        y: top + h * (0.17 + row * 0.11) + (scan % 9 === 8 ? -Math.min(12, h * 0.02) : 0) });
      scan++;
      later(read, scan % 9 === 0 ? 420 : column === 2 ? 240 : 200);
    };
    const play = () => {
      lastStarted.current = performance.now();
      if (activity.action === "read" && !reduced) { read(); return; }
      if (activity.x !== undefined && activity.y !== undefined) {
        const target = { ...base, x: activity.x, y: activity.y, action: activity.action };
        setPoint(target);
        later(() => {
          if (["click", "navigate", "reload", "back", "forward"].includes(activity.action ?? "")) setClick(target);
          if (activity.action === "navigate" || activity.action === "type") {
            setTyping(true);
            later(() => setTyping(false), 500);
          }
        }, reduced ? 0 : MOVE_MS);
      }
      later(read, 1_050);
    };
    // One pending slot: bursts replace the old pending action, never build an unbounded replay.
    const delay = reduced || interruptedReading ? 0 : Math.max(0, MOVE_MS - (performance.now() - lastStarted.current));
    if (delay === 0) play(); else later(play, delay);
    return () => timers.forEach(clearTimeout);
  }, [working, reduced, screen, activity?.at, activity?.action, activity?.x, activity?.y,
    activity?.screenWidth, activity?.screenHeight, activity?.content?.x, activity?.content?.y, activity?.content?.width, activity?.content?.height]);

  const style = (value: CursorPoint): CSSProperties => {
    const cursor = pointInFrame(value, frameSize.width, frameSize.height);
    return { "--agent-size": `${cursor.size}px`, transform: `translate(${cursor.x}px, ${cursor.y}px)` } as CSSProperties;
  };
  return <div ref={frameRef} className={`desktop-agent-glow${visible ? " is-active" : ""}${working ? " is-working" : ""}`} aria-hidden="true">
    <div className="desktop-agent-glow-edge" />
    {visible && point ? <div className={`desktop-agent-cursor${typing ? " is-typing" : ""}`} style={style(point)} data-agent-action={point.action ?? "other"} data-agent-reading={reading}>
      <svg className="desktop-agent-cursor-arrow" viewBox="0 0 24 32" aria-hidden="true">
        <path d="M2 2 21 20.5 12.2 21.2 16.4 29.2 12.7 31 8.5 22.7 2 29.2Z" />
      </svg>
      {typing && point.action === "navigate" ? <span className="desktop-agent-typing"><i /><i /><i /><i /></span> : null}
    </div> : null}
    {working && click ? <span className="desktop-agent-click-point" key={`wave-${click.key}`} style={style(click)}>
      <span className="desktop-agent-click-wave" />
    </span> : null}
  </div>;
}
