import { useEffect, useRef, useState, type CSSProperties } from "react";
import { subscribeEvents, MOCK } from "../store.ts";
import { desktopMockScene } from "../mock.ts";

export const DESKTOP_AGENT_IDLE_MS = 3_000;
const DEFAULT_DESKTOP_WIDTH = 1280;
const DEFAULT_DESKTOP_HEIGHT = 800;
const SYSTEM_CURSOR_HEIGHT = 20;
const MIN_CURSOR_HEIGHT = 9;

export interface DesktopAgentGlowProps {
  screen: string;
  taken: boolean;
}

interface CursorPoint {
  x: number;
  y: number;
  width: number;
  height: number;
  action?: "move" | "click" | "drag" | "scroll" | "other";
  key: number;
}

interface CursorPosition {
  x: number;
  y: number;
  size: number;
}

export function desktopAgentCursorSize(displayWidth: number, desktopWidth: number): number {
  if (!Number.isFinite(displayWidth) || !Number.isFinite(desktopWidth) || desktopWidth <= 0) return MIN_CURSOR_HEIGHT;
  return Math.max(MIN_CURSOR_HEIGHT, SYSTEM_CURSOR_HEIGHT * displayWidth / desktopWidth);
}

export function desktopAgentGlowVisible(active: boolean, taken: boolean, controlTaken: boolean): boolean {
  return active && !taken && !controlTaken;
}

function demoPoint(index: number): CursorPoint {
  const points = [
    { x: 0.24, y: 0.32, action: "move" as const },
    { x: 0.52, y: 0.46, action: "click" as const },
    { x: 0.72, y: 0.68, action: "drag" as const },
    { x: 0.42, y: 0.58, action: "scroll" as const },
  ];
  const point = points[index % points.length]!;
  return { x: point.x * DEFAULT_DESKTOP_WIDTH, y: point.y * DEFAULT_DESKTOP_HEIGHT, width: DEFAULT_DESKTOP_WIDTH, height: DEFAULT_DESKTOP_HEIGHT, action: point.action, key: index };
}

function pointInFrame(point: CursorPoint, displayWidth: number, displayHeight: number): CursorPosition {
  const scale = displayWidth / point.width;
  return {
    x: Math.max(0, Math.min(displayWidth, point.x * scale)),
    y: Math.max(0, Math.min(displayHeight, point.y * scale)),
    size: desktopAgentCursorSize(displayWidth, point.width),
  };
}

export function DesktopAgentGlow({ screen, taken }: DesktopAgentGlowProps) {
  const [active, setActive] = useState(false);
  const [controlTaken, setControlTaken] = useState(taken);
  const [point, setPoint] = useState<CursorPoint | null>(null);
  const [cursor, setCursor] = useState<CursorPosition | null>(null);
  const [click, setClick] = useState<(CursorPosition & { key: number }) | null>(null);
  const [frameSize, setFrameSize] = useState({ width: DEFAULT_DESKTOP_WIDTH, height: DEFAULT_DESKTOP_HEIGHT });
  const [wave, setWave] = useState(0);
  const timer = useRef<number | undefined>(undefined);
  const frameRef = useRef<HTMLDivElement>(null);
  const demo = MOCK && desktopMockScene() === "ready";

  useEffect(() => {
    setControlTaken(taken);
  }, [taken]);

  useEffect(() => {
    const updateFrameSize = () => {
      const rect = frameRef.current?.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0) setFrameSize({ width: rect.width, height: rect.height });
    };
    updateFrameSize();
    window.addEventListener("resize", updateFrameSize);
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(updateFrameSize);
    if (observer && frameRef.current) observer.observe(frameRef.current);
    return () => {
      window.removeEventListener("resize", updateFrameSize);
      observer?.disconnect();
    };
  }, []);

  useEffect(() => {
    if (!point) return;
    setCursor(pointInFrame(point, frameSize.width, frameSize.height));
  }, [frameSize, point]);

  useEffect(() => {
    let demoIndex = 0;
    const activate = (next: CursorPoint | undefined) => {
      if (next) {
        const nextCursor = pointInFrame(next, frameSize.width, frameSize.height);
        setPoint(next);
        setCursor(nextCursor);
        if (next.action === "click") {
          setClick({ ...nextCursor, key: next.key });
          setWave((value) => value + 1);
        }
      }
      setActive(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setActive(false), DESKTOP_AGENT_IDLE_MS);
    };
    const stop = subscribeEvents((event) => {
      if (event.type === "desktop-control" && event.screen === screen) {
        setControlTaken(event.taken);
        return;
      }
      if (event.type !== "desktop-agent-activity" || event.screen !== screen || !event.active) return;
      activate(event.x !== undefined && event.y !== undefined
        ? {
            x: event.x,
            y: event.y,
            width: event.screenWidth ?? DEFAULT_DESKTOP_WIDTH,
            height: event.screenHeight ?? DEFAULT_DESKTOP_HEIGHT,
            action: event.action,
            key: event.at,
          }
        : undefined);
    });
    const interval = demo ? window.setInterval(() => activate(demoPoint(demoIndex++)), 1_050) : undefined;
    if (demo) activate(demoPoint(demoIndex++));
    return () => {
      stop();
      window.clearTimeout(timer.current);
      if (interval !== undefined) window.clearInterval(interval);
    };
  }, [demo, frameSize.height, frameSize.width, screen]);

  const visible = desktopAgentGlowVisible(active, taken, controlTaken);
  const cursorStyle = cursor ? {
    "--agent-size": `${cursor.size}px`,
    transform: `translate(${cursor.x}px, ${cursor.y}px)`,
  } as CSSProperties : undefined;
  const clickStyle = click ? {
    "--agent-size": `${click.size}px`,
    transform: `translate(${click.x}px, ${click.y}px)`,
  } as CSSProperties : undefined;

  return (
    <div ref={frameRef} className={`desktop-agent-glow${visible ? " is-active" : ""}`} aria-hidden="true">
      <div className="desktop-agent-glow-edge" />
      {visible && point && cursor ? <div className="desktop-agent-cursor" style={cursorStyle} data-agent-action={point.action ?? "other"}>
        <svg className="desktop-agent-cursor-arrow" viewBox="0 0 24 32" aria-hidden="true">
          <path d="M2 2 21 20.5 12.2 21.2 16.4 29.2 12.7 31 8.5 22.7 2 29.2Z" />
        </svg>
      </div> : null}
      {visible && click && clickStyle ? <span className="desktop-agent-click-wave" key={`wave-${wave}`} style={clickStyle} /> : null}
    </div>
  );
}
