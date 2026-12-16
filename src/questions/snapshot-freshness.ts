import type { DataPathQuestion, QuestionFileInput, QuestionObligation } from "./types";

/**
 * Snapshot freshness & ownership alignment trigger.
 * Fires when a persisted/stored/snapshotted field participates in a new guard alongside
 * lifecycle transitions or multi-actor/session ownership lookups.
 */
const TEXT = `These lines guard behaviour using a persisted or snapshotted field alongside lifecycle or ownership checks. Check from the code:
1. Snapshot freshness: compare where the persisted field is initialized vs refreshed across every terminal path (completed, failed, cancelled, aborted, expired). If live state changes after creation, can a non-completed terminal branch leave the snapshot stale and skip or trap eligible work forever?
2. Ownership alignment: verify whether the live check, storage query, and database trigger/predicate all resolve the same logical owner identity (e.g. requester vs worker, caller vs target) rather than two distinct IDs.
Report a finding only with the exact read, write, and query/trigger lines.`;

const WINDOW = 40;
const MAX_LINE = 500;

const CODE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|go|rs|java|kt|cs|swift|php|lua|sql)$/i;
const TEST_FILE = /(?:\.(?:test|spec)\.|(?:^|\/)(?:__tests__|tests?|e2e|fixtures?|__mocks__)\/|_test\.(?:go|py)$|(?:^|\/)test_[^/]*\.py$)/i;
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*|#|--)/;

/** Guard testing a field on a stored record, row, run, job, task, or snapshot. */
const STORED_FIELD_GUARD =
  /\bif\s*\(?\s*!?\s*\w*(?:run|row|record|job|task|item|entry|snapshot|persisted|stored|db|model)\w*\.[A-Za-z_]\w*|\b(?:WHERE|CASE\s+WHEN|COALESCE\s*\(|TRIGGER)\b/i;

/** Lifecycle / terminal transition / refresh / multi-owner identity cue. */
const LIFECYCLE_OR_OWNER_CUE =
  /\b(?:completed|failed|cancelled|canceled|aborted|pending|delivered|expired|terminal|snapshot|refresh|requeue|requester|worker|owner|session_?id|SessionID|actor_?id|ActorID|policy|enabled)\b/i;

function prefixCounts(marks: boolean[]): number[] {
  const prefix = [0];
  for (const m of marks) prefix.push(prefix[prefix.length - 1]! + (m ? 1 : 0));
  return prefix;
}

function near(prefix: number[], at: number): boolean {
  const lo = Math.max(0, at - WINDOW);
  const hi = Math.min(prefix.length - 1, at + WINDOW + 1);
  return prefix[hi]! - prefix[lo]! > 0;
}

function cleanLines(addedLines: readonly string[]): string[] {
  return addedLines.map((line) => (line.length > MAX_LINE || COMMENT_LINE.test(line) ? "" : line));
}

function matchesFile(addedLines: readonly string[]): boolean {
  const lines = cleanLines(addedLines);
  if (lines.every((l) => l === "")) return false;
  const guard = lines.map((l) => l !== "" && STORED_FIELD_GUARD.test(l));
  const cue = lines.map((l) => l !== "" && LIFECYCLE_OR_OWNER_CUE.test(l));
  const cueNear = prefixCounts(cue);
  for (let i = 0; i < lines.length; i++) {
    if (guard[i] && near(cueNear, i)) return true;
  }
  return false;
}

export const QUESTION: DataPathQuestion = {
  id: "snapshot-freshness",
  title: "Persisted snapshot freshness and live ownership alignment",
  text: TEXT,
  escalates: false,
  applies(addedLines, filename) {
    if (!CODE_FILE.test(filename) || TEST_FILE.test(filename)) return false;
    return matchesFile(addedLines);
  },
  obligations(files: readonly QuestionFileInput[]) {
    const locations = files
      .filter((f) => CODE_FILE.test(f.filename) && !TEST_FILE.test(f.filename) && matchesFile(f.addedLines))
      .map((f) => f.filename);
    if (locations.length === 0) return [];
    const obs: QuestionObligation[] = [
      {
        id: "snapshot-freshness:terminal-refresh",
        title: "Snapshot refresh symmetry across terminal transitions",
        check:
          "Trace where the persisted guard field is snapshotted at creation and where it is refreshed on completed, failed, cancelled, or aborted transitions. Check whether a transition that skips refreshing leaves a stale value that causes a later guard to skip or stall eligible work indefinitely.",
        locations,
        keywords: ["snapshot", "stale", "refresh", "failed", "cancelled", "canceled", "pending", "skip"],
      },
      {
        id: "snapshot-freshness:owner-identity",
        title: "Read/write logical owner identity alignment",
        check:
          "Compare the identity used by the live check, the selection query, and any DB trigger/predicate. Verify whether both resolve the same logical owner or can refer to two distinct entities (e.g., requester vs worker).",
        locations,
        keywords: ["owner", "requester", "worker", "identity", "session", "mismatch", "trigger"],
      },
    ];
    return obs;
  },
};
