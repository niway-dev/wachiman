import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ReviewInput, ReviewResult } from "../engine";
import { spawnGit, type GitResult, type GitRunner } from "../evidence";
import { commit, emptyRepo, git, removeTempRepos } from "../../test/support/temp-repo";
import { buildReport } from "../memory/report";
import { refreshIndex } from "../store";
import { historyRoot, saveRun } from "./index";
import { replay } from "./match";
import { appendVerdict, readRuns, readVerdicts, repositoryKey, writeRun } from "./store";
import { HISTORY_RUN_FORMAT, type HistoryRun } from "./types";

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
  /** The one file of the review. Defaults to `src/a.ts`. */
  path?: string;
  /** The branch to review, checked out or not, as a parallel worktree does. Defaults to the checked-out one. */
  at?: string;
  /** The base of the range. Defaults to where the branch left `main`. */
  base?: string;
  /** Defaults to `path`. */
  reviewed?: string[];
  git?: GitRunner;
}

let clock = Date.now();

/**
 * Reviews a branch of the repository with its one file as committed, reporting `findings` (a bare
 * title is at line 2). Returns the saved run and the annotation.
 */
function review(home: string, repo: string, findings: (string | { title: string; line: number })[], opts: Reviewed = {}) {
  const path = opts.path ?? "src/a.ts";
  const ref = opts.at ?? git(repo, "rev-parse", "--abbrev-ref", "HEAD").trim();
  const sha = git(repo, "rev-parse", ref).trim();
  const base = git(repo, "rev-parse", opts.base ?? git(repo, "merge-base", "main", sha).trim()).trim();
  const headDir = temp("wachiman-hist-snap-");
  const files: ReviewInput["files"] = [];
  if (git(repo, "ls-tree", "--name-only", sha, "--", path).trim()) {
    mkdirSync(dirname(join(headDir, path)), { recursive: true });
    writeFileSync(join(headDir, path), git(repo, "show", `${sha}:${path}`));
    const diff = git(repo, "diff", base, sha, "--", path);
    files.push({
      filename: path,
      sha: git(repo, "rev-parse", `${sha}:${path}`).trim(),
      ...(diff ? { patch: diff.slice(diff.indexOf("@@")) } : {}),
    } as ReviewInput["files"][number]);
  }
  const reviewed = opts.reviewed ?? [path];
  const result = {
    format: "wachiman.review-result/1",
    provider: { model: "m" },
    change: opts.legacy ? { head: { sha } } : { kind: "branch", base: { sha: base, ref: "main" }, head: { sha, ref } },
    coverage: { reviewed, expected: reviewed, skipped: [] },
    findings: findings
      .map((f) => (typeof f === "string" ? { title: f, line: 2 } : f))
      .map((f) => ({ path, ...f, topic: "bug", severity: "fix", body: "b" })),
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
    ...(opts.git ? { git: opts.git } : {}),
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
    const first = review(home, repo, [found]);
    git(repo, "mv", "src/a.ts", "src/b.ts");
    git(repo, "commit", "-q", "-m", "rename");
    const after = review(home, repo, [found], { path: "src/b.ts" });
    expect(after.tracking[0]).toMatchObject({ status: "open", firstId: first.tracking[0].firstId });
    expect(after).toMatchObject({ settled: [], unknown: 0 });
  });
});

describe("saveRun settles nothing when the evidence is ambiguous", () => {
  const found = "Reads one past the end";
  const others = Array.from({ length: 40 }, (_, i) => `export const other${i} = "${i}";`).join("\n");
  /** `git`, except that the calls `broken` picks give `answer`. */
  const faulty =
    (broken: (args: string[]) => boolean, answer: GitResult): GitRunner =>
    (args, opts) =>
      broken(args) ? answer : spawnGit(args, opts);
  const timedOut: GitResult = { status: null, stdout: "", stderr: "", error: "ETIMEDOUT", timedOut: true };

  /** A finding reported on `src/a.ts` at `feat`, then the file removed with `after` put in place. */
  function removed(name: string, before: string, after: Record<string, string>, opts: { git?: GitRunner; line?: number } = {}) {
    const { home, repo } = setup(name, CLEAN);
    commit(repo, { "src/old.ts": "export const kept = 1;\n" }, "old");
    branch(repo, "feat");
    commit(repo, { "src/a.ts": before }, "a");
    review(home, repo, [{ title: found, line: opts.line ?? 2 }]);
    git(repo, "rm", "-q", "src/a.ts");
    commit(repo, after, "remove");
    return review(home, repo, [], { reviewed: [], ...(opts.git ? { git: opts.git } : {}) });
  }

  const APPENDED = { "src/old.ts": `export const kept = 1;\n${BAD}\n` };
  const ADDED = { "src/b.ts": "export const b = 1;\n" };

  test.each([
    ["moved into a new file that git does not call a rename", BROKEN, { "src/b.ts": `${others}\n  ${BAD}\n` }, 2],
    ["moved into a file that was already there", BROKEN, APPENDED, 2],
    ["holding a short line, moved into a file that was already there", long("i++;"), { "src/old.ts": "export const kept = 1;\ni++;\n" }, 2],
    ["cited as a whole, moved into a file that was already there", BROKEN, APPENDED, 0],
    ["cited past its end, moved into a file that was already there", BROKEN, APPENDED, 99],
    ["cited as a whole, while a file was added", BROKEN, ADDED, 0],
    [
      "of short lines only, cited as a whole, moved into a file that was already there",
      "i++;\n}\n",
      { "src/old.ts": "export const kept = 1;\ni++;\n" },
      0,
    ],
  ])("a removed file %s is unknown", (_, before, after, line) => {
    expect(removed("moved", before, after, { line })).toMatchObject({ settled: [], unknown: 1 });
  });

  test.each([
    ["whose cited line no new content holds", BROKEN, ADDED, 2],
    ["whose short cited line no new content holds", long("i++;"), ADDED, 2],
    ["cited as a whole, with nothing added", BROKEN, {}, 0],
    ["cited as a whole, with only short and unrelated lines added elsewhere", BROKEN, { "src/old.ts": "export const kept = 1;\n}\n" }, 0],
  ])("a removed file %s is probably fixed", (_, before, after, line) => {
    expect(statuses(removed("gone", before, after, { line }))).toEqual(["probably-fixed"]);
  });

  test.each([
    ["the rename lookup fails", BROKEN, (args: string[]) => args.includes("--name-status")],
    ["the content lookup fails", BROKEN, (args: string[]) => args.includes("--no-renames")],
    ["the old content of a short line cannot be read", long("i++;"), (args: string[]) => args[0] === "cat-file" && args[1] === "blob"],
  ])("a removed file is unknown when %s", (_, before, broken) => {
    expect(removed("lookup", before, {}, { git: faulty(broken, timedOut) })).toMatchObject({ settled: [], unknown: 1 });
  });

  test.each([
    ["does not know the commit", { status: 128, stdout: "", stderr: "fatal: bad object" }],
    ["times out", timedOut],
  ])("a head whose order git %s settles nothing and is not the last run", (_, answer) => {
    const { home, repo } = setup("unordered", CLEAN);
    branch(repo, "feat");
    commit(repo, { "src/a.ts": BROKEN }, "a");
    review(home, repo, [found]);
    commit(repo, { "src/a.ts": CLEAN }, "fix");
    const next = review(home, repo, [], { git: faulty((args) => args[0] === "merge-base", answer) });
    expect(next).toMatchObject({ settled: [], unknown: 1 });
    expect(next.annotation.lastRun).toBeUndefined();
  });

  test("the surviving copy of two identical adjacent lines is not fixed by the other's removal", () => {
    const { home, repo } = setup("adjacent", CLEAN);
    branch(repo, "feat");
    commit(repo, { "src/a.ts": long("i++;\ni++;") }, "a");
    review(home, repo, [found]);
    commit(repo, { "src/a.ts": long("i++;") }, "drop one");
    expect(review(home, repo, [])).toMatchObject({ settled: [], unknown: 1 });
  });

  test("a unique cited line that gains a copy far down the file is unknown, not not-repeated", () => {
    const { home, repo } = setup("copied", long(BAD));
    branch(repo, "feat");
    const first = commit(repo, { "src/a.ts": long(BAD, "export const a = 1;") }, "a");
    review(home, repo, [found]);
    commit(repo, { "src/a.ts": long(BAD, `  ${BAD}`) }, "copy");
    expect(review(home, repo, [], { base: first })).toMatchObject({ settled: [], unknown: 1 });
  });
});

describe("stacked branches and parallel runs", () => {
  /** 30 lines of `src/tabs.ts`, with `lines` (1-based) put in place of the fillers. */
  const tabs = (lines: Record<number, string>) =>
    Array.from({ length: 30 }, (_, i) => lines[i + 1] ?? `const filler${i + 1} = ${i + 1};`).join("\n") + "\n";
  const REPEATED = "  tabs.push(active);";
  const L1 = { 2: REPEATED, 6: REPEATED, 10: "  tabs.splice(index, 1);" };
  const L2 = { ...L1, 20: "const twenty = true;" };
  const L3 = { ...L2, 25: "const twentyFive = true;" };

  /** `main -> L1 -> L2 -> L3`, and `other` off `main`. */
  function stack() {
    const repoAndHome = setup("stack", "export {};\n");
    const { repo } = repoAndHome;
    commit(repo, { "src/tabs.ts": tabs({}) }, "tabs");
    for (const [name, lines] of [
      ["L1", L1],
      ["L2", L2],
      ["L3", L3],
    ] as const) {
      branch(repo, name);
      commit(repo, { "src/tabs.ts": tabs(lines) }, name);
    }
    git(repo, "switch", "-q", "main");
    branch(repo, "other");
    commit(repo, { "src/other.ts": "export const other = 1;\n" }, "other");
    return repoAndHome;
  }

  const reviews = {
    L1: (home: string, repo: string) =>
      review(
        home,
        repo,
        [
          { title: "Pushes the tab twice", line: 2 },
          { title: "Splices without a bounds check", line: 10 },
        ],
        {
          at: "L1",
          path: "src/tabs.ts",
        },
      ),
    L2: (home: string, repo: string) => review(home, repo, [], { at: "L2", base: "L1", path: "src/tabs.ts" }),
    L3: (home: string, repo: string) =>
      review(home, repo, [{ title: "Flag is never read", line: 25 }], { at: "L3", base: "L2", path: "src/tabs.ts" }),
    other: (home: string, repo: string) => review(home, repo, [{ title: "Unused export", line: 1 }], { at: "other", path: "src/other.ts" }),
  };

  test.each([
    ["L3", "L1", "L2", "other"],
    ["other", "L1", "L2", "L3"],
  ] as const)("a stack and a divergent branch stay apart when saved %s, %s, %s, %s", (first, second, third, fourth) => {
    const order = [first, second, third, fourth];
    const { home, repo } = stack();
    const saved = new Map(order.map((name) => [name, reviews[name](home, repo)]));

    const l2 = saved.get("L2")!;
    expect(l2).toMatchObject({ settled: [], unknown: 0 });
    expect(l2.annotation).toMatchObject({ lastRun: undefined, hasRepoRuns: true });

    const key = repositoryKey(repo).key;
    const runs = readRuns(historyRoot(home), key, () => {});
    const state = replay(runs, readVerdicts(historyRoot(home), key)).findings;
    expect(state.map((f) => f.status)).toEqual(["open", "open", "open", "open"]);

    const report = buildReport({ runs, verdicts: new Map(), files: undefined, use: { known: true, used: {} } });
    expect(report.total).toMatchObject({ comments: 4, outcomes: { fixed: 0, unjudged: 4 } });

    const db = new Database(refreshIndex(home, () => {}).path, { readonly: true });
    const rows = db.query("SELECT first_id, status FROM findings").all() as { first_id: string; status: string }[];
    db.close();
    expect(new Set(rows.map((r) => r.first_id)).size).toBe(4);
    expect(rows.map((r) => r.status)).toEqual(["open", "open", "open", "open"]);
  });

  test("a repeated cited line: unknown when untouched, not-repeated when re-indented, probably-fixed when edited", () => {
    const { home, repo } = setup("repeated", "export {};\n");
    commit(repo, { "src/tabs.ts": tabs({ 2: REPEATED, 6: REPEATED }) }, "tabs");
    branch(repo, "L1");
    const step = (lines: Record<number, string>, message: string) => commit(repo, { "src/tabs.ts": tabs(lines) }, message);
    const first = { 2: REPEATED, 6: REPEATED, 15: "const fifteen = true;" };
    const found = step(first, "one");
    const run1 = review(home, repo, [{ title: "Pushes the tab twice", line: 2 }], { path: "src/tabs.ts" });
    // Repeated, so there is no line text to search for: the diff is the evidence.
    expect(replay([run1], new Map()).findings[0].lineText).toBeUndefined();

    const second = { ...first, 20: "const twenty = true;" };
    const untouched = step(second, "two");
    expect(review(home, repo, [], { path: "src/tabs.ts", base: found })).toMatchObject({ settled: [], unknown: 1 });

    // Wrapping line 2 in a block moves it to line 3, indented.
    const wrapped = tabs(second).replace(REPEATED, `  if (ok) {\n  ${REPEATED}\n  }`);
    const wrappedHead = commit(repo, { "src/tabs.ts": wrapped }, "three");
    expect(statuses(review(home, repo, [], { path: "src/tabs.ts", base: untouched }))).toEqual(["not-repeated"]);

    // `not-repeated` stays settled until the finding is reported again.
    const again = review(home, repo, [{ title: "Pushes the tab twice", line: 3 }], { path: "src/tabs.ts", base: untouched });
    expect(again.tracking[0]).toMatchObject({ status: "open", reopened: 1 });
    commit(repo, { "src/tabs.ts": wrapped.replace("push(active)", "push(next)") }, "four");
    expect(statuses(review(home, repo, [], { path: "src/tabs.ts", base: wrappedHead }))).toEqual(["probably-fixed"]);
  });

  test("a file added and deleted on the branch settles, though it is in no diff of the branch", () => {
    const { home, repo } = setup("added", CLEAN);
    branch(repo, "L1");
    commit(repo, { "src/new.ts": BROKEN }, "add");
    review(home, repo, ["Reads one past the end"], { path: "src/new.ts" });
    git(repo, "rm", "-q", "src/new.ts");
    git(repo, "commit", "-q", "-m", "delete");
    expect(statuses(review(home, repo, [], { reviewed: [] }))).toEqual(["probably-fixed"]);
  });

  test("a finding about a file that was already deleted is not fixed by the file staying deleted", () => {
    const { home, repo } = setup("removal", CLEAN);
    branch(repo, "L1");
    git(repo, "rm", "-q", "src/a.ts");
    git(repo, "commit", "-q", "-m", "delete");
    review(home, repo, [{ title: "Removing this file breaks its importers", line: 0 }]);
    expect(review(home, repo, [], { reviewed: [] })).toMatchObject({ settled: [], unknown: 1 });
  });

  test("runs saved before series cannot settle or cloud another branch's finding, in history, dashboard or memory report", () => {
    const { home, repo } = setup("legacy-replay", CLEAN);
    const root = historyRoot(home);
    const repository = repositoryKey(repo);
    const finding = (title: string) => ({ path: "src/a.ts", line: 2, title, topic: "bug", severity: "fix", body: "b" });
    const tracked = (id: string) => ({ id, status: "new", firstId: id, firstHead: "h1", runs: 1, reopened: 0, titleKey: id });
    const legacy = (day: number, ref: string, head: string, extra: object) =>
      writeRun(root, {
        format: HISTORY_RUN_FORMAT,
        savedAt: new Date(Date.now() - (3 - day) * 60_000).toISOString(),
        engine: { version: "0" },
        repository,
        result: {
          format: "wachiman.review-result/1",
          provider: { model: "m" },
          change: { head: { sha: head.repeat(40), ref } },
          coverage: { reviewed: ["src/a.ts"], expected: ["src/a.ts"], skipped: [] },
          findings: [],
        },
        tracking: [],
        settled: [],
        unknown: 0,
        unknownIds: [],
        ...extra,
      } as unknown as HistoryRun);
    legacy(1, "layer-1", "a", {
      result: {
        format: "wachiman.review-result/1",
        provider: { model: "m" },
        change: { head: { sha: "a".repeat(40), ref: "layer-1" } },
        coverage: { reviewed: ["src/a.ts"], expected: ["src/a.ts"], skipped: [] },
        findings: [finding("Fixed on the layer above"), finding("Not read on the layer above")],
      },
      tracking: [tracked("aaaaaaaaaa"), tracked("bbbbbbbbbb")],
    });
    legacy(2, "layer-2", "b", {
      settled: [{ firstId: "aaaaaaaaaa", status: "probably-fixed", path: "src/a.ts", line: 2, title: "Fixed", lastHead: "a".repeat(40) }],
      unknown: 1,
      unknownIds: ["bbbbbbbbbb"],
    });

    const runs = readRuns(root, repository.key, () => {});
    expect(runs.map((r) => r.series)).toEqual([undefined, undefined]);
    expect(replay(runs, new Map()).findings.map((f) => f.status)).toEqual(["open", "open"]);

    const cli = Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "cli.ts"), "history", "--json", "--repo-dir", repo], {
      env: { PATH: process.env.PATH ?? "", HOME: home, WACHIMAN_HOME: home },
    });
    const listed = JSON.parse(cli.stdout.toString()).repositories[0].findings as { status: string }[];
    expect(listed.map((f) => f.status)).toEqual(["open", "open"]);

    const report = buildReport({ runs, verdicts: new Map(), files: undefined, use: { known: true, used: {} } });
    expect(report.total.outcomes).toMatchObject({ fixed: 0, unjudged: 2 });

    const db = new Database(refreshIndex(home, () => {}).path, { readonly: true });
    const rows = db.query("SELECT status FROM findings").all() as { status: string }[];
    db.close();
    expect(rows.map((r) => r.status)).toEqual(["open", "open"]);
  });
});

describe("saveRun when pruning fails", () => {
  test("the run stays saved, the annotation is returned, and the failure is its own warning", () => {
    const home = temp("wachiman-hist-home-");
    const repo = emptyRepo();
    git(repo, "remote", "add", "origin", "https://github.com/o/prune.git");
    const earlier = commit(repo, { "src/a.ts": "export {};\n" }, "base");
    commit(repo, { "src/a.ts": "export const next = 1;\n" }, "next");
    const repository = repositoryKey(repo);
    const root = historyRoot(home);
    const old = {
      format: HISTORY_RUN_FORMAT,
      savedAt: "2020-01-01T00:00:00.000Z",
      engine: { version: "0" },
      repository,
      result: {
        format: "wachiman.review-result/1",
        change: { head: { sha: earlier, ref: "main" } },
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
    expect(annotation.lastRun?.head).toBe(earlier);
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
