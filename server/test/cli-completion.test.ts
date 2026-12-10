import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { BACKUP_CATEGORIES } from "../../shared/backup.ts";
import { runCli } from "../src/cli.ts";
import { CLI_COMMANDS, generateBashCompletion, generateFishCompletion, generateZshCompletion } from "../src/cli-completion.ts";

describe("hob completion 自动补全脚本生成", () => {
  it("无参数或 --help 时输出启用说明，并对不支持的 Shell 返回退出码 1", async () => {
    const out: string[] = [];
    expect(await runCli(["completion"], { stdout: (s) => out.push(s), stderr: () => undefined })).toBe(0);
    expect(out.join("")).toContain("hob completion bash");
    expect(out.join("")).toContain("hob completion zsh");
    expect(out.join("")).toContain("hob completion fish");

    out.length = 0;
    expect(await runCli(["completion", "--help"], { stdout: (s) => out.push(s), stderr: () => undefined })).toBe(0);
    expect(out.join("")).toContain("eval");

    const err: string[] = [];
    expect(await runCli(["completion", "powershell"], { stdout: () => undefined, stderr: (s) => err.push(s) })).toBe(1);
    expect(err.join("")).toContain("不支持的 Shell");

    err.length = 0;
    expect(await runCli(["completion", "bash", "extra"], { stdout: () => undefined, stderr: (s) => err.push(s) })).toBe(1);
    expect(err.join("")).toContain("参数过多");
  });

  it("生成覆盖全部子命令与选项的 Bash 补全脚本", async () => {
    const out: string[] = [];
    expect(await runCli(["completion", "bash"], { stdout: (s) => out.push(s), stderr: () => undefined })).toBe(0);
    const script = out.join("");
    expect(script).toBe(generateBashCompletion());
    expect(script).toContain("complete -F _hob_completions hob");
    expect(script).toContain("_hob_complete_csv");
    for (const cmd of CLI_COMMANDS) {
      expect(script).toContain(`${cmd.name})`);
    }
    expect(script).toContain("text json waybar");
    expect(script).toContain("list start stop restart logs");
    expect(script).toContain("bash zsh fish");
    expect(script).toContain(BACKUP_CATEGORIES.join(" "));

    // 若本机存在可用的 bash（排除 Windows 上未安装 WSL 的 bash.exe 占位启动器），则用 bash -n 校验语法
    const ready = spawnSync("bash", ["-c", "exit 0"], { stdio: "ignore", timeout: 3_000 });
    if (!ready.error && ready.status === 0) {
      const probe = spawnSync("bash", ["-n"], { input: script, encoding: "utf8", timeout: 5_000 });
      expect(probe.status, probe.stderr).toBe(0);
    }
  });

  it("生成符合 Zsh 规范且兼容 fpath 与 source 加载的补全脚本", async () => {
    const out: string[] = [];
    expect(await runCli(["completion", "zsh"], { stdout: (s) => out.push(s), stderr: () => undefined })).toBe(0);
    const script = out.join("");
    expect(script).toBe(generateZshCompletion());
    expect(script.startsWith("#compdef hob\n")).toBe(true);
    expect(script).toContain("_describe -t commands");
    expect(script).toContain("compdef _hob hob");
    expect(script).toContain(":format:(text json waybar)");
    expect(script).toContain(`_values -s , only ${BACKUP_CATEGORIES.join(" ")}`);
    for (const cmd of CLI_COMMANDS) {
      expect(script).toContain(`'${cmd.name}:`);
    }
  });

  it("生成覆盖全部子命令与参数的 Fish 补全脚本", async () => {
    const out: string[] = [];
    expect(await runCli(["completion", "fish"], { stdout: (s) => out.push(s), stderr: () => undefined })).toBe(0);
    const script = out.join("");
    expect(script).toBe(generateFishCompletion());
    expect(script).toContain("complete -c hob -e");
    expect(script).toContain("__fish_use_subcommand");
    expect(script).toContain("__fish_seen_subcommand_from status");
    expect(script).toContain("-l format -x -a 'text json waybar'");
    expect(script).toContain("-l home -r -a '(__fish_complete_directories)'");
    expect(script).toContain("__fish_seen_subcommand_from apps; and not __fish_seen_subcommand_from list start stop restart logs");
    for (const cmd of CLI_COMMANDS) {
      expect(script).toContain(`-a '${cmd.name}'`);
    }
  });
});
