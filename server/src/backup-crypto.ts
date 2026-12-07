import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCb } from "node:crypto";
import { createReadStream, createWriteStream, renameSync, rmSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { dirname } from "node:path";
import { mkdirSync } from "node:fs";
import { pipeline } from "node:stream/promises";

export const BACKUP_CRYPTO_MAGIC = Buffer.from("HOBBAK01", "ascii");
export const BACKUP_CRYPTO_VERSION = 1;
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = BACKUP_CRYPTO_MAGIC.length + 1 + SALT_LEN + IV_LEN; // 8 + 1 + 16 + 12 = 37
const KEY_LEN = 32;
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 } as const;

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(password, salt, KEY_LEN, SCRYPT_OPTIONS, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

export function isEncryptedBackupHeader(filePath: string): boolean {
  let fd: number | undefined;
  try {
    const stat = statSync(filePath);
    if (stat.size < HEADER_LEN + TAG_LEN) return false;
    fd = openSync(filePath, "r");
    const magic = Buffer.alloc(BACKUP_CRYPTO_MAGIC.length);
    readSync(fd, magic, 0, magic.length, 0);
    return magic.equals(BACKUP_CRYPTO_MAGIC);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * 使用 scrypt + AES-256-GCM 流式加密备份包。
 * 文件格式：[8B magic "HOBBAK01"][1B version=1][16B salt][12B nonce][ciphertext...][16B GCM authTag]
 * 整个 37 字节文件头作为 GCM AAD 参与认证，篡改文件头任何字节都会导致校验失败。
 */
export async function encryptBackupFile(inputPath: string, outputPath: string, password: string): Promise<void> {
  if (!password) throw new Error("未设置备份口令，无法加密备份。");
  const salt = randomBytes(SALT_LEN);
  const iv = randomBytes(IV_LEN);
  const header = Buffer.concat([
    BACKUP_CRYPTO_MAGIC,
    Buffer.from([BACKUP_CRYPTO_VERSION]),
    salt,
    iv,
  ]);
  const key = await deriveKey(password, salt);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(header);

  mkdirSync(dirname(outputPath), { recursive: true });
  const tmpPath = `${outputPath}.${process.pid}.${Date.now()}.tmp`;
  const out = createWriteStream(tmpPath, { mode: 0o600 });
  try {
    out.write(header);
    const input = createReadStream(inputPath);
    await new Promise<void>((resolve, reject) => {
      input.on("error", reject);
      cipher.on("error", reject);
      out.on("error", reject);
      input.on("data", (chunk) => {
        const encrypted = cipher.update(chunk as Buffer);
        if (encrypted.length && !out.write(encrypted)) {
          input.pause();
          out.once("drain", () => input.resume());
        }
      });
      input.on("end", () => {
        try {
          const finalChunk = cipher.final();
          if (finalChunk.length) out.write(finalChunk);
          out.write(cipher.getAuthTag());
          out.end(() => resolve());
        } catch (error) {
          reject(error);
        }
      });
    });
    renameSync(tmpPath, outputPath);
  } catch (error) {
    out.destroy();
    rmSync(tmpPath, { force: true });
    throw error;
  }
}

/**
 * 解密 Hob 加密备份包。校验 magic、版本、header AAD 与 GCM authTag。
 */
export async function decryptBackupFile(inputPath: string, outputPath: string, password: string): Promise<void> {
  if (!password) throw new Error("该备份已加密，请提供备份口令。");
  const stat = statSync(inputPath);
  if (stat.size < HEADER_LEN + TAG_LEN) {
    throw new Error("备份文件已损坏或不是有效的 Hob 加密备份。");
  }

  const header = Buffer.alloc(HEADER_LEN);
  const authTag = Buffer.alloc(TAG_LEN);
  const fd = openSync(inputPath, "r");
  try {
    readSync(fd, header, 0, HEADER_LEN, 0);
    readSync(fd, authTag, 0, TAG_LEN, stat.size - TAG_LEN);
  } finally {
    closeSync(fd);
  }

  const magic = header.subarray(0, BACKUP_CRYPTO_MAGIC.length);
  if (!magic.equals(BACKUP_CRYPTO_MAGIC)) {
    throw new Error("备份文件格式无效：不是 Hob 加密备份。");
  }
  const version = header[BACKUP_CRYPTO_MAGIC.length];
  if (version !== BACKUP_CRYPTO_VERSION) {
    throw new Error(`不支持的加密备份格式版本：${version}。`);
  }

  const salt = header.subarray(BACKUP_CRYPTO_MAGIC.length + 1, BACKUP_CRYPTO_MAGIC.length + 1 + SALT_LEN);
  const iv = header.subarray(BACKUP_CRYPTO_MAGIC.length + 1 + SALT_LEN, HEADER_LEN);
  const key = await deriveKey(password, salt);

  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(header);
  decipher.setAuthTag(authTag);

  mkdirSync(dirname(outputPath), { recursive: true });
  const tmpPath = `${outputPath}.${process.pid}.${Date.now()}.tmp`;
  const out = createWriteStream(tmpPath, { mode: 0o600 });
  const ciphertextLength = stat.size - HEADER_LEN - TAG_LEN;

  try {
    if (ciphertextLength === 0) {
      decipher.final();
      out.end();
      await new Promise<void>((resolve) => out.once("finish", resolve));
    } else {
      const input = createReadStream(inputPath, { start: HEADER_LEN, end: stat.size - TAG_LEN - 1 });
      await pipeline(input, decipher, out);
    }
    renameSync(tmpPath, outputPath);
  } catch (error) {
    out.destroy();
    rmSync(tmpPath, { force: true });
    throw new Error("解密失败：口令错误或备份文件已损坏。", { cause: error });
  }
}
