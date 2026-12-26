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
  name: "homeserver",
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
    expect(html).toContain("Linux · 运行 Hob 的电脑");
    expect(html).not.toContain("cp-state");
    expect(html).not.toContain("暂无电脑");
  });

  it("有 here 且有接入电脑时：here 排在第一行", () => {
    mockState.computers = [STUDIO];
    mockState.hereComputer = HERE;
    mockState.computersContainer = false;
    const html = renderToStaticMarkup(<ComputersSection />);
    expect(html.indexOf("homeserver")).toBeLessThan(html.indexOf("studio"));
    expect(html).toContain("Linux · 运行 Hob 的电脑");
    expect(html).toContain("在线");
  });

  it("在容器中运行时：在列表下方显示容器说明", () => {
    mockState.computers = [];
    mockState.hereComputer = null;
    mockState.computersContainer = true;
    const html = renderToStaticMarkup(<ComputersSection />);
    expect(html).toContain("暂无电脑");
    expect(html).toContain("Hob 运行在容器中，无法直接使用宿主机上的程序。需要使用宿主机上的 Claude Code 等编程助手时，请将宿主机接入为一台电脑。");
  });

  it("mockComputers 支持 all（&computers=1）与 here（&computers=here）两种模式", async () => {
    const all = mockComputers(() => undefined, "all");
    const allView = await all.computers();
    expect(allView.here).toMatchObject({ id: "hob", name: "homeserver" });
    expect(allView.computers.map((item) => item.id)).toEqual(["studio", "macbook"]);
    expect(await all.computerAgents("hob")).toEqual([
      { id: "claude", name: "Claude Code", version: "2.1.354", access: "full" },
      { id: "pi", name: "pi", version: "1.10.0" },
    ]);

    const onlyHere = mockComputers(() => undefined, "here");
    const hereView = await onlyHere.computers();
    expect(hereView.here).toMatchObject({ id: "hob", name: "homeserver" });
    expect(hereView.computers).toEqual([]);
    expect(hereView.missingFolders).toBe(0);
    await onlyHere.patchComputer("hob", { agents: { pi: "ask" } });
    expect(await onlyHere.computerAgents("hob")).toEqual([
      { id: "claude", name: "Claude Code", version: "2.1.354" },
      { id: "pi", name: "pi", version: "1.10.0", access: "ask" },
    ]);
  });
});
