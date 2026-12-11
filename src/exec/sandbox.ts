/**
 * Bounded local execution (`wachiman local --exec`): the pure pieces. Nothing here runs a command.
 *
 * `--exec` lets the `repro` K9 unit run a short list of test and evaluation commands against the
 * head, to turn a suspicion into a reproduction. It exists only in `wachiman local`: the CI entry
 * point never parses the flag, and `loadConfig` never sets it (SECURITY.md, "What from the head is
 * executed"; docs/features/local-review.md for the consent rule, the opt-in rule in docs/features/repository-settings.md for off-by-default).
 *
 * This is not a sandbox. It narrows which commands the agent may start, scrubs the environment they
 * inherit and asks the developer's consent first; `node -e` and `bun -e` still run arbitrary code
 * with the developer's privileges.
 */
import { UsageError } from "../config";
import type { GitRunner } from "../evidence";
import { EXEC_COMMAND_TIMEOUT_S, EXEC_MAX_COMMANDS } from "./limits";

/**
 * The only shell commands the `repro` unit may start, as Claude Code permission rules. Never the
 * bare `Bash`: each rule names a command prefix. Claude Code checks every part of a compound command
 * (`a && b`, `a | b`) against the rules, so a prefix cannot smuggle a second command.
 */
export const EXEC_ALLOWED_BASH_PATTERNS: readonly string[] = [
  "Bash(bun test:*)",
  "Bash(bun -e:*)",
  "Bash(go test:*)",
  "Bash(node -e:*)",
  "Bash(vitest:*)",
  "Bash(pytest:*)",
];

export { EXEC_COMMAND_TIMEOUT_S, EXEC_MAX_COMMANDS };

/** The variables an executed command always gets, so that nothing downloads while it runs. */
export const EXEC_OFFLINE_ENV: Readonly<Record<string, string>> = {
  GOPROXY: "off",
  GOTOOLCHAIN: "local",
  CGO_ENABLED: "0",
  npm_config_offline: "true",
  BUN_INSTALL_OFFLINE: "1",
};

/**
 * What a command started by `--exec` inherits: built from nothing, so a credential, proxy or runtime
 * option of the parent cannot reach it. `PATH` is the parent's (the tools must be found); `HOME` and
 * `TMPDIR` are the scratch directory, so the command finds neither the developer's dotfiles nor
 * their `~/.ssh`.
 */
export function execEnv(parent: Record<string, string | undefined>, scratch: string): Record<string, string> {
  return {
    PATH: parent.PATH ?? "",
    HOME: scratch,
    TMPDIR: scratch,
    ...EXEC_OFFLINE_ENV,
  };
}

/**
 * The agent CLI's environment for a call that may run commands: the usual child environment with the
 * offline switches, the scratch `TMPDIR` and Claude Code's Bash timeout on top. `HOME` moves to the
 * scratch directory only when the CLI is told where its own profile is (`CLAUDE_CONFIG_DIR`);
 * otherwise `claude` could not find its sign-in, and `HOME` is left alone, which `docs/exec.md` states.
 */
export function execChildEnv(child: Record<string, string>, scratch: string): Record<string, string> {
  const timeoutMs = String(EXEC_COMMAND_TIMEOUT_S * 1000);
  return {
    ...child,
    ...EXEC_OFFLINE_ENV,
    TMPDIR: scratch,
    ...(child.CLAUDE_CONFIG_DIR ? { HOME: scratch } : {}),
    BASH_DEFAULT_TIMEOUT_MS: timeoutMs,
    BASH_MAX_TIMEOUT_MS: timeoutMs,
  };
}

/** The settings of a call that may run commands: the `/proc` denial the default settings carry, and the bounded allowance. */
export function execSettings(execTools: readonly string[]): object {
  return {
    permissions: {
      allow: [...execTools],
      deny: ["Read(//proc/**)", "Grep(//proc/**)", "Glob(//proc/**)"],
    },
    promptCacheTtl: "5m",
  };
}

const gitOut = (git: GitRunner, repoDir: string, args: string[]) => git(args, { cwd: repoDir, timeoutMs: 60_000 });

export const EXEC_NO_EMAIL =
  "--exec runs code from the reviewed commits, and only your own commits qualify: git config user.email is not set. Set it, or pass --trust-head to run on commits you did not write.";

/**
 * The consent rule (docs/features/local-review.md, Decisions): `--exec` runs only when every commit in `base..head` is authored by
 * the configured `user.email`, or with `--trust-head`. An unset `user.email` never passes, even with
 * no commit to check. A guard against accidents, not a security boundary: author emails can be forged.
 * Throws a `UsageError` that names the first foreign commit.
 */
export function checkExecConsent(repoDir: string, base: string, head: string, trustHead: boolean, git: GitRunner): void {
  if (trustHead) return;
  const configured = gitOut(git, repoDir, ["config", "user.email"]);
  const email = configured.status === 0 ? configured.stdout.trim() : "";
  if (email === "") throw new UsageError(EXEC_NO_EMAIL);
  const log = gitOut(git, repoDir, ["log", "--format=%H %ae", `${base}..${head}`]);
  if (log.status !== 0) {
    throw new UsageError(
      `--exec could not read the commits of ${base}..${head} to check their authors: ${(log.stderr ?? "").trim() || log.error || "git failed"}.`,
    );
  }
  for (const line of log.stdout.split("\n")) {
    const row = line.trim();
    if (row === "") continue;
    const space = row.indexOf(" ");
    const sha = row.slice(0, space);
    const author = row.slice(space + 1).trim();
    if (author.toLowerCase() !== email.toLowerCase()) {
      throw new UsageError(
        `--exec runs code from the reviewed commits, and ${sha.slice(0, 7)} is authored by ${author}, not by your git user.email (${email}). Pass --trust-head to run on commits you did not write.`,
      );
    }
  }
}
