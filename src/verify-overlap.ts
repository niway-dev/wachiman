/**
 * The verifier's overlap with the adaptive squad (docs/features/verify.md, "The verifier runs beside the squad"). Patrol's
 * findings are verified while the lead and the specialists read, and only what the squad adds is verified
 * afterwards. This file is the pure part: which findings the first call already covered, and how two results
 * become the one record a review has. The calls themselves are in `engine.ts`.
 */
import type { Finding } from "./engine";
import type { ResultVerificationV2 } from "./formats";
import type { VerifiedFinding } from "./verify";

/** What the verifier read of a finding: two findings with the same text, place and weight get the same verdict. */
const contentKey = (f: Pick<Finding, "path" | "line" | "topic" | "severity" | "title" | "body">) =>
  JSON.stringify([f.path, f.line, f.topic, f.severity, f.title, f.body]);

const placeKey = (f: { path: string; line: number; title: string }) => JSON.stringify([f.path, f.line, f.title]);

export interface VerifiedRun {
  findings: VerifiedFinding[];
  record: ResultVerificationV2;
}

/** The findings of `final` the early call did not read: what the squad added, or put in place of a patrol finding. */
export function unverifiedBy(early: readonly Finding[], final: readonly Finding[]): Finding[] {
  const read = new Set(early.map(contentKey));
  return final.filter((f) => !read.has(contentKey(f)));
}

/**
 * The early result without the findings the squad replaced, and with the sources of the final list: a finding the squad
 * also reported carries both calls.
 */
export function keepCurrent(early: readonly Finding[], result: VerifiedRun, final: readonly Finding[]): VerifiedRun {
  const current = new Map(final.map((f) => [contentKey(f), f]));
  const replaced = new Set(early.filter((f) => !current.has(contentKey(f))).map(placeKey));
  const sources = new Map(final.map((f) => [placeKey(f), f.sources]));
  const withSources = <T extends { path: string; line: number; title: string }>(f: T): T => {
    const from = sources.get(placeKey(f));
    return from ? { ...f, sources: from } : f;
  };
  const entries = result.record.entries.filter((e) => !replaced.has(placeKey(e))).map(withSources);
  return {
    findings: result.findings.filter((f) => !replaced.has(placeKey(f))).map(withSources),
    record: { ...result.record, entries, ...countsOf(entries) },
  };
}

const countsOf = (entries: ResultVerificationV2["entries"]) => ({
  dropped: entries.filter((e) => e.outcome === "dropped").length,
  inconclusive: entries.filter((e) => e.status === "inconclusive").length,
});

/** One record for the two calls. A call with no candidate says nothing about the other's status. */
export function joinRecords(early: ResultVerificationV2, late: ResultVerificationV2): ResultVerificationV2 {
  const entries = [...early.entries, ...late.entries];
  const costUsd = early.costUsd + late.costUsd;
  const status =
    late.status === "nothing" || late.status === early.status ? early.status : early.status === "nothing" ? late.status : "partial";
  const stop = early.stop ?? late.stop;
  return { ...early, status, costUsd, ...(stop ? { stop } : {}), entries, ...countsOf(entries) };
}
