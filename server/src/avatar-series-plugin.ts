// 头像系列和插件包之间：自己设计的系列导出成 Agent Plugins 格式的 zip（plugin.json + avatars/<系列 id>/series.json + 图片），
// 装了带 avatarSeries 的插件 zip 就本地解压安装（只解压、校验，不运行任何东西）。导出的角色不带助手 id 和本机路径。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildZip, readZip, type ZipEntry } from "./zip.ts";
import { avatarSeriesDeclarations } from "./plugin-config.ts";
import type { InstalledPlugin, PluginStore } from "./plugin-store.ts";
import type { AvatarSeries, AvatarSeriesFace, ImageAvatarCharacter } from "../../shared/avatar-series.ts";
import { faceById } from "../../shared/faces.ts";
import { t } from "../../shared/i18n.ts";

/** 和插件源一样的上限：每文件 1 MB、整个包 20 MB。 */
export const PLUGIN_ZIP_LIMITS = { maxFileBytes: 1024 * 1024, maxTotalBytes: 20 * 1024 * 1024 };

const EXPORT_STOP_WORDS = new Set(["a", "an", "the", "with", "and", "of", "in", "on", "at", "to", "for", "holding", "wearing", "having", "tiny", "small", "little", "big", "very", "its", "his", "her"]);

/** 导出的角色拿什么当关键词：中文短名 + 英文主体描述里有内容的词（装上以后没 owner 的角色按关键词映射）。 */
export function exportKeywords(name: string, subject: string): string[] {
  const words = subject.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length >= 3 && !EXPORT_STOP_WORDS.has(word));
  return [...new Set([name, ...words].filter(Boolean))];
}

export interface ExportSources {
  /** 图片系列角色的图（256×256 的 webp） */
  imageOf: (characterId: string) => Buffer | undefined;
  /** 生成时写的英文主体描述 */
  subjectOf: (characterId: string) => string | undefined;
}

/**
 * 把一套自己设计的系列打成插件 zip。目录结构：
 *   plugin.json（extensions["com.hob.plugins"].avatarSeries 指向 avatars/<系列 id>/series.json）
 *   avatars/<系列 id>/series.json、<角色 id>.webp（图片系列才有图）
 * 角色不带助手 id 和本机路径；像素系列的画法在 series.json 里，不用带图。
 * 有图的自定义头像把定义（名字、标志物、火苗里手上那件）一起带上，不带 createdBy、emblemBy。
 */
export function exportSeriesPlugin(series: AvatarSeries, sources: ExportSources): { filename: string; zip: Buffer } {
  if (series.origin?.source !== "user") throw new Error(t("只能导出自己设计的系列。"));
  const innerId = series.id.replace(/^user-/, "");
  const { origin: _origin, design: sourceDesign, characters: _characters, ...definition } = series;
  // 导出的设计数据只带世界描述、画风、选角表和基准；选角表一行一个头像（face），不带本机助手 id
  const design = sourceDesign
    ? {
        status: "ready",
        description: sourceDesign.description,
        refs: [],
        ...(sourceDesign.style ? { style: sourceDesign.style } : {}),
        ...(sourceDesign.styleText ? { styleText: sourceDesign.styleText } : {}),
        ...(sourceDesign.roles?.length ? { roles: sourceDesign.roles.map((role) => ({ ...role })) } : {}),
        ...(sourceDesign.base ? { base: sourceDesign.base } : {}),
        createdAt: sourceDesign.createdAt,
      }
    : undefined;
  // 有头像对应的图都带走：预设头像本来就有一张；自定义头像把定义一起带上，装包时在本机建成一样的头像
  const exportable = series.characters.filter((character) => Boolean(character.face && faceById(character.face)));
  const faces: AvatarSeriesFace[] = [];
  for (const character of exportable) {
    const face = faceById(character.face);
    if (!face || face.preset || faces.some((item) => item.id === face.id)) continue;
    // 不带 createdBy、不带 emblemBy：到了别人的机器上不是哪个助手画的
    faces.push({ id: face.id, name: face.name, ...(face.emblem ? { emblem: face.emblem } : {}), ...(face.flame ? { flame: face.flame } : {}) });
  }
  const exported: Record<string, unknown> = {
    ...definition,
    ...(design ? { design } : {}),
    ...(faces.length ? { faces } : {}),
    id: innerId,
    characters: exportable.map((character) => {
      // 生成出来的图拿短名和主体描述当关键词；按角色表来的角色本来就带着角色表的关键词，原样带走
      const subject = sources.subjectOf(character.id);
      const keywords = subject ? exportKeywords(character.name, subject) : character.keywords;
      return "src" in character
        ? { ...character, src: `/avatars/${innerId}/${character.id}.webp`, keywords }
        : { ...character, keywords };
    }),
  };
  const pluginId = `avatar-series-${innerId}`;
  const manifest = {
    name: pluginId,
    displayName: series.name,
    version: "1.0.0",
    description: t("头像「{name}」，从 Hob 导出。装上以后在 设置 → 外观 的头像里。", { name: series.name }),
    extensions: { "com.hob.plugins": { avatarSeries: [{ path: `avatars/${innerId}/series.json` }] } },
  };
  const entries: ZipEntry[] = [
    { name: "plugin.json", data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`) },
    { name: `avatars/${innerId}/series.json`, data: Buffer.from(`${JSON.stringify(exported, null, 2)}\n`) },
  ];
  if (series.kind === "image") {
    for (const character of exportable as ImageAvatarCharacter[]) {
      const image = sources.imageOf(character.id);
      if (image) entries.push({ name: `avatars/${innerId}/${character.id}.webp`, data: image });
    }
  }
  return { filename: `${pluginId}.zip`, zip: buildZip(entries) };
}

/** 从 zip 里的文件名找插件根目录：plugin.json 在根上，或者在唯一的一级目录里。返回带尾斜杠的前缀（根上就是空串）。 */
export function pluginRootOf(names: string[]): string {
  const all = new Set(names);
  if (all.has("plugin.json")) return "";
  const tops = [...new Set(names.map((name) => name.split("/")[0]!))];
  if (tops.length === 1 && all.has(`${tops[0]}/plugin.json`)) return `${tops[0]}/`;
  throw new Error(t("压缩包里找不到 plugin.json：要是插件目录打成的 zip。"));
}

/**
 * 本地安装一个插件 zip：解开、校验（路径不越界、不是符号链接、大小有上限），写进临时目录，再走 PluginStore.installLocal
 * （那里校验清单）。不运行插件里的任何东西。
 */
export function installPluginZip(store: PluginStore, bytes: Buffer): InstalledPlugin {
  return installPluginZipEntries(store, readZip(bytes, PLUGIN_ZIP_LIMITS));
}

/** 同上，但 zip 已经解开（上传入口解开一次就能认插件和应用两种包）。 */
export function installPluginZipEntries(store: PluginStore, entries: ZipEntry[]): InstalledPlugin {
  const root = pluginRootOf(entries.map((entry) => entry.name));
  const staging = mkdtempSync(join(tmpdir(), "hob-plugin-zip-"));
  try {
    for (const entry of entries) {
      if (!entry.name.startsWith(root)) continue;
      const parts = entry.name.slice(root.length).split("/");
      const target = join(staging, ...parts);
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, entry.data, { mode: 0o644 });
    }
    let manifest: unknown;
    try {
      manifest = JSON.parse(readFileSync(join(staging, "plugin.json"), "utf8")) as unknown;
    } catch {
      throw new Error(t("plugin.json 不是 JSON。"));
    }
    return store.installLocal(staging, manifest);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
