/** Helpers of the `src/local*.test.ts` files: a stub toolchain on PATH, a temporary HOME, and the real CLI as a subprocess. */
import { CLAUDE_PROMPT_SHELL } from "./claude-prompt";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BranchRepo, branchRepo, removeTempRepos } from "./temp-repo";

const temps: string[] = [];
export const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
/** Removes the temporary directories and repositories. Each test file calls it from its own `afterAll`: a serial `bun test` loads this module only once. */
export function removeLocalTemps(): void {
  removeTempRepos();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export const USAGE_LOG_FILES = ["usage.sqlite", "usage.sqlite-wal", "usage.sqlite-shm"];
export const beyondUsageLog = (wachimanHome: string) =>
  existsSync(wachimanHome) ? readdirSync(wachimanHome).filter((name) => !USAGE_LOG_FILES.includes(name)) : [];

export const sha7 = (sha: string) => sha.slice(0, 7);
export const BRANCH_FILES = ["CLAUDE.md", "img.png", "src/a.ts", "src/b.ts", "src/new.ts"];

export const OK_RESULT = JSON.stringify({
  type: "result",
  is_error: false,
  subtype: "success",
  num_turns: 3,
  total_cost_usd: 0.01,
  duration_ms: 10,
  structured_output: {
    files_reviewed: BRANCH_FILES,
    files_skipped: [],
    findings: [{ path: "src/a.ts", line: 2, severity: "fix", topic: "bug", confidence: "high", title: "T", body: "B" }],
    contracts: [],
    thread_replies: [],
    summary: "ok",
  },
});
export const LEAKY_RESULT = JSON.stringify({
  type: "result",
  is_error: false,
  subtype: "success",
  num_turns: 3,
  total_cost_usd: 0.01,
  duration_ms: 10,
  structured_output: {
    files_reviewed: BRANCH_FILES,
    files_skipped: [],
    findings: [
      {
        path: "src/a.ts",
        line: 2,
        severity: "fix",
        topic: "bug",
        confidence: "high",
        title: "LEAK-TITLE-4471",
        body: "LEAK-BODY-4471 const leakedSnippet4471 = 9;",
      },
    ],
    contracts: [],
    thread_replies: [],
    summary: "LEAK-SUMMARY-4471",
  },
});
export const NONE_RESULT = JSON.stringify({
  type: "result",
  is_error: false,
  subtype: "success",
  num_turns: 3,
  total_cost_usd: 0.01,
  duration_ms: 10,
  structured_output: { files_reviewed: BRANCH_FILES, files_skipped: [], findings: [], contracts: [], thread_replies: [], summary: "clean" },
});
export const QUOTA_RESULT = JSON.stringify({
  type: "result",
  is_error: true,
  subtype: "error",
  result: "usage limit reached",
  num_turns: 0,
  total_cost_usd: 0,
  duration_ms: 1,
});

export type Variant = "ok" | "leaky" | "none" | "quota" | "edit" | "garbage" | "interrupt";
export type AuthVariant = "claude.ai" | "api_key" | "signed-out" | "no-directory";

/**
 * A temporary `bin/` with a `gh` that leaves a canary and fails, and a `claude` that records its
 * calls, arguments, environment, prompt and the head it was given, then answers per `variant`.
 * Every path is baked into the script text: the child environment is allowlisted.
 */
export function stubs(variant: Variant, repoDir: string, auth: AuthVariant = "claude.ai") {
  /** `claude auth status`: signed in with claude.ai and reporting the directory it was given, unless told otherwise. */
  const authAnswer =
    auth === "signed-out"
      ? `echo '{"loggedIn":false,"authMethod":"none"}'; exit 1`
      : auth === "no-directory"
        ? `echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0`
        : `printf '{"loggedIn":true,"authMethod":"%s","configDirectory":"%s"}\\n' "${auth}" "$CLAUDE_CONFIG_DIR"; exit 0`;
  const bin = temp("wachiman-bin-");
  const log = join(bin, "log");
  const canary = join(bin, "gh-called");
  writeFileSync(join(bin, "gh"), `#!/bin/sh\necho called >> "${canary}"\nexit 99\n`);
  const answer =
    variant === "quota"
      ? `cat <<'JSON'\n${QUOTA_RESULT}\nJSON`
      : variant === "leaky"
        ? `cat <<'JSON'\n${LEAKY_RESULT}\nJSON`
        : variant === "none"
          ? `cat <<'JSON'\n${NONE_RESULT}\nJSON`
          : variant === "garbage"
            ? "echo 'not json at all'; exit 3"
            : variant === "interrupt"
              ? "kill -INT $PPID; kill -INT $$"
              : `cat <<'JSON'\n${OK_RESULT}\nJSON`;
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh
if [ "$1" = "auth" ]; then
  echo "auth $CLAUDE_CONFIG_DIR" >> "${log}.probes"
  ${authAnswer}
fi
echo "$*" >> "${log}.calls"
if [ "$1" = "--version" ]; then echo "9.9.9 (Claude Code)"; exit 0; fi
env | sort > "${log}.env"
printf '%s\\n' "$@" > "${log}.args"
${CLAUDE_PROMPT_SHELL} > "${log}.prompt"
prev=""; first=""
for a in "$@"; do
  if [ "$prev" = "--add-dir" ]; then echo "$a" >> "${log}.dirs"; [ -z "$first" ] && first="$a"; fi
  prev="$a"
done
${variant === "edit" ? `echo "export const edited = true;" >> "${join(repoDir, "src/a.ts")}"` : ""}
cat "$first/src/a.ts" > "${log}.head-a"
${answer}
`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  chmodSync(join(bin, "claude"), 0o755);
  const read = (suffix: string) => (existsSync(`${log}.${suffix}`) ? readFileSync(`${log}.${suffix}`, "utf8") : undefined);
  return {
    bin,
    canary,
    read,
    /** `claude auth status` probes, with the CLAUDE_CONFIG_DIR each ran under. */
    probes: () => (read("probes") ?? "").split("\n").filter(Boolean),
    /** Review calls only, not the `--version` probe. */
    calls: () => (read("calls") ?? "").split("\n").filter((l) => l !== "" && l !== "--version"),
    env: () =>
      Object.fromEntries(
        (read("env") ?? "")
          .split("\n")
          .filter(Boolean)
          .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
      ),
  };
}

export const cli = join(import.meta.dir, "../../src/cli.ts");

export function runCli(args: string[], env: Record<string, string>) {
  const out = Bun.spawnSync([process.execPath, cli, ...args], { env, stdin: "ignore" });
  return { code: out.exitCode, stdout: out.stdout.toString(), stderr: out.stderr.toString() };
}

/** `wachiman local` on a fresh branch repository, with the stubs first on PATH and a temporary HOME. */
export function local(
  variant: Variant,
  args: string[] = [],
  extraEnv: Record<string, string> = {},
  repo: BranchRepo = branchRepo(),
  auth: AuthVariant = "claude.ai",
) {
  const s = stubs(variant, repo.dir, auth);
  const home = extraEnv.HOME ?? temp("wachiman-home-");
  // `"<unset>"` removes a variable the helper sets, to test the real default.
  const env: Record<string, string> = {
    PATH: `${s.bin}:${process.env.PATH ?? ""}`,
    HOME: home,
    USER: "dev",
    WACHIMAN_VERIFY: "0",
    WACHIMAN_EXP_PROMPT: "v1",
    WACHIMAN_CONTEXT_GRAPH: "0",
    WACHIMAN_BUDGET_USD: "3",
    WACHIMAN_BATCH_BUDGET_USD: "0.75",
    ...extraEnv,
  };
  for (const [k, v] of Object.entries(env)) if (v === "<unset>") delete env[k];
  const out = runCli(["local", "--repo-dir", repo.dir, ...args], env);
  return { ...out, ...s, repo, home };
}
