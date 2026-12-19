import { useEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { subscribeEvents } from "../store.ts";
import { desktopMockMode } from "../mock.ts";
import { Avatar } from "../sprites.tsx";
import type { SpriteId } from "../../../shared/types.ts";
import { t } from "../../../shared/i18n.ts";

export type DesktopAgentGlowMode = "a" | "b" | "c";

export interface DesktopAgentGlowProps {
  screen: string;
  taken: boolean;
  avatar?: { id: string; sprite: SpriteId };
  portalLabel?: boolean;
}

interface CursorPoint {
  x: number;
  y: number;
  width: number;
  height: number;
  action?: "move" | "click" | "drag" | "scroll" | "other";
  key: number;
}

export function desktopAgentGlowMode(): DesktopAgentGlowMode {
  const value = new URLSearchParams(globalThis.location?.search ?? "").get("agent_glow")?.toLowerCase();
  return value === "b" || value === "c" ? value : "a";
}

function demoPoint(index: number): CursorPoint {
  const points = [
    { x: 0.24, y: 0.32, action: "move" as const },
    { x: 0.52, y: 0.46, action: "click" as const },
    { x: 0.72, y: 0.68, action: "drag" as const },
    { x: 0.42, y: 0.58, action: "scroll" as const },
  ];
  const point = points[index % points.length]!;
  return { x: point.x * 1280, y: point.y * 800, width: 1280, height: 800, action: point.action, key: index };
}

export function DesktopAgentGlow({ screen, taken, avatar, portalLabel = false }: DesktopAgentGlowProps) {
  const [active, setActive] = useState(false);
  const [controlTaken, setControlTaken] = useState(taken);
  const [point, setPoint] = useState<CursorPoint | null>(null);
  const [wave, setWave] = useState(0);
  const [labelPosition, setLabelPosition] = useState<{ top: number; right: number } | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const glowRef = useRef<HTMLDivElement>(null);
  const mode = desktopAgentGlowMode();
  const demo = desktopMockMode() === "glow";

  useEffect(() => {
    setControlTaken(taken);
  }, [taken]);

  useEffect(() => {
    let demoIndex = 0;
    const activate = (next: CursorPoint | undefined) => {
      if (next) setPoint(next);
      setActive(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setActive(false), 2400);
      if (next?.action === "click") setWave((value) => value + 1);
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
            width: event.screenWidth ?? 1280,
            height: event.screenHeight ?? 800,
            action: event.action,
            key: event.at,
          }
        : undefined);
    });
    const interval = demo ? window.setInterval(() => activate(demoPoint(demoIndex++)), 850) : undefined;
    if (demo) activate(demoPoint(demoIndex++));
    return () => {
      stop();
      window.clearTimeout(timer.current);
      if (interval !== undefined) window.clearInterval(interval);
    };
  }, [demo, screen]);

  const visible = active && !taken && !controlTaken;

  useEffect(() => {
    if (mode !== "c" || !visible) {
      setLabelPosition(null);
      return;
    }
    const update = () => {
      const rect = glowRef.current?.getBoundingClientRect();
      if (!rect) return;
      setLabelPosition({ top: Math.max(8, rect.top - 34), right: Math.max(8, window.innerWidth - rect.right + 8) });
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [mode, screen, visible]);

  const cursorStyle = point ? {
    "--agent-x": `${Math.max(0, Math.min(100, point.x / point.width * 100))}%`,
    "--agent-y": `${Math.max(0, Math.min(100, point.y / point.height * 100))}%`,
  } as CSSProperties : undefined;

  return (
    <>
      <div ref={glowRef} className={`desktop-agent-glow${visible ? " is-active" : ""}`} data-agent-glow-mode={mode} aria-hidden="true">
      <div className="desktop-agent-glow-edge" />
      {visible && point ? <div className="desktop-agent-cursor" style={cursorStyle} data-agent-action={point.action ?? "other"} key={point.key}>
        <span className="desktop-agent-cursor-tail" />
        <span className="desktop-agent-cursor-dot">
          {mode === "c" && avatar ? <Avatar assistantId={avatar.id} sprite={avatar.sprite} size={22} motion="work" /> : null}
        </span>
      </div> : null}
      {visible && point?.action === "click" ? <span className="desktop-agent-click-wave" key={`wave-${wave}`} style={cursorStyle} /> : null}
      {mode === "c" && visible && !portalLabel ? <span className="desktop-agent-label">
        {avatar ? <Avatar assistantId={avatar.id} sprite={avatar.sprite} size={20} motion="work" /> : null}
        <span>{t("助手正在操作")}</span>
      </span> : null}
      </div>
      {mode === "c" && visible && portalLabel && labelPosition && typeof document !== "undefined" ? createPortal(
        <span className="desktop-agent-label portal" style={{ top: labelPosition.top, right: labelPosition.right }}>
          {avatar ? <Avatar assistantId={avatar.id} sprite={avatar.sprite} size={20} motion="work" /> : null}
          <span>{t("助手正在操作")}</span>
        </span>,
        document.body,
      ) : null}
    </>
  );
}
