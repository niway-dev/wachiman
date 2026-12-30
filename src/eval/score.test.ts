import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCompareReport, formatCompareTerminal } from "./compare";
import { addArmRun, claimCell, completeCell, createEvalRun, evalDatabasePath, openEvalDatabase, recordRunCell } from "./store";
import { findingFingerprint, scoreEvalRun, type ScoreArm, type ScoreCellRow, type ScoreJudgmentRow, type ScoreVerdictRow } from "./score";
import { EVAL_CASES_FORMAT, type EvalSuite } from "./types";

const temps: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "wachiman-eval-score-"));
  temps.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const suite: EvalSuite = {
  format: EVAL_CASES_FORMAT,
  cases: [
    {
      id: "bug-1",
      kind: "bug",
      head: "h1",
      split: "dev",
      bugs: [
        { id: "b1", description: "bug one" },
        { id: "b2", description: "blocker bug", minSeverity: "blocker" },
      ],
    },
    { id: "healthy-1", kind: "healthy", head: "h2", split: "dev" },
    { id: "healthy-2", kind: "healthy", head: "h2b", split: "dev" },
    { id: "holdout-bug", kind: "bug", head: "h3", split: "holdout", bugs: [{ id: "hb", description: "held out" }] },
    { id: "holdout-healthy", kind: "healthy", head: "h4", split: "holdout" },
  ],
};

const arms: ScoreArm[] = [
  { name: "base", provider: "opencode-free", model: "free", order: 0 },
  { name: "cand", provider: "opencode", model: "deepseek", order: 1 },
];

function result(
  caseId: string,
  index: number,
  findings: { severity: string; path?: string; line?: number; topic?: string; title?: string }[] = [],
) {
  return JSON.stringify({
    format: "wachiman.review-result/2",
    findings: findings.map((finding) => ({
      path: finding.path ?? "src/a.ts",
      line: finding.line ?? 1,
      severity: finding.severity,
      topic: finding.topic ?? "bug",
      title: finding.title ?? `finding ${caseId} ${index}`,
      body: "body",
    })),
  });
}

function cell(armName: string, caseId: string, runIndex: number, cacheId: number, overrides: Partial<ScoreCellRow> = {}): ScoreCellRow {
  return {
    cacheId,
    armName,
    caseId,
    runIndex,
    status: "complete",
    resultJson: result(caseId, cacheId),
    costUsd: 0.01,
    costKnown: true,
    durationMs: 10,
    ...overrides,
  };
}

function judgment(cacheId: number, bugId: string, caught: boolean, severity = "fix"): ScoreJudgmentRow {
  return {
    cacheId,
    bugId,
    caught,
    matchedFindingIndex: caught ? 0 : null,
    matchedSeverity: caught ? severity : null,
    rationale: "because",
  };
}

describe("scoreEvalRun recall", () => {
  test("uses majority > measured_runs / 2, computes min/max/mean/spread, and enforces minSeverity", () => {
    const cells = [
      cell("base", "bug-1", 1, 1, { resultJson: result("bug-1", 1, [{ severity: "fix" }, { severity: "fix" }]) }),
      cell("base", "bug-1", 2, 2, { resultJson: result("bug-1", 2, [{ severity: "fix" }]) }),
      cell("base", "bug-1", 3, 3, { resultJson: result("bug-1", 3, [{ severity: "fix" }]) }),
      cell("cand", "bug-1", 1, 11, { resultJson: result("bug-1", 11, [{ severity: "fix" }]) }),
      cell("cand", "bug-1", 2, 12, { resultJson: result("bug-1", 12, [{ severity: "fix" }]) }),
      cell("cand", "bug-1", 3, 13, { resultJson: result("bug-1", 13, [{ severity: "fix" }]) }),
    ];
    const judgments: ScoreJudgmentRow[] = [
      judgment(1, "b1", true),
      judgment(2, "b1", true),
      judgment(3, "b1", false),
      judgment(1, "b2", true, "fix"),
      judgment(2, "b2", true, "fix"),
      judgment(3, "b2", true, "fix"),
      judgment(11, "b1", true),
      judgment(12, "b1", true),
      judgment(13, "b1", true),
      judgment(11, "b2", true, "blocker"),
      judgment(12, "b2", true, "blocker"),
      judgment(13, "b2", false),
    ];
    const score = scoreEvalRun(suite, arms, cells, judgments, []);
    const base = score.splits.dev.arms[0]!;
    expect(base.recall.totalBugs).toBe(2);
    expect(base.recall.caughtBugs).toBe(1);
    expect(base.recall.perRun).toMatchObject({ values: [0.5, 0.5, 0], min: 0, max: 0.5, mean: 1 / 3, spread: 0.5 });
    expect(base.misses).toEqual([{ caseId: "bug-1", missedBugIds: ["b2"] }]);
    const cand = score.splits.dev.arms[1]!;
    expect(cand.recall.caughtBugs).toBe(2);
    expect(cand.recall.perRun).toMatchObject({ values: [1, 1, 0.5], min: 0.5, max: 1, mean: 5 / 6, spread: 0.5 });
  });

  test("human bug verdicts override judged caught and missed", () => {
    const cells = [cell("base", "bug-1", 1, 1), cell("base", "bug-1", 2, 2)];
    const judgments = [judgment(1, "b1", true), judgment(2, "b1", true)];
    const verdicts: ScoreVerdictRow[] = [
      { caseId: "bug-1", targetKind: "bug", targetKey: "b1", verdict: "missed" },
      { caseId: "bug-1", targetKind: "bug", targetKey: "b2", verdict: "caught" },
    ];
    const score = scoreEvalRun(suite, [arms[0]!], cells, judgments, verdicts);
    const base = score.splits.dev.arms[0]!;
    expect(base.recall.caughtBugs).toBe(1);
    expect(base.misses).toEqual([{ caseId: "bug-1", missedBugIds: ["b1"] }]);
  });
});

describe("scoreEvalRun not_measured, noise and verdicts", () => {
  test("excludes not_measured cells from misses and from the denominator", () => {
    const cells = [
      cell("base", "bug-1", 1, 1),
      cell("base", "bug-1", 2, 2, { status: "not_measured", resultJson: null }),
      cell("cand", "bug-1", 1, 3, { status: "not_measured", resultJson: null }),
      cell("cand", "bug-1", 2, 4, { status: "not_measured", resultJson: null }),
    ];
    const judgments = [judgment(1, "b1", true), judgment(2, "b1", false), judgment(3, "b1", false), judgment(4, "b1", false)];
    const verdicts: ScoreVerdictRow[] = [{ caseId: "bug-1", targetKind: "bug", targetKey: "b2", verdict: "caught" }];
    const score = scoreEvalRun(suite, arms, cells, judgments, verdicts);
    const base = score.splits.dev.arms[0]!;
    expect(base.cells).toEqual({ total: 2, complete: 1, notMeasured: 1 });
    expect(base.recall.caughtBugs).toBe(2);
    expect(base.misses).toEqual([]);
    expect(base.recall.perRun).toMatchObject({ values: [1] });
    const cand = score.splits.dev.arms[1]!;
    expect(cand.cells).toEqual({ total: 2, complete: 0, notMeasured: 2 });
    expect(cand.recall.caughtBugs).toBe(0);
    expect(cand.recall.totalBugs).toBe(0);
    expect(cand.misses).toEqual([]);
    expect(score.splits.dev.guardrail).toEqual([]);
  });

  test("excludes unjudged complete bug cells from misses and guardrail while reporting them", () => {
    const cells = [cell("base", "bug-1", 1, 1), cell("base", "bug-1", 2, 2), cell("cand", "bug-1", 1, 3), cell("cand", "bug-1", 2, 4)];
    const judgments = [
      judgment(1, "b1", true),
      judgment(1, "b2", true, "blocker"),
      judgment(2, "b1", true),
      judgment(2, "b2", true, "blocker"),
    ];
    const score = scoreEvalRun(suite, arms, cells, judgments, []);
    const base = score.splits.dev.arms[0]!;
    expect(base.recall).toMatchObject({ totalBugs: 2, caughtBugs: 2, perRun: { values: [1, 1] } });
    const cand = score.splits.dev.arms[1]!;
    expect(cand.recall).toEqual({ totalBugs: 0, caughtBugs: 0, perRun: null });
    expect(cand.unjudgedCells).toBe(2);
    expect(cand.unjudgedBugs).toBe(4);
    expect(cand.misses).toEqual([]);
    expect(score.splits.dev.guardrail).toEqual([]);
  });

  test("ignores unjudged bugs in a partially judged run's recall rate", () => {
    const cells = [cell("base", "bug-1", 1, 1), cell("base", "bug-1", 2, 2)];
    const judgments = [judgment(1, "b1", true), judgment(1, "b2", true, "blocker"), judgment(2, "b1", true)];
    const score = scoreEvalRun(suite, [arms[0]!], cells, judgments, []);
    const base = score.splits.dev.arms[0]!;
    expect(base.recall).toMatchObject({ totalBugs: 2, caughtBugs: 2, perRun: { values: [1, 1] } });
    expect(base.unjudgedCells).toBe(1);
    expect(base.unjudgedBugs).toBe(1);
    expect(base.misses).toEqual([]);
  });

  test("normalizes per-run noise by measured healthy cases so partial runs do not deflate the mean", () => {
    const cells = [
      cell("base", "healthy-1", 1, 1, { resultJson: result("healthy-1", 1, [{ severity: "fix" }, { severity: "fix" }]) }),
      cell("base", "healthy-2", 1, 2, { resultJson: result("healthy-2", 2, []) }),
      cell("base", "healthy-1", 2, 3, {
        resultJson: result("healthy-1", 3, [{ severity: "fix" }, { severity: "fix" }, { severity: "fix" }, { severity: "fix" }]),
      }),
      cell("base", "healthy-2", 2, 4, { status: "not_measured", resultJson: null }),
    ];
    const score = scoreEvalRun(suite, [arms[0]!], cells, [], []);
    const base = score.splits.dev.arms[0]!;
    expect(base.noise.perRunTotal).toMatchObject({ values: [1, 4], min: 1, max: 4, mean: 2.5, spread: 3 });
    expect(base.noise.perRunSevere).toMatchObject({ values: [1, 4], min: 1, max: 4, mean: 2.5, spread: 3 });
    expect(base.noise.perCase.find((entry) => entry.caseId === "healthy-2")).toMatchObject({
      measuredRuns: 1,
      notMeasuredRuns: 1,
    });
  });

  test("counts healthy noise total and severe, minus human real-bug findings, and flags unknown cost and p50", () => {
    const fp = findingFingerprint({ path: "src/x.ts", line: 12, topic: "bug", title: "Null check missing" });
    const findings = [
      { severity: "blocker", path: "src/x.ts", line: 12, topic: "bug", title: "Null check missing" },
      { severity: "fix", path: "src/y.ts", line: 30, topic: "bug", title: "Other" },
      { severity: "consider", path: "src/z.ts", line: 50, topic: "docs", title: "Nit" },
    ];
    const cells = [
      cell("base", "healthy-1", 1, 1, { resultJson: result("healthy-1", 1, findings), costUsd: 0.01, durationMs: 10 }),
      cell("base", "healthy-1", 2, 2, { resultJson: result("healthy-1", 2, findings), costUsd: 0.02, durationMs: 20 }),
      cell("base", "healthy-1", 3, 3, { resultJson: result("healthy-1", 3, []), costUsd: 0.03, durationMs: 100, costKnown: false }),
    ];
    const score = scoreEvalRun(
      suite,
      [arms[0]!],
      cells,
      [],
      [{ caseId: "healthy-1", targetKind: "healthy-finding", targetKey: fp, verdict: "real-bug" }],
    );
    const base = score.splits.dev.arms[0]!;
    expect(base.noise.upperBound).toBe(true);
    expect(base.noise.perRunTotal).toMatchObject({ values: [2, 2, 0], min: 0, max: 2, mean: 4 / 3, spread: 2 });
    expect(base.noise.perRunSevere).toMatchObject({ values: [1, 1, 0], min: 0, max: 1 });
    expect(base.noise.perCase[0]).toMatchObject({ caseId: "healthy-1", measuredRuns: 3, notMeasuredRuns: 0 });
    expect(base.cost.meanCostUsd).toBeCloseTo(0.02);
    expect(base.cost.p50DurationMs).toBe(20);
    expect(base.cost.unknownCostCells).toBe(1);
  });
});

describe("scoreEvalRun spread and guardrail", () => {
  test("classifies above spread, within spread, single run and no measured data", () => {
    const make = (baseValues: number[], candValues: number[]) => {
      const cells: ScoreCellRow[] = [];
      let id = 1;
      for (const [armName, values] of [
        ["base", baseValues],
        ["cand", candValues],
      ] as const) {
        values.forEach((value, index) => {
          const findings = Array.from({ length: value }, (_, i) => ({
            severity: "fix",
            title: `f${i}`,
          }));
          cells.push(cell(armName, "healthy-1", index + 1, id++, { resultJson: result("healthy-1", id, findings) }));
        });
      }
      return scoreEvalRun(suite, arms, cells, [], []).splits.dev.comparisons[0]!.noise;
    };
    expect(make([0, 1], [2, 2]).signal).toBe("above spread");
    expect(make([0, 2], [2, 2]).signal).toBe("within spread (no measurable effect)");
    expect(make([1], [2]).signal).toBe("single run (no spread)");
    const empty = scoreEvalRun(suite, arms, [], [], []).splits.dev.comparisons[0]!;
    expect(empty.recall.signal).toBe("no measured data");
    expect(empty.noise.signal).toBe("no measured data");
    const noHealthy = scoreEvalRun(suite, arms, [cell("base", "bug-1", 1, 1), cell("cand", "bug-1", 1, 2)], [], []).splits.dev
      .comparisons[0]!;
    expect(noHealthy.noise.signal).toBe("no measured data");
  });

  test("flags a baseline-caught bug lost in zero candidate runs", () => {
    const cells = [
      cell("base", "bug-1", 1, 1),
      cell("base", "bug-1", 2, 2),
      cell("base", "bug-1", 3, 3),
      cell("cand", "bug-1", 1, 11),
      cell("cand", "bug-1", 2, 12),
      cell("cand", "bug-1", 3, 13),
    ];
    const judgments = [
      judgment(1, "b1", true),
      judgment(2, "b1", true),
      judgment(3, "b1", false),
      judgment(11, "b1", false),
      judgment(12, "b1", false),
      judgment(13, "b1", false),
    ];
    const score = scoreEvalRun(suite, arms, cells, judgments, []);
    expect(score.splits.dev.guardrail).toEqual([
      {
        baselineArm: "base",
        candidateArm: "cand",
        caseId: "bug-1",
        bugId: "b1",
        baselineCaughtRuns: 2,
        baselineMeasuredRuns: 3,
        candidateCaughtRuns: 0,
        candidateMeasuredRuns: 3,
      },
    ]);
    const partial = judgments.map((row) => (row.cacheId === 11 ? { ...row, caught: true, matchedSeverity: "fix" } : row));
    expect(scoreEvalRun(suite, arms, cells, partial, []).splits.dev.guardrail).toEqual([]);
  });
});

describe("holdout split and compare blinding", () => {
  test("splits holdout from dev, blinds holdout details by default, and logs a reveal", () => {
    const dir = temp();
    const dbPath = evalDatabasePath(join(dir, ".wachiman"));
    const db = openEvalDatabase(dbPath);
    try {
      const runId = createEvalRun(db, {
        repoKey: "repo",
        suitePath: join(dir, "cases.json"),
        split: "all",
        runsPerCase: 1,
        wachimanVersion: "2.0.0",
      });
      const baseId = addArmRun(db, {
        evalRunId: runId,
        armOrder: 0,
        armName: "base",
        armFingerprint: "fp-base",
        provider: "opencode-free",
        model: "free",
        effort: "low",
        configJson: "{}",
      });
      const candId = addArmRun(db, {
        evalRunId: runId,
        armOrder: 1,
        armName: "cand",
        armFingerprint: "fp-cand",
        provider: "opencode",
        model: "deepseek",
        effort: "low",
        configJson: "{}",
      });
      let cacheId = 1;
      for (const [armId, armName, caught] of [
        [baseId, "base", true],
        [candId, "cand", false],
      ] as const) {
        for (const caseInfo of suite.cases) {
          const claimed = claimCell(db, {
            repoKey: "repo",
            caseId: caseInfo.id,
            baseSha: "base",
            headSha: caseInfo.head,
            armFingerprint: armName === "base" ? "fp-base" : "fp-cand",
            wachimanVersion: "2.0.0",
            runIndex: 1,
          });
          if (claimed.kind !== "claimed") throw new Error("expected claimed");
          const isBug = caseInfo.kind === "bug";
          completeCell(db, claimed.cacheId, {
            status: "complete",
            fullCoverage: true,
            resultJson: result(caseInfo.id, cacheId, isBug && caught ? [{ severity: "blocker" }] : []),
            findingsCount: isBug && caught ? 1 : 0,
            costUsd: 0.02,
            costKnown: true,
            durationMs: 10,
            claimStamp: claimed.claimStamp,
          });
          recordRunCell(db, { evalRunId: runId, armRunId: armId, caseId: caseInfo.id, runIndex: 1, cacheId: claimed.cacheId });
          if (isBug) {
            db.query(
              `INSERT INTO eval_judgments (cache_id, bug_id, judge_fingerprint, caught, matched_severity, rationale, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
            ).run(claimed.cacheId, caseInfo.bugs![0]!.id, "jfp", caught ? 1 : 0, caught ? "blocker" : null, "ok", "now");
          }
          cacheId++;
        }
      }
      const blinded = loadCompareReport({ db, runId, suite, revealHoldout: false });
      expect(blinded.splits.holdout.blinded).toBe(true);
      expect(blinded.splits.dev.blinded).toBe(false);
      expect(blinded.splits.holdout.guardrail.count).toBe(1);
      expect(blinded.splits.holdout.guardrail.entries).toEqual([]);
      expect(blinded.splits.holdout.arms.every((arm) => arm.misses.length === 0 && arm.noise.perCase.length === 0)).toBe(true);
      const json = JSON.stringify(blinded);
      expect(json).not.toContain("holdout-bug");
      expect(json).not.toContain('"hb"');
      expect(formatCompareTerminal(blinded)).not.toContain("holdout-bug");

      const revealed = loadCompareReport({ db, runId, suite, revealHoldout: true, now: () => new Date("2026-12-29T12:00:00.000Z") });
      expect(revealed.splits.holdout.blinded).toBe(false);
      expect(revealed.splits.holdout.guardrail.entries).toHaveLength(1);
      expect(JSON.stringify(revealed)).toContain("holdout-bug");
      const reveals = db.query("SELECT * FROM eval_reveals WHERE eval_run_id = ?").all(runId) as { reason: string }[];
      expect(reveals).toHaveLength(1);
      expect(reveals[0]!.reason).toBe("eval compare --reveal-holdout");
    } finally {
      db.close();
    }
  });
});
