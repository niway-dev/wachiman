import { describe, expect, test } from "bun:test";
import type { ReviewFile, ReviewResult } from "../engine";
import { titleKey } from "./fingerprint";
import { reconcile, replay, type TrackedFinding } from "./match";
import { HISTORY_RUN_FORMAT, type HistoryRun, type VerdictLine } from "./types";

interface F {
  path: string;
  line: number;
  title: string;
  /** The stripped text of the cited line at this head; absent = no line hash. */
  text?: string;
  topic?: string;
  severity?: string;
}
interface Step {
  head: string;
  findings: F[];
  reviewed: string[];
  /** Defaults to `reviewed`. */
  expected?: string[];
  files?: Partial<ReviewFile>[];
  /** Tracked findings (by first title) whose cited region changed. */
  changed?: string[];
  blobs?: Record<string, string>;
  /** Heads this run has no ancestry evidence for. */
  otherBranch?: string[];
  /** `change.head.ref`; absent = a run of the legacy series. */
  branch?: string;
  base?: string;
  series?: string;
  resolvePath?: (t: TrackedFinding) => string;
}

/** Runs `reconcile` on a hand-built result and appends the run it would have saved. */
function step(runs: HistoryRun[], s: Step) {
  const result = {
    format: "wachiman.review-result/1",
    change: { head: { sha: s.head, ref: s.branch }, ...(s.base ? { base: { sha: s.base } } : {}) },
    coverage: { reviewed: s.reviewed, expected: s.expected ?? s.reviewed, skipped: [] },
    findings: s.findings.map((f) => ({
      path: f.path,
      line: f.line,
      title: f.title,
      topic: f.topic ?? "bug",
      severity: f.severity ?? "fix",
      body: "b",
    })),
  } as unknown as ReviewResult;
  const textOf = new Map(s.findings.map((f) => [`${f.path}:${f.line}:${f.title}`, f.text]));
  const out = reconcile({
    open: replay(runs, new Map()).findings,
    result,
    files: (s.files ?? []).map((f) => ({ additions: 0, deletions: 0, ...f }) as ReviewFile),
    key: "k",
    fingerprint: (f) => {
      const text = textOf.get(`${f.path}:${f.line}:${f.title}`);
      return { titleKey: titleKey(f.title), lineHash: text ? `H:${text}` : undefined, lineText: text, blobSha: s.blobs?.[f.path] };
    },
    series: s.series,
    resolvePath: s.resolvePath,
    settleFinding: (_path, t, reviewed) => {
      if (!reviewed || (s.otherBranch ?? []).includes(t.lastHead)) return "unknown";
      return (s.changed ?? []).includes(t.title) ? "probably-fixed" : "not-repeated";
    },
  });
  runs.push({
    format: HISTORY_RUN_FORMAT,
    savedAt: `2026-11-0${runs.length + 1}T10:00:00.000Z`,
    engine: { version: "0" },
    repository: { key: "k", name: "k", keyedBy: "path", path: "/k" },
    result,
    tracking: out.tracking,
    settled: out.settled,
    unknown: out.unknown,
    unknownIds: out.unknownIds,
  });
  return out;
}

const A = { path: "src/a.ts", line: 2, title: "Off by one in the loop", text: "returnitems[i+1];" };

describe("reconcile", () => {
  test("a finding with no match is new", () => {
    const out = step([], { head: "h1", findings: [A], reviewed: ["src/a.ts"] });
    expect(out.tracking).toHaveLength(1);
    expect(out.tracking[0]).toMatchObject({ status: "new", runs: 1, reopened: 0, firstHead: "h1" });
    expect(out.tracking[0].firstId).toBe(out.tracking[0].id);
    expect(out.tracking[0].matchedBy).toBeUndefined();
    expect(out.settled).toEqual([]);
    expect(out.unknown).toBe(0);
  });

  test("the same line text at another line number is open, matched by line", () => {
    const runs: HistoryRun[] = [];
    const first = step(runs, { head: "h1", findings: [A], reviewed: ["src/a.ts"] });
    const out = step(runs, { head: "h2", findings: [{ ...A, line: 9, title: "A reworded complaint" }], reviewed: ["src/a.ts"] });
    expect(out.tracking[0]).toMatchObject({
      status: "open",
      matchedBy: "line",
      runs: 2,
      firstHead: "h1",
      firstId: first.tracking[0].firstId,
      reopened: 0,
    });
    expect(out.settled).toEqual([]);
  });

  test("a renamed file keeps its findings open", () => {
    const runs: HistoryRun[] = [];
    step(runs, { head: "h1", findings: [A], reviewed: ["src/a.ts"] });
    const out = step(runs, {
      head: "h2",
      findings: [{ ...A, path: "src/renamed.ts" }],
      reviewed: ["src/renamed.ts"],
      files: [{ filename: "src/renamed.ts", previous_filename: "src/a.ts" }],
    });
    expect(out.tracking[0]).toMatchObject({ status: "open", matchedBy: "line", firstHead: "h1" });
  });

  test("a reworded title on the same line is open, matched by line", () => {
    const runs: HistoryRun[] = [];
    step(runs, { head: "h1", findings: [A], reviewed: ["src/a.ts"] });
    const out = step(runs, { head: "h2", findings: [{ ...A, title: "The last element is read out of bounds" }], reviewed: ["src/a.ts"] });
    expect(out.tracking[0]).toMatchObject({ status: "open", matchedBy: "line" });
  });

  test("the same title on an edited line is open, matched by title", () => {
    const runs: HistoryRun[] = [];
    step(runs, { head: "h1", findings: [A], reviewed: ["src/a.ts"] });
    const out = step(runs, { head: "h2", findings: [{ ...A, text: "returnitems[i+2];" }], reviewed: ["src/a.ts"] });
    expect(out.tracking[0]).toMatchObject({ status: "open", matchedBy: "title" });
  });

  test("a line-hash match anywhere in the result is taken before any title match", () => {
    const runs: HistoryRun[] = [];
    const first = step(runs, { head: "h1", findings: [A], reviewed: ["src/a.ts"] });
    // The first finding shares only A's title; the second sits on A's line under another title.
    const out = step(runs, {
      head: "h2",
      findings: [
        { ...A, line: 20, text: "somethingelseentirely;" },
        { ...A, title: "A reworded complaint", line: 9 },
      ],
      reviewed: ["src/a.ts"],
    });
    expect(out.tracking.map((t) => t.status)).toEqual(["new", "open"]);
    expect(out.tracking[1]).toMatchObject({ matchedBy: "line", firstId: first.tracking[0].firstId });
  });

  test("a topic that drifts between runs on the same cited line stays open under the first id", () => {
    const runs: HistoryRun[] = [];
    const first = step(runs, { head: "h1", findings: [{ ...A, topic: "bug" }], reviewed: ["src/a.ts"] });
    const out = step(runs, {
      head: "h2",
      findings: [{ ...A, topic: "cleanup", title: "Off by one in loop bounds" }],
      reviewed: ["src/a.ts"],
    });
    expect(out.tracking[0]).toMatchObject({ status: "open", matchedBy: "line", firstId: first.tracking[0].firstId, runs: 2 });
    expect(out.settled).toEqual([]);
    // The latest topic is the one stored, and the next run still matches it.
    expect(replay(runs, new Map()).findings[0]).toMatchObject({ topic: "cleanup", firstId: first.tracking[0].firstId });
    const third = step(runs, { head: "h3", findings: [{ ...A, topic: "bug" }], reviewed: ["src/a.ts"] });
    expect(third.tracking[0]).toMatchObject({ status: "open", firstId: first.tracking[0].firstId, runs: 3 });
  });

  test("a title-only match with another topic does not match", () => {
    const runs: HistoryRun[] = [];
    step(runs, { head: "h1", findings: [A], reviewed: ["src/a.ts"] });
    const out = step(runs, { head: "h2", findings: [{ ...A, text: "returnitems[i+2];", topic: "cleanup" }], reviewed: ["src/a.ts"] });
    expect(out.tracking[0].status).toBe("new");
    expect(out.settled).toHaveLength(1);
  });

  test("a different topic or path never matches", () => {
    const runs: HistoryRun[] = [];
    step(runs, { head: "h1", findings: [A], reviewed: ["src/a.ts", "src/b.ts"] });
    const out = step(runs, {
      head: "h2",
      findings: [
        { ...A, text: undefined, topic: "security" },
        { ...A, path: "src/b.ts" },
      ],
      reviewed: ["src/a.ts", "src/b.ts"],
    });
    expect(out.tracking.map((t) => t.status)).toEqual(["new", "new"]);
  });

  test("absent, file reviewed, region changed: probably-fixed", () => {
    const runs: HistoryRun[] = [];
    const first = step(runs, { head: "h1", findings: [A], reviewed: ["src/a.ts"] });
    const out = step(runs, { head: "h2", findings: [], reviewed: ["src/a.ts"], changed: [A.title] });
    expect(out.tracking).toEqual([]);
    expect(out.settled).toEqual([
      { firstId: first.tracking[0].firstId, status: "probably-fixed", path: "src/a.ts", line: 2, title: A.title, lastHead: "h1" },
    ]);
    expect(out.unknown).toBe(0);
  });

  test("absent, file reviewed, region unchanged: not-repeated", () => {
    const runs: HistoryRun[] = [];
    step(runs, { head: "h1", findings: [A], reviewed: ["src/a.ts"] });
    const out = step(runs, { head: "h2", findings: [], reviewed: ["src/a.ts"] });
    expect(out.settled.map((s) => s.status)).toEqual(["not-repeated"]);
  });

  test("absent on a head that does not descend from the finding's last head: unknown, not settled", () => {
    const runs: HistoryRun[] = [];
    const first = step(runs, { head: "h1", findings: [A], reviewed: ["src/a.ts"] });
    const out = step(runs, { head: "h2", findings: [], reviewed: ["src/a.ts"], changed: [A.title], otherBranch: ["h1"] });
    expect(out.settled).toEqual([]);
    expect(out.unknownIds).toEqual([first.tracking[0].firstId]);
    // Back on the finding's own line of history it settles normally.
    const back = step(runs, { head: "h3", findings: [], reviewed: ["src/a.ts"], changed: [A.title] });
    expect(back.settled.map((s) => s.status)).toEqual(["probably-fixed"]);
  });

  test("absent, file not in coverage.reviewed: unknown, counted", () => {
    const runs: HistoryRun[] = [];
    const first = step(runs, { head: "h1", findings: [A], reviewed: ["src/a.ts"] });
    // The file was expected but skipped (quota, scope) ...
    const skipped = step(runs, { head: "h2", findings: [], reviewed: ["src/other.ts"], changed: [A.title] });
    expect(skipped.settled).toEqual([]);
    expect(skipped.unknown).toBe(1);
    expect(skipped.unknownIds).toEqual([first.tracking[0].firstId]);
    // ... or it left the change entirely.
    const gone = step(runs, { head: "h3", findings: [], reviewed: [] });
    expect(gone.settled).toEqual([]);
    expect(gone.unknown).toBe(1);
    expect(replay(runs, new Map()).findings[0].status).toBe("unknown");
    // ... or the model named a file that was not in its scope.
    const outOfScope = step(runs, { head: "h4", findings: [], reviewed: ["src/a.ts"], expected: ["src/b.ts"] });
    expect(outOfScope.settled).toEqual([]);
    expect(outOfScope.unknown).toBe(1);
  });

  test("a line-0 finding matches by title only and is probably-fixed when the blob changed", () => {
    const runs: HistoryRun[] = [];
    const whole = { path: "src/a.ts", line: 0, title: "The module has no error handling" };
    step(runs, { head: "h1", findings: [whole], reviewed: ["src/a.ts"], blobs: { "src/a.ts": "blob1" } });
    const again = step(runs, {
      head: "h2",
      findings: [{ ...whole, text: "ignoredbecauseline0" }],
      reviewed: ["src/a.ts"],
      blobs: { "src/a.ts": "blob1" },
    });
    expect(again.tracking[0]).toMatchObject({ status: "open", matchedBy: "title" });
    const fixed = step(runs, { head: "h3", findings: [], reviewed: ["src/a.ts"], changed: [whole.title], blobs: { "src/a.ts": "blob2" } });
    expect(fixed.settled.map((s) => s.status)).toEqual(["probably-fixed"]);
  });

  test("a settled finding that matches again is open with reopened 1", () => {
    const runs: HistoryRun[] = [];
    step(runs, { head: "h1", findings: [A], reviewed: ["src/a.ts"] });
    step(runs, { head: "h2", findings: [], reviewed: ["src/a.ts"], changed: [A.title] });
    expect(replay(runs, new Map()).findings[0].status).toBe("probably-fixed");
    const out = step(runs, { head: "h3", findings: [A], reviewed: ["src/a.ts"] });
    expect(out.tracking[0]).toMatchObject({ status: "open", reopened: 1, runs: 2, firstHead: "h1" });
    expect(out.settled).toEqual([]);
    // A settled finding that stays absent is not settled again, nor counted unknown.
    const runs2: HistoryRun[] = [];
    step(runs2, { head: "h1", findings: [A], reviewed: ["src/a.ts"] });
    step(runs2, { head: "h2", findings: [], reviewed: ["src/a.ts"], changed: [A.title] });
    const quiet = step(runs2, { head: "h3", findings: [], reviewed: [] });
    expect(quiet.settled).toEqual([]);
    expect(quiet.unknown).toBe(0);
  });

  test("one old finding satisfies at most one new finding", () => {
    const runs: HistoryRun[] = [];
    step(runs, { head: "h1", findings: [A], reviewed: ["src/a.ts"] });
    const out = step(runs, {
      head: "h2",
      findings: [
        { ...A, line: 5, text: undefined },
        { ...A, line: 8, text: undefined },
      ],
      reviewed: ["src/a.ts"],
    });
    expect(out.tracking.map((t) => t.status)).toEqual(["open", "new"]);
  });

  test("the series is part of a new finding's id", () => {
    const id = (series?: string) => step([], { head: "h1", findings: [A], reviewed: ["src/a.ts"], series }).tracking[0].firstId;
    expect(id("branch:a")).not.toBe(id("branch:b"));
    expect(id("legacy:repo")).toBe(id());
  });

  test("a resolved path is used both to match and to settle", () => {
    const runs: HistoryRun[] = [];
    step(runs, { head: "h1", findings: [A, { ...A, line: 30, title: "Second", text: "another();" }], reviewed: ["src/a.ts"] });
    const out = step(runs, {
      head: "h2",
      findings: [{ ...A, path: "src/moved.ts" }],
      reviewed: ["src/moved.ts"],
      resolvePath: () => "src/moved.ts",
    });
    expect(out.tracking[0]).toMatchObject({ status: "open", matchedBy: "line" });
    expect(out.settled).toMatchObject([{ title: "Second", path: "src/moved.ts", status: "not-repeated" }]);
  });

  test("severity and confidence are not identity", () => {
    const runs: HistoryRun[] = [];
    step(runs, { head: "h1", findings: [{ ...A, severity: "fix" }], reviewed: ["src/a.ts"] });
    const out = step(runs, { head: "h2", findings: [{ ...A, severity: "consider" }], reviewed: ["src/a.ts"] });
    expect(out.tracking[0].status).toBe("open");
    expect(replay(runs, new Map()).findings[0].severity).toBe("consider");
  });
});

describe("replay", () => {
  test("replays three runs and a verdict into the state the listing shows", () => {
    const B = { path: "src/b.ts", line: 4, title: "Unchecked cast", text: "constx=y asT;" };
    const C = { path: "src/c.ts", line: 7, title: "Missing await", text: "save(record);" };
    const runs: HistoryRun[] = [];
    const r1 = step(runs, { head: "h1", findings: [A, B], reviewed: ["src/a.ts", "src/b.ts"] });
    step(runs, { head: "h2", findings: [A, C], reviewed: ["src/a.ts", "src/b.ts", "src/c.ts"], changed: [B.title] });
    step(runs, { head: "h3", findings: [A], reviewed: ["src/a.ts"] });
    const idA = r1.tracking[0].firstId;
    const idB = r1.tracking[1].firstId;
    const verdict: VerdictLine = { at: "t", firstId: idB, verdict: "wrong" };
    const state = replay(runs, new Map([[idB, verdict]]));
    const byTitle = Object.fromEntries(state.findings.map((f) => [f.title, f]));
    expect(byTitle[A.title]).toMatchObject({ firstId: idA, status: "open", firstHead: "h1", lastHead: "h3", runs: 3 });
    expect(byTitle[B.title]).toMatchObject({ status: "probably-fixed", firstHead: "h1", lastHead: "h1", runs: 1, verdict });
    // C was absent at h3 in a run that did not review its file.
    expect(byTitle[C.title]).toMatchObject({ status: "unknown", firstHead: "h2", lastHead: "h2", runs: 1 });
    expect(state.findings.map((f) => f.title)).toEqual([A.title, B.title, C.title]);
    expect(state.counts).toEqual({ correct: 0, partial: 0, wrong: 1, unjudged: 2 });
  });
});

describe("replay across series", () => {
  const found = { head: "a1", branch: "a", findings: [A], reviewed: ["src/a.ts"] };
  // `step` reconciles against every run, as runs saved before series did: that is what gets them here.
  const elsewhere = { head: "b1", branch: "b", findings: [], reviewed: ["src/a.ts"] };

  test("a run of another series cannot settle a finding", () => {
    const runs: HistoryRun[] = [];
    step(runs, found);
    expect(step(runs, { ...elsewhere, changed: [A.title] }).settled).toHaveLength(1);
    expect(replay(runs, new Map()).findings.map((f) => f.status)).toEqual(["open"]);
  });

  test("a run of another series cannot turn a finding unknown", () => {
    const runs: HistoryRun[] = [];
    step(runs, found);
    expect(step(runs, { ...elsewhere, reviewed: [] }).unknownIds).toHaveLength(1);
    expect(replay(runs, new Map()).findings.map((f) => f.status)).toEqual(["open"]);
  });

  test("one row per first id; a series that has seen it can settle it", () => {
    const runs: HistoryRun[] = [];
    step(runs, { ...found, base: "base1" });
    step(runs, { head: "b1", branch: "b", base: "base2", findings: [A], reviewed: ["src/a.ts"] });
    expect(replay(runs, new Map()).findings).toMatchObject([{ status: "open", runs: 2, lastBaseSha: "base2" }]);
    step(runs, { head: "b2", branch: "b", findings: [], reviewed: ["src/a.ts"], changed: [A.title] });
    expect(replay(runs, new Map()).findings.map((f) => f.status)).toEqual(["probably-fixed"]);
  });
});

describe("replay of a first id two series share", () => {
  test.each([["settled"], ["unknownIds"]])("a run's %s does not apply to a row another series reported last", (kind) => {
    const runs: HistoryRun[] = [];
    const found: F = { path: "a.ts", line: 2, title: "Off by one" };
    const id = step(runs, { head: "a1", branch: "a", findings: [found], reviewed: ["a.ts"] }).tracking[0].firstId;
    step(runs, { head: "b1", branch: "b", findings: [], reviewed: [] });
    // As a run saved before series did: branch b reported the finding under the id of branch a.
    Object.assign(runs[1], {
      result: { ...runs[0].result, change: { head: { sha: "b1", ref: "b" } } },
      tracking: runs[0].tracking.map((t) => ({ ...t, status: "open", runs: 2 })),
      unknownIds: [],
    });
    step(runs, { head: "a2", branch: "a", findings: [], reviewed: [] });
    Object.assign(
      runs[2],
      kind === "settled"
        ? {
            settled: [{ firstId: id, status: "probably-fixed", path: "a.ts", line: 2, title: found.title, lastHead: "a1" }],
            unknownIds: [],
          }
        : { settled: [], unknownIds: [id] },
    );
    expect(replay(runs, new Map()).findings).toMatchObject([{ firstId: id, status: "open", lastHead: "b1" }]);
  });
});

describe("replay robustness", () => {
  test("a run without settled or unknownIds does not throw", () => {
    const runs: HistoryRun[] = [];
    step(runs, { head: "h1", findings: [{ path: "a.ts", line: 1, title: "t", text: "x" }], reviewed: ["a.ts"] });
    delete (runs[0] as any).settled;
    delete (runs[0] as any).unknownIds;
    expect(replay(runs, new Map()).findings).toHaveLength(1);
  });
});
