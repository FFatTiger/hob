import { createWriteStream, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { BACKUP_CATEGORIES } from "../../shared/backup.ts";
import type { BackupCategory, BackupLastRestore } from "../../shared/types.ts";
import { isEncryptedBackupHeader } from "./backup-crypto.ts";
import {
  applyPendingRestore,
  checkHobRunning,
  inspectArchiveForRestore,
  stageRestoreFromArchive,
} from "./backup-restore.ts";
import { fetchWebdavStream, normalizeCertFingerprint } from "./backup-targets.ts";
import { resolveHome } from "./config.ts";
import { prepareHome } from "./layout.ts";

const CATEGORY_LABELS: Record<BackupCategory, string> = {
  conversations: "对话和任务记录",
  knowledge: "知识库",
  avatars: "头像和形象",
  skills: "技能",
  apps: "应用",
  settings: "设置和密钥",
};

const USAGE = [
  "用法：hob restore <备份文件或 URL> [--only <类别列表>] [--cert-fingerprint <sha256>] [--yes]",
  "",
  "可选参数：",
  `  --only <列表>               只恢复指定类别，逗号分隔（可选：${BACKUP_CATEGORIES.join(",")}）`,
  "  --cert-fingerprint <sha256> 信任指定的 HTTPS 自签名证书 SHA-256 指纹",
  "  --yes, -y                   备份版本更新时不二次确认直接继续",
  "  --help, -h                  显示帮助",
  "",
  "环境变量：",
  "  HOB_HOME             数据目录（默认 ~/.hob）",
  "  HOB_BACKUP_PASSWORD  加密备份口令（未设置时交互输入）",
  "  HOB_WEBDAV_PASSWORD  URL 带用户名时的 WebDAV 密码（未设置时交互输入）",
].join("\n");

export interface CliIo {
  promptSecret?: (question: string) => Promise<string>;
  promptConfirm?: (question: string) => Promise<boolean>;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
  error?: (line: string) => void;
}

async function defaultPromptSecret(question: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
    return await new Promise<string>((resolve) => {
      rl.once("line", (line) => {
        rl.close();
        resolve(line);
      });
      rl.once("close", () => resolve(""));
    });
  }
  return await new Promise<string>((resolve) => {
    process.stdout.write(question);
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    let value = "";
    const onData = (buf: Buffer) => {
      const ch = buf.toString("utf8");
      if (ch === "\r" || ch === "\n") {
        stdin.setRawMode(Boolean(wasRaw));
        stdin.pause();
        stdin.off("data", onData);
        process.stdout.write("\n");
        resolve(value);
      } else if (ch === "\u0003") {
        stdin.setRawMode(Boolean(wasRaw));
        process.exit(1);
      } else if (ch === "\u007f" || ch === "\b") {
        value = value.slice(0, -1);
      } else {
        value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function defaultPromptConfirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise<string>((resolve) => {
      rl.question(question, (ans) => resolve(ans));
    });
    return /^(y|yes)$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

export function parseRestoreArgs(argv: string[]): {
  help: boolean;
  source?: string;
  only?: BackupCategory[];
  certFingerprint?: string;
  yes: boolean;
} {
  let help = false;
  let yes = false;
  let source: string | undefined;
  let only: BackupCategory[] | undefined;
  let certFingerprint: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--yes" || arg === "-y") {
      yes = true;
    } else if (arg === "--only" || arg.startsWith("--only=")) {
      const raw = arg === "--only" ? argv[++i] : arg.slice("--only=".length);
      if (!raw) throw new Error("--only 需要指定至少一个类别。");
      const list = raw.split(",").map((s) => s.trim()).filter(Boolean);
      if (!list.length) throw new Error("--only 需要指定至少一个类别。");
      for (const item of list) {
        if (!BACKUP_CATEGORIES.includes(item as BackupCategory)) {
          throw new Error(`未知的恢复类别：${item}。可选值为：${BACKUP_CATEGORIES.join(", ")}`);
        }
      }
      only = list as BackupCategory[];
    } else if (arg === "--cert-fingerprint" || arg.startsWith("--cert-fingerprint=")) {
      const raw = arg === "--cert-fingerprint"
        ? argv[++i]
        : arg.slice("--cert-fingerprint=".length);
      if (!raw || normalizeCertFingerprint(raw).length !== 64) {
        throw new Error("--cert-fingerprint 需要提供有效的 SHA-256 指纹。");
      }
      certFingerprint = raw.trim();
    } else if (arg.startsWith("-")) {
      throw new Error(`未知参数：${arg}`);
    } else if (!source) {
      source = arg;
    } else {
      throw new Error(`多余的参数：${arg}`);
    }
  }
  return { help, source, only, certFingerprint, yes };
}

export async function runRestoreCli(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  io: CliIo = {},
): Promise<BackupLastRestore | undefined> {
  const log = io.log ?? ((line: string) => console.log(line));
  const parsed = parseRestoreArgs(argv);
  if (parsed.help) {
    log(USAGE);
    return undefined;
  }
  if (!parsed.source) {
    throw new Error(`缺少备份文件或 URL 参数。\n${USAGE}`);
  }

  const home = resolveHome(env);
  const running = checkHobRunning(home);
  if (running.running) {
    throw new Error(running.reason ?? "Hob 正在运行，请先停止服务再执行恢复。");
  }

  const tempDir = mkdtempSync(join(tmpdir(), "hob-cli-restore-"));
  try {
    let archivePath: string;
    let archiveName: string;
    if (/^https?:\/\//i.test(parsed.source)) {
      const url = new URL(parsed.source);
      archiveName = basename(url.pathname) || "hob-backup.tar.gz.enc";
      archivePath = join(tempDir, archiveName);

      const urlUser = url.username ? decodeURIComponent(url.username) : "";
      const urlPass = url.password ? decodeURIComponent(url.password) : "";
      let webdavPassword = urlPass;
      if (urlUser) {
        if (env.HOB_WEBDAV_PASSWORD) {
          webdavPassword = env.HOB_WEBDAV_PASSWORD;
        } else if (!webdavPassword) {
          const promptSecret = io.promptSecret ?? defaultPromptSecret;
          webdavPassword = await promptSecret(`请输入 ${urlUser} 的 WebDAV 密码：`);
        }
      }

      const cleanUrl = new URL(url.toString());
      cleanUrl.username = "";
      cleanUrl.password = "";
      log(`正在下载备份：${cleanUrl.toString()}`);

      if (io.fetchImpl && !parsed.certFingerprint) {
        const headers: Record<string, string> = {};
        if (urlUser) {
          headers.Authorization = `Basic ${Buffer.from(`${urlUser}:${webdavPassword}`, "utf8").toString("base64")}`;
        }
        const res = await io.fetchImpl(cleanUrl.toString(), { headers });
        if (res.status === 401) throw new Error("下载备份失败：用户名或密码不对（HTTP 401）。");
        if (!res.ok) throw new Error(`下载备份失败：HTTP ${res.status}`);
        if (res.body) {
          await pipeline(
            Readable.fromWeb(res.body as import("node:stream/web").ReadableStream),
            createWriteStream(archivePath, { mode: 0o600 }),
          );
        } else {
          throw new Error("下载备份失败：响应为空。");
        }
      } else {
        const stream = await fetchWebdavStream({
          url: cleanUrl.toString(),
          ...(urlUser ? { username: urlUser, password: webdavPassword } : {}),
          ...(parsed.certFingerprint ? { certFingerprint: parsed.certFingerprint } : {}),
        });
        await pipeline(stream, createWriteStream(archivePath, { mode: 0o600 }));
      }
    } else {
      archivePath = resolve(parsed.source);
      if (!existsSync(archivePath)) {
        throw new Error(`找不到备份文件：${archivePath}`);
      }
      archiveName = basename(archivePath);
    }

    const encrypted = archivePath.endsWith(".enc") || isEncryptedBackupHeader(archivePath);
    let password = env.HOB_BACKUP_PASSWORD || undefined;
    if (encrypted && !password) {
      const promptSecret = io.promptSecret ?? defaultPromptSecret;
      password = await promptSecret("请输入备份口令：");
      if (!password) throw new Error("未提供备份口令，无法解密。");
    }

    const inspected = await inspectArchiveForRestore(archivePath, password);
    if (inspected.newerVersion && !parsed.yes) {
      const promptConfirm = io.promptConfirm ?? defaultPromptConfirm;
      const confirmed = await promptConfirm(
        `这份备份来自更新的版本（${inspected.manifest.hobVersion}，当前版本 ${inspected.currentVersion}），确定继续恢复吗？[y/N] `,
      );
      if (!confirmed) {
        throw new Error("已取消恢复。");
      }
    }

    const categories = (parsed.only ?? inspected.manifest.categories).filter((c) =>
      inspected.manifest.categories.includes(c),
    );
    if (!categories.length) {
      throw new Error("所选类别在该备份包中均不存在。");
    }

    await stageRestoreFromArchive({
      home,
      archivePath,
      archiveName,
      password,
      categories,
      confirmNewerVersion: true,
      currentVersion: inspected.currentVersion,
    });

    const record = applyPendingRestore(home);
    if (record) {
      // 确保如果从旧版本备份恢复，目录布局立即规整到位
      prepareHome(home);
      log(`数据目录：${home}`);
      log(`已恢复备份：${record.archiveName}（版本 ${record.hobVersion}）`);
      log(`已恢复类别：${record.categories.map((c) => `${CATEGORY_LABELS[c]} (${c})`).join("、")}`);
      if (record.displacedAppDirs?.length) {
        for (const moved of record.displacedAppDirs) {
          log(`原应用目录已移至：${moved.to}`);
        }
      }
    }
    return record;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export function runRestoreCliMain(argv = process.argv.slice(2)): void {
  runRestoreCli(argv)
    .then(() => process.exit(0))
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
}

const entryUrl = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === entryUrl || process.argv[1]?.endsWith("backup-cli.ts")) {
  runRestoreCliMain();
}
