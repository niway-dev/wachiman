/**
 * The one line that says what the ranker did, shown whenever it was on (spec 2026-12-04, Calls and failure). The
 * comment's Run details table (layout spec, slot 14) is not built yet, so both renderings print this line next
 * to their cost line. It never holds the key.
 */
import { formatTokens } from "../cost";
import type { RunRanker } from "../formats";

export function rankerRunLine(run: RunRanker): string {
  if (run.status === "no-key") return "Ranker: on, but TYPESAFE_API_KEY is not set, so findings keep the model's order";
  if (run.status === "none") return "Ranker: no Consider finding was eligible, no call made";
  if (run.status === "failed" && run.calls === 0) return "Ranker: failed, no call made, findings keep the model's order";
  const parts = [
    run.status,
    ...(run.unscored > 0 ? [`${run.unscored} finding${run.unscored === 1 ? "" : "s"} unscored`] : []),
    `${run.calls} call${run.calls === 1 ? "" : "s"}`,
    `${formatTokens(run.inputTokens)} input tokens`,
    `${run.costEstimated ? "about " : ""}$${run.usd.toFixed(4)} billed by TypeSafe${run.costEstimated ? " (estimated)" : ""}`,
  ];
  return `Ranker: ${parts.join(", ")}`;
}
