import { codeLines, maskLiterals } from "./source-lines";
import type { DataPathQuestion, QuestionFileInput, QuestionObligation } from "./types";

/**
 * Snapshot freshness & ownership alignment trigger.
 * Fires when a guard on a stored record compares its own lifecycle state or owner, or a SQL predicate filters
 * on such a column.
 */
const TEXT = `These lines guard behaviour using a persisted or snapshotted field alongside lifecycle or ownership checks. Check from the code:
1. Snapshot freshness: compare where the persisted field is initialized vs refreshed across every terminal path (completed, failed, cancelled, aborted, expired). If live state changes after creation, can a non-completed terminal branch leave the snapshot stale and skip or trap eligible work forever?
2. Ownership alignment: verify whether the live check, storage query, and database trigger/predicate all resolve the same logical owner identity (e.g. requester vs worker, caller vs target) rather than two distinct IDs.
Report a finding only with the exact read, write, and query/trigger lines.`;

const CODE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|go|rs|java|kt|cs|swift|php|lua|sql)$/i;
const TEST_FILE = /(?:\.(?:test|spec)\.|(?:^|\/)(?:__tests__|tests?|e2e|fixtures?|__mocks__)\/|_test\.(?:go|py)$|(?:^|\/)test_[^/]*\.py$)/i;

const TERMINAL_STATE = /^(?:completed|failed|cancelled|canceled|aborted|pending|delivered|expired)$/i;

/** A guard on a field of a stored record: `if (run.x`, `if !job.y`. The record's name is captured. */
const STORED_GUARD = /\bif\s*\(?\s*!?\s*(run|row|record|job|task|item|entry|snapshot|persisted|stored|model)\.(?!length\b|size\b)\w+/i;

/**
 * On a record, a lifecycle comparison against a terminal state or an enum member (`run.status !== "failed"`,
 * `job.state === JobState.Done`) or an owner comparison (`task.ownerId !== actorId`). The record's name is captured.
 */
const LIFECYCLE_OR_OWNER_FIELD =
  /\b(\w+)\.(?:(?:status|state)\s*(?:[!=]==?|[<>])\s*(?:"terminal"|[A-Za-z_]\w*\.)|(?:owner|worker|actor|requester|session)_?id\s*[!=]=)/gi;

/** A SQL predicate on a lifecycle or owner column. */
const SQL_PREDICATE =
  /\b(?:WHERE|CASE\s+WHEN|WHEN)\s+(?:\w+\.)?(?:status|state|(?:owner|worker|actor|requester|session)_?id)\s*(?:[=<>!]|IN\b|IS\b)/i;
const SQL_STATEMENT = /\b(?:SELECT|UPDATE|DELETE|CREATE\s+TRIGGER)\b/i;

/**
 * Fires on one added code line that guards a stored record on its own lifecycle or owner field, or on a SQL
 * predicate on such a column (in a SQL file, or in a string that holds a SQL statement).
 */
function matchesFile(addedLines: readonly string[]): boolean {
  return codeLines(addedLines).some((raw) => {
    if (raw === "") return false;
    const line = maskLiterals(raw, (content) => (TERMINAL_STATE.test(content) ? "terminal" : undefined));
    const record = STORED_GUARD.exec(line)?.[1]?.toLowerCase();
    if (record && [...line.matchAll(LIFECYCLE_OR_OWNER_FIELD)].some((m) => m[1]!.toLowerCase() === record)) return true;
    return SQL_PREDICATE.test(line) || (SQL_STATEMENT.test(raw) && SQL_PREDICATE.test(raw));
  });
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
