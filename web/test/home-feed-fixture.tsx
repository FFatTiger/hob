import { createRoot } from "react-dom/client";
import { Home } from "../src/components/Home.tsx";
import { getState, start } from "../src/store.ts";
import "../src/styles.css";

/** 首页模块的行为探针：截图和测试都从外面点真按钮，不看内部实现。 */
interface Probe {
  columns: () => { main: string[]; side: string[] };
  askIds: () => string[];
  approvalStatus: (id: string) => string | undefined;
  pager: () => string | null;
  suggestions: () => string[];
  draft: () => string;
  target: () => string;
  sent: () => number;
  sentTo: (assistantId: string, text: string) => boolean;
  sel: () => string | null;
  saved: () => unknown;
}

await start();
createRoot(document.getElementById("root")!).render(<Home />);

const text = (node: Element | null | undefined) => node?.textContent?.trim() ?? "";
const modules = (column: string) => [...document.querySelectorAll(`.hcol-${column} > [data-module]`)].map((el) => el.getAttribute("data-module") ?? "");
const users = () => Object.entries(getState().items).flatMap(([id, items]) => items.filter((item) => item.kind === "user").map((item) => ({ id, text: "text" in item ? item.text : "" })));

const probe: Probe = {
  columns: () => ({ main: modules("main"), side: modules("side") }),
  askIds: () => [...document.querySelectorAll(".hq-opts")].map((row) => row.getAttribute("data-approval") ?? ""),
  approvalStatus: (id) => getState().approvals[id]?.status,
  pager: () => {
    const pager = document.querySelector(".hq-pager > span");
    return pager ? text(pager) : null;
  },
  suggestions: () => [...document.querySelectorAll(".hs-text")].map(text),
  draft: () => (document.querySelector(".home-ask textarea") as HTMLTextAreaElement | null)?.value ?? "",
  target: () => text(document.querySelector(".home-who .select-value")),
  sent: () => users().length,
  sentTo: (assistantId, body) => users().some((item) => item.id === assistantId && item.text === body)
    || Object.entries(getState().pending).some(([key, list]) => key === assistantId && list.some((p) => p.text === body)),
  sel: () => getState().sel,
  saved: () => JSON.parse(localStorage.getItem("hob.ui") ?? "{}").homeLayout,
};

(window as Window & { __homeFeed?: Probe }).__homeFeed = probe;
