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
  /** Model calls a batch makes in this mode: 1 + the K9 units of detective. Absent in patrol, where it is 1. */
  callsPerBatch?: number;
  usd: number;
}

/**
 * What reviewing `files` would cost, from the diff alone: no model call and no IO. `batches` is
 * the number `planBatches` made of those files. It is passed in rather than computed here because
 * engine.ts imports this module, and importing engine back would be a cycle.
 */
export function estimateReview(
  files: ReviewFile[],
  opts: { batches: number; batchBudgetUsd: number; model: string; callsPerBatch?: number },
): ReviewEstimate {
  const perBatchUsd = perBatchFor(opts.model, opts.batchBudgetUsd);
  // Detective's K9 units read the same files on the same model as the review call, so each is priced like it and the batch costs `calls` times as much.
  const calls = opts.callsPerBatch ?? 1;
  return {
    files: files.length,
    lines: files.reduce((sum, f) => sum + f.additions + f.deletions, 0),
    batches: opts.batches,
    perBatchUsd,
    ...(calls > 1 ? { callsPerBatch: calls } : {}),
    usd: opts.batches * calls * perBatchUsd,
  };
}
