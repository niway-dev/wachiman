# ADR 0070: Every finding records the calls that produced it, and the engine assigns them

- **Status:** proposed on 2026-12-03. Decisions 1 to 5 and 7 are implemented: the engine assigns
  `patrol`, `k9:<unit id>` and `engine` sources, deduplication keeps their union, the `/2` result
  and the index (schema version 4) carry them, and nothing depends on them. `prompt` is typed but
  not produced. Decision 6 (the comment mark) is not built. Design: [own review prompt](../specs/2026-12-03-own-review-prompt-design.md), layer 1.
  Builds on [ADR 0035](0035-a-rebuildable-sqlite-index-beside-the-run-files.md) (the index is
  rebuilt from the run files).
- **Date:** 2026-12-03

## Context

A detective review makes several calls per batch: the normal patrol call and one per K9 unit. Their
findings are joined into one list with no label (`settleK9Calls` and `reviewBatch` in
`src/engine.ts`), and deduplication keeps one finding per path, line and topic, the more severe,
and drops the other (`dedupeFindings`). After that, nothing says which call found a defect, or
that two calls found the same one. Calls have labels, but only for cost and logs.

Three things need that fact:

- Admitting or removing a K9 unit
  ([ADR 0068](0068-a-k9-unit-joins-or-stays-in-detective-only-on-repeated-held-out-evidence-within-a-budget.md))
  counts each unit's catches and its findings that match no known defect. Today that count is made
  by reading logs of research runs.
- A repository's own prompt
  ([ADR 0069](0069-a-repository-may-run-its-own-review-prompt-beside-or-instead-of-patrols-task-and-the-review-says-so.md))
  must have its findings marked where they are posted.
- Any test of whether agreement between two calls predicts a correct finding needs to know that
  two calls agreed.

## Decision

1. **A source is the call, the provider and the model.** The call is `patrol`, `k9:<unit id>` or
   `prompt` (a repository's own prompt). The call names whose task ran, so a patrol call whose task
   was replaced by the repository's text is `prompt`, and such a review has no `patrol` source. A finding the engine builds with no model call, such as
   the notice that a pull request edits an accepted decision record (`adrNotices`), has the call
   `engine` and no provider or model. A finding has a list of sources, never empty for a finding
   produced after this change.
2. **The engine assigns it.** The source is set when the engine reads a call's output. It is not in
   the schema sent to the model, so a model can neither claim nor see a source. This follows the
   rule of [ADR 0059](0059-the-finding-priority-is-derived-from-a-calibration-table.md) for
   priority: the model never supplies it.
3. **Deduplication keeps the union.** When two findings share a key, the kept finding carries both
   findings' sources. Which finding is kept does not change (except on a severity tie, see the
   amendment of 2026-12-06 below).
4. **The verifier is not a source.** It judges findings; its verdict already has its own fields.
5. **Sources live in the result, so in the run files, and in the index.** The `/2` result format
   gains one optional field per finding (`ResultFindingV2` in `src/formats.ts`). The `/1` form does
   not get it: `toResultV1` leaves it out, as it does `mode` and the risk map. The run files hold
   the `/2` form and the index is built from them. The SQLite index gains a source per finding and a new schema
   version; an older run file is indexed with an empty source.
6. **The comment marks only findings from a repository's own prompt.** Patrol and K9 sources are
   data, not text in the comment. The footer keeps naming the mode as
   [ADR 0067](0067-review-depth-is-one-mode-setting-and-patrol-stays-the-default.md) decision 6
   says.
7. **Agreement changes nothing yet.** A finding with two sources gets no higher confidence,
   priority or rank until a measurement shows that agreement predicts a correct finding.

## Alternatives rejected

- **Ask the model to name its source.** No engine change at the merge. But a call knows only its
  own task, and text from the reviewed code could make it claim another.
- **Record the source per call only, in the usage log.** The log already has a label per call. But
  it does not link a call to a finding, and it is not part of the result a consumer or the index
  reads.
- **Keep both findings instead of merging them.** Nothing is lost. But the reader would see the
  same defect twice, which is what deduplication exists to prevent.
- **Show every source in the comment.** Full transparency. But "patrol" or a unit id beside each
  finding tells the reader of a pull request nothing they can act on.
- **Raise confidence when two calls agree.** It is the intuitive use. It is not measured, and two
  calls on the same model reading the same diff can repeat the same mistake.

## Consequences

- The result format changes additively; a reader that ignores unknown fields is unaffected.
- The index is rebuilt once on the first read after the upgrade, as its version rule already does.
- Research runs can count catches and unmatched findings per unit from the index instead of from
  logs.
- A finding's key is still path, line and topic. Two calls that describe one defect on different
  lines stay two findings with one source each; this ADR does not improve matching.

## Non-goals

- Changing how findings are matched or deduplicated.
- Using sources to drop, rank or reprioritise a finding.
- Recording the turn, the prompt text or the cost per finding.
- Showing patrol or K9 sources to the reader of a comment.

## Reopen when

- A measurement shows agreement between sources predicts a correct finding well enough to use
  (decision 7); or
- one review uses more than one provider, and provider and model per source prove too coarse or
  too fine to compare them; or
- findings get a persistent identity across reviews that makes path, line and topic the wrong key
  to merge sources on.

## Amendment 2026-12-06: a severity tie picks the kept finding

**Status:** implemented on the branch of the open pull request for `fix/k9-findings-and-dedupe` (`dedupeFindings` in `src/engine.ts`); it takes effect when that pull request merges.
Decision 3 ("Which finding is kept does not change") is replaced for one case only: a tie. Deduplication now picks the kept finding in this order:

1. **Severity decides first**, as before. A lower severity never replaces a higher one.
2. **On a tie of severity, the more confident finding is kept.** A model finding without a confidence counts as medium. An engine notice states a fact the engine checked, so it counts as high: no model's confidence displaces it. Every finding then has one key (severity, confidence, call), so the order is transitive and the kept finding never depends on the order the findings arrived in. An earlier draft skipped confidence for engine notices; that made three findings on one key a cycle.
3. **On a tie of both, the narrower call's finding is kept**: a K9 unit's, then the repository's own prompt's, then the engine's notice, then the patrol call's. The call is judged by the kept finding's own source, never by the sources it collected from the findings it beat.
4. **On a tie of all three, the first finding arrived is kept**, as before.

Why the narrower call wins a tie: a K9 unit follows the change into the code it calls, so on the same path, line and topic its text is usually the deeper one. The patrol call looks at everything and writes the shallower text. The engine's notice (the ADR notice) ranks above the patrol call so that its fixed, deliberate wording is not replaced by a model's paraphrase of the same fact.

Why confidence comes before the narrower call: the confidence rule (`enforceConfidenceRule`) turns a low-confidence "fix" into a question. If a low-confidence K9 finding could replace a surer patrol finding, the author would receive a question where the review was sure of the defect.

What does not change: severity still decides first; sources are still merged, so the kept finding lists every merged call in the order they arrived (decision 3's union); and the key is still path, line and topic. The non-goal "changing how findings are matched or deduplicated" is narrowed by this amendment: the tie rule is the one deduplication change, and matching is untouched.
