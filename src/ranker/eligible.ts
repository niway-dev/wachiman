/**
 * Which findings the ranker may score and move (spec 2026-12-04, decision 1; docs/features/repository-memory.md limits muting the same way).
 * A `consider` finding that is not pre-existing and not about security is eligible.
 * Everything else is never sent to the service and never changes slot.
 */
import type { Origin } from "../formats";
import type { Finding } from "../engine";

export type RankerCandidate = Pick<Finding, "severity" | "topic"> & { origin?: Origin };

export function isRankerEligible(f: RankerCandidate): boolean {
  return f.severity === "consider" && f.topic !== "security" && f.origin !== "pre-existing";
}
