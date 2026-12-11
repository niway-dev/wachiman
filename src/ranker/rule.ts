/**
 * The ranking rule (spec 2026-12-04, "The rule"). Pure: no I/O, no clock. It orders eligible Consider
 * findings of one review and puts the likely minor ones in a separate section. It never drops a finding.
 *
 * R2 (the rule that ships): `s = behaves + importance`, order by `rank(s) + rank(confidence)` descending,
 * with average ranks for ties and ties keeping the input order. R1 uses `behaves` alone in place of `s`;
 * it is exported for the replay, which measures both.
 */
import type { Confidence } from "../engine";

// See docs/research/2026-12-12-ranker-record.md, "Gate and threshold rule"; report: docs/research/2026-12-04-jev-ranker-agreement.md
export const MINOR_THRESHOLD = 5.1;

export const RULE_NAME = "r2" as const;
export type RuleVariant = "r1" | "r2";
export type Section = "main" | "minor";

export interface RankInput {
  confidence?: Confidence;
  /** Jev's probability-weighted scores, 0 to 4 each. Both absent: the finding is unscored. */
  behaves?: number;
  importance?: number;
}

export interface Ranked {
  /** Position in the input. */
  index: number;
  section: Section;
  /** `behaves + importance` (R2) or `behaves` (R1); undefined when unscored. */
  score?: number;
}

const CONFIDENCE_VALUE: Record<Confidence, number> = { high: 3, medium: 2, low: 1 };
export const confidenceValue = (c: Confidence | undefined): number => (c ? CONFIDENCE_VALUE[c] : 0);

/** 1-based ascending ranks; equal values share the average of the ranks they span. */
export function averageRanks(values: number[]): number[] {
  const order = values.map((_, i) => i).sort((a, b) => values[a]! - values[b]!);
  const ranks = new Array<number>(values.length).fill(0);
  let i = 0;
  while (i < order.length) {
    let j = i;
    while (j + 1 < order.length && values[order[j + 1]!] === values[order[i]!]) j++;
    for (let k = i; k <= j; k++) ranks[order[k]!] = (i + j) / 2 + 1;
    i = j + 1;
  }
  return ranks;
}

const scoreOf = (f: RankInput, variant: RuleVariant): number | undefined => {
  if (f.behaves === undefined || (variant === "r2" && f.importance === undefined)) return undefined;
  return variant === "r1" ? f.behaves : f.behaves + (f.importance as number);
};

/** The one cut: a scored finding below the threshold is likely minor. */
export const sectionOfScore = (score: number | undefined, threshold = MINOR_THRESHOLD): Section =>
  score !== undefined && score < threshold ? "minor" : "main";

/**
 * Returns the findings in display order: scored ones by combined rank descending, then unscored ones in
 * input order. `section` is `minor` only for a scored finding with `score < threshold`.
 */
export function rankFindings(items: RankInput[], opts: { threshold?: number; variant?: RuleVariant } = {}): Ranked[] {
  const threshold = opts.threshold ?? MINOR_THRESHOLD;
  const variant = opts.variant ?? "r2";
  const scores = items.map((f) => scoreOf(f, variant));
  const scored = items.map((_, i) => i).filter((i) => scores[i] !== undefined);
  const sRank = averageRanks(scored.map((i) => scores[i]!));
  const cRank = averageRanks(scored.map((i) => confidenceValue(items[i]!.confidence)));
  const combined = new Map(scored.map((i, k) => [i, sRank[k]! + cRank[k]!]));
  const ordered = [...scored].sort((a, b) => combined.get(b)! - combined.get(a)!);
  const unscored = items.map((_, i) => i).filter((i) => scores[i] === undefined);
  return [...ordered, ...unscored].map((index) => {
    const score = scores[index];
    return { index, section: sectionOfScore(score, threshold), ...(score !== undefined ? { score } : {}) };
  });
}
