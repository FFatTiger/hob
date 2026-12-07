// 应用发布时的密钥扫描（阻断）与本机/个人信息扫描（仅提醒）。
// 密钥规则与 hob-plugins/scripts/validate-apps.mjs 保持一致，由单元测试校对。
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";

export const FORBIDDEN_FILES = new Set([
  ".env",
  ".env.local",
  ".env.production",
  ".env.development",
  "id_rsa",
  "id_ed25519",
  "secrets.json",
  "credentials.json",
]);

export const FORBIDDEN_EXT_RE = /\.(?:pem|key|p12|pfx)$/i;

export interface SecretPatternRule {
  name: string;
  re: RegExp;
}

export const SECRET_PATTERNS: SecretPatternRule[] = [
  { name: "private key", re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { name: "sk-* API key", re: /\bsk-(?:ant-[A-Za-z0-9_-]{20,}|proj-[A-Za-z0-9_-]{20,}|live_[A-Za-z0-9]{16,}|test_[A-Za-z0-9]{16,}|[A-Za-z0-9_-]{20,})\b/ },
  { name: "GitHub token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { name: "AWS access key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "Slack token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "GitLab token", re: /\bglpat-[A-Za-z0-9_-]{20,}\b/ },
  { name: "npm token", re: /\bnpm_[A-Za-z0-9]{20,}\b/ },
  { name: "Bearer token", re: /Bearer\s+(?!\$\{)[A-Za-z0-9._-]{24,}/ },
  { name: "hardcoded secret", re: /(?:api[_-]?key|api[_-]?secret|secret(?:[_-]?key)?|access[_-]?token|auth[_-]?token|private[_-]?key|token|password|passwd)["']?\s*[:=]\s*["'](?!\$\{|<|your[_-]|example|placeholder|changeme|dummy|test)[A-Za-z0-9/+=_.-]{16,}["']/i },
];

export interface SecretHit {
  file: string;
  line: number;
  kind: string;
  forbiddenFile?: boolean;
}

export type PersonalInfoKind = "hob_home" | "user_home" | "email" | "private_ip";

export interface PersonalInfoWarning {
  kind: PersonalInfoKind;
  file: string;
  line: number;
  label: string;
}

export interface ScannableFile {
  relPath: string;
  absPath: string;
}

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
const PRIVATE_IP_RE = /\b(?:10\.(?:\d{1,3}\.){2}\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})\b/;

function isValidIpv4(ip: string): boolean {
  const parts = ip.split(".");
  return parts.length === 4 && parts.every((part) => {
    const n = Number(part);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

function uniquePaths(paths: (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of paths) {
    if (!raw) continue;
    const resolved = resolve(raw);
    if (resolved !== "/" && resolved.length > 1 && !seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
    try {
      const real = realpathSync(resolved);
      if (real !== "/" && real.length > 1 && !seen.has(real)) {
        seen.add(real);
        out.push(real);
      }
    } catch { /* ignore nonexistent path */ }
  }
  return out;
}

/** 扫描收集后的文件是否包含禁止发布的密钥或凭据文件。 */
export function scanSecretsInFiles(files: ScannableFile[]): SecretHit[] {
  const hits: SecretHit[] = [];
  for (const file of files) {
    const lower = basename(file.relPath).toLowerCase();
    if (FORBIDDEN_FILES.has(lower) || FORBIDDEN_EXT_RE.test(lower)) {
      hits.push({ file: file.relPath, line: 0, kind: "forbidden secret/credential file", forbiddenFile: true });
      continue;
    }
    const buf = readFileSync(file.absPath);
    if (buf.includes(0)) continue;
    const lines = buf.toString("utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      for (const pattern of SECRET_PATTERNS) {
        if (pattern.re.test(lines[i]!)) {
          hits.push({ file: file.relPath, line: i + 1, kind: pattern.name });
          break;
        }
      }
    }
  }
  return hits;
}

/** 扫描可能包含本机路径、邮箱或内网 IP 的行，仅用于确认卡提醒。 */
export function scanPersonalInfoInFiles(
  files: ScannableFile[],
  options: { hobHome: string; userHome?: string },
): PersonalInfoWarning[] {
  const warnings: PersonalInfoWarning[] = [];
  const hobPaths = uniquePaths([options.hobHome]);
  const homePaths = uniquePaths([options.userHome ?? homedir()]).filter((p) => !hobPaths.includes(p));

  for (const file of files) {
    const buf = readFileSync(file.absPath);
    if (buf.includes(0)) continue;
    const lines = buf.toString("utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const lineNo = i + 1;
      if (hobPaths.some((p) => line.includes(p))) {
        warnings.push({ kind: "hob_home", file: file.relPath, line: lineNo, label: "本机 HOB_HOME 路径" });
      }
      if (homePaths.some((p) => line.includes(p))) {
        warnings.push({ kind: "user_home", file: file.relPath, line: lineNo, label: "本机用户主目录路径" });
      }
      const email = EMAIL_RE.exec(line);
      if (email) {
        warnings.push({ kind: "email", file: file.relPath, line: lineNo, label: `邮箱地址（${email[0]}）` });
      }
      const ip = PRIVATE_IP_RE.exec(line);
      if (ip && isValidIpv4(ip[0])) {
        warnings.push({ kind: "private_ip", file: file.relPath, line: lineNo, label: `内网 IP（${ip[0]}）` });
      }
    }
  }
  return warnings;
}
