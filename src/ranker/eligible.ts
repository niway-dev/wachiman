/**
 * Which findings the ranker may score and move (spec 2026-12-04, decision 1; ADR 0057 limits muting the same way).
 * Only a `consider` finding that the change introduced, and that is not about security, is eligible.
 * Everything else is never sent to the service and never changes slot.
 */
import type { Origin } from "../formats";
import type { Finding } from "../engine";

export type RankerCandidate = Pick<Finding, "severity" | "topic"> & { origin?: Origin };

export function isRankerEligible(f: RankerCandidate): boolean {
  return f.severity === "consider" && f.topic !== "security" && f.origin !== "pre-existing";
}
