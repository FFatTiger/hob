import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCb } from "node:crypto";
import {
  closeSync,
  createReadStream,
  createWriteStream,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export const BACKUP_CRYPTO_MAGIC = Buffer.from("HOBBAK01", "ascii");
export const BACKUP_CRYPTO_VERSION = 1;
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = BACKUP_CRYPTO_MAGIC.length + 1 + SALT_LEN + IV_LEN; // 37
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

async function writeWithBackpressure(dest: PassThrough, chunk: Buffer): Promise<void> {
  if (!chunk.length) return;
  if (!dest.write(chunk)) {
    await new Promise<void>((resolve, reject) => {
      const onDrain = () => {
        dest.off("error", onError);
        resolve();
      };
      const onError = (err: Error) => {
        dest.off("drain", onDrain);
        reject(err);
      };
      dest.once("drain", onDrain);
      dest.once("error", onError);
    });
  }
}

/**
 * 流式加密输入流：输出 [37B header][ciphertext...][16B GCM authTag]。
 * 37 字节文件头作为 GCM AAD 参与认证，不产生临时文件。
 */
export function encryptBackupStream(input: Readable, password: string): Readable {
  const out = new PassThrough();
  if (!password) {
    queueMicrotask(() => out.destroy(new Error("未设置备份口令，无法加密备份。")));
    return out;
  }

  void (async () => {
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

    await writeWithBackpressure(out, header);
    for await (const rawChunk of input) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      const encrypted = cipher.update(chunk);
      if (encrypted.length) await writeWithBackpressure(out, encrypted);
    }
    const finalChunk = cipher.final();
    if (finalChunk.length) await writeWithBackpressure(out, finalChunk);
    await writeWithBackpressure(out, cipher.getAuthTag());
    out.end();
  })().catch((error: unknown) => {
    input.destroy();
    out.destroy(error instanceof Error ? error : new Error(String(error)));
  });

  return out;
}

/**
 * 流式解密 Hob 加密备份流：解析 37 字节文件头并用滑动 16 字节尾部校验 GCM authTag。
 */
export function decryptBackupStream(input: Readable, password: string): Readable {
  const out = new PassThrough();
  if (!password) {
    queueMicrotask(() => out.destroy(new Error("该备份已加密，请提供备份口令。")));
    return out;
  }

  void (async () => {
    let headerBuf: Buffer = Buffer.alloc(0);
    let tail: Buffer = Buffer.alloc(0);
    let decipher: ReturnType<typeof createDecipheriv> | undefined;

    for await (const rawChunk of input) {
      let chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (!decipher) {
        headerBuf = headerBuf.length ? Buffer.concat([headerBuf, chunk]) : chunk;
        if (headerBuf.length < HEADER_LEN) continue;

        const header = headerBuf.subarray(0, HEADER_LEN);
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
        decipher = createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAAD(header);

        chunk = headerBuf.subarray(HEADER_LEN);
        headerBuf = Buffer.alloc(0);
        if (!chunk.length) continue;
      }

      const combined = tail.length ? Buffer.concat([tail, chunk]) : chunk;
      if (combined.length <= TAG_LEN) {
        tail = combined;
        continue;
      }
      const bodyPart = combined.subarray(0, combined.length - TAG_LEN);
      tail = combined.subarray(combined.length - TAG_LEN);
      const plain = decipher.update(bodyPart);
      if (plain.length) await writeWithBackpressure(out, plain);
    }

    if (!decipher || tail.length !== TAG_LEN) {
      throw new Error("备份文件已损坏或不是有效的 Hob 加密备份。");
    }
    try {
      decipher.setAuthTag(tail);
      const finalChunk = decipher.final();
      if (finalChunk.length) await writeWithBackpressure(out, finalChunk);
      out.end();
    } catch (error) {
      throw new Error("解密失败：口令错误或备份文件已被篡改。", { cause: error });
    }
  })().catch((error: unknown) => {
    input.destroy();
    out.destroy(error instanceof Error ? error : new Error(String(error)));
  });

  return out;
}

/**
 * 使用 scrypt + AES-256-GCM 流式加密备份文件。
 */
export async function encryptBackupFile(inputPath: string, outputPath: string, password: string): Promise<void> {
  mkdirSync(dirname(outputPath), { recursive: true });
  const tmpPath = `${outputPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await pipeline(
      encryptBackupStream(createReadStream(inputPath), password),
      createWriteStream(tmpPath, { mode: 0o600 }),
    );
    renameSync(tmpPath, outputPath);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
}

/**
 * 解密 Hob 加密备份文件。校验 magic、版本、header AAD 与 GCM authTag。
 */
export async function decryptBackupFile(inputPath: string, outputPath: string, password: string): Promise<void> {
  if (!password) throw new Error("该备份已加密，请提供备份口令。");
  const stat = statSync(inputPath);
  if (stat.size < HEADER_LEN + TAG_LEN) {
    throw new Error("备份文件已损坏或不是有效的 Hob 加密备份。");
  }
  mkdirSync(dirname(outputPath), { recursive: true });
  const tmpPath = `${outputPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await pipeline(
      decryptBackupStream(createReadStream(inputPath), password),
      createWriteStream(tmpPath, { mode: 0o600 }),
    );
    renameSync(tmpPath, outputPath);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes("格式无效") || msg.includes("不支持") || msg.includes("已损坏")) throw error;
    throw new Error("解密失败：口令错误或备份文件已被篡改。", { cause: error });
  }
}
