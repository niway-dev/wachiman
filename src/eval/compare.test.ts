import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repositoryKey } from "../history/store";
import { commit, emptyRepo, removeTempRepos } from "../../test/support/temp-repo";
import { runEvalCommand } from "./command";
import { compareRun, EVAL_COMPARE_FORMAT, formatCompareJson, formatCompareTerminal, loadCompareReport } from "./compare";
import { judgeFingerprint } from "./judge";
import {
  addArmRun,
  claimCell,
  completeCell,
  createEvalRun,
  evalDatabasePath,
  openEvalDatabase,
  recordRunCell,
  type CellKey,
} from "./store";
import { EVAL_CASES_FORMAT, type EvalSuite } from "./types";

const temps: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "wachiman-eval-compare-"));
  temps.push(dir);
  return dir;
};
afterAll(() => {
  removeTempRepos();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const suite: EvalSuite = {
  format: EVAL_CASES_FORMAT,
  cases: [
    { id: "bug-1", kind: "bug", head: "headd", split: "dev", bugs: [{ id: "b1", description: "bug" }] },
    { id: "healthy-1", kind: "healthy", head: "heade", split: "dev" },
    { id: "holdout-bug", kind: "bug", head: "headf", split: "holdout", bugs: [{ id: "hb", description: "held out bug" }] },
    { id: "holdout-healthy", kind: "healthy", head: "headg", split: "holdout" },
  ],
};

function resultJson(findings: { severity: string; title?: string }[] = []): string {
  return JSON.stringify({
    format: "wachiman.review-result/2",
    findings: findings.map((finding, index) => ({
      path: "src/a.ts",
      line: index + 1,
      severity: finding.severity,
      topic: "bug",
      title: finding.title ?? `finding ${index}`,
      body: "body",
    })),
  });
}

function makeFixture() {
  const repoDir = emptyRepo();
  const head = commit(repoDir, { "src/a.ts": "export const a = 1;\n" }, "base");
  const repoKey = repositoryKey(repoDir).key;
  const suitePath = join(repoDir, "cases.json");
  writeFileSync(suitePath, JSON.stringify(suite, null, 2));
  const home = temp();
  const env: Record<string, string | undefined> = { PATH: process.env.PATH ?? "", HOME: home, WACHIMAN_HOME: join(home, ".wachiman") };
  const dbPath = evalDatabasePath(join(home, ".wachiman"));
  const db = openEvalDatabase(dbPath);
  const runId = createEvalRun(db, {
    repoKey,
    suitePath,
    split: "all",
    runsPerCase: 2,
    wachimanVersion: "2.0.0",
    status: "complete",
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
  for (const [armId, armName, caught] of [
    [baseId, "base", true],
    [candId, "cand", false],
  ] as const) {
    for (const caseInfo of suite.cases) {
      for (const runIndex of [1, 2]) {
        const key: CellKey = {
          repoKey,
          caseId: caseInfo.id,
          baseSha: head,
          headSha: caseInfo.head,
          armFingerprint: armName === "base" ? "fp-base" : "fp-cand",
          wachimanVersion: "2.0.0",
          runIndex,
        };
        const claimed = claimCell(db, key);
        if (claimed.kind !== "claimed") throw new Error("expected claimed");
        const isBug = caseInfo.kind === "bug";
        const noisy = caseInfo.kind === "healthy" && armName === "base";
        completeCell(db, claimed.cacheId, {
          status: "complete",
          claimStamp: claimed.claimStamp,
          fullCoverage: true,
          resultJson: resultJson(
            isBug && caught ? [{ severity: "blocker" }] : noisy ? [{ severity: "fix" }, { severity: "consider" }] : [],
          ),
          findingsCount: isBug && caught ? 1 : noisy ? 2 : 0,
          costUsd: armName === "base" ? 0.02 : 0.01,
          costKnown: !(armName === "cand" && caseInfo.id === "healthy-1" && runIndex === 2),
          durationMs: armName === "base" ? 10 : 30,
        });
        recordRunCell(db, { evalRunId: runId, armRunId: armId, caseId: caseInfo.id, runIndex, cacheId: claimed.cacheId });
        if (isBug) {
          db.query(
            `INSERT INTO eval_judgments (cache_id, bug_id, judge_fingerprint, caught, matched_severity, rationale, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ).run(claimed.cacheId, caseInfo.bugs![0]!.id, "jfp", caught ? 1 : 0, caught ? "blocker" : null, "ok", "2026-01-01T00:00:00.000Z");
        }
      }
    }
  }
  return { repoDir, repoKey, suitePath, env, dbPath, runId, db, head };
}

describe("eval compare output", () => {
  test("formats aligned terminal tables with metrics and blinds holdout per-case details", () => {
    const fx = makeFixture();
    try {
      const { report, output } = compareRun({ db: fx.db, runId: fx.runId, suite, format: "terminal" });
      expect(report.format).toBe(EVAL_COMPARE_FORMAT);
      expect(output).toContain("Recall");
      expect(output).toContain("Noise");
      expect(output).toContain("Guardrail");
      expect(output).toContain("Spread");
      expect(output).toContain("Cost/PR");
      expect(output).toContain("DEV");
      expect(output).toContain("HOLDOUT (blinded: totals only)");
      expect(output).toContain("above spread");
      expect(output).toContain("lost bug-1/b1");
      expect(output).toContain("bug-1");
      expect(output).not.toContain("holdout-bug");
      expect(output).not.toContain("held out bug");
      expect(output).not.toContain("hb");
      expect(report.splits.holdout.blinded).toBe(true);
      expect(report.splits.holdout.guardrail.count).toBe(1);
      expect(report.splits.holdout.guardrail.entries).toEqual([]);
      expect(report.splits.dev.arms[1]!.cost.unknownCostCells).toBe(1);
      expect(report.warnings.some((line) => line.includes("unknown-cost"))).toBe(true);
      expect(report.warnings.some((line) => line.includes("holdout per-case details are hidden"))).toBe(true);
      expect(formatCompareTerminal(report)).toBe(output);
    } finally {
      fx.db.close();
    }
  });

  test("JSON output uses wachiman.eval-compare/1 and respects holdout blinding and reveal audit", () => {
    const fx = makeFixture();
    try {
      const blinded = loadCompareReport({ db: fx.db, runId: fx.runId, suite, revealHoldout: false });
      const json = formatCompareJson(blinded);
      expect(JSON.parse(json).format).toBe(EVAL_COMPARE_FORMAT);
      expect(json).not.toContain("holdout-bug");
      expect(json).not.toContain("holdout-healthy");
      expect(json).not.toContain('"hb"');
      expect((fx.db.query("SELECT count(*) AS n FROM eval_reveals").get() as { n: number }).n).toBe(0);

      const revealed = loadCompareReport({
        db: fx.db,
        runId: fx.runId,
        suite,
        revealHoldout: true,
        now: () => new Date("2026-12-29T12:00:00.000Z"),
      });
      const revealedJson = formatCompareJson(revealed);
      expect(revealedJson).toContain("holdout-bug");
      expect(revealedJson).toContain('"hb"');
      expect(revealed.splits.holdout.blinded).toBe(false);
      expect(revealed.splits.holdout.guardrail.entries).toHaveLength(1);
      expect(formatCompareTerminal(revealed)).toContain("HOLDOUT (revealed)");
      const reveals = fx.db.query("SELECT * FROM eval_reveals WHERE eval_run_id = ?").all(fx.runId) as {
        reason: string;
        revealed_at: string;
      }[];
      expect(reveals).toHaveLength(1);
      expect(reveals[0]).toMatchObject({ reason: "eval compare --reveal-holdout", revealed_at: "2026-12-29T12:00:00.000Z" });
    } finally {
      fx.db.close();
    }
  });
});

describe("eval compare judgment selection", () => {
  test("deduplicates judgments deterministically and prefers the run's recorded judge", () => {
    const fx = makeFixture();
    try {
      fx.db.query("UPDATE eval_runs SET judge_provider = ?, judge_model = ? WHERE id = ?").run("antigravity", "gemini-4-neon", fx.runId);
      const row = fx.db
        .query(
          `SELECT rc.cache_id AS cache_id FROM eval_run_cells rc
           JOIN eval_arm_runs ar ON ar.id = rc.arm_run_id
           WHERE rc.eval_run_id = ? AND ar.arm_name = 'base' AND rc.case_id = 'bug-1' AND rc.run_index = 1`,
        )
        .get(fx.runId) as { cache_id: number };
      const fingerprint = judgeFingerprint({ provider: "antigravity", model: "gemini-4-neon" });
      fx.db
        .query(
          `INSERT INTO eval_judgments
             (cache_id, bug_id, judge_fingerprint, same_family, caught, matched_finding_index, matched_severity, rationale, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(row.cache_id, "b1", fingerprint, 0, 1, 0, "blocker", "preferred older", "2026-01-01T00:00:00.000Z");
      fx.db
        .query(
          `INSERT INTO eval_judgments
             (cache_id, bug_id, judge_fingerprint, same_family, caught, matched_finding_index, matched_severity, rationale, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(row.cache_id, "b1", "stale-fingerprint", 1, 0, null, null, "newer stale", "2026-12-30T00:00:00.000Z");
      fx.db.query("UPDATE eval_runs SET judge_provider = NULL, judge_model = NULL WHERE id = ?").run(fx.runId);
      const unpreferred = loadCompareReport({ db: fx.db, runId: fx.runId, suite, revealHoldout: false });
      expect(unpreferred.splits.dev.arms[0]!.recall.caughtBugs).toBe(0);
      expect(unpreferred.warnings.some((line) => line.includes("same provider family"))).toBe(true);
      fx.db.query("UPDATE eval_runs SET judge_provider = ?, judge_model = ? WHERE id = ?").run("antigravity", "gemini-4-neon", fx.runId);
      const report = loadCompareReport({ db: fx.db, runId: fx.runId, suite, revealHoldout: false });
      expect(report.splits.dev.arms[0]!.recall.caughtBugs).toBe(1);
      expect(report.warnings.some((line) => line.includes("same provider family"))).toBe(false);
    } finally {
      fx.db.close();
    }
  });
});

describe("eval compare unjudged and not_measured notes", () => {
  test("excludes unjudged bug cells from misses/guardrail and reports notes", () => {
    const fx = makeFixture();
    try {
      fx.db
        .query(
          `DELETE FROM eval_judgments WHERE cache_id IN (
             SELECT rc.cache_id FROM eval_run_cells rc
             JOIN eval_arm_runs ar ON ar.id = rc.arm_run_id
             WHERE ar.arm_name = 'cand' AND rc.case_id = 'bug-1'
           )`,
        )
        .run();
      fx.db
        .query(
          `UPDATE eval_case_cache SET status = 'not_measured', stop_reason = 'budget'
           WHERE id IN (
             SELECT rc.cache_id FROM eval_run_cells rc
             JOIN eval_arm_runs ar ON ar.id = rc.arm_run_id
             WHERE ar.arm_name = 'base' AND rc.case_id = 'healthy-1' AND rc.run_index = 2
           )`,
        )
        .run();
      const report = loadCompareReport({ db: fx.db, runId: fx.runId, suite, revealHoldout: false });
      const cand = report.splits.dev.arms[1]!;
      expect(cand.unjudgedCells).toBe(2);
      expect(cand.unjudgedBugs).toBe(2);
      expect(cand.misses).toEqual([]);
      expect(report.splits.dev.guardrail.count).toBe(0);
      expect(report.warnings.some((line) => line.includes("unjudged cell(s)"))).toBe(true);
      expect(report.warnings.some((line) => line.includes("not_measured cell(s)"))).toBe(true);
      const output = formatCompareTerminal(report);
      expect(output).toContain("unjudged cell(s)");
      expect(output).toContain("not_measured cell(s)");
    } finally {
      fx.db.close();
    }
  });
});

describe("eval verdict and compare commands", () => {
  test("records verdicts and prints compare JSON via the command dispatcher", async () => {
    const fx = makeFixture();
    fx.db.close();
    const io = { stdout: "", stderr: "" };
    const writer = {
      stdout: (text: string) => {
        io.stdout += text;
      },
      stderr: (line: string) => {
        io.stderr += `${line}\n`;
      },
    };
    const code = await runEvalCommand(
      ["verdict", "healthy-1", "--finding", "0123456789abcdef", "real-bug", "--reason", "regression"],
      fx.repoDir,
      fx.env,
      writer,
    );
    expect(code).toBe(0);
    expect(io.stdout).toContain("Recorded verdict for healthy-1");
    const inspect = openEvalDatabase(fx.dbPath);
    try {
      const rows = inspect.query("SELECT * FROM eval_verdicts").all() as {
        case_id: string;
        target_kind: string;
        target_key: string;
        verdict: string;
        reason: string;
      }[];
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        case_id: "healthy-1",
        target_kind: "healthy-finding",
        target_key: "0123456789abcdef",
        verdict: "real-bug",
        reason: "regression",
      });
    } finally {
      inspect.close();
    }
    io.stdout = "";
    const compareCode = await runEvalCommand(
      ["compare", "--run", fx.runId, "--format", "json", "--suite", fx.suitePath],
      fx.repoDir,
      fx.env,
      writer,
    );
    expect(compareCode).toBe(0);
    const parsed = JSON.parse(io.stdout) as { format: string; run: { id: string } };
    expect(parsed.format).toBe(EVAL_COMPARE_FORMAT);
    expect(parsed.run.id).toBe(fx.runId);
    expect(io.stdout).not.toContain("holdout-bug");
  });

  test("records an audit row when --reveal-holdout is passed to eval compare", async () => {
    const fx = makeFixture();
    fx.db.close();
    const io = { stdout: "", stderr: "" };
    const code = await runEvalCommand(["compare", "--run", fx.runId, "--reveal-holdout", "--suite", fx.suitePath], fx.repoDir, fx.env, {
      stdout: (text) => (io.stdout += text),
      stderr: (line) => (io.stderr += `${line}\n`),
    });
    expect(code).toBe(0);
    expect(io.stdout).toContain("holdout-bug");
    const inspect = openEvalDatabase(fx.dbPath);
    try {
      expect((inspect.query("SELECT count(*) AS n FROM eval_reveals WHERE eval_run_id = ?").get(fx.runId) as { n: number }).n).toBe(1);
    } finally {
      inspect.close();
    }
  });
});
