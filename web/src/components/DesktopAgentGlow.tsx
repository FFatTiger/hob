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

export interface DesktopAgentGlowProps {
  screen: string;
  taken: boolean;
  /** Draw an arrow only on the mock screen. A real desktop moves its own system pointer to the same point. */
  arrow?: boolean;
}

interface CursorPoint {
  x: number;
  y: number;
  width: number;
  height: number;
  action?: DesktopAgentActivity["action"];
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

/** The edge glow marks the screen as the assistant's whenever the user has not taken over; it is not tied to a single action. */
export function desktopAgentGlowVisible(taken: boolean, controlTaken: boolean): boolean {
  return !taken && !controlTaken;
}

export function pointInFrame(point: CursorPoint, displayWidth: number, displayHeight: number): CursorPosition {
  // noVNC fits and centers its canvas; mobile frames can be much taller than the desktop.
  const scale = Math.min(displayWidth / point.width, displayHeight / point.height);
  const offsetX = (displayWidth - point.width * scale) / 2;
  const offsetY = (displayHeight - point.height * scale) / 2;
  return {
    x: offsetX + Math.max(0, Math.min(point.width, point.x)) * scale,
    y: offsetY + Math.max(0, Math.min(point.height, point.y)) * scale,
    size: desktopAgentCursorSize(point.width * scale, point.width),
  };
}

export function DesktopAgentGlow({ screen, taken, arrow = false }: DesktopAgentGlowProps) {
  const [active, setActive] = useState(false);
  const [controlTaken, setControlTaken] = useState(taken);
  const [point, setPoint] = useState<CursorPoint | null>(null);
  const [cursor, setCursor] = useState<CursorPosition | null>(null);
  const [click, setClick] = useState<(CursorPosition & { key: number }) | null>(null);
  const [frameSize, setFrameSize] = useState({ width: DEFAULT_DESKTOP_WIDTH, height: DEFAULT_DESKTOP_HEIGHT });
  const [wave, setWave] = useState(0);
  const frameRef = useRef<HTMLDivElement>(null);
  const snapshot = useDesktopScreens();
  const demo = MOCK && desktopMockScene() === "ready";
  const demoFrame = useDesktopDemo(demo);
  const activity = demo ? demoFrame.activity : snapshot.agentActivity?.[screen];

  useEffect(() => {
    setControlTaken(taken);
    return subscribeEvents((event) => {
      if (event.type === "desktop-control" && event.screen === screen) setControlTaken(event.taken);
    });
  }, [screen, taken]);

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
    setActive(activity?.active === true);
    if (!activity?.active || activity.x === undefined || activity.y === undefined) {
      setPoint(null);
      setCursor(null);
      setClick(null);
      return;
    }
    setPoint({ x: activity.x, y: activity.y, width: activity.screenWidth ?? DEFAULT_DESKTOP_WIDTH,
      height: activity.screenHeight ?? DEFAULT_DESKTOP_HEIGHT, action: activity.action, key: activity.at });
  }, [activity?.active, activity?.at, activity?.x, activity?.y, activity?.screenWidth, activity?.screenHeight, activity?.action, screen]);

  useEffect(() => {
    if (point?.action !== "click") return;
    setClick({ ...pointInFrame(point, frameSize.width, frameSize.height), key: point.key });
    setWave((value) => value + 1);
  }, [point]);

  const visible = desktopAgentGlowVisible(taken, controlTaken);
  const working = visible && active;
  const cursorStyle = cursor ? {
    "--agent-size": `${cursor.size}px`,
    transform: `translate(${cursor.x}px, ${cursor.y}px)`,
  } as CSSProperties : undefined;
  const clickStyle = click ? {
    "--agent-size": `${click.size}px`,
    transform: `translate(${click.x}px, ${click.y}px)`,
  } as CSSProperties : undefined;

  return (
    <div ref={frameRef} className={`desktop-agent-glow${visible ? " is-active" : ""}${working ? " is-working" : ""}`} aria-hidden="true">
      <div className="desktop-agent-glow-edge" />
      {working && point && cursor ? <div className="desktop-agent-cursor" style={cursorStyle} data-agent-action={point.action ?? "other"}>
        {arrow ? <svg className="desktop-agent-cursor-arrow" viewBox="0 0 24 32" aria-hidden="true">
          <path d="M2 2 21 20.5 12.2 21.2 16.4 29.2 12.7 31 8.5 22.7 2 29.2Z" />
        </svg> : null}
      </div> : null}
      {working && click && clickStyle ? <span className="desktop-agent-click-wave" key={`wave-${wave}`} style={clickStyle} /> : null}
    </div>
  );
}
