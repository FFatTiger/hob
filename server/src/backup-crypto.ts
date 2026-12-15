import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCb, type DecipherGCM } from "node:crypto";
import {
  closeSync,
  openSync,
  readSync,
  statSync,
} from "node:fs";
import { PassThrough, Readable } from "node:stream";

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

/**
 * 无损探测可读流前段魔数是否为 Hob 加密备份头（HOBBAK01），
 * 并返回一个从第 0 字节完整重放原始内容的 Readable 流。
 */
export async function peekEncryptedBackupStream(
  input: Readable,
): Promise<{ encrypted: boolean; stream: Readable }> {
  const magicLen = BACKUP_CRYPTO_MAGIC.length;
  const buffered: Buffer[] = [];
  let total = 0;

  return await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (encrypted: boolean, ended: boolean) => {
      if (settled) return;
      settled = true;
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("error", onError);
      const replay = new PassThrough();
      const head = buffered.length === 1 ? buffered[0]! : Buffer.concat(buffered);
      if (head.length) replay.write(head);
      if (ended) {
        replay.end();
      } else {
        input.on("error", (err) => replay.destroy(err));
        replay.on("close", () => {
          if (!input.destroyed) input.destroy();
        });
        input.pipe(replay);
      }
      resolve({ encrypted, stream: replay });
    };

    const onData = (raw: Buffer | string) => {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      if (!chunk.length) return;
      buffered.push(chunk);
      total += chunk.length;
      if (total >= magicLen) {
        input.pause();
        const head = buffered.length === 1 ? buffered[0]! : Buffer.concat(buffered);
        const encrypted = head.subarray(0, magicLen).equals(BACKUP_CRYPTO_MAGIC);
        finish(encrypted, false);
      }
    };

    const onEnd = () => {
      const head = buffered.length ? Buffer.concat(buffered) : Buffer.alloc(0);
      const encrypted = head.length >= magicLen && head.subarray(0, magicLen).equals(BACKUP_CRYPTO_MAGIC);
      finish(encrypted, true);
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      input.off("data", onData);
      input.off("end", onEnd);
      reject(err);
    };

    input.on("data", onData);
    input.on("end", onEnd);
    input.on("error", onError);
  });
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
    let decipher: DecipherGCM | undefined;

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
