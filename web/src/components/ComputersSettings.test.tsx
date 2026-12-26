import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ComputerView } from "../../../shared/computers.ts";

const mockState: {
  computers: ComputerView[] | null;
  hereComputer: ComputerView | null;
  computersContainer: boolean;
  missingFolders: number;
  assistants: never[];
  me: null;
} = {
  computers: [],
  hereComputer: null,
  computersContainer: false,
  missingFolders: 0,
  assistants: [],
  me: null,
};

vi.mock("../store.ts", () => ({
  useApp: () => mockState,
  useAppSelect: (pick: (state: typeof mockState) => unknown) => pick(mockState),
  loadComputers: vi.fn(async () => undefined),
  pairComputer: vi.fn(),
  patchComputer: vi.fn(),
  computerAgents: vi.fn(),
  adoptFolders: vi.fn(),
  deleteComputer: vi.fn(),
  openSettingsSection: vi.fn(),
}));

import { ComputersSection } from "./ComputersSettings.tsx";
import { mockComputers } from "../mock-computers.ts";

const HERE: ComputerView = {
  id: "hob",
  name: "本机",
  hostname: "homeserver",
  platform: "linux",
  user: "me",
  home: "/home/me",
  online: true,
  createdAt: "",
};

const STUDIO: ComputerView = {
  id: "studio",
  name: "studio",
  hostname: "studio",
  platform: "linux",
  user: "me",
  home: "/home/me",
  online: true,
  createdAt: "2026-01-01T00:00:00Z",
};

describe("ComputersSection", () => {
  it("有 here 且无接入电脑时：显示本机行、无在线状态、不显示暂无电脑", () => {
    mockState.computers = [];
    mockState.hereComputer = HERE;
    mockState.computersContainer = false;
    const html = renderToStaticMarkup(<ComputersSection />);
    expect(html).toContain("homeserver");
    expect(html).toContain("Linux · homeserver");
    expect(html).not.toContain("cp-state");
    expect(html).not.toContain("暂无电脑");
  });

  it("有 here 且有接入电脑时：here 排在第一行", () => {
    mockState.computers = [STUDIO];
    mockState.hereComputer = HERE;
    mockState.computersContainer = false;
    const html = renderToStaticMarkup(<ComputersSection />);
    expect(html.indexOf("本机")).toBeLessThan(html.indexOf("studio"));
    expect(html).toContain("Linux · homeserver");
    expect(html).toContain("在线");
  });

  it("Hob 在容器里时：照样有本机，写明是容器", () => {
    mockState.computers = [];
    mockState.hereComputer = HERE;
    mockState.computersContainer = true;
    const html = renderToStaticMarkup(<ComputersSection />);
    expect(html).toContain("本机");
    expect(html).toContain("运行 Hob 的容器");
    expect(html).not.toContain("暂无电脑");
  });

  it("mockComputers 支持 all（&computers=1）与 here（&computers=here）两种模式", async () => {
    const all = mockComputers(() => undefined, "all");
    const allView = await all.computers();
    expect(allView.here).toMatchObject({ id: "hob", name: "本机" });
    expect(allView.computers.map((item) => item.id)).toEqual(["studio", "macbook"]);
    expect(await all.computerAgents("hob")).toEqual([
      { id: "claude", name: "Claude Code", version: "2.1.354", access: "full" },
      { id: "pi", name: "pi", version: "1.10.0" },
    ]);

    const onlyHere = mockComputers(() => undefined, "here");
    const hereView = await onlyHere.computers();
    expect(hereView.here).toMatchObject({ id: "hob", name: "本机" });
    expect(hereView.computers).toEqual([]);
    expect(hereView.missingFolders).toBe(0);
    await onlyHere.patchComputer("hob", { agents: { pi: "ask" } });
    expect(await onlyHere.computerAgents("hob")).toEqual([
      { id: "claude", name: "Claude Code", version: "2.1.354" },
      { id: "pi", name: "pi", version: "1.10.0", access: "ask" },
    ]);
  });
});
