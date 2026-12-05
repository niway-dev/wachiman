# ADR 0066: Review rules are records with a kind and a source, overlap is flagged for a reviewer, and replay evidence is run by the author and checked by CI

- **Status:** proposed (2026-11-29). Not implemented. Spec: [rule inventory](../specs/2026-11-29-rule-inventory-design.md). Tracker: [#315](https://github.com/niway-dev/wachiman/issues/315).
- **Date:** 2026-11-29

## Context

The engine's review rules are template strings in `src/engine.ts` (`RULES`, `FLOW_QUESTIONS`,
`EVIDENCE_PARAGRAPH`, `RISK_PARAGRAPH`, `COMMENT_PARAGRAPH`, `claimsParagraph`, sentences inline in
the batch prompt template) and in `src/questions/`. No artifact lists them, says why each exists, or
records what a change to one did to reviews.

The owner decided on 2026-11-25 ([comment on #315](https://github.com/niway-dev/wachiman/issues/315#issuecomment-7168517558))
that rule hygiene is an owner rule: a new rule states a kind of check, not a single bug; a rule that
overlaps an existing one updates it; every rule cites what justified it. It is to be watched by a
program, and the list is expected to grow as audits against CodeRabbit find gaps, starting with
the [ao#9068 audit](https://github.com/niway-dev/wachiman-benchmarks/pull/35).

Constraints: zero runtime dependencies ([ADR 0002](0002-typescript-on-bun-zero-dependencies.md));
a new or stricter check ships off by default ([ADR 0064](0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md));
model output varies run to run, and a replay costs model calls (the ao#9068 audit's six local runs
cost about $1.80, per its README).

## Decision

1. **Every engine-owned instruction that reaches a review batch prompt is a record**
   `{id, kind, source, text, flag?, extends?, related?}`. The prompt is rendered from the records
   and stays byte-identical to the one before the change, proven by a prompt matrix frozen before the
   extraction. `docs/review-rules.md` is generated from the records, and a test fails when it is
   stale. A residue test fails when instruction text appears in the prompt outside a record.
2. **`source` has a type**: `benchmark`, `adr`, `incident` or `legacy-unrecorded`. A new check rule
   needs a `benchmark` source. `legacy-unrecorded` is a ratchet that may only shrink.
3. **Overlap is checked in two strengths.** The test fails on what a script can know: a missing
   field, an unknown source type, an id that does not resolve, or two texts whose word-set Jaccard
   similarity (`similarity()` in `src/memory/hygiene.ts`) is 0.8 or more. When two records share a
   `kind`, their Jaccard similarity is between 0.5 and 0.8, or their containment (shared words over
   the shorter text's words) is 0.8 or more, the one later in the records array must declare `related`
   with the other's id and a reason, or the test fails; `extends` counts as `related` for its parent.
   Jaccard alone only catches near-duplicates of similar length; containment catches a short record
   that repeats part of a long one.
   Whether two rules ask for the same check in different words, and whether a rule states a kind of
   check rather than one bug, is the reviewer's judgement; `.github/wachiman.md` asks for it.
4. **Widening an existing rule is a new record with `extends: <id>` and its own off-by-default
   flag.** Its text is only the added part, checked against its parent by containment. The inventory shows
   it under the rule it extends, so "update instead of add" holds for the
   reader without making an always-on rule stricter for every consumer.
5. **A pull request that changes the rendered prompt carries a before/after table.** CI computes the
   rules added, changed and removed and the prompt bytes, with no model call. The author runs the
   replay locally (2 runs per arm, every attempt kept) and commits a record bound to the
   head's and the base's rendered-prompt hashes (the matrix renders every flagged record off and on,
   so an opt-in rule changes the hash), a hash of the prompt-building sources (records, renderer,
   question selectors), the case-set version, the model and effort, and the
   scorer version. CI fails when the record does not match. A rebase that leaves the base's rendered
   prompt unchanged keeps the record valid; one that changes it costs a new replay. CI proves the record belongs to the
   code; it does not prove the run was not repeated until it looked good. That is an accepted trust
   boundary.
6. **Replay results are observations.** Scoring v1 matches a finding to a case by file and the answer
   key's line range. Findings outside the key are listed, never counted as false positives. A
   base-versus-base run measures noise once per case set.

## Alternatives rejected

- **A sidecar metadata file that points at substrings of the existing strings.** Less code moves.
  Rejected: two sources of truth, and an edited string loses its metadata without a failure.
- **Parsing the strings by convention (bullets, numbers).** Rejected: ids change when text is
  reordered.
- **One `kind` per rule, unique across the inventory, as a hard failure.** Looks like enforcement of
  "update instead of add". Rejected: broad kinds reject distinct checks (`overlapping-calls` and
  `stale-write-back` would collide), narrow kinds let paraphrases through.
- **Embedding similarity.** Rejected: a dependency and an API call ([ADR 0002](0002-typescript-on-bun-zero-dependencies.md)),
  and no measured threshold for prompt instructions.
- **CI runs the replay with a model key on every rule-changing push.** Rejected for now: a few
  dollars per push and a model key in a public repository's workflows.
- **Editing an always-on rule in place to widen it.** Rejected by ADR 0064.

## Consequences

- Moving the prompt text into records is a refactor of the most sensitive text in the engine; it is
  safe only because the frozen matrix comes first.
- Every rule change costs a local replay and a committed record.
- The doc and the tests say plainly which hygiene checks are mechanical and which need a reviewer.
- Existing rules start with honest provenance, some of it `legacy-unrecorded`, instead of a
  benchmark case attached after the fact.

## Non-goals

- Repository-specific rules (`.github/wachiman.md`, `.wachiman.yml` path rules).
- Prompts outside the review batch (verifier, memory, ask, claims call).
- Deciding which candidate rules are adopted; the replay decides, per rule.
- The settings key that switches a new rule on; the spec leaves it as an open question.

## Reopen when

- The reviewer misses an overlap that a measured similarity method would have caught, on labelled
  pairs from this inventory.
- Replay cost per run falls enough, or a keyless runner exists, that CI can run it on every
  rule-changing push.
- Run-to-run noise measured by base-versus-base is larger than the effects the table reports, so
  2 runs per arm cannot tell a rule from noise.
