import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commit, emptyRepo, git, removeTempRepos } from "../../test/support/temp-repo";
import { spawnGit, type GitRunner } from "../evidence";
import type { ReviewChange } from "../formats";
import { LEGACY_REPO_SERIES, resolveSeries, seriesFromChange, seriesOf } from "./series";
import type { HistoryRun } from "./types";

const temps: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "wachiman-series-"));
  temps.push(dir);
  return dir;
};
afterAll(() => {
  removeTempRepos();
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const BASE = "b".repeat(40);
const HEAD = "c".repeat(40);
const committed = (over: Partial<ReviewChange> = {}) =>
  ({
    kind: "branch",
    describe: "d",
    repository: { name: "o/r" },
    base: { sha: BASE, ref: "main" },
    head: { sha: HEAD, ref: "feat/x" },
    ...over,
  }) as ReviewChange;
const workingTree = (mode: "staged" | "all" = "all") =>
  committed({
    kind: "working-tree",
    head: { sha: HEAD, ref: `working tree (${mode})` },
    workingTree: { mode, baseCommit: BASE, tree: HEAD },
  } as Partial<ReviewChange>);

describe("seriesFromChange", () => {
  test("a branch review, --from and a loop round are keyed by the head branch, whatever the base", () => {
    expect(seriesFromChange(committed())).toBe("branch:feat/x");
    expect(seriesFromChange(committed({ base: { sha: HEAD, ref: "feat/lower-layer" } }))).toBe("branch:feat/x");
  });

  test("--commit: the branch when HEAD is the commit, else the short sha the connector puts in head.ref", () => {
    expect(seriesFromChange(committed({ head: { sha: HEAD, ref: "ccccccc" } }))).toBe("branch:ccccccc");
  });

  test("a pull request with a head branch is keyed by that branch", () => {
    expect(seriesFromChange(committed({ kind: "pull-request", identifier: "#7" }))).toBe("branch:feat/x");
  });

  test("a pull request without a head branch is keyed by its identifier, else by its head", () => {
    const change = committed({ kind: "pull-request", head: { sha: HEAD } });
    expect(seriesFromChange({ ...change, identifier: "#7" } as ReviewChange)).toBe("pr:o/r:#7");
    expect(seriesFromChange(change)).toBe(`head:${HEAD}`);
  });

  test("a saved working-tree run without its branch is keyed by mode and base commit, never by its head ref", () => {
    expect(seriesFromChange(workingTree("all"))).toBe(`working-tree:all:${BASE}`);
    expect(seriesFromChange(workingTree("staged"))).toBe(`working-tree:staged:${BASE}`);
  });

  test("a saved run without refs falls in the legacy series", () => {
    expect(seriesFromChange(undefined)).toBe(LEGACY_REPO_SERIES);
    expect(seriesFromChange({ head: { sha: HEAD } })).toBe(LEGACY_REPO_SERIES);
    expect(seriesFromChange({ kind: "pull-request" })).toBe(LEGACY_REPO_SERIES);
    expect(LEGACY_REPO_SERIES).toBe("legacy:repo");
  });
});

describe("seriesOf", () => {
  test("the saved series wins over the one derived from the change", () => {
    const result = { change: committed() } as HistoryRun["result"];
    expect(seriesOf({ series: "branch:other", result })).toBe("branch:other");
    expect(seriesOf({ result })).toBe("branch:feat/x");
    expect(seriesOf({ result: {} as HistoryRun["result"] })).toBe(LEGACY_REPO_SERIES);
  });
});

describe("resolveSeries", () => {
  test("a committed change does not ask git", () => {
    const never: GitRunner = () => {
      throw new Error("git must not run");
    };
    expect(resolveSeries(committed(), "/nowhere", never)).toBe("branch:feat/x");
  });

  test("a working tree is keyed by the branch checked out in it", () => {
    const dir = emptyRepo();
    commit(dir, { "a.ts": "a\n" }, "a");
    git(dir, "switch", "-q", "-c", "feat/wt");
    expect(resolveSeries(workingTree(), dir)).toBe("branch:feat/wt");
  });

  test("a detached working tree has a series of its own, one per worktree and stable from a subdirectory", () => {
    const dir = emptyRepo();
    commit(dir, { "src/a.ts": "a\n" }, "a");
    const first = join(tempDir(), "one");
    const second = join(tempDir(), "two");
    git(dir, "worktree", "add", "-q", "--detach", first);
    git(dir, "worktree", "add", "-q", "--detach", second);
    const one = resolveSeries(workingTree(), first);
    expect(one).toMatch(/^detached:[0-9a-f]{12}$/);
    expect(resolveSeries(workingTree(), join(first, "src"))).toBe(one);
    expect(resolveSeries(workingTree(), second)).toMatch(/^detached:[0-9a-f]{12}$/);
    expect(resolveSeries(workingTree(), second)).not.toBe(one);
  });

  test("when git cannot name the git directory, the working tree falls back to mode and base commit", () => {
    const dir = emptyRepo();
    const broken: GitRunner = (args, opts) => (args[0] === "rev-parse" ? { status: 128, stdout: "", stderr: "" } : spawnGit(args, opts));
    git(dir, "commit", "-q", "--allow-empty", "-m", "x");
    git(dir, "checkout", "-q", "--detach");
    expect(resolveSeries(workingTree("staged"), dir, broken)).toBe(`working-tree:staged:${BASE}`);
  });
});
