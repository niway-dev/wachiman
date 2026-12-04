import type { ReviewFile } from "./engine";

/**
 * What one batch call costs on average at high effort, by model family, matched on the model id.
 * Measured, not derived: the cost of a call did not track its line count. Sonnet: 42 batch calls
 * (Sonnet 5.5 high, range $0.20 to $0.58); Opus: 66 batch rows (Opus 5.5 high); Haiku: 21 calls
 * (Haiku 5.5 high). Sources: wachiman-benchmarks 2026-11-02-e1-sonnet rounds 7-9, the 2026-11-02
 * and 2026-11-02-heldout coverage tables, the 2026-11-06-local-haiku-vs-opus logs; see
 * docs/costs.md. Any other model (Codex and so on) has no measurement, so it uses the per-call
 * cap, the worst case the engine allows.
 */
export const PER_BATCH_USD = { sonnet: 0.32, opus: 0.5, haiku: 0.28 } as const;

/** The mean cost of one batch call for `model`, never above the per-call cap. */
export function perBatchFor(model: string, batchBudgetUsd: number) {
  const id = model.toLowerCase();
  const family = (Object.keys(PER_BATCH_USD) as (keyof typeof PER_BATCH_USD)[]).find((f) => id.includes(f));
  return family ? Math.min(PER_BATCH_USD[family], batchBudgetUsd) : batchBudgetUsd;
}

/**
 * The room a batch needs before it starts: 60% of the model's mean batch, never below `minUsd`.
 * Below it, a call is cut before its first turn pays for anything (the cheapest first turn on
 * pull request 287 cost $0.17).
 */
export function batchStartFloor(model: string, batchBudgetUsd: number, minUsd: number) {
  return Math.max(minUsd, 0.6 * perBatchFor(model, batchBudgetUsd));
}

export interface ReviewEstimate {
  files: number;
  lines: number;
  batches: number;
  /** What one model call of a batch costs; the batch makes `callsPerBatch` of them. */
  perBatchUsd: number;
  callsPerBatch?: number;
  /** How many of `batches` run the K9 units (a batch of only docs and tests makes the review call alone). Absent when every batch does. */
  k9Batches?: number;
  /** How many extra calls the repository's own prompt makes (one on every batch that runs it), apart from the K9 units. Absent without an own prompt. */
  ownPromptCalls?: number;
  usd: number;
}

/**
 * What reviewing `files` would cost, from the diff alone: no model call and no IO. `batches` is
 * the number `planBatches` made of those files. It is passed in rather than computed here because
 * engine.ts imports this module, and importing engine back would be a cycle.
 */
export function estimateReview(
  files: ReviewFile[],
  opts: { batches: number; batchBudgetUsd: number; model: string; callsPerBatch?: number; k9Batches?: number; ownPromptCalls?: number },
): ReviewEstimate {
  const perBatchUsd = perBatchFor(opts.model, opts.batchBudgetUsd);
  const calls = opts.callsPerBatch ?? 1;
  const k9Batches = calls > 1 ? Math.min(opts.k9Batches ?? opts.batches, opts.batches) : 0;
  const all = calls > 1 && k9Batches === opts.batches;
  const own = opts.ownPromptCalls ?? 0;
  return {
    files: files.length,
    lines: files.reduce((sum, f) => sum + f.additions + f.deletions, 0),
    batches: opts.batches,
    perBatchUsd,
    ...(k9Batches > 0 ? { callsPerBatch: calls } : {}),
    ...(k9Batches > 0 && !all ? { k9Batches } : {}),
    ...(own > 0 ? { ownPromptCalls: own } : {}),
    usd: (opts.batches + k9Batches * (calls - 1) + own) * perBatchUsd,
  };
}
