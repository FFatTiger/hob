// 最小的 zip 读写（标准库 zlib + 手写头）：给头像系列插件导出和本地安装用。
// 读：解析 EOCD 和中央目录，支持 Store / Deflate，拒绝越界路径、符号链接和解压炸弹；写：Deflate，带 CRC32。
import { inflateRawSync, deflateRawSync } from "node:zlib";
import { t } from "../../shared/i18n.ts";

export interface ZipEntry {
  /** 相对路径，目录以 / 结尾 */
  name: string;
  data: Buffer;
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;

/** zip 里的路径只能是相对的、不越界的正常路径；Windows 的反斜杠、盘符、绝对路径都不认。 */
export function safeZipPath(name: string): string | null {
  const normalized = name.replace(/\\/g, "/");
  if (!normalized || normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized) || normalized.includes("\0")) return null;
  const parts = normalized.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.some((part) => part === "..")) return null;
  return parts.join("/");
}

const crcTable = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** 解开一个 zip：只认 Store 和 Deflate，别的压缩方式报错。每个文件和总量都有上限。 */
export function readZip(zip: Buffer, limits: { maxFileBytes: number; maxTotalBytes: number }): ZipEntry[] {
  const minOffset = Math.max(0, zip.length - 65_557);
  let eocd = -1;
  for (let i = zip.length - 22; i >= minOffset; i--) {
    if (zip.readUInt32LE(i) === SIG_EOCD && i + 22 + zip.readUInt16LE(i + 20) === zip.length) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error(t("ZIP 里找不到目录结束标记"));
  const count = zip.readUInt16LE(eocd + 10);
  let pos = zip.readUInt32LE(eocd + 16);
  const entries: ZipEntry[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (pos + 46 > zip.length || zip.readUInt32LE(pos) !== SIG_CENTRAL) throw new Error(t("ZIP 目录项损坏"));
    const flags = zip.readUInt16LE(pos + 8);
    const method = zip.readUInt16LE(pos + 10);
    const crc = zip.readUInt32LE(pos + 16);
    const compressedSize = zip.readUInt32LE(pos + 20);
    const uncompressedSize = zip.readUInt32LE(pos + 24);
    const nameLen = zip.readUInt16LE(pos + 28);
    const extraLen = zip.readUInt16LE(pos + 30);
    const commentLen = zip.readUInt16LE(pos + 32);
    const attrs = zip.readUInt32LE(pos + 38);
    const localOffset = zip.readUInt32LE(pos + 42);
    const rawName = zip.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;
    const name = safeZipPath(rawName);
    if (name === null) throw new Error(t("ZIP 里有不安全的路径：{path}", { path: rawName }));
    // Unix 模式位里的文件类型是符号链接就不要
    if (((attrs >>> 16) & 0o170000) === 0o120000) throw new Error(t("ZIP 里不能有符号链接：{path}", { path: rawName }));
    const isDir = rawName.endsWith("/") || ((attrs >>> 16) & 0o170000) === 0o040000;
    if (isDir || uncompressedSize === 0 && compressedSize === 0) continue;
    if (seen.has(name)) throw new Error(t("ZIP 里有重复的文件：{name}", { name }));
    seen.add(name);
    if (uncompressedSize > limits.maxFileBytes) throw new Error(t("ZIP 里的文件超过上限：{name}", { name }));
    total += uncompressedSize;
    if (total > limits.maxTotalBytes) throw new Error(t("ZIP 解开以后超过大小上限"));
    if (localOffset + 30 > zip.length || zip.readUInt32LE(localOffset) !== SIG_LOCAL) throw new Error(t("ZIP 本地文件头损坏"));
    const localNameLen = zip.readUInt16LE(localOffset + 26);
    const localExtraLen = zip.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLen + localExtraLen;
    const end = start + compressedSize;
    if (end > zip.length) throw new Error(t("ZIP 文件数据越界"));
    const compressed = zip.subarray(start, end);
    // 加密标志位
    if (flags & 0x1) throw new Error(t("ZIP 里的文件是加密的：{name}", { name }));
    const data = method === 0 ? Buffer.from(compressed) : method === 8 ? inflateRawSync(compressed, { maxOutputLength: limits.maxFileBytes }) : (() => { throw new Error(t("ZIP 用了不支持的压缩方式：{name}", { name })); })();
    if (data.length !== uncompressedSize) throw new Error(t("ZIP 解压大小不对：{name}", { name }));
    if (crc32(data) !== crc) throw new Error(t("ZIP 校验不对：{name}", { name }));
    entries.push({ name, data });
  }
  return entries;
}

/** 打一个 zip（Deflate）。 */
export function buildZip(entries: ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const compressed = deflateRawSync(entry.data);
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(SIG_LOCAL, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // 文件名是 UTF-8
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(SIG_CENTRAL, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, compressed);
    centrals.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const centralDir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralDir, eocd]);
}
