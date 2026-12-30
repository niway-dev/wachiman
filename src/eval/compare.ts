import type { Database } from "bun:sqlite";
import { UsageError, type ProviderName } from "../config";
import { judgeFingerprint } from "./judge";
import { listRuns, listVerdicts, recordReveal, type EvalArmRunRow, type EvalRunRow } from "./store";
import { loadEvalSuite } from "./suite";
import {
  scoreEvalRun,
  type ArmSplitScore,
  type EvalScore,
  type GuardrailEntry,
  type MetricComparison,
  type ScoreCellRow,
  type ScoreJudgmentRow,
  type ScoreVerdictRow,
  type SpreadStats,
  type SplitScore,
} from "./score";
import type { EvalSplit, EvalSuite } from "./types";

export const EVAL_COMPARE_FORMAT = "wachiman.eval-compare/1";

export interface CompareRunInfo {
  id: string;
  repoKey: string;
  suitePath: string;
  split: string;
  runsPerCase: number;
  wachimanVersion: string;
  status: string;
  totalCostUsd: number;
  createdAt: string;
  finishedAt: string | null;
  judgeProvider: string | null;
  judgeModel: string | null;
}

export interface CompareSplitReport {
  split: EvalSplit;
  blinded: boolean;
  cases: { total: number; bug: number; healthy: number };
  arms: ArmSplitScore[];
  comparisons: SplitScore["comparisons"];
  guardrail: { count: number; byArm: Record<string, number>; entries: GuardrailEntry[] };
  missesRedacted: boolean;
}

export interface CompareReport {
  format: typeof EVAL_COMPARE_FORMAT;
  run: CompareRunInfo;
  revealHoldout: boolean;
  splits: { dev: CompareSplitReport; holdout: CompareSplitReport };
  warnings: string[];
}

export interface CompareOptions {
  db: Database;
  runId?: string;
  latest?: boolean;
  repoKey?: string;
  suitePath?: string;
  suite?: EvalSuite;
  format?: "terminal" | "json";
  revealHoldout?: boolean;
  now?: () => Date;
  revealReason?: string;
}

interface RunCellJoinRow {
  cache_id: number;
  arm_name: string;
  case_id: string;
  run_index: number;
  status: string;
  result_json: string | null;
  cost_usd: number;
  cost_known: number;
  duration_ms: number;
}

function findRun(db: Database, opts: CompareOptions): EvalRunRow {
  if (opts.runId !== undefined) {
    const row = db.query("SELECT * FROM eval_runs WHERE id = ?").get(opts.runId) as EvalRunRow | null;
    if (row === null) throw new UsageError(`Eval run "${opts.runId}" was not found.`);
    return row;
  }
  if (opts.repoKey !== undefined) {
    const rows = listRuns(db, opts.repoKey, 1);
    if (rows.length === 0) throw new UsageError("No eval runs found for this repository. Run `wachiman eval run` first.");
    return rows[0]!;
  }
  const rows = listRuns(db, undefined, 1);
  if (rows.length === 0) throw new UsageError("No eval runs found. Run `wachiman eval run` first.");
  return rows[0]!;
}

function runCells(db: Database, runId: string): ScoreCellRow[] {
  const rows = db
    .query(
      `SELECT c.id AS cache_id, ar.arm_name AS arm_name, rc.case_id AS case_id, rc.run_index AS run_index,
              c.status AS status, c.result_json AS result_json, c.cost_usd AS cost_usd,
              c.cost_known AS cost_known, c.duration_ms AS duration_ms
       FROM eval_run_cells rc
       JOIN eval_arm_runs ar ON ar.id = rc.arm_run_id
       JOIN eval_case_cache c ON c.id = rc.cache_id
       WHERE rc.eval_run_id = ?
       ORDER BY ar.arm_order, rc.case_id, rc.run_index`,
    )
    .all(runId) as RunCellJoinRow[];
  return rows.map((row) => ({
    cacheId: row.cache_id,
    armName: row.arm_name,
    caseId: row.case_id,
    runIndex: row.run_index,
    status: row.status,
    resultJson: row.result_json,
    costUsd: row.cost_usd,
    costKnown: row.cost_known !== 0,
    durationMs: row.duration_ms,
  }));
}

interface JudgmentJoinRow {
  id: number;
  cache_id: number;
  bug_id: string;
  judge_fingerprint: string;
  caught: number;
  matched_finding_index: number | null;
  matched_severity: string | null;
  rationale: string;
  same_family: number;
  created_at: string;
}

function runJudgments(db: Database, run: EvalRunRow): { judgments: ScoreJudgmentRow[]; sameFamily: boolean } {
  const rows = db
    .query(
      `SELECT j.id AS id, j.cache_id AS cache_id, j.bug_id AS bug_id, j.judge_fingerprint AS judge_fingerprint,
              j.caught AS caught, j.matched_finding_index AS matched_finding_index,
              j.matched_severity AS matched_severity, j.rationale AS rationale,
              j.same_family AS same_family, j.created_at AS created_at
       FROM eval_judgments j
       WHERE j.cache_id IN (SELECT cache_id FROM eval_run_cells WHERE eval_run_id = ?)
       ORDER BY j.created_at DESC, j.id DESC`,
    )
    .all(run.id) as JudgmentJoinRow[];
  const preferredFingerprint =
    run.judge_provider !== null && run.judge_model !== null
      ? judgeFingerprint({ provider: run.judge_provider as ProviderName, model: run.judge_model })
      : null;
  const latest = new Map<string, JudgmentJoinRow>();
  const preferred = new Map<string, JudgmentJoinRow>();
  for (const row of rows) {
    const key = `${row.cache_id}\0${row.bug_id}`;
    if (!latest.has(key)) latest.set(key, row);
    if (preferredFingerprint !== null && row.judge_fingerprint === preferredFingerprint && !preferred.has(key)) {
      preferred.set(key, row);
    }
  }
  for (const [key, row] of preferred) latest.set(key, row);
  const judgments = [...latest.values()].map((row) => ({
    cacheId: row.cache_id,
    bugId: row.bug_id,
    caught: row.caught === 1,
    matchedFindingIndex: row.matched_finding_index,
    matchedSeverity: row.matched_severity,
    rationale: row.rationale,
    sameFamily: row.same_family === 1,
  }));
  return { judgments, sameFamily: judgments.some((judgment) => judgment.sameFamily === true) };
}

function armRows(db: Database, runId: string): EvalArmRunRow[] {
  return db.query("SELECT * FROM eval_arm_runs WHERE eval_run_id = ? ORDER BY arm_order").all(runId) as EvalArmRunRow[];
}

function splitReport(split: EvalSplit, score: SplitScore, revealHoldout: boolean): CompareSplitReport {
  const blinded = split === "holdout" && !revealHoldout;
  const byArm: Record<string, number> = {};
  for (const entry of score.guardrail) byArm[entry.candidateArm] = (byArm[entry.candidateArm] ?? 0) + 1;
  return {
    split,
    blinded,
    cases: score.cases,
    arms: blinded
      ? score.arms.map((arm) => ({
          ...arm,
          noise: { ...arm.noise, perCase: [] },
          misses: [],
        }))
      : score.arms,
    comparisons: score.comparisons,
    guardrail: {
      count: score.guardrail.length,
      byArm,
      entries: blinded ? [] : score.guardrail,
    },
    missesRedacted: blinded,
  };
}

function buildWarnings(score: EvalScore, revealHoldout: boolean, sameFamily: boolean): string[] {
  const warnings: string[] = [];
  for (const split of ["dev", "holdout"] as const) {
    for (const arm of score.splits[split].arms) {
      if (arm.cells.notMeasured > 0) {
        warnings.push(`${split} ${arm.armName}: ${arm.cells.notMeasured} not_measured cell(s) excluded from misses`);
      }
      if (arm.cost.unknownCostCells > 0) {
        warnings.push(`${split} ${arm.armName}: ${arm.cost.unknownCostCells} unknown-cost cell(s) counted at the budget cap`);
      }
      if (arm.unjudgedBugs > 0) {
        warnings.push(`${split} ${arm.armName}: ${arm.unjudgedCells} unjudged cell(s) (${arm.unjudgedBugs} bug(s)) excluded from misses`);
      }
    }
  }
  if (sameFamily) warnings.push("warning: judging on the same provider family as the arm");
  if (!revealHoldout) warnings.push("holdout per-case details are hidden; pass --reveal-holdout to reveal (reveal is logged)");
  return warnings;
}

export function loadCompareReport(opts: CompareOptions): CompareReport {
  const run = findRun(opts.db, opts);
  const suite = opts.suite ?? loadEvalSuite(opts.suitePath ?? run.suite_path);
  const arms = armRows(opts.db, run.id);
  const cells = runCells(opts.db, run.id);
  const { judgments, sameFamily } = runJudgments(opts.db, run);
  const verdicts: ScoreVerdictRow[] = listVerdicts(opts.db, run.repo_key).map((row) => ({
    caseId: row.case_id,
    targetKind: row.target_kind,
    targetKey: row.target_key,
    verdict: row.verdict,
    reason: row.reason,
  }));
  const score = scoreEvalRun(
    suite,
    arms.map((arm) => ({ name: arm.arm_name, provider: arm.provider, model: arm.model, order: arm.arm_order })),
    cells,
    judgments,
    verdicts,
  );
  const revealHoldout = opts.revealHoldout === true;
  if (revealHoldout) {
    recordReveal(opts.db, {
      evalRunId: run.id,
      reason: opts.revealReason ?? "eval compare --reveal-holdout",
      revealedAt: (opts.now?.() ?? new Date()).toISOString(),
    });
  }
  return {
    format: EVAL_COMPARE_FORMAT,
    run: {
      id: run.id,
      repoKey: run.repo_key,
      suitePath: run.suite_path,
      split: run.split,
      runsPerCase: run.runs_per_case,
      wachimanVersion: run.wachiman_version,
      status: run.status,
      totalCostUsd: run.total_cost_usd,
      createdAt: run.created_at,
      finishedAt: run.finished_at,
      judgeProvider: run.judge_provider,
      judgeModel: run.judge_model,
    },
    revealHoldout,
    splits: {
      dev: splitReport("dev", score.splits.dev, revealHoldout),
      holdout: splitReport("holdout", score.splits.holdout, revealHoldout),
    },
    warnings: buildWarnings(score, revealHoldout, sameFamily),
  };
}

function table(headers: readonly string[], rows: readonly (readonly string[])[]): string[] {
  const widths = headers.map((header, column) => Math.max(header.length, ...rows.map((row) => (row[column] ?? "").length)));
  return [headers, ...rows].map((row) =>
    row
      .map((cell, column) => (cell ?? "").padEnd(widths[column] ?? 0))
      .join("  ")
      .trimEnd(),
  );
}

function spreadCells(stats: SpreadStats | null, digits = 2): [string, string, string, string] {
  if (stats === null) return ["-", "-", "-", "-"];
  return [stats.mean.toFixed(digits), stats.min.toFixed(digits), stats.max.toFixed(digits), stats.spread.toFixed(digits)];
}

function comparisonDelta(value: MetricComparison): string {
  if (value.deltaMean === null) return "-";
  return `${value.deltaMean >= 0 ? "+" : ""}${value.deltaMean.toFixed(2)}`;
}

function renderSplit(split: CompareSplitReport, lines: string[]): void {
  const complete = split.arms.reduce((total, arm) => total + arm.cells.complete, 0);
  const notMeasured = split.arms.reduce((total, arm) => total + arm.cells.notMeasured, 0);
  const title = split.split === "dev" ? "DEV" : split.blinded ? "HOLDOUT (blinded: totals only)" : "HOLDOUT (revealed)";
  lines.push("", title);
  lines.push(
    `  cases: ${split.cases.total} (bug ${split.cases.bug}, healthy ${split.cases.healthy})  cells: complete ${complete}, not_measured ${notMeasured}`,
  );

  lines.push("", "  Recall (majority > measured_runs / 2; blocker | fix)");
  lines.push(
    ...table(
      ["  Arm", "Provider/Model", "Runs", "Caught/Total", "Mean", "Min", "Max", "Spread"].map((h) => h.trimStart()),
      split.arms.map((arm) => {
        const stats = arm.recall.perRun;
        const cells = spreadCells(stats);
        return [
          arm.armName,
          `${arm.provider}/${arm.model}`,
          String(stats?.values.length ?? 0),
          `${arm.recall.caughtBugs}/${arm.recall.totalBugs}`,
          ...cells,
        ];
      }),
    ).map((line) => `  ${line}`),
  );

  lines.push("", "  Noise on healthy PRs (upper bound: commits have no known bug)");
  lines.push(
    ...table(
      ["Arm", "Runs", "Mean", "Min", "Max", "Spread", "Severe mean", "Severe min", "Severe max", "Severe spread", "Guardrail"],
      split.arms.map((arm) => {
        const totalCells = spreadCells(arm.noise.perRunTotal);
        const severeCells = spreadCells(arm.noise.perRunSevere);
        return [
          arm.armName,
          String(arm.noise.perRunTotal?.values.length ?? 0),
          ...totalCells,
          ...severeCells,
          split.guardrail.byArm[arm.armName] === undefined ? "-" : String(split.guardrail.byArm[arm.armName]),
        ];
      }),
    ).map((line) => `  ${line}`),
  );

  if (split.comparisons.length > 0) {
    lines.push("", "  Spread vs baseline (|delta| > max(spread_a, spread_b); runs >= 2)");
    lines.push(
      ...table(
        ["Candidate", "vs", "Recall delta", "Recall signal", "Noise delta", "Noise signal"],
        split.comparisons.map((comparison) => [
          comparison.armName,
          comparison.baselineArm,
          comparisonDelta(comparison.recall),
          comparison.recall.signal,
          comparisonDelta(comparison.noise),
          comparison.noise.signal,
        ]),
      ).map((line) => `  ${line}`),
    );
  }

  lines.push("", "  Cost/PR & latency");
  lines.push(
    ...table(
      ["Arm", "Cost/PR", "p50 ms", "Unknown-cost cells"],
      split.arms.map((arm) => [
        arm.armName,
        arm.cost.meanCostUsd === null ? "-" : `$${arm.cost.meanCostUsd.toFixed(4)}`,
        arm.cost.p50DurationMs === null ? "-" : String(arm.cost.p50DurationMs),
        String(arm.cost.unknownCostCells),
      ]),
    ).map((line) => `  ${line}`),
  );

  lines.push("", "  Guardrail");
  if (split.blinded) {
    lines.push(`    ${split.guardrail.count} bug(s) caught by baseline lost across all candidate runs (details hidden)`);
  } else if (split.guardrail.entries.length === 0) {
    lines.push("    none");
  } else {
    for (const entry of split.guardrail.entries) {
      lines.push(
        `    ${entry.candidateArm}: lost ${entry.caseId}/${entry.bugId} (baseline caught ${entry.baselineCaughtRuns}/${entry.baselineMeasuredRuns}; candidate caught ${entry.candidateCaughtRuns}/${entry.candidateMeasuredRuns})`,
      );
    }
  }

  if (!split.missesRedacted) {
    lines.push("", `  ${split.split === "dev" ? "Dev misses" : "Misses"} (bug not caught by majority)`);
    for (const arm of split.arms) {
      if (arm.misses.length === 0) lines.push(`    ${arm.armName}: none`);
      else lines.push(`    ${arm.armName}: ${arm.misses.map((miss) => `${miss.caseId} (${miss.missedBugIds.join(", ")})`).join("; ")}`);
    }
  }
}

export function formatCompareTerminal(report: CompareReport): string {
  const lines: string[] = [
    `EVAL COMPARE ${report.run.id}`,
    `suite: ${report.run.suitePath}`,
    `judge: ${report.run.judgeProvider ?? "none"}/${report.run.judgeModel ?? "none"}`,
    `status: ${report.run.status}  runs/case: ${report.run.runsPerCase}  created: ${report.run.createdAt}`,
  ];
  renderSplit(report.splits.dev, lines);
  renderSplit(report.splits.holdout, lines);
  if (report.warnings.length > 0) {
    lines.push("", "NOTES");
    for (const warning of report.warnings) lines.push(`  - ${warning}`);
  }
  return `${lines.join("\n")}\n`;
}

export function formatCompareJson(report: CompareReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

export function compareRun(opts: CompareOptions): { report: CompareReport; output: string } {
  const report = loadCompareReport(opts);
  const format = opts.format ?? "terminal";
  return { report, output: format === "json" ? formatCompareJson(report) : formatCompareTerminal(report) };
}
