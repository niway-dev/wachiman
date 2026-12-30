import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BATCH_CONCURRENCY } from "./engine";
import { loadConfig, UsageError } from "./config";
import { DEFAULT_MAX_DEPTH, localFiles } from "./connectors/local-git";
import { LOCAL_FLAGS, localUsage, parseLocalArgs, readInputFile, sizeWarning, withContextGraphFlag } from "./local";
import { parseAskArgs } from "./local-ask";
import { parseLoopArgs } from "./loop/command";
import { entryId } from "./memory/entries";
import { SUBSCRIPTION_ENV, SUBSCRIPTION_KEY_REFUSAL } from "./providers/claude-code";
import { A_BASE, A_HEAD, type BranchRepo, branchRepo, commit, emptyRepo, git, PNG_BASE, PNG_HEAD } from "../test/support/temp-repo";
import { cli, local, OK_RESULT, removeLocalTemps, runCli, sha7, stubs, temp } from "../test/support/local-cli";

// Removing every temp repo of the file can take longer than Bun's 5 s default hook timeout on a
// loaded CI runner (shard 1 hit "a beforeEach/afterEach hook timed out" here after 8.8 s).
afterAll(removeLocalTemps, 60_000);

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

  test("linguistExclude is optional and must be true when present", () => {
    expect(readInputFile(file(fixture())).linguistExclude).toBeUndefined();
    expect(readInputFile(file({ ...fixture(), linguistExclude: true })).linguistExclude).toBe(true);
    expect(() => readInputFile(file({ ...fixture(), linguistExclude: false }))).toThrow("linguistExclude must be true when present");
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
        expect(call).toContain('history.persistence="none"');
        expect(call.includes("--ephemeral")).toBe(!call.includes("--output-schema"));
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

    test("defaults to high effort and carries the slug without auto-sizing", () => {
      const { out, read } = run();
      expect(out.code).toBe(0);
      expect(out.stderr).not.toContain("(auto:");
      for (const call of (read("calls") ?? "").split("\n").filter(Boolean)) {
        expect(call).toContain("--model gemini-4-neon-high");
        expect(call).toContain("--effort high");
      }
    }, 60_000);

    test("WACHIMAN_EFFORT=auto picks the effort from the size of the change and logs it", () => {
      const { out, read } = run({ WACHIMAN_EFFORT: "auto" });
      expect(out.code).toBe(0);
      expect(out.stderr).toContain("effort: low (auto: small PR, 4 production lines)");
      for (const call of (read("calls") ?? "").split("\n").filter(Boolean)) {
        expect(call).toContain("--model gemini-4-neon-low");
        expect(call).toContain("--effort low");
      }
    }, 60_000);

    test("a concrete WACHIMAN_EFFORT overrides the default effort", () => {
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

describe("linguist marks in a local range", () => {
  /** A range whose base marks `gen/**` generated and `vendor/**` vendored; `settings` is the base's `.wachiman.yml`. */
  function markedRange(settings: string | null) {
    const dir = emptyRepo();
    commit(
      dir,
      {
        ".gitattributes": "gen/** linguist-generated\nvendor/** linguist-vendored\n",
        ...(settings !== null ? { ".wachiman.yml": settings } : {}),
        "gen/a.js": "1\n",
        "vendor/b.js": "1\n",
        "src/n.ts": "1\n",
        "src/m.ts": "1\n",
      },
      "base",
    );
    git(dir, "switch", "-q", "-c", "feat/x");
    const head = commit(
      dir,
      {
        ".gitattributes": "gen/** linguist-generated\nvendor/** linguist-vendored\nsrc/n.ts linguist-generated\n",
        "gen/a.js": "2\n",
        "vendor/b.js": "2\n",
        "src/n.ts": "2\n",
        "src/m.ts": "2\n",
      },
      "head",
    );
    const repo: BranchRepo = {
      dir,
      mergeBase: git(dir, "rev-parse", "main").trim(),
      mainTip: git(dir, "rev-parse", "main").trim(),
      head,
      subjects: ["head"],
    };
    return local("ok", ["--base", "main"], {}, repo);
  }

  test("AC16: with review.linguist_exclude on, files the base marks generated or vendored are not reviewed; a mark the head adds is ignored", () => {
    const r = markedRange("review:\n  linguist_exclude: true\n");
    expect(r.code).toBe(0);
    // .gitattributes, src/m.ts and src/n.ts stay; gen/a.js and vendor/b.js leave.
    expect(r.stderr.split("\n")).toContain("files: 3 (2 excluded)");
    const prompt = r.read("prompt") ?? "";
    expect(prompt).toContain("src/n.ts");
    expect(prompt).toContain("src/m.ts");
    expect(prompt).not.toContain("gen/a.js");
    expect(prompt).not.toContain("vendor/b.js");
  }, 30_000);

  test("off by default: with no setting the marks are not read and every file is reviewed", () => {
    const r = markedRange(null);
    expect(r.code).toBe(0);
    expect(r.stderr.split("\n")).toContain("files: 5 (0 excluded)");
    expect(r.stderr).not.toContain("linguist");
    expect(r.read("prompt") ?? "").toContain("gen/a.js");
  }, 30_000);
});
