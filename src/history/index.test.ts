import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReviewInput, ReviewResult } from "../engine";
import { commit, emptyRepo, git, removeTempRepos } from "../../test/support/temp-repo";
import { historyRoot, saveRun } from "./index";
import { appendVerdict, readRuns, repositoryKey, writeRun } from "./store";
import { HISTORY_RUN_FORMAT } from "./types";

const temps: string[] = [];
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
afterAll(() => {
  removeTempRepos();
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const BAD = "const total = items[i + 1].price;";
const CLEAN = "export function f() {\n  return 1;\n}\n";
const BROKEN = `export function f() {\n  ${BAD}\n}\n`;

interface Reviewed {
  usageRunId?: string;
  credential?: string;
  /** A result that names no branch, as the runs saved before series. */
  legacy?: boolean;
  /** Defaults to `src/a.ts`. */
  reviewed?: string[];
}

let clock = Date.now();

/**
 * Reviews the repository's current HEAD against where it left `main`, with `src/a.ts` as committed,
 * reporting `findings` (a bare title is at line 2). Returns the saved run and the annotation.
 */
function review(home: string, repo: string, findings: (string | { title: string; line: number })[], opts: Reviewed = {}) {
  const sha = git(repo, "rev-parse", "HEAD").trim();
  const base = git(repo, "merge-base", "main", "HEAD").trim();
  const ref = git(repo, "rev-parse", "--abbrev-ref", "HEAD").trim();
  const headDir = temp("wachiman-hist-snap-");
  const files: ReviewInput["files"] = [];
  if (git(repo, "ls-tree", "--name-only", "HEAD", "--", "src/a.ts").trim()) {
    mkdirSync(join(headDir, "src"));
    writeFileSync(join(headDir, "src/a.ts"), git(repo, "show", "HEAD:src/a.ts"));
    const diff = git(repo, "diff", base, "HEAD", "--", "src/a.ts");
    files.push({
      filename: "src/a.ts",
      sha: git(repo, "rev-parse", "HEAD:src/a.ts").trim(),
      ...(diff ? { patch: diff.slice(diff.indexOf("@@")) } : {}),
    } as ReviewInput["files"][number]);
  }
  const reviewed = opts.reviewed ?? ["src/a.ts"];
  const result = {
    format: "wachiman.review-result/1",
    change: opts.legacy ? { head: { sha } } : { kind: "branch", base: { sha: base, ref: "main" }, head: { sha, ref } },
    coverage: { reviewed, expected: reviewed, skipped: [] },
    findings: findings
      .map((f) => (typeof f === "string" ? { title: f, line: 2 } : f))
      .map((f) => ({ path: "src/a.ts", ...f, topic: "bug", severity: "fix", body: "b" })),
  } as unknown as ReviewResult;
  const annotation = saveRun({
    root: historyRoot(home),
    repoDir: repo,
    input: { files, headDir } as unknown as ReviewInput,
    result,
    engineVersion: "0",
    days: 30,
    now: () => new Date(clock++),
    ...(opts.usageRunId ? { usageRunId: opts.usageRunId } : {}),
    ...(opts.credential ? { credential: opts.credential } : {}),
    warn: () => {},
  });
  return { ...readRuns(historyRoot(home), repositoryKey(repo).key, () => {}).at(-1)!, annotation };
}

/** A repository on `main` whose `src/a.ts` is `content`, and a history home. */
function setup(name: string, content: string) {
  const home = temp("wachiman-hist-home-");
  const repo = emptyRepo();
  git(repo, "remote", "add", "origin", `https://github.com/o/${name}.git`);
  commit(repo, { "src/a.ts": content }, "base");
  return { home, repo };
}

const branch = (repo: string, name: string) => git(repo, "switch", "-q", "-c", name);
const statuses = (run: { settled: { status: string }[] }) => run.settled.map((s) => s.status);

/** A file long enough for a finding at line 2 to be outside the hunk of a change near its end. */
const long = (second: string, tail = "") =>
  ["export const top = 1;", second, ...Array.from({ length: 30 }, (_, i) => `export const n${i} = ${i};`), tail].join("\n");

describe("saveRun across branches", () => {
  test("a finding of branch A does not reach a review of branch B, and still settles on A", () => {
    const { home, repo } = setup("branches", CLEAN);
    branch(repo, "branch-a");
    commit(repo, { "src/a.ts": BROKEN }, "a");
    review(home, repo, ["Reads one past the end"]);

    git(repo, "switch", "-q", "main");
    branch(repo, "branch-b");
    commit(repo, { "src/other.ts": "export {};\n" }, "b");
    const onB = review(home, repo, []);
    expect(onB).toMatchObject({ series: "branch:branch-b", settled: [], unknown: 0 });
    expect(onB.annotation).toMatchObject({ lastRun: undefined, hasRepoRuns: true });

    git(repo, "switch", "-q", "branch-a");
    commit(repo, { "src/a.ts": CLEAN }, "fix");
    expect(statuses(review(home, repo, []))).toEqual(["probably-fixed"]);
  });

  test("two branches at one commit each get their own finding", () => {
    const { home, repo } = setup("twins", BROKEN);
    branch(repo, "one");
    const one = review(home, repo, ["Reads one past the end"]);
    branch(repo, "two");
    const two = review(home, repo, ["Reads one past the end"]);
    expect(two.tracking[0]).toMatchObject({ status: "new", runs: 1 });
    expect(two.tracking[0].firstId).not.toBe(one.tracking[0].firstId);
  });

  test("runs that name no branch share one series, where only a descendant of the finding's head settles it", () => {
    const { home, repo } = setup("legacy", CLEAN);
    branch(repo, "branch-a");
    commit(repo, { "src/a.ts": BROKEN }, "a");
    review(home, repo, ["Reads one past the end"], { legacy: true });

    git(repo, "switch", "-q", "main");
    branch(repo, "branch-b");
    commit(repo, { "src/other.ts": "export {};\n" }, "b");
    const onB = review(home, repo, [], { legacy: true });
    expect(onB).toMatchObject({ settled: [], unknown: 1 });
    expect("series" in onB).toBe(false);
    expect(onB.annotation.lastRun).toBeUndefined();

    git(repo, "switch", "-q", "branch-a");
    commit(repo, { "src/a.ts": CLEAN }, "fix");
    expect(statuses(review(home, repo, [], { legacy: true }))).toEqual(["probably-fixed"]);
  });
});

describe("saveRun settles a finding on line evidence", () => {
  const found = "Reads one past the end";

  test("an amended head still settles and is still compared with", () => {
    const { home, repo } = setup("amend", CLEAN);
    branch(repo, "feat");
    commit(repo, { "src/a.ts": BROKEN }, "a");
    const first = review(home, repo, [found]);
    writeFileSync(join(repo, "src/a.ts"), CLEAN.replace("1", "2"));
    git(repo, "commit", "-q", "-a", "--amend", "-m", "fixed");
    const second = review(home, repo, []);
    expect(statuses(second)).toEqual(["probably-fixed"]);
    expect(second.annotation.lastRun?.head).toBe(first.result.change.head.sha);
  });

  test("a run of an older head than the finding's says nothing about it", () => {
    const { home, repo } = setup("order", CLEAN);
    branch(repo, "feat");
    commit(repo, { "src/a.ts": CLEAN.replace("1", "2") }, "older");
    commit(repo, { "src/a.ts": BROKEN }, "newer");
    review(home, repo, [found]);
    git(repo, "reset", "-q", "--hard", "HEAD~1");
    const older = review(home, repo, []);
    expect(older).toMatchObject({ settled: [], unknown: 1 });
    expect(older.annotation).toMatchObject({ lastRun: undefined, hasRepoRuns: true });
  });

  test("a deleted file settles although no batch reviewed it", () => {
    const { home, repo } = setup("deleted", CLEAN);
    branch(repo, "feat");
    commit(repo, { "src/a.ts": BROKEN }, "a");
    review(home, repo, [found]);
    git(repo, "rm", "-q", "src/a.ts");
    git(repo, "commit", "-q", "-m", "delete");
    expect(statuses(review(home, repo, [], { reviewed: [] }))).toEqual(["probably-fixed"]);
  });

  test("an unchanged line outside the diff is unknown; the same range again is not-repeated", () => {
    const { home, repo } = setup("outside", long(BAD));
    branch(repo, "feat");
    commit(repo, { "src/a.ts": long(BAD, "export const a = 1;") }, "a");
    review(home, repo, [found]);
    expect(statuses(review(home, repo, []))).toEqual(["not-repeated"]);
    review(home, repo, [found]);
    commit(repo, { "src/a.ts": long(BAD, "export const a = 2;") }, "b");
    expect(review(home, repo, [])).toMatchObject({ settled: [], unknown: 1 });
  });

  test("a short line follows its number through the diff: kept when another line changes, fixed when it does", () => {
    const { home, repo } = setup("short", long("i++;"));
    branch(repo, "feat");
    commit(repo, { "src/a.ts": long("i++;", "export const a = 1;") }, "a");
    review(home, repo, [found]);
    commit(repo, { "src/a.ts": `// header\n${long("i++;", "export const a = 1;")}` }, "shift");
    expect(statuses(review(home, repo, []))).toEqual(["not-repeated"]);
    review(home, repo, [{ title: found, line: 3 }]);
    commit(repo, { "src/a.ts": `// header\n${long("i--;", "export const a = 1;")}` }, "edit");
    expect(statuses(review(home, repo, []))).toEqual(["probably-fixed"]);
  });

  test("a finding follows its file through a rename since it was last seen", () => {
    const { home, repo } = setup("renamed", CLEAN);
    branch(repo, "feat");
    commit(repo, { "src/a.ts": long(BAD) }, "a");
    review(home, repo, [found]);
    git(repo, "mv", "src/a.ts", "src/b.ts");
    git(repo, "commit", "-q", "-m", "rename");
    const after = review(home, repo, [], { reviewed: [] });
    expect(after).toMatchObject({ settled: [], unknown: 1 });
  });
});

describe("saveRun when pruning fails", () => {
  test("the run stays saved, the annotation is returned, and the failure is its own warning", () => {
    const home = temp("wachiman-hist-home-");
    const repo = emptyRepo();
    git(repo, "remote", "add", "origin", "https://github.com/o/prune.git");
    commit(repo, { "src/a.ts": "export {};\n" }, "base");
    const repository = repositoryKey(repo);
    const root = historyRoot(home);
    const old = {
      format: HISTORY_RUN_FORMAT,
      savedAt: "2020-01-01T00:00:00.000Z",
      engine: { version: "0" },
      repository,
      result: {
        format: "wachiman.review-result/1",
        change: { head: { sha: "a".repeat(40), ref: "main" } },
        coverage: { reviewed: [], expected: [], skipped: [] },
        findings: [],
      },
      tracking: [{ id: "oldoldoldo", status: "new", firstId: "oldoldoldo", firstHead: "a", runs: 1, reopened: 0, titleKey: "t" }],
      settled: [],
      unknown: 0,
      unknownIds: [],
    } as any;
    writeRun(root, old);
    appendVerdict(root, repository.key, { at: "t", firstId: "oldoldoldo", verdict: "wrong" });
    const sha = git(repo, "rev-parse", "HEAD").trim();
    const headDir = temp("wachiman-hist-snap-");
    const result = {
      format: "wachiman.review-result/1",
      change: { head: { sha, ref: "main" } },
      coverage: { reviewed: [], expected: [], skipped: [] },
      findings: [],
    } as unknown as ReviewResult;
    const warnings: string[] = [];
    // The clock is read for `savedAt`, then by prune. By the second read the verdicts have been
    // loaded, so a directory put in their place then makes only the pruning throw.
    const verdicts = join(root, repository.key, "verdicts.jsonl");
    let reads = 0;
    const now = () => {
      if (++reads === 2) {
        rmSync(verdicts);
        mkdirSync(verdicts);
      }
      return new Date();
    };
    const annotation = saveRun({
      root,
      repoDir: repo,
      input: { files: [], headDir } as unknown as ReviewInput,
      result,
      engineVersion: "0",
      days: 30,
      now,
      warn: (l) => warnings.push(l),
    });
    expect(annotation.lastRun?.head).toBe("a".repeat(40));
    // The old run was removed before the verdicts cleanup failed; the new one is on disk.
    expect(readRuns(root, repository.key, () => {}).map((r) => r.result.change.head.sha)).toEqual([sha]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("history: old runs could not be pruned");
  });
});

describe("saveRun run metadata", () => {
  test("saves the provider credential with the run and leaves old runs without one", () => {
    const { home, repo } = setup("cred", "export {};\n");
    expect(review(home, repo, [], { credential: "api-key" }).credential).toBe("api-key");
    expect(review(home, repo, []).credential).toBeUndefined();
  });

  test("writes the usage run id into the run file when it is given, and leaves the field out when it is not (#372)", () => {
    const { home, repo } = setup("ids", "export {};\n");
    expect(review(home, repo, [], { usageRunId: "0c1d2e3f-live" }).usageRunId).toBe("0c1d2e3f-live");
    expect("usageRunId" in review(home, repo, [])).toBe(false);
  });
});
