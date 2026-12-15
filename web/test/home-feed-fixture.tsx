import { createRoot } from "react-dom/client";
import { Home } from "../src/components/Home.tsx";
import { getState, start } from "../src/store.ts";
import "../src/styles.css";

/** 首页模块的行为探针：截图和测试都从外面点真按钮，不看内部实现。 */
interface Probe {
  columns: () => { main: string[]; side: string[] };
  askIds: () => string[];
  approvalStatus: (id: string) => string | undefined;
  suggestions: () => string[];
  draft: () => string;
  target: () => string;
  sentTo: (assistantId: string, text: string) => boolean;
  sel: () => string | null;
  gsel: () => string | null;
  tsel: () => string | null;
  page: () => string;
  feedFocusId: () => string | null;
  feedUnreadCount: () => number;
  feedLoaded: () => boolean;
  notice: () => string | null;
  saved: () => unknown;
  panelTop: () => { kind?: string; id?: string } | null;
  routineByName: (name: string) => string | null;
}

await start();
createRoot(document.getElementById("root")!).render(<Home />);

const text = (node: Element | null | undefined) => node?.textContent?.trim() ?? "";
const modules = (column: string) => [...document.querySelectorAll(`.hcol-${column} > [data-module]`)].map((el) => el.getAttribute("data-module") ?? "");
const users = () => Object.entries(getState().items).flatMap(([id, items]) => items.filter((item) => item.kind === "user").map((item) => ({ id, text: "text" in item ? item.text : "" })));

const probe: Probe = {
  columns: () => ({ main: modules("main"), side: modules("side") }),
  askIds: () => [...document.querySelectorAll(".hs-opts")].map((row) => row.getAttribute("data-approval") ?? ""),
  approvalStatus: (id) => getState().approvals[id]?.status,
  suggestions: () => [...document.querySelectorAll(".sg-text")].map(text),
  draft: () => (document.querySelector(".home-ask textarea") as HTMLTextAreaElement | null)?.value ?? "",
  target: () => text(document.querySelector(".home-who .select-value")),
  sentTo: (assistantId, body) => users().some((item) => item.id === assistantId && item.text === body)
    || Object.entries(getState().pending).some(([key, list]) => key === assistantId && list.some((p) => p.text === body)),
  sel: () => getState().sel,
  gsel: () => getState().gsel,
  tsel: () => getState().tsel,
  page: () => getState().page,
  feedFocusId: () => getState().feedFocusId,
  feedUnreadCount: () => getState().feedUnreadCount,
  feedLoaded: () => getState().feedLoaded,
  notice: () => getState().notice,
  saved: () => JSON.parse(localStorage.getItem("hob.ui") ?? "{}").homeLayout,
  panelTop: () => {
    const page = getState().panelStack.at(-1);
    return page ? { kind: page.kind, id: "id" in page ? page.id : undefined } : null;
  },
  routineByName: (name) => getState().routines.find((routine) => routine.name === name)?.id ?? null,
};

(window as Window & { __homeFeed?: Probe }).__homeFeed = probe;
