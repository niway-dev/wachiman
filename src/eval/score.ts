import { createHash } from "node:crypto";
import { titleKey } from "../history/fingerprint";
import type { EvalBug, EvalCase, EvalFinding, EvalSplit, EvalSuite } from "./types";

export const FINDING_LINE_BUCKET = 10;

export interface ScoreArm {
  name: string;
  provider: string;
  model: string;
  order?: number;
}

export interface ScoreCellRow {
  cacheId: number;
  armName: string;
  caseId: string;
  runIndex: number;
  status: string;
  resultJson: string | null;
  costUsd: number;
  costKnown: boolean;
  durationMs: number;
}

export interface ScoreJudgmentRow {
  cacheId: number;
  bugId: string;
  caught: boolean;
  matchedFindingIndex: number | null;
  matchedSeverity: string | null;
  rationale?: string;
  sameFamily?: boolean;
}

export interface ScoreVerdictRow {
  caseId: string;
  targetKind: string;
  targetKey: string;
  verdict: string;
  reason?: string;
}

export interface SpreadStats {
  values: number[];
  min: number;
  max: number;
  mean: number;
  spread: number;
}

export type SpreadSignal = "single run (no spread)" | "above spread" | "within spread (no measurable effect)" | "no measured data";

export interface MetricComparison {
  baseMean: number | null;
  candidateMean: number | null;
  deltaMean: number | null;
  baseSpread: number | null;
  candidateSpread: number | null;
  signal: SpreadSignal;
}

export interface ArmComparison {
  armName: string;
  baselineArm: string;
  recall: MetricComparison;
  noise: MetricComparison;
  noiseSevere: MetricComparison;
}

export interface HealthyCaseNoise {
  caseId: string;
  measuredRuns: number;
  notMeasuredRuns: number;
  total: SpreadStats | null;
  severe: SpreadStats | null;
}

export interface ArmMiss {
  caseId: string;
  missedBugIds: string[];
}

export interface ArmSplitScore {
  armName: string;
  order: number;
  provider: string;
  model: string;
  split: EvalSplit;
  cells: { total: number; complete: number; notMeasured: number };
  unjudgedCells: number;
  unjudgedBugs: number;
  recall: {
    totalBugs: number;
    caughtBugs: number;
    perRun: SpreadStats | null;
  };
  noise: {
    upperBound: true;
    perRunTotal: SpreadStats | null;
    perRunSevere: SpreadStats | null;
    perCase: HealthyCaseNoise[];
  };
  cost: {
    meanCostUsd: number | null;
    p50DurationMs: number | null;
    unknownCostCells: number;
  };
  misses: ArmMiss[];
}

export interface GuardrailEntry {
  baselineArm: string;
  candidateArm: string;
  caseId: string;
  bugId: string;
  baselineCaughtRuns: number;
  baselineMeasuredRuns: number;
  candidateCaughtRuns: number;
  candidateMeasuredRuns: number;
}

export interface SplitScore {
  split: EvalSplit;
  cases: { total: number; bug: number; healthy: number };
  arms: ArmSplitScore[];
  comparisons: ArmComparison[];
  guardrail: GuardrailEntry[];
}

export interface EvalScore {
  splits: Record<EvalSplit, SplitScore>;
}

export function findingFingerprint(finding: Pick<EvalFinding, "path" | "line" | "topic" | "title">): string {
  const lineBucket = Math.floor(Math.max(0, Number.isFinite(finding.line) ? finding.line : 0) / FINDING_LINE_BUCKET);
  return createHash("sha256")
    .update(`${finding.path}\n${lineBucket}\n${finding.topic}\n${titleKey(finding.title)}`)
    .digest("hex")
    .slice(0, 16);
}

export function parseResultFindings(resultJson: string | null | undefined): EvalFinding[] {
  if (resultJson === null || resultJson === undefined || resultJson === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(resultJson);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  const raw = (parsed as { findings?: unknown }).findings;
  if (!Array.isArray(raw)) return [];
  const out: EvalFinding[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const finding = item as Record<string, unknown>;
    out.push({
      path: typeof finding.path === "string" ? finding.path : "",
      line: typeof finding.line === "number" && Number.isFinite(finding.line) ? finding.line : 0,
      severity: typeof finding.severity === "string" ? finding.severity : "",
      topic: typeof finding.topic === "string" ? finding.topic : "",
      title: typeof finding.title === "string" ? finding.title : "",
      body: typeof finding.body === "string" ? finding.body : "",
    });
  }
  return out;
}

export function severityQualifies(severity: string | null | undefined, minSeverity: EvalBug["minSeverity"]): boolean {
  const value = (severity ?? "").toLowerCase();
  if (minSeverity === "blocker") return value === "blocker";
  return value === "blocker" || value === "fix";
}

export function statsOf(values: readonly number[]): SpreadStats | null {
  if (values.length === 0) return null;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const mean = values.reduce((total, value) => total + value, 0) / values.length;
  return { values: [...values], min, max, mean, spread: max - min };
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return Math.round(value);
}

const verdictKey = (caseId: string, targetKind: string, targetKey: string) => `${caseId}\0${targetKind}\0${targetKey}`;

function compareStats(base: SpreadStats | null, candidate: SpreadStats | null): MetricComparison {
  if (base === null || candidate === null) {
    return {
      baseMean: base?.mean ?? null,
      candidateMean: candidate?.mean ?? null,
      deltaMean: null,
      baseSpread: base?.spread ?? null,
      candidateSpread: candidate?.spread ?? null,
      signal: "no measured data",
    };
  }
  const deltaMean = candidate.mean - base.mean;
  const baseSpread = base.spread;
  const candidateSpread = candidate.spread;
  if (base.values.length < 2 || candidate.values.length < 2) {
    return {
      baseMean: base.mean,
      candidateMean: candidate.mean,
      deltaMean,
      baseSpread,
      candidateSpread,
      signal: "single run (no spread)",
    };
  }
  const signal: SpreadSignal =
    Math.abs(deltaMean) > Math.max(baseSpread, candidateSpread) ? "above spread" : "within spread (no measurable effect)";
  return {
    baseMean: base.mean,
    candidateMean: candidate.mean,
    deltaMean,
    baseSpread,
    candidateSpread,
    signal,
  };
}

interface BugRunResult {
  caseId: string;
  bugId: string;
  measuredRuns: number;
  caughtRuns: number;
  majorityCaught: boolean;
}

export function scoreEvalRun(
  suite: EvalSuite,
  armRuns: readonly ScoreArm[],
  cellRows: readonly ScoreCellRow[],
  judgments: readonly ScoreJudgmentRow[],
  verdicts: readonly ScoreVerdictRow[],
): EvalScore {
  const arms = armRuns.map((arm, index) => ({ ...arm, order: arm.order ?? index })).sort((a, b) => a.order - b.order);
  const verdictByKey = new Map(verdicts.map((verdict) => [verdictKey(verdict.caseId, verdict.targetKind, verdict.targetKey), verdict]));
  const judgmentByKey = new Map(judgments.map((judgment) => [`${judgment.cacheId}\0${judgment.bugId}`, judgment]));
  const caseById = new Map(suite.cases.map((item) => [item.id, item]));
  const cellsByArmCase = new Map<string, ScoreCellRow[]>();
  for (const cell of cellRows) {
    const key = `${cell.armName}\0${cell.caseId}`;
    const list = cellsByArmCase.get(key) ?? [];
    list.push(cell);
    cellsByArmCase.set(key, list);
  }

  const scores = (["dev", "holdout"] as const).map((split): { split: EvalSplit; score: SplitScore; bugs: Map<string, BugRunResult[]> } => {
    const presentCaseIds = new Set(cellRows.map((cell) => cell.caseId));
    const splitCases = suite.cases.filter((item) => item.split === split && presentCaseIds.has(item.id));
    const bugCases = splitCases.filter((item) => item.kind === "bug");
    const healthyCases = splitCases.filter((item) => item.kind === "healthy");
    const splitCaseIds = new Set(splitCases.map((item) => item.id));
    const bugByArm = new Map<string, BugRunResult[]>();

    const armScores: ArmSplitScore[] = arms.map((arm) => {
      const cells = cellRows.filter((cell) => cell.armName === arm.name && splitCaseIds.has(cell.caseId));
      const completeCells = cells.filter((cell) => cell.status === "complete");
      const completeByCase = new Map<string, ScoreCellRow[]>();
      for (const cell of completeCells) {
        const list = completeByCase.get(cell.caseId) ?? [];
        list.push(cell);
        completeByCase.set(cell.caseId, list);
      }

      const singleRunJudgement = (cell: ScoreCellRow, item: EvalCase, bug: EvalBug): boolean | null => {
        const human = verdictByKey.get(verdictKey(item.id, "bug", bug.id));
        if (human?.verdict === "caught") return true;
        if (human?.verdict === "missed") return false;
        if (human !== undefined) return null;
        const judgment = judgmentByKey.get(`${cell.cacheId}\0${bug.id}`);
        if (judgment === undefined) return null;
        if (!judgment.caught) return false;
        let severity = judgment.matchedSeverity;
        if (severity === null || severity === undefined) {
          if (judgment.matchedFindingIndex !== null && judgment.matchedFindingIndex !== undefined) {
            const findings = parseResultFindings(cell.resultJson);
            severity = findings[judgment.matchedFindingIndex]?.severity ?? null;
          }
        }
        if (severity === null || severity === undefined) return true;
        return severityQualifies(severity, bug.minSeverity);
      };

      let totalBugs = 0;
      let caughtBugs = 0;
      let unjudgedBugs = 0;
      const unjudgedCellIds = new Set<number>();
      const misses: ArmMiss[] = [];
      const bugResults: BugRunResult[] = [];
      for (const item of bugCases) {
        const bugs = item.bugs ?? [];
        const complete = completeByCase.get(item.id) ?? [];
        const missedBugIds: string[] = [];
        for (const bug of bugs) {
          let caughtRuns = 0;
          let measuredRuns = 0;
          for (const cell of complete) {
            const verdict = singleRunJudgement(cell, item, bug);
            if (verdict === null) {
              unjudgedBugs++;
              unjudgedCellIds.add(cell.cacheId);
              continue;
            }
            measuredRuns++;
            if (verdict) caughtRuns++;
          }
          if (measuredRuns > 0) {
            totalBugs++;
            const majorityCaught = caughtRuns > measuredRuns / 2;
            if (majorityCaught) caughtBugs++;
            else missedBugIds.push(bug.id);
            bugResults.push({ caseId: item.id, bugId: bug.id, measuredRuns, caughtRuns, majorityCaught });
          }
        }
        if (missedBugIds.length > 0) misses.push({ caseId: item.id, missedBugIds });
      }
      bugByArm.set(arm.name, bugResults);

      const recallRunIndices = [
        ...new Set(
          cells.filter((cell) => cell.status === "complete" && caseById.get(cell.caseId)?.kind === "bug").map((cell) => cell.runIndex),
        ),
      ].sort((a, b) => a - b);
      const recallValues: number[] = [];
      for (const runIndex of recallRunIndices) {
        let caught = 0;
        let judged = 0;
        for (const item of bugCases) {
          const cell = (completeByCase.get(item.id) ?? []).find((row) => row.runIndex === runIndex);
          if (cell === undefined) continue;
          for (const bug of item.bugs ?? []) {
            const verdict = singleRunJudgement(cell, item, bug);
            if (verdict === null) continue;
            judged++;
            if (verdict) caught++;
          }
        }
        if (judged > 0) recallValues.push(caught / judged);
      }

      const perCaseNoise: HealthyCaseNoise[] = [];
      for (const item of healthyCases) {
        const rows = cells.filter((cell) => cell.caseId === item.id);
        const complete = rows.filter((cell) => cell.status === "complete");
        const totalValues: number[] = [];
        const severeValues: number[] = [];
        for (const cell of complete) {
          let total = 0;
          let severe = 0;
          for (const finding of parseResultFindings(cell.resultJson)) {
            const human = verdictByKey.get(verdictKey(item.id, "healthy-finding", findingFingerprint(finding)));
            if (human?.verdict === "real-bug") continue;
            total++;
            if (finding.severity === "blocker" || finding.severity === "fix") severe++;
          }
          totalValues.push(total);
          severeValues.push(severe);
        }
        perCaseNoise.push({
          caseId: item.id,
          measuredRuns: complete.length,
          notMeasuredRuns: rows.length - complete.length,
          total: statsOf(totalValues),
          severe: statsOf(severeValues),
        });
      }

      const healthyRunIndices = [
        ...new Set(
          cells.filter((cell) => cell.status === "complete" && caseById.get(cell.caseId)?.kind === "healthy").map((cell) => cell.runIndex),
        ),
      ].sort((a, b) => a - b);
      const noiseTotalValues: number[] = [];
      const noiseSevereValues: number[] = [];
      for (const runIndex of healthyRunIndices) {
        let total = 0;
        let severe = 0;
        let measured = 0;
        for (const item of healthyCases) {
          const cell = (completeByCase.get(item.id) ?? []).find((row) => row.runIndex === runIndex);
          if (cell === undefined) continue;
          measured++;
          for (const finding of parseResultFindings(cell.resultJson)) {
            const human = verdictByKey.get(verdictKey(item.id, "healthy-finding", findingFingerprint(finding)));
            if (human?.verdict === "real-bug") continue;
            total++;
            if (finding.severity === "blocker" || finding.severity === "fix") severe++;
          }
        }
        if (measured > 0) {
          noiseTotalValues.push(total / measured);
          noiseSevereValues.push(severe / measured);
        }
      }

      const meanCostUsd =
        completeCells.length === 0 ? null : completeCells.reduce((total, cell) => total + cell.costUsd, 0) / completeCells.length;
      return {
        armName: arm.name,
        order: arm.order,
        provider: arm.provider,
        model: arm.model,
        split,
        cells: {
          total: cells.length,
          complete: completeCells.length,
          notMeasured: cells.length - completeCells.length,
        },
        unjudgedCells: unjudgedCellIds.size,
        unjudgedBugs,
        recall: {
          totalBugs,
          caughtBugs,
          perRun: statsOf(recallValues),
        },
        noise: {
          upperBound: true,
          perRunTotal: statsOf(noiseTotalValues),
          perRunSevere: statsOf(noiseSevereValues),
          perCase: perCaseNoise,
        },
        cost: {
          meanCostUsd,
          p50DurationMs: median(completeCells.map((cell) => cell.durationMs)),
          unknownCostCells: cells.filter((cell) => !cell.costKnown).length,
        },
        misses,
      };
    });

    const baseline = armScores[0];
    const comparisons: ArmComparison[] = [];
    const guardrail: GuardrailEntry[] = [];
    if (baseline !== undefined) {
      const baselineBugs = bugByArm.get(baseline.armName) ?? [];
      for (const candidate of armScores.slice(1)) {
        comparisons.push({
          armName: candidate.armName,
          baselineArm: baseline.armName,
          recall: compareStats(baseline.recall.perRun, candidate.recall.perRun),
          noise: compareStats(baseline.noise.perRunTotal, candidate.noise.perRunTotal),
          noiseSevere: compareStats(baseline.noise.perRunSevere, candidate.noise.perRunSevere),
        });
        const candidateBugs = bugByArm.get(candidate.armName) ?? [];
        for (const baseBug of baselineBugs) {
          if (!baseBug.majorityCaught) continue;
          const candidateBug = candidateBugs.find((bug) => bug.caseId === baseBug.caseId && bug.bugId === baseBug.bugId);
          if (candidateBug === undefined || candidateBug.measuredRuns === 0) continue;
          if (candidateBug.caughtRuns === 0) {
            guardrail.push({
              baselineArm: baseline.armName,
              candidateArm: candidate.armName,
              caseId: baseBug.caseId,
              bugId: baseBug.bugId,
              baselineCaughtRuns: baseBug.caughtRuns,
              baselineMeasuredRuns: baseBug.measuredRuns,
              candidateCaughtRuns: candidateBug.caughtRuns,
              candidateMeasuredRuns: candidateBug.measuredRuns,
            });
          }
        }
      }
    }
    return {
      split,
      score: {
        split,
        cases: { total: splitCases.length, bug: bugCases.length, healthy: healthyCases.length },
        arms: armScores,
        comparisons,
        guardrail,
      },
      bugs: bugByArm,
    };
  });

  return {
    splits: {
      dev: scores[0]!.score,
      holdout: scores[1]!.score,
    },
  };
}
