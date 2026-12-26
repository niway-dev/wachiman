import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { UsageError } from "./config";
import { DEFAULT_MAX_DEPTH, localFiles } from "./connectors/local-git";
import { parseLocalArgs, readInputFile } from "./local";
import { A_HEAD, branchRepo, emptyCommits, git } from "../test/support/temp-repo";
import { local, removeLocalTemps, runCli, sha7, stubs, temp } from "../test/support/local-cli";

// Removing every temp repo of the file can take longer than Bun's 5 s default hook timeout on a
// loaded CI runner (shard 1 hit "a beforeEach/afterEach hook timed out" here after 8.8 s).
afterAll(removeLocalTemps, 60_000);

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
