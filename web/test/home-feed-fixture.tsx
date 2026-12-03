import { createRoot } from "react-dom/client";
import { Home } from "../src/components/Home.tsx";
import { getState, start } from "../src/store.ts";
import "../src/styles.css";

/** 首页几段的行为探针：截图和测试都从外面点真按钮，不看内部实现。 */
interface Probe {
  sections: () => string[];
  askIds: () => string[];
  clickOption: (id: string) => void;
  approvalStatus: (id: string) => string | undefined;
  pager: () => string | null;
  suggestions: () => string[];
  clickSuggestion: (index: number) => void;
  draft: () => string;
  sent: () => number;
}

await start();
createRoot(document.getElementById("root")!).render(<Home />);

const text = (node: Element | null | undefined) => node?.textContent?.trim() ?? "";

const probe: Probe = {
  sections: () => [...document.querySelectorAll(".hb")].map((band) => band.getAttribute("data-band") ?? ""),
  askIds: () => [...document.querySelectorAll(".hq-opts")].map((row) => row.getAttribute("data-approval") ?? ""),
  clickOption: (id) => (document.querySelector(`.hq-opts[data-approval="${id}"] .hq-opt`) as HTMLElement | null)?.click(),
  approvalStatus: (id) => getState().approvals[id]?.status,
  pager: () => {
    const pager = document.querySelector(".hq-pager > span");
    return pager ? text(pager) : null;
  },
  suggestions: () => [...document.querySelectorAll(".hh")].map(text),
  clickSuggestion: (index) => (document.querySelectorAll(".hh")[index] as HTMLElement | undefined)?.click(),
  draft: () => (document.querySelector(".home-ask textarea") as HTMLTextAreaElement | null)?.value ?? "",
  sent: () => Object.values(getState().items).flat().filter((item) => item.kind === "user").length,
};

(window as Window & { __homeFeed?: Probe }).__homeFeed = probe;
