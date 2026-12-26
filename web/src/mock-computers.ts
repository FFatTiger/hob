// 演示用的电脑：加 &computers=1 有本机和两台接入电脑（一台在线一台离线，还有 12 个文件夹要改绑）；加 &computers=here 只有运行 Hob 的这台。
import { HOB_SIDE, type ComputerAgent, type ComputerView, type ConnectCommands, type HobAddress } from "../../shared/computers.ts";
import type { HobEvent } from "../../shared/types.ts";
import type { HobApi } from "./api.ts";

const program = "~/.hob-connect/connect.mjs", windowsProgram = "$HOME/.hob-connect/connect.mjs";

export const demoAddresses: HobAddress[] = [
  { url: "https://hob-box.tail9a21.ts.net", kind: "tailscale" },
  { url: "http://192.168.1.42:30148", kind: "lan" },
  { url: "http://127.0.0.1:30148", kind: "local" },
];

export function demoCommandsFor(address: string, code = "K7QF-3MXA"): { unix: ConnectCommands; windows: ConnectCommands } {
  const file = `${address}/connect.mjs`;
  const unix = (rest: string) => `mkdir -p ~/.hob-connect && curl -fsSL ${file} -o ${program} && node ${program} ${address} ${rest}`;
  const windows = (rest: string) => `$ProgressPreference='SilentlyContinue'; mkdir -Force ~/.hob-connect | Out-Null; irm ${file} -OutFile ${program}; if ($?) { node ${windowsProgram} ${address} ${rest} }`;
  return {
    unix: { connect: unix(code), both: unix(`${code} --install`), install: `node ${program} ${address} --install` },
    windows: { connect: windows(code), both: windows(`${code} --install`), install: `node ${windowsProgram} ${address} --install` },
  };
}

export const demoCommands = demoCommandsFor(demoAddresses[0]!.url);

export type MockComputersMode = "none" | "here" | "all";

export function mockComputers(emit: (event: HobEvent) => void, mode: MockComputersMode | boolean): Pick<HobApi, "computers" | "pairComputer" | "patchComputer" | "computerAgents" | "adoptFolders" | "deleteComputer"> {
  const resolved: MockComputersMode = typeof mode === "boolean" ? (mode ? "all" : "none") : mode;
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
  const here: ComputerView | undefined = resolved === "none" ? undefined : {
    id: HOB_SIDE,
    name: "homeserver",
    hostname: "homeserver",
    platform: "linux",
    user: "me",
    home: "/home/me",
    online: true,
    createdAt: "",
  };
  let list: ComputerView[] = resolved === "all" ? [
    { id: "studio", name: "studio", hostname: "studio", platform: "linux", user: "me", home: "/home/me", online: true, createdAt: ago(200), lastSeenAt: ago(5), version: "2.0.0" },
    { id: "macbook", name: "MacBook", hostname: "macbook.local", platform: "darwin", home: "/Users/me", online: false, createdAt: ago(90), lastSeenAt: ago(20), assistants: ["planner"] },
  ] : [];
  const agentsByComputer: Record<string, ComputerAgent[]> = {
    ...(here ? {
      [HOB_SIDE]: [
        { id: "claude", name: "Claude Code", version: "2.1.354", access: "full" },
        { id: "pi", name: "pi", version: "1.10.0" },
      ],
    } : {}),
    ...(resolved === "all" ? {
      studio: [
        { id: "claude", name: "Claude Code", version: "2.1.354", access: "full" },
        { id: "codex", name: "Codex", version: "0.166.0" },
      ],
    } : {}),
  };
  let missingFolders = resolved === "all" ? 12 : 0;
  return {
    computers: async () => ({ computers: list, ...(here ? { here } : {}), missingFolders }),
    computerAgents: async (id) => (agentsByComputer[id] ?? []).map((item) => ({ ...item })),
    adoptFolders: async () => { await new Promise((done) => setTimeout(done, 800)); const moved = missingFolders - 2; missingFolders = 2; return { moved, left: 2 }; },
    pairComputer: async (address?: string) => {
      const picked = demoAddresses.find((item) => item.url === address)?.url ?? demoAddresses[0]!.url;
      setTimeout(() => {
        if (list.some((item) => item.id === "homelab")) return;
        list = [...list, { id: "homelab", name: "homelab", hostname: "homelab", platform: "linux", user: "me", home: "/home/me", online: true, createdAt: ago(0), version: "2.0.0" }];
        emit({ type: "computers" });
      }, 6000);
      return {
        code: "K7QF-3MXA",
        expiresAt: ago(-1 / 6),
        address: picked,
        addresses: demoAddresses,
        ...demoCommandsFor(picked),
      };
    },
    patchComputer: async (id, body) => {
      if (body.agents !== undefined && agentsByComputer[id]) {
        const next = body.agents;
        agentsByComputer[id] = agentsByComputer[id]!.map((item) => {
          const { access: _drop, ...rest } = item;
          const access = !item.problem ? next[item.id] : undefined;
          return access ? { ...rest, access } : rest;
        });
      }
      if (id === HOB_SIDE && here) return here;
      list = list.map((item) => {
        if (item.id !== id) return item;
        const { assistants, ...rest } = item;
        const allowed = body.assistants === undefined ? assistants : body.assistants ?? undefined;
        return { ...rest, ...(body.name ? { name: body.name } : {}), ...(allowed ? { assistants: allowed } : {}) };
      });
      return list.find((item) => item.id === id)!;
    },
    deleteComputer: async (id) => { list = list.filter((item) => item.id !== id); return { ok: true }; },
  };
}
