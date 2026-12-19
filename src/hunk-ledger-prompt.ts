/**
 * The hunk-ledger section of the default `patrol` review (Patrol v2). The batch prompt appends it so
 * the reviewer accounts for every hunk of its batch, one claim at a time, in the structured
 * output's `hunk_ledger` array. The engine verifies each cited line against the head; it never
 * judges whether a claim is true.
 */

/** Coverage: every hunk ID appears, trivial hunks included. */
export const LEDGER_COVERAGE = `Every hunk ID listed above (H1..Hn) must appear in \`hunk_ledger\` with at least one claim. Each
item has the shape { hunk, claims }, where \`hunk\` is the bare hunk ID only (for example "H1"), never
the file path, line range or header. Each claim has the shape
{ claim, disposition, evidence, why, if_true_severity, missing_evidence }. \`disposition\` is one
of "finding", "safe", "trivial" or "unproven". If a hunk is genuinely mechanical (formatting, a
comment typo, an import sort), record one claim with disposition "trivial" and a brief \`why\`.
Never omit a hunk ID: a missing hunk reads as a hunk you did not look at.`;

/** Several claims per hunk, the invariant checklist, and the ban on merging defects. */
export const LEDGER_CLAIMS = `One hunk often hides more than one bug or broken invariant. List every non-trivial claim the hunk
touches as its own entry in \`claims\`; do not stop at the first issue. Check each non-trivial
hunk against these invariants, whichever apply to the code:
- Atomicity and ordering: multi-step updates, partial failure, a crash or exception between two
  writes, stale state left behind.
- Ownership and lifecycle: acquiring and releasing a resource, leaks, closing or retiring
  something still in use or owned by another caller.
- Bounds and edge inputs: empty, zero or negative values, off-by-one, truncation, missing keys,
  invalid or unexpected external responses.
- Cleanup and rollback: error paths, cancellation, unmount or close leaving dangling state,
  timers, listeners or temp files; or a failure branch that logs an error (ERR/error/warn) yet
  still returns a success sentinel (true, nil, ok, 200) to a caller that relies on or reports
  the return value.
- Concurrency and races: parallel calls, re-entrancy, a stale async completion overwriting newer
  state, check-then-act across an await or a lock.
- Identity and totals: deduplication keys, mismatched IDs or paths, counts or limits enforced in
  two places that can disagree.
- Redaction and encoding: recursive sanitizers and scrubbers cover both keys and values (plus
  headers, query params and nested structures); secret/token regexes handle encoded variants
  (URL-encoded \`%XX\`, base64url, escaped JSON) the path can carry.
Never merge two distinct defects into one finding, whether they sit in different hunks or in the
same one. Each confirmed defect gets its own entry in \`findings\` and its own "finding" claim in
\`hunk_ledger\`.`;

/** What "safe" requires, and the dismissals that never qualify. */
export const LEDGER_SAFE = `Disposition "safe" means you verified from the code that the claim cannot happen. Every "safe"
claim needs at least one head \`path:line\` (or \`path:from-to\`) citation in \`evidence\`, and
\`why\` must say in one concrete sentence why that exact cited line blocks that specific claim.
The engine checks the citations; a "safe" claim with a missing or invalid one is downgraded to
"unproven". These are never grounds for "safe":
- "There is a guard", without the exact guard line and a check that it guards this condition and
  not a different one.
- "There are tests", without confirming that a test exercises this trigger. A passing suite does
  not prove a missing guard is safe when nothing triggers the case.
- "A sibling function or neighboring path does the same thing". Code that shares the pattern can
  carry the same bug.
- Restating the defect's premise as if it were intended, without citing a contract, a caller or
  a type that prevents the failure.
- "The error is logged" or "another path retries later", when the failure branch still returns a
  success value (\`true\`, \`nil\`, \`ok\`, \`200\`) to a caller that branches on or reports that result
  as success. Check the caller before marking the branch safe.`;

/** What to do with a doubt that cannot be settled by reading. */
export const LEDGER_UNPROVEN = `Use "unproven" when you could neither prove the bug nor prove it safe from the code you read. Do
not drop a dangerous doubt, and do not turn it into a "safe". For an "unproven" claim:
- \`if_true_severity\` is the severity the defect would have if it is real: "blocker", "fix",
  "consider" or "info". Use "" for every claim that is not "unproven".
- \`why\` is the concrete trigger: the input or state and the failure that follows.
- \`missing_evidence\` names the code, caller, runtime contract or external behavior you could not
  verify. Use "" for every claim that is not "unproven".
The engine surfaces an "unproven" claim with \`if_true_severity\` "blocker" or "fix", a concrete
trigger and a named \`missing_evidence\` as a lower-severity question to the author; it is not
dropped. Be exact: a vague doubt wastes the author's time, a precise one gets answered.`;

/**
 * `WACHIMAN_EXP_VERIFY_EVIDENCE` only: a claim is not "unproven" for want of code that sits in another part of the change.
 * The files of every part are in the head, so a ranged read settles it; what stays missing is named exactly.
 */
export const LEDGER_OTHER_PARTS = `Files of the other parts of this review are in the head and can be read: a claim is not "unproven" because its
code is "in another part" or "not shown here". Read the range you need (Read with offset and limit) before you give
that as \`missing_evidence\`, and name only what that read could not settle.`;

/**
 * `WACHIMAN_EXP_OBLIGATIONS`: appended to `LEDGER_CLAIMS`. A finding on one consumer of a changed default, guard,
 * parser, error boundary or state mutation does not close the others.
 */
export const LEDGER_CLAIMS_EXHAUST = `For a changed default, guard, parser, error boundary or state mutation, a finding on
one consumer or outcome settles only that one: keep checking the rest.`;

/** `WACHIMAN_EXP_OBLIGATIONS`: appended to `LEDGER_SAFE`. A "safe" claim must rule out the strongest counterexample. */
export const LEDGER_SAFE_COUNTEREXAMPLE = `Before marking a non-trivial hunk "safe", test the strongest counterexample (encoded or boundary input,
permitted callback outcome, terminal transition, or downstream preset) and cite the head line ruling
it out, or leave it "unproven".`;

/**
 * The section for one batch. `hunkList` has one line per hunk, `H1`..`Hn`; it is printed as is,
 * so the IDs the reviewer must cover are the ones it sees. `obligations` is set only with
 * `WACHIMAN_EXP_OBLIGATIONS`: the "Active obligations" list of the batch (possibly empty), and the
 * two claim rules above. Undefined, the section is what it was before that switch.
 */
export function buildPatrolV2Section(hunkList: string, verifyEvidence = false, obligations?: string): string {
  const on = obligations !== undefined;
  return `## Hunk ledger

This batch has these hunks:

${hunkList}${obligations ? `\n\n${obligations}` : ""}

${LEDGER_COVERAGE}

${LEDGER_CLAIMS}${on ? `\n${LEDGER_CLAIMS_EXHAUST}` : ""}

${LEDGER_SAFE}${on ? `\n${LEDGER_SAFE_COUNTEREXAMPLE}` : ""}

${LEDGER_UNPROVEN}${verifyEvidence ? `\n\n${LEDGER_OTHER_PARTS}` : ""}`;
}
