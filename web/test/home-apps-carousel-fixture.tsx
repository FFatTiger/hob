import { createRoot } from "react-dom/client";
import type { AppSummary } from "../../shared/types.ts";
import { APPS_CAROUSEL_MS, APPS_SHOWN, Apps } from "../src/components/HomeBoard.tsx";
import "../src/styles.css";

interface Probe {
  ms: number;
  perPage: number;
  mount: (count: number) => void;
  page: () => number;
  dotCount: () => number;
  cardHeight: () => number;
  visibleApps: () => string[];
}

function makeApp(index: number): AppSummary {
  return {
    id: `app-${index + 1}`,
    name: `应用 ${index + 1}`,
    summary: `演示应用 ${index + 1}`,
    assistantId: "hob",
    status: "running",
    since: "2026-01-01T00:00:00.000Z",
    autostart: true,
    ...(index === 4 ? { web: { access: "private" as const }, unavailable: "端口未开放" } : {}),
    ...(index % 2 === 0 && index !== 4 ? { visitsToday: index + 1 } : {}),
  };
}

const rootEl = document.getElementById("root")!;
const root = createRoot(rootEl);

function render(count: number): void {
  const apps = Array.from({ length: count }, (_, i) => makeApp(i));
  root.render(
    <div style={{ width: 380, padding: 16 }}>
      <Apps key={count} apps={apps} />
    </div>,
  );
}

const probe: Probe = {
  ms: APPS_CAROUSEL_MS,
  perPage: APPS_SHOWN,
  mount: (count) => render(count),
  page: () => {
    const active = document.querySelector(".ha-dot-btn.on");
    return active ? [...(active.parentElement?.children ?? [])].indexOf(active) : -1;
  },
  dotCount: () => document.querySelectorAll(".ha-dot-btn").length,
  cardHeight: () => Math.round(document.querySelector<HTMLElement>(".hm-apps-g")?.getBoundingClientRect().height ?? 0),
  visibleApps: () => {
    const activePage = document.querySelector<HTMLElement>('.ha-page:not([aria-hidden="true"])');
    const scope = activePage ?? document.querySelector<HTMLElement>(".hm-apps-g");
    return [...(scope?.querySelectorAll<HTMLElement>(".ha-name") ?? [])].map((el) => el.textContent?.trim() ?? "");
  },
};

(window as Window & { __appsCarousel?: Probe }).__appsCarousel = probe;
render(7);
