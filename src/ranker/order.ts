/**
 * Puts the findings of To consider in the ranker's order (spec 2026-12-04, "The rule"). Pure. Findings outside
 * To consider keep their places. Returns the same array when no finding of To consider carries a ranker record.
 */
import type { Confidence } from "../engine";
import type { FindingRanker } from "../formats";
import { rankFindings } from "./rule";

export function orderByRanker<F extends { confidence?: Confidence; ranker?: FindingRanker }>(
  items: F[],
  inConsider: (f: F) => boolean,
): F[] {
  const at = items.flatMap((f, i) => (inConsider(f) ? [i] : []));
  if (!at.some((i) => items[i]!.ranker)) return items;
  const order = rankFindings(
    at.map((i) => ({ confidence: items[i]!.confidence, behaves: items[i]!.ranker?.behaves, importance: items[i]!.ranker?.importance })),
  );
  const out = [...items];
  order.forEach((r, k) => {
    out[at[k]!] = items[at[r.index]!]!;
  });
  return out;
}
