import { useState } from "react";
import { createRoot } from "react-dom/client";
import { AvatarPicker } from "../src/components/AvatarPicker.tsx";
import { ANIMALS_FLAT_SERIES, BUILTIN_AVATAR_SERIES, type AvatarSeries } from "../../shared/avatar-series.ts";
import type { AssistantSummary, AvatarSeriesError } from "../../shared/types.ts";

/** 一套自己用「沿用动物」做的（没有标画风，画风那一项用它的系列名）。 */
const watercolor: AvatarSeries = {
  ...ANIMALS_FLAT_SERIES,
  id: "user-wca012",
  name: "水彩动物",
  style: undefined,
  origin: { source: "user" },
  design: { status: "ready", description: "水彩绘本的感觉", refs: [], createdAt: "2026-05-01T00:00:00.000Z" },
  characters: ANIMALS_FLAT_SERIES.characters.map((character) => ({ ...character })),
};

/** 同一张角色表、还在设计中的一套：动物形象下多一种「设计中」的画风。 */
const ink: AvatarSeries = {
  ...watercolor,
  id: "user-ink034",
  name: "水墨动物",
  design: { status: "draft", description: "水墨淡彩", refs: [], createdAt: "2026-05-02T00:00:00.000Z" },
  characters: ANIMALS_FLAT_SERIES.characters.slice(0, 2).map((character) => ({ ...character })),
};

/** 自己设计的、没有角色表的草稿：自己一个形象，画风显示原画风，点进去接着做。 */
const robots: AvatarSeries = {
  ...watercolor,
  id: "user-robots",
  name: "圆脸机器人",
  cast: undefined,
  design: { status: "draft", description: "圆脸机器人", refs: [], createdAt: "2026-05-03T00:00:00.000Z" },
  characters: ANIMALS_FLAT_SERIES.characters.slice(0, 3).map((character) => ({ ...character })),
};

const assistants: AssistantSummary[] = [
  { id: "hob", name: "Hob", duty: "主助手", sprite: "hob", primary: true, pinned: false, hidden: false, notify: true, createdAt: "2026-01-01T00:00:00.000Z", unread: 0, busy: false },
  { id: "page", name: "写作", duty: "写作", sprite: "page", primary: false, pinned: false, hidden: false, notify: true, createdAt: "2026-01-02T00:00:00.000Z", unread: 0, busy: false },
  { id: "ops", name: "服务器", duty: "运维", sprite: "server", primary: false, pinned: false, hidden: false, notify: true, createdAt: "2026-01-03T00:00:00.000Z", unread: 0, busy: false },
];

const errors: AvatarSeriesError[] = [{ id: "broken-pack/x", source: "plugin", pluginId: "broken-pack", name: "坏掉的头像", errors: ["缺少 hob 主助手角色"] }];

type Probe = { picks: string[]; opens: string[] };

function Fixture() {
  const [value, setValue] = useState("flame");
  const [log, setLog] = useState<string[]>([]);
  const probe = (window as unknown as { avatarPicker: Probe }).avatarPicker;
  const record = (kind: string, id: string, next: (id: string) => void) => {
    setLog((current) => [...current, `${kind}:${id}`]);
    next(id);
  };
  return (
    <>
      <AvatarPicker
        items={[...BUILTIN_AVATAR_SERIES, watercolor, ink, robots]}
        value={value}
        assistants={assistants}
        onPick={(id) => record("pick", id, (next) => { probe.picks.push(next); setValue(next); })}
        onOpen={(id) => record("open", id, (next) => { probe.opens.push(next); })}
        onDesign={() => record("design", "new", (next) => { probe.opens.push(next); })}
        errors={errors}
      />
      <output id="value">{value}</output>
      <output id="log">{log.join(",")}</output>
    </>
  );
}

(window as unknown as { avatarPicker: Probe }).avatarPicker = { picks: [], opens: [] };
createRoot(document.getElementById("root")!).render(<Fixture />);
