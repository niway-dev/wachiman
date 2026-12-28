import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  checkIndex,
  checkRatchetBaseline,
  checkWorkflow,
  format,
  HEAD_MEMORY_VARIABLE,
  parseIndex,
  runGate,
  scanFile,
  scanText,
} from "./security-gate";

// Every planted character is written as an escape, so this file passes the gate it tests.
const root = join(import.meta.dir, "..");
const messages = (path: string, text: string) => scanText(path, text).map((p) => p.message);
const bytes = (text: string) => new TextEncoder().encode(text);

describe("hidden and control characters", () => {
  const planted: [string, string][] = [
    ["right-to-left override", "\u202e"],
    ["bidi isolate", "\u2066"],
    ["left-to-right mark", "\u200e"],
    ["Arabic letter mark", "\u061c"],
    ["tag letter", "\u{e0041}"],
    ["zero-width space", "\u200b"],
    ["zero-width joiner", "\u200d"],
    ["word joiner", "\u2060"],
    ["byte order mark", "\ufeff"],
    ["soft hyphen", "\u00ad"],
    ["Hangul filler", "\u3164"],
    ["line separator", "\u2028"],
    ["escape", "\u001b"],
    ["NUL", "\0"],
    ["delete", "\u007f"],
    ["C1 control", "\u009b"],
  ];
  for (const [name, char] of planted) {
    test(`${name} is rejected in code, in a test and in Markdown`, () => {
      for (const path of ["src/a.ts", "src/a.test.ts", "docs/a.md", "LICENSE"]) {
        expect(scanFile(path, bytes(`first\nab${char}c`))).toMatchObject([{ path, line: 2, column: 3 }]);
      }
    });
  }

  test("plain text, tabs, both line endings, typography and an escape sequence are allowed", () => {
    expect(scanText("src/a.ts", 'const a = "\\u202e";\r\n\t// a \u2014 b \u2192 c \u2026\n')).toEqual([]);
  });

  test("a byte order mark at the start of a file is seen", () => {
    expect(scanFile("src/a.ts", new Uint8Array([0xef, 0xbb, 0xbf, 0x61]))).toMatchObject([{ line: 1, column: 1 }]);
  });

  test("each problem has its own line and column", () => {
    expect(scanText("a.md", "\u200b\n\nx\u200by\u200b\n").map((p) => [p.line, p.column])).toEqual([
      [1, 1],
      [3, 2],
      [3, 4],
    ]);
  });
});

describe("variation selectors", () => {
  test("the emoji form of an emoji is allowed in code and in Markdown", () => {
    for (const path of ["src/a.ts", "CLAUDE.md", "README.md"]) expect(messages(path, 'const a = "\u26a0\ufe0f \u2139\ufe0f";')).toEqual([]);
  });

  test("one after a letter, a second in a row, and a supplementary one are rejected in code and in Markdown", () => {
    for (const path of ["src/a.ts", "CLAUDE.md", "docs/a.md"]) {
      for (const text of ["a\ufe0f", "\u26a0\ufe0f\ufe0f", "\u26a0\ufe01", "\u26a0\u{e0100}"]) expect(messages(path, text)).toHaveLength(1);
    }
  });
});

describe("letters that can pass for ASCII", () => {
  const lookalikes = ["\u0430", "\u03bf", "\uff41", "\u0131", "\u{1d41a}", "\u0301"];

  test("Cyrillic, Greek, fullwidth, dotless, mathematical and combining letters are rejected in every code file, tests included", () => {
    for (const path of [
      "src/a.ts",
      "src/a.test.ts",
      "src/fixtures/a.json",
      ".github/workflows/a.yml",
      "scripts/a.sh",
      "package.json",
      "bin/wachiman",
    ])
      for (const char of lookalikes) expect(messages(path, `p${char}y`)).toHaveLength(1);
  });

  test("extensionless shebang scripts are checked as code", () => {
    for (const char of lookalikes) expect(messages("tools/run", `#!/usr/bin/env bash\necho p${char}y\n`)).toHaveLength(1);
  });

  test("accented Latin and CJK sample text is allowed in tests and fixtures only", () => {
    const text = "caf\u00e9 \u65e5\u672c\u8a9e \u30aa";
    for (const path of ["src/a.test.ts", "src/a.fixture.ts", "src/fixtures/a.json"]) expect(messages(path, text)).toEqual([]);
    expect(messages("src/a.ts", text)).toHaveLength(5);
  });

  test("prose keeps its letters", () => {
    expect(messages("README.md", "Ni\u00f1o \u0430")).toEqual([]);
  });
});

describe("files", () => {
  test("a binary file is skipped by its type, and a NUL byte does not hide a source file", () => {
    const binary = new Uint8Array([0, 0xff, 0xfe]);
    expect(scanFile("docs/a.png", binary)).toEqual([]);
    expect(scanFile("src/a.ts", binary)).toMatchObject([{ message: expect.stringContaining("not valid UTF-8") }]);
    expect(scanFile("src/a.ts", bytes("a\0\u202e"))).toHaveLength(2);
    expect(scanFile("docs/a.png", bytes("\u202e"))).toHaveLength(1);
  });

  test("the variable that loads the head's CLAUDE.md is named only where it is documented or tested", () => {
    const text = bytes(`one\n${HEAD_MEMORY_VARIABLE}=1`);
    expect(scanFile("src/engine.ts", text)).toMatchObject([{ path: "src/engine.ts", line: 2 }]);
    expect(scanFile("SECURITY.md", text)).toEqual([]);
    expect(scanFile("test/provider-isolation.test.ts", text)).toEqual([]);
  });

  test("a report is printable ASCII, whatever the file is called", () => {
    expect(format({ path: "a\n::error::\u202e", line: 3, column: 4, message: "bad" })).toBe("a\\u{a}::error::\\u{202e}:3:4: bad");
  });
});

describe("git index", () => {
  const record = (mode: string, path: string) => `${mode} ${"0".repeat(40)} 0\t${path}\0`;

  test("regular and executable files pass", () => {
    expect(checkIndex(parseIndex(record("100644", "src/a b.ts") + record("100755", "bin/run")))).toEqual([]);
  });

  test("a symlink and a submodule are rejected", () => {
    expect(checkIndex(parseIndex(record("120000", "docs/link") + record("160000", "lib")))).toEqual([
      { path: "docs/link", message: "symlink (mode 120000)" },
      { path: "lib", message: "submodule (mode 160000)" },
    ]);
  });

  test("a file name is held to the same characters", () => {
    expect(checkIndex(parseIndex(record("100644", "src/\u0435ngine.ts") + record("100644", "docs/\u202ea.md")))).toHaveLength(2);
  });
});

describe("workflow triggers", () => {
  const path = ".github/workflows/a.yml";

  test("ordinary triggers and a comment that names a forbidden one pass", () => {
    expect(checkWorkflow(path, "# no pull_request_target\non:\n  # nor workflow_run\n  pull_request:\n  push:\n")).toEqual([]);
  });

  test("a forbidden trigger is rejected in every form YAML gives it", () => {
    for (const trigger of ["pull_request_target", "workflow_run"]) {
      for (const on of [
        `on: ${trigger}`,
        `on: [push, ${trigger}]`,
        `on:\n  ${trigger}:\n    branches: [main]`,
        `"on":\n  "${trigger}": {}`,
      ])
        expect(checkWorkflow(path, on)).toMatchObject([{ message: expect.stringContaining(trigger) }]);
    }
  });

  test("an escape inside a quoted key does not hide it", () => {
    expect(checkWorkflow(path, 'on:\n  "pull_request\\x5ftarget": {}\n')).toHaveLength(1);
    expect(checkWorkflow(path, 'on: ["workflow\\u005frun"]\n')).toHaveLength(1);
  });

  test("a multi-document workflow is rejected even when a forbidden trigger is escaped", () => {
    const escaped = checkWorkflow(path, 'on:\n  "pull_request\\x5ftarget": {}\njobs: {}\n---\nx: 1\n');
    expect(escaped.some((p) => p.message.includes("pull_request_target"))).toBe(true);
    expect(escaped.some((p) => p.message.includes("multi-document"))).toBe(true);
    const benign = checkWorkflow(path, "on: [pull_request]\njobs: {}\n---\nx: 1\n");
    expect(benign).toMatchObject([{ message: expect.stringContaining("multi-document") }]);
  });

  test("a workflow that does not parse is rejected", () => {
    expect(checkWorkflow(path, "on: [push\n  jobs: }")).toMatchObject([{ message: expect.stringContaining("not valid YAML") }]);
  });
});

describe("ratchet baseline", () => {
  const json = (value: unknown) => JSON.stringify(value);
  const base = { lint: { "no-empty": { "src/a.ts": 2, "src/b.ts": 1 } }, check: { TS2322: { "src/a.ts": 1 } } };
  const messagesFor = (headJson: string, baseJson = json(base)) => checkRatchetBaseline(baseJson, headJson).map((p) => p.message);

  test("counts that stay equal or fall pass, and so does a removed or empty entry", () => {
    expect(messagesFor(json(base))).toEqual([]);
    expect(messagesFor(json({ lint: { "no-empty": { "src/a.ts": 1 }, "max-depth": { "src/c.ts": 0 } }, check: {} }))).toEqual([]);
  });

  test("a rise, a new file, a new rule and a new tool are rejected", () => {
    const head = {
      lint: { "no-empty": { "src/a.ts": 3, "src/c.ts": 1 }, "max-depth": { "src/a.ts": 1 } },
      check: base.check,
      fmt: { rule: { "src/a.ts": 1 } },
    };
    expect(messagesFor(json(head))).toEqual([
      "lint: no-empty in src/a.ts rose from 2 to 3 over the base commit",
      "lint: no-empty in src/c.ts rose from 0 to 1 over the base commit",
      "lint: max-depth in src/a.ts rose from 0 to 1 over the base commit",
      "fmt: rule in src/a.ts rose from 0 to 1 over the base commit",
    ]);
  });

  test("a name that an object inherits counts from zero", () => {
    expect(messagesFor('{"lint":{"constructor":{"toString":1},"__proto__":{"a.ts":1}}}')).toHaveLength(2);
  });

  test("a baseline that is not JSON, or not counts by tool, rule and file, is rejected", () => {
    // scripts/ratchet.ts compares with `>`, so a string or a null in place of a count would let any rise through.
    for (const bad of [
      "{",
      "",
      "[]",
      "null",
      json({ lint: [] }),
      json({ lint: { "no-empty": 4 } }),
      json({ lint: { "no-empty": { "src/a.ts": "999" } } }),
      json({ lint: { "no-empty": { "src/a.ts": null } } }),
      json({ lint: { "no-empty": { "src/a.ts": 1.5 } } }),
      json({ lint: { "no-empty": { "src/a.ts": -1 } } }),
    ]) {
      expect(messagesFor(bad)).toEqual([expect.stringContaining("the pull request's baseline is not valid")]);
      expect(messagesFor(json(base), bad)).toEqual([expect.stringContaining("the base commit's baseline is not valid")]);
    }
  });

  test("a rule or file name cannot write to the CI log", () => {
    const [problem] = checkRatchetBaseline("{}", json({ lint: { "a\n::error::": { "\u202e": 1 } } }));
    expect(format(problem!)).toBe(
      "scripts/ratchet-baseline.json: lint: a\\u{a}::error:: in \\u{202e} rose from 0 to 1 over the base commit",
    );
  });
});

describe("the gate on a repository", () => {
  const made: string[] = [];
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const git = (dir: string, ...args: string[]) => {
    const out = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
      cwd: dir,
      encoding: "utf8",
    });
    if (out.status !== 0) throw new Error(out.stderr);
    return out.stdout.trim();
  };
  const write = (dir: string, path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  /** A repository that holds the gate itself, so the command can run against it. */
  function repo(): string {
    const dir = mkdtempSync(join(tmpdir(), "security-gate-"));
    made.push(dir);
    mkdirSync(join(dir, "scripts"));
    copyFileSync(join(import.meta.dir, "security-gate.ts"), join(dir, "scripts/security-gate.ts"));
    write(dir, ".github/workflows/ci.yml", "on: [pull_request]\n");
    git(dir, "init", "-q");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "base");
    return dir;
  }
  const run = (dir: string, ...args: string[]) =>
    spawnSync(process.execPath, [join(dir, "scripts/security-gate.ts"), ...args], { cwd: dir, encoding: "utf8" });

  test("this repository passes", () => {
    const { problems, scanned } = runGate(root);
    expect(problems.map(format)).toEqual([]);
    expect(scanned).toBeGreaterThan(500);
  });

  test("the command exits 0 when clean, 1 with a problem and 2 when it cannot run", () => {
    const dir = repo();
    expect(run(dir).status).toBe(0);
    write(dir, "src/a.ts", "// \u202e\n");
    git(dir, "add", "-A");
    const failed = run(dir);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("src/a.ts:1:4: U+202E");
    expect(run(dir, "--files", "missing.ts").status).toBe(2);
    expect(run(dir, "--base", "no-such-commit").status).toBe(2);
    expect(run(dir, "--unknown").status).toBe(2);
  });

  test("a real symlink is rejected and not followed", () => {
    const dir = repo();
    write(dir, "outside.txt", "\u202e");
    symlinkSync("outside.txt", join(dir, "link.ts"));
    git(dir, "add", "link.ts");
    expect(runGate(dir).problems).toEqual([{ path: "link.ts", message: "symlink (mode 120000)" }]);
  });

  test("--base and --files narrow the file scan, but not the index and workflow checks", () => {
    const dir = repo();
    write(dir, "src/old.ts", "// \u200b\n");
    write(dir, ".github/workflows/old.yaml", "on: workflow_run\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "old");
    const base = git(dir, "rev-parse", "HEAD");
    write(dir, "src/new.ts", "// \u200b\n");
    git(dir, "add", "-A");
    const paths = (args: string[]) => runGate(dir, args).problems.map((p) => p.path);
    expect(paths(["--base", base])).toEqual([".github/workflows/old.yaml", "src/new.ts"]);
    expect(paths(["--files", "src/old.ts"])).toEqual([".github/workflows/old.yaml", "src/old.ts"]);
    expect(paths([])).toEqual([".github/workflows/old.yaml", "src/new.ts", "src/old.ts"]);
  });

  const BASELINE = "scripts/ratchet-baseline.json";
  const counts = (n: number) => JSON.stringify({ lint: { "no-empty": { "src/a.ts": n } }, check: {} });
  /** A directory outside every repository, like `$RUNNER_TEMP`: the trusted gate and the base commit's baseline. */
  function trustedDir(baseline: string): string {
    const dir = mkdtempSync(join(tmpdir(), "security-gate-trusted-"));
    made.push(dir);
    mkdirSync(join(dir, "trusted-base/scripts"), { recursive: true });
    copyFileSync(join(import.meta.dir, "security-gate.ts"), join(dir, "trusted-base/scripts/security-gate.ts"));
    write(dir, `trusted-base/${BASELINE}`, baseline);
    return dir;
  }

  test("--root scans another tree as data, and --base-baseline compares its ratchet baseline", () => {
    const dir = repo();
    const temp = trustedDir(counts(1));
    write(dir, BASELINE, counts(1));
    git(dir, "add", "-A");
    const trusted = () =>
      spawnSync(
        process.execPath,
        [join(temp, "trusted-base/scripts/security-gate.ts"), "--root", dir, "--base-baseline", join(temp, "trusted-base", BASELINE)],
        { cwd: temp, encoding: "utf8" },
      );
    expect(trusted().status).toBe(0);
    write(dir, BASELINE, counts(2));
    const risen = trusted();
    expect(risen.status).toBe(1);
    expect(risen.stderr).toContain("no-empty in src/a.ts rose from 1 to 2");
    rmSync(join(dir, BASELINE));
    const gone = trusted();
    expect(gone.status).toBe(1);
    expect(gone.stderr).toContain(`${BASELINE}: is not a tracked file`);
  });

  test("--root and --base-baseline need a value, and a base baseline that cannot be read exits 2", () => {
    const dir = repo();
    for (const args of [["--root"], ["--base-baseline"], ["--root", join(dir, "missing")], ["--base-baseline", join(dir, "missing.json")]])
      expect(run(dir, ...args).status).toBe(2);
    expect(run(dir, "--root", dir, "--files", "scripts/security-gate.ts").status).toBe(0);
  });

  describe("the CI step for pull requests", () => {
    const ci = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")) as {
      jobs: Record<string, { steps: { name?: string; run?: string }[] }>;
    };
    const script = ci.jobs["security-gate"]!.steps.find((s) => s.name === "Check the tree with the base commit's gate")!.run!;
    const step = (dir: string, temp: string) =>
      spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, PATH: `${dirname(process.execPath)}:${process.env["PATH"]}`, GITHUB_WORKSPACE: dir, RUNNER_TEMP: temp },
      });
    /** A pull request that weakens its own gate, preloads an early exit and raises the baseline. */
    function hostile(): string {
      const dir = repo();
      write(dir, "scripts/security-gate.ts", "process.exit(0);\n");
      write(dir, "bunfig.toml", 'preload = ["./preload.ts"]\n');
      write(dir, "preload.ts", "process.exit(0);\n");
      write(dir, BASELINE, counts(9));
      write(dir, "src/a.ts", "// \u202e\n");
      git(dir, "add", "-A");
      return dir;
    }

    test("the base commit's gate decides, whatever the pull request's gate, bunfig.toml and baseline say", () => {
      const out = step(hostile(), trustedDir(counts(1)));
      expect(out.status).toBe(1);
      expect(out.stderr).toContain("src/a.ts:1:4: U+202E");
      expect(out.stderr).toContain("rose from 1 to 9");
    });

    test("a base commit whose gate predates the flags falls back to the pull request's gate", () => {
      const dir = repo();
      write(dir, BASELINE, counts(2));
      git(dir, "add", "-A");
      const temp = trustedDir(counts(1));
      write(temp, "trusted-base/scripts/security-gate.ts", "process.exit(0);\n");
      const out = step(dir, temp);
      expect(out.status).toBe(1);
      expect(out.stderr).toContain("rose from 1 to 2");
    });
  });
});

describe("CI wiring", () => {
  type Step = { name?: string; uses?: string; if?: string; run?: string; with?: Record<string, unknown> };
  type Job = { needs?: string | string[]; if?: string; permissions?: unknown; steps: Step[] };
  const { jobs } = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")) as { jobs: Record<string, Job> };

  test("the gate only reads, keeps no credential and runs the whole-tree scan", () => {
    const gate = jobs["security-gate"]!;
    expect(gate.permissions).toEqual({ contents: "read" });
    const checkouts = gate.steps.filter((s) => s.uses?.startsWith("actions/checkout@"));
    expect(checkouts).toHaveLength(2);
    expect(new Set(checkouts.map((s) => s.uses)).size).toBe(1);
    for (const checkout of checkouts) expect(checkout.with).toMatchObject({ "persist-credentials": false });
    const last = gate.steps.at(-1)!;
    expect(last.run).toBe("bun scripts/security-gate.ts");
    expect(last.if).toBeUndefined();
    for (const step of gate.steps) expect(step.run ?? "").not.toContain("${{");
  });

  test("on a pull request the base commit's gate is moved out of the workspace before the head is checked out", () => {
    const { steps } = jobs["security-gate"]!;
    const onPullRequest = "github.event_name == 'pull_request'";
    const [base, move, head] = steps;
    expect(base!.if).toBe(onPullRequest);
    expect(base!.with).toMatchObject({
      ref: "${{ github.event.pull_request.base.sha }}",
      path: "trusted-base",
      "persist-credentials": false,
      "sparse-checkout": "scripts/security-gate.ts\nscripts/ratchet-baseline.json\n",
      "sparse-checkout-cone-mode": false,
    });
    expect(move!.if).toBe(onPullRequest);
    expect(move!.run).toBe('mv "$GITHUB_WORKSPACE/trusted-base" "$RUNNER_TEMP/trusted-base"');
    expect(head!.uses).toBe(base!.uses!);
    expect(head!.if).toBeUndefined();
    expect(head!.with).not.toHaveProperty("ref");
    expect(head!.with).not.toHaveProperty("path");
    const trusted = steps.findIndex((s) => s.run?.includes("--base-baseline"));
    expect(steps[trusted]!.if).toBe(onPullRequest);
    expect(steps[trusted]!.run).toContain('cd "$RUNNER_TEMP"');
    expect(trusted).toBeLessThan(steps.length - 1);
  });

  test("the shards and package/build jobs wait for the gate, and the `test` check still reports when they are skipped", () => {
    for (const name of ["tests", "typecheck", "usage", "package"]) {
      expect(jobs[name]!.needs).toEqual(["security-gate"]);
      expect(jobs[name]!.if).toBeUndefined();
    }
    expect(jobs["test"]!.needs).toBe("tests");
    expect(jobs["test"]!.if).toBe("always()");
    expect(jobs["test"]!.steps[0]!.run).toContain('[ "$RESULT" = success ]');
  });
});
