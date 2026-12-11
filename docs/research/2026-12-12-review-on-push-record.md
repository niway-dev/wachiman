# Resuming a partial review: the record

This page keeps the evidence and provenance behind the partial-resume decisions of
[incremental review](../features/incremental-review.md): why a partial review records the files it
did not reach. The earlier [reviews-on-push record](2026-12-11-review-on-push-record.md) holds the
rest of the push and rebase evidence. It also keeps the legacy-reader detail of the signed-ownership
invariant in [architecture](../architecture.md).

## Why a partial review resumes: pull request 591

Before this decision the last reviewed commit was recorded in a marker that only a complete,
unscoped review wrote. A partial review (the budget ran out, or a model left files out) wrote no
marker, so the next push found none, ran the whole review again from batch 1, stopped at the same
place, and the files at the end of the queue were never reviewed.

It happened on a private consumer repository, pull request 591: 6,977 changed lines, v1.11.0,
`budget_usd` 3, `auto_budget_usd` 6.

| Run | Trigger | Batches | Result | Cost |
| --- | --- | --- | --- | --- |
| 1 | opened | 1 to 6 finished, 7 of 8 stopped at its budget | Partial, 77 of 102 files | $3.10 |
| 2 | synchronize, 23 minutes later | 1 to 5 finished, 6 of 8 stopped at its budget | Partial, 75 of 104 files | $2.99 |

The pull request then reached its $6 ceiling. About 25 files were never read, and the second run paid
again for files the first one had already reviewed.

Consequence the decision intended: a pull request too big for one `budget_usd` is finished over
several pushes, each paying only for what is left, within `auto_budget_usd` (now in
[costs.md](../costs.md)).

## Provenance

Proposed and implemented on 2026-11-12 (tracker NIW2-726, branch `fix/resume-after-partial-review`).
It replaced the earlier rule that a partial review leaves the marker where it was: the code moves the
marker on a partial review too (`src/engine.ts`, the `partialMarker` call in the review body). Out of
scope at the time: local mode, the verifier, the CLI surface, new workflow inputs, budget defaults,
reviewing a file that failed twice, and moving the marker on a scoped review.

## Unsigned items from before the signatures

The signed-ownership invariant counts a review or thread as the engine's only when
`github-actions[bot]` wrote it with the engine's signature. Unsigned items from `LEGACY_CUTOFF`
(2026-11-01) on are imitations. Older unsigned ones are read only by the legacy branches
(`lastEngineMarker` and `isWachiFinding` in `src/engine.ts`, and `src/precision.ts`), so threads open at
the upgrade keep working; those branches are to be deleted once no pre-cutoff unsigned item stays open.
