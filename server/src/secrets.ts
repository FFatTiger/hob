// HOB_HOME/system/secrets.json：密钥只写不读回界面，文件 0600，限量安全读 + 独占随机临时文件 fsync 原子写。
import { join } from "node:path";
import { systemDir } from "./config.ts";
import {
  MAX_SECRETS_BYTES,
  readRegularFileBounded,
  writeRegularFileAtomic,
  type AtomicFileWriteHooks,
} from "./oauth-policy.ts";

export type Secrets = Record<string, string>;

function file(home: string): string {
  return join(systemDir(home), "secrets.json");
}

export function readSecrets(home: string): Secrets {
  const sysDir = systemDir(home);
  const path = file(home);
  // 允许配置根目录（HOB_HOME 或 HOB_HOME/system）为合法符号链接（如挂载目录或测试隔离），
  // 但 secrets.json 叶节点自身严格禁止符号链接，且解析后的真实祖先链仍校验所有权与不可信可写权限。
  const result = readRegularFileBounded(path, MAX_SECRETS_BYTES, { trustedBaseDir: sysDir });
  if (result.status === "missing") return {};
  if (result.status === "error") {
    throw new Error("密钥存储文件（secrets.json）不可安全读取，已中止操作。");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.content.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("密钥存储文件（secrets.json）格式已损坏，已中止操作。");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("密钥存储文件（secrets.json）格式无效，已中止操作。");
  }
  const out: Secrets = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

/** 原子批量写入多个密钥（value 为空字符串 = 删掉）。文件权限 0600。 */
export function writeSecretsBatch(
  home: string,
  updates: Record<string, string>,
  hooks?: AtomicFileWriteHooks,
): void {
  const sysDir = systemDir(home);
  const path = file(home);
  const all = readSecrets(home);
  for (const [key, value] of Object.entries(updates)) {
    if (value) all[key] = value;
    else delete all[key];
  }
  writeRegularFileAtomic(path, `${JSON.stringify(all, null, 2)}\n`, {
    label: "密钥存储文件（secrets.json）",
    maxBytes: MAX_SECRETS_BYTES,
    mode: 0o600,
    tmpPrefix: ".secrets",
    trustedBaseDir: sysDir,
    hooks,
  });
}

/** 写一个密钥（value 为空字符串 = 删掉）。文件权限 0600。 */
export function writeSecret(home: string, key: string, value: string, hooks?: AtomicFileWriteHooks): void {
  writeSecretsBatch(home, { [key]: value }, hooks);
}
