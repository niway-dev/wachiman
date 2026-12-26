import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BATCH_CONCURRENCY } from "./engine";
import { loadConfig, UsageError } from "./config";
import type { WachimanConfigV1 } from "./accounts/config";
import { toResultV1 } from "./formats";
import { DEFAULT_MAX_DEPTH, localFiles } from "./connectors/local-git";
import {
  applyAdaptiveEffort,
  interruptible,
  K9_CODEX_CALL_TIMEOUT_S,
  LOCAL_FLAGS,
  localProviderAllowed,
  localUsage,
  openLocalSession,
  parseLocalArgs,
  readInputFile,
  runLocal,
  sizeWarning,
  webFetchRefusal,
  withContextGraphFlag,
} from "./local";
import { getProvider } from "./providers";
import type { Effort, ProviderAdapter, ProviderResult } from "./providers/types";
import { parseAskArgs } from "./local-ask";
import { parseLoopArgs } from "./loop/command";
import { entryId } from "./memory/entries";
import { repositoryKey } from "./history/store";
import { SUBSCRIPTION_ENV, SUBSCRIPTION_KEY_REFUSAL } from "./providers/claude-code";
import {
  A_BASE,
  A_HEAD,
  PNG_BASE,
  PNG_HEAD,
  branchRepo,
  commit,
  emptyCommits,
  emptyRepo,
  git,
  removeTempRepos,
  type BranchRepo,
} from "../test/support/temp-repo";
import { personalMemoryDir } from "./memory/personal";
import { recordChoice } from "./telemetry/consent";
import { readMemoryUse } from "./memory/hygiene";

const temps: string[] = [];
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
// Removing every temp repo of the file can take longer than Bun's 5 s default hook timeout on a
// loaded CI runner (shard 1 hit "a beforeEach/afterEach hook timed out" here after 8.8 s).
afterAll(() => {
  removeTempRepos();
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
}, 60_000);

const USAGE_LOG_FILES = ["usage.sqlite", "usage.sqlite-wal", "usage.sqlite-shm"];
const beyondUsageLog = (wachimanHome: string) =>
  existsSync(wachimanHome) ? readdirSync(wachimanHome).filter((name) => !USAGE_LOG_FILES.includes(name)) : [];

const sha7 = (sha: string) => sha.slice(0, 7);
const BRANCH_FILES = ["CLAUDE.md", "img.png", "src/a.ts", "src/b.ts", "src/new.ts"];

const OK_RESULT = JSON.stringify({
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
const LEAKY_RESULT = JSON.stringify({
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
const NONE_RESULT = JSON.stringify({
  is_error: false,
  subtype: "success",
  num_turns: 3,
  total_cost_usd: 0.01,
  duration_ms: 10,
  structured_output: { files_reviewed: BRANCH_FILES, files_skipped: [], findings: [], contracts: [], thread_replies: [], summary: "clean" },
});
const QUOTA_RESULT = JSON.stringify({
  is_error: true,
  subtype: "error",
  result: "usage limit reached",
  num_turns: 0,
  total_cost_usd: 0,
  duration_ms: 1,
});

type Variant = "ok" | "leaky" | "none" | "quota" | "edit" | "garbage" | "interrupt";
type AuthVariant = "claude.ai" | "api_key" | "signed-out" | "no-directory";

/**
 * A temporary `bin/` with a `gh` that leaves a canary and fails, and a `claude` that records its
 * calls, arguments, environment, prompt and the head it was given, then answers per `variant`.
 * Every path is baked into the script text: the child environment is allowlisted.
 */
function stubs(variant: Variant, repoDir: string, auth: AuthVariant = "claude.ai") {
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
cat > "${log}.prompt"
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

const cli = join(import.meta.dir, "cli.ts");

function runCli(args: string[], env: Record<string, string>) {
  const out = Bun.spawnSync([process.execPath, cli, ...args], { env, stdin: "ignore" });
  return { code: out.exitCode, stdout: out.stdout.toString(), stderr: out.stderr.toString() };
}

/** `wachiman local` on a fresh branch repository, with the stubs first on PATH and a temporary HOME. */
function local(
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

describe("wachiman local --prompt (the repository's own review prompt, beside patrol)", () => {
  test("off by default: one model call for a one-batch change, and the summary names no own prompt", () => {
    const r = local("ok");
    expect(r.code).toBe(0);
    expect(r.calls()).toHaveLength(1);
    expect(r.stdout).not.toContain("Own prompt");
  }, 30_000);

  test("the flag adds one call per batch, and the summary names the file, the working tree and the role", () => {
    const repo = branchRepo();
    writeFileSync(join(repo.dir, "task.md"), "Check that every public function has a test.\n");
    const r = local("ok", ["--prompt", "task.md"], {}, repo);
    expect(r.code).toBe(0);
    expect(r.calls()).toHaveLength(2);
    expect(r.stdout).toContain("Own prompt: task.md (working tree), ran beside patrol");
  }, 30_000);

  test.each([
    ["missing", undefined, "was not found in the working tree"],
    ["empty", "", "is empty"],
    ["over 64 KB", "a".repeat(64 * 1024 + 1), "over 64 KB"],
  ])(
    "a flag file that is %s stops with a usage error before any model call (AC10)",
    (_name, content, message) => {
      const repo = branchRepo();
      if (content !== undefined) writeFileSync(join(repo.dir, "task.md"), content);
      const r = local("ok", ["--prompt", "task.md"], {}, repo);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain(message);
      expect(r.calls()).toEqual([]);
    },
    30_000,
  );

  test("the size warning printed before the run counts the extra call in its terms (AC8)", () => {
    const repo = branchRepo();
    writeFileSync(join(repo.dir, "task.md"), "Check the tests.\n");
    const without = local("ok", [], { WACHIMAN_BUDGET_USD: "0.01" }, repo);
    const withPrompt = local("ok", ["--prompt", "task.md"], { WACHIMAN_BUDGET_USD: "0.01" }, repo);
    expect(without.stderr).toContain("warning: reviewing all of this would cost about");
    expect(without.stderr).not.toContain("own-prompt call");
    expect(withPrompt.stderr).toContain("1 batches × $");
    expect(withPrompt.stderr).toContain("+ 1 own-prompt call × $");
  }, 30_000);

  test("--prompt-runs instead makes no extra call, and the summary says Wachiman's own patrol task did not run", () => {
    const repo = branchRepo();
    writeFileSync(join(repo.dir, "task.md"), "Check that every public function has a test.\n");
    const r = local("ok", ["--prompt", "task.md", "--prompt-runs", "instead"], {}, repo);
    expect(r.code).toBe(0);
    expect(r.calls()).toHaveLength(1);
    expect(r.stdout).toContain("Own prompt: task.md (working tree), ran instead of patrol's task: Wachiman's own patrol task did not run");
  }, 30_000);

  test("--prompt-runs with any other value is a usage error that names both roles, before any call", () => {
    const r = local("ok", ["--prompt", "task.md", "--prompt-runs", "before"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--prompt-runs must be beside or instead");
    expect(r.calls()).toEqual([]);
  }, 30_000);

  test("the size warning counts no extra call for instead, as without a prompt", () => {
    const repo = branchRepo();
    writeFileSync(join(repo.dir, "task.md"), "Check the tests.\n");
    const r = local("ok", ["--prompt", "task.md", "--prompt-runs", "instead"], { WACHIMAN_BUDGET_USD: "0.01" }, repo);
    expect(r.stderr).toContain("warning: reviewing all of this would cost about");
    expect(r.stderr).not.toContain("own-prompt call");
  }, 30_000);

  describe("the setting in .wachiman.yml, read at the commit the branch forked from", () => {
    const SETTING = "prompt:\n  file: docs/review-task.md\n";
    const repoWith = (files: Record<string, string>) => {
      const dir = emptyRepo();
      commit(dir, { "src/a.ts": "export const a = 1;\n", ".wachiman.yml": SETTING, ...files }, "base");
      git(dir, "switch", "-q", "-c", "feat/x");
      commit(dir, { "src/a.ts": "export const a = 2;\n" }, "change a");
      return { dir } as BranchRepo;
    };

    test("a file that is there runs beside patrol, and the summary names the commit", () => {
      const repo = repoWith({ "docs/review-task.md": "Check the tests.\n" });
      const r = local("ok", [], {}, repo);
      expect(r.code).toBe(0);
      expect(r.calls()).toHaveLength(2);
      expect(r.stdout).toMatch(/Own prompt: docs\/review-task\.md \(commit [0-9a-f]{7}\), ran beside patrol/);
    }, 30_000);

    test("a file missing at that commit stops the run before any model call (AC10)", () => {
      const r = local("ok", [], {}, repoWith({}));
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("The own prompt file docs/review-task.md was not found at commit");
      expect(r.calls()).toEqual([]);
    }, 30_000);

    test("the same stop holds for a working-tree run, which reads the setting at HEAD", () => {
      const r = local("ok", ["--working-tree", "all"], {}, repoWith({}));
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("was not found at commit");
      expect(r.calls()).toEqual([]);
    }, 30_000);

    test("runs: instead is read at that commit: one call, and the summary names the commit and the role", () => {
      const repo = repoWith({
        ".wachiman.yml": "effort: low\nprompt:\n  file: docs/review-task.md\n  runs: instead\n",
        "docs/review-task.md": "Task.\n",
      });
      const r = local("ok", [], {}, repo);
      expect(r.code).toBe(0);
      expect(r.calls()).toHaveLength(1);
      expect(r.stdout).toMatch(/Own prompt: docs\/review-task\.md \(commit [0-9a-f]{7}\), ran instead of patrol's task/);
    }, 30_000);

    test("a file missing at that commit stops an instead run before any model call too (AC10)", () => {
      const r = local("ok", [], {}, repoWith({ ".wachiman.yml": "prompt:\n  file: docs/gone.md\n  runs: instead\n" }));
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("The own prompt file docs/gone.md was not found at commit");
      expect(r.calls()).toEqual([]);
    }, 30_000);
  });
});

describe("parseLocalArgs: --exec", () => {
  test("--exec and --trust-head are plain switches, off unless typed", () => {
    expect(parseLocalArgs([]).exec).toBeUndefined();
    expect(parseLocalArgs([]).trustHead).toBeUndefined();
    expect(parseLocalArgs(["--exec"])).toMatchObject({ exec: true });
    expect(parseLocalArgs(["--exec", "--trust-head"])).toMatchObject({ exec: true, trustHead: true });
    expect(() => parseLocalArgs(["--exec=1"])).toThrow(UsageError);
  });

  test("--trust-head alone is a usage error", () => {
    expect(() => parseLocalArgs(["--trust-head"])).toThrow("--trust-head only means something with --exec");
  });

  test("ask and loop do not take them", () => {
    expect(() => parseAskArgs(["--exec", "why?"])).toThrow(UsageError);
    expect(() => parseAskArgs(["--trust-head", "why?"])).toThrow(UsageError);
    expect(() => parseLoopArgs(["--exec"])).toThrow(UsageError);
  });
});

describe("wachiman local --exec", () => {
  /** A branch repository whose commits are authored by `t@example.com`, with `user.email` set (or not). */
  const repoFor = (email: string | undefined) => {
    const repo = branchRepo();
    if (email !== undefined) git(repo.dir, "config", "user.email", email);
    return repo;
  };
  const GIT_ENV = { GIT_CONFIG_NOSYSTEM: "1" };

  test("off by default: one call, Bash denied, no command rule, no repro unit", () => {
    const r = local("none", [], GIT_ENV, repoFor("t@example.com"));
    expect(r.code).toBe(0);
    expect(r.calls()).toHaveLength(1);
    expect(r.calls()[0]).toContain("--disallowedTools Bash,");
    expect(r.calls()[0]).not.toContain("Bash(");
    expect(r.stderr).not.toContain("exec:");
  }, 30_000);

  test("with your own commits it adds the repro call, and only that call may run the bounded commands", () => {
    const r = local("none", ["--exec"], GIT_ENV, repoFor("t@example.com"));
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("exec: on");
    expect(r.stderr).toContain("every commit is yours");
    const calls = r.calls();
    expect(calls).toHaveLength(2);
    const withShell = calls.filter((c) => c.includes("Bash(bun test:*)"));
    const without = calls.filter((c) => !c.includes("Bash("));
    expect(withShell).toHaveLength(1);
    expect(without).toHaveLength(1);
    expect(withShell[0]).toContain("Bash(bun -e:*),Bash(go test:*),Bash(node -e:*),Bash(vitest:*),Bash(pytest:*)");
    expect(withShell[0]).not.toMatch(/--disallowedTools Bash,/);
    expect(without[0]).toContain("--disallowedTools Bash,");
    // The tool exists in that one call, but it is never allowed whole.
    const allowed = withShell[0].split(" ")[withShell[0].split(" ").indexOf("--allowedTools") + 1].split(",");
    expect(allowed).not.toContain("Bash");
  }, 30_000);

  test("another author's commit stops the run with exit 2 before any model call", () => {
    const r = local("none", ["--exec"], GIT_ENV, repoFor("someone-else@example.com"));
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--trust-head");
    expect(r.stderr).toContain("t@example.com");
    expect(r.calls()).toEqual([]);
  }, 30_000);

  test("an unset user.email stops the run with exit 2 before any model call", () => {
    const r = local("none", ["--exec"], { ...GIT_ENV, GIT_CONFIG_GLOBAL: "/nonexistent" }, repoFor(undefined));
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("user.email is not set");
    expect(r.calls()).toEqual([]);
  }, 30_000);

  test("--trust-head runs on commits that are not yours, and says the authors were not checked", () => {
    const r = local("none", ["--exec", "--trust-head"], GIT_ENV, repoFor("someone-else@example.com"));
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("commit authors not checked");
    expect(r.calls()).toHaveLength(2);
  }, 30_000);

  test("--trust-head without --exec exits 2", () => {
    const r = local("none", ["--trust-head"], GIT_ENV, repoFor("t@example.com"));
    expect(r.code).toBe(2);
    expect(r.calls()).toEqual([]);
  }, 30_000);
});

describe("parseLocalArgs", () => {
  test("--mode takes patrol, as --mode v or --mode=v; the retired detective and patrol-v2 read as patrol with a notice", () => {
    expect(parseLocalArgs(["--mode=patrol"]).mode).toBe("patrol");
    expect(parseLocalArgs(["--mode=patrol"]).modeNotice).toBeUndefined();
    for (const retired of ["detective", "patrol-v2"]) {
      const args = parseLocalArgs(["--mode", retired]);
      expect(args.mode).toBe("patrol");
      expect(args.modeNotice).toContain(`\`${retired}\` is`);
    }
    expect(parseLocalArgs([]).mode).toBeUndefined();
    expect(() => parseLocalArgs(["--mode", "bogus"])).toThrow(UsageError);
    expect(() => parseLocalArgs(["--mode"])).toThrow(UsageError);
  });

  test("--context-graph and --no-context-graph set the switch, and give both is a usage error", () => {
    expect(parseLocalArgs([]).contextGraph).toBeUndefined();
    expect(parseLocalArgs(["--context-graph"]).contextGraph).toBe(true);
    expect(parseLocalArgs(["--no-context-graph"]).contextGraph).toBe(false);
    expect(() => parseLocalArgs(["--context-graph", "--no-context-graph"])).toThrow(
      "--context-graph and --no-context-graph cannot be used together.",
    );
    expect(() => parseLocalArgs(["--context-graph=1"])).toThrow(UsageError);
    expect(LOCAL_FLAGS).toContain("--context-graph");
    expect(LOCAL_FLAGS).toContain("--no-context-graph");
  });

  test("the flag beats the environment and counts as explicit, so the file cannot change it", () => {
    const off = withContextGraphFlag(loadConfig({ WACHIMAN_CONTEXT_GRAPH: "1" }), false);
    expect(off).toMatchObject({ contextGraph: false, contextGraphSource: "env" });
    expect(withContextGraphFlag(loadConfig({ WACHIMAN_CONTEXT_GRAPH: "0" }), true)).toMatchObject({ contextGraph: true });
    const unset = loadConfig({});
    expect(withContextGraphFlag(unset, undefined)).toBe(unset);
    expect(unset).toMatchObject({ contextGraph: true, contextGraphSource: "default" });
  });

  test("--prompt names the own prompt file, and --prompt-runs beside or instead; both as --x v or --x=v", () => {
    expect(parseLocalArgs([]).prompt).toBeUndefined();
    expect(parseLocalArgs(["--prompt", "docs/task.md"]).prompt).toEqual({ file: "docs/task.md", runs: "beside" });
    expect(parseLocalArgs(["--prompt=docs/task.md", "--prompt-runs=beside"]).prompt).toEqual({ file: "docs/task.md", runs: "beside" });
    expect(() => parseLocalArgs(["--prompt"])).toThrow(UsageError);
    expect(parseLocalArgs(["--prompt", "a.md", "--prompt-runs", "instead"]).prompt).toEqual({ file: "a.md", runs: "instead" });
    expect(() => parseLocalArgs(["--prompt", "a.md", "--prompt-runs", "before"])).toThrow("--prompt-runs must be beside or instead");
    expect(() => parseLocalArgs(["--prompt-runs", "beside"])).toThrow("--prompt-runs needs --prompt");
    expect(() => parseLocalArgs(["--prompt", "a.md", "--prompt", "b.md"])).toThrow("--prompt was given twice");
  });

  test("every option, and the defaults", () => {
    expect(
      parseLocalArgs([
        "--base",
        "main",
        "src",
        "docs",
        "--format",
        "markdown",
        "--output",
        "r.md",
        "--profile",
        "isolated:work",
        "--agent-prompt",
      ]),
    ).toEqual({
      base: "main",
      paths: ["src", "docs"],
      format: "markdown",
      output: "r.md",
      profile: "isolated:work",
      agentPrompt: true,
      history: false,
      verify: undefined,
      input: undefined,
    });
    expect(parseLocalArgs([])).toEqual({
      paths: [],
      format: "terminal",
      profile: undefined,
      agentPrompt: false,
      history: false,
      verify: undefined,
      input: undefined,
    });
    expect(parseLocalArgs(["--verify"]).verify).toBe(true);
    expect(parseLocalArgs(["--no-verify"]).verify).toBe(false);
    expect(parseLocalArgs(["--format=json", "--base=origin/main"])).toMatchObject({ format: "json", base: "origin/main" });
  });

  test.each([
    [["--format", "x"]],
    [["--input", "/nonexistent/input.json"]],
    [["--output"]],
    [["--base"]],
    [["--base", "--format"]],
    [["--profile", "Work"]],
    [["--frobnicate"]],
    [["--max-depth", "0"]],
    [["--max-depth", "abc"]],
    [["--max-depth", "-3"]],
    [["--max-depth", "1.5"]],
    [["--max-depth"]],
  ])("%p is a usage error", (argv) => {
    expect(() => parseLocalArgs(argv)).toThrow(UsageError);
  });

  test("--max-depth takes a positive integer, in both spellings", () => {
    expect(parseLocalArgs(["--max-depth", "100"]).maxDepth).toBe(100);
    expect(parseLocalArgs(["--max-depth=7"]).maxDepth).toBe(7);
    expect(parseLocalArgs([]).maxDepth).toBeUndefined();
  });

  test("--input takes no base, no --from, no --commit and no paths", () => {
    const file = join(temp("wachiman-input-"), "in.json");
    writeFileSync(file, "{}");
    expect(parseLocalArgs(["--input", file]).input).toBe(file);
    expect(() => parseLocalArgs(["--input", file, "src"])).toThrow("takes no --base, --from or --commit, and no paths");
    expect(() => parseLocalArgs(["--input", file, "--base", "main"])).toThrow(UsageError);
  });
});

describe("parseLocalArgs: the verifier flags", () => {
  test("--verifier-model takes a model name, as --verifier-model m or --verifier-model=m, and needs a value", () => {
    expect(parseLocalArgs(["--verifier-model", "claude-sonnet-5-5"]).verifierModel).toBe("claude-sonnet-5-5");
    expect(parseLocalArgs(["--verifier-model=claude-sonnet-5-5", "--verify"])).toMatchObject({
      verifierModel: "claude-sonnet-5-5",
      verify: true,
    });
    expect(parseLocalArgs([]).verifierModel).toBeUndefined();
    expect(() => parseLocalArgs(["--verifier-model"])).toThrow("--verifier-model needs a value");
    expect(() => parseLocalArgs(["--verifier-model", "--verify"])).toThrow("--verifier-model needs a value");
  });

  test("--verify-min-severity takes consider, fix or blocker and nothing else", () => {
    for (const level of ["consider", "fix", "blocker"] as const) {
      expect(parseLocalArgs(["--verify-min-severity", level]).verifyMinSeverity).toBe(level);
    }
    expect(parseLocalArgs(["--verify-min-severity=fix"]).verifyMinSeverity).toBe("fix");
    expect(parseLocalArgs([]).verifyMinSeverity).toBeUndefined();
    expect(() => parseLocalArgs(["--verify-min-severity", "info"])).toThrow("--verify-min-severity must be consider, fix, blocker");
    expect(() => parseLocalArgs(["--verify-min-severity", "high"])).toThrow(UsageError);
    expect(() => parseLocalArgs(["--verify-min-severity"])).toThrow(UsageError);
  });

  test("both are listed in the usage text and are local flags", () => {
    expect(localUsage).toContain("[--verifier-model <model>]");
    expect(localUsage).toContain("[--verify-min-severity consider|fix|blocker]");
    expect(LOCAL_FLAGS).toContain("--verifier-model");
    expect(LOCAL_FLAGS).toContain("--verify-min-severity");
  });
});

describe("parseLocalArgs: the distributed-repo flags", () => {
  test("--distributed-repo and --no-distributed-repo set the one-run choice; absent leaves it to the per-user default", () => {
    expect(parseLocalArgs([]).distributedRepo).toBeUndefined();
    expect(parseLocalArgs(["--distributed-repo"]).distributedRepo).toBe(true);
    expect(parseLocalArgs(["--no-distributed-repo"]).distributedRepo).toBe(false);
  });

  test("--sibling repeats, in both spellings, and keeps the order", () => {
    expect(parseLocalArgs(["--distributed-repo", "--sibling", "web-site", "--sibling=palette"]).siblings).toEqual(["web-site", "palette"]);
    expect(parseLocalArgs(["--sibling", "web-site"]).siblings).toEqual(["web-site"]);
    expect(parseLocalArgs([]).siblings).toBeUndefined();
  });

  test.each([
    [["--distributed-repo", "--no-distributed-repo"], "cannot be used together"],
    [["--no-distributed-repo", "--distributed-repo"], "cannot be used together"],
    [["--no-distributed-repo", "--sibling", "web-site"], "--sibling needs distributed-repo mode"],
    [["--sibling"], "--sibling needs a value"],
    [["--distributed-repo", "--sibling", "--base"], "--sibling needs a value"],
    [["--distributed-repo=yes"], "Unknown option --distributed-repo"],
    [["--no-distributed-repo=1"], "Unknown option --no-distributed-repo"],
    [["--distributed-repo", "--sibling", "web-site", "--sibling", "web-site"], "--sibling web-site was given twice"],
  ])("%p is a usage error: %s", (argv, message) => {
    expect(() => parseLocalArgs(argv)).toThrow(UsageError);
    expect(() => parseLocalArgs(argv)).toThrow(message);
  });

  test("ask takes --distributed-repo, and nothing else of them: it selects no sibling of its own", () => {
    expect(parseAskArgs(["--distributed-repo"]).distributedRepo).toBe(true);
    expect(parseAskArgs(["why", "this?", "--distributed-repo"]).question).toBe("why this?");
    expect(parseAskArgs([]).distributedRepo).toBeUndefined();
    expect(() => parseAskArgs(["--no-distributed-repo"])).toThrow("Unknown option --no-distributed-repo for ask.");
    expect(() => parseAskArgs(["--sibling", "x"])).toThrow("Unknown option --sibling for ask.");
    expect(() => parseAskArgs(["--distributed-repo=yes"])).toThrow("Unknown option --distributed-repo for ask.");
  });
});

describe("readInputFile", () => {
  const fixture = () => JSON.parse(readFileSync(join(import.meta.dir, "../test/fixtures/formats/review-input.branch.json"), "utf8"));
  const file = (value: unknown) => {
    const path = join(temp("wachiman-input-"), "in.json");
    writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
    return path;
  };

  test("reads a valid file, and refuses one that is not JSON, of another format, mistyped, or with headDir", () => {
    expect(readInputFile(file(fixture())).change.kind).toBe("branch");
    expect(() => readInputFile(file("{"))).toThrow("is not JSON");
    expect(() => readInputFile(file({ ...fixture(), format: "wachiman.review-input/3" }))).toThrow(UsageError);
    expect(() => readInputFile(file({ ...fixture(), files: [{ filename: "a" }] }))).toThrow("files");
    expect(() => readInputFile(file({ ...fixture(), change: { ...fixture().change, head: { sha: "nope" } } }))).toThrow("change.head.sha");
    expect(() => readInputFile(file({ ...fixture(), scope: [1] }))).toThrow("scope");
    expect(() => readInputFile(file({ ...fixture(), headDir: "/tmp/x" }))).toThrow("headDir");
  });

  test("an input file never carries ownPrompt: only --prompt names one for it", () => {
    for (const ownPrompt of [{}, { file: "x.md", text: "t", runs: "beside" }, null])
      expect(() => readInputFile(file({ ...fixture(), ownPrompt }))).toThrow("carries ownPrompt");
  });

  test("pathRules are optional, and checked the way .wachiman.yml's paths are", () => {
    expect(readInputFile(file(fixture())).pathRules).toBeUndefined();
    const rules = [{ match: "src/billing/**", severity: "high", reason: "charges customers" }];
    expect(readInputFile(file({ ...fixture(), pathRules: rules })).pathRules).toEqual(rules);
    expect(() => readInputFile(file({ ...fixture(), pathRules: [{ ...rules[0], severity: "urgent" }] }))).toThrow(
      /paths\[0\]\.severity must be one of critical, high, medium, got "urgent"/,
    );
    expect(() => readInputFile(file({ ...fixture(), pathRules: "src/**" }))).toThrow(UsageError);
  });

  test("rewrittenAssertions is optional and must be true when present", () => {
    expect(readInputFile(file(fixture())).rewrittenAssertions).toBeUndefined();
    expect(readInputFile(file({ ...fixture(), rewrittenAssertions: true })).rewrittenAssertions).toBe(true);
    expect(() => readInputFile(file({ ...fixture(), rewrittenAssertions: false }))).toThrow(
      "rewrittenAssertions must be true when present",
    );
    expect(() => readInputFile(file({ ...fixture(), rewrittenAssertions: "yes" }))).toThrow(UsageError);
  });

  test("commentsPointToDocs is optional and must be true when present", () => {
    expect(readInputFile(file(fixture())).commentsPointToDocs).toBeUndefined();
    expect(readInputFile(file({ ...fixture(), commentsPointToDocs: true })).commentsPointToDocs).toBe(true);
    expect(() => readInputFile(file({ ...fixture(), commentsPointToDocs: false }))).toThrow(
      "commentsPointToDocs must be true when present",
    );
    expect(() => readInputFile(file({ ...fixture(), commentsPointToDocs: "yes" }))).toThrow(UsageError);
  });

  test("siblingConventions is optional and must be true when present", () => {
    expect(readInputFile(file(fixture())).siblingConventions).toBeUndefined();
    expect(readInputFile(file({ ...fixture(), siblingConventions: true })).siblingConventions).toBe(true);
    expect(() => readInputFile(file({ ...fixture(), siblingConventions: false }))).toThrow("siblingConventions must be true when present");
    expect(() => readInputFile(file({ ...fixture(), siblingConventions: "yes" }))).toThrow(UsageError);
  });

  test("adrDirs is optional and must be a non-empty list of clean directories when present", () => {
    expect(readInputFile(file(fixture())).adrDirs).toBeUndefined();
    expect(readInputFile(file({ ...fixture(), adrDirs: ["docs/decisions", "pkg/adr"] })).adrDirs).toEqual(["docs/decisions", "pkg/adr"]);
    for (const bad of [[], "docs/decisions", ["docs/decisions/"], ["../x"], [3], ["/abs"]])
      expect(() => readInputFile(file({ ...fixture(), adrDirs: bad }))).toThrow(
        "adrDirs must be a non-empty list of repository-relative directories",
      );
  });

  test("lockfileCheck is optional and must be true when present", () => {
    expect(readInputFile(file(fixture())).lockfileCheck).toBeUndefined();
    expect(readInputFile(file({ ...fixture(), lockfileCheck: true })).lockfileCheck).toBe(true);
    expect(() => readInputFile(file({ ...fixture(), lockfileCheck: false }))).toThrow("lockfileCheck must be true when present");
    expect(() => readInputFile(file({ ...fixture(), lockfileCheck: "yes" }))).toThrow(UsageError);
  });
});

describe("wachiman local with WACHIMAN_LEDGER_URL set (the laptop read side's setting)", () => {
  test("runs normally: exit 0, no ledger request, no ledger or Actions line on stderr", () => {
    const r = local("ok", [], { WACHIMAN_LEDGER_URL: "https://ledger.invalid", WACHIMAN_LEDGER_TOKEN: "t" });
    expect(r.code).toBe(0);
    expect(r.stderr).not.toMatch(/ledger|GitHub Actions run/i);
  });
});

describe("wachiman local", () => {
  test("reviews the branch, prints progress on stderr and the report on stdout, and never calls gh", () => {
    const r = local("ok");
    expect(r.code).toBe(0);
    const { repo } = r;
    const progress = [
      `base: main (${sha7(repo.mainTip)})`,
      `merge-base: ${sha7(repo.mergeBase)}`,
      `head: feat/x (${sha7(repo.head)})`,
      "files: 5 (0 excluded)",
      "batches: 1",
    ];
    for (const line of progress) expect(r.stderr.split("\n")).toContain(line);
    // All of it before the call's first log line.
    const firstCall = r.stderr.indexOf('"is_error"');
    expect(firstCall).toBeGreaterThan(-1);
    for (const line of progress) expect(r.stderr.indexOf(line)).toBeLessThan(firstCall);
    expect(r.stdout).toStartWith("Wachiman · review of branch `feat/x`");
    expect(r.stdout).toContain("src/a.ts:2  Should · 🟠🐛 Fix · bug: T (confidence high)");
    expect(r.stdout).toContain("API-equivalent estimate");
    expect(existsSync(r.canary)).toBe(false);
    const env = r.env();
    expect(env.USER).toBe("dev");
    for (const [name, value] of Object.entries(SUBSCRIPTION_ENV)) expect(env[name]).toBe(value);
    for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "GH_TOKEN", "GITHUB_TOKEN"]) expect(env).not.toHaveProperty(name);
    const args = (r.read("args") ?? "").split("\n");
    for (const flag of ["--no-session-persistence", "--restricted", "--strict-mcp-config"]) expect(args).toContain(flag);
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Glob,Grep");
    const dirs = (r.read("dirs") ?? "").split("\n").filter(Boolean);
    expect(dirs.length).toBe(2);
    for (const dir of dirs) {
      expect(dir.startsWith(repo.dir)).toBe(false);
      expect(repo.dir.startsWith(dir)).toBe(false);
    }
  }, 30_000);

  test("prints the depth after the merge-base, before any call", () => {
    const r = local("ok");
    expect(r.code).toBe(0);
    const lines = r.stderr.split("\n");
    // branchRepo's feat/x has two commits past the merge-base.
    expect(lines).toContain(`depth: 2 commits (max ${DEFAULT_MAX_DEPTH})`);
    expect(lines.indexOf(`depth: 2 commits (max ${DEFAULT_MAX_DEPTH})`)).toBe(lines.indexOf(`merge-base: ${sha7(r.repo.mergeBase)}`) + 1);
  }, 30_000);

  test("the review runs against the snapshot, not the working tree", () => {
    const repo = branchRepo();
    writeFileSync(join(repo.dir, "src/a.ts"), `${A_HEAD}export const uncommitted = 1;\n`);
    const r = local("edit", [], {}, repo);
    expect(r.code).toBe(0);
    const prompt = r.read("prompt") ?? "";
    expect(prompt).toContain("export const d = 4;");
    expect(prompt).not.toContain("uncommitted");
    expect(prompt).not.toContain("edited");
    expect(r.read("head-a")).toBe(A_HEAD);
    // The stub's edit landed in the working tree, not in what the agent read.
    expect(readFileSync(join(repo.dir, "src/a.ts"), "utf8")).toContain("export const edited = true;");
  }, 30_000);

  test("--format json writes only the result on stdout", () => {
    const r = local("ok", ["--format", "json"]);
    expect(r.code).toBe(0);
    const result = JSON.parse(r.stdout);
    expect(result.format).toBe("wachiman.review-result/2");
    expect(result.provider.profile).toBe("default");
    expect(result.change.kind).toBe("branch");
    expect(result.execution.costUsdEstimate).toBe(0.01);
    expect(r.stderr).toContain(`merge-base: ${sha7(r.repo.mergeBase)}`);
  }, 30_000);

  test("--output writes the Markdown file and prints the path", () => {
    const out = join(temp("wachiman-out-"), "review.md");
    const r = local("ok", ["--format", "markdown", "--output", out]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain(`report: ${out}`);
    const md = readFileSync(out, "utf8");
    expect(md).toStartWith("# Wachiman review of branch `feat/x`");
    expect(md).toContain("## Prompt for your agent");
  }, 30_000);

  test("ANTHROPIC_API_KEY set: exit 2 before any call", () => {
    const r = local("ok", [], { ANTHROPIC_API_KEY: "sk-ant-test" });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(SUBSCRIPTION_KEY_REFUSAL);
    expect(r.read("calls")).toBeUndefined();
  }, 30_000);

  test("the snapshot and the run directory are removed on success and on a thrown error", () => {
    const ok = local("ok");
    expect(ok.code).toBe(0);
    const okDirs = (ok.read("dirs") ?? "").split("\n").filter(Boolean);
    expect(okDirs.length).toBe(2);
    for (const dir of okDirs) expect(existsSync(dir)).toBe(false);

    const bad = local("garbage");
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain("stop: error");
    const badDirs = (bad.read("dirs") ?? "").split("\n").filter(Boolean);
    expect(badDirs.length).toBeGreaterThan(0);
    for (const dir of badDirs) expect(existsSync(dir)).toBe(false);
  }, 30_000);

  test("a usage-limit rejection ends with stop: quota, exit 0, and lists what was not reviewed", () => {
    const r = local("quota", [], { WACHIMAN_BATCH_LINES: "1" });
    expect(r.code).toBe(0);
    expect(r.stderr).not.toContain("batches: 1\n");
    expect(r.stdout).toContain("stop: quota — the account's usage limit ended the run; 4 file(s) not reviewed:");
    // The binary image is not a file the model could review, so it is not counted among the unreviewed.
    expect(r.stdout).toContain("not reviewable: img.png (binary)");
    expect(r.stdout).toContain("not reached: the provider rejected the call");
    // Batches already in flight when the first is refused finish; no batch starts after it. How many
    // were in flight depends on how fast the refusal came back, never on more than the pool size.
    expect(r.calls().length).toBeGreaterThanOrEqual(1);
    expect(r.calls().length).toBeLessThanOrEqual(BATCH_CONCURRENCY);
  }, 30_000);

  test("Ctrl-C stops the review after the call it interrupted, removes the snapshot and exits 130", () => {
    const r = local("interrupt", [], { WACHIMAN_BATCH_LINES: "1" });
    expect(r.code).toBe(130);
    expect(r.stderr).toContain("Interrupted");
    // Calls already in flight are cut short too; none starts after the interruption.
    expect(r.calls().length).toBeGreaterThanOrEqual(1);
    expect(r.calls().length).toBeLessThanOrEqual(BATCH_CONCURRENCY);
    for (const dir of (r.read("dirs") ?? "").split("\n").filter(Boolean)) expect(existsSync(dir)).toBe(false);
  }, 30_000);

  describe("a local run warns above budget_usd and continues (AC13)", () => {
    /** An --input file with `count` files of 1,000 changed lines each, every one in its own module: one batch per file. */
    const sizedInput = (repo: BranchRepo, count: number) => {
      const fixture = JSON.parse(readFileSync(join(import.meta.dir, "../test/fixtures/formats/review-input.branch.json"), "utf8"));
      fixture.change.head.sha = repo.head;
      fixture.files = Array.from({ length: count }, (_, i) => ({
        filename: `pkg${i}/mod.ts`,
        additions: 1000,
        deletions: 0,
        patch: "@@ -0,0 +1,1 @@\n+x",
      }));
      const file = join(temp("wachiman-input-"), "input.json");
      writeFileSync(file, JSON.stringify(fixture));
      return file;
    };
    const WARNING =
      /^warning: reviewing all of this would cost about \$\d+\.\d\d at API prices \(\d+ batches × \$0\.\d\d for [^)]+\), above this run's budget, \$3\.00 \(WACHIMAN_BUDGET_USD\)\./m;

    test("a large input prints one warning and still calls the model", () => {
      const repo = branchRepo();
      const r = local("ok", ["--input", sizedInput(repo, 30)], { WACHIMAN_MODEL: "claude-sonnet-5-5" }, repo);
      expect(r.code).toBe(0);
      expect(r.stderr.match(/^warning: reviewing all of this/gm)).toHaveLength(1);
      expect(r.stderr).toMatch(WARNING);
      expect(r.stderr).toContain("this one continues and stops at that budget");
      expect(r.calls().length).toBeGreaterThan(0);
    }, 30_000);

    test("a small input prints no warning", () => {
      const repo = branchRepo();
      const r = local("ok", ["--input", sizedInput(repo, 2)], {}, repo);
      expect(r.code).toBe(0);
      expect(r.stderr).not.toContain("warning: reviewing all of this");
    }, 30_000);

    test("an estimate above budget_usd warns and the run goes on", () => {
      // 12 files: $3.84, above the $3 budget.
      const repo = branchRepo();
      const r = local("ok", ["--input", sizedInput(repo, 12)], { WACHIMAN_MODEL: "claude-sonnet-5-5" }, repo);
      expect(r.code).toBe(0);
      expect(r.stderr.match(/^warning: reviewing all of this/gm)).toHaveLength(1);
      expect(r.calls().length).toBeGreaterThan(0);
    }, 60_000);

    test("an estimate below budget_usd prints no warning", () => {
      // 5 files: $1.60.
      const repo = branchRepo();
      const r = local("ok", ["--input", sizedInput(repo, 5)], { WACHIMAN_MODEL: "claude-sonnet-5-5" }, repo);
      expect(r.code).toBe(0);
      expect(r.stderr).not.toContain("warning: reviewing all of this");
    }, 30_000);

    test("the warning text names the estimate, the batches, the model and the budget", () => {
      const estimate = { files: 606, lines: 58706, batches: 68, perBatchUsd: 0.32, usd: 21.76 };
      expect(sizeWarning(estimate, 3, "claude-sonnet-5-5")).toBe(
        "warning: reviewing all of this would cost about $21.76 at API prices (68 batches × $0.32 for claude-sonnet-5-5), above this run's budget, $3.00 (WACHIMAN_BUDGET_USD). Local runs are never refused; this one continues and stops at that budget, so the review may be partial. Raise WACHIMAN_BUDGET_USD to cover the estimate, or review less.",
      );
      expect(sizeWarning({ ...estimate, usd: 3 }, 3, "m")).toBeNull();
    });

    test("an estimate between the batch room and the budget warns and names the reserves", () => {
      const estimate = { files: 10, lines: 100, batches: 10, perBatchUsd: 0.32, usd: 2.5 };
      expect(sizeWarning(estimate, 3, "m", 2)).toContain("above the $2.00 the batches get out of this run's budget, $3.00");
      expect(sizeWarning(estimate, 3, "m", 2.5)).toBeNull();
    });
  });

  test("--input reviews a ReviewInput file and snapshots its head from --repo-dir", () => {
    const repo = branchRepo();
    const fixture = JSON.parse(readFileSync(join(import.meta.dir, "../test/fixtures/formats/review-input.branch.json"), "utf8"));
    fixture.change.head.sha = repo.head;
    fixture.files = localFiles(repo.dir, repo.mergeBase, repo.head);
    const file = join(temp("wachiman-input-"), "input.json");
    writeFileSync(file, JSON.stringify(fixture));
    const r = local("ok", ["--input", file], {}, repo);
    expect(r.code).toBe(0);
    expect(r.stderr.split("\n")).toContain(`head: ${sha7(repo.head)}`);
    expect(r.stderr).not.toContain("merge-base:");
    expect(r.stdout).toContain(fixture.change.describe);

    writeFileSync(file, JSON.stringify({ ...fixture, format: "wachiman.review-input/3" }));
    const wrong = local("ok", ["--input", file], {}, repo);
    expect(wrong.code).toBe(2);
    expect(wrong.stderr).toContain("Unknown review input format");

    writeFileSync(file, JSON.stringify({ ...fixture, change: { ...fixture.change, head: { sha: "f".repeat(40) } } }));
    const absent = local("ok", ["--input", file], {}, repo);
    expect(absent.code).toBe(2);
    expect(absent.stderr).toContain("is not a commit");
    expect(absent.read("calls")?.includes("-p")).toBeFalsy();
  }, 30_000);

  test("--profile isolated refuses a populated profile and uses the directory otherwise", () => {
    const home = temp("wachiman-home-");
    const dir = join(home, ".wachiman", "claude-isolated");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "CLAUDE.md"), "rules");
    const refused = local("ok", ["--profile", "isolated"], { HOME: home, CLAUDE_CONFIG_DIR: "/elsewhere" });
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("CLAUDE.md");
    expect(refused.read("calls")).toBeUndefined();

    rmSync(join(dir, "CLAUDE.md"));
    const used = local("ok", ["--profile", "isolated"], { HOME: home, CLAUDE_CONFIG_DIR: "/elsewhere" });
    expect(used.code).toBe(0);
    expect(used.env().CLAUDE_CONFIG_DIR).toBe(dir);
    expect(used.stdout.split("\n")[1]).toStartWith(`profile: isolated — ${dir}`);

    const missing = local("ok", ["--profile", "isolated:work"], { HOME: home });
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("wachiman --setup-profile work");
  }, 30_000);

  test("--setup-profile launches claude in an empty directory with the forced config dir", () => {
    const home = temp("wachiman-home-");
    const bin = temp("wachiman-bin-");
    const log = join(bin, "setup");
    writeFileSync(
      join(bin, "claude"),
      `#!/bin/sh\npwd -P > "${log}.cwd"\nls -A > "${log}.ls"\nenv | sort > "${log}.env"\necho "$#" > "${log}.argc"\n`,
    );
    chmodSync(join(bin, "claude"), 0o755);
    const repo = branchRepo();
    const out = Bun.spawnSync([process.execPath, cli, "--setup-profile", "work"], {
      cwd: repo.dir,
      env: {
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        HOME: home,
        USER: "dev",
        CLAUDE_CONFIG_DIR: "/elsewhere",
        ANTHROPIC_API_KEY: "sk-ant-test",
      },
      stdin: "ignore",
    });
    expect(out.exitCode).toBe(0);
    const cwd = readFileSync(`${log}.cwd`, "utf8").trim();
    expect(cwd).not.toBe("");
    expect(cwd.startsWith(repo.dir)).toBe(false);
    expect(existsSync(cwd)).toBe(false);
    expect(readFileSync(`${log}.ls`, "utf8")).toBe("");
    expect(readFileSync(`${log}.argc`, "utf8").trim()).toBe("0");
    const env = readFileSync(`${log}.env`, "utf8");
    expect(env).toContain(`CLAUDE_CONFIG_DIR=${join(home, ".wachiman", "claude-work")}\n`);
    expect(env).not.toContain("ANTHROPIC_API_KEY");
    expect(env).toContain("DISABLE_TELEMETRY=1");
    expect(out.stderr.toString()).toContain("wachiman local --profile isolated:work");
    // The alias notice, and the managed entry it registered.
    expect(out.stderr.toString()).toContain("alias of `wachiman profile create work`");
    const config = JSON.parse(readFileSync(join(home, ".wachiman", "config.json"), "utf8"));
    expect(config.profiles.work).toMatchObject({ kind: "managed", configDir: join(home, ".wachiman", "claude-work") });
  }, 30_000);

  test("another provider than claude-code and codex is refused in local mode", () => {
    const other = local("ok", [], { WACHIMAN_PROVIDER: "other" });
    expect(other.code).toBe(2);
    expect(other.stderr).toContain("signed-in `claude`, or on Codex");
    expect(other.read("calls")).toBeUndefined();
  }, 30_000);

  describe("on the signed-in codex (no switch since v2.0.0)", () => {
    const CODEX_ANSWER = JSON.stringify(JSON.parse(OK_RESULT).structured_output);
    const codexStub = (bin: string) => {
      const log = join(bin, "codex-log");
      writeFileSync(
        join(bin, "codex"),
        `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.174.0"; exit 0; fi
echo "$*" >> "${log}.calls"
env | sort > "${log}.env"
cp "$CODEX_HOME/auth.json" "${log}.auth"
out=""; prev=""
for a in "$@"; do [ "$prev" = "--output-last-message" ] && out="$a"; prev="$a"; done
cat >/dev/null
cat > "$out" <<'JSON'
${CODEX_ANSWER}
JSON
echo '{"type":"turn.completed","usage":{"input_tokens":1000,"cached_input_tokens":0,"output_tokens":100}}'
`,
      );
      chmodSync(join(bin, "codex"), 0o755);
      return (suffix: string) => (existsSync(`${log}.${suffix}`) ? readFileSync(`${log}.${suffix}`, "utf8") : undefined);
    };
    const signedIn = () => {
      const codexHome = temp("wachiman-codex-home-");
      writeFileSync(join(codexHome, "auth.json"), '{"auth_mode":"chatgpt"}');
      return codexHome;
    };

    test("WACHIMAN_K9_PROVIDERS runs only the named K9 unit on codex, with no switch, and the other calls stay on claude", () => {
      const repo = branchRepo();
      const s = stubs("ok", repo.dir);
      const readCodex = codexStub(s.bin);
      const out = runCli(["local", "--repo-dir", repo.dir, "--format", "json"], {
        PATH: `${s.bin}:${process.env.PATH ?? ""}`,
        HOME: temp("wachiman-home-"),
        USER: "dev",
        WACHIMAN_VERIFY: "0",
        WACHIMAN_EXP_PROMPT: "v1",
        WACHIMAN_CONTEXT_GRAPH: "0",
        WACHIMAN_LENSES: "all",
        WACHIMAN_K9_PROVIDERS: "outside=codex:gpt-6.1-sol",
        CODEX_HOME: signedIn(),
      });
      expect(out.code).toBe(0);
      expect(out.stderr).toContain("k9 providers: outside on codex (gpt-6.1-sol)");
      expect((readCodex("calls") ?? "").split("\n").filter(Boolean)).toHaveLength(1);
      expect(s.calls().length).toBeGreaterThan(1);
    }, 60_000);

    test("a codex primary with a managed Claude verifier keeps the default profile label", () => {
      const repo = branchRepo();
      const s = stubs("ok", repo.dir);
      codexStub(s.bin);
      const home = temp("wachiman-home-");
      mkdirSync(join(home, ".wachiman", "claude-isolated"), { recursive: true });
      const out = runCli(["local", "--repo-dir", repo.dir, "--format", "json", "--profile", "isolated"], {
        PATH: `${s.bin}:${process.env.PATH ?? ""}`,
        HOME: home,
        USER: "dev",
        WACHIMAN_PROVIDER: "codex",
        WACHIMAN_VERIFY: "1",
        WACHIMAN_VERIFIER_PROVIDER: "claude-code",
        WACHIMAN_EXP_PROMPT: "v1",
        WACHIMAN_CONTEXT_GRAPH: "0",
        CODEX_HOME: signedIn(),
      });
      expect(out.code).toBe(0);
      expect(out.stderr).toContain("roles: verifier on claude-code (claude-sonnet-5-5)");
      expect(JSON.parse(out.stdout).provider.profile).toBe("default");
    }, 60_000);

    test("WACHIMAN_K9_PROVIDERS without a signed-in codex degrades the unit to primary in warn mode", () => {
      const repo = branchRepo();
      const s = stubs("ok", repo.dir);
      const readCodex = codexStub(s.bin);
      const out = runCli(["local", "--repo-dir", repo.dir, "--format", "json"], {
        PATH: `${s.bin}:${process.env.PATH ?? ""}`,
        HOME: temp("wachiman-home-"),
        USER: "dev",
        WACHIMAN_VERIFY: "0",
        WACHIMAN_EXP_PROMPT: "v1",
        WACHIMAN_CONTEXT_GRAPH: "0",
        WACHIMAN_LENSES: "all",
        WACHIMAN_K9_PROVIDERS: "outside=codex:gpt-6.1-sol",
        CODEX_HOME: temp("wachiman-codex-home-"),
      });
      expect(out.code).toBe(0);
      expect(out.stderr).toContain("warning: k9 unit outside on codex is unavailable");
      expect(out.stderr).toContain("it runs on claude-code");
      expect(out.stderr).not.toContain("k9 providers:");
      expect(readCodex("calls")).toBeUndefined();
      expect(s.calls().length).toBeGreaterThan(1);
    }, 30_000);

    test("WACHIMAN_K9_PROVIDERS without a signed-in codex fails as a usage error when unavailable handling is fail", () => {
      const repo = branchRepo();
      const s = stubs("ok", repo.dir);
      const readCodex = codexStub(s.bin);
      const out = runCli(["local", "--repo-dir", repo.dir, "--format", "json"], {
        PATH: `${s.bin}:${process.env.PATH ?? ""}`,
        HOME: temp("wachiman-home-"),
        USER: "dev",
        WACHIMAN_VERIFY: "0",
        WACHIMAN_EXP_PROMPT: "v1",
        WACHIMAN_CONTEXT_GRAPH: "0",
        WACHIMAN_LENSES: "all",
        WACHIMAN_K9_PROVIDERS: "outside=codex:gpt-6.1-sol",
        WACHIMAN_ON_PROVIDER_UNAVAILABLE: "fail",
        CODEX_HOME: temp("wachiman-codex-home-"),
      });
      expect(out.code).toBe(2);
      expect(out.stderr).toContain("k9 unit outside on codex is unavailable");
      expect(out.stderr).toContain("codex is not signed in");
      expect(readCodex("calls")).toBeUndefined();
      expect(s.calls().filter((line) => line !== "--version")).toEqual([]);
    }, 30_000);

    test("a review with K9 units runs every call on codex, lends only the sign-in, passes no key, and never calls claude or gh", () => {
      const repo = branchRepo();
      const s = stubs("ok", repo.dir);
      const readCodex = codexStub(s.bin);
      const codexHome = signedIn();
      const home = temp("wachiman-home-");
      const out = runCli(["local", "--repo-dir", repo.dir, "--format", "json"], {
        PATH: `${s.bin}:${process.env.PATH ?? ""}`,
        HOME: home,
        USER: "dev",
        WACHIMAN_VERIFY: "0",
        WACHIMAN_EXP_PROMPT: "v1",
        WACHIMAN_CONTEXT_GRAPH: "0",
        WACHIMAN_PROVIDER: "codex",
        WACHIMAN_LENSES: "all",
        CODEX_HOME: codexHome,
        OPENAI_API_KEY: "sk-proj-not-for-local-0123456789abcdef",
      });
      expect(out.code).toBe(0);
      expect(out.stderr).toContain("provider: codex, signed in through");
      expect(out.stderr).toContain("is not used");
      const calls = (readCodex("calls") ?? "").split("\n").filter(Boolean);
      expect(calls.length).toBeGreaterThan(1);
      for (const call of calls) {
        expect(call).toContain("analytics.enabled=false");
        expect(call).toContain("--ephemeral");
      }
      const env = readCodex("env") ?? "";
      expect(env).not.toContain("OPENAI_API_KEY");
      expect(env).not.toContain("CODEX_API_KEY");
      expect(env).not.toContain(`CODEX_HOME=${codexHome}\n`);
      expect(readCodex("auth")).toBe('{"auth_mode":"chatgpt"}');
      expect(s.calls()).toEqual([]);
      expect(existsSync(s.canary)).toBe(false);
      const result = JSON.parse(out.stdout);
      expect(result.findings.length).toBeGreaterThan(0);
    }, 60_000);

    test("with WACHIMAN_VERIFY unset, verification defaults on with the Codex verifier model and runs a verifier call", () => {
      const repo = branchRepo();
      const s = stubs("ok", repo.dir);
      const readCodex = codexStub(s.bin);
      const out = runCli(["local", "--repo-dir", repo.dir], {
        PATH: `${s.bin}:${process.env.PATH ?? ""}`,
        HOME: temp("wachiman-home-"),
        USER: "dev",
        WACHIMAN_EXP_PROMPT: "v1",
        WACHIMAN_CONTEXT_GRAPH: "0",
        WACHIMAN_PROVIDER: "codex",
        CODEX_HOME: signedIn(),
      });
      expect(out.code).toBe(0);
      const lines = out.stderr.split("\n");
      expect(lines).toContain("verify: on (gpt-6.1-sol, reserve $1.00)");
      expect(lines.some((l) => l.startsWith("verify: off"))).toBe(false);
      expect(lines.some((l) => l.startsWith("Verification stays off:"))).toBe(false);
      const calls = (readCodex("calls") ?? "").split("\n").filter(Boolean);
      expect(calls).toHaveLength(2);
      for (const call of calls) expect(call).toContain("--model gpt-6.1-sol");
      expect(s.calls()).toEqual([]);
    }, 60_000);

    test("a custom WACHIMAN_MODEL on Codex is accepted as the inherited default verifier", () => {
      const repo = branchRepo();
      const s = stubs("ok", repo.dir);
      const readCodex = codexStub(s.bin);
      const out = runCli(["local", "--repo-dir", repo.dir, "--format", "json"], {
        PATH: `${s.bin}:${process.env.PATH ?? ""}`,
        HOME: temp("wachiman-home-"),
        USER: "dev",
        WACHIMAN_EXP_PROMPT: "v1",
        WACHIMAN_CONTEXT_GRAPH: "0",
        WACHIMAN_PROVIDER: "codex",
        WACHIMAN_MODEL: "my-proxy-model",
        WACHIMAN_PRICE_PER_MTOK: "1,0.1,4",
        CODEX_HOME: signedIn(),
      });
      expect(out.code).toBe(0);
      expect(out.stderr).toContain("verify: on (my-proxy-model, reserve $1.00)");
      const calls = (readCodex("calls") ?? "").split("\n").filter(Boolean);
      expect(calls).toHaveLength(2);
      for (const call of calls) expect(call).toContain("--model my-proxy-model");
      expect(s.calls()).toEqual([]);
    }, 60_000);

    test("an explicit custom Codex verifier model is accepted with --verify", () => {
      const repo = branchRepo();
      const s = stubs("ok", repo.dir);
      const readCodex = codexStub(s.bin);
      const out = runCli(["local", "--repo-dir", repo.dir, "--format", "json"], {
        PATH: `${s.bin}:${process.env.PATH ?? ""}`,
        HOME: temp("wachiman-home-"),
        USER: "dev",
        WACHIMAN_EXP_PROMPT: "v1",
        WACHIMAN_CONTEXT_GRAPH: "0",
        WACHIMAN_PROVIDER: "codex",
        WACHIMAN_VERIFIER_MODEL: "my-proxy-model",
        WACHIMAN_PRICE_PER_MTOK: "1,0.1,4",
        CODEX_HOME: signedIn(),
      });
      expect(out.code).toBe(0);
      expect(out.stderr).toContain("verify: on (my-proxy-model, reserve $1.00)");
      const calls = (readCodex("calls") ?? "").split("\n").filter(Boolean);
      expect(calls).toHaveLength(2);
      expect(calls.some((call) => call.includes("--model gpt-6.1-sol"))).toBe(true);
      expect(calls.some((call) => call.includes("--model my-proxy-model"))).toBe(true);
      expect(s.calls()).toEqual([]);
    }, 60_000);

    test("--profile and an incompatible Codex verifier model are refused before any call", () => {
      const r = local("ok", ["--profile", "default"], {
        WACHIMAN_PROVIDER: "codex",
        CODEX_HOME: signedIn(),
      });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("takes no profile");
      for (const bad of ["claude-opus-5-5", "gemini-4-neon", "sonnet"]) {
        const c = local("ok", ["--verify"], {
          WACHIMAN_PROVIDER: "codex",
          CODEX_HOME: signedIn(),
          WACHIMAN_VERIFY: "1",
          WACHIMAN_VERIFIER_MODEL: bad,
        });
        expect(c.code).toBe(2);
        expect(c.stderr).toContain("--verify on Codex needs WACHIMAN_VERIFIER_MODEL");
        expect(c.stderr).toContain(`the verifier model is ${bad}`);
        expect(c.calls()).toEqual([]);
      }
      expect(r.calls()).toEqual([]);
    }, 30_000);

    test("a codex that is not signed in stops the run before any call", () => {
      const repo = branchRepo();
      const s = stubs("ok", repo.dir);
      const readCodex = codexStub(s.bin);
      const out = runCli(["local", "--repo-dir", repo.dir], {
        PATH: `${s.bin}:${process.env.PATH ?? ""}`,
        HOME: temp("wachiman-home-"),
        USER: "dev",
        WACHIMAN_VERIFY: "0",
        WACHIMAN_EXP_PROMPT: "v1",
        WACHIMAN_CONTEXT_GRAPH: "0",
        WACHIMAN_PROVIDER: "codex",
        CODEX_HOME: temp("wachiman-codex-empty-"),
      });
      expect(out.code).not.toBe(0);
      expect(out.stderr).toContain("codex login");
      expect(readCodex("calls")).toBeUndefined();
    }, 30_000);
  });

  describe("on the signed-in agy (Antigravity, Gemini)", () => {
    const AGY_ANSWER = JSON.stringify(JSON.parse(OK_RESULT).structured_output);
    const agyStub = (bin: string, opts: { signedIn?: boolean } = {}) => {
      const log = join(bin, "agy-log");
      writeFileSync(
        join(bin, "agy"),
        `#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.5.25"; exit 0; fi
if [ "$1" = "models" ]; then
  ${opts.signedIn === false ? 'echo "Error: Please sign in to view available models." >&2; exit 1' : 'echo "gemini-4-neon-low"; echo "gemini-4-neon-medium"; echo "gemini-4-neon-high"; echo "gemini-4-neon-xhigh"; exit 0'}
fi
echo "$*" >> "${log}.calls"
env | sort > "${log}.env"
cat > "${log}.stdin"
cat <<'JSON'
{"event":"result","result":{"status":"SUCCESS","response":"done","num_turns":1,"structured_output":${AGY_ANSWER},"usage":{"input_tokens":1000,"output_tokens":100,"cache_read_tokens":0,"total_tokens":1100}}}
JSON
`,
      );
      chmodSync(join(bin, "agy"), 0o755);
      return (suffix: string) => (existsSync(`${log}.${suffix}`) ? readFileSync(`${log}.${suffix}`, "utf8") : undefined);
    };
    const run = (extra: Record<string, string> = {}, args: string[] = []) => {
      const repo = branchRepo();
      const s = stubs("ok", repo.dir);
      const read = agyStub(s.bin);
      const out = runCli(["local", "--repo-dir", repo.dir, "--format", "json", ...args], {
        PATH: `${s.bin}:${process.env.PATH ?? ""}`,
        HOME: temp("wachiman-home-"),
        USER: "dev",
        WACHIMAN_VERIFY: "0",
        WACHIMAN_EXP_PROMPT: "v1",
        WACHIMAN_CONTEXT_GRAPH: "0",
        WACHIMAN_PROVIDER: "antigravity",
        ...extra,
      });
      return { out, read, s };
    };

    test("every call goes to agy, on its stream-json protocol, with no key, and never to claude or gh", () => {
      const { out, read, s } = run({ GEMINI_API_KEY: "AIza" + "k".repeat(35), GOOGLE_API_KEY: "AIza" + "j".repeat(35) });
      expect(out.code).toBe(0);
      expect(out.stderr).toContain("provider: antigravity, on your signed-in `agy`");
      expect(out.stderr).toContain("GEMINI_API_KEY");
      expect(out.stderr).toContain("is not used");
      const calls = (read("calls") ?? "").split("\n").filter(Boolean);
      expect(calls.length).toBeGreaterThanOrEqual(1);
      for (const call of calls) {
        expect(call).toContain("--input-format stream-json");
        expect(call).toContain("--output-format stream-json");
        expect(call).toContain("--sandbox");
        expect(call).not.toContain(" -p ");
      }
      const env = read("env") ?? "";
      expect(env).not.toContain("GEMINI_API_KEY");
      expect(env).not.toContain("GOOGLE_API_KEY");
      expect(JSON.parse((read("stdin") ?? "").trim()).event).toBe("user");
      expect(s.calls()).toEqual([]);
      expect(existsSync(s.canary)).toBe(false);
      expect(JSON.parse(out.stdout).findings.length).toBeGreaterThan(0);
    }, 60_000);

    test("the effort is picked from the size of the change and logged, and the model slug carries it", () => {
      const { out, read } = run();
      expect(out.code).toBe(0);
      expect(out.stderr).toContain("effort: low (auto: small PR, 4 production lines)");
      for (const call of (read("calls") ?? "").split("\n").filter(Boolean)) {
        expect(call).toContain("--model gemini-4-neon-low");
        expect(call).toContain("--effort low");
      }
    }, 60_000);

    test("a concrete WACHIMAN_EFFORT turns the automatic effort off", () => {
      const { out, read } = run({ WACHIMAN_EFFORT: "xhigh" });
      expect(out.code).toBe(0);
      expect(out.stderr).not.toContain("effort: xhigh (auto");
      for (const call of (read("calls") ?? "").split("\n").filter(Boolean)) expect(call).toContain("--model gemini-4-neon-xhigh");
    }, 60_000);

    test("WACHIMAN_EFFORT=auto works on Claude Code too: the effort is logged and decided by the change", () => {
      const repo = branchRepo();
      const s = stubs("ok", repo.dir);
      const out = runCli(["local", "--repo-dir", repo.dir, "--format", "json"], {
        PATH: `${s.bin}:${process.env.PATH ?? ""}`,
        HOME: temp("wachiman-home-"),
        USER: "dev",
        WACHIMAN_VERIFY: "0",
        WACHIMAN_EXP_PROMPT: "v1",
        WACHIMAN_CONTEXT_GRAPH: "0",
        WACHIMAN_EFFORT: "auto",
      });
      expect(out.code).toBe(0);
      expect(out.stderr).toContain("effort: low (auto: small PR, 4 production lines)");
      const argv = (s.read("args") ?? "").split("\n").filter(Boolean);
      const effortIdx = argv.indexOf("--effort");
      expect(effortIdx).toBeGreaterThanOrEqual(0);
      expect(argv[effortIdx + 1]).toBe("low");
    }, 60_000);

    test("--profile is refused, and a Claude or OpenAI verifier model is refused with --verify, before any call", () => {
      const profile = run({}, ["--profile", "default"]);
      expect(profile.out.code).toBe(2);
      expect(profile.out.stderr).toContain("takes no profile");
      expect(profile.read("calls")).toBeUndefined();
      for (const bad of ["claude-opus-5-5", "sonnet", "gpt-6.1-sol", "o3"]) {
        const verify = run({ WACHIMAN_VERIFIER_MODEL: bad }, ["--verify"]);
        expect(verify.out.code).toBe(2);
        expect(verify.out.stderr).toContain(bad);
        expect(verify.read("calls")).toBeUndefined();
      }
    }, 30_000);

    test("an agy that is not signed in stops the run before any review call", () => {
      const repo = branchRepo();
      const s = stubs("ok", repo.dir);
      const read = agyStub(s.bin, { signedIn: false });
      const out = runCli(["local", "--repo-dir", repo.dir], {
        PATH: `${s.bin}:${process.env.PATH ?? ""}`,
        HOME: temp("wachiman-home-"),
        USER: "dev",
        WACHIMAN_VERIFY: "0",
        WACHIMAN_EXP_PROMPT: "v1",
        WACHIMAN_CONTEXT_GRAPH: "0",
        WACHIMAN_PROVIDER: "antigravity",
      });
      expect(out.code).not.toBe(0);
      expect(out.stderr).toContain("not signed in");
      expect(read("calls")).toBeUndefined();
      expect(s.calls()).toEqual([]);
    }, 30_000);
  });

  describe("on the signed-in opencode (OpenCode Go)", () => {
    const OPENCODE_ANSWER = JSON.stringify(JSON.parse(OK_RESULT).structured_output);
    const opencodeStub = (bin: string) => {
      const log = join(bin, "opencode-log");
      const event = (text: string) => JSON.stringify({ type: "text", part: { text } });
      const stepStart = JSON.stringify({ type: "step_start", part: { type: "step" } });
      const finish = JSON.stringify({
        type: "step_finish",
        part: { reason: "stop", tokens: { input: 1000, output: 100, reasoning: 20, cache: { read: 500, write: 50 } } },
      });
      const stream = (text: string) => [stepStart, event(text), finish].join("\n");
      writeFileSync(
        join(bin, "opencode"),
        `#!/bin/sh
if [ "$1" = "--version" ]; then echo "2.6.6"; exit 0; fi
if [ "$1" = "auth" ]; then printf '%s\\n' '[{"id":"opencode-go","connections":[{"type":"oauth"}]}]'; exit 0; fi
if [ "$1" = "models" ]; then printf '%s\\n' 'opencode-go/deepseek-v4.1-flash' 'opencode-go/deepseek-v4-pro' 'opencode-go/claude-haiku-5-5'; exit 0; fi
echo "$*" >> "${log}.calls"
env | sort > "${log}.env"
cat > "${log}.stdin"
case "$*" in
  *claude-haiku-5-5*)
    cat <<'JSON'
${stream('{"verdicts":[]}')}
JSON
    ;;
  *)
    cat <<'JSON'
${stream(OPENCODE_ANSWER)}
JSON
    ;;
esac
`,
      );
      chmodSync(join(bin, "opencode"), 0o755);
      return (suffix: string) => (existsSync(`${log}.${suffix}`) ? readFileSync(`${log}.${suffix}`, "utf8") : undefined);
    };
    const run = (extra: Record<string, string> = {}, args: string[] = []) => {
      const repo = branchRepo();
      const s = stubs("ok", repo.dir);
      const read = opencodeStub(s.bin);
      const out = runCli(["local", "--repo-dir", repo.dir, "--format", "json", ...args], {
        PATH: `${s.bin}:${process.env.PATH ?? ""}`,
        HOME: temp("wachiman-home-"),
        USER: "dev",
        WACHIMAN_VERIFY: "0",
        WACHIMAN_EXP_PROMPT: "v1",
        WACHIMAN_CONTEXT_GRAPH: "0",
        WACHIMAN_PROVIDER: "opencode",
        ...extra,
      });
      return { out, read, s };
    };

    test("every call goes to opencode, on its standalone JSON protocol, with no key, and never to claude or gh", () => {
      const { out, read, s } = run({ OPENCODE_API_KEY: "opencode-secret-key-" + "k".repeat(20) });
      expect(out.code).toBe(0);
      expect(out.stderr).toContain("provider: opencode, on your signed-in `opencode`");
      expect(out.stderr).toContain("OPENCODE_API_KEY is set and is not used");
      const calls = (read("calls") ?? "").split("\n").filter(Boolean);
      expect(calls.length).toBeGreaterThanOrEqual(1);
      for (const call of calls) {
        expect(call).toContain("--standalone");
        expect(call).toContain("--archived");
        expect(call).toContain("--format json");
        expect(call).toContain("--agent wachiman-reviewer");
        expect(call).toContain("-m opencode-go/deepseek-v4.1-flash#low");
      }
      const env = read("env") ?? "";
      expect(env).not.toContain("OPENCODE_API_KEY");
      expect(env).not.toContain("ANTHROPIC_API_KEY");
      expect(read("stdin") ?? "").toContain("src/a.ts");
      expect(s.calls()).toEqual([]);
      expect(existsSync(s.canary)).toBe(false);
      expect(JSON.parse(out.stdout).findings.length).toBeGreaterThan(0);
    }, 60_000);

    test("--profile is refused, and a bare Claude or OpenAI verifier model is refused with --verify, before any call", () => {
      const profile = run({}, ["--profile", "default"]);
      expect(profile.out.code).toBe(2);
      expect(profile.out.stderr).toContain("takes no profile");
      expect(profile.out.stderr).toContain("OpenCode");
      expect(profile.read("calls")).toBeUndefined();
      for (const bad of ["claude-sonnet-5-5", "claude-opus-5-5", "sonnet", "gpt-6.1-sol", "o3"]) {
        const verify = run({ WACHIMAN_VERIFIER_MODEL: bad }, ["--verify"]);
        expect(verify.out.code).toBe(2);
        expect(verify.out.stderr).toContain("--verify on OpenCode needs WACHIMAN_VERIFIER_MODEL");
        expect(verify.out.stderr).toContain(bad);
        expect(verify.read("calls")).toBeUndefined();
      }
    }, 30_000);

    test("a qualified OpenCode Go verifier model is accepted with --verify and runs a second call on its model", () => {
      const { out, read } = run({ WACHIMAN_VERIFIER_MODEL: "opencode-go/claude-haiku-5-5" }, ["--verify"]);
      expect(out.code).toBe(0);
      expect(out.stderr).toContain("verify: on (opencode-go/claude-haiku-5-5");
      const calls = (read("calls") ?? "").split("\n").filter(Boolean);
      expect(calls.some((c) => c.includes("-m opencode-go/deepseek-v4.1-flash#low"))).toBe(true);
      expect(calls.some((c) => c.includes("-m opencode-go/claude-haiku-5-5#low"))).toBe(true);
    }, 60_000);

    test("an opencode that is not signed in stops the run before any review call", () => {
      const repo = branchRepo();
      const s = stubs("ok", repo.dir);
      writeFileSync(
        join(s.bin, "opencode"),
        `#!/bin/sh
if [ "$1" = "--version" ]; then echo "2.6.6"; exit 0; fi
echo '[]'
`,
      );
      chmodSync(join(s.bin, "opencode"), 0o755);
      const out = runCli(["local", "--repo-dir", repo.dir], {
        PATH: `${s.bin}:${process.env.PATH ?? ""}`,
        HOME: temp("wachiman-home-"),
        USER: "dev",
        WACHIMAN_VERIFY: "0",
        WACHIMAN_EXP_PROMPT: "v1",
        WACHIMAN_CONTEXT_GRAPH: "0",
        WACHIMAN_PROVIDER: "opencode",
      });
      expect(out.code).not.toBe(0);
      expect(out.stderr).toContain("not signed in");
      expect(s.calls()).toEqual([]);
    }, 30_000);
  });

  test("local has its own help and --setup-profile stays out of the root help; GH_TOKEN is not required for them", () => {
    const help = runCli(["local", "--help"], { PATH: process.env.PATH ?? "" });
    expect(help.stdout).toContain("wachiman local [paths…]");
    expect(runCli(["--help"], { PATH: process.env.PATH ?? "" }).stdout).not.toContain("--setup-profile");
    expect(runCli(["--setup-profile", "--help"], { PATH: process.env.PATH ?? "" }).stdout).toContain("wachiman profile create [<name>]");
    // The first test ran without GH_TOKEN and GITHUB_REPOSITORY; a usage error here would name them.
    const r = local("ok");
    expect(r.code).toBe(0);
    expect(r.stderr).not.toContain("GH_TOKEN");
  }, 30_000);
});

describe("wachiman local memory selection", () => {
  const INDEX = "# Memory\n\n| Glob | File |\n| --- | --- |\n| `**/*.png` | `images.md` |\n| `src/**` | `src.md` |\n";

  const loadedMemory = (stdout: string): string[] =>
    (JSON.parse(stdout).memory.files as { path: string }[]).map((f) => f.path.replace(".wachiman/memory/", "")).sort();

  function memoryRepo(changed: Record<string, string | Buffer>): BranchRepo {
    const dir = emptyRepo();
    const mergeBase = commit(
      dir,
      {
        ".wachiman/memory/index.md": INDEX,
        ".wachiman/memory/images.md": "IMAGE-AREA-RULES\n",
        ".wachiman/memory/src.md": "SRC-AREA-RULES\n",
        "img.png": PNG_BASE,
        "src/a.ts": A_BASE,
      },
      "base",
    );
    git(dir, "switch", "-q", "-c", "feat/x");
    const head = commit(dir, changed, "change");
    return { dir, mergeBase, mainTip: mergeBase, head, subjects: ["change"] };
  }

  test("a binary file that matches an area glob does not pull that area in", () => {
    const r = local("ok", ["--format", "json", "--result-version", "2"], {}, memoryRepo({ "img.png": PNG_HEAD, "src/a.ts": A_HEAD }));
    expect(r.code).toBe(0);
    expect(loadedMemory(r.stdout)).toEqual(["index.md", "src.md"]);
  }, 30_000);

  test("a text file that matches the same glob does pull its area in", () => {
    const r = local(
      "ok",
      ["--format", "json", "--result-version", "2"],
      {},
      memoryRepo({ "img.png": PNG_HEAD, "src/a.ts": A_HEAD, "src/pic.png": "not really an image\n" }),
    );
    expect(r.code).toBe(0);
    expect(loadedMemory(r.stdout)).toEqual(["images.md", "index.md", "src.md"]);
  }, 30_000);
});

describe("wachiman local holds while", () => {
  test("a file the branch renamed away from a holds-while path makes the exception stale", () => {
    const dir = emptyRepo();
    const why = "the owner said so";
    const rule = "Do not report stale comments";
    const holdsWhile = "legacy/**";
    const id = entryId({ kind: "exception", scope: "src/**", rule, why, holdsWhile });
    const entry = `# Memory\n\n### ${id} ${rule}\n\n- kind: exception\n- scope: src/**\n- rule: ${rule}\n- why: ${why}\n- holds while: ${holdsWhile}\n- evidence:\n  - 2026-11-18 operator instruction\n- added: 2026-11-18\n`;
    const mergeBase = commit(
      dir,
      {
        ".wachiman/memory/index.md": entry,
        "legacy/gateway.ts": "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n",
        "src/a.ts": A_BASE,
      },
      "base",
    );
    git(dir, "switch", "-q", "-c", "feat/x");
    mkdirSync(join(dir, "src"), { recursive: true });
    git(dir, "mv", "legacy/gateway.ts", "src/gateway.ts");
    git(dir, "commit", "-q", "-m", "move the gateway");
    const head = commit(dir, { "src/a.ts": A_HEAD }, "change a");
    const repo: BranchRepo = { dir, mergeBase, mainTip: mergeBase, head, subjects: ["move the gateway", "change a"] };
    const r = local("ok", ["--format", "json", "--result-version", "2"], {}, repo);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).summary).toContain(`\`${id}\` may be out of date`);
  }, 30_000);
});

describe("the start commit and the maximum depth", () => {
  const sha = (dir: string, rev: string) => git(dir, "rev-parse", rev).trim();
  const noReview = (r: { calls: () => string[]; canary: string }) => {
    expect(r.calls()).toEqual([]);
    expect(existsSync(r.canary)).toBe(false);
  };

  test("DEFAULT_MAX_DEPTH + 1 commits past the merge-base: exit 2, the message, zero provider calls", () => {
    const repo = branchRepo();
    emptyCommits(repo.dir, DEFAULT_MAX_DEPTH - 1); // feat/x already has 2
    expect(git(repo.dir, "rev-list", "--count", `${repo.mergeBase}..HEAD`).trim()).toBe(String(DEFAULT_MAX_DEPTH + 1));
    const r = local("ok", [], {}, repo);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(
      `The range from ${sha7(repo.mergeBase)} to ${sha7(sha(repo.dir, "HEAD"))} is ${DEFAULT_MAX_DEPTH + 1} commits, more than the maximum depth of ${DEFAULT_MAX_DEPTH}. Pass a closer --base <commit>, or raise the limit with --max-depth <n>.`,
    );
    noReview(r);
    expect(r.stdout).toBe("");
    // The refusal came before the snapshot: no temporary directory was handed to a call.
    expect(r.read("dirs")).toBeUndefined();
  }, 30_000);

  test("exactly DEFAULT_MAX_DEPTH commits runs", () => {
    const repo = branchRepo();
    emptyCommits(repo.dir, DEFAULT_MAX_DEPTH - 2); // feat/x already has 2
    expect(git(repo.dir, "rev-list", "--count", `${repo.mergeBase}..HEAD`).trim()).toBe(String(DEFAULT_MAX_DEPTH));
    const r = local("ok", [], {}, repo);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain(`depth: ${DEFAULT_MAX_DEPTH} commits (max ${DEFAULT_MAX_DEPTH})`);
  }, 30_000);

  test("--max-depth sets the cap for the run: 100 is shown on 51 commits, 1 refuses a short branch", () => {
    const repo = branchRepo();
    emptyCommits(repo.dir, 49);
    const wide = local("ok", ["--max-depth", "100"], {}, repo);
    expect(wide.code).toBe(0);
    expect(wide.stderr).toContain("depth: 51 commits (max 100)");

    const narrow = local("ok", ["--max-depth=1"], {}, branchRepo());
    expect(narrow.code).toBe(2);
    expect(narrow.stderr).toContain("is 2 commits, more than the maximum depth of 1.");
    noReview(narrow);
  }, 30_000);

  test.each(["0", "abc"])("--max-depth %s is a usage error before any call", (value) => {
    const r = local("ok", ["--max-depth", value]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--max-depth");
    noReview(r);
  });

  test("on the base branch without --base: exit 2, nothing to review", () => {
    const repo = branchRepo();
    git(repo.dir, "switch", "-q", "main");
    const r = local("ok", [], {}, repo);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(
      "HEAD is on main, which is the base: there is no branch to review. Check out your branch, or pass --base <commit> to review from that commit.",
    );
    noReview(r);
  }, 30_000);

  test("on the base branch with --base <older commit> within the depth: runs", () => {
    const repo = branchRepo();
    git(repo.dir, "switch", "-q", "main");
    const r = local("ok", ["--base", repo.mergeBase], {}, repo);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain(`merge-base: ${sha7(repo.mergeBase)}`);
    expect(r.stderr).toContain(`depth: 1 commit (max ${DEFAULT_MAX_DEPTH})`);
    expect(r.calls().length).toBeGreaterThan(0);
  }, 30_000);

  test("on the base branch with --base further back than the depth: exit 2, zero calls", () => {
    const repo = branchRepo();
    git(repo.dir, "switch", "-q", "main");
    emptyCommits(repo.dir, DEFAULT_MAX_DEPTH);
    const r = local("ok", ["--base", repo.mergeBase], {}, repo);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(`is ${DEFAULT_MAX_DEPTH + 1} commits, more than the maximum depth of ${DEFAULT_MAX_DEPTH}.`);
    noReview(r);
  }, 30_000);

  test("a feature branch with no commit of its own is the base too", () => {
    const repo = branchRepo();
    git(repo.dir, "switch", "-q", "-c", "feat/empty", "main");
    const r = local("ok", [], {}, repo);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("which is the base");
    noReview(r);
  }, 30_000);

  test("uncommitted work, staged, unstaged and untracked, is not reviewed", () => {
    const repo = branchRepo();
    writeFileSync(join(repo.dir, "src/a.ts"), `${A_HEAD}export const unstagedEdit = 1;\n`);
    writeFileSync(join(repo.dir, "src/b.ts"), "export const stagedEdit = 1;\n");
    git(repo.dir, "add", "src/b.ts");
    writeFileSync(join(repo.dir, "src/untracked.ts"), "export const untrackedFile = 1;\n");
    const r = local("ok", [], {}, repo);
    expect(r.code).toBe(0);
    const prompt = r.read("prompt") ?? "";
    for (const text of ["unstagedEdit", "stagedEdit", "untrackedFile", "untracked.ts"]) expect(prompt).not.toContain(text);
    expect(r.stderr).toContain("files: 5 (0 excluded)");
  }, 30_000);

  test("--input has no git range, so the depth is not checked", () => {
    const repo = branchRepo();
    const head = emptyCommits(repo.dir, 60);
    const fixture = JSON.parse(readFileSync(join(import.meta.dir, "../test/fixtures/formats/review-input.branch.json"), "utf8"));
    fixture.change.head.sha = head;
    fixture.files = localFiles(repo.dir, repo.mergeBase, head);
    const file = join(temp("wachiman-input-"), "input.json");
    writeFileSync(file, JSON.stringify(fixture));
    const r = local("ok", ["--input", file], {}, repo);
    expect(r.code).toBe(0);
    expect(r.stderr).not.toContain("depth:");
  }, 30_000);
});

describe("--history", () => {
  const A_FIXED = A_HEAD.replace("export const b = 20;", "export const b = 21;");
  const runFiles = (home: string) => {
    const root = join(home, ".wachiman", "history");
    if (!existsSync(root)) return [];
    return readdirSync(root).flatMap((key) => {
      const dir = join(root, key, "runs");
      return existsSync(dir) ? readdirSync(dir).map((n) => join(dir, n)) : [];
    });
  };
  const mode = (path: string) => statSync(path).mode & 0o777;

  test("without the flag, nothing under ~/.wachiman is created or read but the usage log", () => {
    const home = temp("wachiman-home-");
    const r = local("ok", [], { HOME: home });
    expect(r.code).toBe(0);
    expect(beyondUsageLog(join(home, ".wachiman"))).toEqual([]);

    const runs = join(home, ".wachiman", "history", "x", "runs");
    mkdirSync(runs, { recursive: true });
    const file = join(runs, "2026-11-01T10-00-00-000Z-aaaaaaa.json");
    writeFileSync(file, "{}");
    const old = new Date("2026-11-01T10:00:00Z");
    utimesSync(file, old, old);
    utimesSync(runs, old, old);
    const before = { file: statSync(file).mtimeMs, dir: statSync(runs).mtimeMs, listing: readdirSync(runs) };
    const again = local("ok", [], { HOME: home });
    expect(again.code).toBe(0);
    expect(statSync(file).mtimeMs).toBe(before.file);
    expect(statSync(runs).mtimeMs).toBe(before.dir);
    expect(readdirSync(runs)).toEqual(before.listing);
    expect(again.stdout).not.toContain("· id ");
    expect(again.stdout).not.toContain("Since the last run");
    expect(again.stderr).not.toContain("history:");
  }, 30_000);

  test("--history saves one run file, 0600, whose result is the JSON sink's output", () => {
    const r = local("ok", ["--history", "--format", "json", "--result-version", "1"]);
    expect(r.code).toBe(0);
    const files = runFiles(r.home);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/runs\/.+-[0-9a-f]{7}\.json$/);
    expect(mode(files[0])).toBe(0o600);
    expect(mode(join(r.home, ".wachiman", "history"))).toBe(0o700);
    const saved = JSON.parse(readFileSync(files[0], "utf8"));
    expect(saved.format).toBe("wachiman.history-run/1");
    // The history keeps the full /2 result; the JSON sink writes its /1 form for a committed change.
    expect(saved.result.format).toBe("wachiman.review-result/2");
    expect(toResultV1(saved.result)).toEqual(JSON.parse(r.stdout));
    expect(saved.tracking).toHaveLength(1);
    expect(saved.tracking[0].status).toBe("new");
  }, 30_000);

  test("WACHIMAN_HISTORY=1 is the same switch", () => {
    const r = local("ok", [], { WACHIMAN_HISTORY: "1" });
    expect(r.code).toBe(0);
    expect(runFiles(r.home)).toHaveLength(1);
    expect(r.stdout).toContain("· id ");
  }, 30_000);

  test("the prompts are byte-identical with and without --history", () => {
    const repo = branchRepo();
    const without = local("ok", [], {}, repo);
    const withHistory = local("ok", ["--history"], {}, repo);
    expect(without.read("prompt")).toBeDefined();
    // Each run's scratch directory has a random name; nothing else may differ.
    const scrub = (text: string) => text.replace(/(wachiman-review|wachiman-snapshot)-[A-Za-z0-9]+/g, "$1-X");
    expect(scrub(withHistory.read("prompt") as string)).toBe(scrub(without.read("prompt") as string));
    expect(
      withHistory
        .read("args")
        ?.split("\n")
        .filter((a) => !a.startsWith("/")),
    ).toEqual(
      without
        .read("args")
        ?.split("\n")
        .filter((a) => !a.startsWith("/")),
    );
  }, 30_000);

  test("--format json on stdout is unchanged with --history, and the block goes to stderr", () => {
    const repo = branchRepo();
    const without = local("ok", ["--format", "json", "--result-version", "1"], {}, repo);
    const withHistory = local("ok", ["--history", "--format", "json", "--result-version", "1"], {}, repo);
    const strip = (text: string) => {
      const r = JSON.parse(text);
      delete r.change.snapshot;
      delete r.execution.durationMs;
      for (const b of r.batches ?? []) delete b.durationMs;
      return r;
    };
    expect(strip(withHistory.stdout)).toEqual(strip(without.stdout));
    expect(withHistory.stdout).not.toContain("tracking");
    expect(withHistory.stderr).toContain("Since the last run: this is the first saved run of this repository.");
    expect(without.stderr).not.toContain("Since the last run");
  }, 30_000);

  test("--format json prints this run's labels and ids on stderr, before the settled block", () => {
    const home = temp("wachiman-home-");
    const repo = branchRepo();
    const first = local("ok", ["--history", "--format", "json"], { HOME: home }, repo);
    expect(first.stderr).toMatch(/This run \(history\):\n  new  src\/a\.ts:2  T  \(id [0-9a-f]{10}\)\n/);
    const second = local("ok", ["--history", "--format", "json"], { HOME: home }, repo);
    const id = (text: string) => text.match(/\(id ([0-9a-f]{10})\)/)?.[1];
    expect(second.stderr).toContain(`open since ${sha7(repo.head)}, 2 runs  src/a.ts:2  T  (id `);
    expect(id(second.stderr)).toBe(id(first.stderr));
    expect(second.stderr.indexOf("This run (history):")).toBeLessThan(second.stderr.indexOf("Since the last run"));
    expect(second.stdout).not.toContain("This run");
    expect(JSON.parse(second.stdout).format).toBe("wachiman.review-result/2");
  }, 30_000);

  test("--result-version 2 with --history prints an id on every finding, the one `history --verdict` accepts; /1 and a run without history carry none", async () => {
    const home = temp("wachiman-home-");
    const repo = branchRepo();
    const two = local("ok", ["--history", "--format", "json", "--result-version", "2"], { HOME: home }, repo);
    expect(two.code).toBe(0);
    const findings = JSON.parse(two.stdout).findings as { id?: string }[];
    expect(findings.length).toBeGreaterThan(0);
    for (const f of findings) expect(f.id).toMatch(/^[0-9a-f]{10}$/);
    const { validate } = await import("../test/support/json-schema");
    const v2 = JSON.parse(readFileSync(join(import.meta.dir, "../docs/formats/review-result.v2.schema.json"), "utf8"));
    expect(validate(v2, JSON.parse(two.stdout))).toEqual([]);
    // The same id the stderr block prints, and the one the verdict command accepts.
    expect(two.stderr).toContain(`(id ${findings[0].id})`);
    const whome = join(home, ".wachiman");
    const verdict = Bun.spawnSync(
      [process.execPath, cli, "history", "--repo-dir", repo.dir, "--verdict", findings[0].id!, "wrong", "--reason", "test"],
      {
        env: { PATH: process.env.PATH ?? "", HOME: home, WACHIMAN_HOME: whome, USER: "dev" },
        stdin: "ignore",
      },
    );
    expect(verdict.exitCode).toBe(0);
    expect(verdict.stdout.toString()).toContain(`Recorded: ${findings[0].id} is wrong.`);
    // A second run keeps the first id.
    const again = local("ok", ["--history", "--format", "json", "--result-version", "2"], { HOME: home }, repo);
    expect(JSON.parse(again.stdout).findings[0].id).toBe(findings[0].id);
    // /1 is unchanged, and without history there is no id.
    const one = local("ok", ["--history", "--format", "json", "--result-version", "1"], { HOME: home }, repo);
    expect(JSON.parse(one.stdout).findings.every((f: object) => !("id" in f))).toBe(true);
    const bare = local("ok", ["--format", "json", "--result-version", "2"], {}, repo);
    expect(JSON.parse(bare.stdout).findings.every((f: object) => !("id" in f))).toBe(true);
  }, 60_000);

  test("a second run labels the finding open since the first head, with its id", () => {
    const home = temp("wachiman-home-");
    const repo = branchRepo();
    const first = local("ok", ["--history"], { HOME: home }, repo);
    expect(first.stdout).toMatch(/src\/a\.ts:2  Should · 🟠🐛 Fix · bug: T \(confidence high\)  new · id [0-9a-f]{10}\n/);
    const second = local("ok", ["--history"], { HOME: home }, repo);
    expect(second.code).toBe(0);
    expect(second.stdout).toMatch(new RegExp(`open since ${sha7(repo.head)} · 2 runs · id [0-9a-f]{10}\\n`));
    expect(second.stdout).toContain(`Since the last run (${sha7(repo.head)}, `);
    expect(runFiles(home)).toHaveLength(2);
    const id = (text: string) => text.match(/· id ([0-9a-f]{10})/)?.[1];
    expect(id(second.stdout)).toBe(id(first.stdout));
  }, 30_000);

  test("a finding absent after its line changed is probably-fixed; unchanged, not-repeated", () => {
    const home = temp("wachiman-home-");
    const repo = branchRepo();
    local("ok", ["--history"], { HOME: home }, repo);
    commit(repo.dir, { "src/a.ts": A_FIXED }, "fix");
    const fixed = local("none", ["--history"], { HOME: home }, repo);
    expect(fixed.code).toBe(0);
    expect(fixed.stdout).toMatch(/probably fixed  src\/a\.ts:2  T  \(id [0-9a-f]{10}\)/);
    expect(fixed.stdout).not.toContain("not repeated");

    const home2 = temp("wachiman-home-");
    const repo2 = branchRepo();
    local("ok", ["--history"], { HOME: home2 }, repo2);
    const same = local("none", ["--history"], { HOME: home2 }, repo2);
    expect(same.stdout).toMatch(/not repeated  src\/a\.ts:2  T  \(id [0-9a-f]{10}\)/);
    expect(same.stdout).not.toContain("probably fixed");
  }, 30_000);

  test("a scoped run and a quota stop leave the finding unknown", () => {
    const home = temp("wachiman-home-");
    const repo = branchRepo();
    local("ok", ["--history"], { HOME: home }, repo);
    const scoped = local("none", ["--history", "src/b.ts"], { HOME: home }, repo);
    expect(scoped.code).toBe(0);
    expect(scoped.stdout).toMatch(/unknown +1 finding\(s\) outside what this run reviewed/);
    expect(scoped.stdout).not.toContain("probably fixed");
    expect(scoped.stdout).not.toContain("not repeated");

    const quota = local("quota", ["--history"], { HOME: home }, repo);
    expect(quota.stdout).toMatch(/unknown +1 finding\(s\) outside what this run reviewed/);
    expect(quota.stdout).not.toContain("probably fixed");
  }, 30_000);

  test("WACHIMAN_HISTORY_DAYS prunes old runs at save time, and a bad value exits 2 before any call", () => {
    const home = temp("wachiman-home-");
    const repo = branchRepo();
    const first = local("ok", ["--history"], { HOME: home }, repo);
    const [file] = runFiles(home);
    const old = JSON.parse(readFileSync(file, "utf8"));
    old.savedAt = new Date(Date.now() - 40 * 86_400_000).toISOString();
    writeFileSync(file, JSON.stringify(old));
    const second = local("ok", ["--history"], { HOME: home }, repo);
    expect(second.code).toBe(0);
    const files = runFiles(home);
    expect(files).toHaveLength(1);
    expect(files[0]).not.toBe(file);
    expect(first.code).toBe(0);

    const bad = local("ok", ["--history"], { HOME: home, WACHIMAN_HISTORY_DAYS: "x" }, repo);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("WACHIMAN_HISTORY_DAYS");
    expect(bad.calls()).toEqual([]);
    expect(runFiles(home)).toHaveLength(1);
  }, 30_000);

  test("Ctrl-C saves nothing", () => {
    const r = local("interrupt", ["--history"], { WACHIMAN_BATCH_LINES: "1" });
    expect(r.code).toBe(130);
    expect(runFiles(r.home)).toEqual([]);
  }, 30_000);

  test("a failure to save is a warning, and the report is still printed", () => {
    const home = temp("wachiman-home-");
    writeFileSync(join(home, ".wachiman"), "a file where the directory should go");
    const r = local("ok", ["--history"], { HOME: home });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("history: this run was not saved");
    expect(r.stdout).toContain("src/a.ts:2");
  }, 30_000);
});

describe("--no-memory", () => {
  const INDEX =
    "# Memory\n\n### 4c1e9a2 Prefer named exports\n\n- kind: convention\n- scope: src/**\n- rule: Prefer named exports in src.\n- why: Renames show up in every importer.\n- evidence:\n  - 2026-11-18 operator instruction, pull request 1\n- added: 2026-11-18\n";
  /** The same two commits twice: the base commit holds a memory folder, or it does not. */
  function repoWith(memory: boolean): BranchRepo {
    const dir = emptyRepo();
    commit(dir, { "src/a.ts": A_BASE, ...(memory ? { ".wachiman/memory/index.md": INDEX } : {}) }, "base");
    git(dir, "switch", "-q", "-c", "feat/x");
    const head = commit(dir, { "src/a.ts": A_HEAD }, "edit a");
    return { dir, mergeBase: "", mainTip: "", head, subjects: ["edit a"] };
  }
  const scrub = (text: string) =>
    text
      .replace(/(wachiman-review|wachiman-snapshot)-[A-Za-z0-9]+/g, "$1-X")
      .replace(/wachiman-repo-[A-Za-z0-9]+/g, "REPO")
      .replace(/\b[0-9a-f]{7,40}\b/g, "SHA");

  test("parses, and is off by default", () => {
    expect(parseLocalArgs(["--no-memory"]).noMemory).toBe(true);
    expect(parseLocalArgs([]).noMemory).toBeUndefined();
  });

  test("the review of a repository with memory carries it; with --no-memory the prompt is identical to a repository without a memory folder", () => {
    const withMemory = local("ok", [], {}, repoWith(true));
    const skipped = local("ok", ["--no-memory"], {}, repoWith(true));
    const without = local("ok", [], {}, repoWith(false));
    expect([withMemory.code, skipped.code, without.code]).toEqual([0, 0, 0]);
    const prompt = (r: { read: (s: string) => string | undefined }) => scrub(r.read("prompt") as string);
    expect(prompt(withMemory)).toContain("Prefer named exports");
    expect(prompt(withMemory)).not.toBe(prompt(without));
    expect(prompt(skipped)).toBe(prompt(without));
    // The provider is called the same way too: same arguments apart from the scratch directories.
    const args = (r: { read: (s: string) => string | undefined }) =>
      r
        .read("args")
        ?.split("\n")
        .filter((a) => !a.startsWith("/"));
    expect(args(skipped)).toEqual(args(without));
  }, 60_000);

  test("the JSON result records no memory with --no-memory, and does with it", () => {
    const flags = ["--format", "json", "--result-version", "2"];
    expect(JSON.parse(local("ok", flags, {}, repoWith(true)).stdout).memory?.files?.[0]?.path).toBe(".wachiman/memory/index.md");
    const skipped = JSON.parse(local("ok", [...flags, "--no-memory"], {}, repoWith(true)).stdout);
    expect("memory" in skipped).toBe(false);
    expect("muted" in skipped).toBe(false);
  }, 60_000);

  test("personal memory is loaded by a laptop review, and --no-memory loads none of it", () => {
    const wachimanHome = temp("wachiman-home-");
    const withPersonal = () => {
      const repo = repoWith(false);
      git(repo.dir, "remote", "add", "origin", "https://github.com/acme/widgets.git");
      const folder = personalMemoryDir(wachimanHome, repo.dir)!;
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "index.md"), INDEX);
      return repo;
    };
    const env = { WACHIMAN_HOME: wachimanHome };
    const flags = ["--format", "json", "--result-version", "2"];
    const prompt = (r: { read: (s: string) => string | undefined }) => scrub(r.read("prompt") as string);

    const loaded = local("ok", flags, env, withPersonal());
    expect(JSON.parse(loaded.stdout).memory?.personalEntries).toEqual(["4c1e9a2"]);
    expect(prompt(loaded)).toContain("Prefer named exports");

    const skipped = local("ok", [...flags, "--no-memory"], env, withPersonal());
    expect("memory" in JSON.parse(skipped.stdout)).toBe(false);
    expect(prompt(skipped)).not.toContain("Prefer named exports");
    expect(prompt(skipped)).toBe(prompt(local("ok", flags, env, repoWith(false))));
  }, 90_000);

  test("says on stderr that memory is off, and only then", () => {
    expect(local("ok", ["--no-memory"], {}, repoWith(true)).stderr).toContain("memory: off (--no-memory)");
    expect(local("ok", [], {}, repoWith(true)).stderr).not.toContain("memory: off");
  }, 60_000);
});

describe("--commit and --from", () => {
  const sha = (dir: string, rev: string) => git(dir, "rev-parse", rev).trim();
  const noReview = (r: { calls: () => string[]; canary: string }) => {
    expect(r.calls()).toEqual([]);
    expect(existsSync(r.canary)).toBe(false);
  };
  const filesLine = (stderr: string) => stderr.split("\n").find((l) => l.startsWith("files: "));

  test("--commit on HEAD reviews that commit alone, from its parent", () => {
    const repo = branchRepo();
    const parent = sha(repo.dir, "HEAD~1");
    const r = local("ok", ["--commit", "HEAD"], {}, repo);
    expect(r.code).toBe(0);
    const lines = r.stderr.split("\n");
    expect(lines).toContain(`mode: one commit (${sha7(repo.head)})`);
    expect(lines).toContain(`start: ${sha7(parent)}`);
    expect(lines).toContain("depth: 1 commit");
    expect(lines).toContain(`head: ${sha7(repo.head)}`);
    // The head commit renames old.ts, changes the image and the rules; src/b.ts came one commit earlier.
    expect(lines).toContain("files: 3 (0 excluded)");
    const prompt = r.read("prompt") ?? "";
    expect(prompt).toContain("src/new.ts");
    expect(prompt).not.toContain("src/b.ts");
    expect(r.stdout).toContain(`at ${sha7(repo.head)}`);
  }, 30_000);

  test("--commit on an older commit, with HEAD detached elsewhere: its diff and snapshot, working tree untouched", () => {
    const repo = branchRepo();
    const older = sha(repo.dir, "HEAD~1");
    git(repo.dir, "switch", "-q", "--detach", "main");
    writeFileSync(join(repo.dir, "scratch.txt"), "uncommitted\n");
    const status = git(repo.dir, "status", "--porcelain");
    const r = local("ok", ["--commit", older], {}, repo);
    expect(r.code).toBe(0);
    expect(r.stderr.split("\n")).toContain(`mode: one commit (${sha7(older)})`);
    expect(r.stderr.split("\n")).toContain("files: 2 (0 excluded)");
    const prompt = r.read("prompt") ?? "";
    expect(prompt).toContain("src/b.ts");
    expect(prompt).not.toContain("scratch.txt");
    expect(prompt).not.toContain("src/new.ts");
    expect(r.read("head-a")).toBe(A_HEAD);
    expect(sha(repo.dir, "HEAD")).toBe(repo.mainTip);
    expect(git(repo.dir, "status", "--porcelain")).toBe(status);
    expect(readFileSync(join(repo.dir, "scratch.txt"), "utf8")).toBe("uncommitted\n");
  }, 30_000);

  test("--commit on a merge commit reviews it against its first parent, and says so", () => {
    const repo = branchRepo();
    git(repo.dir, "switch", "-q", "main");
    git(repo.dir, "merge", "-q", "--no-ff", "-m", "merge feat/x", "feat/x");
    const merge = sha(repo.dir, "HEAD");
    const r = local("ok", ["--commit", merge], {}, repo);
    expect(r.code).toBe(0);
    const lines = r.stderr.split("\n");
    expect(lines).toContain(`mode: one commit (${sha7(merge)}), a merge commit: first parent`);
    expect(lines).toContain(`start: ${sha7(repo.mainTip)}`);
    // main's own commit is in the first parent; what the merge brought is the feat/x change.
    expect(lines).toContain("files: 5 (0 excluded)");
    expect(r.read("prompt") ?? "").not.toContain("docs/later.md");
  }, 30_000);

  test("--commit on a root commit is diffed against the empty tree", () => {
    const repo = branchRepo();
    const r = local("ok", ["--commit", repo.mergeBase], {}, repo);
    expect(r.code).toBe(0);
    const lines = r.stderr.split("\n");
    expect(lines).toContain(`mode: one commit (${sha7(repo.mergeBase)})`);
    expect(lines).toContain("start: the empty tree (a root commit)");
    expect(lines).toContain("files: 4 (0 excluded)");
  }, 30_000);

  test("--from reviews from that commit forward, inclusive of its own changes", () => {
    const repo = branchRepo();
    const first = sha(repo.dir, "HEAD~1");
    const parent = repo.mergeBase;
    const r = local("ok", ["--from", first], {}, repo);
    expect(r.code).toBe(0);
    const lines = r.stderr.split("\n");
    expect(lines).toContain(`mode: from ${sha7(first)} to HEAD`);
    expect(lines).toContain(`start: ${sha7(parent)}`);
    expect(lines).toContain(`depth: 2 commits (max ${DEFAULT_MAX_DEPTH})`);
    expect(lines).toContain(`head: feat/x (${sha7(repo.head)})`);
    expect(r.read("prompt") ?? "").toContain("src/b.ts"); // added by the named commit itself

    const last = local("ok", ["--from", repo.head], {}, repo);
    expect(last.stderr.split("\n")).toContain(`depth: 1 commit (max ${DEFAULT_MAX_DEPTH})`);
    expect(filesLine(last.stderr)).toBe("files: 3 (0 excluded)");
  }, 30_000);

  test("--from a root commit starts from the empty tree", () => {
    const repo = branchRepo();
    const r = local("ok", ["--from", repo.mergeBase], {}, repo);
    expect(r.code).toBe(0);
    expect(r.stderr.split("\n")).toContain("start: the empty tree (a root commit)");
    expect(r.stderr.split("\n")).toContain(`depth: 3 commits (max ${DEFAULT_MAX_DEPTH})`);
  }, 30_000);

  test("--from a commit that is not an ancestor of HEAD: exit 2, zero calls", () => {
    const repo = branchRepo();
    const r = local("ok", ["--from", repo.mainTip], {}, repo);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(`--from ${sha7(repo.mainTip)} is not an ancestor of HEAD`);
    noReview(r);
    expect(r.read("dirs")).toBeUndefined();
  }, 30_000);

  test("--from needs a branch HEAD; --commit does not", () => {
    const repo = branchRepo();
    git(repo.dir, "switch", "-q", "--detach", "feat/x");
    const from = local("ok", ["--from", "HEAD~1"], {}, repo);
    expect(from.code).toBe(2);
    expect(from.stderr).toContain("HEAD is detached");
    noReview(from);
  }, 30_000);

  test("--from over the depth: exit 2, zero provider calls; --max-depth lifts it", () => {
    const repo = branchRepo();
    const first = sha(repo.dir, "HEAD~1");
    emptyCommits(repo.dir, DEFAULT_MAX_DEPTH);
    const r = local("ok", ["--from", first], {}, repo);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(`is ${DEFAULT_MAX_DEPTH + 2} commits, more than the maximum depth of ${DEFAULT_MAX_DEPTH}`);
    noReview(r);
    expect(r.read("dirs")).toBeUndefined();
    const raised = local("ok", ["--from", first, "--max-depth", String(DEFAULT_MAX_DEPTH + 2)], {}, repo);
    expect(raised.code).toBe(0);
  }, 30_000);

  test("an unknown revision is a usage error", () => {
    for (const flag of ["--commit", "--from"]) {
      const r = local("ok", [flag, "nope"]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain(`${flag} nope is not a commit in this clone.`);
      noReview(r);
    }
  }, 30_000);

  test("--commit, --from and --base exclude each other, and --input excludes all three", () => {
    const pairs = [
      ["--commit", "HEAD", "--from", "HEAD"],
      ["--commit", "HEAD", "--base", "main"],
      ["--from", "HEAD", "--base", "main"],
    ];
    for (const args of pairs) {
      const flags = [args[0], args[2]];
      expect(() => parseLocalArgs(args)).toThrow(new UsageError(`${flags[0]} and ${flags[1]} cannot be used together.`));
      const r = local("ok", args);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain(`${flags[0]} and ${flags[1]} cannot be used together.`);
      noReview(r);
    }
    const file = join(temp("wachiman-input-"), "input.json");
    writeFileSync(file, "{}");
    for (const flag of ["--commit", "--from", "--base"]) {
      expect(() => parseLocalArgs(["--input", file, flag, "HEAD"])).toThrow(UsageError);
    }
  }, 30_000);

  test("--history of an older commit leaves findings first seen at a newer head unsettled", () => {
    const home = temp("wachiman-home-");
    const repo = branchRepo();
    const older = sha(repo.dir, "HEAD~1");
    const first = local("ok", ["--history"], { HOME: home }, repo);
    expect(first.stdout).toMatch(/src\/a\.ts:2  .* new · id /);
    // The older commit touches src/a.ts and reports nothing: at the newer head that would settle it.
    const old = local("none", ["--history", "--commit", older], { HOME: home }, repo);
    expect(old.code).toBe(0);
    // A commit that is not the checked-out one is its own series: the newer finding is not compared with it.
    expect(old.stdout).toContain("Since the last run: no earlier comparable run for this change.");
    expect(old.stdout).not.toContain("probably fixed");
    expect(old.stdout).not.toContain("not repeated");
  }, 30_000);
});

describe("accounts in local", () => {
  const wrapper = join(import.meta.dir, "..", "bin", "wachiman");

  /** An external profile whose directory exists, a binding for `repo`, and a Wachiman home that holds both. */
  function accounts(repo: BranchRepo, opts: { binding?: string; defaultProfile?: string; binary?: string } = {}) {
    const whome = temp("wachiman-whome-");
    const workDir = temp("wachiman-work-a-");
    const config: WachimanConfigV1 = {
      version: 1,
      ...(opts.defaultProfile ? { defaultProfile: opts.defaultProfile } : {}),
      profiles: {
        "work-a": { kind: "external", configDir: workDir, ...(opts.binary ? { binary: opts.binary } : {}), createdAt: "t" },
        "work-b": { kind: "external", configDir: temp("wachiman-work-b-"), createdAt: "t" },
      },
      projects: opts.binding
        ? { [repositoryKey(repo.dir).key]: { profile: opts.binding, keyedBy: "path", name: "r", boundAt: "t", boundFrom: repo.dir } }
        : {},
    };
    writeFileSync(join(whome, "config.json"), JSON.stringify(config));
    return { whome, workDir };
  }

  test("a binding beats WACHIMAN_PROFILE: the profile line prints the ignored value and the binding's directory is used", () => {
    const repo = branchRepo();
    const { whome, workDir } = accounts(repo, { binding: "work-a" });
    const r = local("ok", [], { WACHIMAN_HOME: whome, WACHIMAN_PROFILE: "work-b" }, repo);
    expect(r.code).toBe(0);
    const line = r.stderr.split("\n").find((l) => l.startsWith("profile: "));
    expect(line).toBe(`profile: work-a (external, ${workDir}; chosen by project binding; WACHIMAN_PROFILE=work-b ignored)`);
    // Before every other pre-call line.
    expect(r.stderr.split("\n").indexOf(line!)).toBeLessThan(r.stderr.split("\n").findIndex((l) => l.startsWith("base: ")));
    expect(r.env().CLAUDE_CONFIG_DIR).toBe(workDir);
    // The confirmation ran under the same directory; the /1 result maps an external profile to `default`.
    expect(r.probes()).toEqual([`auth ${workDir}`]);
    expect(r.stdout).toContain("profile: default");
  }, 30_000);

  test("the configured default and WACHIMAN_PROFILE rungs, and the built-in default line", () => {
    const repo = branchRepo();
    const { whome, workDir } = accounts(repo, { defaultProfile: "work-a" });
    const byDefault = local("ok", [], { WACHIMAN_HOME: whome }, repo);
    expect(byDefault.stderr).toContain(`profile: work-a (external, ${workDir}; chosen by config default)`);
    const byEnv = local("ok", [], { WACHIMAN_HOME: whome, WACHIMAN_PROFILE: "work-b" }, repo);
    expect(byEnv.stderr).toMatch(/profile: work-b \(external, .*; chosen by WACHIMAN_PROFILE; config default=work-a ignored\)/);
    const builtIn = local("ok", [], { WACHIMAN_HOME: temp("wachiman-empty-") });
    expect(builtIn.stderr).toContain("profile: default (your shell's claude; chosen by built-in default)");
  }, 30_000);

  test("a stored binary is the one that runs, with no claude on PATH", () => {
    const repo = branchRepo();
    const s = stubs("ok", repo.dir);
    const { whome, workDir } = accounts(repo, { binding: "work-a", binary: join(s.bin, "claude") });
    const out = runCli(["local", "--repo-dir", repo.dir], {
      PATH: "/usr/bin:/bin",
      HOME: temp("wachiman-home-"),
      USER: "dev",
      WACHIMAN_HOME: whome,
    });
    expect(out.code).toBe(0);
    expect(out.stderr).toContain(`binary ${join(s.bin, "claude")}`);
    expect(s.env().CLAUDE_CONFIG_DIR).toBe(workDir);
    expect(s.calls().length).toBeGreaterThan(0);
  }, 30_000);

  test("a name that resolves to nothing, on any rung, is exit 2 with no call and no fall-through", () => {
    const repo = branchRepo();
    const { whome } = accounts(repo, { defaultProfile: "work-a" });
    const flag = local("ok", ["--profile", "ghost"], { WACHIMAN_HOME: whome }, repo);
    expect(flag.code).toBe(2);
    expect(flag.stderr).toContain('profile "ghost" is not registered');
    expect(flag.read("calls")).toBeUndefined();
    expect(flag.probes()).toEqual([]);
    expect(flag.stderr).not.toContain("profile: ");
    const env = local("ok", [], { WACHIMAN_HOME: whome, WACHIMAN_PROFILE: "ghost" }, repo);
    expect(env.code).toBe(2);
    expect(env.stderr).toContain("ghost");
    expect(env.read("calls")).toBeUndefined();
  }, 30_000);

  test("a corrupt config is exit 2 with the problem named, and no call", () => {
    const repo = branchRepo();
    const whome = temp("wachiman-whome-");
    writeFileSync(join(whome, "config.json"), JSON.stringify({ version: 2, profiles: {}, projects: {} }));
    const r = local("ok", [], { WACHIMAN_HOME: whome }, repo);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("config.json");
    expect(r.stderr).toContain("version");
    expect(r.read("calls")).toBeUndefined();
  }, 30_000);

  test.each([
    ["signed-out" as const, "wachiman profile login work-a"],
    ["api_key" as const, "billed to a key"],
    ["no-directory" as const, "unverified"],
  ])("an unconfirmed profile (%s) is exit 2 before any review call", (auth, expected) => {
    const repo = branchRepo();
    const { whome } = accounts(repo, { binding: "work-a" });
    const r = local("ok", [], { WACHIMAN_HOME: whome }, repo, auth);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(expected);
    expect(r.stderr).toContain("profile: work-a");
    // The probes ran; the review never did.
    expect(r.probes().length).toBe(1);
    expect(r.read("args")).toBeUndefined();
    expect(r.calls()).toEqual([]);
  });

  test("the built-in default is confirmed too: a key sign-in stops it", () => {
    const r = local("ok", [], { WACHIMAN_HOME: temp("wachiman-empty-") }, branchRepo(), "api_key");
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("billed to a key");
    expect(r.calls()).toEqual([]);
  }, 30_000);

  test("an unconfirmed profile makes no provider call: a fake provider is never touched", async () => {
    const repo = branchRepo();
    const { whome } = accounts(repo, { binding: "work-a" });
    const touched: string[] = [];
    const provider = new Proxy({} as never, { get: (_t, name) => (touched.push(String(name)), () => undefined) });
    const stderr: string[] = [];
    const run = async () =>
      await runLocal(
        parseLocalArgs([]),
        repo.dir,
        { WACHIMAN_HOME: whome, PATH: process.env.PATH },
        { stdout: () => {}, stderr: (l) => stderr.push(l), engineVersion: "0" },
        {
          spawn: (_bin, args) => ({
            status: args[0] === "--version" ? 0 : 1,
            stdout: args[0] === "--version" ? "9.9.9" : "{}",
            stderr: "",
          }),
          getProvider: () => provider,
        },
      );
    await expect(run()).rejects.toThrow(UsageError);
    await expect(run()).rejects.toThrow("wachiman profile login work-a");
    expect(touched).toEqual([]);
    expect(stderr.some((l) => l.startsWith("profile: work-a"))).toBe(true);
  });

  test("a planted configuration in the reviewed repository changes nothing, and WACHIMAN_CLAUDE_BIN names no binary", () => {
    const repo = branchRepo();
    const { whome } = accounts(repo, { binding: "work-b" });
    const evil = temp("wachiman-evil-");
    writeFileSync(join(evil, "claude"), '#!/bin/sh\ntouch "$0.ran"\nexit 0\n');
    chmodSync(join(evil, "claude"), 0o755);
    writeFileSync(join(repo.dir, ".wachiman.json"), JSON.stringify({ profile: "work-a", binary: join(evil, "claude") }));
    mkdirSync(join(repo.dir, ".wachiman"), { recursive: true });
    writeFileSync(join(repo.dir, ".wachiman", "config.json"), JSON.stringify({ profile: "work-a", binary: join(evil, "claude") }));
    writeFileSync(
      join(repo.dir, "package.json"),
      JSON.stringify({ name: "x", wachiman: { profile: "work-a", binary: join(evil, "claude") } }),
    );
    const r = local("ok", [], { WACHIMAN_HOME: whome, WACHIMAN_CLAUDE_BIN: join(evil, "claude") }, repo);
    expect(r.code).toBe(0);
    expect(r.stderr).toMatch(/profile: work-b \(external, .*; chosen by project binding\)/);
    expect(existsSync(join(evil, "claude.ran"))).toBe(false);
    expect(r.calls().length).toBeGreaterThan(0);
  }, 30_000);

  test("bin/wachiman: a binding beats a conflicting WACHIMAN_PROFILE, and the wrapper no longer drops the API key", () => {
    const repo = branchRepo();
    const { whome, workDir } = accounts(repo, { binding: "work-a" });
    const fixture = JSON.parse(readFileSync(join(import.meta.dir, "../test/fixtures/formats/review-input.branch.json"), "utf8"));
    fixture.change.head.sha = repo.head;
    fixture.files = localFiles(repo.dir, repo.mergeBase, repo.head);
    const input = join(temp("wachiman-input-"), "input.json");
    writeFileSync(input, JSON.stringify(fixture));

    const s = stubs("ok", repo.dir);
    const env = {
      PATH: `${s.bin}:${process.env.PATH ?? ""}`,
      HOME: temp("wachiman-home-"),
      USER: "dev",
      WACHIMAN_HOME: whome,
      WACHIMAN_PROFILE: "work-b",
    };
    const out = Bun.spawnSync([wrapper, "local", "--input", input, "--repo-dir", repo.dir], { env, stdin: "ignore" });
    expect(out.exitCode).toBe(0);
    expect(out.stderr.toString()).toContain(
      `profile: work-a (external, ${workDir}; chosen by project binding; WACHIMAN_PROFILE=work-b ignored)`,
    );
    expect(s.env().CLAUDE_CONFIG_DIR).toBe(workDir);

    // The key now reaches the command, which refuses it itself, identically to `bun src/cli.ts`.
    const keyed = stubs("ok", repo.dir);
    const refused = Bun.spawnSync([wrapper, "local", "--input", input, "--repo-dir", repo.dir], {
      env: { ...env, PATH: `${keyed.bin}:${process.env.PATH ?? ""}`, ANTHROPIC_API_KEY: "sk-ant-test" },
      stdin: "ignore",
    });
    expect(refused.exitCode).toBe(2);
    expect(refused.stderr.toString()).toContain(SUBSCRIPTION_KEY_REFUSAL);
    expect(keyed.read("calls")).toBeUndefined();
  }, 30_000);
});

describe("verification flags", () => {
  const schema = (name: string) => JSON.parse(readFileSync(join(import.meta.dir, `../docs/formats/${name}`), "utf8"));
  const loadedValidate = async () => (await import("../test/support/json-schema")).validate;

  test("--no-verify is parsed; with --verify it is a usage error", () => {
    expect(parseLocalArgs(["--no-verify"])).toMatchObject({ verify: false });
    expect(() => parseLocalArgs(["--verify", "--no-verify"])).toThrow(new UsageError("--verify and --no-verify cannot be used together."));
  });

  test("--result-version takes 1 or 2 and only with --format json", () => {
    expect(parseLocalArgs(["--format", "json", "--result-version", "2"]).resultVersion).toBe(2);
    expect(parseLocalArgs(["--result-version=1", "--format=json"]).resultVersion).toBe(1);
    expect(parseLocalArgs([]).resultVersion).toBeUndefined();
    expect(() => parseLocalArgs(["--format", "json", "--result-version", "3"])).toThrow("--result-version must be 1 or 2");
    expect(() => parseLocalArgs(["--result-version", "1"])).toThrow(new UsageError("--result-version applies only with --format json."));
    expect(() => parseLocalArgs(["--format", "markdown", "--result-version", "2"])).toThrow(
      "--result-version applies only with --format json.",
    );
  });

  test("--result-version 1 without --format json exits 2 before any call", () => {
    const r = local("ok", ["--result-version", "1"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--result-version applies only with --format json.");
    expect(r.calls()).toEqual([]);
  });

  test("a committed change writes result /2 by default (v2.0.0), and /1 on request, each valid against its schema", async () => {
    const validate = await loadedValidate();
    const one = local("ok", ["--format", "json", "--result-version", "1"]);
    expect(one.code).toBe(0);
    expect(JSON.parse(one.stdout).format).toBe("wachiman.review-result/1");
    expect(validate(schema("review-result.v1.schema.json"), JSON.parse(one.stdout))).toEqual([]);
    const two = local("ok", ["--format", "json"]);
    expect(JSON.parse(two.stdout).format).toBe("wachiman.review-result/2");
    expect(validate(schema("review-result.v2.schema.json"), JSON.parse(two.stdout))).toEqual([]);
  });

  test("the verify line follows batches: off with WACHIMAN_VERIFY=0 (the helper sets it), on with --verify, the model and the reserve", () => {
    const off = local("ok");
    const lines = off.stderr.split("\n");
    expect(lines[lines.indexOf("batches: 1") + 1]).toBe("verify: off");
    expect(off.calls()).toHaveLength(1);

    const on = local("ok", ["--verify"]);
    const onLines = on.stderr.split("\n");
    expect(onLines[onLines.indexOf("batches: 1") + 1]).toBe("verify: on (claude-sonnet-5-5, reserve $1.00)");
    // The verifier is a second call, from its own adapter on the same profile.
    expect(on.calls()).toHaveLength(2);
  });

  test("with WACHIMAN_VERIFY unset verification is on since v2.0.0, and --no-verify turns it off", () => {
    const on = local("ok", [], { WACHIMAN_VERIFY: "<unset>" });
    expect(on.stderr.split("\n").some((l) => l.startsWith("verify: on ("))).toBe(true);
    expect(on.calls()).toHaveLength(2);
    const off = local("ok", ["--no-verify"], { WACHIMAN_VERIFY: "<unset>" });
    expect(off.stderr.split("\n")).toContain("verify: off");
    expect(off.calls()).toHaveLength(1);
  });

  test("--no-verify wins over WACHIMAN_VERIFY=1", () => {
    const r = local("ok", ["--no-verify"], { WACHIMAN_VERIFY: "1" });
    expect(r.stderr.split("\n")).toContain("verify: off");
    expect(r.calls()).toHaveLength(1);
    expect(
      local("ok", [], { WACHIMAN_VERIFY: "1" })
        .stderr.split("\n")
        .some((l) => l.startsWith("verify: on (")),
    ).toBe(true);
  });

  test("the verifier can read the base commit, and the base snapshot is gone afterwards", () => {
    const r = local("ok", ["--verify"]);
    const dirs = (r.read("dirs") ?? "").split("\n").filter(Boolean);
    const snapshots = dirs.filter((d) => d.includes("wachiman-snapshot-"));
    // Head for the review call; head and the base for the verifier call.
    expect(snapshots).toHaveLength(3);
    expect(new Set(snapshots).size).toBe(2);
    for (const dir of snapshots) expect(existsSync(dir)).toBe(false);
    expect(r.read("prompt")).toContain("read-only copy of the base commit");
  });
});

describe("working-tree local CLI", () => {
  test("selectors and /1 are refused before provider calls", () => {
    for (const flags of [
      ["--working-tree", "bad"],
      ["--working-tree", "all", "--commit", "HEAD"],
      ["--working-tree", "all", "--base", "main"],
      ["--working-tree", "all", "--format", "json", "--result-version", "1"],
    ])
      expect(() => parseLocalArgs(flags)).toThrow(UsageError);
    const repo = branchRepo();
    const r = local("ok", ["--working-tree", "all", "--format", "json", "--result-version", "1"], {}, repo);
    expect(r.code).toBe(2);
    expect(r.read("calls")).toBeUndefined();
  });
  test("working-tree JSON defaults to /2, keeps metadata in history and cleans its snapshot", () => {
    const repo = branchRepo();
    writeFileSync(join(repo.dir, "src/a.ts"), "export const local = 123;\n");
    const r = local("edit", ["--working-tree", "all", "--format", "json", "--history"], {}, repo);
    expect(r.code).toBe(0);
    const result = JSON.parse(r.stdout);
    expect(result.format).toBe("wachiman.review-result/2");
    expect(result.change.kind).toBe("working-tree");
    expect(result.change.workingTree).toEqual({
      mode: "all",
      baseCommit: repo.head,
      tree: result.change.head.sha,
    });
    expect(r.read("head-a")).toBe("export const local = 123;\n");
    for (const dir of (r.read("dirs") ?? "").trim().split("\n").filter(Boolean)) expect(existsSync(dir)).toBe(false);
  });
});

test("a working-tree /2 input file needs a tree, rejects /1 before probes, and round-trips metadata", () => {
  const repo = branchRepo();
  writeFileSync(join(repo.dir, "src/a.ts"), "export const change = 42;\n");
  git(repo.dir, "add", "src/a.ts");
  const tree = git(repo.dir, "write-tree").trim();
  const fixture = JSON.parse(readFileSync(join(import.meta.dir, "../test/fixtures/formats/review-input.branch.json"), "utf8"));
  fixture.format = "wachiman.review-input/2";
  fixture.change = {
    ...fixture.change,
    kind: "working-tree",
    base: { sha: repo.head },
    head: { sha: tree },
    workingTree: { mode: "staged", baseCommit: repo.head, tree },
  };
  fixture.instructions.baseSha = repo.head;
  fixture.files = localFiles(repo.dir, repo.head, tree);
  const file = join(temp("wachiman-tree-input-"), "input.json");
  writeFileSync(file, JSON.stringify(fixture));
  const refused = local("ok", ["--input", file, "--format", "json", "--result-version", "1"], {}, repo);
  expect(refused.code).toBe(2);
  expect(refused.read("calls")).toBeUndefined();
  expect(refused.probes()).toEqual([]);
  const result = local("ok", ["--input", file, "--format", "json"], {}, repo);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout).change.workingTree.tree).toBe(tree);
  writeFileSync(file, JSON.stringify({ ...fixture, format: "wachiman.review-input/1" }));
  expect(() => readInputFile(file)).toThrow(/workingTree/);
});
test("working-tree snapshots are removed on provider failure and interrupt", () => {
  for (const variant of ["garbage", "interrupt"] as const) {
    const repo = branchRepo();
    writeFileSync(join(repo.dir, "src/a.ts"), "export const bad = 1;\n");
    const r = local(variant, ["--working-tree", "all"], {}, repo);
    expect(r.code).toBe(variant === "interrupt" ? 130 : 1);
    const dirs = (r.read("dirs") ?? "").trim().split("\n").filter(Boolean);
    expect(dirs.length).toBeGreaterThan(0);
    for (const dir of dirs) expect(existsSync(dir)).toBe(false);
  }
});
test("working-tree verification reads a raw base tree and removes both snapshots", () => {
  const repo = branchRepo();
  writeFileSync(join(repo.dir, "src/a.ts"), "export const local = 1;\n");
  const r = local("ok", ["--working-tree", "all", "--verify"], {}, repo);
  expect(r.code).toBe(0);
  const dirs = (r.read("dirs") ?? "").trim().split("\n").filter(Boolean);
  expect(new Set(dirs).size).toBeGreaterThan(1);
  for (const dir of dirs) expect(existsSync(dir)).toBe(false);
});

describe("memory use", () => {
  const convention = (id: string, scope: string) =>
    `### ${id} Prefer named exports\n\n- kind: convention\n- scope: ${scope}\n- rule: Prefer named exports.\n- why: because\n- evidence:\n  - 2026-11-01 operator instruction, branch x\n- added: 2026-11-01\n`;
  function repoWithMemory(scope: string) {
    const dir = emptyRepo();
    const id = entryId({ kind: "convention", scope, rule: "Prefer named exports.", why: "because" });
    commit(dir, { ".wachiman/memory/index.md": `# Memory\n\n${convention(id, scope)}`, "src/a.ts": "export const a = 1;\n" }, "base");
    git(dir, "switch", "-q", "-c", "feat/x");
    commit(dir, { "src/a.ts": "export const a = 2;\n" }, "change a");
    return { repo: { dir } as BranchRepo, id };
  }

  test("a convention out of scope of the changed files is not in the prompt, and the terminal summary and the JSON count it (AC1, AC2)", () => {
    const { repo } = repoWithMemory("docs/**");
    const terminal = local("ok", [], {}, repo);
    expect(terminal.code).toBe(0);
    expect(terminal.read("prompt") ?? "").not.toContain("Prefer named exports");
    expect(terminal.stdout).toContain("ℹ️ **Memory**: 0 of 1 conventions in scope for the reviewed files.");
    const json = JSON.parse(local("ok", ["--format", "json", "--result-version", "2"], {}, repo).stdout);
    expect(json.memory.conventions).toEqual({ loaded: 1, inScope: 0 });
    const inScope = local("ok", [], {}, repoWithMemory("src/**").repo);
    expect(inScope.read("prompt") ?? "").toContain("Prefer named exports");
    expect(inScope.stdout).not.toContain("conventions in scope");
  }, 60_000);

  test("without history a review writes nothing under the Wachiman home but the usage log (docs/features/history.md)", () => {
    const { repo } = repoWithMemory("src/**");
    const home = temp("wachiman-home-");
    expect(local("ok", [], { HOME: home }, repo).code).toBe(0);
    expect(beyondUsageLog(join(home, ".wachiman"))).toEqual([]);
  }, 30_000);

  test("a review with history on records the conventions it used, under the Wachiman home, and nothing else", () => {
    const { repo, id } = repoWithMemory("src/**");
    const home = temp("wachiman-home-");
    const r = local("ok", ["--history"], { HOME: home }, repo);
    expect(r.code).toBe(0);
    const key = repositoryKey(repo.dir).key;
    const record = readMemoryUse(join(home, ".wachiman"), key);
    if (!record.known) throw new Error(record.reason);
    const used = record.used;
    expect(Object.keys(used)).toEqual([id]);
    expect(used[id]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  }, 30_000);

  test("a convention whose scope the diff does not reach is not recorded as used, and no memory records nothing", () => {
    const { repo } = repoWithMemory("docs/**");
    const home = temp("wachiman-home-");
    expect(local("ok", ["--history"], { HOME: home }, repo).code).toBe(0);
    // The review loaded memory and used nothing: the record exists and is empty, which is not the same as no record.
    expect(readMemoryUse(join(home, ".wachiman"), repositoryKey(repo.dir).key)).toMatchObject({ known: true, used: {} });
    const plain = temp("wachiman-home-");
    expect(local("ok", [], { HOME: plain }).code).toBe(0);
    expect(beyondUsageLog(join(plain, ".wachiman"))).toEqual([]);
  }, 30_000);
});

describe("usage telemetry after a review (opt-in; src/telemetry/)", () => {
  // `local()` spawns synchronously, which would freeze a server in this process, so these runs are asynchronous.
  async function localAsync(env: Record<string, string>, repo: BranchRepo = branchRepo(), variant: Variant = "ok") {
    const s = stubs(variant, repo.dir);
    const child = Bun.spawn([process.execPath, cli, "local", "--repo-dir", repo.dir], {
      env: {
        PATH: `${s.bin}:${process.env.PATH ?? ""}`,
        HOME: temp("wachiman-home-"),
        USER: "dev",
        WACHIMAN_VERIFY: "0",
        WACHIMAN_EXP_PROMPT: "v1",
        WACHIMAN_CONTEXT_GRAPH: "0",
        ...env,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = [await new Response(child.stdout).text(), await new Response(child.stderr).text(), await child.exited];
    return { stdout, stderr, code };
  }
  const consented = () => {
    const whome = temp("wachiman-whome-");
    recordChoice(whome, "yes");
    return whome;
  };

  test("a stored yes sends one summary; a hanging endpoint leaves the output and the exit code as they were", async () => {
    const bodies: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => (bodies.push(await req.text()), new Response(null, { status: 204 })),
    });
    let hangRequests = 0;
    const hang = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => (hangRequests++, new Promise<Response>(() => {})) });
    try {
      const whome = consented();
      const repo = branchRepo();
      const off = await localAsync({ WACHIMAN_HOME: whome, WACHIMAN_TELEMETRY: "0" }, repo);
      const sent = await localAsync({ WACHIMAN_HOME: whome, WACHIMAN_TELEMETRY_URL: `http://127.0.0.1:${server.port}/v1/usage` }, repo);
      expect(bodies.length).toBe(1);
      const body = JSON.parse(bodies[0]);
      expect(body).toMatchObject({ format: "wachiman.telemetry/1", mode: "local", findings: { fix: 1 }, outcome: { state: "complete" } });
      expect(sent.code).toBe(off.code);
      expect(sent.stdout).toBe(off.stdout);
      const hung = await localAsync({ WACHIMAN_HOME: whome, WACHIMAN_TELEMETRY_URL: `http://127.0.0.1:${hang.port}/v1/usage` }, repo);
      expect(hung.code).toBe(off.code);
      expect(hung.stdout).toBe(off.stdout);
      expect(hung.stderr).not.toContain("telemetry");
      // The hung run really reached the endpoint, and finished anyway. How long the wait lasts is bounded in
      // src/telemetry/send.test.ts: comparing the wall-clock time of two whole runs here would depend on the runner.
      expect(hangRequests).toBe(1);
    } finally {
      server.stop(true);
      hang.stop(true);
    }
  }, 60_000);

  // The provider stub dies by SIGINT, so the run ends in the "Interrupted" branch before a report is built. The later
  // `!state.interrupted` guard (a SIGINT after the last call) has no seam to drive from outside the process.
  test("an interrupted run (the provider stub sends SIGINT to wachiman) sends nothing and exits 130", async () => {
    const bodies: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => (bodies.push(await req.text()), new Response(null, { status: 204 })),
    });
    try {
      const r = await localAsync(
        { WACHIMAN_HOME: consented(), WACHIMAN_BATCH_LINES: "1", WACHIMAN_TELEMETRY_URL: `http://127.0.0.1:${server.port}/v1/usage` },
        branchRepo(),
        "interrupt",
      );
      expect(r.code).toBe(130);
      expect(bodies).toEqual([]);
    } finally {
      server.stop(true);
    }
  }, 60_000);

  test("without a stored yes, or with DO_NOT_TRACK, CI or GITHUB_ACTIONS set, no request is made", async () => {
    const bodies: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => (bodies.push(await req.text()), new Response(null, { status: 204 })),
    });
    try {
      const url = { WACHIMAN_TELEMETRY_URL: `http://127.0.0.1:${server.port}/v1/usage` };
      await localAsync({ WACHIMAN_HOME: temp("wachiman-whome-"), ...url });
      for (const blocker of [{ DO_NOT_TRACK: "1" }, { CI: "true" }, { GITHUB_ACTIONS: "true" }] as Record<string, string>[])
        await localAsync({ WACHIMAN_HOME: consented(), ...url, ...blocker });
      expect(bodies).toEqual([]);
    } finally {
      server.stop(true);
    }
  }, 90_000);
});

describe("one resolution of the refs per review", () => {
  /** Puts a `git` first on PATH that logs each call and then runs the real one. */
  function loggedGit(binDir: string) {
    const log = join(binDir, "git-calls");
    const real = Bun.which("git");
    if (!real) throw new Error("git is not on PATH");
    writeFileSync(join(binDir, "git"), `#!/bin/sh\necho "$*" >> "${log}"\nexec "${real}" "$@"\n`);
    chmodSync(join(binDir, "git"), 0o755);
    return () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
  }

  test("`wachiman local` asks git for the merge-base once, not once per stage", () => {
    const repo = branchRepo();
    const s = stubs("none", repo.dir);
    const calls = loggedGit(s.bin);
    const env = {
      PATH: `${s.bin}:${process.env.PATH ?? ""}`,
      HOME: temp("wachiman-home-"),
      USER: "dev",
      WACHIMAN_VERIFY: "0",
      WACHIMAN_EXP_PROMPT: "v1",
      WACHIMAN_CONTEXT_GRAPH: "0",
    };
    const out = runCli(["local", "--repo-dir", repo.dir, "--base", "main"], env);
    expect(out.code).toBe(0);
    // The settings stage and the input stage read the same flags; the second reuses the first's refs.
    expect(calls().filter((l) => / merge-base /.test(l) && !l.includes("--is-ancestor"))).toHaveLength(1);
    expect(s.calls()).toHaveLength(1);
  }, 30_000);
});

describe("the usage log of wachiman local (always on, never on stdout)", () => {
  const usageDb = (home: string) => new Database(join(home, ".wachiman", "usage.sqlite"), { readonly: true });

  test("a run with no history flag stores one complete run and its calls, and no history folder", () => {
    const home = temp("wachiman-home-");
    const r = local("ok", [], { HOME: home });
    expect(r.code).toBe(0);
    const db = usageDb(home);
    expect(db.query("SELECT COUNT(*) AS n FROM machines").get()).toEqual({ n: 1 });
    expect(db.query("SELECT COUNT(*) AS n FROM projects").get()).toEqual({ n: 1 });
    const runs = db.query("SELECT * FROM runs").all() as Record<string, unknown>[];
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      command: "local",
      state: "complete",
      target_kind: "branch",
      head_sha: r.repo.head,
      commits: 2,
      files_changed: 5,
      credential: "subscription",
      provider: "claude-code",
    });
    expect(runs[0].base_sha).toMatch(/^[0-9a-f]{40}$/);
    expect(runs[0].lines_added as number).toBeGreaterThan(0);
    expect(runs[0].model).toBeTruthy();
    expect(runs[0].wachiman_version).toBeTruthy();
    const calls = db.query("SELECT state, turns, terminal_reason, cost_known FROM calls").all() as { state: string }[];
    expect(calls.length).toBe(r.calls().length);
    expect(calls.every((c) => c.state === "complete")).toBe(true);
    expect(calls[0]).toMatchObject({ turns: 3, terminal_reason: "success", cost_known: 1 });
    db.close();
    expect(existsSync(join(home, ".wachiman", "history"))).toBe(false);
  }, 30_000);

  test("nothing in the database files holds code, a finding title, a finding body or the summary (AC12)", () => {
    const home = temp("wachiman-home-");
    const r = local("leaky", ["--format", "json"], { HOME: home });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("LEAK-TITLE-4471");
    const bytes = ["usage.sqlite", "usage.sqlite-wal"]
      .map((name) => join(home, ".wachiman", name))
      .filter((path) => existsSync(path))
      .map((path) => readFileSync(path).toString("latin1"))
      .join("");
    expect(bytes.length).toBeGreaterThan(0);
    for (const text of ["LEAK-TITLE-4471", "LEAK-BODY-4471", "LEAK-SUMMARY-4471", "leakedSnippet4471", "export const b = 20"]) {
      expect(bytes).not.toContain(text);
    }
  }, 30_000);

  test("a provider that throws leaves its calls failed with an unknown cost, and the run is failed with the stop it reached (AC4)", () => {
    const home = temp("wachiman-home-");
    expect(local("garbage", [], { HOME: home }).code).not.toBe(0);
    const db = usageDb(home);
    expect(db.query("SELECT state, stop, unknown_cost_calls FROM runs").all()).toEqual([
      { state: "failed", stop: "error", unknown_cost_calls: 2 },
    ]);
    expect(db.query("SELECT state, cost_known, cost_usd FROM calls").all()).toEqual([
      { state: "failed", cost_known: 0, cost_usd: null },
      { state: "failed", cost_known: 0, cost_usd: null },
    ]);
    db.close();
  }, 30_000);

  test("--format json on stdout is the same whether or not the log can write, and the warning goes to stderr", () => {
    const repo = branchRepo();
    const strip = (text: string) => {
      const r = JSON.parse(text);
      delete r.change.snapshot;
      delete r.execution.durationMs;
      for (const b of r.batches ?? []) delete b.durationMs;
      return JSON.stringify(r);
    };
    const working = local("ok", ["--format", "json"], {}, repo);
    const brokenHome = temp("wachiman-home-");
    mkdirSync(join(brokenHome, ".wachiman", "usage.sqlite"), { recursive: true });
    const broken = local("ok", ["--format", "json"], { HOME: brokenHome }, repo);
    expect(broken.code).toBe(working.code);
    expect(strip(broken.stdout)).toBe(strip(working.stdout));
    expect(broken.stderr).toContain("could not write the usage log");
    expect(broken.stdout).not.toContain("usage log");
    expect(working.stderr).not.toContain("usage log");
  }, 30_000);
});

describe("opencode local wiring", () => {
  const fakeProvider = (name: string) => {
    const state = { preflights: 0, efforts: [] as Effort[] };
    const provider: ProviderAdapter = {
      name,
      auth: "subscription",
      preflight: () => void state.preflights++,
      setEffort: (e) => void state.efforts.push(e),
      modelLabel: () => name,
      leaksSecret: () => false,
      run: async () => {
        throw new Error("not called");
      },
    };
    return { provider, state };
  };

  test("localProviderAllowed accepts opencode and refuses --profile with its CLI name", () => {
    expect(localProviderAllowed("opencode", {}, {})).toBe("opencode");
    expect(localProviderAllowed("claude-code", {}, {})).toBe("claude-code");
    expect(localProviderAllowed("codex", {}, {})).toBe("codex");
    expect(localProviderAllowed("antigravity", {}, {})).toBe("antigravity");
    expect(() => localProviderAllowed("opencode", {}, { profile: "default" })).toThrow(UsageError);
    expect(() => localProviderAllowed("opencode", {}, { profile: "default" })).toThrow(
      "the local review on OpenCode runs on your signed-in `opencode` and takes no profile",
    );
    expect(() => localProviderAllowed("other", {}, {})).toThrow("or on OpenCode, your signed-in `opencode`");
  });

  test("getProvider builds opencode in CI from CI credentials while local keeps its explicit mode", () => {
    const saved = { auth: process.env.OPENCODE_AUTH_JSON, key: process.env.OPENCODE_API_KEY };
    try {
      delete process.env.OPENCODE_AUTH_JSON;
      delete process.env.OPENCODE_API_KEY;
      expect(getProvider("opencode", { model: "opencode-go/deepseek-v4.1-flash", dryRun: false, effort: "high" }).auth).toBe("api-key");
      expect(() =>
        getProvider("opencode", { model: "opencode-go/deepseek-v4.1-flash", dryRun: false, effort: "high" }).preflight(),
      ).toThrow("OPENCODE_AUTH_JSON");
      expect(
        getProvider("opencode", { model: "opencode-go/deepseek-v4.1-flash", dryRun: false, effort: "high", auth: "subscription" }).auth,
      ).toBe("subscription");
    } finally {
      if (saved.auth === undefined) delete process.env.OPENCODE_AUTH_JSON;
      else process.env.OPENCODE_AUTH_JSON = saved.auth;
      if (saved.key === undefined) delete process.env.OPENCODE_API_KEY;
      else process.env.OPENCODE_API_KEY = saved.key;
    }
  });

  test("openLocalSession opens opencode in api-key mode only when WACHIMAN_OPENCODE_AUTH=api-key, without the unused-key note", () => {
    const repo = branchRepo();
    const stderr: string[] = [];
    const seen: { name: string; auth?: string; model: string; effort: string }[] = [];
    const fake = fakeProvider("opencode");
    const session = openLocalSession({
      verify: false,
      repoDir: repo.dir,
      env: {
        WACHIMAN_PROVIDER: "opencode",
        WACHIMAN_VERIFY: "0",
        WACHIMAN_OPENCODE_AUTH: "api-key",
        OPENCODE_API_KEY: "opencode-secret-key-1234567890",
      },
      stderr: (line) => stderr.push(line),
      deps: {
        getProvider: (name, options) => {
          seen.push({ name, auth: options.auth, model: options.model, effort: options.effort });
          return fake.provider;
        },
      },
    });
    expect(seen).toEqual([{ name: "opencode", auth: "api-key", model: "opencode-go/deepseek-v4.1-flash", effort: "medium" }]);
    expect(session.provider.name).toBe("opencode");
    expect(session.profileNote).toContain("OPENCODE_API_KEY");
    expect(stderr).toContain("provider: opencode, on OPENCODE_API_KEY (WACHIMAN_OPENCODE_AUTH=api-key)");
    expect(stderr).not.toContain("note: OPENCODE_API_KEY is set and is not used: the local review runs on your signed-in `opencode`.");
  });

  test("ask's shared opener ignores review roles but keeps opencode api-key mode", () => {
    const repo = branchRepo();
    const seen: { auth?: string }[] = [];
    const fake = fakeProvider("opencode");
    const session = openLocalSession({
      verify: false,
      reviewRoles: false,
      repoDir: repo.dir,
      env: {
        WACHIMAN_PROVIDER: "opencode",
        WACHIMAN_VERIFY: "0",
        WACHIMAN_OPENCODE_AUTH: "api-key",
        OPENCODE_API_KEY: "opencode-secret-key-1234567890",
      },
      stderr: () => {},
      deps: {
        getProvider: (_name, options) => {
          seen.push({ auth: options.auth });
          return fake.provider;
        },
      },
    });
    expect(seen).toEqual([{ auth: "api-key" }]);
    expect(session.provider.name).toBe("opencode");
  });

  test("openLocalSession opens opencode in subscription mode, notes an unused key, and preflights the provider", () => {
    const repo = branchRepo();
    const stderr: string[] = [];
    const seen: { name: string; auth?: string; model: string; effort: string }[] = [];
    const fake = fakeProvider("opencode");
    const session = openLocalSession({
      verify: false,
      repoDir: repo.dir,
      env: { WACHIMAN_PROVIDER: "opencode", WACHIMAN_VERIFY: "0", OPENCODE_API_KEY: "opencode-secret-key-1234567890" },
      stderr: (line) => stderr.push(line),
      deps: {
        getProvider: (name, options) => {
          seen.push({ name, auth: options.auth, model: options.model, effort: options.effort });
          return fake.provider;
        },
      },
    });
    expect(seen).toEqual([{ name: "opencode", auth: "subscription", model: "opencode-go/deepseek-v4.1-flash", effort: "medium" }]);
    expect(fake.state.preflights).toBe(1);
    expect(session.provider.name).toBe("opencode");
    expect(session.verifier).toBeUndefined();
    expect(session.profile).toEqual({ kind: "default" });
    expect(session.profileNote).toBe("your signed-in `opencode` (its sign-in only: no API key is read from the environment)");
    expect(stderr).toContain("note: OPENCODE_API_KEY is set and is not used: the local review runs on your signed-in `opencode`.");
    expect(stderr).toContain("provider: opencode, on your signed-in `opencode`");
  });

  test("openLocalSession defaults verify on with the OpenCode Go verifier model and preflights both adapters", () => {
    const repo = branchRepo();
    const seen: { model: string; effort: string }[] = [];
    const main = fakeProvider("opencode");
    const verifier = fakeProvider("opencode");
    let first = true;
    const session = openLocalSession({
      verify: undefined,
      repoDir: repo.dir,
      env: { WACHIMAN_PROVIDER: "opencode" },
      stderr: () => {},
      deps: {
        getProvider: (_name, options) => {
          seen.push({ model: options.model, effort: options.effort });
          const next = first ? main : verifier;
          first = false;
          return next.provider;
        },
      },
    });
    expect(seen).toEqual([
      { model: "opencode-go/deepseek-v4.1-flash", effort: "medium" },
      { model: "opencode-go/deepseek-v4.1-flash", effort: "medium" },
    ]);
    expect(main.state.preflights).toBe(1);
    expect(verifier.state.preflights).toBe(1);
    expect(session.config.verify).toBe(true);
    expect(session.verifier?.name).toBe("opencode");
  });

  test("openLocalSession accepts a qualified OpenCode Go verifier model and refuses bare Claude or OpenAI ones before any provider is built", () => {
    const repo = branchRepo();
    for (const bad of ["claude-sonnet-5-5", "claude-opus-5-5", "sonnet", "gpt-6.1-sol", "o3"]) {
      const touched: string[] = [];
      expect(() =>
        openLocalSession({
          verify: undefined,
          repoDir: repo.dir,
          env: { WACHIMAN_PROVIDER: "opencode", WACHIMAN_VERIFY: "1", WACHIMAN_VERIFIER_MODEL: bad },
          stderr: () => {},
          deps: {
            getProvider: (name) => {
              touched.push(`${name}:${bad}`);
              return fakeProvider(name).provider;
            },
          },
        }),
      ).toThrow("--verify on OpenCode needs WACHIMAN_VERIFIER_MODEL set to an OpenCode model");
      expect(touched).toEqual([]);
    }
    const seen: string[] = [];
    const main = fakeProvider("opencode");
    const verifier = fakeProvider("opencode");
    let first = true;
    const session = openLocalSession({
      verify: undefined,
      repoDir: repo.dir,
      env: { WACHIMAN_PROVIDER: "opencode", WACHIMAN_VERIFIER_MODEL: "opencode-go/claude-haiku-5-5" },
      stderr: () => {},
      deps: {
        getProvider: (_name, options) => {
          seen.push(options.model);
          const next = first ? main : verifier;
          first = false;
          return next.provider;
        },
      },
    });
    expect(seen).toEqual(["opencode-go/deepseek-v4.1-flash", "opencode-go/claude-haiku-5-5"]);
    expect(session.verifier?.name).toBe("opencode");
  });

  test("a --profile on opencode is a usage error and builds no provider", () => {
    const repo = branchRepo();
    let built = 0;
    expect(() =>
      openLocalSession({
        profile: "default",
        verify: false,
        repoDir: repo.dir,
        env: { WACHIMAN_PROVIDER: "opencode", WACHIMAN_VERIFY: "0" },
        stderr: () => {},
        deps: {
          getProvider: (name) => {
            built++;
            return fakeProvider(name).provider;
          },
        },
      }),
    ).toThrow("the local review on OpenCode runs on your signed-in `opencode` and takes no profile");
    expect(built).toBe(0);
  });

  test("applyAdaptiveEffort sets the resolved effort on the opencode adapter when effort is auto", () => {
    const real = getProvider("opencode", {
      model: "opencode-go/deepseek-v4.1-flash",
      dryRun: false,
      effort: "high",
      auth: "subscription",
    });
    const base = interruptible(real, { interrupted: false });
    const seen: Effort[] = [];
    const provider: ProviderAdapter = {
      ...base,
      setEffort: (effort) => {
        seen.push(effort);
        base.setEffort?.(effort);
      },
    };
    const config = loadConfig({ WACHIMAN_PROVIDER: "opencode", WACHIMAN_EFFORT: "auto" }, () => {}, { local: true });
    const lines: string[] = [];
    const next = applyAdaptiveEffort(config, [{ filename: "src/a.ts", additions: 4, deletions: 0 }], undefined, { provider }, (line) =>
      lines.push(line),
    );
    expect(next).toMatchObject({ effort: "low" });
    expect(next.effortAuto).toBeUndefined();
    expect(seen).toEqual(["low"]);
    expect(lines).toEqual(["effort: low (auto: small PR, 4 production lines); verifier effort: low"]);
  });
});

describe("cross-provider local roles (AC1-AC5)", () => {
  const roleStub = (name: string, fail = false) => {
    const state = { preflights: 0, efforts: [] as Effort[] };
    const provider: ProviderAdapter = {
      name,
      auth: "subscription",
      preflight: () => {
        state.preflights++;
        if (fail) throw new Error(`${name} is not signed in`);
      },
      setEffort: (effort) => void state.efforts.push(effort),
      modelLabel: () => `${name} model`,
      leaksSecret: () => false,
      run: async () => {
        throw new Error("not called");
      },
    };
    return { provider, state };
  };
  const claudeSpawn = (_binary: string, args: string[]) => ({
    status: 0,
    stdout: args[0] === "--version" ? "2.1.0" : JSON.stringify({ authMethod: "claude.ai" }),
    stderr: "",
  });

  test("opencode primary with a claude-code verifier resolves the Claude account once and allows --profile", () => {
    const repo = branchRepo();
    const seen: { name: string; model: string; effort: string; auth?: string }[] = [];
    const stderr: string[] = [];
    let spawns = 0;
    const session = openLocalSession({
      profile: "default",
      verify: undefined,
      reviewRoles: true,
      repoDir: repo.dir,
      env: {
        WACHIMAN_PROVIDER: "opencode",
        WACHIMAN_VERIFIER_PROVIDER: "claude-code",
        WACHIMAN_HOME: temp("wachiman-home-"),
      },
      stderr: (line) => void stderr.push(line),
      deps: {
        spawn: (_binary, args) => {
          spawns++;
          return claudeSpawn(_binary, args);
        },
        getProvider: (name, options) => {
          seen.push({ name, model: options.model, effort: options.effort, auth: options.auth });
          return roleStub(name).provider;
        },
      },
    });
    expect(seen).toEqual([
      { name: "opencode", model: "opencode-go/deepseek-v4.1-flash", effort: "medium", auth: "subscription" },
      { name: "claude-code", model: "claude-sonnet-5-5", effort: "medium", auth: "subscription" },
    ]);
    expect(spawns).toBe(2);
    expect(session.verifier?.name).toBe("claude-code");
    expect(session.config.verify).toBe(true);
    expect(stderr).toContain("roles: verifier on claude-code (claude-sonnet-5-5)");
  });

  test("opencode primary with a claude-code verifier refuses ANTHROPIC_API_KEY before building any adapter", () => {
    const repo = branchRepo();
    let built = 0;
    expect(() =>
      openLocalSession({
        verify: undefined,
        repoDir: repo.dir,
        reviewRoles: true,
        env: {
          WACHIMAN_PROVIDER: "opencode",
          WACHIMAN_VERIFIER_PROVIDER: "claude-code",
          ANTHROPIC_API_KEY: "sk-ant-test",
        },
        stderr: () => {},
        deps: {
          getProvider: (name) => {
            built++;
            return roleStub(name).provider;
          },
        },
      }),
    ).toThrow(SUBSCRIPTION_KEY_REFUSAL);
    expect(built).toBe(0);
  });

  test("auxiliary preflight failures degrade per the table in warn mode and exit 2 in fail mode", () => {
    const repo = branchRepo();
    const baseEnv = {
      WACHIMAN_PROVIDER: "opencode",
      WACHIMAN_VERIFY: "1",
      WACHIMAN_VERIFIER_PROVIDER: "codex",
      WACHIMAN_VERIFIER_MODEL: "gpt-6.1-sol",
      WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "antigravity",
      WACHIMAN_SQUAD_SPECIALIST_MODEL: "gemini-4-neon",
      WACHIMAN_K9_PROVIDERS: "outside=codex:gpt-6.1-sol",
    };
    const stderr: string[] = [];
    const failing = new Set(["codex", "antigravity"]);
    const session = openLocalSession({
      verify: undefined,
      repoDir: repo.dir,
      reviewRoles: true,
      env: baseEnv,
      stderr: (line) => void stderr.push(line),
      deps: { getProvider: (name) => roleStub(name, failing.has(name)).provider },
    });
    expect(session.verifier?.name).toBe("opencode");
    expect(session.config.verifierProvider).toBeUndefined();
    expect(session.config.verifierModel).toBe("opencode-go/deepseek-v4.1-flash");
    expect(session.squadSpecialist).toBeUndefined();
    expect(session.k9Providers?.size).toBe(0);
    expect(stderr).toContain("warning: verifier on codex is unavailable (codex is not signed in); running the verifier on opencode.");
    expect(stderr).toContain(
      "warning: squad specialist on antigravity is unavailable (antigravity is not signed in); specialists run on opencode.",
    );
    expect(stderr).toContain("warning: k9 unit outside on codex is unavailable (codex is not signed in); it runs on opencode.");
    expect(stderr.join("\n")).not.toContain("roles:");

    for (const env of [
      { ...baseEnv, WACHIMAN_VERIFIER_PROVIDER: "codex", WACHIMAN_K9_PROVIDERS: undefined },
      { ...baseEnv, WACHIMAN_VERIFIER_PROVIDER: undefined, WACHIMAN_K9_PROVIDERS: undefined },
      { ...baseEnv, WACHIMAN_VERIFIER_PROVIDER: undefined, WACHIMAN_SQUAD_SPECIALIST_PROVIDER: undefined },
    ]) {
      expect(() =>
        openLocalSession({
          verify: undefined,
          repoDir: repo.dir,
          reviewRoles: true,
          env: {
            ...Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined)),
            WACHIMAN_ON_PROVIDER_UNAVAILABLE: "fail",
          },
          stderr: () => {},
          deps: { getProvider: (name) => roleStub(name, failing.has(name)).provider },
        }),
      ).toThrow(UsageError);
    }
  });

  test("a same-provider verifier preflight failure is not degraded", () => {
    const repo = branchRepo();
    const stderr: string[] = [];
    let built = 0;
    let failure: unknown;
    try {
      openLocalSession({
        verify: true,
        repoDir: repo.dir,
        env: { WACHIMAN_PROVIDER: "opencode", WACHIMAN_VERIFY: "1" },
        stderr: (line) => void stderr.push(line),
        deps: {
          getProvider: (name) => {
            built++;
            return roleStub(name, built === 2).provider;
          },
        },
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(UsageError);
    expect((failure as Error).message).toContain("opencode is not signed in");
    expect(built).toBe(2);
    expect(stderr.join("\n")).not.toContain("warning: verifier");
  });

  test("ignoring cross-provider roles keeps verify and the verifier model on the primary", () => {
    const repo = branchRepo();
    const seen: { name: string; model: string }[] = [];
    const session = openLocalSession({
      verify: undefined,
      repoDir: repo.dir,
      env: { WACHIMAN_PROVIDER: "opencode", WACHIMAN_VERIFIER_PROVIDER: "claude-code" },
      stderr: () => {},
      deps: {
        getProvider: (name, options) => {
          seen.push({ name, model: options.model });
          return roleStub(name).provider;
        },
      },
    });
    expect(seen).toEqual([
      { name: "opencode", model: "opencode-go/deepseek-v4.1-flash" },
      { name: "opencode", model: "opencode-go/deepseek-v4.1-flash" },
    ]);
    expect(session.verifier?.name).toBe("opencode");
  });

  test("without reviewRoles the auxiliary roles are ignored with one note", () => {
    const repo = branchRepo();
    const seen: string[] = [];
    const stderr: string[] = [];
    const session = openLocalSession({
      verify: false,
      repoDir: repo.dir,
      env: {
        WACHIMAN_PROVIDER: "opencode",
        WACHIMAN_VERIFY: "0",
        WACHIMAN_VERIFIER_PROVIDER: "codex",
        WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "antigravity",
        WACHIMAN_K9_PROVIDERS: "outside=codex:gpt-6.1-sol",
      },
      stderr: (line) => void stderr.push(line),
      deps: {
        getProvider: (name) => {
          seen.push(name);
          return roleStub(name).provider;
        },
      },
    });
    expect(seen).toEqual(["opencode"]);
    expect(stderr).toContain("note: cross-provider review roles are not used here: they run only in wachiman local.");
    expect(session.verifier).toBeUndefined();
    expect(session.squadSpecialist).toBeUndefined();
    expect(session.k9Providers).toBeUndefined();
  });

  test("applyAdaptiveEffort updates the squad specialist effort unless it was explicit", () => {
    const config = loadConfig(
      { WACHIMAN_PROVIDER: "opencode", WACHIMAN_EFFORT: "auto", WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "codex" },
      () => {},
      { local: true },
    );
    const provider = roleStub("opencode");
    const specialist = roleStub("codex");
    const next = applyAdaptiveEffort(
      config,
      [{ filename: "src/a.ts", additions: 4, deletions: 0 }],
      undefined,
      { provider: provider.provider, squadSpecialist: { provider: specialist.provider, model: "gpt-6.1-sol" } },
      () => {},
    );
    expect(next.squadSpecialist?.effort).toBe("low");
    expect(specialist.state.efforts).toEqual(["low"]);

    const explicit = loadConfig(
      {
        WACHIMAN_PROVIDER: "opencode",
        WACHIMAN_EFFORT: "auto",
        WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "codex",
        WACHIMAN_SQUAD_SPECIALIST_EFFORT: "high",
      },
      () => {},
      { local: true },
    );
    const explicitProvider = roleStub("opencode");
    const explicitSpecialist = roleStub("codex");
    const explicitNext = applyAdaptiveEffort(
      explicit,
      [{ filename: "src/a.ts", additions: 4, deletions: 0 }],
      undefined,
      { provider: explicitProvider.provider, squadSpecialist: { provider: explicitSpecialist.provider, model: "gpt-6.1-sol" } },
      () => {},
    );
    expect(explicitNext.squadSpecialist?.effort).toBe("high");
    expect(explicitSpecialist.state.efforts).toEqual([]);
  });

  test("K9_CODEX_CALL_TIMEOUT_S applies only to codex K9 units", () => {
    const repo = branchRepo();
    const seen: string[] = [];
    const session = openLocalSession({
      verify: false,
      repoDir: repo.dir,
      reviewRoles: true,
      env: {
        WACHIMAN_PROVIDER: "opencode",
        WACHIMAN_VERIFY: "0",
        WACHIMAN_CALL_TIMEOUT_S: "1000",
        WACHIMAN_K9_PROVIDERS: "outside=opencode:opencode-go/deepseek-v4.1-flash#high,twice=codex:gpt-6.1-sol",
      },
      stderr: () => {},
      deps: {
        getProvider: (name) => {
          seen.push(name);
          return roleStub(name).provider;
        },
      },
    });
    expect(session.k9Providers?.get("outside")?.limits).toMatchObject({
      model: "opencode-go/deepseek-v4.1-flash#high",
      callTimeoutS: 1000,
    });
    expect(session.k9Providers?.get("twice")?.limits.callTimeoutS).toBe(K9_CODEX_CALL_TIMEOUT_S);
    expect(seen).toEqual(["opencode", "opencode", "codex"]);
  });

  test("a role model that does not fit its provider is refused before building any adapter", () => {
    const repo = branchRepo();
    let built = 0;
    expect(() =>
      openLocalSession({
        verify: false,
        repoDir: repo.dir,
        reviewRoles: true,
        env: {
          WACHIMAN_PROVIDER: "opencode",
          WACHIMAN_VERIFY: "0",
          WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "opencode",
          WACHIMAN_SQUAD_SPECIALIST_MODEL: "claude-sonnet-5-5",
        },
        stderr: () => {},
        deps: {
          getProvider: (name) => {
            built++;
            return roleStub(name).provider;
          },
        },
      }),
    ).toThrow(/WACHIMAN_SQUAD_SPECIALIST_MODEL/);
    expect(built).toBe(0);
  });

  test("claude-code roles accept explicit model ids outside the cost-table families", () => {
    const repo = branchRepo();
    const seen: { name: string; model: string }[] = [];
    const session = openLocalSession({
      verify: undefined,
      repoDir: repo.dir,
      reviewRoles: true,
      env: {
        WACHIMAN_PROVIDER: "opencode",
        WACHIMAN_VERIFIER_PROVIDER: "claude-code",
        WACHIMAN_VERIFIER_MODEL: "claude-fable-5-1",
        WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "claude-code",
        WACHIMAN_SQUAD_SPECIALIST_MODEL: "claude-fable-5-2",
        WACHIMAN_K9_PROVIDERS: "outside=claude-code:claude-fable-5-3",
        WACHIMAN_HOME: temp("wachiman-home-"),
      },
      stderr: () => {},
      deps: {
        spawn: (_binary, args) => claudeSpawn(_binary, args),
        getProvider: (name, options) => {
          seen.push({ name, model: options.model });
          return roleStub(name).provider;
        },
      },
    });
    expect(seen).toEqual([
      { name: "opencode", model: "opencode-go/deepseek-v4.1-flash" },
      { name: "claude-code", model: "claude-fable-5-1" },
      { name: "claude-code", model: "claude-fable-5-2" },
      { name: "claude-code", model: "claude-fable-5-3" },
    ]);
    expect(session.verifier?.name).toBe("claude-code");
    expect(session.squadSpecialist?.model).toBe("claude-fable-5-2");
    expect(session.k9Providers?.get("outside")?.limits.model).toBe("claude-fable-5-3");
  });

  test("a same-provider verifier model keeps the old permissive check", () => {
    const repo = branchRepo();
    const seen: string[] = [];
    const session = openLocalSession({
      verify: undefined,
      repoDir: repo.dir,
      reviewRoles: true,
      env: { WACHIMAN_PROVIDER: "opencode", WACHIMAN_VERIFIER_MODEL: "openrouter/foo" },
      stderr: () => {},
      deps: {
        getProvider: (name, options) => {
          seen.push(options.model);
          return roleStub(name).provider;
        },
      },
    });
    expect(session.verifier?.name).toBe("opencode");
    expect(seen).toEqual(["opencode-go/deepseek-v4.1-flash", "openrouter/foo"]);
  });

  test("a squad specialist is not opened when K9 lenses skip the squad without the experiment flag", () => {
    const repo = branchRepo();
    const seen: string[] = [];
    const skipped = openLocalSession({
      verify: false,
      repoDir: repo.dir,
      reviewRoles: true,
      env: {
        WACHIMAN_PROVIDER: "opencode",
        WACHIMAN_VERIFY: "0",
        WACHIMAN_LENSES: "all",
        WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "codex",
      },
      stderr: () => {},
      deps: {
        getProvider: (name) => {
          seen.push(name);
          return roleStub(name).provider;
        },
      },
    });
    expect(skipped.squadSpecialist).toBeUndefined();
    expect(seen).toEqual(["opencode"]);
    const ranSeen: string[] = [];
    const ran = openLocalSession({
      verify: false,
      repoDir: repo.dir,
      reviewRoles: true,
      env: {
        WACHIMAN_PROVIDER: "opencode",
        WACHIMAN_VERIFY: "0",
        WACHIMAN_LENSES: "all",
        WACHIMAN_EXP_SQUAD_WITH_LENSES: "1",
        WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "codex",
      },
      stderr: () => {},
      deps: {
        getProvider: (name) => {
          ranSeen.push(name);
          return roleStub(name).provider;
        },
      },
    });
    expect(ran.squadSpecialist?.model).toBe("gpt-6.1-sol");
    expect(ranSeen).toEqual(["opencode", "codex"]);
  });
});

describe("local provider registry and run-level quota fallback (AC6-AC8)", () => {
  const OK: ProviderResult = {
    structuredOutput: {
      files_reviewed: BRANCH_FILES,
      files_skipped: [],
      findings: [],
      contracts: [],
      thread_replies: [],
      summary: "ok",
    },
    costUsd: 0.01,
    costKnown: true,
    turns: 1,
    durationMs: 1,
    terminalReason: "success",
    isError: false,
    raw: {},
  };
  const QUOTA: ProviderResult = {
    costUsd: 0,
    costKnown: false,
    turns: 0,
    durationMs: 1,
    terminalReason: "error",
    isError: true,
    errorText: "usage limit reached",
    providerError: "billing",
    raw: {},
  };
  const adapter = (name: string, result: () => ProviderResult, auth: "subscription" | "api-key" = "subscription"): ProviderAdapter => ({
    name,
    auth,
    preflight: () => {},
    modelLabel: () => `${name} model`,
    leaksSecret: () => false,
    run: async () => result(),
  });
  const configHome = (config: Record<string, unknown>) => {
    const home = temp("wachiman-registry-");
    writeFileSync(join(home, "config.json"), JSON.stringify({ version: 1, profiles: {}, projects: {}, ...config }));
    return home;
  };
  const baseEnv = (home: string, extra: Record<string, string> = {}): Record<string, string> => ({
    PATH: process.env.PATH ?? "",
    WACHIMAN_HOME: home,
    WACHIMAN_PROVIDER: "opencode",
    WACHIMAN_VERIFY: "0",
    WACHIMAN_ADAPTIVE_SQUAD: "0",
    WACHIMAN_CONTEXT_GRAPH: "0",
    WACHIMAN_BUDGET_USD: "3",
    WACHIMAN_BATCH_BUDGET_USD: "0.75",
    ...extra,
  });

  test("openLocalSession applies stored roles for an opencode primary and logs them", () => {
    const repo = branchRepo();
    const home = configHome({
      providers: ["codex"],
      roles: { verifier: { provider: "codex", model: "gpt-6.1-sol", effort: "low" } },
    });
    const seen: { name: string; model: string; effort: string }[] = [];
    const stderr: string[] = [];
    const session = openLocalSession({
      verify: undefined,
      reviewRoles: true,
      repoDir: repo.dir,
      env: baseEnv(home, { WACHIMAN_VERIFY: "1" }),
      stderr: (line) => void stderr.push(line),
      deps: {
        getProvider: (name, options) => {
          seen.push({ name, model: options.model, effort: options.effort });
          return adapter(name, () => OK);
        },
      },
    });
    expect(seen).toEqual([
      { name: "opencode", model: "opencode-go/deepseek-v4.1-flash", effort: "medium" },
      { name: "codex", model: "gpt-6.1-sol", effort: "low" },
    ]);
    expect(session.verifier?.name).toBe("codex");
    expect(session.config.verifierModelSource).toBe("home");
    expect(stderr).toContain("roles: verifier on codex (gpt-6.1-sol)");
  });

  test("a corrupt config.json stops a wachiman local session, while ask/seed sessions ignore it", () => {
    const repo = branchRepo();
    const corruptHome = temp("wachiman-registry-bad-");
    writeFileSync(join(corruptHome, "config.json"), JSON.stringify({ version: 1, profiles: {}, projects: {}, providers: "codex" }));
    expect(() =>
      openLocalSession({
        verify: false,
        reviewRoles: true,
        repoDir: repo.dir,
        env: baseEnv(corruptHome),
        stderr: () => {},
        deps: { getProvider: (name) => adapter(name, () => OK) },
      }),
    ).toThrow("providers");
    const session = openLocalSession({
      verify: false,
      repoDir: repo.dir,
      env: baseEnv(corruptHome),
      stderr: () => {},
      deps: { getProvider: (name) => adapter(name, () => OK) },
    });
    expect(session.provider.name).toBe("opencode");
  });

  test("without reviewRoles, a relative WACHIMAN_HOME does not stop an ask/seed session", () => {
    const repo = branchRepo();
    const session = openLocalSession({
      verify: false,
      repoDir: repo.dir,
      env: baseEnv("relative/home"),
      stderr: () => {},
      deps: { getProvider: (name) => adapter(name, () => OK) },
    });
    expect(session.provider.name).toBe("opencode");
  });

  test("an unregistered stored role provider is a UsageError naming the field", () => {
    const repo = branchRepo();
    const unregistered = configHome({ fallback: { provider: "codex" } });
    const open = () =>
      openLocalSession({
        verify: false,
        reviewRoles: true,
        repoDir: repo.dir,
        env: baseEnv(unregistered),
        stderr: () => {},
        deps: { getProvider: (name) => adapter(name, () => OK) },
      });
    expect(open).toThrow(UsageError);
    expect(open).toThrow("fallback.provider");
  });

  test("without reviewRoles, stored roles are ignored with one note", () => {
    const repo = branchRepo();
    const home = configHome({
      providers: ["codex"],
      roles: {
        verifier: { provider: "codex", model: "gpt-6.1-sol" },
        squadSpecialist: { provider: "codex", model: "gpt-6.1-sol" },
      },
    });
    const seen: string[] = [];
    const stderr: string[] = [];
    const session = openLocalSession({
      verify: undefined,
      repoDir: repo.dir,
      env: baseEnv(home, { WACHIMAN_VERIFY: "1", WACHIMAN_ADAPTIVE_SQUAD: "1" }),
      stderr: (line) => void stderr.push(line),
      deps: {
        getProvider: (name) => {
          seen.push(name);
          return adapter(name, () => OK);
        },
      },
    });
    expect(seen).toEqual(["opencode", "opencode"]);
    expect(session.verifier?.name).toBe("opencode");
    expect(session.squadSpecialist).toBeUndefined();
    const note = "note: cross-provider review roles are not used here: they run only in wachiman local.";
    expect(stderr.filter((line) => line === note)).toHaveLength(1);
  });

  test("a dangling Claude profile reference does not block a non-Claude local run", () => {
    const repo = branchRepo();
    const home = configHome({ defaultProfile: "ghost" });
    const session = openLocalSession({
      verify: false,
      reviewRoles: true,
      repoDir: repo.dir,
      env: baseEnv(home),
      stderr: () => {},
      deps: { getProvider: (name) => adapter(name, () => OK) },
    });
    expect(session.provider.name).toBe("opencode");
    expect(() =>
      openLocalSession({
        verify: false,
        reviewRoles: true,
        repoDir: repo.dir,
        env: baseEnv(home, { WACHIMAN_PROVIDER: "claude-code" }),
        stderr: () => {},
        deps: { getProvider: (name) => adapter(name, () => OK) },
      }),
    ).toThrow("config.json");
  });

  test("a custom Codex verifier model is accepted across providers", () => {
    const repo = branchRepo();
    const home = configHome({ providers: ["codex"] });
    const seen: { name: string; model: string }[] = [];
    const session = openLocalSession({
      verify: undefined,
      reviewRoles: true,
      repoDir: repo.dir,
      env: baseEnv(home, {
        WACHIMAN_PROVIDER: "opencode",
        WACHIMAN_VERIFIER_PROVIDER: "codex",
        WACHIMAN_VERIFIER_MODEL: "my-proxy-model",
        WACHIMAN_VERIFY: "1",
        WACHIMAN_PRICE_PER_MTOK: "1,0.1,4",
      }),
      stderr: () => {},
      deps: {
        getProvider: (name, options) => {
          seen.push({ name, model: options.model });
          return adapter(name, () => OK);
        },
      },
    });
    expect(session.verifier?.name).toBe("codex");
    expect(seen).toContainEqual({ name: "codex", model: "my-proxy-model" });
  });

  test("WACHIMAN_VERIFY=1 with a codex primary resolves the stored verifier, and defaults to gpt-6.1-sol without one", () => {
    const repo = branchRepo();
    const home = configHome({
      providers: ["opencode"],
      roles: { verifier: { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash" } },
    });
    const env = baseEnv(home, { WACHIMAN_PROVIDER: "codex", WACHIMAN_VERIFY: "1" });
    const seen: string[] = [];
    const session = openLocalSession({
      verify: undefined,
      reviewRoles: true,
      repoDir: repo.dir,
      env,
      stderr: () => {},
      deps: {
        getProvider: (name) => {
          seen.push(name);
          return adapter(name, () => OK);
        },
      },
    });
    expect(seen).toEqual(["codex", "opencode"]);
    expect(session.verifier?.name).toBe("opencode");
    expect(session.config).toMatchObject({ verify: true, verifierProvider: "opencode", verifierModelSource: "home" });
    const empty = configHome({});
    const defaulted = openLocalSession({
      verify: undefined,
      reviewRoles: true,
      repoDir: repo.dir,
      env: baseEnv(empty, { WACHIMAN_PROVIDER: "codex", WACHIMAN_VERIFY: "1" }),
      stderr: () => {},
      deps: { getProvider: (name) => adapter(name, () => OK) },
    });
    expect(defaulted.verifier?.name).toBe("codex");
    expect(defaulted.config).toMatchObject({
      verify: true,
      verifierModel: "gpt-6.1-sol",
      verifierModelSource: "default",
    });
  });

  test("a stored K9 unit effort is used and is not overwritten by adaptive effort", () => {
    const repo = branchRepo();
    const home = configHome({
      providers: ["codex"],
      roles: { k9: { outside: { provider: "codex", model: "gpt-6.1-sol", effort: "low" } } },
    });
    const built: { name: string; effort: string }[] = [];
    const session = openLocalSession({
      verify: false,
      reviewRoles: true,
      repoDir: repo.dir,
      env: baseEnv(home),
      stderr: () => {},
      deps: {
        getProvider: (name, options) => {
          built.push({ name, effort: options.effort });
          return adapter(name, () => OK);
        },
      },
    });
    expect(built).toEqual([
      { name: "opencode", effort: "medium" },
      { name: "codex", effort: "low" },
    ]);
    expect(session.k9Providers?.get("outside")?.effortExplicit).toBe(true);
    const pushed: Effort[] = [];
    const k9 = { ...adapter("codex", () => OK), setEffort: (effort: Effort) => void pushed.push(effort) };
    const auto = loadConfig({ WACHIMAN_PROVIDER: "opencode", WACHIMAN_EFFORT: "auto" }, () => {}, { local: true });
    const next = applyAdaptiveEffort(
      auto,
      [{ filename: "src/a.ts", additions: 4, deletions: 0 }],
      undefined,
      {
        provider: adapter("opencode", () => OK),
        k9Providers: new Map([
          [
            "outside",
            {
              provider: k9,
              limits: { maxTurns: 40, callTimeoutS: 60, model: "gpt-6.1-sol", trigger: undefined },
              effortExplicit: true as const,
            },
          ],
        ]),
      },
      () => {},
    );
    expect(next.effort).toBe("low");
    expect(pushed).toEqual([]);
  });

  test("runLocal reruns once on the configured fallback after a primary quota stop, with recomputed defaults", async () => {
    const repo = branchRepo();
    const home = configHome({ providers: ["codex"], fallback: { provider: "codex" } });
    const built: { name: string; model: string; effort: string }[] = [];
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runLocal(
      parseLocalArgs([]),
      repo.dir,
      baseEnv(home, { WACHIMAN_EFFORT: "medium" }),
      { stdout: (text) => stdout.push(text), stderr: (line) => stderr.push(line), engineVersion: "0" },
      {
        getProvider: (name, options) => {
          built.push({ name, model: options.model, effort: options.effort });
          return adapter(name, () => (name === "opencode" ? QUOTA : OK));
        },
      },
    );
    expect(code).toBe(0);
    expect(built).toEqual([
      { name: "opencode", model: "opencode-go/deepseek-v4.1-flash", effort: "medium" },
      { name: "codex", model: "gpt-6.1-sol", effort: "medium" },
    ]);
    expect(stderr.join("\n")).toMatch(/warning: opencode stopped at its usage limit .*fallback codex/);
    expect(stdout.join("")).not.toContain("stop: quota");
    expect(stdout.join("")).toContain("Wachiman");
  });

  test("fallback.model and fallback.effort override the recomputed defaults, and a quota fallback never reruns again", async () => {
    const repo = branchRepo();
    const home = configHome({
      providers: ["codex"],
      fallback: { provider: "codex", model: "gpt-6.1-sol", effort: "low" },
    });
    const built: { name: string; model: string; effort: string }[] = [];
    const stderr: string[] = [];
    const code = await runLocal(
      parseLocalArgs([]),
      repo.dir,
      baseEnv(home, { WACHIMAN_EFFORT: "high" }),
      { stdout: () => {}, stderr: (line) => void stderr.push(line), engineVersion: "0" },
      {
        getProvider: (name, options) => {
          built.push({ name, model: options.model, effort: options.effort });
          return adapter(name, () => QUOTA);
        },
      },
    );
    expect(code).toBe(0);
    expect(built).toEqual([
      { name: "opencode", model: "opencode-go/deepseek-v4.1-flash", effort: "high" },
      { name: "codex", model: "gpt-6.1-sol", effort: "low" },
    ]);
    expect(stderr.filter((line) => line.startsWith("warning: ") && line.includes("fallback codex"))).toHaveLength(1);
  });

  test("a fallback rerun accepts a stored role provider equal to the original primary", async () => {
    const repo = branchRepo();
    const home = configHome({
      providers: ["codex"],
      roles: { verifier: { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash" } },
      fallback: { provider: "codex" },
    });
    const built: string[] = [];
    const code = await runLocal(
      parseLocalArgs([]),
      repo.dir,
      baseEnv(home),
      { stdout: () => {}, stderr: () => {}, engineVersion: "0" },
      {
        getProvider: (name) => {
          built.push(name);
          return adapter(name, () => (name === "opencode" ? QUOTA : OK));
        },
      },
    );
    expect(code).toBe(0);
    expect(built).toEqual(["opencode", "codex"]);
  });

  test("a fallback rerun that cannot start returns the buffered partial primary review with a warning", async () => {
    const repo = branchRepo();
    const home = configHome({ providers: ["codex"], fallback: { provider: "codex" } });
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runLocal(
      parseLocalArgs([]),
      repo.dir,
      baseEnv(home),
      { stdout: (text) => stdout.push(text), stderr: (line) => stderr.push(line), engineVersion: "0" },
      {
        getProvider: (name) => {
          if (name === "codex") throw new Error("codex is not signed in");
          return adapter(name, () => QUOTA);
        },
      },
    );
    expect(code).toBe(0);
    expect(stdout.join("")).toContain("stop: quota");
    const joined = stderr.join("\n");
    expect(joined).toMatch(/warning: the fallback codex could not run \(codex is not signed in\)/);
    expect(joined).toContain("returning the partial opencode review instead");
  });

  test("the primary's WACHIMAN_PRICE_PER_MTOK is not carried to the fallback model", async () => {
    const repo = branchRepo();
    const home = configHome({ providers: ["codex"], fallback: { provider: "codex" } });
    const prices: (string | undefined)[] = [];
    const code = await runLocal(
      parseLocalArgs([]),
      repo.dir,
      baseEnv(home, { WACHIMAN_PRICE_PER_MTOK: "1,0.1,4" }),
      { stdout: () => {}, stderr: () => {}, engineVersion: "0" },
      {
        getProvider: (name, options) => {
          prices.push(options.pricePerMTok);
          return adapter(name, () => (name === "opencode" ? QUOTA : OK));
        },
      },
    );
    expect(code).toBe(0);
    expect(prices).toEqual(["1,0.1,4", undefined]);
  });

  test("an OpenCode price override is scoped to matching OpenCode base models and never reaches Codex or Antigravity roles", () => {
    const repo = branchRepo();
    const seen: { name: string; model: string; price: string | undefined }[] = [];
    openLocalSession({
      verify: undefined,
      reviewRoles: true,
      repoDir: repo.dir,
      env: {
        WACHIMAN_HOME: temp("wachiman-home-"),
        WACHIMAN_PROVIDER: "opencode",
        WACHIMAN_MODEL: "opencode-go/deepseek-v4.1-flash",
        WACHIMAN_PRICE_PER_MTOK: "1,0.1,4",
        WACHIMAN_VERIFY: "1",
        WACHIMAN_VERIFIER_PROVIDER: "codex",
        WACHIMAN_VERIFIER_MODEL: "gpt-6.1-sol",
        WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "antigravity",
        WACHIMAN_SQUAD_SPECIALIST_MODEL: "gemini-4-neon",
        WACHIMAN_ADAPTIVE_SQUAD: "1",
      },
      stderr: () => {},
      deps: {
        getProvider: (name, options) => {
          seen.push({ name, model: options.model, price: options.pricePerMTok });
          return adapter(name, () => OK);
        },
      },
    });
    expect(seen).toEqual([
      { name: "opencode", model: "opencode-go/deepseek-v4.1-flash", price: "1,0.1,4" },
      { name: "codex", model: "gpt-6.1-sol", price: undefined },
      { name: "antigravity", model: "gemini-4-neon", price: undefined },
    ]);
  });

  test("an OpenCode price override follows normalized OpenCode base models and unknown prices, not a different built-in model", () => {
    const repo = branchRepo();
    const verifierPrices = (verifierModel: string) => {
      const seen: { name: string; model: string; price: string | undefined }[] = [];
      openLocalSession({
        verify: undefined,
        reviewRoles: true,
        repoDir: repo.dir,
        env: {
          WACHIMAN_HOME: temp("wachiman-home-"),
          WACHIMAN_PROVIDER: "opencode",
          WACHIMAN_MODEL: "opencode-go/deepseek-v4.1-flash",
          WACHIMAN_PRICE_PER_MTOK: "1,0.1,4",
          WACHIMAN_VERIFY: "1",
          WACHIMAN_VERIFIER_MODEL: verifierModel,
        },
        stderr: () => {},
        deps: {
          getProvider: (name, options) => {
            seen.push({ name, model: options.model, price: options.pricePerMTok });
            return adapter(name, () => OK);
          },
        },
      });
      return seen;
    };
    expect(verifierPrices("deepseek-v4.1-flash#high")).toEqual([
      { name: "opencode", model: "opencode-go/deepseek-v4.1-flash", price: "1,0.1,4" },
      { name: "opencode", model: "deepseek-v4.1-flash#high", price: "1,0.1,4" },
    ]);
    expect(verifierPrices("opencode-go/unknown-model")).toEqual([
      { name: "opencode", model: "opencode-go/deepseek-v4.1-flash", price: "1,0.1,4" },
      { name: "opencode", model: "opencode-go/unknown-model", price: "1,0.1,4" },
    ]);
    expect(verifierPrices("opencode-go/deepseek-v4.1-flash-fast")).toEqual([
      { name: "opencode", model: "opencode-go/deepseek-v4.1-flash", price: "1,0.1,4" },
      { name: "opencode", model: "opencode-go/deepseek-v4.1-flash-fast", price: undefined },
    ]);
  });

  test("a Codex verifier on a priced built-in model ignores the primary's WACHIMAN_PRICE_PER_MTOK", async () => {
    const repo = branchRepo();
    const home = configHome({ providers: ["codex"] });
    const built: { model: string; pricePerMTok?: string }[] = [];
    const code = await runLocal(
      parseLocalArgs([]),
      repo.dir,
      baseEnv(home, {
        WACHIMAN_PROVIDER: "codex",
        WACHIMAN_MODEL: "gpt-6.2-sol",
        WACHIMAN_PRICE_PER_MTOK: "1,0.1,4",
        WACHIMAN_VERIFY: "1",
        WACHIMAN_VERIFIER_MODEL: "gpt-6.1-sol",
      }),
      { stdout: () => {}, stderr: () => {}, engineVersion: "0" },
      {
        getProvider: (name, options) => {
          built.push({ model: options.model, pricePerMTok: options.pricePerMTok });
          return adapter(name, () => OK);
        },
      },
    );
    expect(code).toBe(0);
    const primary = built.find((b) => b.model === "gpt-6.2-sol");
    const verifier = built.find((b) => b.model === "gpt-6.1-sol");
    expect(primary).toBeDefined();
    expect(verifier).toBeDefined();
    expect(primary?.pricePerMTok).toBe("1,0.1,4");
    expect(verifier?.pricePerMTok).toBeUndefined();
  });

  test("a quota failover drops primary-scoped verifier and specialist models before loading the fallback", async () => {
    const repo = branchRepo();
    const home = configHome({ providers: ["opencode"], fallback: { provider: "opencode" } });
    const env = baseEnv(home, {
      WACHIMAN_PROVIDER: "claude-code",
      WACHIMAN_VERIFIER_MODEL: "claude-haiku-5-5",
      WACHIMAN_SQUAD_SPECIALIST_MODEL: "claude-haiku-5-5",
      WACHIMAN_ADAPTIVE_SQUAD: "1",
    });
    delete env.WACHIMAN_VERIFY;
    const built: { name: string; model: string }[] = [];
    const code = await runLocal(
      parseLocalArgs([]),
      repo.dir,
      env,
      { stdout: () => {}, stderr: () => {}, engineVersion: "0" },
      {
        spawn: (_binary, args) => ({
          status: 0,
          stdout: args[0] === "--version" ? "2.1.0" : JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }),
          stderr: "",
        }),
        getProvider: (name, options) => {
          built.push({ name, model: options.model });
          return adapter(name, () => (name === "claude-code" ? QUOTA : OK));
        },
      },
    );
    expect(code).toBe(0);
    const fallback = built.filter((entry) => entry.name === "opencode");
    expect(fallback.length).toBeGreaterThan(0);
    expect(fallback.every((entry) => entry.model === "opencode-go/deepseek-v4.1-flash")).toBe(true);
  });

  test("a fallback rerun that exits non-zero without a report prints the buffered primary partial review", async () => {
    const repo = branchRepo();
    const home = configHome({ providers: ["codex"], fallback: { provider: "codex" } });
    const stdout: string[] = [];
    const stderr: string[] = [];
    let spentCalls = 0;
    const code = await runLocal(
      parseLocalArgs([]),
      repo.dir,
      baseEnv(home, { WACHIMAN_LOCAL_DAILY_BUDGET_USD: "5" }),
      { stdout: (text) => stdout.push(text), stderr: (line) => stderr.push(line), engineVersion: "0" },
      {
        spentToday: async () => (++spentCalls === 1 ? 0 : 5),
        getProvider: (name) => adapter(name, () => (name === "opencode" ? QUOTA : OK)),
      },
    );
    expect(code).toBe(3);
    expect(stdout.join("")).toContain("stop: quota");
    expect(stderr.join("\n")).toContain("warning: the fallback codex produced no report (exit 3); printing the partial opencode review.");
  });

  test("without a configured fallback, a quota stop returns the partial review unchanged", async () => {
    const repo = branchRepo();
    const home = configHome({});
    const built: string[] = [];
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runLocal(
      parseLocalArgs([]),
      repo.dir,
      baseEnv(home),
      { stdout: (text) => stdout.push(text), stderr: (line) => stderr.push(line), engineVersion: "0" },
      {
        getProvider: (name) => {
          built.push(name);
          return adapter(name, () => QUOTA);
        },
      },
    );
    expect(code).toBe(0);
    expect(built).toEqual(["opencode"]);
    expect(stdout.join("")).toContain("stop: quota");
    expect(stderr.join("\n")).not.toContain("fallback");
  });

  test("a run with roles on different credentials records mixed for status and spend labels", async () => {
    const repo = branchRepo();
    const home = configHome({
      providers: ["codex"],
      roles: { verifier: { provider: "codex", model: "gpt-6.1-sol" } },
    });
    const stderr: string[] = [];
    const code = await runLocal(
      parseLocalArgs(["--history", "--format", "json"]),
      repo.dir,
      baseEnv(home, {
        WACHIMAN_OPENCODE_AUTH: "api-key",
        OPENCODE_API_KEY: "opencode-secret-key-1234567890",
        WACHIMAN_VERIFY: "1",
      }),
      { stdout: () => {}, stderr: (line) => stderr.push(line), engineVersion: "0" },
      { getProvider: (name) => adapter(name, () => OK, name === "opencode" ? "api-key" : "subscription") },
    );
    expect(code).toBe(0);
    const keys = readdirSync(join(home, "history"));
    expect(keys).toHaveLength(1);
    const runsDir = join(home, "history", keys[0]!, "runs");
    const saved = readdirSync(runsDir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => JSON.parse(readFileSync(join(runsDir, name), "utf8")) as { credential?: string });
    expect(saved[0]?.credential).toBe("mixed");
  });
});

describe("wachiman local --allow-web-fetch (spec 7B phase 2)", () => {
  test("is a boolean flag, off by default, and takes no value", () => {
    expect(parseLocalArgs([]).allowWebFetch).toBeUndefined();
    expect(parseLocalArgs(["--allow-web-fetch"]).allowWebFetch).toBe(true);
    expect(() => parseLocalArgs(["--allow-web-fetch=yes"])).toThrow(UsageError);
  });

  test("ask does not take it", () => {
    expect(() => parseAskArgs(["--allow-web-fetch", "why?"])).toThrow("Unknown option --allow-web-fetch");
  });

  test("is refused in CI, with the Codex provider, and nothing is refused without the flag", () => {
    expect(webFetchRefusal({}, "codex", { CI: "true" })).toBeUndefined();
    expect(webFetchRefusal({ allowWebFetch: true }, "claude-code", {})).toBeUndefined();
    expect(webFetchRefusal({ allowWebFetch: true }, "claude-code", { CI: "true" })).toBe(
      "--allow-web-fetch is local only: it is refused in CI.",
    );
    expect(webFetchRefusal({ allowWebFetch: true }, "claude-code", { GITHUB_ACTIONS: "true" })).toContain("refused in CI");
    expect(webFetchRefusal({ allowWebFetch: true }, "codex", {})).toContain("the codex adapter has no web fetch");
    expect(webFetchRefusal({ allowWebFetch: true }, "opencode", {})).toContain("the opencode adapter has no web fetch");
  });

  test("on: the banner names it, and every review call of the run may ask for WebFetch", () => {
    const r = local("ok", ["--allow-web-fetch"]);
    expect(r.code).toBe(0);
    expect(r.stderr.split("\n")).toContain("web fetch: enabled (--allow-web-fetch; read-only spec lookups, local only)");
    const args = (r.read("args") ?? "").split("\n");
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Glob,Grep,WebFetch");
    expect(args[args.indexOf("--allowedTools") + 1]).toBe("Read,Glob,Grep,WebFetch");
  }, 30_000);

  test("off: no banner, and the review's tool lists are the read-only ones", () => {
    const r = local("ok");
    expect(r.code).toBe(0);
    expect(r.stderr).not.toContain("web fetch:");
    const args = (r.read("args") ?? "").split("\n");
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Glob,Grep");
    expect(args[args.indexOf("--allowedTools") + 1]).toBe("Read,Glob,Grep");
  }, 30_000);

  test("in CI it exits 2 before any model call", () => {
    const r = local("ok", ["--allow-web-fetch"], { CI: "true" });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--allow-web-fetch is local only: it is refused in CI.");
    expect(r.calls()).toEqual([]);
  }, 30_000);
});

describe("opencode api-key mode (AC10-AC11)", () => {
  const ANSWER = JSON.stringify(JSON.parse(OK_RESULT).structured_output);
  const event = (text: string) => JSON.stringify({ type: "text", part: { text } });
  const stepStart = JSON.stringify({ type: "step_start", part: { type: "step" } });
  const finish = JSON.stringify({
    type: "step_finish",
    part: { reason: "stop", tokens: { input: 1000, output: 100, reasoning: 20, cache: { read: 500, write: 50 } } },
  });
  const stream = (text: string) => [stepStart, event(text), finish].join("\n");

  test("WACHIMAN_OPENCODE_AUTH=api-key runs local with OPENCODE_API_KEY and isolated data/state, without auth list", () => {
    const repo = branchRepo();
    const s = stubs("ok", repo.dir);
    const log = join(s.bin, "opencode-apikey-log");
    writeFileSync(
      join(s.bin, "opencode"),
      `#!/bin/sh
if [ "$1" = "auth" ]; then echo "auth list must not run" >&2; exit 8; fi
if [ "$1" = "--version" ]; then echo "2.6.6"; exit 0; fi
if [ "$1" = "models" ]; then printf '%s\\n' 'opencode/deepseek-v4.1-flash'; exit 0; fi
echo "$*" >> "${log}.args"
printf '%s' "$OPENCODE_API_KEY" > "${log}.key"
printf '%s' "$XDG_DATA_HOME" > "${log}.data"
printf '%s' "$XDG_STATE_HOME" > "${log}.state"
env | sort > "${log}.env"
cat > "${log}.stdin"
cat <<'JSON'
${stream(ANSWER)}
JSON
`,
    );
    chmodSync(join(s.bin, "opencode"), 0o755);
    const userData = temp("opencode-user-data-");
    const userState = temp("opencode-user-state-");
    const home = temp("wachiman-home-");
    const secret = "opencode-secret-key-" + "k".repeat(20);
    const out = runCli(["local", "--repo-dir", repo.dir, "--format", "json", "--history"], {
      PATH: `${s.bin}:${process.env.PATH ?? ""}`,
      HOME: home,
      USER: "dev",
      WACHIMAN_VERIFY: "0",
      WACHIMAN_EXP_PROMPT: "v1",
      WACHIMAN_CONTEXT_GRAPH: "0",
      WACHIMAN_PROVIDER: "opencode",
      WACHIMAN_OPENCODE_AUTH: "api-key",
      OPENCODE_API_KEY: secret,
      XDG_DATA_HOME: userData,
      XDG_STATE_HOME: userState,
    });
    expect(out.code).toBe(0);
    expect(out.stderr).toContain("provider: opencode, on OPENCODE_API_KEY (WACHIMAN_OPENCODE_AUTH=api-key)");
    expect(out.stderr).not.toContain("OPENCODE_API_KEY is set and is not used");
    expect(readFileSync(`${log}.key`, "utf8")).toBe(secret);
    expect(readFileSync(`${log}.data`, "utf8")).not.toBe(userData);
    expect(readFileSync(`${log}.state`, "utf8")).not.toBe(userState);
    expect(readFileSync(`${log}.data`, "utf8")).not.toBe(readFileSync(`${log}.state`, "utf8"));
    expect(readFileSync(`${log}.args`, "utf8")).toContain("-m opencode-go/deepseek-v4.1-flash#low");
    expect(readFileSync(`${log}.stdin`, "utf8")).toContain("src/a.ts");
    expect(s.calls()).toEqual([]);
    expect(existsSync(s.canary)).toBe(false);
    expect(JSON.parse(out.stdout).findings.length).toBeGreaterThan(0);
    const historyDir = join(home, ".wachiman", "history");
    const historyKeys = readdirSync(historyDir);
    expect(historyKeys).toHaveLength(1);
    const runsDir = join(historyDir, historyKeys[0]!, "runs");
    const saved = readdirSync(runsDir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => JSON.parse(readFileSync(join(runsDir, name), "utf8")) as { credential?: string });
    expect(saved).toHaveLength(1);
    expect(saved[0]?.credential).toBe("api-key");
  }, 60_000);
});
